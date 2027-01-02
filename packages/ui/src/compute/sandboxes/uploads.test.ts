// biome-ignore lint/correctness/noNodejsModules: a test alone, for the collector to run when it says.
import { setFlagsFromString } from "node:v8";
// biome-ignore lint/correctness/noNodejsModules: as above.
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { cliCopyInCommand, FileThereError, FileTooLargeError, type FileUpload } from "../compute-model.ts";
import { CANCEL_SETTLES_MS, createUploads, type Upload } from "./uploads.ts";

/** Uploads whose every send waits to be ended by the test, in the order they began. */
function held() {
	const sent: { path: string; how: FileUpload; end: () => void; fail: (error: unknown) => void }[] = [];
	const uploads = createUploads(
		(path, _file, how) =>
			new Promise<void>((resolve, reject) => {
				sent.push({ path, how, end: resolve, fail: reject });
				how.signal.addEventListener("abort", () => reject(how.signal.reason));
			}),
	);
	const files = (...names: string[]) => names.map((name) => ({ file: new File(["12345"], name) }));
	const states = () => uploads.list().map(({ name, state }) => `${name} ${state.is}`);
	const key = (name: string) => uploads.list().find((upload) => upload.name === name)?.key as Upload["key"];
	return { uploads, sent, files, states, key };
}

describe("files on their way into a sandbox", () => {
	it("go one after another to the folder they were given to, and say how far each has got", async () => {
		const { uploads, sent, files, states } = held();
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
		expect(uploads.changes()).toBe(3);
	});

	it("never replace what is there without being told to, and hold up none of the others meanwhile", async () => {
		const { uploads, sent, files, states, key } = held();
		uploads.add("w", files("a", "b"));
		expect(sent[0]?.how.replace).toBe(false);
		sent[0]?.fail(new FileThereError());
		await vi.waitFor(() => expect(states()).toEqual(["a asks", "b sending"]));
		expect(uploads.changes()).toBe(0);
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

	it("are let go of when taken off, one on its way saying it may be there until its folder has been read since", async () => {
		vi.useFakeTimers();
		const { uploads, sent, files, states, key } = held();
		uploads.add("w", files("a", "b", "c"));
		// One that hadn't begun can't be there.
		uploads.remove(key("b"));
		const a = key("a");
		uploads.remove(a);
		expect(sent[0]?.how.signal.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(states()).toEqual(["a cancelled", "c sending"]);
		// What is still said of it changes nothing.
		sent[0]?.how.onSent(5);
		expect(states()).toEqual(["a cancelled", "c sending"]);
		// A read begun while its sandbox may be putting it there doesn't say; nor does another folder's.
		expect(uploads.changes()).toBe(1);
		uploads.wasRead("w", 1);
		await vi.advanceTimersByTimeAsync(CANCEL_SETTLES_MS);
		expect(uploads.changes()).toBe(2);
		uploads.wasRead("w", 1);
		uploads.wasRead("", 2);
		expect(states()).toEqual(["a cancelled", "c sending"]);
		uploads.wasRead("w", 2);
		expect(states()).toEqual(["c sending"]);
		// Dismissed, or its page left, no read is waited for.
		const c = key("c");
		uploads.remove(c);
		uploads.remove(c);
		expect(states()).toEqual([]);
		uploads.add("w", files("d"));
		await vi.advanceTimersByTimeAsync(0);
		uploads.remove(key("d"));
		uploads.stop();
		expect(sent.at(-1)?.how.signal.aborted).toBe(true);
		expect(uploads.list()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
		vi.useRealTimers();
	});

	it("say what came of one cancelled as it was answered, and that a replaced file may be gone", async () => {
		const ends: ((how: "done" | "there") => void)[] = [];
		const uploads = createUploads(
			() =>
				new Promise((resolve, reject) => {
					ends.push((how) => (how === "done" ? resolve() : reject(new FileThereError())));
				}),
		);
		const cancelled = (name: string) => {
			uploads.add("w", [{ file: new File(["1"], name) }]);
			uploads.remove(uploads.list().at(-1)?.key as number);
		};
		const states = () => uploads.list().map(({ name, state }) => `${name} ${state.is}`);
		cancelled("arrived");
		ends[0]?.("done");
		await vi.waitFor(() => expect(states()).toEqual(["arrived done"]));
		cancelled("refused");
		ends[1]?.("there");
		await vi.waitFor(() => expect(states()).toEqual(["arrived done"]));
		uploads.add("w", [{ file: new File(["1"], "old") }]);
		ends[2]?.("there");
		await vi.waitFor(() => expect(states()).toEqual(["arrived done", "old asks"]));
		const old = uploads.list().at(-1)?.key as number;
		uploads.replace(old);
		uploads.remove(old);
		expect(uploads.list().at(-1)?.state).toEqual({ is: "cancelled", replacing: true });
		uploads.stop();
	});

	it("let go of a file that won't be sent again, and keep one that can be", async () => {
		const uploads = createUploads(async (path, _file, { signal }) => {
			if (path === "w/big") throw new FileTooLargeError(5);
			if (path === "w/failed") throw new Error("The sandbox's disk is full");
			if (path === "w/there") throw new FileThereError();
			if (path === "w/going") await new Promise((_, reject) => signal.addEventListener("abort", reject));
		});
		const held = new Map<string, WeakRef<File>>();
		const give = (name: string) => {
			const file = new File(["12345"], name);
			held.set(name, new WeakRef(file));
			uploads.add("w", [{ file }]);
		};
		for (const name of ["done", "big", "failed", "there", "going"]) give(name);
		const ended = ["done done", "big by-cli", "failed failed", "there asks", "going sending"];
		await vi.waitFor(() => expect(uploads.list().map(({ name, state }) => `${name} ${state.is}`)).toEqual(ended));
		uploads.remove(uploads.list().at(-1)?.key as number);
		// A file just made is held until this turn is over.
		await new Promise((resolve) => setTimeout(resolve, 0));
		setFlagsFromString("--expose-gc");
		runInNewContext("gc")();
		const kept = [...held].filter(([, file]) => file.deref() !== undefined).map(([name]) => name);
		expect(kept).toEqual(["failed", "there"]);
		uploads.stop();
	});

	it("leave every other one as it was while one says how far it has got, for its row alone to be drawn again", () => {
		const { uploads, sent, files } = held();
		uploads.add("w", files("a", "b", "c"));
		const before = uploads.list();
		sent[0]?.how.onSent(3);
		const after = uploads.list();
		expect(after.map((upload, at) => upload === before[at])).toEqual([false, true, true]);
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
