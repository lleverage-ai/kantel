// The operator's lists of settings, held to the one the gateway reads (`COMPUTE_SETTINGS`).
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { COMPUTE_SETTINGS } from "../../src/gateway/compute-config.ts";

const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");
/** Those an install from Compose isn't offered, and why. */
const LEFT_OUT: readonly string[] = [
	// For a gateway run without Compose: the default is the installer the guide has people use.
	"KANTEL_COMPUTE_JOIN_COMMAND",
	// Image patching, which only the API reference describes so far.
	"KANTEL_IMAGE_PATCHING",
	"KANTEL_BASE_IMAGE_INDEX",
	// No longer read.
	"KANTEL_COMPUTE_POOLS",
];
const OFFERED = [
	...Object.keys(COMPUTE_SETTINGS).filter((name) => !LEFT_OUT.includes(name)),
	// Read by main.ts, and needed with some of these.
	"KANTEL_SECRETS_KEY",
	"KANTEL_BUNDLES_DIR",
	"KANTEL_TRUSTED_PROXIES",
];

it("passes each setting on from the Compose stack, but for those left out", () => {
	const compose = read("deploy/compose/compose.yaml");
	expect(OFFERED.filter((name) => !compose.includes(`      ${name}: \${${name}:-`))).toEqual([]);
	expect(LEFT_OUT.filter((name) => compose.includes(name))).toEqual([]);
});

it("has each setting it passes on in the install guide's table", () => {
	const rows = read("docs/site/src/content/docs/self-hosting/install.md").match(/^\| `KANTEL_[^|]*/gm) ?? [];
	const listed = rows.join();
	// Told of with the setting it goes with.
	const beside = ["KANTEL_BUNDLES_DIR"];
	expect(OFFERED.filter((name) => !beside.includes(name) && !listed.includes(`\`${name}\``))).toEqual([]);
});
