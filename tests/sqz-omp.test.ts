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
import {
	compressBashToolResult,
	EpochTracker,
	evaluateBashToolResult,
	extractBaseCommand,
	isSqzCommand,
	sha256Hex,
	splitOmpBashFooters,
} from "../src/bash-compressor.js";
import sqzOmpExtension from "../src/extension.js";
import { injectSqzSystemGuide, SQZ_GUIDE_MARKER, SQZ_SYSTEM_GUIDE } from "../src/prompt-guide.js";
import { DEFAULT_SETTINGS, loadPluginSettings, type SqzOmpSettings } from "../src/settings.js";
import { resolveSqzBinary, type SqzExecOptions, type SqzExecResult, type SqzRunner } from "../src/sqz-cli.js";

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

describe("splitOmpBashFooters", () => {
	test("separates wall time, exit code, and artifact footers", () => {
		const raw = [
			"error[E0308]: mismatched types",
			"  --> src/main.rs:12:5",
			"",
			"Wall time: 1.42 seconds",
			"(output truncated)",
			"[raw output: artifact://17]",
			"",
			"Command exited with code 101",
		].join("\n");

		const { body, footer } = splitOmpBashFooters(raw);
		expect(body).toBe("error[E0308]: mismatched types\n  --> src/main.rs:12:5");
		expect(footer).toBe(
			[
				"Wall time: 1.42 seconds",
				"(output truncated)",
				"[raw output: artifact://17]",
				"",
				"Command exited with code 101",
			].join("\n"),
		);
	});

	test("separates Full output artifact and timeout notices", () => {
		const raw = "ok line\n\n[Command timed out after 30 seconds]\nFull output: artifact://9";
		const { body, footer } = splitOmpBashFooters(raw);
		expect(body).toBe("ok line");
		expect(footer).toBe("[Command timed out after 30 seconds]\nFull output: artifact://9");
	});

	test("leaves text without OMP footers untouched", () => {
		const raw = "hello\nworld\nexit code 0 in log";
		const { body, footer } = splitOmpBashFooters(raw);
		expect(body).toBe(raw);
		expect(footer).toBe("");
	});
});

describe("extractBaseCommand and isSqzCommand", () => {
	test("strips env vars, leading cd, paths, and .exe", () => {
		expect(extractBaseCommand("RUST_LOG=debug cargo test --workspace")).toBe("cargo");
		expect(extractBaseCommand('cd "packages/app" && /usr/bin/git.exe status')).toBe("git");
		expect(extractBaseCommand("C:\\tools\\bun.exe test")).toBe("bun");
	});

	test("detects direct and piped sqz invocations", () => {
		expect(isSqzCommand("sqz stats --breakdown")).toBe(true);
		expect(isSqzCommand("C:/Users/me/.cargo/bin/sqz.exe recall timeout")).toBe(true);
		expect(isSqzCommand("git log | sqz compress --cmd git")).toBe(true);
		expect(isSqzCommand("git status")).toBe(false);
	});
});

describe("evaluateBashToolResult", () => {
	test("skips pty, async, named service, sqz commands, already compressed, and short outputs", () => {
		expect(evaluateBashToolResult(makeBashEvent({ input: { command: "vim", pty: true } }), DEFAULT_SETTINGS).skip).toBe(
			true,
		);
		expect(evaluateBashToolResult(makeBashEvent({ input: { command: "sleep 5", async: true } }), DEFAULT_SETTINGS).skip).toBe(
			true,
		);
		expect(
			evaluateBashToolResult(makeBashEvent({ input: { command: "npm run dev", name: "dev-srv" } }), DEFAULT_SETTINGS).skip,
		).toBe(true);
		expect(evaluateBashToolResult(makeBashEvent({ input: { command: "sqz gain" } }), DEFAULT_SETTINGS).skip).toBe(true);
		expect(
			evaluateBashToolResult(
				makeBashEvent({ content: [{ type: "text", text: "§ref:1234abcd§" }] }),
				DEFAULT_SETTINGS,
			).skip,
		).toBe(true);
		expect(
			evaluateBashToolResult(makeBashEvent({ content: [{ type: "text", text: "ok\ndone" }] }), DEFAULT_SETTINGS).skip,
		).toBe(true);
	});

	test("allows long or multi-line isError outputs", () => {
		const evalError = evaluateBashToolResult(makeBashEvent({ isError: true }), DEFAULT_SETTINGS);
		expect(evalError.skip).toBe(false);
	});
});

describe("compressBashToolResult and EpochTracker", () => {
	test("compresses with --cmd and --no-abbrev, preserves isError, images, and footers", async () => {
		const calls: Array<{ binary: string; args: string[]; options?: SqzExecOptions }> = [];
		const runner: SqzRunner = async (binary, args, options) => {
			calls.push({ binary, args, options });
			return { stdout: "compressed summary\n", stderr: "[sqz] saved\n", exitCode: 0, timedOut: false };
		};

		const longBody = Array.from({ length: 20 }, (_, i) => `warning ${i}: repeated text in src/foo.ts`).join("\n");
		const imgBlock = { type: "image" as const, data: "abc", mimeType: "image/png" };
		const event = makeBashEvent({
			input: { command: "FOO=1 cargo test" },
			content: [{ type: "text", text: `${longBody}\n\nCommand exited with code 101` }, imgBlock],
			isError: true,
		});

		const epoch = new EpochTracker();
		const res = await compressBashToolResult(event, {
			binaryPath: "/usr/local/bin/sqz",
			cwd: "/repo",
			settings: DEFAULT_SETTINGS,
			epoch,
			runner,
		});

		expect(calls).toHaveLength(1);
		expect(calls[0]!.args).toEqual(["compress", "--cmd", "cargo", "--mode", "auto", "--no-abbrev"]);
		expect(calls[0]!.options?.stdin).toBe(longBody);
		expect(res?.isError).toBe(true);
		expect(res?.content).toEqual([
			{ type: "text", text: "compressed summary\n\nCommand exited with code 101" },
			imgBlock,
		]);
		expect(epoch.hasBody(sha256Hex(longBody))).toBe(true);
	});

	test("keeps §ref in same epoch and auto-expands after compaction clears epoch", async () => {
		const longBody = Array.from({ length: 18 }, (_, i) => `line ${i}: repeated output payload`).join("\n");
		const inv: string[][] = [];
		let compressCount = 0;

		const runner: SqzRunner = async (_binary, args) => {
			inv.push(args);
			if (args[0] === "compress") {
				compressCount++;
				if (compressCount === 1) {
					return { stdout: "first compressed", stderr: "", exitCode: 0, timedOut: false };
				}
				return { stdout: "§ref:183a6c4213be8a79§", stderr: "", exitCode: 0, timedOut: false };
			}
			if (args[0] === "expand") {
				return { stdout: "expanded exact body", stderr: "", exitCode: 0, timedOut: false };
			}
			return { stdout: "", stderr: "", exitCode: 1, timedOut: false };
		};

		const epoch = new EpochTracker();
		const event = makeBashEvent({ content: [{ type: "text", text: longBody }] });
		const deps = { binaryPath: "sqz", cwd: "/repo", settings: DEFAULT_SETTINGS, epoch, runner };

		// Run 1: compressed, body recorded in epoch
		const r1 = await compressBashToolResult(event, deps);
		expect(r1?.content[0]).toEqual({ type: "text", text: "first compressed" });

		// Run 2 (same epoch): sqz returns §ref -> kept because body was seen in current epoch
		const r2 = await compressBashToolResult(event, deps);
		expect(r2?.content[0]).toEqual({ type: "text", text: "§ref:183a6c4213be8a79§" });
		expect(inv.filter(a => a[0] === "expand")).toHaveLength(0);

		// Compaction clears epoch
		epoch.clear();

		// Run 3 (new epoch): unseen §ref triggers sqz expand automatically
		const r3 = await compressBashToolResult(event, deps);
		expect(r3?.content[0]).toEqual({ type: "text", text: "expanded exact body" });
		expect(inv.filter(a => a[0] === "expand")).toEqual([["expand", "183a6c4213be8a79"]]);

		// Run 4 (same post-compaction epoch): §ref now valid again
		const r4 = await compressBashToolResult(event, deps);
		expect(r4?.content[0]).toEqual({ type: "text", text: "§ref:183a6c4213be8a79§" });
	});

	test("degrades cleanly when sqz fails or times out", async () => {
		const runner: SqzRunner = async () => ({ stdout: "", stderr: "boom", exitCode: 2, timedOut: false });
		const longBody = Array.from({ length: 12 }, (_, i) => `row ${i}`).join("\n");
		const res = await compressBashToolResult(makeBashEvent({ content: [{ type: "text", text: longBody }] }), {
			binaryPath: "sqz",
			cwd: "/repo",
			settings: DEFAULT_SETTINGS,
			epoch: new EpochTracker(),
			runner,
		});
		expect(res).toBeUndefined();
	});

	test("forwards --lossless and --no-cache from leading command env or input.env", async () => {
		const calls: string[][] = [];
		const runner: SqzRunner = async (_bin, args) => {
			calls.push(args);
			return { stdout: "compressed", stderr: "", exitCode: 0, timedOut: false };
		};
		const longBody = Array.from({ length: 12 }, (_, i) => `row ${i}: verbose payload`).join("\n");
		const deps = {
			binaryPath: "sqz",
			cwd: "/repo",
			settings: DEFAULT_SETTINGS,
			epoch: new EpochTracker(),
			runner,
		};

		await compressBashToolResult(
			makeBashEvent({
				input: { command: "cd packages/app && SQZ_LOSSLESS=1 SQZ_NO_DEDUP=1 cargo test" },
				content: [{ type: "text", text: longBody }],
			}),
			deps,
		);
		expect(calls[0]).toEqual([
			"compress",
			"--cmd",
			"cargo",
			"--mode",
			"auto",
			"--no-abbrev",
			"--no-cache",
			"--lossless",
		]);

		await compressBashToolResult(
			makeBashEvent({
				input: {
					command: "SQZ_NO_DEDUP=0 env SQZ_LOSSLESS=true git status",
					env: { SQZ_NO_DEDUP: "1" },
				},
				content: [{ type: "text", text: longBody }],
			}),
			deps,
		);
		expect(calls[1]).toEqual([
			"compress",
			"--cmd",
			"git",
			"--mode",
			"auto",
			"--no-abbrev",
			"--lossless",
		]);

		await compressBashToolResult(
			makeBashEvent({
				input: {
					command: "git diff",
					env: { SQZ_LOSSLESS: "1", SQZ_NO_DEDUP: "true" },
				},
				content: [{ type: "text", text: longBody }],
			}),
			deps,
		);
		expect(calls[2]).toEqual([
			"compress",
			"--cmd",
			"git",
			"--mode",
			"auto",
			"--no-abbrev",
			"--no-cache",
			"--lossless",
		]);
	});
});

describe("resolveSqzBinary and loadPluginSettings", () => {
	test("prefers settings.binaryPath -> SQZ_BIN -> PATH -> standard paths", () => {
		const existing = new Set(["/custom/sqz", "/env/sqz", "/usr/bin/sqz", "/home/u/.cargo/bin/sqz"]);
		const exists = (p: string) => existing.has(p);
		const which = (cmd: string) => (cmd === "sqz" ? "/usr/bin/sqz" : null);

		expect(
			resolveSqzBinary({
				binaryPath: "/custom/sqz",
				env: { SQZ_BIN: "/env/sqz" },
				homeDir: "/home/u",
				platform: "linux",
				exists,
				which,
			}),
		).toEqual({ path: "/custom/sqz", source: "settings" });

		expect(
			resolveSqzBinary({
				binaryPath: "",
				env: { SQZ_BIN: "/env/sqz" },
				homeDir: "/home/u",
				platform: "linux",
				exists,
				which,
			}),
		).toEqual({ path: "/env/sqz", source: "env" });

		expect(
			resolveSqzBinary({
				binaryPath: "",
				env: {},
				homeDir: "/home/u",
				platform: "linux",
				exists,
				which,
			}),
		).toEqual({ path: "/usr/bin/sqz", source: "path" });

		expect(
			resolveSqzBinary({
				binaryPath: "",
				env: {},
				homeDir: "/home/u",
				platform: "linux",
				exists,
				which: () => null,
			}),
		).toEqual({ path: "/home/u/.cargo/bin/sqz", source: "standard" });

		expect(
			resolveSqzBinary({
				binaryPath: "",
				env: {},
				homeDir: "/home/u",
				platform: "linux",
				exists: () => false,
				which: () => null,
			}).path,
		).toBeNull();
	});

	test("merges global lockfile, project overrides, and env fallbacks", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sqz-omp-settings-"));
		try {
			const homeDir = path.join(tmp, "home");
			const projectDir = path.join(tmp, "repo");
			fs.mkdirSync(path.join(homeDir, ".omp", "plugins"), { recursive: true });
			fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });

			fs.writeFileSync(
				path.join(homeDir, ".omp", "plugins", "omp-plugins.lock.json"),
				JSON.stringify({
					plugins: {},
					settings: {
						"sqz-omp": { mode: "safe", minBytes: 500 },
					},
				}),
			);
			fs.writeFileSync(
				path.join(projectDir, ".omp", "plugin-overrides.json"),
				JSON.stringify({
					settings: {
						"sqz-omp": { minLines: 10 },
					},
				}),
			);

			const loaded = loadPluginSettings({
				cwd: projectDir,
				homeDir,
				env: { SQZ_BIN: "/env/sqz", SQZ_OMP_ABBREV: "true" },
			});

			expect(loaded).toEqual({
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
});

describe("injectSqzSystemGuide", () => {
	test("inserts deterministically before <project-context> without mutating or duplicating", () => {
		const base = ["System instructions", "<project-context>\ninfo\n</project-context>"];
		const updated = injectSqzSystemGuide(base);
		expect(base).toHaveLength(2);
		expect(updated).toEqual(["System instructions", SQZ_SYSTEM_GUIDE, "<project-context>\ninfo\n</project-context>"]);
		expect(SQZ_SYSTEM_GUIDE.startsWith(SQZ_GUIDE_MARKER)).toBe(true);
		expect(injectSqzSystemGuide(updated)).toEqual(updated);
	});
});

describe("sqzOmpExtension integration", () => {
	test("wires before_agent_start, tool_result, compaction, /sqz toggle persistence, and tools", async () => {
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

		const settings: SqzOmpSettings = { ...DEFAULT_SETTINGS, minBytes: 10, minLines: 2 };
		sqzOmpExtension(mockPi, {
			runner,
			loadSettings: () => settings,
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

		// before_agent_start skips revive, injects on prompt
		const reviveRes = await handlers.get("before_agent_start")?.[0]?.(
			{ type: "before_agent_start", prompt: "", systemPrompt: ["base", "<project-context/>"], reason: "revive" },
			ctx,
		);
		expect(reviveRes).toBeUndefined();

		const promptEvent: BeforeAgentStartEvent = {
			type: "before_agent_start",
			prompt: "hi",
			systemPrompt: ["base", "<project-context/>"],
		};
		const promptRes = await handlers.get("before_agent_start")?.[0]?.(promptEvent, ctx);
		expect(promptRes.systemPrompt[1]).toContain(SQZ_GUIDE_MARKER);

		// /sqz off disables prompt injection and bash compression, persisted via appendEntry
		const sqzCmd = commands.get("sqz")!;
		await sqzCmd.handler("off", ctx as ExtensionCommandContext);
		expect(appended).toEqual([{ type: "sqz-omp-state", data: { enabled: false } }]);

		const disabledPromptRes = await handlers.get("before_agent_start")?.[0]?.(promptEvent, ctx);
		expect(disabledPromptRes).toBeUndefined();

		const skippedBash = await handlers.get("tool_result")?.[0]?.(
			makeBashEvent({ content: [{ type: "text", text: "a very long output line\n".repeat(10) }] }),
			ctx,
		);
		expect(skippedBash).toBeUndefined();

		// /sqz on re-enables and persists
		await sqzCmd.handler("on", ctx as ExtensionCommandContext);
		expect(appended[1]).toEqual({ type: "sqz-omp-state", data: { enabled: true } });

		const activeBash = await handlers.get("tool_result")?.[0]?.(
			makeBashEvent({ content: [{ type: "text", text: "a very long output line\n".repeat(10) }] }),
			ctx,
		);
		expect(activeBash?.content[0]).toEqual({ type: "text", text: "short summary" });

		// Tool execution
		const expandRes = await tools.get("sqz_expand")!.execute("1", { ref: "§ref:abcd1234§" } as never, undefined, undefined, ctx);
		expect(expandRes.content[0]).toEqual({ type: "text", text: "full expanded" });

		const recallRes = await tools.get("sqz_recall")!.execute("2", { query: "timeout", limit: 3 } as never, undefined, undefined, ctx);
		expect(recallRes.content[0]).toEqual({ type: "text", text: "1. hit" });

		await sqzCmd.handler("doctor", ctx as ExtensionCommandContext);
		expect(notifications.at(-1)?.msg).toContain("healthy");
		expect(runnerCalls.some(args => args[0] === "doctor")).toBe(true);
	});
});
