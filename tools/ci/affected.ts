/**
 * Which tests a change can break, by package: the packages it touches and every one that depends on them, through
 * `package.json` or by a relative path (a test that reads apps/host/guest/Dockerfile, say). Whole packages rather than
 * vitest's `--changed`, which follows only imports, so it misses a file a test reads or a script it runs.
 *
 * A path nothing here accounts for runs everything, so something new in the repository is tested too much, never too
 * little. main runs everything whatever changed (.github/workflows/main.yml).
 */
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, matchesGlob, relative, resolve } from "node:path";

/** A folder whose tests run together: a workspace package, or a folder of tools/. */
export interface Unit {
	readonly dir: string;
	/** Its package name; a folder of tools/ has none, so nothing depends on it by name. */
	readonly name?: string;
	/** Whether it has a vitest config and `test` script of its own; the root config runs the others. */
	readonly ownSuite: boolean;
	/** The workspace packages it depends on, by name. */
	readonly dependencies: readonly string[];
	/** The files and folders outside it that its code names by a relative path. */
	readonly reads: readonly string[];
}

export interface Plan {
	/** Why everything runs, when it does. */
	readonly everything?: string;
	/** The folders whose tests run, each with why. */
	readonly units: ReadonlyMap<string, string>;
}

/** Paths no vitest suite depends on, unless one names a file there (`Unit.reads`). CI checks most of them otherwise. */
const UNTESTED = [
	"**/*.md",
	"LICENSE",
	".gitignore",
	"biome.json",
	// The site has a lockfile and a build of its own; the CLI and the host are Go, the isolate runtime Rust.
	"docs/**",
	"apps/site/**",
	"apps/cli/**",
	"apps/host/**",
	"deploy/**",
	"e2e/**",
	"images/browser/**",
	"images/sandbox/**",
];

const SOURCE = /\.(ts|tsx|mts|js|mjs)$/;
const within = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);

/** Whether only the package's own tests can load a file. */
const testOnly = (path: string, unit: Unit): boolean =>
	within(path, `${unit.dir}/test`) || /\.test\.tsx?$/.test(basename(path));

export function planTests(changed: readonly string[], units: readonly Unit[]): Plan {
	const planned = new Map<string, string>();
	/** Units whose dependents are still to add. */
	const queue: Unit[] = [];
	const add = (unit: Unit, why: string): void => {
		if (!planned.has(unit.dir)) planned.set(unit.dir, why);
		if (!queue.includes(unit)) queue.push(unit);
	};
	const testsOnly: { readonly unit: Unit; readonly path: string }[] = [];

	for (const path of changed) {
		const readers = units.filter((unit) => unit.reads.some((read) => within(path, read)));
		for (const reader of readers) add(reader, `reads ${path}`);
		if (matchesGlob(path, "**/*.md")) continue;
		const owner = units.find((unit) => within(path, unit.dir));
		if (owner !== undefined && within(owner.dir, "tools/ci")) return everything(path, units);
		if (owner !== undefined) {
			if (testOnly(path, owner)) testsOnly.push({ unit: owner, path });
			else add(owner, `${path} changed`);
		} else if (readers.length === 0 && !UNTESTED.some((pattern) => matchesGlob(path, pattern))) {
			return everything(path, units);
		}
	}

	for (const unit of queue) {
		for (const dependent of units) {
			const byPath = dependent.reads.some((read) => within(read, unit.dir));
			const byName = unit.name !== undefined && dependent.dependencies.includes(unit.name);
			if (byPath || byName) add(dependent, `depends on ${unit.dir}`);
		}
	}
	for (const { unit, path } of testsOnly) if (!planned.has(unit.dir)) planned.set(unit.dir, `${path} changed`);
	return { units: planned };
}

export function everything(path: string, units: readonly Unit[]): Plan {
	const why = `${path} can affect every test`;
	return { everything: why, units: new Map(units.map((unit) => [unit.dir, why])) };
}

interface Manifest {
	readonly name?: string;
	readonly scripts?: { readonly [name: string]: string };
	readonly dependencies?: { readonly [name: string]: string };
	readonly devDependencies?: { readonly [name: string]: string };
	readonly peerDependencies?: { readonly [name: string]: string };
}

/**
 * Every package pnpm-workspace.yaml names, and every folder of tools/. `changed` is what the change touches: the files
 * it removed or renamed are gone from the checkout, but code that still names one depends on it.
 */
export function readUnits(root: string, changed: readonly string[] = []): Unit[] {
	const removed = changed.filter((path) => !existsSync(join(root, path)));
	const patterns = [...readFileSync(join(root, "pnpm-workspace.yaml"), "utf8").matchAll(/^\s*-\s*"(!?)([^"]+)"/gm)];
	const matching = (excluded: boolean): string[] =>
		patterns
			.filter(([, not]) => (not === "!") === excluded)
			.flatMap(([, , pattern]) => globSync(`${pattern}/package.json`, { cwd: root }))
			.map((path) => dirname(path));
	const outside = new Set(matching(true));
	const packages = [...new Set(matching(false))].filter((dir) => !outside.has(dir)).sort();
	const tools = globSync("tools/*/", { cwd: root }).map((dir) => dir.replace(/\/$/, ""));
	return [
		...packages.map((dir): Unit => {
			const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as Manifest;
			const { name, scripts, dependencies, devDependencies, peerDependencies } = manifest;
			return {
				dir,
				...(name === undefined ? {} : { name }),
				ownSuite: scripts?.test !== undefined,
				dependencies: Object.entries({ ...dependencies, ...devDependencies, ...peerDependencies })
					.filter(([, version]) => version.startsWith("workspace:"))
					.map(([dependency]) => dependency),
				reads: readsOf(root, dir, removed),
			};
		}),
		...tools
			.sort()
			.map((dir): Unit => ({ dir, ownSuite: false, dependencies: [], reads: readsOf(root, dir, removed) })),
	];
}

/**
 * What a folder's code names outside it: every string that is a relative path to something that exists, or did until
 * this change removed it. A source file counts as its whole folder, since it may import its neighbours.
 */
function readsOf(root: string, dir: string, removed: readonly string[]): string[] {
	const reads = new Set<string>();
	const sources = globSync(`${dir}/**/*.{ts,tsx,mts,js,mjs}`, {
		cwd: root,
		exclude: (path) => ["node_modules", "dist", "build", ".wrangler"].includes(basename(path)),
	});
	for (const source of sources) {
		for (const [, path] of readFileSync(join(root, source), "utf8").matchAll(/["'`]((?:\.\.\/)+[^"'`\s$]+)["'`]/g)) {
			const target = resolve(root, dirname(source), path as string);
			const named = relative(root, target);
			// Not in the repository, in this folder, or a folder that holds this one (a script finding the root).
			if (named === "" || named.startsWith("..") || within(named, dir) || within(dir, named)) continue;
			const exists = existsSync(target);
			if (!exists && !removed.some((path) => within(path, named))) continue;
			const isFile = exists ? statSync(target).isFile() : removed.includes(named);
			reads.add(isFile && SOURCE.test(extname(named)) ? dirname(named) : named);
		}
	}
	return [...reads].sort();
}
