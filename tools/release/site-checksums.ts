// Writes the checksums kantel.dev publishes, which cli.sh and `kantel update` hold what they download from GitHub to:
//   releases/latest.txt               the latest release's version, such as 0.17.1
//   releases/v<version>/SHA256SUMS    every release's files, as its attestation has them
// kantel.dev is deployed from main, apart from the releases, so replacing the CLI on someone's machine takes both.
//
//   node tools/release/site-checksums.ts <directory>    run by apps/site before every dev and build
//
// Only with KANTEL_RELEASE_CHECKSUMS=1, as site-deploy.yml sets it, which needs the network and a signed-in gh (GH_TOKEN).
// It then stops the build unless every release verifies: the site stays as it was deployed last, with the checksums it
// has. Any other build publishes none, and says so. KANTEL_RELEASE_EXPECTED is a version that must be among them.

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const REPO = "lleverage-ai/kantel";
/** Who may build a release: the release workflow, on main, as hosts check it (apps/host/cmd/kantel-host/provenance.go). */
const SIGNER = `https://github.com/${REPO}/.github/workflows/release.yml@refs/heads/main`;
const AT_ONCE = 8;
const KEYS = "trusted_root.jsonl";

export interface Sources {
	/** Runs gh, and answers what it prints. */
	gh(args: string[]): Promise<string>;
	/** The text of a release's file. */
	download(url: string): Promise<string>;
}

interface Verified {
	verificationResult: { statement: { subject: { name: string; digest: { sha256: string } }[] } };
}

const lines = (text: string) => text.trim().split("\n").sort().join("\n");

/** The SHA256SUMS of the release `tag`, from the attestation that covers it. Throws unless that verifies. */
async function attestedSums({ gh, download }: Sources, tag: string, dir: string): Promise<string> {
	const from = `https://github.com/${REPO}/releases/download/${tag}`;
	const [installer, sums] = await Promise.all([download(`${from}/install-cli.sh`), download(`${from}/SHA256SUMS`)]);
	// One attestation covers a release's files, this script among them, and the script says which release it is: so an
	// older release's files, attested too, can't be put in this one's place.
	if (!installer.includes(`\nKANTEL_RELEASE_VERSION="${tag.slice(1)}"\n`)) {
		throw new Error(`${tag}: its install-cli.sh is another release's`);
	}
	const file = join(dir, `${tag}-install-cli.sh`);
	writeFileSync(file, installer);
	const by = ["--repo", REPO, "--cert-identity", SIGNER, "--custom-trusted-root", join(dir, KEYS)];
	const verified: Verified[] = JSON.parse(await gh(["attestation", "verify", file, ...by, "--format", "json"]));
	// More than one where a release was run again: its files are one run's.
	for (const { verificationResult } of verified) {
		const attested = verificationResult.statement.subject.map((s) => `${s.digest.sha256}  ${s.name}`).join("\n");
		if (lines(attested) === lines(sums)) return `${lines(attested)}\n`;
	}
	throw new Error(`${tag}: its SHA256SUMS isn't what the release workflow attested`);
}

/** The files to publish, by path. Throws unless every release verifies, and `expected`, if any, is one of them. */
export async function releaseChecksums(sources: Sources, expected = ""): Promise<Map<string, string>> {
	const list = ["release", "list", "--repo", REPO, "--limit", "1000", "--exclude-drafts", "--json", "tagName,isLatest"];
	const all: { tagName: string; isLatest: boolean }[] = JSON.parse(await sources.gh(list));
	// Other things are released there too, such as host images.
	const releases = all.filter((r) => /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(r.tagName));
	const latest = releases.find((r) => r.isLatest);
	if (!latest) throw new Error("GitHub names no latest release");
	if (expected && !releases.some((r) => r.tagName === `v${expected}`)) {
		throw new Error(`GitHub doesn't list v${expected}: run this again once it does`);
	}
	const files = new Map([["latest.txt", `${latest.tagName.slice(1)}\n`]]);
	const dir = mkdtempSync(join(tmpdir(), "kantel-checksums-"));
	try {
		// Sigstore's and GitHub's keys, once: each verification would fetch them again, and any of those can fail.
		writeFileSync(join(dir, KEYS), await sources.gh(["attestation", "trusted-root"]));
		for (let i = 0; i < releases.length; i += AT_ONCE) {
			const some = releases.slice(i, i + AT_ONCE);
			const sums = await Promise.all(some.map((r) => attestedSums(sources, r.tagName, dir)));
			for (const [n, r] of some.entries()) files.set(`${r.tagName}/SHA256SUMS`, sums[n]!);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return files;
}

const run = promisify(execFile);
const github: Sources = {
	gh: async (args) => (await run("gh", args, { maxBuffer: 64 << 20, timeout: 120_000 })).stdout,
	download: async (url) => {
		const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
		if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
		return res.text();
	},
};

async function main(): Promise<void> {
	const out = process.argv[2];
	if (!out) throw new Error("usage: site-checksums.ts <directory>");
	// First, so a build that verifies nothing doesn't publish what an earlier one left.
	rmSync(out, { recursive: true, force: true });
	if (process.env.KANTEL_RELEASE_CHECKSUMS !== "1") {
		console.log("site-checksums: publishing no release's checksums (only with KANTEL_RELEASE_CHECKSUMS=1)");
		return;
	}
	const files = await releaseChecksums(github, process.env.KANTEL_RELEASE_EXPECTED);
	for (const [path, text] of files) {
		mkdirSync(dirname(join(out, path)), { recursive: true });
		writeFileSync(join(out, path), text);
	}
	console.log(`site-checksums: verified ${files.size - 1} releases, the latest ${files.get("latest.txt")?.trim()}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error: Error) => {
		console.error(`site-checksums: ${error.message}`);
		process.exit(1);
	});
}
