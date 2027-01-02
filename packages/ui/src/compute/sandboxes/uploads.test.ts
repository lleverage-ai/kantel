import { describe, expect, it, vi } from "vitest";
import { cliCopyInCommand, FileThereError, FileTooLargeError, type FileUpload } from "../compute-model.ts";
import { createUploads, type Upload } from "./uploads.ts";

/** Uploads whose every send waits to be ended by the test, in the order they began. */
function held() {
	const sent: { path: string; how: FileUpload; end: () => void; fail: (error: unknown) => void }[] = [];
	const settled: string[] = [];
	const uploads = createUploads(
		(path, _file, how) =>
			new Promise<void>((resolve, reject) => {
				sent.push({ path, how, end: resolve, fail: reject });
				how.signal.addEventListener("abort", () => reject(how.signal.reason));
			}),
		(folder) => settled.push(folder),
	);
	const files = (...names: string[]) => names.map((name) => ({ file: new File(["12345"], name) }));
	const states = () => uploads.list().map(({ name, state }) => `${name} ${state.is}`);
	const key = (name: string) => uploads.list().find((upload) => upload.name === name)?.key as Upload["key"];
	return { uploads, sent, settled, files, states, key };
}

describe("files on their way into a sandbox", () => {
	it("go one after another to the folder they were given to, and say how far each has got", async () => {
		const { uploads, sent, settled, files, states } = held();
		uploads.add("home/user", files("a", "b"));
		uploads.add("", files("c"));
		expect(states()).toEqual(["a sending", "b waiting", "c waiting"]);
		sent[0]?.how.onSent(3);
		expect(uploads.list()[0]?.state).toEqual({ is: "sending", sent: 3 });
		sent[0]?.end();
		await vi.waitFor(() => expect(states()).toEqual(["a done", "b sending", "c waiting"]));
		sent[1]?.end();
		await vi.waitFor(() => expect(sent).toHaveLength(3));
		sent[2]?.end();
		await vi.waitFor(() => expect(states()).toEqual(["a done", "b done", "c done"]));
		expect(sent.map(({ path }) => path)).toEqual(["home/user/a", "home/user/b", "c"]);
		expect(settled).toEqual(["home/user", "home/user", ""]);
	});

	it("never replace what is there without being told to, and hold up none of the others meanwhile", async () => {
		const { uploads, sent, settled, files, states, key } = held();
		uploads.add("w", files("a", "b"));
		expect(sent[0]?.how.replace).toBe(false);
		sent[0]?.fail(new FileThereError());
		await vi.waitFor(() => expect(states()).toEqual(["a asks", "b sending"]));
		expect(settled).toEqual([]);
		// Told twice, it goes once.
		const a = key("a");
		uploads.replace(a);
		uploads.replace(a);
		expect(states()).toEqual(["a waiting", "b sending"]);
		sent[1]?.end();
		await vi.waitFor(() => expect(states()).toEqual(["a sending", "b done"]));
		expect(sent).toHaveLength(3);
		expect(sent.map(({ how }) => how.replace)).toEqual([false, false, true]);
		// That was for that go: what is there by the next may be another's.
		sent[2]?.fail(Object.assign(new Error("Its host went away"), { status: 503 }));
		await vi.waitFor(() => expect(states()).toEqual(["a failed", "b done"]));
		uploads.retry(a);
		uploads.retry(a);
		expect(sent).toHaveLength(4);
		expect(sent[3]?.how.replace).toBe(false);
		sent[3]?.fail(new FileThereError());
		await vi.waitFor(() => expect(states()).toEqual(["a asks", "b done"]));
	});

	it("are let go of when taken off, the next going on, and the folder read again in case it had arrived", async () => {
		const { uploads, sent, settled, files, states, key } = held();
		uploads.add("w", files("a", "b", "c"));
		uploads.remove(key("b"));
		uploads.remove(key("a"));
		expect(sent[0]?.how.signal.aborted).toBe(true);
		await vi.waitFor(() => expect(states()).toEqual(["c sending"]));
		expect(settled).toEqual(["w"]);
		// What is still said of one let go of changes nothing.
		sent[0]?.how.onSent(5);
		expect(states()).toEqual(["c sending"]);
		uploads.stop();
		expect(sent[1]?.how.signal.aborted).toBe(true);
		expect(uploads.list()).toEqual([]);
	});

	it("say why one failed, which goes again as it went, asking first where it didn't say to replace", async () => {
		const { uploads, sent, files, states, key } = held();
		uploads.add("w", files("a"));
		sent[0]?.fail(Object.assign(new Error("The sandbox's disk is full"), { status: 429 }));
		await vi.waitFor(() => expect(states()).toEqual(["a failed"]));
		expect(uploads.list()[0]?.state).toEqual({ is: "failed", why: "The sandbox's disk is full" });
		uploads.replace(key("a"));
		expect(states()).toEqual(["a failed"]);
		uploads.retry(key("a"));
		expect(sent[1]?.how.replace).toBe(false);
		sent[1]?.fail(new TypeError("Failed to fetch"));
		await vi.waitFor(() => expect(states()).toEqual(["a failed"]));
		const maybe = "It may be there all the same: look before you try again.";
		expect(uploads.list()[0]?.state).toMatchObject({ why: `Kantel didn't answer. ${maybe}` });
		uploads.retry(key("a"));
		sent[2]?.fail(Object.assign(new Error("Its host went away"), { status: 503 }));
		await vi.waitFor(() => expect(states()).toEqual(["a failed"]));
		expect(uploads.list()[0]?.state).toMatchObject({ why: `Its host went away. ${maybe}` });
	});

	it("leave to the CLI a folder, which is never sent, and a file too big for here", async () => {
		const { uploads, sent, files, states } = held();
		uploads.add("w", [{ file: new File([], "site"), isFolder: true }, ...files("big")]);
		expect(states()).toEqual(["site by-cli", "big sending"]);
		sent[0]?.fail(new FileTooLargeError(5));
		await vi.waitFor(() => expect(states()).toEqual(["site by-cli", "big by-cli"]));
		expect(sent).toHaveLength(1);
		expect(cliCopyInCommand("sbx_1", "my file", "home/user")).toBe("kantel scp './my file' sbx_1:/home/user/");
		expect(cliCopyInCommand("sbx_1", "site", "", true)).toBe("kantel scp -r ./site sbx_1:/");
	});
});
