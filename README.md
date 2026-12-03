# sqz-omp

An [OMP](https://github.com/can1357/oh-my-pi) plugin that compresses and deduplicates `bash` tool output with [`sqz`](https://github.com/ojuschugh1/sqz) before it enters model context.

I built this so `bash` gets compressed automatically in both the main agent and `task` subagents while OMP's native `read`, `grep`, `glob`, and `find` tools stay untouched. Source code already reads clean with OMP's hashline anchors, and mangling file reads breaks edits. Shell output is where repeated test logs, compiler noise, and git output burn tokens.

## How it works

The extension hooks into OMP's `tool_result` event for `bash` calls.

1. It strips trailing OMP footers such as `Command exited with code ...`, `Wall time: ...`, `(output truncated)`, and `artifact://` notices, then runs `sqz compress --cmd <base> --mode <mode> --no-abbrev` on the body.
2. It re-attaches the original footers, `isError` flag, and non-text blocks such as images.
3. On repeated output within the same compaction epoch, `sqz` returns a `§ref:HASH§` token. `sqz-omp` only emits that token when the body or ref hash has already appeared in the current epoch and the compressed text is smaller in UTF-8 bytes than the original body.
4. It records compression ratios in `details.meta.minimized` (`sqz -XX%` or `sqz:ref -XX%`) so OMP's terminal UI prints savings next to wall time without spending model tokens.
5. In `before_agent_start`, it injects a fixed `## sqz Output Compression` block right before `<project-context>` or `<memories>` so provider prompt prefix caching stays stable across turns.

Compression is skipped in these cases.

- The plugin is toggled off with `/sqz off` for the current session branch.
- The `sqz` binary cannot be found.
- The `bash` call uses `pty: true`, `async: true`, or a named background service (`name`).
- Any shell segment runs `sqz` or `sqz-mcp`. Quote-aware splitting ignores `sqz` inside arguments such as `git log --grep='sqz'`.
- Output already contains `§ref:...§` or `[sqz]`, or its body is shorter than both `minBytes` (default `300`) and `minLines` (default `6`).
- `sqz` exits non-zero, times out after 5 seconds, or produces output larger than or equal to the original body.

`git` commands with summary or file-list flags (`--stat`, `--numstat`, `--shortstat`, `--dirstat`, `--name-status`, `--name-only`, `--summary`) automatically pass `--lossless` unless overridden by `SQZ_LOSSLESS=0`. You can also pass `SQZ_LOSSLESS=1` or `SQZ_NO_DEDUP=1` inline or in `bash` `env` to bypass lossy filtering or `§ref:` deduplication per command.

## Requirements

- [OMP](https://github.com/can1357/oh-my-pi) (`@oh-my-pi/pi-coding-agent` `^18.3.0`) on Bun.
- The `sqz` binary installed on your system. Tested with `sqz 2.2.0`.

If `sqz` is missing, the plugin loads without breaking OMP, warns once in the main UI on `session_start`, and passes `bash` output through unchanged.

`sqz-omp` searches for the binary in this order.

1. Plugin setting `binaryPath`
2. `SQZ_BIN` environment variable
3. `sqz` on `PATH`
4. `~/.cargo/bin/sqz(.exe)`, `~/.local/bin/sqz(.exe)`, `%LOCALAPPDATA%\sqz\sqz.exe` on Windows, `/opt/homebrew/bin/sqz` and `/usr/local/bin/sqz` on Unix

## Install

Install directly from GitHub with OMP.

```sh
omp plugin install github:victordlp8/sqz-omp
```

Pin a release tag if you do not want the default branch.

```sh
omp plugin install github:victordlp8/sqz-omp#v0.1.0
```

For local development, clone the repository and link it.

```sh
git clone https://github.com/victordlp8/sqz-omp.git
cd sqz-omp
bun install
omp plugin link .
```

## Configuration

Settings come from OMP's plugin configuration (`omp-plugins.lock.json` at user or project scope, or `.omp/plugin-overrides.json`), falling back to environment variables and then defaults. Plugin settings override environment variables when both are set.

| Setting | Env fallback | Default | Description |
| --- | --- | --- | --- |
| `binaryPath` | `SQZ_BIN` | `""` | Explicit path to the `sqz` binary |
| `mode` | `SQZ_OMP_MODE` | `"auto"` | Mode passed to `sqz compress --mode` (`auto`, `safe`, `default`, `aggressive`) |
| `abbrev` | `SQZ_OMP_ABBREV` | `false` | Allow n-gram phrase abbreviation (`«A1»`). Keep `false` to preserve paths, SHAs, and hashlines |
| `minBytes` | `SQZ_OMP_MIN_BYTES` | `300` | Minimum UTF-8 byte length before compressing |
| `minLines` | `SQZ_OMP_MIN_LINES` | `6` | Minimum line count before compressing |

Configure them with `omp plugin config`:

```sh
omp plugin config list sqz-omp
omp plugin config set sqz-omp mode safe
```

## Commands and tools

The extension registers two tools for the model and one slash command for the user.

- `sqz_expand` (`loadMode: "essential"`, read-only). Expands a `§ref:HASH§` token or hash prefix with `sqz expand` and marks that ref as seen in the current epoch.
- `sqz_recall` (`loadMode: "discoverable"`, read-only). Runs BM25 search over past compressed outputs with `sqz recall --limit <1..50> <query>` (default limit `5`).
- `/sqz [status | on | off | doctor | stats | gain]`. Shows plugin state and epoch counters, toggles compression per session branch via `sqz-omp-state` entries, or runs `sqz doctor`, `sqz stats`, and `sqz gain`.

The in-memory epoch tracks seen body and ref hashes and resets on `session_start`, `session_switch`, `session_branch`, `session_tree`, `session_compact`, and `session_clear`.

## Development

Run type checks, build `dist/`, and run the test suite.

```sh
bun run typecheck
bun run build
bun test
```

With [`just`](https://github.com/casey/just) installed, `just check` runs all three steps, `just pack` builds a release `.tgz` and `.sha256` into `.release/`, and `just publish [version]` checks git cleanliness and `gh auth status`, optionally bumps `package.json` (`patch`, `minor`, `major`, or `X.Y.Z`), tags `v<version>`, pushes to `origin`, and creates the GitHub Release via `gh release create`.

If publication stops after creating the tag, rerun `just publish X.Y.Z` with the exact version. It resumes only when the local tag points to `HEAD` and any remote tag matches. If the GitHub Release already exists, inspect it and its assets before taking further action. A failed version bump before the release commit leaves `package.json` changed; inspect it before committing or reverting it.

## License

[MIT](LICENSE)
