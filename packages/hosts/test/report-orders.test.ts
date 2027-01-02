// Whatever a host says of a sandbox on one connection, in its next one's hello and in an event after that, and however
// the reads and writes of it end, what is left is what each of them taken to its end before the next would leave.
import { createKantelClient } from "@kantel/api/sdk";
import { type ComputeStore, createComputeApi, createMemoryStore, joinTokenSpender } from "@kantel/compute";
import { afterEach, describe, expect, it } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { HOST_FEATURES, type HostSandbox } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore, type HostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { turn } from "./barrier.ts";
import { FakeHost } from "./fake-host.ts";

const ROOT = { userId: "usr_root", name: "Root", superAdmin: true };
const WORDS = ["runs", "doesn't answer", "ended", "stopped"] as const;
type Word = (typeof WORDS)[number] | "has none";

/** One sandbox's: nothing said of it, where that is absent. */
interface Case {
	readonly before?: Word;
	readonly hello: Word;
	readonly event?: Word;
	/** The event comes while the hello is still being taken. */
	readonly early?: boolean;
	/** Another event, straight after that one. */
	readonly then?: Word;
}
/** Each on a host of its own by what came before, as a hello waits for every end its host said before it. */
const casesOf = (before: Word | undefined): readonly Case[] =>
	[...WORDS, "has none" as const].flatMap((hello) => [
		{ before, hello },
		...WORDS.flatMap((event) => [true, false].map((early) => ({ before, hello, event, early }))),
		// Two events after one hello are enough: what comes before them is gone through above.
		...(before === undefined && hello === "runs"
			? WORDS.flatMap((event) => WORDS.map((then) => ({ before, hello, event, then })))
			: []),
	]);
const nameOf = ({ before, hello, event, early, then }: Case) =>
	`${before ?? "-"}, hello: ${hello}, ${early ? "early " : ""}event: ${event ?? "-"}${then ? `, then ${then}` : ""}`;

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** Numbers from 0 to 1 that are the same for the same seed. */
function numbers(seed: number) {
	let state = seed;
	return () => {
		state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
		return state / 0x7fff_ffff;
	};
}

/** Holds up what is asked of a store, each for a time of its own, and does it as that ends. In steps, never in real time. */
function createDelays(random: () => number) {
	const held: { readonly due: number; readonly go: () => void }[] = [];
	let steps = 0;
	/** How many of what is asked take long, of one: undefined while nothing is held up. */
	let slow: number | undefined;
	return {
		/** Long is longer than all that isn't takes together, so what is slow ends after everything asked since. */
		hold(slowOnes: number) {
			slow = slowOnes;
		},
		through<T extends object>(store: T, names: readonly (keyof T)[]): T {
			return new Proxy(store, {
				get(target, name) {
					const real = target[name as keyof T] as (...args: unknown[]) => Promise<unknown>;
					if (!names.includes(name as keyof T)) return real;
					return async (...args: unknown[]) => {
						if (slow !== undefined) {
							const due = steps + Math.floor(random() * (random() < slow ? 1_000_000 : 30));
							await new Promise<void>((go) => held.push({ due, go }));
						}
						return real.apply(target, args);
					};
				},
			});
		},
		/** Lets those go that are due within `most` steps. */
		async passUpTo(most: number) {
			for (const end = steps + most; ; ) {
				for (let quiet = 0; quiet < 4; quiet++) await turn();
				held.sort((one, other) => one.due - other.due);
				if (held[0] === undefined || held[0].due > end) return;
				steps = Math.max(steps, held[0].due);
				for (const next of held.splice(0, held.findLastIndex(({ due }) => due <= steps) + 1)) next.go();
			}
		},
		/** Lets each go in its time, until `done` and nothing is held. */
		async pass(done: () => boolean) {
			for (let quiet = 0; quiet < 4 || !done(); ) {
				await turn();
				held.sort((one, other) => one.due - other.due);
				const next = held.shift();
				quiet = next === undefined ? quiet + 1 : 0;
				steps = Math.max(steps + 1, next?.due ?? 0);
				next?.go();
			}
		},
	};
}

/** What is left of each case, said one after another (`seed` absent) or all at once, its stores' answers held up. */
async function leftOf(
	cases: readonly Case[],
	stamps: boolean,
	seed?: number,
): Promise<{ readonly [name: string]: unknown }> {
	const delays = createDelays(numbers(seed ?? 1));
	const placements = createMemoryHostStore();
	const memory = createMemoryStore();
	const store = delays.through<HostStore>(placements, [
		"getPlacement",
		"updatePlacement",
		"placementsOn",
		"updateHost",
	]);
	const sandboxes = delays.through<ComputeStore["sandboxes"]>(memory.sandboxes, ["update"]);
	const service = createHostsService({ store, publicUrl: "https://kantel.test", log: () => undefined });
	const api = createComputeApi({
		store: { ...memory, sandboxes },
		backend: createHostBackend({
			hosts: service,
			publicUrl: "https://kantel.test",
			tickets: createTunnelTickets(createMemoryRelayStore()),
		}),
		authenticatePerson: async () => ROOT,
		fetch: async () => new Response(null, { status: 204 }),
		publicUrl: "https://kantel.test",
	});
	closers.push(
		() => service.close(),
		() => api.close(),
	);
	service.useJoinTokens(joinTokenSpender(api.store));
	service.useCompute({
		secrets: async () => undefined,
		recordEgress: async () => undefined,
		reportExit: (...report) => api.service.reportExit(...report),
		reportGone: (...report) => api.service.reportGone(...report),
		reportBack: (...report) => api.service.reportBack(...report),
		reportHealth: (...report) => api.service.reportHealth(...report),
	});
	const root = createKantelClient({
		baseUrl: "https://kantel.test/v1",
		token: "root",
		fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
	});
	const { hostId } = await service.register({ token: (await root.createHostJoinToken({ name: "box" })).token });
	const features = [HOST_FEATURES.egressPolicy, HOST_FEATURES.guestHealth];
	const host = new FakeHost(service, hostId, stamps ? [...features, HOST_FEATURES.exitStamps] : features);
	host.stampsMachines = stamps;
	host.tells = true;
	// Room for a sandbox of each case.
	host.freeMemoryMiB = 10_000_000;
	host.freeDiskGiB = 10_000_000;
	host.connect();
	const welcomes = () => host.sent.filter(({ type }) => type === "welcome").length;
	await delays.pass(() => welcomes() === 1);

	const made = [];
	for (const each of cases) {
		const { id, state } = await root.createSandbox({ type: "microvm", wait: true });
		expect(state).toBe("running");
		made.push({ each, id, held: host.sandboxes.get(id) as HostSandbox });
	}
	await delays.pass(() => true);
	let stamp = Date.now() + 60_000;
	const as = (held: HostSandbox, word: Exclude<Word, "has none">): HostSandbox => ({
		...held,
		...(stamps ? { healthAt: stamp++ } : {}),
		state: word === "ended" || word === "stopped" ? "stopped" : "running",
		...(word === "ended" ? { error: "its memory guard stopped it" } : {}),
		...(word === "doesn't answer" ? { health: "unresponsive", healthReason: "no answer" } : {}),
	});
	const says = (held: HostSandbox, word: Word | undefined) => {
		if (word === undefined || word === "has none") return;
		host.send({ type: "event", event: { kind: "sandbox", at: 1, sandbox: as(held, word) } });
	};
	const settled = () => (seed === undefined ? delays.pass(() => true) : Promise.resolve());

	if (seed !== undefined) delays.hold(0.3);
	for (const { each, held } of made) says(held, each.before);
	await settled();
	// Some of that is taken by the time the host connects again, and some is part way.
	if (seed !== undefined) {
		await delays.passUpTo([1_000, 100, 40][seed % 3] ?? 0);
		// Mostly quick from then on, so what was under way ends after all of it; in each fourth order, slow here and there.
		delays.hold(seed % 4 === 0 ? 0.05 : 0);
	}
	host.sandboxes.clear();
	host.connect(made.flatMap(({ each, held }) => (each.hello === "has none" ? [] : [as(held, each.hello)])));
	if (seed !== undefined) for (const { each, held } of made) if (each.early) says(held, each.event);
	await delays.pass(() => welcomes() === 2);
	for (const { each, held } of made) if (seed === undefined || !each.early) says(held, each.event);
	if (seed !== undefined) delays.hold(0.3);
	await settled();
	for (const { each, held } of made) says(held, each.then);
	await delays.pass(() => true);
	await api.service.idle();

	const left: { [name: string]: unknown } = {};
	for (const { each, id } of made) {
		const { state, reason, health } = (await memory.sandboxes.get(id)) ?? {};
		const placed = await placements.getPlacement(id);
		left[nameOf(each)] = {
			sandbox: state,
			// How a guest was is nothing of a machine that is down since.
			...(state === "running" && placed?.state !== "running" ? {} : { reason, health: health ?? "ok" }),
			placed: placed?.state,
			returned: placed?.returned !== undefined,
		};
	}
	return left;
}

/**
 * What else may be left of a case. An end said just before its host connected again gives way to a hello that doesn't say
 * it. No host says so: it keeps an end, and says it in each hello, until Kantel stops the sandbox or boots it, which ends
 * that run as well.
 */
const orAs = ({ before, hello, ...rest }: Case): string | undefined =>
	before === "ended" && hello !== "ended" && hello !== "has none" ? nameOf({ hello, ...rest }) : undefined;

/** How many orders are gone through, and the first of them: more by hand (`KANTEL_TEST_ORDERS=200`). */
const ORDERS = Number(process.env.KANTEL_TEST_ORDERS ?? 6);
const FIRST = Number(process.env.KANTEL_TEST_FIRST_ORDER ?? 1);

describe.each([
	{ host: "names its machines", stamps: true },
	{ host: "names no machine", stamps: false },
])("on a host that $host, one at a time would leave the same", ({ stamps }) => {
	it.each([undefined, ...WORDS])(
		"where it said before: %s",
		async (before) => {
			const cases = casesOf(before);
			// A hello that gives way is as one with nothing said before it.
			const expected = { ...(await leftOf(cases, stamps)), ...(await leftOf(casesOf(undefined), stamps)) };
			const wrong: string[] = [];
			for (let seed = FIRST; seed < FIRST + ORDERS; seed++) {
				const left = await leftOf(cases, stamps, seed);
				for (const each of cases) {
					const [name, or] = [nameOf(each), orAs(each)];
					const is = JSON.stringify(left[name]);
					const may = [name, ...(or === undefined ? [] : [or])].map((as) => JSON.stringify(expected[as]));
					if (!may.includes(is)) wrong.push(`${seed}) ${name}: ${is}, not ${may.join(" or ")}`);
				}
			}
			expect(wrong.join("\n")).toBe("");
		},
		120_000,
	);
});
