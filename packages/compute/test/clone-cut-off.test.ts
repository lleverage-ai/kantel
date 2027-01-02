// A repository's clone that something which takes its sandbox's machine down waits for: cut off, and made at the next start.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecResult } from "../src/backend.ts";
import { cloneCommand } from "../src/environments/environment-forms.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { setup } from "./service-fixture.ts";

const CLONED: ExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };

/** An environment of repositories whose clones of `slow` ones don't end while their call is waited for. */
async function cloning(repos: readonly string[], slow: readonly string[], boot: () => Promise<void> = async () => {}) {
	const clock = { at: Date.UTC(2026, 0, 1) };
	const store = createMemoryStore();
	const stub = createStubBackend({ now: () => clock.at });
	const held = new Set(slow);
	const clones: string[] = [];
	const { api, tom } = setup(
		{
			...stub,
			create: async (spec) => {
				await boot();
				return stub.create(spec);
			},
			exec: (id, request) => {
				const repo = / clone .*acme\/(\w+)'/.exec(request.command)?.[1];
				if (repo === undefined) return stub.exec(id, request);
				clones.push(repo);
				if (!held.has(repo)) return Promise.resolve(CLONED);
				return new Promise((_resolve, reject) => {
					request.signal?.addEventListener("abort", () =>
						reject(new KantelError("unavailable", "The call was aborted")),
					);
				});
			},
		},
		{ store, now: () => clock.at },
	);
	const environment = await tom.createEnvironment({ name: "code" });
	await tom.putEnvironmentRepos(environment.id, {
		repos: repos.map((name) => ({ url: `https://github.com/acme/${name}` })),
	});
	return {
		...{ api, tom, clock, clones, held },
		create: async (how: { autoStopMinutes?: number | null; idleStopMinutes?: number } = {}) =>
			(await tom.createSandbox({ type: "microvm", environment: "code", autoStopMinutes: null, ...how })).id,
		pending: async (id: string) => (await store.sandboxes.get(id))?.pendingProvision?.map(({ kind }) => kind) ?? [],
		degraded: async (id: string) =>
			(await tom.listEvents({ sandboxId: id })).items.filter(({ type }) => type === "sandbox.degraded"),
	};
}

describe("a clone under way", () => {
	it.each([
		["stop", {}, "stopped"],
		["pause", { keepMemory: true }, "paused"],
	] as const)("is cut off by a %s, and made when its sandbox next runs", async (_, how, state) => {
		const { api, tom, clones, held, create, pending, degraded } = await cloning(["one", "two", "three"], ["two"]);
		const id = await create();
		await vi.waitFor(() => expect(clones).toEqual(["one", "two"]));
		expect((await tom.stopSandbox(id, { ...how, wait: true })).state).toBe(state);
		expect(await pending(id)).toEqual(["repos"]);
		held.clear();
		await tom.startSandbox(id, { wait: true });
		await api.service.idle();
		expect(clones).toEqual(["one", "two", "one", "two", "three"]);
		expect(await pending(id)).toEqual([]);
		expect(await degraded(id)).toEqual([]);
	});

	it("is cut off by a delete", async () => {
		const { tom, clones, create } = await cloning(["one"], ["one"]);
		const id = await create();
		await vi.waitFor(() => expect(clones).toEqual(["one"]));
		expect((await tom.deleteSandbox(id)).state).toBe("deleted");
	});

	it("isn't begun where its sandbox's delete was asked for as it booted", async () => {
		let booted = () => {};
		const booting = new Promise<void>((resolve) => (booted = resolve));
		const { tom, clones, create } = await cloning(["one"], ["one"], () => booting);
		const id = await create();
		const deleted = tom.deleteSandbox(id);
		await new Promise((resolve) => setTimeout(resolve, 20));
		booted();
		expect((await deleted).state).toBe("deleted");
		expect(clones).toEqual([]);
	});

	it("is cut off once its sandbox's time is up, and not for its idle time", async () => {
		const { api, tom, clock, clones, create, pending } = await cloning(["one"], ["one"]);
		const timed = await create({ autoStopMinutes: 30 });
		const idle = await create({ idleStopMinutes: 5 });
		await vi.waitFor(() => expect(clones).toHaveLength(2));
		clock.at += 31 * 60_000;
		await api.service.sweep({ scanOnly: true });
		await vi.waitFor(async () => expect(await pending(timed)).toEqual(["repos"]));
		await vi.waitFor(async () => {
			await api.service.sweep({ scanOnly: true });
			expect((await tom.getSandbox(timed)).state).toBe("stopped");
		});
		expect((await tom.getSandbox(idle)).state).toBe("running");
		await tom.deleteSandbox(idle);
	});
});

describe("the command that clones", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	/** A repository of one file, and where to clone it. */
	function repository() {
		const dir = mkdtempSync(join(tmpdir(), "kantel-clone-"));
		dirs.push(dir);
		const source = join(dir, "source");
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", source, "-c", "user.name=Tom", "-c", "user.email=tom@example.com", ...args]);
		mkdirSync(source);
		git("init", "-q");
		writeFileSync(join(source, "file"), "here\n");
		git("add", ".");
		git("commit", "-q", "-m", "First");
		const path = join(dir, "it's here");
		const command = (piece: string) =>
			cloneCommand({ url: `file://${source}`, path }, { credential: [], piece, attempt: 7 });
		const run = (piece = "pw_ours") => execFileSync("/bin/sh", ["-c", command(piece)], { stdio: "pipe" });
		/** `run`, with `script` run just before or just after the command `of` its shell's, such as the clone's `git`. */
		const runWith = (of: "git" | "mv", script: string) => {
			const real = execFileSync("/bin/sh", ["-c", `command -v ${of}`], { encoding: "utf8" }).trim();
			const steps = of === "git" ? [`${real} "$@" || exit`, script] : [script, `exec ${real} "$@"`];
			const bin = join(dir, "bin");
			mkdirSync(bin);
			writeFileSync(join(bin, of), ["#!/bin/sh", ...steps].join("\n"), { mode: 0o755 });
			const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AT: path };
			return execFileSync("/bin/sh", ["-c", command("pw_ours")], { stdio: "pipe", env });
		};
		return { dir, path, run, runWith };
	}

	it("clears away what one of its piece cut off with its machine left, and nothing else beside its path", () => {
		const { dir, path, run } = repository();
		mkdirSync(join(`${path}.kantel-pw_ours-3`, ".git"), { recursive: true });
		for (const other of ["backup", "pw_other-3"]) mkdirSync(`${path}.kantel-${other}`);
		run();
		expect(existsSync(join(path, "file"))).toBe(true);
		expect(readdirSync(dir).sort()).toEqual([
			"it's here",
			"it's here.kantel-backup",
			"it's here.kantel-pw_other-3",
			"source",
		]);
	});

	it("leaves its piece's own clone as it is, and makes it where the disk has none", () => {
		const { path, run } = repository();
		run();
		writeFileSync(join(path, "file"), "edited\n");
		run();
		expect(readFileSync(join(path, "file"), "utf8")).toBe("edited\n");
		expect(() => run("pw_later")).toThrow(/already exists and is not an empty directory/);
		// As in a fork from a snapshot saved before it.
		rmSync(path, { recursive: true });
		run();
		expect(readFileSync(join(path, "file"), "utf8")).toBe("here\n");
	});

	it("clones into an empty directory, and never over what is in one", () => {
		const empty = repository();
		mkdirSync(empty.path);
		empty.run();
		expect(existsSync(join(empty.path, "file"))).toBe(true);
		const full = repository();
		mkdirSync(full.path);
		writeFileSync(join(full.path, "mine"), "mine\n");
		expect(() => full.run()).toThrow(/already exists and is not an empty directory/);
		expect(readdirSync(full.path)).toEqual(["mine"]);
	});

	// Before the command looks at its path again, and after.
	it.each(["git", "mv"] as const)("leaves what is made at its path as it clones, and says so, by its %s", (of) => {
		const { dir, path, runWith } = repository();
		expect(() => runWith(of, 'mkdir "$AT"; echo mine >"$AT/mine"')).toThrow(/was made by something else/);
		expect(readdirSync(path)).toEqual(["mine"]);
		expect(readdirSync(dir).sort()).toEqual(["bin", "it's here", "source"]);
	});

	it.each(["git", "mv"] as const)("is done where another attempt of its piece was first, by its %s", (of) => {
		const { dir, path, runWith } = repository();
		runWith(of, 'mkdir -p "$AT/.git"; touch "$AT/.git/kantel-pw_ours" "$AT/first"');
		expect(readdirSync(path).sort()).toEqual([".git", "first"]);
		expect(readdirSync(dir).sort()).toEqual(["bin", "it's here", "source"]);
	});
});
