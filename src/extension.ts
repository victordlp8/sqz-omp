import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { normalizeRefArg, SqzClient, type SqzClientOptions } from "./sqz-cli.js";
import { SESSION_STATE_ENTRY_TYPE, SqzSession } from "./sqz-session.js";

function splitCommandArgs(raw: string): string[] {
	return raw
		.trim()
		.split(/\s+/)
		.filter(token => token.length > 0);
}

function formatStatusLines(session: SqzSession): string[] {
	const { enabled, binary, settings, epoch } = session.getStatus();
	const lines = [
		`sqz-omp status: ${enabled ? "on" : "off"}`,
		`binary: ${binary.path ?? "missing"} (source: ${binary.source})`,
		`settings: mode=${settings.mode}, abbrev=${settings.abbrev}, minBytes=${settings.minBytes}, minLines=${settings.minLines}`,
		`epoch: ${epoch.bodies} bodies, ${epoch.refs} refs`,
	];
	if (binary.note) lines.push(`note: ${binary.note}`);
	return lines;
}

export default function sqzOmpExtension(pi: ExtensionAPI, clientOverrides?: SqzClientOptions): void {
	const z = pi.zod;
	const sqz = new SqzClient(clientOverrides);
	const session = new SqzSession(sqz);

	pi.setLabel("sqz-omp");

	const syncContext = (ctx: ExtensionContext, options?: { resetEpoch?: boolean; checkMissingWarning?: boolean }) => {
		const { shouldWarnMissing } = session.sync(ctx.sessionManager.getBranch(), ctx.cwd, options);
		if (shouldWarnMissing && ctx.hasUI && ctx.agent.kind === "main") {
			ctx.ui.notify(
				"sqz binary not found — bash compression inactive. Install sqz or configure binaryPath, then run /sqz doctor.",
				"warning",
			);
		}
	};

	pi.on("session_start", (_event, ctx) => syncContext(ctx, { resetEpoch: true, checkMissingWarning: true }));
	pi.on("session_switch", (_event, ctx) => syncContext(ctx, { resetEpoch: true }));
	pi.on("session_branch", (_event, ctx) => syncContext(ctx, { resetEpoch: true }));
	pi.on("session_tree", (_event, ctx) => syncContext(ctx, { resetEpoch: true }));
	pi.on("session_compact", () => session.resetEpoch());
	pi.on("session_clear", () => session.resetEpoch());

	pi.on("before_agent_start", event => {
		const reason = "reason" in event && typeof event.reason === "string" ? event.reason : undefined;
		const systemPrompt = session.prepareSystemPrompt(event.systemPrompt, reason);
		return systemPrompt ? { systemPrompt } : undefined;
	});

	pi.on("tool_result", (event, ctx) => session.compressToolResult(event, ctx.cwd));

	pi.registerTool({
		name: "sqz_expand",
		label: "SQZ Expand",
		loadMode: "essential",
		approval: "read",
		description:
			"Recover the exact original uncompressed content for a §ref:HASH§ dedup token or hash prefix cached by sqz.",
		parameters: z.object({
			ref: z.string().min(1).describe("Hash prefix (e.g. a1b2c3d4) or full §ref:HASH§ token"),
		}),
		async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
			if (!sqz.binary.path) {
				return {
					content: [{ type: "text", text: "sqz binary not found. Run /sqz doctor for diagnostics." }],
					isError: true,
				};
			}
			const ref = String((rawParams as { ref?: unknown } | null)?.ref ?? "").trim();
			if (!ref) {
				return { content: [{ type: "text", text: "Missing required parameter: ref." }], isError: true };
			}

			const result = await sqz.run(["expand", normalizeRefArg(ref)], { cwd: ctx.cwd, signal, timeoutMs: 5_000 });
			if (result.timedOut) {
				return { content: [{ type: "text", text: `sqz expand timed out for ref "${ref}".` }], isError: true };
			}
			if (result.exitCode !== 0) {
				const errText = result.stderr.trim() || result.stdout.trim() || `sqz expand exited with code ${result.exitCode}`;
				return { content: [{ type: "text", text: errText }], isError: true };
			}

			session.recordExpandedRef(ref);
			return {
				content: [{ type: "text", text: result.stdout }],
				details: { ref, bytes: Buffer.byteLength(result.stdout, "utf8") },
			};
		},
	});

	pi.registerTool({
		name: "sqz_recall",
		label: "SQZ Recall",
		loadMode: "discoverable",
		approval: "read",
		description:
			"Search previously compressed sqz command outputs using BM25 full-text search. Returns hits and ref IDs recoverable via sqz_expand.",
		parameters: z.object({
			query: z.string().min(1).describe("Search terms (joined with implicit AND)"),
			limit: z.number().int().min(1).max(50).optional().describe("Maximum hits to return (default 5)"),
		}),
		async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
			if (!sqz.binary.path) {
				return {
					content: [{ type: "text", text: "sqz binary not found. Run /sqz doctor for diagnostics." }],
					isError: true,
				};
			}
			const params = rawParams as { query?: unknown; limit?: unknown } | null;
			const query = typeof params?.query === "string" ? params.query.trim() : "";
			if (!query) {
				return { content: [{ type: "text", text: "Missing required parameter: query." }], isError: true };
			}
			const limit =
				typeof params?.limit === "number" && Number.isFinite(params.limit)
					? Math.min(50, Math.max(1, Math.floor(params.limit)))
					: 5;

			const result = await sqz.run(["recall", "--limit", String(limit), query], {
				cwd: ctx.cwd,
				signal,
				timeoutMs: 5_000,
			});
			if (result.timedOut) {
				return { content: [{ type: "text", text: `sqz recall timed out for query "${query}".` }], isError: true };
			}
			if (result.exitCode !== 0) {
				const errText = result.stderr.trim() || result.stdout.trim() || `sqz recall exited with code ${result.exitCode}`;
				return { content: [{ type: "text", text: errText }], isError: true };
			}

			return {
				content: [{ type: "text", text: result.stdout.trim() || "(no matches)" }],
				details: { query, limit },
			};
		},
	});

	pi.registerCommand("sqz", {
		description: "Manage and inspect sqz-omp compression (status | on | off | doctor | stats | gain)",
		getArgumentCompletions: prefix => {
			const matches = ["status", "on", "off", "doctor", "stats", "gain"]
				.filter(cmd => cmd.startsWith(prefix.trim().toLowerCase()))
				.map(cmd => ({ value: cmd, label: cmd }));
			return matches.length > 0 ? matches : null;
		},
		handler: async (rawArgs, ctx) => {
			const [rawSub = "status", ...rest] = splitCommandArgs(rawArgs);
			const subcommand = rawSub.toLowerCase();

			if (subcommand === "on" || subcommand === "off") {
				const nextEnabled = subcommand === "on";
				session.setEnabled(nextEnabled);
				pi.appendEntry(SESSION_STATE_ENTRY_TYPE, { enabled: nextEnabled });
				if (!nextEnabled) {
					ctx.ui.notify("sqz-omp compression disabled for this session.", "info");
					return;
				}
				ctx.ui.notify(
					sqz.binary.path
						? `sqz-omp enabled for this session (${sqz.binary.path}).`
						: "sqz-omp enabled for this session, but sqz binary was not found (/sqz doctor).",
					sqz.binary.path ? "info" : "warning",
				);
				return;
			}

			if (subcommand === "status") {
				ctx.ui.notify(formatStatusLines(session).join("\n"), sqz.binary.path ? "info" : "warning");
				return;
			}

			if (!sqz.binary.path) {
				ctx.ui.notify(
					`sqz binary not found (${sqz.binary.note ?? "missing"}). Set SQZ_BIN or omp plugin binaryPath.`,
					"error",
				);
				return;
			}

			if (subcommand === "doctor" || subcommand === "stats" || subcommand === "gain") {
				const result = await sqz.run([subcommand, ...rest], { cwd: ctx.cwd });
				const cliOut = result.stdout.trim() || result.stderr.trim() || `(exit code ${result.exitCode})`;
				const text = subcommand === "doctor" ? `${formatStatusLines(session).join("\n")}\n\n${cliOut}` : cliOut;
				ctx.ui.notify(text, result.exitCode === 0 ? "info" : "warning");
				return;
			}

			ctx.ui.notify("Usage: /sqz [status | on | off | doctor | stats | gain]", "warning");
		},
	});
}
