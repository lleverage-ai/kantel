// Comments name files by hand, and a bare name stops saying which once two folders have one: each is caught here.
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
