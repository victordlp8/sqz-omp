import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	BashToolResultEvent,
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	RegisteredCommand,
	ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import sqzOmpExtension from "../src/extension.js";
import { resolveTargetVersion } from "../scripts/release.js";
import {
	DEFAULT_SETTINGS,
	extractRefTokens,
	normalizeRefArg,
	SqzClient,
	type SqzExecOptions,
	type SqzOmpSettings,
	type SqzRunner,
} from "../src/sqz-cli.js";
import { SQZ_GUIDE_MARKER, SqzSession } from "../src/sqz-session.js";

function makeBashEvent(overrides: Partial<BashToolResultEvent> = {}): BashToolResultEvent {
	return {
		type: "tool_result",
		toolCallId: "tc_1",
		toolName: "bash",
		input: { command: "git status" },
		content: [{ type: "text", text: "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7" }],
		details: undefined,
		isError: false,
		...overrides,
	};
}

function makeClient(
	runner: SqzRunner,
	settingsOverrides: Partial<SqzOmpSettings> = {},
	binaryPath: string | null = "/bin/sqz",
): SqzClient {
	return new SqzClient({
		runner,
		loadSettings: () => ({ ...DEFAULT_SETTINGS, ...settingsOverrides }),
		resolveBinary: () =>
			binaryPath ? { path: binaryPath, source: "path" } : { path: null, source: "missing", note: "missing" },
	});
}

describe("SqzClient", () => {
	test("resolves binary in priority order: settings -> SQZ_BIN -> PATH -> standard -> missing", () => {
		const existing = new Set(["/custom/sqz", "/env/sqz", "/usr/bin/sqz", "/home/u/.cargo/bin/sqz"]);
		const exists = (p: string) => existing.has(p);
		const which = (cmd: string) => (cmd === "sqz" ? "/usr/bin/sqz" : null);

		expect(
			new SqzClient({
				loadSettings: () => ({ ...DEFAULT_SETTINGS, binaryPath: "/custom/sqz" }),
				env: { SQZ_BIN: "/env/sqz" },
				homeDir: "/home/u",
				platform: "linux",
				exists,
				which,
			}).binary,
		).toEqual({ path: "/custom/sqz", source: "settings" });

		expect(
			new SqzClient({
				loadSettings: () => DEFAULT_SETTINGS,
				env: { SQZ_BIN: "/env/sqz" },
				homeDir: "/home/u",
				platform: "linux",
				exists,
				which,
			}).binary,
		).toEqual({ path: "/env/sqz", source: "env" });

		expect(
			new SqzClient({
				loadSettings: () => DEFAULT_SETTINGS,
				env: {},
				homeDir: "/home/u",
				platform: "linux",
				exists,
				which,
			}).binary,
		).toEqual({ path: "/usr/bin/sqz", source: "path" });

		expect(
			new SqzClient({
				loadSettings: () => DEFAULT_SETTINGS,
				env: {},
				homeDir: "/home/u",
				platform: "linux",
				exists,
				which: () => null,
			}).binary,
		).toEqual({ path: "/home/u/.cargo/bin/sqz", source: "standard" });

		expect(
			new SqzClient({
				loadSettings: () => DEFAULT_SETTINGS,
				env: {},
				homeDir: "/home/u",
				platform: "linux",
				exists: () => false,
				which: () => null,
			}).binary.path,
		).toBeNull();
	});

	test("merges user lockfile, project overrides, and env fallbacks on refresh", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sqz-omp-settings-"));
		try {
			const homeDir = path.join(tmp, "home");
			const projectDir = path.join(tmp, "repo");
			fs.mkdirSync(path.join(homeDir, ".omp", "plugins"), { recursive: true });
			fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });

			fs.writeFileSync(
				path.join(homeDir, ".omp", "plugins", "omp-plugins.lock.json"),
				JSON.stringify({ plugins: {}, settings: { "sqz-omp": { mode: "safe", minBytes: 500 } } }),
			);
			fs.writeFileSync(
				path.join(projectDir, ".omp", "plugin-overrides.json"),
				JSON.stringify({ settings: { "sqz-omp": { minLines: 10 } } }),
			);

			const client = new SqzClient({
				cwd: projectDir,
				homeDir,
				env: { SQZ_BIN: "/env/sqz", SQZ_OMP_ABBREV: "true" },
				exists: () => false,
				which: () => null,
			});

			expect(client.settings).toEqual({
				binaryPath: "/env/sqz",
				mode: "safe",
				abbrev: true,
				minBytes: 500,
				minLines: 10,
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	test("normalizes and extracts §ref tokens from a single parser", () => {
		expect(normalizeRefArg("  §ref:ABCD1234:L10-20§  ")).toBe("ABCD1234");
		expect(normalizeRefArg("deadbeef")).toBe("deadbeef");
		expect(extractRefTokens("a §ref:ABCD1234§ b §ref:9988:L1-5§")).toEqual([
			{ full: "§ref:ABCD1234§", hash: "abcd1234" },
			{ full: "§ref:9988:L1-5§", hash: "9988" },
		]);
	});
});

describe("SqzSession", () => {
	test("skips pty, async, named service, sqz commands, already-sqz, and short outputs", async () => {
		const calls: string[][] = [];
		const session = new SqzSession(
			makeClient(async (_bin, args) => {
				calls.push(args);
				return { stdout: "compressed", stderr: "", exitCode: 0, timedOut: false };
			}),
		);

		const longText = Array.from({ length: 12 }, (_, i) => `row ${i}: verbose line content`).join("\n");
		const skippedEvents: BashToolResultEvent[] = [
			makeBashEvent({ input: { command: "vim", pty: true }, content: [{ type: "text", text: longText }] }),
			makeBashEvent({ input: { command: "sleep 5", async: true }, content: [{ type: "text", text: longText }] }),
			makeBashEvent({ input: { command: "npm run dev", name: "srv" }, content: [{ type: "text", text: longText }] }),
			makeBashEvent({ input: { command: "sqz gain" }, content: [{ type: "text", text: longText }] }),
			makeBashEvent({
				input: { command: "git log | sqz compress --cmd git" },
				content: [{ type: "text", text: longText }],
			}),
			makeBashEvent({ content: [{ type: "text", text: "§ref:1234abcd§\n" + longText }] }),
			makeBashEvent({ content: [{ type: "text", text: "ok\ndone" }] }),
		];

		for (const ev of skippedEvents) {
			expect(await session.compressToolResult(ev, "/repo")).toBeUndefined();
		}
		expect(calls).toHaveLength(0);

		// Quoted mentions of `sqz` must NOT trigger isSqzCommand false positives.
		const nonSqzQuoted = [
			'echo "see | sqz in docs"',
			"git log --grep='run sqz stats' -n 5",
			'bun -e \'console.log("run sqz doctor")\'',
		];
		for (const cmd of nonSqzQuoted) {
			await session.compressToolResult(
				makeBashEvent({ input: { command: cmd }, content: [{ type: "text", text: longText }] }),
				"/repo",
			);
		}
		expect(calls).toHaveLength(3);
	});

	test("compresses with --cmd and --no-abbrev, preserves OMP footers, isError, and images", async () => {
		const calls: Array<{ args: string[]; options?: SqzExecOptions }> = [];
		const session = new SqzSession(
			makeClient(async (_bin, args, options) => {
				calls.push({ args, options });
				return { stdout: "compressed summary\n", stderr: "", exitCode: 0, timedOut: false };
			}),
		);

		const longBody = Array.from({ length: 20 }, (_, i) => `warning ${i}: repeated text in src/foo.ts`).join("\n");
		const footer = [
			"Wall time: 1.42 seconds",
			"(output truncated)",
			"[raw output: artifact://17]",
			"",
			"Command exited with code 101",
		].join("\n");
		const imgBlock = { type: "image" as const, data: "abc", mimeType: "image/png" };

		const res = await session.compressToolResult(
			makeBashEvent({
				input: { command: 'cd "packages/app" && FOO=1 cargo.exe test' },
				content: [{ type: "text", text: `${longBody}\n\n${footer}` }, imgBlock],
				details: { wallTimeMs: 1420, meta: { truncation: { artifactId: "17" } } } as never,
				isError: true,
			}),
			"/repo",
		);

		expect(calls).toHaveLength(1);
		expect(calls[0]!.args).toEqual(["compress", "--cmd", "cargo", "--mode", "auto", "--no-abbrev"]);
		expect(calls[0]!.options?.stdin).toBe(longBody);
		expect(res?.isError).toBe(true);
		expect(res?.content).toEqual([{ type: "text", text: `compressed summary\n\n${footer}` }, imgBlock]);
		expect(res?.details).toEqual({
			wallTimeMs: 1420,
			meta: {
				truncation: { artifactId: "17" },
				minimized: {
					filter: `sqz -${Math.round(((Buffer.byteLength(longBody, "utf8") - Buffer.byteLength("compressed summary", "utf8")) / Buffer.byteLength(longBody, "utf8")) * 100)}%`,
					inputBytes: Buffer.byteLength(longBody, "utf8"),
					outputBytes: Buffer.byteLength("compressed summary", "utf8"),
					artifactId: "17",
				},
			},
		});
	});

	test("forwards --lossless and --no-cache from command prefix and input.env", async () => {
		const calls: string[][] = [];
		const session = new SqzSession(
			makeClient(async (_bin, args) => {
				calls.push(args);
				return { stdout: "compressed", stderr: "", exitCode: 0, timedOut: false };
			}),
		);
		const longBody = Array.from({ length: 12 }, (_, i) => `row ${i}: repeated log line payload`).join("\n");

		await session.compressToolResult(
			makeBashEvent({
				input: { command: "SQZ_LOSSLESS=1 cargo test" },
				content: [{ type: "text", text: longBody }],
			}),
			"/repo",
		);
		await session.compressToolResult(
			makeBashEvent({
				input: { command: "cd sub && env SQZ_NO_DEDUP=1 git status" },
				content: [{ type: "text", text: longBody }],
			}),
			"/repo",
		);
		await session.compressToolResult(
			makeBashEvent({
				input: { command: "git diff", env: { SQZ_LOSSLESS: "1", SQZ_NO_DEDUP: "true" } },
				content: [{ type: "text", text: longBody }],
			}),
			"/repo",
		);

		await session.compressToolResult(
			makeBashEvent({
				input: { command: "git log -n 6 --stat" },
				content: [{ type: "text", text: longBody }],
			}),
			"/repo",
		);
		await session.compressToolResult(
			makeBashEvent({
				input: { command: "cd sub && git show --name-only HEAD" },
				content: [{ type: "text", text: longBody }],
			}),
			"/repo",
		);
		await session.compressToolResult(
			makeBashEvent({
				input: { command: "SQZ_LOSSLESS=0 git diff --numstat" },
				content: [{ type: "text", text: longBody }],
			}),
			"/repo",
		);

		expect(calls).toEqual([
			["compress", "--cmd", "cargo", "--mode", "auto", "--no-abbrev", "--lossless"],
			["compress", "--cmd", "git", "--mode", "auto", "--no-abbrev", "--no-cache"],
			["compress", "--cmd", "git", "--mode", "auto", "--no-abbrev", "--no-cache", "--lossless"],
			["compress", "--cmd", "git", "--mode", "auto", "--no-abbrev", "--lossless"],
			["compress", "--cmd", "git", "--mode", "auto", "--no-abbrev", "--lossless"],
			["compress", "--cmd", "git", "--mode", "auto", "--no-abbrev"],
		]);
	});

	test("keeps §ref in active epoch, returns raw body without spawning expand after resetEpoch, and honors recordExpandedRef", async () => {
		const calls: string[][] = [];
		let compressCount = 0;
		const session = new SqzSession(
			makeClient(async (_bin, args) => {
				calls.push(args);
				compressCount++;
				return {
					stdout: compressCount === 1 ? "first compressed" : "§ref:183a6c4213be8a79§",
					stderr: "",
					exitCode: 0,
					timedOut: false,
				};
			}),
		);

		const longBody = Array.from({ length: 18 }, (_, i) => `line ${i}: repeated output payload`).join("\n");
		const event = makeBashEvent({ content: [{ type: "text", text: longBody }] });

		// Run 1: compressed & recorded in active epoch
		const r1 = await session.compressToolResult(event, "/repo");
		expect(r1?.content[0]).toEqual({ type: "text", text: "first compressed" });

		// Run 2 (same epoch): §ref kept
		const r2 = await session.compressToolResult(event, "/repo");
		expect(r2?.content[0]).toEqual({ type: "text", text: "§ref:183a6c4213be8a79§" });

		// Compaction clears epoch
		session.resetEpoch();

		// Run 3 (new epoch): unseen §ref returns undefined (keeps raw body in RAM, zero expand spawn) and seeds epoch
		const r3 = await session.compressToolResult(event, "/repo");
		expect(r3).toBeUndefined();
		expect(calls.some(a => a[0] === "expand")).toBe(false);

		// Run 4 (same post-compaction epoch): §ref now valid again
		const r4 = await session.compressToolResult(event, "/repo");
		expect(r4?.content[0]).toEqual({ type: "text", text: "§ref:183a6c4213be8a79§" });

		// After another compaction, manual recordExpandedRef restores §ref validity
		session.resetEpoch();
		session.recordExpandedRef("§ref:183a6c4213be8a79§");
		const r5 = await session.compressToolResult(event, "/repo");
		expect(r5?.content[0]).toEqual({ type: "text", text: "§ref:183a6c4213be8a79§" });
	});

	test("degrades cleanly when sqz fails or compressed output is not smaller", async () => {
		const failing = new SqzSession(
			makeClient(async () => ({ stdout: "", stderr: "boom", exitCode: 2, timedOut: false })),
		);
		const longBody = Array.from({ length: 12 }, (_, i) => `row ${i}`).join("\n");
		expect(await failing.compressToolResult(makeBashEvent({ content: [{ type: "text", text: longBody }] }), "/repo")).toBeUndefined();

		const larger = new SqzSession(
			makeClient(async () => ({ stdout: `${longBody}\nextra`, stderr: "", exitCode: 0, timedOut: false })),
		);
		expect(await larger.compressToolResult(makeBashEvent({ content: [{ type: "text", text: longBody }] }), "/repo")).toBeUndefined();
	});

	test("injects system guide deterministically before <project-context> and skips revive/disabled/duplicates", () => {
		const session = new SqzSession(makeClient(async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false })));
		const base = ["System instructions", "<project-context>\ninfo\n</project-context>"];

		expect(session.prepareSystemPrompt(base, "revive")).toBeUndefined();

		const injected = session.prepareSystemPrompt(base, "prompt");
		expect(base).toHaveLength(2);
		expect(injected?.[1]).toContain(SQZ_GUIDE_MARKER);
		expect(injected?.[1]).toContain("read artifact://N");
		expect(injected?.[1]).toContain("sqz_expand");
		expect(injected?.[2]).toBe("<project-context>\ninfo\n</project-context>");
		expect(session.prepareSystemPrompt(injected!, "prompt")).toBeUndefined();

		session.setEnabled(false);
		expect(session.prepareSystemPrompt(base, "prompt")).toBeUndefined();
	});
});

describe("sqzOmpExtension integration", () => {
	test("wires session lifecycle, before_agent_start, tool_result, /sqz toggle persistence, and tools", async () => {
		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
		const tools = new Map<string, ToolDefinition>();
		const commands = new Map<string, RegisteredCommand>();
		const appended: Array<{ type: string; data: unknown }> = [];
		const notifications: Array<{ msg: string; level?: string }> = [];
		const branchEntries: Array<{ type: string; customType?: string; data?: unknown }> = [];

		const mockPi = {
			zod: {
				object: (shape: unknown) => shape,
				string: () => ({ min: () => ({ describe: () => ({}) }) }),
				number: () => ({
					int: () => ({ min: () => ({ max: () => ({ optional: () => ({ describe: () => ({}) }) }) }) }),
				}),
			},
			setLabel() {},
			on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
			},
			registerTool(tool: ToolDefinition) {
				tools.set(tool.name, tool);
			},
			registerCommand(name: string, cmd: Omit<RegisteredCommand, "name">) {
				commands.set(name, { name, ...cmd });
			},
			appendEntry(customType: string, data?: unknown) {
				appended.push({ type: customType, data });
				branchEntries.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		const runnerCalls: string[][] = [];
		const runner: SqzRunner = async (_bin, args) => {
			runnerCalls.push(args);
			if (args[0] === "compress") return { stdout: "short summary", stderr: "", exitCode: 0, timedOut: false };
			if (args[0] === "expand") return { stdout: "full expanded", stderr: "", exitCode: 0, timedOut: false };
			if (args[0] === "recall") return { stdout: "1. hit", stderr: "", exitCode: 0, timedOut: false };
			if (args[0] === "doctor") return { stdout: "healthy", stderr: "", exitCode: 0, timedOut: false };
			return { stdout: "ok", stderr: "", exitCode: 0, timedOut: false };
		};

		sqzOmpExtension(mockPi, {
			runner,
			loadSettings: () => ({ ...DEFAULT_SETTINGS, minBytes: 10, minLines: 2 }),
			resolveBinary: () => ({ path: "/bin/sqz", source: "path" }),
		});

		const ctx = {
			cwd: "/repo",
			hasUI: true,
			agent: { kind: "main", id: "main", name: "main", depth: 0 },
			sessionManager: { getBranch: () => branchEntries },
			ui: {
				notify(msg: string, level?: string) {
					notifications.push({ msg, level });
				},
			},
		} as unknown as ExtensionContext;

		expect(tools.get("sqz_expand")?.loadMode).toBe("essential");
		expect(tools.get("sqz_recall")?.loadMode).toBe("discoverable");

		await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);

		expect(
			await handlers.get("before_agent_start")?.[0]?.(
				{ type: "before_agent_start", prompt: "", systemPrompt: ["base", "<project-context/>"], reason: "revive" },
				ctx,
			),
		).toBeUndefined();

		const promptEvent: BeforeAgentStartEvent = {
			type: "before_agent_start",
			prompt: "hi",
			systemPrompt: ["base", "<project-context/>"],
		};
		const promptRes = (await handlers.get("before_agent_start")?.[0]?.(promptEvent, ctx)) as {
			systemPrompt: string[];
		};
		expect(promptRes.systemPrompt[1]).toContain(SQZ_GUIDE_MARKER);

		const sqzCmd = commands.get("sqz")!;
		await sqzCmd.handler("off", ctx as ExtensionCommandContext);
		expect(appended).toEqual([{ type: "sqz-omp-state", data: { enabled: false } }]);
		expect(await handlers.get("before_agent_start")?.[0]?.(promptEvent, ctx)).toBeUndefined();
		expect(
			await handlers.get("tool_result")?.[0]?.(
				makeBashEvent({ content: [{ type: "text", text: "a very long output line\n".repeat(10) }] }),
				ctx,
			),
		).toBeUndefined();

		await sqzCmd.handler("on", ctx as ExtensionCommandContext);
		expect(appended[1]).toEqual({ type: "sqz-omp-state", data: { enabled: true } });

		const activeBash = (await handlers.get("tool_result")?.[0]?.(
			makeBashEvent({ content: [{ type: "text", text: "a very long output line\n".repeat(10) }] }),
			ctx,
		)) as { content: Array<{ type: string; text: string }> };
		expect(activeBash.content[0]).toEqual({ type: "text", text: "short summary" });

		const expandRes = await tools.get("sqz_expand")!.execute("1", { ref: "§ref:abcd1234§" } as never, undefined, undefined, ctx);
		expect(expandRes.content[0]).toEqual({ type: "text", text: "full expanded" });

		const recallRes = await tools.get("sqz_recall")!.execute("2", { query: "timeout", limit: 3 } as never, undefined, undefined, ctx);
		expect(recallRes.content[0]).toEqual({ type: "text", text: "1. hit" });

		await sqzCmd.handler("doctor", ctx as ExtensionCommandContext);
		expect(notifications.at(-1)?.msg).toContain("healthy");
		expect(runnerCalls.some(args => args[0] === "doctor")).toBe(true);
	});
});

describe("release script", () => {
	test("resolves current, bumped, v-prefixed, and rejects invalid versions", () => {
		expect(resolveTargetVersion("0.1.0", "")).toBe("0.1.0");
		expect(resolveTargetVersion("0.1.0", "patch")).toBe("0.1.1");
		expect(resolveTargetVersion("0.1.0", "minor")).toBe("0.2.0");
		expect(resolveTargetVersion("0.1.0", "major")).toBe("1.0.0");
		expect(resolveTargetVersion("0.1.0", "v0.2.3-rc.1")).toBe("0.2.3-rc.1");
		expect(() => resolveTargetVersion("0.1.0", "not-semver")).toThrow(/Invalid version argument/);
	});
});
