/**
 * Changes to an account's proxy settings and environments that its sandboxes' egress is made of: each stored with a note
 * of it (`StoredPolicyChange`), then marked on every sandbox it is for and sent to those that run. The note goes once all
 * are marked, since a marked sandbox is the sweep's to send to (`egress-delivery.ts`). Should this gateway stop first, or
 * fail, the note is left, and the sweep of any gateway carries the change out from it.
 *
 * Every such write goes through `changing`. A sandbox's own grants, and the environments it has, are on its record, which
 * is marked in the write that changes them; a Git signing key is told by comparing what a host has (`hasPendingSigning`).
 */
import { NEVER } from "../due.ts";
import { nextSecretsVersion } from "../environments/environment-forms.ts";
import {
	environmentFields,
	environmentIdsOf,
	secretsVersionOf,
	signingVersionOf,
} from "../environments/environment-resolution.ts";
import { pendingWithout } from "../environments/environment-setup.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { ComputeStore, StoredPolicyChange, StoredSandbox } from "../store.ts";
import { randomId } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import type { Egress } from "./egress.ts";
import { liveIn, MAY_RUN_STATES } from "./egress-delivery.ts";

/** How long a change is left to the gateway that made it, which normally takes milliseconds. One made twice is harmless. */
const POLICY_GRACE_MS = 30_000;

/** What a change is to: an environment, or with none the account's proxy settings. */
type Changed = Pick<StoredPolicyChange, "accountId" | "environmentId">;
type Owe = (what?: Pick<StoredPolicyChange, "secretsVersion" | "shadowing" | "deleted">) => StoredPolicyChange;

export interface PolicyChangesOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox" | "undeleted">;
	/**
	 * Makes the egress that changes are sent with. It is given `changing`, as reading proxy settings of an older form
	 * changes them (`upstream-credentials.ts`). Called once, at the start, and calls `changing` only later, as it is used.
	 */
	readonly egressFrom: (changing: PolicyChanges["changing"]) => Egress;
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

/** Changes of policy, and the egress they are sent with: each needs the other, so they are made together. */
export function createPolicyChanges(options: PolicyChangesOptions): {
	readonly policy: PolicyChanges;
	readonly egress: Egress;
} {
	const { store, now, wake } = options;
	const { keepGoing } = options.work;
	const { later, patchSandbox, undeleted } = options.records;
	const egress = options.egressFrom(changing);
	const { environmentsOf, markEach, pushEgress, pushSecrets, pushSigning } = egress;

	/** Whether a change is for a sandbox: a deleted environment is taken off every one, and the rest matter to a live one. */
	const isFor = (change: StoredPolicyChange, sandbox: StoredSandbox): boolean =>
		(change.environmentId === undefined || environmentIdsOf(sandbox).includes(change.environmentId)) &&
		(change.shadowing === undefined ||
			(environmentIdsOf(sandbox).length > 1 && Object.hasOwn(sandbox.placeholders ?? {}, change.shadowing))) &&
		(change.deleted === undefined ? MAY_RUN_STATES.has(sandbox.state) : sandbox.state !== "deleted");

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
	 * Marks every sandbox a change is for, tells the hosts of those that may run, and forgets the change. Where some can't be
	 * marked, the rest are all the same, and the change is kept for those `left`: the next attempt is at them alone.
	 */
	async function carryOut(change: StoredPolicyChange): Promise<void> {
		const { accountId, deleted } = change;
		// Those left of an earlier attempt are read alone, and may no longer need it.
		const listed = await (change.left !== undefined
			? store.sandboxes.list(undefined, { id: change.left })
			: deleted === undefined
				? liveIn(store, accountId)
				: undeleted({ accountId }));
		const left: string[] = [];
		let failure: unknown;
		const marked = await markEach(
			listed.filter((sandbox) => isFor(change, sandbox)),
			(sandbox) =>
				mark(change, sandbox).catch((error: unknown) => {
					left.push(sandbox.id);
					failure = error;
					return undefined;
				}),
		);
		if (change.secretsVersion !== undefined) pushSecrets(marked);
		if (deleted?.signingVersion !== undefined) pushSigning(marked);
		pushEgress(marked);
		if (left.length > 0) {
			await store.policyChanges.update(change.id, (current) => ({ ...current, left }));
			throw failure;
		}
		await store.policyChanges.delete(change.id);
	}

	async function changing<T>(what: Changed, write: (owe: Owe) => Promise<T>): Promise<T> {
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
	}

	const policy: PolicyChanges = {
		changing,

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
	return { policy, egress };
}
