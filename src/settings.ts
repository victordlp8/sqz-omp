import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type SqzMode = "auto" | "safe" | "default" | "aggressive";

export interface SqzOmpSettings {
	binaryPath: string;
	mode: SqzMode;
	abbrev: boolean;
	minBytes: number;
	minLines: number;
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
	const parsed = readJsonRecord(lockPath);
	const settings = parsed?.settings;
	if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
		return {};
	}
	const pluginSettings = (settings as Record<string, unknown>)[pluginName];
	if (typeof pluginSettings !== "object" || pluginSettings === null || Array.isArray(pluginSettings)) {
		return {};
	}
	return pluginSettings as Record<string, unknown>;
}

function findNearestProjectRoot(cwd: string): string | undefined {
	let current = path.resolve(cwd);
	let gitFallback: string | undefined;

	while (true) {
		if (fs.existsSync(path.join(current, ".omp"))) {
			return current;
		}
		if (!gitFallback && fs.existsSync(path.join(current, ".git"))) {
			gitFallback = current;
		}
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
		if (fs.existsSync(xdgPlugins)) {
			return xdgPlugins;
		}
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
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
		if (normalized === "0" || normalized === "false" || normalized === "no") return false;
	}
	return undefined;
}

function parseNumber(value: unknown, min: number): number | undefined {
	const num = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
	if (!Number.isFinite(num) || num < min) return undefined;
	return Math.floor(num);
}

export interface LoadSettingsOptions {
	cwd?: string;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
	pluginName?: string;
}

/**
 * Load sqz-omp plugin settings from OMP user/project plugin lockfiles,
 * `.omp/plugin-overrides.json`, and environment variable fallbacks.
 */
export function loadPluginSettings(options: LoadSettingsOptions = {}): SqzOmpSettings {
	const cwd = options.cwd ?? process.cwd();
	const homeDir = options.homeDir ?? os.homedir();
	const env = options.env ?? process.env;
	const pluginName = options.pluginName ?? PLUGIN_NAME;

	const userPluginsDir = resolveUserPluginsDir(homeDir, env);
	const userLockSettings = readLockfilePluginSettings(path.join(userPluginsDir, "omp-plugins.lock.json"), pluginName);

	const projectRoot = findNearestProjectRoot(cwd);
	const projectLockSettings = projectRoot
		? readLockfilePluginSettings(path.join(projectRoot, ".omp", "plugins", "omp-plugins.lock.json"), pluginName)
		: {};

	let projectOverrides: Record<string, unknown> = {};
	for (const candidate of [
		path.join(cwd, ".omp", "plugin-overrides.json"),
		...(projectRoot && path.resolve(projectRoot) !== path.resolve(cwd)
			? [path.join(projectRoot, ".omp", "plugin-overrides.json")]
			: []),
	]) {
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
	const binaryPath = rawBinary || env.SQZ_BIN?.trim() || DEFAULT_SETTINGS.binaryPath;

	const mode = parseMode(merged.mode) ?? parseMode(env.SQZ_OMP_MODE) ?? DEFAULT_SETTINGS.mode;
	const abbrev = parseBoolean(merged.abbrev) ?? parseBoolean(env.SQZ_OMP_ABBREV) ?? DEFAULT_SETTINGS.abbrev;
	const minBytes = parseNumber(merged.minBytes, 0) ?? parseNumber(env.SQZ_OMP_MIN_BYTES, 0) ?? DEFAULT_SETTINGS.minBytes;
	const minLines = parseNumber(merged.minLines, 1) ?? parseNumber(env.SQZ_OMP_MIN_LINES, 1) ?? DEFAULT_SETTINGS.minLines;

	return { binaryPath, mode, abbrev, minBytes, minLines };
}
