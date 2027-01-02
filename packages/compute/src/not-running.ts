/**
 * The `conflict` a call that needs a running sandbox (commands, files, ports, file URLs, archives) answers when the
 * sandbox isn't running, with a `SandboxNotRunning` in its details: a stable code, the state, why it stopped where that
 * was recorded, and what to do. A sandbox is never resumed for such a call: its auto-stop is a lifetime from its start,
 * so a call reviving it would undo the stop its owner set. An idle stop (`idle-stop`) is the one stop a call could
 * fairly undo, and its reason is kept apart for that, but no call resumes it yet either: neither does a request to one
 * of its hosted ports, which is answered `portNotRunningText` instead.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { errorCauseOf } from "./error-causes.ts";
import { nextStepOf } from "./next-step.ts";
import type { StoredSandbox } from "./store.ts";

/** How long a call waits for a sandbox that is starting to run, before it answers `sandbox_starting`. */
export const START_HOLD_MS = 60_000;
/** How often a call waiting on a start reads the sandbox again, for a start another gateway is carrying out. */
export const START_POLL_MS = 250;

/** A timer as a promise, which `cancel` stops (the promise then never settles), so a finished wait leaves none behind. */
export function delay(ms: number): { readonly done: Promise<void>; cancel(): void } {
	let cancel = () => {};
	const done = new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		cancel = () => clearTimeout(timer);
	});
	return { done, cancel: () => cancel() };
}

const CODES: { readonly [state in computeSchema.SandboxState]?: computeSchema.SandboxNotRunningCode } = {
	starting: "sandbox_starting",
	stopping: "sandbox_stopping",
	stopped: "sandbox_stopped",
	paused: "sandbox_paused",
	error: "sandbox_error",
	deleting: "sandbox_deleting",
	lost: "sandbox_lost",
};

/** The parts of a sandbox the refusal reports. */
type NotRunningSandbox = { readonly id: string } & Parameters<typeof nextStepOf>[0];

/** `nextStepOf`, as a refusal's details carry it. */
const nextStep = (sandbox: NotRunningSandbox): Pick<computeSchema.SandboxNotRunning, "nextStep"> => {
	const step = nextStepOf(sandbox);
	return step === undefined ? {} : { nextStep: step };
};

/** Why a sandbox stopped, in words, from its recorded `reason`: its auto-stop, its idle stop, a rule's, or nobody's. */
export function stoppedBecause(
	sandbox: Pick<NotRunningSandbox, "state" | "reason"> & { readonly idleStopMinutes?: number | null },
): string {
	const reason = sandbox.reason?.trim().replace(/\.$/, "") ?? "";
	if (reason === "idle-stop") {
		const minutes = sandbox.idleStopMinutes;
		return typeof minutes === "number"
			? `it went ${minutes} minute${minutes === 1 ? "" : "s"} without use (its idle stop)`
			: "it went unused for its idle stop's time";
	}
	if (reason === "auto-stop") return "its auto-stop time came";
	return reason === "" ? `someone ${sandbox.state === "paused" ? "paused" : "stopped"} it` : reason;
}

/**
 * What a request to a hosted port of `sandbox` is told while it isn't running: a plain page with its state, why, and
 * how to resume it. Kantel doesn't resume it for the request (see the module's comment). A port its record still lists
 * comes back at the same URL and token once it runs; with none listed, this one ends as it next boots.
 */
export function portNotRunningText(
	sandbox: NotRunningSandbox &
		Pick<StoredSandbox, "moving" | "ports"> & { readonly name: string; readonly idleStopMinutes?: number | null },
	apiBasePath: string,
): string {
	const resume = `kantel resume ${sandbox.id}, Resume on its page in the Kantel console, or POST ${apiBasePath.replace(/\/+$/, "")}/sandboxes/${sandbox.id}/resume`;
	const named = `This port's sandbox, ${sandbox.name} (${sandbox.id}),`;
	const then =
		sandbox.ports.length > 0
			? "This URL works again once it runs and its server is up."
			: "Once it runs, expose this port again: this URL has ended.";
	switch (sandbox.state) {
		case "stopped":
			return `${named} is stopped: ${stoppedBecause(sandbox)}. Its disk is kept. Whoever runs it can resume it (${resume}). ${then}`;
		case "paused":
			return `${named} is paused: ${stoppedBecause(sandbox)}. Whoever runs it can resume it (${resume}). ${then}`;
		case "starting":
			return `${named} is ${sandbox.moving === undefined ? "starting" : "moving to another host"}. ${then}`;
		case "stopping":
			return `${named} is stopping. Whoever runs it can resume it once it has stopped (${resume}). ${then}`;
		case "deleting":
			return `${named} is being deleted.`;
		case "lost":
			return `${named} was lost with its host, which stayed disconnected too long. It can only be deleted.`;
		default: {
			const does =
				nextStepOf(sandbox) === "delete"
					? "It can only be deleted."
					: `Whoever runs it can resume it (${resume})${errorCauseOf(sandbox) === "gone_from_host" ? " once its host has it again" : ""}. ${then}`;
			return `${named} is in error${sandbox.reason === undefined ? "" : ` (${sandbox.reason.replace(/\.$/, "")})`}. ${does}`;
		}
	}
}

/**
 * The refusal for `sandbox`, running but with a guest agent its host says doesn't answer (`health` `unresponsive`): a
 * call would only hang. `reason` is the host's word on why.
 */
export function sandboxUnresponsive(sandbox: NotRunningSandbox, apiBasePath: string): KantelError {
	const recover = `kantel recover ${sandbox.id} or POST ${apiBasePath.replace(/\/+$/, "")}/sandboxes/${sandbox.id}/recover`;
	const why = sandbox.reason === undefined || sandbox.reason === "" ? "" : ` (${sandbox.reason.replace(/\.$/, "")})`;
	const details: computeSchema.SandboxNotRunning = {
		code: "sandbox_unresponsive",
		sandboxId: sandbox.id,
		state: sandbox.state,
		...(sandbox.reason === undefined ? {} : { stopReason: sandbox.reason }),
		hint: `Recover it with ${recover} (a restart that keeps its disk), or wait for its agent to answer again`,
		...nextStep(sandbox),
	};
	return new KantelError("conflict", `The sandbox's guest agent isn't answering${why}; recover it first`, {
		...details,
	});
}

/** The refusal to start a paused `sandbox` afresh, which would let its memory go, for a call that asked it not to. */
export function startDropsMemory(sandbox: NotRunningSandbox, apiBasePath: string): KantelError {
	const path = `${apiBasePath.replace(/\/+$/, "")}/sandboxes/${sandbox.id}`;
	const details: computeSchema.SandboxNotRunning = {
		code: "sandbox_paused",
		sandboxId: sandbox.id,
		state: sandbox.state,
		...(sandbox.reason === undefined ? {} : { stopReason: sandbox.reason }),
		hint: `Resume it with kantel resume ${sandbox.id} or POST ${path}/resume, or start it with dropMemory true to let its memory go`,
	};
	return new KantelError("conflict", "The sandbox is paused, and starting it afresh would lose its memory", {
		...details,
	});
}

/**
 * The refusal for `sandbox`, not running. `apiBasePath` is where the API's routes are served (such as `/v1`), for the
 * resume call it names; `heldMs` is how long the call waited for a start that didn't finish.
 */
export function sandboxNotRunning(sandbox: NotRunningSandbox, apiBasePath: string, heldMs?: number): KantelError {
	const code = CODES[sandbox.state] ?? "sandbox_error";
	const resume = `kantel resume ${sandbox.id} or POST ${apiBasePath.replace(/\/+$/, "")}/sandboxes/${sandbox.id}/resume`;
	const onlyDelete = `It can only be deleted: kantel delete ${sandbox.id}, or DELETE ${apiBasePath.replace(/\/+$/, "")}/sandboxes/${sandbox.id}`;
	const why = sandbox.reason === undefined || sandbox.reason === "" ? "" : ` (${sandbox.reason.replace(/\.$/, "")})`;
	let message: string;
	let hint: string;
	switch (code) {
		case "sandbox_starting": {
			const waited =
				heldMs === undefined ? "" : ` after ${heldMs < 1000 ? `${heldMs} ms` : `${Math.round(heldMs / 1000)} seconds`}`;
			message = `The sandbox is still starting${waited}; send the call again`;
			hint = "It is still starting: send the call again in a moment";
			break;
		}
		case "sandbox_stopping":
			message = `The sandbox is stopping${why}; once it has stopped, resume it first`;
			hint = `Once it has stopped, resume it with ${resume}, then try again`;
			break;
		case "sandbox_deleting":
			message = "The sandbox is being deleted";
			hint = "It is being deleted: use another sandbox";
			break;
		case "sandbox_lost":
			message = "The sandbox is lost: its host stayed disconnected past the deadline. It can only be deleted";
			hint = onlyDelete;
			break;
		default:
			if (nextStepOf(sandbox) === "delete") {
				message = `The sandbox is in error${why}; it can only be deleted`;
				hint = onlyDelete;
				break;
			}
			if (errorCauseOf(sandbox) === "gone_from_host") {
				message = `The sandbox is in error${why}`;
				hint = `Once its host has it again, resume it with ${resume}, then try again`;
				break;
			}
			message = `The sandbox is ${sandbox.state === "error" ? "in error" : sandbox.state}${why}; resume it first`;
			hint = `Resume it with ${resume}, then try again`;
	}
	const details: computeSchema.SandboxNotRunning = {
		code,
		sandboxId: sandbox.id,
		state: sandbox.state,
		...(sandbox.reason === undefined || code === "sandbox_starting" ? {} : { stopReason: sandbox.reason }),
		hint,
		...nextStep(sandbox),
	};
	return new KantelError("conflict", message, { ...details });
}
