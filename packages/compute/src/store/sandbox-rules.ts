/**
 * Which marks of lifecycle work (`booting`, `moving`, `losing` and the rest) a stored sandbox may have together, and in
 * which state: what each field's comment in `sandboxes.ts` says of it, in one place that can be asked. A record of an
 * older gateway's may break one, so nothing here runs in production, where every reader takes a record as it finds it.
 * The tests ask it of every sandbox the service writes (`test/sandbox-checks.ts`).
 *
 * A new transition that breaks a rule either forgot to clear what its step ends, or needs the rule changed here, with
 * its reason and its case in `test/sandbox-rules.test.ts`.
 */
import type { computeSchema } from "@kantel/api";
import type { StoredSandbox } from "./sandboxes.ts";

type SandboxState = computeSchema.SandboxState;

/** The fields that mark lifecycle work under way, or owed. `stopClaimedAt` outlasts its stop, and then says nothing. */
export const WORK_FIELDS = [
	"booting",
	"recreating",
	"losing",
	"lostEvent",
	"moving",
	"upgrading",
	"stopFor",
	"stopClaimedAt",
	"stopAsked",
	"deleteOwed",
	"createdOwed",
	"strandedOn",
	"memoryDropping",
] as const satisfies readonly (keyof StoredSandbox)[];

type WorkField = (typeof WORK_FIELDS)[number];

export interface SandboxRule {
	readonly rule: string;
	/** What goes wrong with a record that breaks it. */
	readonly why: string;
	readonly broken: (sandbox: StoredSandbox) => boolean;
}

/** `field` is there only in `states`. */
const onlyIn = (field: WorkField, states: readonly SandboxState[], why: string): SandboxRule => ({
	rule: `${field} only while ${states.join(" or ")}`,
	why,
	broken: (sandbox) => sandbox[field] !== undefined && !states.includes(sandbox.state),
});

/** `field` is never there in `states`. */
const neverIn = (field: WorkField, states: readonly SandboxState[], why: string): SandboxRule => ({
	rule: `${field} never while ${states.join(" or ")}`,
	why,
	broken: (sandbox) => sandbox[field] !== undefined && states.includes(sandbox.state),
});

/** At most one of `fields` is there. */
const oneOf = (fields: readonly WorkField[], why: string): SandboxRule => ({
	rule: `one of ${fields.join(", ")} at most`,
	why,
	broken: (sandbox) => fields.filter((field) => sandbox[field] !== undefined).length > 1,
});

export const SANDBOX_RULES: readonly SandboxRule[] = [
	// What each state needs, for the sweep to take it up once its gateway has gone.
	{
		rule: "starting has its work",
		why: "Nothing says who is booting it, so the sweep can't tell a boot under way from one whose gateway went",
		broken: ({ state, booting, recreating, moving, upgrading, stopFor }) =>
			state === "starting" && [booting, recreating, moving, upgrading, stopFor].every((work) => work === undefined),
	},
	{
		rule: "stopping has its claim",
		why: "Nothing says when its gateway was last at the stop (`stopClaimedAt`), which another is to make again",
		broken: ({ state, stopClaimedAt }) => state === "stopping" && stopClaimedAt === undefined,
	},
	{
		rule: "deleting has what it owes",
		why: "Whoever finishes the delete can't tell what the sandbox was, nor who asked (`deleteOwed`)",
		broken: ({ state, deleteOwed }) => state === "deleting" && deleteOwed === undefined,
	},
	{
		rule: "moving is no stored state",
		why: "It is what the API answers of a `starting` or `running` sandbox with a `moving`: no step takes one on from it",
		broken: ({ state }) => state === "moving",
	},

	// The states each may be in.
	onlyIn("booting", ["starting"], "The sweep would settle a boot that is over, by the lease it left"),
	onlyIn(
		"memoryDropping",
		["starting"],
		"The boot is over, so the memory has gone (`memoryDropped`) or is kept: the next boot would say it let it go",
	),
	onlyIn(
		"moving",
		["starting", "running", "error"],
		"Its copy on the other host isn't settled: a stop, a loss and a delete each wait until it is",
	),
	onlyIn(
		"upgrading",
		["starting", "error", "deleting", "deleted"],
		"It is neither the isolate nor the microVM until the upgrade is settled, which is done only from `starting`",
	),
	onlyIn("deleteOwed", ["deleting", "error"], "The sweep would delete a sandbox that recovered"),
	onlyIn("strandedOn", ["starting", "running"], "Only a boot or a move under way ends up on a host revoked meanwhile"),
	{
		rule: "errorCause only while error or stopping",
		why: "It would say of a later `error` what was so of an earlier one",
		broken: ({ state, errorCause }) => errorCause !== undefined && state !== "error" && state !== "stopping",
	},
	neverIn("recreating", ["lost"], "Lost again, its making again is over: it would be said made again, and isn't"),
	neverIn("losing", ["lost", "deleting", "deleted"], "A loss is settled before a delete, or its event is never said"),
	neverIn(
		"createdOwed",
		["stopped", "paused", "error", "deleted"],
		"Each of these is reached saying an event, which says first that it was created",
	),
	{
		rule: "lostEvent only while lost, or owed its delete as lost",
		why: "Its loss is ended, or it is made again, before anything else becomes of it",
		broken: ({ state, lostEvent, deleteOwed }) =>
			lostEvent !== undefined && state !== "lost" && !(state === "error" && deleteOwed?.previousState === "lost"),
	},
	{
		rule: "stopAsked only while stopping, or running again to be stopped",
		why: "Another stop would be made as this one was asked for, its memory kept or not",
		// An upgrade takes the record as it was, and puts it back so.
		broken: ({ state, stopAsked, upgrading }) =>
			stopAsked !== undefined &&
			state !== "stopping" &&
			state !== "running" &&
			!(state === "starting" && upgrading !== undefined),
	},

	// What may be there together.
	oneOf(["booting", "moving", "upgrading"], "Each boots its machine, and would be settled over the other"),
	oneOf(["losing", "lostEvent"], "One loss at a time: the second's event would be stored under the first's ID"),
	oneOf(["recreating", "lostEvent"], "It is being made again or it is lost: its one event can't say both"),
	oneOf(["moving", "deleteOwed"], "A delete waits for its move, or leaves the copy on the other host behind"),
	{
		rule: "a stop owed while starting has its time",
		why: "The sweep makes the stop by `stopsAt`, and settles nothing else of a boot that owes one: it would start for ever",
		broken: ({ state, stopFor, stopsAt, upgrading }) =>
			state === "starting" && stopFor !== undefined && upgrading === undefined && stopsAt === undefined,
	},
	{
		rule: "a move keeps its stop, once it has stopped it",
		why: "Its stop is `moving.stopAfter` until it runs again: as `stopFor` it is the sweep's, which would run it mid-move",
		broken: ({ state, moving, stopFor }) => state === "starting" && moving !== undefined && stopFor !== undefined,
	},
	{
		rule: "what a stopped isolate was stopped for isn't its upgrade's",
		why: "Its microVM would be stopped for it as soon as it runs",
		broken: ({ upgrading, stopFor }) => upgrading?.from === "stopped" && stopFor !== undefined,
	},
	{
		rule: "a move runs only until it stops what it moves",
		why: "Only a running sandbox's first copy is made as it runs: later, two hosts would run it",
		broken: ({ state, moving }) =>
			state === "running" && moving !== undefined && (moving.from !== "running" || moving.phase !== "copying"),
	},
	{
		rule: "a running sandbox's move copies only as it runs",
		why: "Its phase is how the move tells its own stop from another's (`stopForMove`)",
		broken: ({ state, moving }) => state === "starting" && moving?.from === "running" && moving.phase === "copying",
	},
];

/** The rules a sandbox as stored breaks. */
export const brokenRules = (sandbox: StoredSandbox): readonly SandboxRule[] =>
	SANDBOX_RULES.filter(({ broken }) => broken(sandbox));
