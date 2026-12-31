/**
 * Changes to an account's proxy settings and environments that its sandboxes' egress is made of: each stored with a note
 * of it (`StoredPolicyChange`), then marked on every sandbox it is for and sent to those that run. The note goes once all
 * are marked, since a marked sandbox is the sweep's to send to (`egress-delivery.ts`). Should this gateway stop first, or
 * fail, the note is left, and the sweep of any gateway carries the change out from it.
 *
 * Every such write goes through `changing`. A sandbox's own grants, and the environments it has, are on its record, which
 * is marked in the write that changes them; a Git signing key is told by comparing what a host has (`hasPendingSigning`).
 */
import type { SandboxBackend } from "./backend.ts";
import { NEVER } from "./due.ts";
import { type EgressDelivery, liveIn, POLICY_LIVE_STATES, SIGNING_LIVE_STATES } from "./egress-delivery.ts";
import type { EgressResolver } from "./egress-resolution.ts";
import { nextSecretsVersion } from "./environment-forms.ts";
import { environmentFields, environmentIdsOf, secretsVersionOf, signingVersionOf } from "./environment-resolution.ts";
import { pendingWithout } from "./environment-setup.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, StoredPolicyChange, StoredSandbox } from "./store.ts";
import { inTurns, randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** How long a change is left to the gateway that made it, which normally takes milliseconds. One made twice is harmless. */
const POLICY_GRACE_MS = 30_000;
/** How many sandboxes a change is marked on at once: an account may run many. */
const MARKS_AT_ONCE = 8;

/** What a change is to: an environment, or with none the account's proxy settings. */
type Changed = Pick<StoredPolicyChange, "accountId" | "environmentId">;
type Owe = (what?: Pick<StoredPolicyChange, "secretsVersion" | "deleted">) => StoredPolicyChange;

export interface PolicyChangesOptions {
	readonly store: ComputeStore;
	readonly backend: Pick<SandboxBackend, "updateSecrets">;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox" | "undeleted">;
	readonly egress: Pick<EgressResolver, "environmentsOf"> & Pick<EgressDelivery, "pushEgress" | "pushSigning">;
	/** Asks the deployment to wake at a time, for the sweep to carry out a change left behind. */
	readonly wake: (at: number) => Promise<void>;
}

export interface PolicyChanges {
	/**
	 * Makes a change with `write`, which stores what it `owe`s with it, and has it reach the sandboxes it is for. One that
	 * owes nothing is only written. A failure after the write is the caller's to hear of, and the sweep's to make good.
	 */
	changing<T>(what: Changed, write: (owe: Owe) => Promise<T>): Promise<T>;
	/** Carries out the changes left behind by `at`, never throwing; answers when the next is due (`NEVER` with none left). */
	carryOutLeft(at: number): Promise<number>;
}

export function createPolicyChanges(options: PolicyChangesOptions): PolicyChanges {
	const { store, backend, now, wake } = options;
	const { keepGoing } = options.work;
	const { later, patchSandbox, undeleted } = options.records;
	const { environmentsOf, pushEgress, pushSigning } = options.egress;

	/** Whether a change is for a sandbox: a deleted environment is taken off every one, and the rest matter to a live one. */
	const isFor = (change: StoredPolicyChange, sandbox: StoredSandbox): boolean =>
		(change.left?.includes(sandbox.id) ?? true) &&
		(change.environmentId === undefined || environmentIdsOf(sandbox).includes(change.environmentId)) &&
		(change.deleted !== undefined || POLICY_LIVE_STATES.has(sandbox.state));

	/**
	 * Marks a sandbox with a change: its `egressRevision` moves on, so its boot reconciles, or the sweep sends to it until
	 * its host has it. Its protected values' version moves past any it was given, from all its environments (this one
	 * included), so one of several whose version is behind another's still counts as a change.
	 */
	async function mark(change: StoredPolicyChange, sandbox: StoredSandbox): Promise<StoredSandbox | undefined> {
		const { environmentId, secretsVersion, deleted } = change;
		const environments = secretsVersion === undefined ? [] : await environmentsOf(sandbox);
		const secretsFloor =
			secretsVersion === undefined
				? undefined
				: nextSecretsVersion(
						Math.max(secretsVersionOf(environments, sandbox.secretsFloor) ?? 0, secretsVersion),
						now(),
					);
		const signingFloor =
			deleted?.signingVersion === undefined
				? undefined
				: nextSecretsVersion(
						Math.max(signingVersionOf(environments, sandbox.signingFloor) ?? 0, deleted.signingVersion),
						now(),
					);
		return patchSandbox(sandbox.id, (current) => ({
			...current,
			// It keeps its env and files, but its placeholders for the environment's variables stop resolving, and its grants go.
			...(deleted === undefined || environmentId === undefined
				? {}
				: {
						...environmentFields(environmentIdsOf(current).filter((id) => id !== environmentId)),
						...pendingWithout(current, environmentId),
					}),
			...(secretsFloor === undefined ? {} : { secretsFloor: Math.max(secretsFloor, current.secretsFloor ?? 0) }),
			...(signingFloor === undefined ? {} : { signingFloor: Math.max(signingFloor, current.signingFloor ?? 0) }),
			egressRevision: later(current.egressRevision),
		}));
	}

	/**
	 * Marks every sandbox a change is for, tells the hosts of those that run, and forgets the change. Where some can't be
	 * marked, the rest are all the same, and the change is kept for those `left`: the next attempt is at them alone.
	 */
	async function carryOut(change: StoredPolicyChange): Promise<void> {
		const { accountId, deleted } = change;
		const listed = await (deleted === undefined ? liveIn(store, accountId) : undeleted({ accountId }));
		const sandboxes = listed.filter((sandbox) => isFor(change, sandbox));
		const left: string[] = [];
		let failure: unknown;
		const marked = (
			await inTurns(sandboxes, MARKS_AT_ONCE, (sandbox) =>
				mark(change, sandbox).catch((error: unknown) => {
					left.push(sandbox.id);
					failure = error;
					return undefined;
				}),
			)
		).filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined);
		const running = marked.filter((sandbox) => sandbox.state === "running");
		const updateSecrets = backend.updateSecrets?.bind(backend);
		if (change.secretsVersion !== undefined && updateSecrets !== undefined) {
			for (const { id, secretsFloor } of running) {
				if (secretsFloor !== undefined) keepGoing(updateSecrets(id, secretsFloor), "secrets-delivery");
			}
		}
		if (change.deleted?.signingVersion !== undefined) {
			pushSigning(marked.filter((sandbox) => SIGNING_LIVE_STATES.has(sandbox.state)));
		}
		pushEgress(running);
		if (left.length > 0) {
			await store.policyChanges.update(change.id, (current) => ({ ...current, left }));
			throw failure;
		}
		await store.policyChanges.delete(change.id);
	}

	return {
		async changing(what, write) {
			const createdAt = now();
			const id = randomId("pch");
			// Before the write: nothing else would wake a deployment that sleeps for a change left behind.
			await wake(createdAt + POLICY_GRACE_MS);
			let owed: StoredPolicyChange | undefined;
			const written = await write((more) => {
				owed = { id, ...what, createdAt, ...more };
				return owed;
			});
			if (owed !== undefined) await carryOut(owed);
			return written;
		},

		async carryOutLeft(at) {
			let next = NEVER;
			for (const change of await store.policyChanges.list()) {
				const dueAt = change.createdAt + POLICY_GRACE_MS;
				const work = dueAt > at ? undefined : carryOut(change);
				if (work !== undefined) keepGoing(work, "policy-change");
				const done = await work?.then(
					() => true,
					() => false,
				);
				if (done !== true) next = Math.min(next, dueAt);
			}
			return next;
		},
	};
}
