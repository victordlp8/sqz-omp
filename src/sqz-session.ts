import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import type { ToolResultEvent, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import {
	extractRefTokens,
	normalizeRefArg,
	type ResolvedSqzBinary,
	type SqzClient,
	type SqzOmpSettings,
} from "./sqz-cli.js";

export const SESSION_STATE_ENTRY_TYPE = "sqz-omp-state";
export const SQZ_GUIDE_MARKER = "## sqz Output Compression";

export const SQZ_SYSTEM_GUIDE = `${SQZ_GUIDE_MARKER}

\`bash\` tool outputs are automatically compressed and deduplicated by \`sqz\` (\`--no-abbrev\`), preserving file paths, SHAs, stack traces, credentials, and exit/artifact footers.
- When repeated output is replaced by a \`§ref:HASH§\` token, call \`sqz_expand\` with that ref or hash prefix to recover the exact original bytes.
- When searching for command output dropped by compaction or earlier in the session, call \`sqz_recall\` with keywords, then \`sqz_expand\` on the matching ref.
- Prefix a \`bash\` command with \`SQZ_LOSSLESS=1\` when every raw field/line is required verbatim, or \`SQZ_NO_DEDUP=1\` to bypass \`§ref:\` deduplication.`;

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

const MIN_RECORDED_REF_HEX = 4;

export interface SessionBranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

export interface SqzSessionStatus {
	enabled: boolean;
	binary: ResolvedSqzBinary;
	settings: SqzOmpSettings;
	epoch: { bodies: number; refs: number };
}

function isOmpFooterLine(line: string): boolean {
	const trimmed = line.replace(/\r$/, "");
	return OMP_FOOTER_PATTERNS.some(pattern => pattern.test(trimmed));
}

function splitOmpBashFooters(text: string): { body: string; footer: string } {
	if (!text) return { body: "", footer: "" };

	const lines = text.split("\n");
	let end = lines.length;
	const footerLines: string[] = [];
	let matchedAny = false;

	while (end > 0) {
		const line = lines[end - 1] ?? "";
		if (line.trim() === "") {
			if (matchedAny) footerLines.unshift(line);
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

	if (!matchedAny) return { body: text, footer: "" };

	while (footerLines.length > 0 && (footerLines[0] ?? "").trim() === "") footerLines.shift();
	while (footerLines.length > 0 && (footerLines[footerLines.length - 1] ?? "").trim() === "") footerLines.pop();
	while (end > 0 && (lines[end - 1] ?? "").trim() === "") end--;

	return { body: lines.slice(0, end).join("\n"), footer: footerLines.join("\n") };
}

function splitLeadingCd(command: string): string {
	const trimmed = command.trimStart();
	// ponytail: lightweight prefix strip for `cd ... &&|;`; full bash AST parser unnecessary.
	const match = /^cd\s+(?:"[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)\s*(.+)$/s.exec(trimmed);
	return match?.[1] ?? trimmed;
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

function extractBaseCommand(command: string): string {
	const tokens = tokenizeLeadingCommand(splitLeadingCd(command));
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
		if (token === "env" && i + 1 < tokens.length) continue;
		const base = token.replace(/\\/g, "/").split("/").pop() ?? "";
		const sanitized = base.replace(/\.(exe|cmd|bat|ps1)$/i, "").replace(/[^A-Za-z0-9_.-]/g, "");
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

function extractSqzEnvOverrides(command: string, rawEnv: unknown): { lossless: boolean; noCache: boolean } {
	let lossless: boolean | undefined;
	let noCache: boolean | undefined;

	if (typeof rawEnv === "object" && rawEnv !== null && !Array.isArray(rawEnv)) {
		const envObj = rawEnv as Record<string, unknown>;
		lossless = parseEnvFlag(envObj.SQZ_LOSSLESS);
		noCache = parseEnvFlag(envObj.SQZ_NO_DEDUP);
	}

	const tokens = tokenizeLeadingCommand(splitLeadingCd(command), 16);
	for (const token of tokens) {
		if (token === "env") continue;
		const eqIdx = token.indexOf("=");
		if (eqIdx <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, eqIdx))) break;
		const key = token.slice(0, eqIdx);
		const parsed = parseEnvFlag(token.slice(eqIdx + 1));
		if (parsed === undefined) continue;
		if (key === "SQZ_LOSSLESS") lossless = parsed;
		else if (key === "SQZ_NO_DEDUP") noCache = parsed;
	}

	return { lossless: lossless ?? false, noCache: noCache ?? false };
}

function isSqzCommand(command: string): boolean {
	const base = extractBaseCommand(command).toLowerCase();
	if (base === "sqz" || base === "sqz-mcp") return true;
	if (/(?:^|[|;&\s])(?:["']?[^"'\s|;&]*[/\\])?sqz(?:\.exe)?\s+(?:compress|expand|recall|doctor|stats|gain)\b/i.test(command)) {
		return true;
	}
	return /\|\s*(?:["']?[^"'\s|;&]*[/\\])?sqz(?:\.exe)?(?:\s|$)/i.test(command);
}

function sha256Hex(text: string): string {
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
 * Deep session module owning `sqz` enablement, compaction epoch tracking,
 * deterministic system-prompt guidance injection, and `bash` tool_result compression.
 */
export class SqzSession {
	readonly #sqz: SqzClient;
	readonly #seenBodies = new Set<string>();
	readonly #seenRefs = new Set<string>();
	#enabled = true;
	#warnedMissing = false;

	constructor(sqz: SqzClient) {
		this.#sqz = sqz;
	}

	sync(
		branchEntries: readonly SessionBranchEntry[],
		cwd: string,
		options?: { resetEpoch?: boolean; checkMissingWarning?: boolean },
	): { shouldWarnMissing: boolean } {
		const { binary } = this.#sqz.refresh(cwd);

		let enabled = true;
		for (const entry of branchEntries) {
			if (entry.type === "custom" && entry.customType === SESSION_STATE_ENTRY_TYPE) {
				const data = entry.data as { enabled?: unknown } | undefined;
				if (typeof data?.enabled === "boolean") enabled = data.enabled;
			}
		}
		this.#enabled = enabled;

		if (options?.resetEpoch) this.resetEpoch();

		const shouldWarnMissing = Boolean(options?.checkMissingWarning && !binary.path && !this.#warnedMissing);
		if (shouldWarnMissing) this.#warnedMissing = true;

		return { shouldWarnMissing };
	}

	resetEpoch(): void {
		this.#seenBodies.clear();
		this.#seenRefs.clear();
	}

	setEnabled(enabled: boolean): { enabled: boolean } {
		this.#enabled = enabled;
		return { enabled };
	}

	recordExpandedRef(ref: string): void {
		const normalized = normalizeRefArg(ref).toLowerCase();
		if (/^[0-9a-f]+$/.test(normalized) && normalized.length >= MIN_RECORDED_REF_HEX) {
			this.#seenRefs.add(normalized);
		}
	}

	getStatus(): SqzSessionStatus {
		return {
			enabled: this.#enabled,
			binary: this.#sqz.binary,
			settings: this.#sqz.settings,
			epoch: { bodies: this.#seenBodies.size, refs: this.#seenRefs.size },
		};
	}

	prepareSystemPrompt(systemPrompt: readonly string[], reason?: string): string[] | undefined {
		if (reason === "revive" || !this.#enabled || !this.#sqz.binary.path) return undefined;
		if (systemPrompt.some(block => block.includes(SQZ_GUIDE_MARKER))) return undefined;

		const footerIdx = systemPrompt.findIndex(block =>
			/^<(?:project-context|memories)(?:[\s>]|\/?>)/.test(block.trimStart()),
		);
		if (footerIdx === -1) return [...systemPrompt, SQZ_SYSTEM_GUIDE];
		return [
			...systemPrompt.slice(0, footerIdx),
			SQZ_SYSTEM_GUIDE,
			...systemPrompt.slice(footerIdx),
		];
	}

	async compressToolResult(event: ToolResultEvent, cwd: string): Promise<ToolResultEventResult | undefined> {
		if (!this.#enabled || !this.#sqz.binary.path || event.toolName !== "bash") return undefined;

		const input = event.input;
		if (input.pty === true || input.async === true) return undefined;
		if (typeof input.name === "string" && input.name.trim().length > 0) return undefined;

		const command = typeof input.command === "string" ? input.command : "";
		if (!command.trim() || isSqzCommand(command)) return undefined;

		const textBlocks: TextContent[] = [];
		const otherBlocks: ImageContent[] = [];
		for (const block of event.content) {
			if (block.type === "text") textBlocks.push(block);
			else otherBlocks.push(block);
		}

		const { body, footer } = splitOmpBashFooters(textBlocks.map(b => b.text).join("\n"));
		if (!body.trim()) return undefined;
		if (extractRefTokens(body).length > 0 || body.includes("[sqz]")) return undefined;

		const { minBytes, minLines } = this.#sqz.settings;
		if (Buffer.byteLength(body, "utf8") < minBytes && countLines(body) < minLines) return undefined;

		const envOverrides = extractSqzEnvOverrides(command, input.env);
		const bodyHash = sha256Hex(body);

		let compressedResult;
		try {
			compressedResult = await this.#sqz.compress(body, {
				cmd: extractBaseCommand(command),
				cwd,
				lossless: envOverrides.lossless,
				noCache: envOverrides.noCache,
			});
		} catch {
			return undefined;
		}

		if (compressedResult.exitCode !== 0 || compressedResult.timedOut) return undefined;

		const compressed = compressedResult.stdout.trimEnd();
		if (!compressed) return undefined;

		const bodyBytes = Buffer.byteLength(body, "utf8");
		const compressedBytes = Buffer.byteLength(compressed, "utf8");
		const refTokens = extractRefTokens(compressed);
		if (refTokens.length > 0) {
			const knownInEpoch = this.#seenBodies.has(bodyHash) || refTokens.every(t => this.#hasRef(t.hash));
			this.#seenBodies.add(bodyHash);
			for (const token of refTokens) this.#seenRefs.add(token.hash);

			if (!knownInEpoch || compressedBytes >= bodyBytes) {
				// ponytail: body is already in RAM; skip redundant `sqz expand` spawn (or add `--no-cache` retry if post-compaction raw fallback ever bloats context).
				return undefined;
			}
		} else {
			this.#seenBodies.add(bodyHash);
			if (compressed === body || compressedBytes >= bodyBytes) {
				return undefined;
			}
		}

		const prevDetails = (event.details as Record<string, unknown> | undefined) ?? {};
		const prevMeta = (prevDetails.meta as Record<string, unknown> | undefined) ?? {};
		const prevMin = prevMeta.minimized as
			| { filter?: string; inputBytes?: number; outputBytes?: number; artifactId?: string }
			| undefined;
		const inputBytes = prevMin?.inputBytes ?? bodyBytes;
		const pct = inputBytes > 0 ? Math.max(0, Math.round(((inputBytes - compressedBytes) / inputBytes) * 100)) : 0;
		const sqzLabel = `${refTokens.length > 0 ? "sqz:ref" : "sqz"} -${pct}%`;
		const filter = prevMin?.filter ? `${prevMin.filter}+${sqzLabel}` : sqzLabel;
		const artifactId = prevMin?.artifactId ?? ((prevMeta.truncation as { artifactId?: string } | undefined)?.artifactId ?? "");

		const finalText = footer ? `${compressed}\n\n${footer}` : compressed;
		return {
			content: [{ type: "text", text: finalText }, ...otherBlocks],
			details: {
				...prevDetails,
				meta: {
					...prevMeta,
					minimized: {
						filter,
						inputBytes,
						outputBytes: compressedBytes,
						artifactId,
					},
				},
			},
			isError: event.isError,
		};
	}

	#hasRef(refHash: string): boolean {
		const normalized = refHash.toLowerCase();
		if (this.#seenRefs.has(normalized)) return true;
		for (const seen of this.#seenRefs) {
			if (seen.startsWith(normalized) || normalized.startsWith(seen)) return true;
		}
		return false;
	}
}
