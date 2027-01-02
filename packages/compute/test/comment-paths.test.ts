// What goes wrong with comments as code moves. They name files by hand, and a bare name stops saying which once two folders
// have one; and a declaration that moves leaves its comment behind, over whatever came next.
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

const PACKAGE = resolve(import.meta.dirname, "..");
const FILES = globSync("{src,test}/**/*.ts", { cwd: PACKAGE });

/** Whether `name`, in a comment of `file`, is one file: a path from `src/`, the package, the repository or `file`, or the end of one file's. */
function namesOne(name: string, file: string): boolean {
	if (name.startsWith(".")) return existsSync(join(PACKAGE, dirname(file), name));
	if (["src", ".", "../.."].some((from) => existsSync(join(PACKAGE, from, name)))) return true;
	return FILES.filter((path) => path.endsWith(`/${name}`)).length === 1;
}

it("names one file wherever a comment names one; give its path from src/", () => {
	const named = FILES.flatMap((file) =>
		readFileSync(join(PACKAGE, file), "utf8")
			.split("\n")
			.flatMap((line, at) =>
				[...line.matchAll(/`([\w./-]+\.ts)`/g)].map(([, name = ""]) => ({
					file,
					name,
					at: `${file}:${at + 1} ${name}`,
				})),
			),
	);
	expect(named.length).toBeGreaterThan(200);
	expect(named.filter(({ file, name }) => !namesOne(name, file)).map(({ at }) => at)).toEqual([]);
});

it("has no doc comment left over another, in any package or app", () => {
	const root = resolve(PACKAGE, "../..");
	const files = globSync("{packages,apps}/*/src/**/*.{ts,tsx}", { cwd: root });
	expect(files.length).toBeGreaterThan(1000);
	const stray = files.flatMap((file) =>
		[...readFileSync(join(root, file), "utf8").matchAll(/\*\/[ \t]*\n[ \t]*\/\*\*/g)].map(
			({ index, input }) => `${file}:${input.slice(0, index).split("\n").length}`,
		),
	);
	expect(stray).toEqual([]);
});
