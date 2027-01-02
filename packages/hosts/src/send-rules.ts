/**
 * What must still hold of a sandbox's placement as something is sent to a host for that sandbox.
 *
 * Time passes between reading a placement and sending by it, and the sandbox may move, be made again, be lost or be
 * deleted meanwhile. So the rule is checked as the thing is sent, by the gateway whose link to the host it goes over. That
 * may be another gateway than the one asked. The rule is therefore data, which can be passed on with the call, and
 * `requireStanding` is the one place that judges it, wherever that is done.
 *
 * | Who has the host's link | Who checks, and when |
 * | --- | --- |
 * | The gateway asked | It does, where the placement may have changed since it was read (`PlacementRecords.sendsBy`) |
 * | Another gateway | That one does, always: it can't tell when the placement was read |
 * | Another gateway, from before this | Only the gateway asked, before it passes the call on |
 */
import { type BackendPlaced, goneFromHost, isGoneFromHost } from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import { isObject } from "./is-object.ts";
import { requireMoving } from "./move-records.ts";
import { type PlacementRecords, requirePlaced, samePlacement } from "./placement-records.ts";
import type { PlacementRecord } from "./store.ts";
import { requireUpgrading } from "./upgrade-outcomes.ts";

export type SendRule =
	/** The sandbox is still placed `at` that. `asks`: the call only asks whether its host has it, so it may be lost. */
	| {
			readonly rule: "placed";
			readonly at: Pick<BackendPlaced, "hostId"> & Partial<BackendPlaced>;
			readonly asks?: true;
	  }
	/** A create or fork: the placement is still the one it was admitted as. */
	| { readonly rule: "making"; readonly at: BackendPlaced }
	/** That upgrade is under way. With `at`, the isolate it began from is still placed there too. */
	| { readonly rule: "upgrading"; readonly operationId: string; readonly at?: BackendPlaced }
	/** That move is under way. */
	| { readonly rule: "moving"; readonly operationId: string };

/** The sandbox something is sent for, and the rule it is sent by. */
export type SentFor = SendRule & { readonly sandboxId: string };

/** A create or fork whose sandbox was deleted, or made again, before its host was asked to make it. */
export const notMadeAnyMore = () =>
	new KantelError("conflict", "The sandbox was deleted, or made again, before its host could be asked to make it");

/** Refuses to send something by `rule` where the sandbox's placement as it is now, `latest`, no longer meets it. */
export function requireStanding(latest: PlacementRecord | undefined, rule: SendRule): void {
	switch (rule.rule) {
		case "placed":
			requirePlaced(latest, rule.at, rule.asks);
			return;
		case "making":
			if (latest !== undefined && samePlacement(latest, rule.at) && latest.fenced === undefined) return;
			throw notMadeAnyMore();
		case "upgrading":
			requireUpgrading(latest, rule.operationId);
			if (rule.at !== undefined) requirePlaced(latest, rule.at);
			return;
		case "moving":
			requireMoving(latest, rule.operationId);
			return;
	}
}

/** What names a placement, and no more of its record: this is passed between gateways. */
export const placedAs = ({ hostId, createdAt, admission }: BackendPlaced): BackendPlaced => ({
	hostId,
	createdAt,
	...(admission === undefined ? {} : { admission }),
});

/** The options that hold a call or an opening to `rule`, whichever gateway sends it. */
export const heldTo = (
	{ sendsBy }: Pick<PlacementRecords, "sendsBy">,
	sent: Parameters<PlacementRecords["sendsBy"]>[0],
	rule: SendRule,
) => ({
	sentFor: { ...rule, sandboxId: sent.sandboxId },
	onSend: sendsBy(sent, (latest) => requireStanding(latest, rule)),
});

const RULES: ReadonlySet<unknown> = new Set<SendRule["rule"]>(["placed", "making", "upgrading", "moving"]);

/**
 * What another gateway said that a call is sent for. Undefined for a rule this one doesn't know, from a later version:
 * the call is then sent as one that says nothing, by the check its own gateway made.
 */
export function sentForIn(value: unknown): SentFor | undefined {
	if (!isObject(value)) return undefined;
	const { sandboxId, rule } = value as { readonly [key in "sandboxId" | "rule"]?: unknown };
	return typeof sandboxId === "string" && RULES.has(rule) ? (value as SentFor) : undefined;
}

/** A refusal by `requireStanding` as one gateway says it to another. */
export interface SaidRefusal {
	readonly code: "not_found" | "unavailable" | "conflict";
	readonly message: string;
	/** It is `goneFromHost`'s, which its sandbox is then said to be in error for. */
	readonly gone?: true;
}

/** `error` as it is said to the gateway that asked, where it is such a refusal. */
export function saidRefusal(error: unknown): SaidRefusal | undefined {
	if (!(error instanceof KantelError)) return undefined;
	const { code, message } = error;
	if (code !== "not_found" && code !== "unavailable" && code !== "conflict") return undefined;
	return { code, message, ...(isGoneFromHost(error) ? { gone: true } : {}) };
}

/** The error another gateway refused with, for the caller to be told the same as where this one had refused. */
export function refusedWith({ code, message, gone }: SaidRefusal): KantelError {
	return gone === true ? goneFromHost() : new KantelError(code, message);
}
