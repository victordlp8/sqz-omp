import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RELEASE_DIR = ".release";
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

interface PackageManifest {
	name?: string;
	version?: string;
	omp?: { version?: string; [key: string]: unknown };
	[key: string]: unknown;
}

export function resolveTargetVersion(current: string, rawArg = ""): string {
	const cur = current.trim();
	if (!SEMVER_RE.test(cur)) {
		throw new Error(`Invalid package.json version: ${cur}`);
	}

	const arg = rawArg.trim().replace(/^v/, "");
	if (!arg) return cur;

	if (arg === "patch" || arg === "minor" || arg === "major") {
		const [maj = 0, min = 0, pat = 0] = cur.split("-")[0]!.split(".").map(Number);
		if (arg === "major") return `${maj + 1}.0.0`;
		if (arg === "minor") return `${maj}.${min + 1}.0`;
		return `${maj}.${min}.${pat + 1}`;
	}

	if (!SEMVER_RE.test(arg)) {
		throw new Error(`Invalid version argument: ${arg}`);
	}
	return arg;
}

function readPackageJson(): PackageManifest {
	const pkg = JSON.parse(readFileSync("package.json", "utf8")) as PackageManifest;
	const cur = String(pkg.version ?? "").trim();
	if (!SEMVER_RE.test(cur)) {
		throw new Error(`Invalid package.json version: ${cur}`);
	}
	if (pkg.omp?.version !== cur) {
		throw new Error("package.json and omp versions do not match");
	}
	return pkg;
}

function run(cmd: string[], options: { inherit?: boolean; allowFail?: boolean } = {}): {
	exitCode: number;
	stdout: string;
	stderr: string;
} {
	const proc = Bun.spawnSync(cmd, {
		stdin: "inherit",
		stdout: options.inherit ? "inherit" : "pipe",
		stderr: options.inherit ? "inherit" : "pipe",
	});
	const stdout = proc.stdout ? new TextDecoder().decode(proc.stdout) : "";
	const stderr = proc.stderr ? new TextDecoder().decode(proc.stderr) : "";
	if (proc.exitCode !== 0 && !options.allowFail) {
		const detail = stderr.trim() || stdout.trim();
		throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}${detail ? `\n${detail}` : ""}`);
	}
	return { exitCode: proc.exitCode, stdout, stderr };
}

function runChecks(): void {
	run(["bun", "run", "typecheck"], { inherit: true });
	run(["bun", "run", "build"], { inherit: true });
	run(["bun", "test"], { inherit: true });
}

function packRelease(): { tgzPath: string; shaPath: string } {
	mkdirSync(RELEASE_DIR, { recursive: true });
	for (const entry of readdirSync(RELEASE_DIR)) {
		if (entry.endsWith(".tgz") || entry.endsWith(".sha256")) {
			rmSync(join(RELEASE_DIR, entry), { force: true });
		}
	}

	run(["bun", "pm", "pack", "--destination", RELEASE_DIR], { inherit: true });

	const tgz = readdirSync(RELEASE_DIR).find(f => f.endsWith(".tgz"));
	if (!tgz) throw new Error("Missing packed tarball in .release/");

	const tgzPath = join(RELEASE_DIR, tgz);
	const hash = new Bun.CryptoHasher("sha256").update(readFileSync(tgzPath)).digest("hex");
	const shaPath = `${tgzPath}.sha256`;
	writeFileSync(shaPath, `${hash}  ${tgz}\n`);
	console.log(`Packed ${RELEASE_DIR}/${tgz} (sha256: ${hash})`);
	return { tgzPath, shaPath };
}

function parseRemoteTagCommit(lsRemoteOutput: string, tag: string): string {
	const lines = lsRemoteOutput
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(Boolean);
	for (const suffix of [`refs/tags/${tag}^{}`, `refs/tags/${tag}`]) {
		for (const line of lines) {
			const [sha, ref] = line.split(/\s+/);
			if (ref === suffix && sha) return sha;
		}
	}
	return "";
}

function publishRelease(versionArg = ""): void {
	if (run(["git", "status", "--porcelain"]).stdout.trim() !== "") {
		throw new Error("Working tree is not clean. Commit or stash changes first.");
	}
	if (run(["gh", "auth", "status"], { allowFail: true }).exitCode !== 0) {
		throw new Error("gh CLI is not authenticated. Run 'gh auth login' first.");
	}

	const pkg = readPackageJson();
	const currentVer = String(pkg.version).trim();
	const targetVer = resolveTargetVersion(currentVer, versionArg);
	const tag = `v${targetVer}`;

	let localTagCommit = "";
	const localTagCheck = run(["git", "rev-parse", "-q", "--verify", `refs/tags/${tag}`], { allowFail: true });
	if (localTagCheck.exitCode === 0) {
		localTagCommit = run(["git", "rev-parse", `${tag}^{commit}`]).stdout.trim();
		const headCommit = run(["git", "rev-parse", "HEAD"]).stdout.trim();
		if (currentVer !== targetVer || localTagCommit !== headCommit) {
			throw new Error(
				`Local tag ${tag} already exists and is not a resumable publish.\nTo inspect: git show --no-patch ${tag}; git status --short; git log -1 --oneline.`,
			);
		}
	}

	const remoteTags = run(["git", "ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
		allowFail: true,
	});
	if (remoteTags.exitCode !== 0) {
		throw new Error(
			`Could not check origin tags; refusing to modify package.json.\nRestore connectivity and rerun: just publish ${targetVer}`,
		);
	}
	if (remoteTags.stdout.trim() !== "") {
		const remoteTagCommit = parseRemoteTagCommit(remoteTags.stdout, tag);
		if (!localTagCommit || remoteTagCommit !== localTagCommit) {
			throw new Error(
				`Remote tag ${tag} already exists and does not match the local resumable tag.\nInspect with: git ls-remote --tags origin 'refs/tags/${tag}*'; do not overwrite the remote tag.`,
			);
		}
	}

	if (currentVer !== targetVer) {
		pkg.version = targetVer;
		if (pkg.omp && typeof pkg.omp === "object") {
			pkg.omp.version = targetVer;
		}
		writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
	}

	if (run(["git", "status", "--porcelain", "package.json"]).stdout.trim() !== "") {
		runChecks();
		run(["git", "add", "package.json"], { inherit: true });
		run(["git", "commit", "-m", `chore(release): ${tag}`], { inherit: true });
	} else {
		runChecks();
	}

	try {
		const { tgzPath, shaPath } = packRelease();

		if (!localTagCommit) {
			run(["git", "tag", "-a", tag, "-m", `Release ${tag}`], { inherit: true });
		}
		run(["git", "push", "origin", "HEAD"], { inherit: true });
		run(["git", "push", "origin", tag], { inherit: true });

		const releases = run(["gh", "release", "list", "--limit", "100", "--json", "tagName", "--jq", ".[].tagName"], {
			allowFail: true,
		});
		if (releases.exitCode !== 0) {
			throw new Error(
				`Could not check GitHub Releases. Retry 'just publish ${targetVer}' after connectivity is restored; it will resume this tag.`,
			);
		}
		const existingTags = releases.stdout
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(Boolean);
		if (existingTags.includes(tag)) {
			throw new Error(`Release ${tag} already exists. Inspect it before uploading or replacing assets.`);
		}

		run(["gh", "release", "create", tag, tgzPath, shaPath, "--title", tag, "--generate-notes"], {
			inherit: true,
		});
	} finally {
		rmSync(RELEASE_DIR, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const [subcommand, arg = ""] = process.argv.slice(2);
	try {
		if (subcommand === "pack") {
			packRelease();
		} else if (subcommand === "publish") {
			publishRelease(arg);
		} else {
			throw new Error("Usage: bun scripts/release.ts <pack|publish> [version]");
		}
	} catch (err) {
		console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
}
