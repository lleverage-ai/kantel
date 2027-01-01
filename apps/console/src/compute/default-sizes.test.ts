/** The sizes a host offers unless set otherwise are one set of figures, written in several places: each is held to the host's. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SANDBOX_SHAPES } from "@kantel/ui";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const docs = join(root, "docs/site/src/content/docs");
const pages = readdirSync(docs, { recursive: true, encoding: "utf8" })
	.filter((path) => path.endsWith(".md"))
	.map((path) => ({ path, text: readFileSync(join(docs, path), "utf8") }));

const figures = (found: Iterable<RegExpMatchArray>, perGb = 1) =>
	Object.fromEntries(
		[...found].map(([, name = "", vcpus, memory, disk]) => [
			name,
			{ vcpus: Number(vcpus), memoryMb: Number(memory) * perGb, diskGb: Number(disk) },
		]),
	);

/** `DefaultSizes`, which every host with no sizes of its own offers. */
const host = figures(
	read("apps/host/internal/microvm/sizes.go").matchAll(
		/\{Name: "(\w+)", VCPUs: (\d+), MemoryMiB: (\d+), DiskGiB: (\d+)\}/g,
	),
);
const usual = host.default;

describe("the default sizes", () => {
	it("are small, default and large on a host", () => {
		expect(Object.keys(host)).toEqual(["small", "default", "large"]);
	});

	it("are the stub gateway's", () => {
		const stub = figures(
			read("packages/compute/src/stub-backend.ts").matchAll(
				/\{ name: "(\w+)", vcpus: (\d+), memoryMb: (\d+), diskGb: (\d+) \}/g,
			),
		);
		expect(stub).toMatchObject(host);
	});

	it("are the console's sample presets, and its sliders start at the default", () => {
		const { presets, vcpus, memoryMb, diskGb } = DEFAULT_SANDBOX_SHAPES.microvm;
		expect(Object.fromEntries(presets.map(({ name, ...shape }) => [name, shape]))).toMatchObject(host);
		expect({ vcpus: vcpus.default, memoryMb: memoryMb.default, diskGb: diskGb?.default }).toEqual(usual);
	});

	it("are what the docs say", () => {
		const table = read("docs/site/src/content/docs/hosts.md").matchAll(
			/^\| `(\w+)` \| (\d+) \| (\d+) GiB \| (\d+) GiB \|$/gm,
		);
		expect(figures(table, 1024)).toEqual(host);

		// What `kantel new` prints for a microVM of no particular size, and a default microVM's JSON.
		const made = pages.flatMap(({ path, text }) =>
			[...text.matchAll(/^Created \S+ \(\S+\): microvm, (\d+) vCPU, (\d+) GB memory, (\d+) GB disk/gm)].map(
				([, cpus, memory, disk]) => ({
					path,
					vcpus: Number(cpus),
					memoryMb: Number(memory) * 1024,
					diskGb: Number(disk),
				}),
			),
		);
		expect(made.length).toBeGreaterThan(2);
		for (const { path, ...shape } of made) expect(shape, path).toEqual(usual);
		const shown = pages.flatMap(({ text }) => [...text.matchAll(/"size": "default", "resources": (\{[^}]*\})/g)]);
		expect(shown.length).toBeGreaterThan(0);
		for (const [, resources = ""] of shown) expect(JSON.parse(resources)).toEqual(usual);
	});
});
