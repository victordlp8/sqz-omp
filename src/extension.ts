import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { compressBashToolResult, EpochTracker } from "./bash-compressor.js";
import { injectSqzSystemGuide } from "./prompt-guide.js";
import { loadPluginSettings, type SqzOmpSettings } from "./settings.js";
import {
	doctorWithSqz,
	expandWithSqz,
	gainWithSqz,
	recallWithSqz,
	resolveSqzBinary,
	runSqz,
	statsWithSqz,
	type ResolvedSqzBinary,
	type SqzRunner,
} from "./sqz-cli.js";

const SESSION_STATE_ENTRY_TYPE = "sqz-omp-state";

interface PersistedSessionState {
	enabled: boolean;
}

export interface SqzExtensionDeps {
	runner: SqzRunner;
	loadSettings: (cwd: string) => SqzOmpSettings;
	resolveBinary: (settings: SqzOmpSettings) => ResolvedSqzBinary;
}

function defaultDeps(): SqzExtensionDeps {
	return {
		runner: runSqz,
		loadSettings: cwd => loadPluginSettings({ cwd }),
		resolveBinary: settings => resolveSqzBinary({ binaryPath: settings.binaryPath }),
	};
}

function reconstructEnabledState(ctx: ExtensionContext): boolean {
	let enabled = true;
	const branch = ctx.sessionManager.getBranch();
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === SESSION_STATE_ENTRY_TYPE) {
			const data = entry.data as Partial<PersistedSessionState> | undefined;
			if (typeof data?.enabled === "boolean") {
				enabled = data.enabled;
			}
		}
	}
	return enabled;
}

function splitCommandArgs(raw: string): string[] {
	return raw
		.trim()
		.split(/\s+/)
		.filter(token => token.length > 0);
}

export default function sqzOmpExtension(pi: ExtensionAPI, overrides?: Partial<SqzExtensionDeps>): void {
	const deps: SqzExtensionDeps = { ...defaultDeps(), ...overrides };
	const z = pi.zod;

	pi.setLabel("sqz-omp");

	let enabled = true;
	let settings: SqzOmpSettings = deps.loadSettings(process.cwd());
	let binary: ResolvedSqzBinary = deps.resolveBinary(settings);
	let warnedMissing = false;
	const epoch = new EpochTracker();

	const refreshContextState = (ctx: ExtensionContext, options?: { resetEpoch?: boolean; notifyMissing?: boolean }) => {
		settings = deps.loadSettings(ctx.cwd);
		binary = deps.resolveBinary(settings);
		enabled = reconstructEnabledState(ctx);
		if (options?.resetEpoch) {
			epoch.clear();
		}
		if (options?.notifyMissing && !binary.path && !warnedMissing && ctx.hasUI && ctx.agent.kind === "main") {
			warnedMissing = true;
			ctx.ui.notify(
				"sqz binary not found — bash compression inactive. Install sqz or configure binaryPath, then run /sqz doctor.",
				"warning",
			);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		refreshContextState(ctx, { resetEpoch: true, notifyMissing: true });
	});

	pi.on("session_switch", (_event, ctx) => {
		refreshContextState(ctx, { resetEpoch: true });
	});

	pi.on("session_branch", (_event, ctx) => {
		refreshContextState(ctx, { resetEpoch: true });
	});

	pi.on("session_tree", (_event, ctx) => {
		refreshContextState(ctx, { resetEpoch: true });
	});

	pi.on("session_compact", () => {
		epoch.clear();
	});

	pi.on("session_clear", () => {
		epoch.clear();
	});

	pi.on("before_agent_start", event => {
		const reason = "reason" in event && typeof event.reason === "string" ? event.reason : undefined;
		if (reason === "revive") return;
		if (!enabled || !binary.path) return;

		return {
			systemPrompt: injectSqzSystemGuide(event.systemPrompt),
		};
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "bash") return;
		if (!enabled || !binary.path) return;

		return compressBashToolResult(event, {
			binaryPath: binary.path,
			cwd: ctx.cwd,
			settings,
			epoch,
			runner: deps.runner,
		});
	});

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
			if (!binary.path) {
				return {
					content: [{ type: "text", text: "sqz binary not found. Run /sqz doctor for diagnostics." }],
					isError: true,
				};
			}
			const ref =
				typeof rawParams === "object" && rawParams !== null && "ref" in rawParams && typeof rawParams.ref === "string"
					? rawParams.ref.trim()
					: "";
			if (!ref) {
				return {
					content: [{ type: "text", text: "Missing required parameter: ref." }],
					isError: true,
				};
			}

			const result = await expandWithSqz(deps.runner, binary.path, ref, ctx.cwd, signal);
			if (result.timedOut) {
				return {
					content: [{ type: "text", text: `sqz expand timed out for ref "${ref}".` }],
					isError: true,
				};
			}
			if (result.exitCode !== 0) {
				const errText = result.stderr.trim() || result.stdout.trim() || `sqz expand exited with code ${result.exitCode}`;
				return {
					content: [{ type: "text", text: errText }],
					isError: true,
				};
			}

			const text = result.stdout;
			const normalizedHash = ref.replace(/^§ref:([0-9a-fA-F]+)(?::L\d+-\d+)?§$/, "$1");
			if (/^[0-9a-fA-F]+$/.test(normalizedHash)) {
				epoch.recordRef(normalizedHash);
			}

			return {
				content: [{ type: "text", text }],
				details: { ref, bytes: Buffer.byteLength(text, "utf8") },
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
			if (!binary.path) {
				return {
					content: [{ type: "text", text: "sqz binary not found. Run /sqz doctor for diagnostics." }],
					isError: true,
				};
			}
			const query =
				typeof rawParams === "object" &&
				rawParams !== null &&
				"query" in rawParams &&
				typeof rawParams.query === "string"
					? rawParams.query.trim()
					: "";
			if (!query) {
				return {
					content: [{ type: "text", text: "Missing required parameter: query." }],
					isError: true,
				};
			}
			const rawLimit =
				typeof rawParams === "object" &&
				rawParams !== null &&
				"limit" in rawParams &&
				typeof rawParams.limit === "number" &&
				Number.isFinite(rawParams.limit)
					? Math.min(50, Math.max(1, Math.floor(rawParams.limit)))
					: 5;

			const result = await recallWithSqz(deps.runner, binary.path, query, rawLimit, ctx.cwd, signal);
			if (result.timedOut) {
				return {
					content: [{ type: "text", text: `sqz recall timed out for query "${query}".` }],
					isError: true,
				};
			}
			if (result.exitCode !== 0) {
				const errText = result.stderr.trim() || result.stdout.trim() || `sqz recall exited with code ${result.exitCode}`;
				return {
					content: [{ type: "text", text: errText }],
					isError: true,
				};
			}

			const text = result.stdout.trim() || "(no matches)";
			return {
				content: [{ type: "text", text }],
				details: { query, limit: rawLimit },
			};
		},
	});

	pi.registerCommand("sqz", {
		description: "Manage and inspect sqz-omp compression (status | on | off | doctor | stats | gain)",
		getArgumentCompletions: prefix => {
			const subcommands = ["status", "on", "off", "doctor", "stats", "gain"];
			const matches = subcommands
				.filter(cmd => cmd.startsWith(prefix.trim().toLowerCase()))
				.map(cmd => ({ value: cmd, label: cmd }));
			return matches.length > 0 ? matches : null;
		},
		handler: async (rawArgs, ctx) => {
			const tokens = splitCommandArgs(rawArgs);
			const subcommand = (tokens[0] ?? "status").toLowerCase();
			const rest = tokens.slice(1);

			if (subcommand === "on") {
				enabled = true;
				pi.appendEntry<PersistedSessionState>(SESSION_STATE_ENTRY_TYPE, { enabled: true });
				ctx.ui.notify(
					binary.path
						? `sqz-omp enabled for this session (${binary.path}).`
						: "sqz-omp enabled for this session, but sqz binary was not found (/sqz doctor).",
					binary.path ? "info" : "warning",
				);
				return;
			}

			if (subcommand === "off") {
				enabled = false;
				pi.appendEntry<PersistedSessionState>(SESSION_STATE_ENTRY_TYPE, { enabled: false });
				ctx.ui.notify("sqz-omp compression disabled for this session.", "info");
				return;
			}

			if (subcommand === "status") {
				const counts = epoch.counts();
				const lines = [
					`sqz-omp status: ${enabled ? "on" : "off"}`,
					`binary: ${binary.path ?? "missing"} (source: ${binary.source})`,
					`settings: mode=${settings.mode}, abbrev=${settings.abbrev}, minBytes=${settings.minBytes}, minLines=${settings.minLines}`,
					`epoch: ${counts.bodies} bodies, ${counts.refs} refs`,
				];
				if (binary.note) lines.push(`note: ${binary.note}`);
				ctx.ui.notify(lines.join("\n"), binary.path ? "info" : "warning");
				return;
			}

			if (!binary.path) {
				ctx.ui.notify(
					`sqz binary not found (${binary.note ?? "missing"}). Set SQZ_BIN or omp plugin binaryPath.`,
					"error",
				);
				return;
			}

			if (subcommand === "doctor") {
				const result = await doctorWithSqz(deps.runner, binary.path, ctx.cwd);
				const counts = epoch.counts();
				const header = [
					`sqz-omp plugin: enabled=${enabled}, binary=${binary.path} (${binary.source})`,
					`settings: mode=${settings.mode}, abbrev=${settings.abbrev}, minBytes=${settings.minBytes}, minLines=${settings.minLines}`,
					`epoch: ${counts.bodies} bodies, ${counts.refs} refs`,
					"",
				].join("\n");
				const cliOut = result.stdout.trim() || result.stderr.trim() || `(exit code ${result.exitCode})`;
				ctx.ui.notify(`${header}${cliOut}`, result.exitCode === 0 ? "info" : "warning");
				return;
			}

			if (subcommand === "stats") {
				const result = await statsWithSqz(deps.runner, binary.path, ctx.cwd, rest);
				const cliOut = result.stdout.trim() || result.stderr.trim() || `(exit code ${result.exitCode})`;
				ctx.ui.notify(cliOut, result.exitCode === 0 ? "info" : "warning");
				return;
			}

			if (subcommand === "gain") {
				const result = await gainWithSqz(deps.runner, binary.path, ctx.cwd, rest);
				const cliOut = result.stdout.trim() || result.stderr.trim() || `(exit code ${result.exitCode})`;
				ctx.ui.notify(cliOut, result.exitCode === 0 ? "info" : "warning");
				return;
			}

			ctx.ui.notify("Usage: /sqz [status | on | off | doctor | stats | gain]", "warning");
		},
	});
}
