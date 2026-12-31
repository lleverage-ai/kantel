import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { releaseChecksums, type Sources } from "../site-checksums.ts";

const SIGNER = "https://github.com/lleverage-ai/kantel/.github/workflows/release.yml@refs/heads/main";
const installer = (version: string) => `#!/bin/sh\nset -eu\n\nKANTEL_RELEASE_VERSION="${version}"\n`;
const sum = (name: string, of: string) => `${of.repeat(64)}  ${name}`;

interface Release {
	installer: string;
	sums: string[];
	/** The files of each attestation that covers its installer; none, and gh refuses it. */
	attested: string[][];
}

/** A release as the workflow makes it. */
function release(version: string, digit: string): Release {
	const sums = [sum("kantel-linux-amd64", digit), sum("install-cli.sh", "e")];
	return { installer: installer(version), sums, attested: [[...sums].reverse()] };
}

function sources(releases: Record<string, Release>, latest = Object.keys(releases)[0]): Sources {
	return {
		gh: async (args) => {
			if (args[0] === "release") {
				const tags = [...Object.keys(releases), "host-images-20260101"];
				return JSON.stringify(tags.map((tagName) => ({ tagName, isLatest: tagName === latest })));
			}
			if (args[1] === "trusted-root") return "keys\n";
			expect(args.slice(0, 2)).toEqual(["attestation", "verify"]);
			expect(args[args.indexOf("--cert-identity") + 1]).toBe(SIGNER);
			const text = readFileSync(args[2]!, "utf8");
			const signed = Object.values(releases).find((r) => r.installer === text && r.attested.length > 0);
			if (!signed) throw new Error(`no attestation for ${basename(args[2]!)}`);
			return JSON.stringify(
				signed.attested.map((files) => ({
					verificationResult: {
						statement: {
							subject: files.map((line) => ({ name: line.slice(66), digest: { sha256: line.slice(0, 64) } })),
						},
					},
				})),
			);
		},
		download: async (url) => {
			const [tag, name] = url.split("/").slice(-2);
			const from = releases[tag!]!;
			return name === "SHA256SUMS" ? `${from.sums.join("\n")}\n` : from.installer;
		},
	};
}

describe("the checksums kantel.dev publishes", () => {
	it("are every release's, with which is the latest", async () => {
		const files = await releaseChecksums(
			sources(
				{
					"v0.3.0-rc.1": release("0.3.0-rc.1", "3"),
					"v0.2.0": release("0.2.0", "2"),
					"v0.1.0": release("0.1.0", "1"),
				},
				"v0.2.0",
			),
			"0.3.0-rc.1",
		);
		expect([...files.keys()]).toEqual([
			"latest.txt",
			"v0.3.0-rc.1/SHA256SUMS",
			"v0.2.0/SHA256SUMS",
			"v0.1.0/SHA256SUMS",
		]);
		expect(files.get("latest.txt")).toBe("0.2.0\n");
		expect(files.get("v0.1.0/SHA256SUMS")).toBe(`${sum("kantel-linux-amd64", "1")}\n${sum("install-cli.sh", "e")}\n`);
	});

	it("are the run's whose files are out, for a release that was run twice", async () => {
		const twice = release("0.1.0", "1");
		twice.attested.unshift([sum("kantel-linux-amd64", "9"), sum("install-cli.sh", "e")]);
		const files = await releaseChecksums(sources({ "v0.1.0": twice }));
		expect(files.get("v0.1.0/SHA256SUMS")).toContain(sum("kantel-linux-amd64", "1"));
	});

	it("are none at all when one release doesn't verify", async () => {
		const good = release("0.2.0", "2");
		const replaced = { ...release("0.1.0", "1"), sums: [sum("kantel-linux-amd64", "9"), sum("install-cli.sh", "e")] };
		await expect(releaseChecksums(sources({ "v0.2.0": good, "v0.1.0": replaced }))).rejects.toThrow(
			"v0.1.0: its SHA256SUMS isn't what the release workflow attested",
		);
		const unsigned = { ...release("0.1.0", "1"), attested: [] };
		await expect(releaseChecksums(sources({ "v0.2.0": good, "v0.1.0": unsigned }))).rejects.toThrow("no attestation");
		// Signed, but another release: an old one can't be passed off as a new one.
		await expect(releaseChecksums(sources({ "v0.2.0": release("0.1.0", "1") }))).rejects.toThrow(
			"v0.2.0: its install-cli.sh is another release's",
		);
	});

	it("aren't published without the release that has just come out", async () => {
		await expect(releaseChecksums(sources({ "v0.1.0": release("0.1.0", "1") }), "0.2.0")).rejects.toThrow(
			"GitHub doesn't list v0.2.0",
		);
	});

	it("are none in a build that isn't the deploy's, nor what an earlier build left, with no gh or network", () => {
		const out = join(mkdtempSync(join(tmpdir(), "kantel-site-")), "releases");
		mkdirSync(out);
		writeFileSync(join(out, "latest.txt"), "9.9.9\n");
		const script = join(import.meta.dirname, "../site-checksums.ts");
		const said = execFileSync(process.execPath, [script, out], { env: { PATH: "" }, encoding: "utf8" });
		expect(said).toContain("publishing no release's checksums");
		expect(existsSync(out)).toBe(false);
	});
});
