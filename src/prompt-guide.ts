export const SQZ_GUIDE_MARKER = "## sqz Output Compression";

/**
 * Deterministic static guidance injected into `systemPrompt` before `<project-context>`
 * so Anthropic prompt caching stays stable across turns and subagents.
 */
export const SQZ_SYSTEM_GUIDE = `${SQZ_GUIDE_MARKER}

\`bash\` tool outputs are automatically compressed and deduplicated by \`sqz\` (\`--no-abbrev\`), preserving file paths, SHAs, stack traces, credentials, and exit/artifact footers.
- When repeated output is replaced by a \`§ref:HASH§\` token, call \`sqz_expand\` with that ref or hash prefix to recover the exact original bytes.
- When searching for command output dropped by compaction or earlier in the session, call \`sqz_recall\` with keywords, then \`sqz_expand\` on the matching ref.
- Prefix a \`bash\` command with \`SQZ_LOSSLESS=1\` when every raw field/line is required verbatim, or \`SQZ_NO_DEDUP=1\` to bypass \`§ref:\` deduplication.`;

/**
 * Insert the static `sqz` guide immediately before `<project-context>` or `<memories>`
 * without mutating the input array or duplicating an existing block.
 */
export function injectSqzSystemGuide(systemPrompt: readonly string[]): string[] {
	if (systemPrompt.some(block => block.includes(SQZ_GUIDE_MARKER))) {
		return [...systemPrompt];
	}

	const footerIdx = systemPrompt.findIndex(block => {
		const trimmed = block.trimStart();
		return /^<(?:project-context|memories)(?:[\s>]|\/?>)/.test(trimmed);
	});

	if (footerIdx === -1) {
		return [...systemPrompt, SQZ_SYSTEM_GUIDE];
	}

	return [
		...systemPrompt.slice(0, footerIdx),
		SQZ_SYSTEM_GUIDE,
		...systemPrompt.slice(footerIdx),
	];
}
