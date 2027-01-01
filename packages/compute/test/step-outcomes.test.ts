// What a stop, pause or start can leave behind, in one table: what the machine does, whether the memory its commands ran
// in is there, and what the sandbox is recorded as. Its egress, its Git signing, its commands and what starts it again
// each go by the same rows, so none can answer for a state the others don't know of.
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { type BackendEgress, bootDroppedMemory, type SandboxBackend, stopLeft } from "../src/backend.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { setup } from "./service-fixture.ts";
import { keptCommands, policyUpdates } from "./whole.ts";

const full = () => new KantelError("unavailable", "no space left on device");

interface Outcome {
	readonly name: string;
	readonly step: "stop" | "pause" | "resume";
	/** Whether its host carried the step out before it answered `fails` (or said what it kept, `memory`). */
	readonly done: boolean;
	readonly fails?: () => KantelError;
	readonly memory?: boolean;
	/** Its host kept the memory though the snapshot it answered couldn't hold it (`memory: false`). */
	readonly memoryKept?: boolean;
	/** Stopped by the sweep, as its time is up, rather than asked for. */
	readonly swept?: boolean;
	readonly machine: "up" | "down";
	readonly kept: boolean;
	readonly record: "running" | "stopped" | "paused" | "error";
}

const OUTCOMES: readonly Outcome[] = [
	{ name: "a stop", step: "stop", done: true, machine: "down", kept: false, record: "stopped" },
	{ name: "a pause", step: "pause", done: true, machine: "down", kept: true, record: "paused" },
	{
		name: "a pause made cold",
		step: "pause",
		done: true,
		memory: false,
		machine: "down",
		kept: false,
		record: "stopped",
	},
	{
		name: "a pause whose snapshot couldn't hold its memory",
		step: "pause",
		done: true,
		memory: false,
		memoryKept: true,
		machine: "down",
		kept: true,
		record: "paused",
	},
	{
		name: "a stop whose snapshot failed, its machine down",
		step: "stop",
		done: true,
		fails: () => stopLeft(full(), "stopped"),
		machine: "down",
		kept: false,
		record: "stopped",
	},
	{
		name: "a pause whose snapshot failed, its machine down and its memory kept",
		step: "pause",
		done: true,
		fails: () => stopLeft(full(), "paused"),
		machine: "down",
		kept: true,
		record: "paused",
	},
	{
		name: "a pause that failed, its machine down and its memory lost",
		step: "pause",
		done: true,
		fails: () => stopLeft(full(), "stopped"),
		machine: "down",
		kept: false,
		record: "stopped",
	},
	{
		name: "a pause that failed, its machine running on",
		step: "pause",
		done: false,
		fails: full,
		machine: "up",
		kept: true,
		record: "error",
	},
	{
		name: "a due stop whose host is away",
		step: "stop",
		swept: true,
		done: false,
		fails: full,
		machine: "up",
		kept: true,
		record: "running",
	},
	{
		name: "a resume that failed, its memory kept",
		step: "resume",
		done: false,
		fails: full,
		machine: "down",
		kept: true,
		record: "error",
	},
	{
		name: "a resume that failed, its memory let go",
		step: "resume",
		done: false,
		fails: () => bootDroppedMemory(full()),
		machine: "down",
		kept: false,
		record: "error",
	},
];

/** A sandbox with a command running in it, once `outcome` has happened to it. */
async function after(outcome: Outcome) {
	const clock = { at: Date.UTC(2026, 0, 1) };
	const store = createMemoryStore();
	const stub = createStubBackend({ now: () => clock.at });
	const egress: (BackendEgress | undefined)[] = [];
	const signing: number[] = [];
	let machine: "up" | "down" = "up";
	let failing = false;
	const stepped = async <T>(step: () => Promise<T>, leaves: "up" | "down", late: boolean): Promise<T> => {
		if (failing && outcome.fails !== undefined) {
			if (late) {
				await step();
				machine = leaves;
			}
			throw outcome.fails();
		}
		const answer = await step();
		machine = leaves;
		return answer;
	};
	const backend: SandboxBackend = {
		...stub,
		stop: async (id, options) => {
			const taken = await stepped(() => stub.stop(id, options), "down", outcome.done);
			if (!failing || outcome.memory === undefined) return taken;
			return { ...taken, memory: outcome.memory, ...(outcome.memoryKept === true ? { memoryKept: true } : {}) };
		},
		start: (id, options) => stepped(() => stub.start(id, options), "up", outcome.done),
		resume: (id, options) => stepped(() => stub.resume(id, options), "up", outcome.done),
		policyUpdates: policyUpdates({
			egress: async (_id, sent) => {
				egress.push(sent);
			},
			signing: async (_id, _signing, version) => {
				signing.push(version);
			},
		}),
		keptCommands: keptCommands({
			result: async () => {
				if (machine === "up") return { running: true, stdout: "", stderr: "" };
				throw new KantelError("unavailable", "The sandbox isn't running");
			},
		}),
	};
	const { api, tom } = setup(backend, { now: () => clock.at, store });
	const environment = await tom.createEnvironment({ name: "work" });
	const { id } = await tom.createSandbox({
		type: "microvm",
		environment: environment.id,
		wait: true,
		autoStopMinutes: 5,
	});
	await api.service.idle();
	const accountId = (await store.sandboxes.get(id))?.accountId ?? "";
	await store.commands.put({
		id: "cmd_running",
		sandboxId: id,
		accountId,
		command: "./serve",
		state: "running",
		stdout: "",
		stderr: "",
		truncated: false,
		startedAt: clock.at,
		detached: true,
	});
	if (outcome.step === "resume") await tom.stopSandbox(id, { keepMemory: true, wait: true });
	failing = true;
	if (outcome.swept === true) {
		clock.at += 6 * 60_000;
		await api.service.sweep();
	} else if (outcome.step === "resume") {
		await tom.resumeSandbox(id, { wait: true }).catch(() => undefined);
	} else {
		await tom.stopSandbox(id, { keepMemory: outcome.step === "pause", wait: true }).catch(() => undefined);
	}
	await api.service.idle();
	failing = false;
	// Its stop no longer due, for a sweep here to send only what it is asked about.
	await store.sandboxes.update(id, (current) => ({ ...current, stopsAt: undefined }));
	expect(machine).toBe(outcome.machine);
	const settle = async () => {
		clock.at += 60_000;
		await api.service.sweep();
		await api.service.idle();
	};
	const record = async () => await store.sandboxes.get(id);
	const command = async () => (await store.commands.get("cmd_running"))?.state;
	egress.length = 0;
	signing.length = 0;
	return { api, tom, store, id, environment, egress, signing, settle, record, command };
}

describe.each(OUTCOMES)("after $name", (outcome) => {
	/** What `error` can't rule out: only a record that says the machine is down has its host left alone. */
	const mayRun = outcome.record === "running" || outcome.record === "error";

	it(`is recorded ${outcome.record}, and stays so`, async () => {
		const { settle, record } = await after(outcome);
		expect((await record())?.state).toBe(outcome.record);
		await settle();
		expect((await record())?.state).toBe(outcome.record);
		if (outcome.machine === "up") expect(mayRun).toBe(true);
	});

	it(`${mayRun ? "sends" : "keeps for its next boot"} a change to its egress`, async () => {
		const { api, tom, egress, settle, record } = await after(outcome);
		await tom.putProxySettings({ enabled: true, deny: ["evil.example"] });
		await api.service.idle();
		await settle();
		expect(egress.map((sent) => sent?.deny)).toEqual(mayRun ? [["evil.example"]] : []);
		if (mayRun) expect((await record())?.egressApplied).toBe((await record())?.egressRevision);
	});

	it(`${mayRun ? "sends" : "keeps for its next boot"} a change to its Git signing`, async () => {
		const { store, id, signing, settle } = await after(outcome);
		await store.sandboxes.update(id, (current) => ({ ...current, signingFloor: 1_900_000_000_000 }));
		await settle();
		expect(signing).toEqual(mayRun ? [1_900_000_000_000] : []);
	});

	it(`${outcome.kept ? "leaves its commands running" : "ends its commands"}`, async () => {
		const { settle, command } = await after(outcome);
		expect(await command()).toBe(outcome.kept ? "running" : "killed");
		await settle();
		expect(await command()).toBe(outcome.kept ? "running" : "killed");
	});

	it("runs again once started, its rules those of now", async () => {
		const { api, tom, id, record } = await after(outcome);
		await tom.putProxySettings({ enabled: true, deny: ["evil.example"] });
		await api.service.idle();
		await tom.resumeSandbox(id, { wait: true });
		await api.service.idle();
		const now = await record();
		expect(now?.state).toBe("running");
		expect(now?.egressApplied).toBe(now?.egressRevision);
	});
});
