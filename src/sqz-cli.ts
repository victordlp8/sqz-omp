import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type SqzMode = "auto" | "safe" | "default" | "aggressive";
export type BinarySource = "settings" | "env" | "path" | "standard" | "missing";

export interface SqzOmpSettings {
	binaryPath: string;
	mode: SqzMode;
	abbrev: boolean;
	minBytes: number;
	minLines: number;
}

export interface ResolvedSqzBinary {
	path: string | null;
	source: BinarySource;
	note?: string;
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

export interface SqzCompressOptions {
	cmd: string;
	cwd?: string;
	noCache?: boolean;
	lossless?: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface SqzClientOptions {
	cwd?: string;
	runner?: SqzRunner;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	platform?: NodeJS.Platform;
	which?: (cmd: string) => string | null;
	exists?: (filePath: string) => boolean;
	loadSettings?: (cwd: string) => SqzOmpSettings;
	resolveBinary?: (settings: SqzOmpSettings) => ResolvedSqzBinary;
}

export interface ParsedRefToken {
	full: string;
	hash: string;
}

export const PLUGIN_NAME = "sqz-omp";

export const DEFAULT_SETTINGS: SqzOmpSettings = {
	binaryPath: "",
	mode: "auto",
	abbrev: false,
	minBytes: 300,
	minLines: 6,
};

const VALID_MODES: Record<SqzMode, true> = {
	auto: true,
	safe: true,
	default: true,
	aggressive: true,
};

const DEFAULT_TIMEOUT_MS = 5_000;
const SUBCOMMAND_TIMEOUT_MS = 10_000;
const REF_TOKEN_SOURCE = "§ref:([0-9a-fA-F]+)(?::L\\d+-\\d+)?§";

export function normalizeRefArg(ref: string): string {
	const trimmed = ref.trim();
	const match = new RegExp(`^${REF_TOKEN_SOURCE}$`).exec(trimmed);
	return match?.[1] ?? trimmed;
}

export function extractRefTokens(text: string): ParsedRefToken[] {
	const refs: ParsedRefToken[] = [];
	const regex = new RegExp(REF_TOKEN_SOURCE, "g");
	for (const match of text.matchAll(regex)) {
		if (match[1]) {
			refs.push({ full: match[0], hash: match[1].toLowerCase() });
		}
	}
	return refs;
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function readLockfilePluginSettings(lockPath: string, pluginName: string): Record<string, unknown> {
	const settings = readJsonRecord(lockPath)?.settings;
	if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return {};
	const pluginSettings = (settings as Record<string, unknown>)[pluginName];
	return typeof pluginSettings === "object" && pluginSettings !== null && !Array.isArray(pluginSettings)
		? (pluginSettings as Record<string, unknown>)
		: {};
}

function findNearestProjectRoot(cwd: string): string | undefined {
	let current = path.resolve(cwd);
	let gitFallback: string | undefined;

	while (true) {
		if (fs.existsSync(path.join(current, ".omp"))) return current;
		if (!gitFallback && fs.existsSync(path.join(current, ".git"))) gitFallback = current;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}

	return gitFallback;
}

function resolveUserPluginsDir(homeDir: string, env: NodeJS.ProcessEnv): string {
	const xdgDataHome = env.XDG_DATA_HOME?.trim();
	if (xdgDataHome) {
		const xdgPlugins = path.join(xdgDataHome, "omp", "plugins");
		if (fs.existsSync(xdgPlugins)) return xdgPlugins;
	}
	const piConfigDir = env.PI_CONFIG_DIR?.trim();
	if (piConfigDir) {
		const resolvedConfig = piConfigDir.startsWith("~")
			? path.join(homeDir, piConfigDir.slice(1))
			: path.resolve(piConfigDir);
		return path.join(resolvedConfig, "plugins");
	}
	return path.join(homeDir, ".omp", "plugins");
}

function parseMode(value: unknown): SqzMode | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return Object.hasOwn(VALID_MODES, normalized) ? (normalized as SqzMode) : undefined;
}

function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
	if (normalized === "0" || normalized === "false" || normalized === "no") return false;
	return undefined;
}

function parseNumber(value: unknown, min: number): number | undefined {
	const num = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
	return Number.isFinite(num) && num >= min ? Math.floor(num) : undefined;
}

function loadSettingsFromDisk(
	cwd: string,
	homeDir: string,
	env: NodeJS.ProcessEnv,
	pluginName = PLUGIN_NAME,
): SqzOmpSettings {
	const userPluginsDir = resolveUserPluginsDir(homeDir, env);
	const userLockSettings = readLockfilePluginSettings(path.join(userPluginsDir, "omp-plugins.lock.json"), pluginName);

	const projectRoot = findNearestProjectRoot(cwd);
	const projectLockSettings = projectRoot
		? readLockfilePluginSettings(path.join(projectRoot, ".omp", "plugins", "omp-plugins.lock.json"), pluginName)
		: {};

	let projectOverrides: Record<string, unknown> = {};
	const overrideCandidates = [
		path.join(cwd, ".omp", "plugin-overrides.json"),
		...(projectRoot && path.resolve(projectRoot) !== path.resolve(cwd)
			? [path.join(projectRoot, ".omp", "plugin-overrides.json")]
			: []),
	];
	for (const candidate of overrideCandidates) {
		const parsed = readLockfilePluginSettings(candidate, pluginName);
		if (Object.keys(parsed).length > 0) {
			projectOverrides = parsed;
			break;
		}
	}

	const merged: Record<string, unknown> = {
		...userLockSettings,
		...projectLockSettings,
		...projectOverrides,
	};

	const rawBinary = typeof merged.binaryPath === "string" ? merged.binaryPath.trim() : "";
	return {
		binaryPath: rawBinary || env.SQZ_BIN?.trim() || DEFAULT_SETTINGS.binaryPath,
		mode: parseMode(merged.mode) ?? parseMode(env.SQZ_OMP_MODE) ?? DEFAULT_SETTINGS.mode,
		abbrev: parseBoolean(merged.abbrev) ?? parseBoolean(env.SQZ_OMP_ABBREV) ?? DEFAULT_SETTINGS.abbrev,
		minBytes: parseNumber(merged.minBytes, 0) ?? parseNumber(env.SQZ_OMP_MIN_BYTES, 0) ?? DEFAULT_SETTINGS.minBytes,
		minLines: parseNumber(merged.minLines, 1) ?? parseNumber(env.SQZ_OMP_MIN_LINES, 1) ?? DEFAULT_SETTINGS.minLines,
	};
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

function resolveBinaryFromSystem(options: {
	binaryPath?: string;
	env: NodeJS.ProcessEnv;
	homeDir: string;
	platform: NodeJS.Platform;
	which: (cmd: string) => string | null;
	exists: (filePath: string) => boolean;
}): ResolvedSqzBinary {
	const { env, homeDir, platform, which, exists } = options;
	const pathApi = platform === "win32" ? path.win32 : path.posix;
	const notes: string[] = [];

	const tryCandidate = (raw: string | undefined, source: Exclude<BinarySource, "missing">): ResolvedSqzBinary | null => {
		const trimmed = raw?.trim();
		if (!trimmed) return null;
		const expanded = expandHome(trimmed, homeDir, pathApi);
		if (exists(expanded)) return { path: expanded, source };
		if (!pathApi.isAbsolute(expanded)) {
			const resolved = which(expanded);
			if (resolved && exists(resolved)) return { path: resolved, source };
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

/**
 * Execute `sqz` directly via `Bun.spawn` (`pi.exec` lacks stdin support).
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
		if (options.signal.aborted) onAbort();
		else options.signal.addEventListener("abort", onAbort, { once: true });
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

/**
 * Concrete CLI client owning plugin settings, binary discovery, and `sqz` subprocess calls.
 * // ponytail: single `runner` function seam for subprocesses instead of Port/FakeAdapter class ceremony.
 */
export class SqzClient {
	readonly #runner: SqzRunner;
	readonly #loadSettings: (cwd: string) => SqzOmpSettings;
	readonly #resolveBinary: (settings: SqzOmpSettings) => ResolvedSqzBinary;

	settings: SqzOmpSettings;
	binary: ResolvedSqzBinary;

	constructor(options: SqzClientOptions = {}) {
		const env = options.env ?? process.env;
		const homeDir = options.homeDir ?? os.homedir();
		const platform = options.platform ?? process.platform;
		const which = options.which ?? ((cmd: string) => Bun.which(cmd));
		const exists = options.exists ?? defaultExists;

		this.#runner = options.runner ?? runSqz;
		this.#loadSettings = options.loadSettings ?? (cwd => loadSettingsFromDisk(cwd, homeDir, env));
		this.#resolveBinary =
			options.resolveBinary ??
			(settings =>
				resolveBinaryFromSystem({
					binaryPath: settings.binaryPath,
					env,
					homeDir,
					platform,
					which,
					exists,
				}));

		this.settings = this.#loadSettings(options.cwd ?? process.cwd());
		this.binary = this.#resolveBinary(this.settings);
	}

	refresh(cwd: string): { settings: SqzOmpSettings; binary: ResolvedSqzBinary } {
		this.settings = this.#loadSettings(cwd);
		this.binary = this.#resolveBinary(this.settings);
		return { settings: this.settings, binary: this.binary };
	}

	async compress(text: string, options: SqzCompressOptions): Promise<SqzExecResult> {
		if (!this.binary.path) {
			return { stdout: "", stderr: this.binary.note ?? "sqz binary not found", exitCode: 1, timedOut: false };
		}
		const args = ["compress", "--cmd", options.cmd, "--mode", this.settings.mode];
		if (!this.settings.abbrev) args.push("--no-abbrev");
		if (options.noCache) args.push("--no-cache");
		if (options.lossless) args.push("--lossless");

		return this.#runner(this.binary.path, args, {
			cwd: options.cwd,
			stdin: text,
			timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			signal: options.signal,
		});
	}

	async run(args: string[], options: Omit<SqzExecOptions, "stdin"> = {}): Promise<SqzExecResult> {
		if (!this.binary.path) {
			return { stdout: "", stderr: this.binary.note ?? "sqz binary not found", exitCode: 1, timedOut: false };
		}
		return this.#runner(this.binary.path, args, {
			...options,
			timeoutMs: options.timeoutMs ?? SUBCOMMAND_TIMEOUT_MS,
		});
	}
}
