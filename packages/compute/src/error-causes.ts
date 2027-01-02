/**
 * Why a sandbox is in `error`, where what can be done about it turns on that (`StoredSandbox.errorCause`): stored beside
 * the reason it is worded as, so nothing decides by the words. Any other `error` has a reason and no cause.
 *
 * | Cause | Its next step |
 * | --- | --- |
 * | `host_revoked`: its host never connects again | a delete, whatever is tried with it since |
 * | `gone_from_host`: its host connected, and has nothing of it | a resume, which works once the host has it again |
 */
import type { StoredSandbox } from "./store.ts";

export type ErrorCause = NonNullable<StoredSandbox["errorCause"]>;

export const HOST_REVOKED_REASON = "Its host was revoked, so it can't be reached; delete it to write it off";

/** Said as the host connects without it (`ComputeService.reportGone`), and of a start or stop tried until it is back. */
export const GONE_FROM_HOST_REASON =
	"Its host no longer has it. It can be resumed once whoever runs the host has put that right: the host's log says more. " +
	"Until then, a snapshot of it, if it has one, can start a new sandbox";

/** Why one is in `error` still, its host having it again (`ComputeService.reportBack`), which is no cause any more. */
export const BACK_ON_HOST_REASON =
	"Its host lost track of it, and has it again. Start it again to boot it from its disk, which is kept";

const REASONS: { readonly [cause in ErrorCause]: string } = {
	host_revoked: HOST_REVOKED_REASON,
	gone_from_host: GONE_FROM_HOST_REASON,
};

/** What a record in `error` for `cause` says: the two are always written together. */
export const inErrorFor = (cause: ErrorCause): Required<Pick<StoredSandbox, "errorCause" | "reason">> => ({
	errorCause: cause,
	reason: REASONS[cause],
});

/**
 * The cause of a sandbox's `error`; undefined where it has none that decides anything, or isn't in `error`. A record from
 * before causes were stored has only its reason, which says one cause as it always did: its host was revoked.
 */
export function errorCauseOf({
	state,
	errorCause,
	reason,
}: Pick<StoredSandbox, "state"> & Partial<Pick<StoredSandbox, "errorCause" | "reason">>): ErrorCause | undefined {
	if (state !== "error") return undefined;
	return errorCause ?? (reason === HOST_REVOKED_REASON ? "host_revoked" : undefined);
}
