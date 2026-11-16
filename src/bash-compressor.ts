import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import type { ToolResultEvent, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import type { SqzOmpSettings } from "./settings.js";
import { compressWithSqz, expandWithSqz, type SqzRunner } from "./sqz-cli.js";

const OMP_FOOTER_PATTERNS: readonly RegExp[] = [
	/^Command exited with code -?\d+$/,
	/^Wall time: \d+(?:\.\d+)? seconds$/,
	/^\(output truncated\)$/,
	/^\[Command timed out(?: after \d+ seconds)?\]$/,
	/^\[?(?:raw|Full) output: artifact:\/\/[\w-]+\]?$/i,
	/^\[Output truncated\.[^\]]*\]$/,
	/^\[?Showing lines \d+-\d+ of \d+(?: \([^)]*\))?\]?$/,
	/^\[Artifact capture failed[^\]]*\]$/i,
	/^\[Failed to save[^\]]*\]$/i,
];

const REF_TOKEN_REGEX = /§ref:([0-9a-fA-F]+)(?::L(\d+)-(\d+))?§/g;

export interface ParsedRefToken {
	full: string;
	hash: string;
}

export interface SplitFootersResult {
	body: string;
	footer: string;
}

function isOmpFooterLine(line: string): boolean {
	const trimmed = line.replace(/\r$/, "");
	return OMP_FOOTER_PATTERNS.some(pattern => pattern.test(trimmed));
}

/**
 * Separate OMP-generated trailing status/artifact/truncation footers from the bash output body
 * so `sqz` compresses only the command output and footers stay verbatim.
 */
export function splitOmpBashFooters(text: string): SplitFootersResult {
	if (!text) return { body: "", footer: "" };

	const lines = text.split("\n");
	let end = lines.length;
	const footerLines: string[] = [];
	let matchedAny = false;

	while (end > 0) {
		const line = lines[end - 1] ?? "";
		if (line.trim() === "") {
			if (matchedAny) {
				footerLines.unshift(line);
			}
			end--;
			continue;
		}
		if (isOmpFooterLine(line)) {
			matchedAny = true;
			footerLines.unshift(line);
			end--;
			continue;
		}
		break;
	}

	if (!matchedAny) {
		return { body: text, footer: "" };
	}

	while (footerLines.length > 0 && (footerLines[0] ?? "").trim() === "") {
		footerLines.shift();
	}
	while (footerLines.length > 0 && (footerLines[footerLines.length - 1] ?? "").trim() === "") {
		footerLines.pop();
	}
	while (end > 0 && (lines[end - 1] ?? "").trim() === "") {
		end--;
	}

	return {
		body: lines.slice(0, end).join("\n"),
		footer: footerLines.join("\n"),
	};
}

function splitLeadingCd(command: string): string {
	const trimmed = command.trimStart();
	const match = /^cd\s+(?:"[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)\s*(.+)$/s.exec(trimmed);
	return match?.[1] ? match[1] : trimmed;
}

function tokenizeLeadingCommand(command: string, maxTokens = 12): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < command.length) {
				current += command[++i];
				continue;
			}
			if (ch === quote) {
				quote = null;
				continue;
			}
			current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = "";
				if (tokens.length >= maxTokens) break;
			}
			continue;
		}
		current += ch;
	}
	if (current) tokens.push(current);
	return tokens;
}

/**
 * Extract a clean base command label for `sqz compress --cmd <name>`.
 */
export function extractBaseCommand(command: string): string {
	const withoutCd = splitLeadingCd(command);
	const tokens = tokenizeLeadingCommand(withoutCd);

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
		if (token === "env" && i + 1 < tokens.length) continue;
		const normalizedPath = token.replace(/\\/g, "/");
		const base = normalizedPath.split("/").pop() ?? "";
		const withoutExt = base.replace(/\.(exe|cmd|bat|ps1)$/i, "");
		const sanitized = withoutExt.replace(/[^A-Za-z0-9_.-]/g, "");
		return sanitized || "bash";
	}

	return "bash";
}

function parseEnvFlag(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") return true;
	if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") return false;
	return undefined;
}

export interface SqzEnvOverrides {
	lossless: boolean;
	noCache: boolean;
}

/**
 * Extract `SQZ_LOSSLESS` and `SQZ_NO_DEDUP` overrides from `bash` `input.env`
 * and leading inline command assignments (including after `cd ... &&` or `env`).
 */
export function extractSqzEnvOverrides(command: string, rawEnv: unknown): SqzEnvOverrides {
	let lossless: boolean | undefined;
	let noCache: boolean | undefined;

	if (typeof rawEnv === "object" && rawEnv !== null && !Array.isArray(rawEnv)) {
		const envObj = rawEnv as Record<string, unknown>;
		lossless = parseEnvFlag(envObj.SQZ_LOSSLESS);
		noCache = parseEnvFlag(envObj.SQZ_NO_DEDUP);
	}

	const withoutCd = splitLeadingCd(command);
	const tokens = tokenizeLeadingCommand(withoutCd, 16);
	for (const token of tokens) {
		if (token === "env") continue;
		const eqIdx = token.indexOf("=");
		if (eqIdx <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, eqIdx))) {
			break;
		}
		const key = token.slice(0, eqIdx);
		const val = token.slice(eqIdx + 1);
		if (key === "SQZ_LOSSLESS") {
			const parsed = parseEnvFlag(val);
			if (parsed !== undefined) lossless = parsed;
		} else if (key === "SQZ_NO_DEDUP") {
			const parsed = parseEnvFlag(val);
			if (parsed !== undefined) noCache = parsed;
		}
	}

	return {
		lossless: lossless ?? false,
		noCache: noCache ?? false,
	};
}

/**
 * Detect commands that already invoke or pipe into `sqz` / `sqz-mcp` so they are never double-processed.
 */
export function isSqzCommand(command: string): boolean {
	const base = extractBaseCommand(command).toLowerCase();
	if (base === "sqz" || base === "sqz-mcp") return true;

	if (/(?:^|[|;&\s])(?:["']?[^"'\s|;&]*[/\\])?sqz(?:\.exe)?\s+(?:compress|expand|recall|doctor|stats|gain)\b/i.test(command)) {
		return true;
	}
	if (/\|\s*(?:["']?[^"'\s|;&]*[/\\])?sqz(?:\.exe)?(?:\s|$)/i.test(command)) {
		return true;
	}
	return false;
}

export function extractRefTokens(text: string): ParsedRefToken[] {
	const refs: ParsedRefToken[] = [];
	for (const match of text.matchAll(REF_TOKEN_REGEX)) {
		if (match[1]) {
			refs.push({ full: match[0], hash: match[1].toLowerCase() });
		}
	}
	return refs;
}

export function sha256Hex(text: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(text);
	return hasher.digest("hex");
}

function countLines(text: string): number {
	if (!text) return 0;
	let lines = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) lines++;
	}
	return lines;
}

/**
 * Tracks content hashes and `§ref:` hashes observed in the active context epoch.
 * Cleared on compaction, session clear, or branch/tree switches so stale refs are auto-expanded.
 */
export class EpochTracker {
	readonly #seenBodies = new Set<string>();
	readonly #seenRefs = new Set<string>();

	clear(): void {
		this.#seenBodies.clear();
		this.#seenRefs.clear();
	}

	hasBody(bodyHash: string): boolean {
		return this.#seenBodies.has(bodyHash);
	}

	hasRef(refHash: string): boolean {
		const normalized = refHash.toLowerCase();
		if (this.#seenRefs.has(normalized)) return true;
		for (const seen of this.#seenRefs) {
			if (seen.startsWith(normalized) || normalized.startsWith(seen)) {
				return true;
			}
		}
		return false;
	}

	recordBody(bodyHash: string): void {
		this.#seenBodies.add(bodyHash);
	}

	recordRef(refHash: string): void {
		this.#seenRefs.add(refHash.toLowerCase());
	}

	counts(): { bodies: number; refs: number } {
		return { bodies: this.#seenBodies.size, refs: this.#seenRefs.size };
	}
}

export interface BashSkipEvaluation {
	skip: boolean;
	reason?: string;
	body: string;
	footer: string;
	command: string;
	textBlocks: TextContent[];
	otherBlocks: ImageContent[];
}

export function evaluateBashToolResult(
	event: ToolResultEvent,
	settings: SqzOmpSettings,
): BashSkipEvaluation {
	const textBlocks: TextContent[] = [];
	const otherBlocks: ImageContent[] = [];

	for (const block of event.content) {
		if (block.type === "text") {
			textBlocks.push(block);
		} else {
			otherBlocks.push(block);
		}
	}

	const input = event.input;
	const command = typeof input.command === "string" ? input.command : "";
	const rawText = textBlocks.map(block => block.text).join("\n");
	const { body, footer } = splitOmpBashFooters(rawText);

	if (event.toolName !== "bash") {
		return { skip: true, reason: "not-bash", body, footer, command, textBlocks, otherBlocks };
	}
	if (input.pty === true) {
		return { skip: true, reason: "pty", body, footer, command, textBlocks, otherBlocks };
	}
	if (input.async === true) {
		return { skip: true, reason: "async", body, footer, command, textBlocks, otherBlocks };
	}
	if (typeof input.name === "string" && input.name.trim().length > 0) {
		return { skip: true, reason: "named-service", body, footer, command, textBlocks, otherBlocks };
	}
	if (!command.trim() || isSqzCommand(command)) {
		return { skip: true, reason: "sqz-command", body, footer, command, textBlocks, otherBlocks };
	}
	if (!body.trim()) {
		return { skip: true, reason: "empty-body", body, footer, command, textBlocks, otherBlocks };
	}
	if (extractRefTokens(body).length > 0 || body.includes("[sqz]")) {
		return { skip: true, reason: "already-sqz", body, footer, command, textBlocks, otherBlocks };
	}

	const bodyBytes = Buffer.byteLength(body, "utf8");
	const bodyLines = countLines(body);
	if (bodyBytes < settings.minBytes && bodyLines < settings.minLines) {
		return { skip: true, reason: "below-threshold", body, footer, command, textBlocks, otherBlocks };
	}

	return { skip: false, body, footer, command, textBlocks, otherBlocks };
}

export interface CompressBashDeps {
	binaryPath: string;
	cwd: string;
	settings: SqzOmpSettings;
	epoch: EpochTracker;
	runner: SqzRunner;
}

/**
 * Compress a `bash` tool result via `sqz`, preserving OMP footers, `isError`, and image blocks,
 * while auto-expanding any `§ref:HASH§` token unseen in the current compaction epoch.
 */
export async function compressBashToolResult(
	event: ToolResultEvent,
	deps: CompressBashDeps,
): Promise<ToolResultEventResult | undefined> {
	const evaluation = evaluateBashToolResult(event, deps.settings);
	if (evaluation.skip) return undefined;

	const { body, footer, command, otherBlocks } = evaluation;
	const baseCmd = extractBaseCommand(command);
	const envOverrides = extractSqzEnvOverrides(command, event.input.env);
	const bodyHash = sha256Hex(body);

	let compressedResult;
	try {
		compressedResult = await compressWithSqz(deps.runner, deps.binaryPath, body, {
			cmd: baseCmd,
			mode: deps.settings.mode,
			abbrev: deps.settings.abbrev,
			cwd: deps.cwd,
			lossless: envOverrides.lossless,
			noCache: envOverrides.noCache,
		});
	} catch {
		return undefined;
	}

	if (compressedResult.exitCode !== 0 || compressedResult.timedOut) {
		return undefined;
	}

	const compressed = compressedResult.stdout.trimEnd();
	if (!compressed) return undefined;

	const refTokens = extractRefTokens(compressed);
	let finalBody = compressed;

	if (refTokens.length > 0) {
		const knownInEpoch =
			deps.epoch.hasBody(bodyHash) || refTokens.every(token => deps.epoch.hasRef(token.hash));

		if (knownInEpoch) {
			deps.epoch.recordBody(bodyHash);
			for (const token of refTokens) deps.epoch.recordRef(token.hash);
		} else {
			// Compaction or session boundary wiped the original from model context: auto-expand.
			let expandedText: string | undefined;
			if (refTokens.length === 1 && compressed.trim() === refTokens[0]!.full) {
				try {
					const expanded = await expandWithSqz(deps.runner, deps.binaryPath, refTokens[0]!.full, deps.cwd);
					if (expanded.exitCode === 0 && !expanded.timedOut && expanded.stdout.trim()) {
						expandedText = expanded.stdout.trimEnd();
					}
				} catch {
					// Fall back to original body below.
				}
			}
			finalBody = expandedText ?? body;
			deps.epoch.recordBody(bodyHash);
			for (const token of refTokens) deps.epoch.recordRef(token.hash);
		}
	} else {
		deps.epoch.recordBody(bodyHash);
		if (compressed === body || Buffer.byteLength(compressed, "utf8") >= Buffer.byteLength(body, "utf8")) {
			return undefined;
		}
	}

	if (finalBody === body) {
		return undefined;
	}

	const finalText = footer ? `${finalBody}\n\n${footer}` : finalBody;

	return {
		content: [{ type: "text", text: finalText }, ...otherBlocks],
		isError: event.isError,
	};
}
