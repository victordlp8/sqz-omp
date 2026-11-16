import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SqzMode } from "./settings.js";

export type BinarySource = "settings" | "env" | "path" | "standard" | "missing";

export interface ResolvedSqzBinary {
	path: string | null;
	source: BinarySource;
	note?: string;
}

export interface ResolveBinaryOptions {
	binaryPath?: string;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	platform?: NodeJS.Platform;
	which?: (cmd: string) => string | null;
	exists?: (filePath: string) => boolean;
}

function defaultExists(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function expandHome(filePath: string, homeDir: string, pathApi: typeof path.posix): string {
	if (filePath === "~") return homeDir;
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return pathApi.join(homeDir, filePath.slice(2));
	}
	return filePath;
}

/**
 * Resolve the external `sqz` executable in priority order:
 * 1. Explicit plugin setting (`binaryPath`)
 * 2. `SQZ_BIN` environment variable
 * 3. `PATH` lookup
 * 4. Standard cargo/local/homebrew install locations
 */
export function resolveSqzBinary(options: ResolveBinaryOptions = {}): ResolvedSqzBinary {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();
	const platform = options.platform ?? process.platform;
	const pathApi = platform === "win32" ? path.win32 : path.posix;
	const which = options.which ?? ((cmd: string) => Bun.which(cmd));
	const exists = options.exists ?? defaultExists;

	const notes: string[] = [];

	const tryCandidate = (raw: string | undefined, source: Exclude<BinarySource, "missing">): ResolvedSqzBinary | null => {
		const trimmed = raw?.trim();
		if (!trimmed) return null;
		const expanded = expandHome(trimmed, homeDir, pathApi);
		if (exists(expanded)) {
			return { path: expanded, source };
		}
		if (!pathApi.isAbsolute(expanded)) {
			const resolved = which(expanded);
			if (resolved && exists(resolved)) {
				return { path: resolved, source };
			}
		}
		notes.push(`Configured ${source} sqz path not found: ${expanded}`);
		return null;
	};

	const fromSetting = tryCandidate(options.binaryPath, "settings");
	if (fromSetting) return fromSetting;

	const envBin = env.SQZ_BIN?.trim();
	if (envBin && envBin !== options.binaryPath?.trim()) {
		const fromEnv = tryCandidate(envBin, "env");
		if (fromEnv) return fromEnv;
	}

	const onPath = which("sqz");
	if (onPath && exists(onPath)) {
		return { path: onPath, source: "path", ...(notes.length > 0 ? { note: notes.join("; ") } : {}) };
	}

	const standardCandidates =
		platform === "win32"
			? [
					pathApi.join(homeDir, ".cargo", "bin", "sqz.exe"),
					pathApi.join(homeDir, ".local", "bin", "sqz.exe"),
					...(env.LOCALAPPDATA ? [pathApi.join(env.LOCALAPPDATA, "sqz", "sqz.exe")] : []),
				]
			: [
					pathApi.join(homeDir, ".cargo", "bin", "sqz"),
					pathApi.join(homeDir, ".local", "bin", "sqz"),
					"/opt/homebrew/bin/sqz",
					"/usr/local/bin/sqz",
				];
	for (const candidate of standardCandidates) {
		if (exists(candidate)) {
			return { path: candidate, source: "standard", ...(notes.length > 0 ? { note: notes.join("; ") } : {}) };
		}
	}

	notes.push("sqz binary not found in settings, SQZ_BIN, PATH, or standard bin directories");
	return { path: null, source: "missing", note: notes.join("; ") };
}

export interface SqzExecOptions {
	cwd?: string;
	stdin?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
}

export interface SqzExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	timedOut: boolean;
}
export type SqzRunner = (binaryPath: string, args: string[], options?: SqzExecOptions) => Promise<SqzExecResult>;

const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Execute `sqz` directly via `Bun.spawn` (required because `pi.exec` does not support stdin).
 */
export const runSqz: SqzRunner = async (binaryPath, args, options = {}) => {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const proc = Bun.spawn([binaryPath, ...args], {
		cwd: options.cwd,
		stdin: options.stdin !== undefined ? new TextEncoder().encode(options.stdin) : "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: options.env ?? process.env,
	});

	let timedOut = false;
	let timer: NodeJS.Timeout | undefined;
	const onAbort = () => {
		try {
			proc.kill();
		} catch {
			// Process may already have exited.
		}
	};

	if (options.signal) {
		if (options.signal.aborted) {
			onAbort();
		} else {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}
	}

	if (timeoutMs > 0) {
		timer = setTimeout(() => {
			timedOut = true;
			onAbort();
		}, timeoutMs);
	}

	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { stdout, stderr, exitCode, timedOut };
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
};

export interface CompressOptions {
	cmd: string;
	mode: SqzMode;
	abbrev: boolean;
	cwd?: string;
	noCache?: boolean;
	lossless?: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export async function compressWithSqz(
	runner: SqzRunner,
	binaryPath: string,
	text: string,
	options: CompressOptions,
): Promise<SqzExecResult> {
	const args = ["compress", "--cmd", options.cmd, "--mode", options.mode];
	if (!options.abbrev) args.push("--no-abbrev");
	if (options.noCache) args.push("--no-cache");
	if (options.lossless) args.push("--lossless");

	return runner(binaryPath, args, {
		cwd: options.cwd,
		stdin: text,
		timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		signal: options.signal,
	});
}

export function normalizeRefArg(ref: string): string {
	const trimmed = ref.trim();
	const match = /^§ref:([0-9a-fA-F]+)(?::L\d+-\d+)?§$/.exec(trimmed);
	return match?.[1] ?? trimmed;
}

export async function expandWithSqz(
	runner: SqzRunner,
	binaryPath: string,
	ref: string,
	cwd?: string,
	signal?: AbortSignal,
): Promise<SqzExecResult> {
	return runner(binaryPath, ["expand", normalizeRefArg(ref)], {
		cwd,
		timeoutMs: DEFAULT_TIMEOUT_MS,
		signal,
	});
}

export async function recallWithSqz(
	runner: SqzRunner,
	binaryPath: string,
	query: string,
	limit = 5,
	cwd?: string,
	signal?: AbortSignal,
): Promise<SqzExecResult> {
	return runner(binaryPath, ["recall", "--limit", String(limit), query], {
		cwd,
		timeoutMs: DEFAULT_TIMEOUT_MS,
		signal,
	});
}

export async function doctorWithSqz(runner: SqzRunner, binaryPath: string, cwd?: string): Promise<SqzExecResult> {
	return runner(binaryPath, ["doctor"], { cwd, timeoutMs: 10_000 });
}

export async function statsWithSqz(
	runner: SqzRunner,
	binaryPath: string,
	cwd?: string,
	extraArgs: string[] = [],
): Promise<SqzExecResult> {
	return runner(binaryPath, ["stats", ...extraArgs], { cwd, timeoutMs: 10_000 });
}

export async function gainWithSqz(
	runner: SqzRunner,
	binaryPath: string,
	cwd?: string,
	extraArgs: string[] = [],
): Promise<SqzExecResult> {
	return runner(binaryPath, ["gain", ...extraArgs], { cwd, timeoutMs: 10_000 });
}
