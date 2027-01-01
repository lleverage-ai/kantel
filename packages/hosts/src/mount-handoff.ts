/** A boot's mounts as its host takes them: those it can do, sent, and what became of each. */
import { parseMountStatuses } from "./facts.ts";
import { HOST_FEATURES, type HostMount, type HostMountStatus, type HostSandbox } from "./protocol.ts";

/** The feature a host needs to mount each kind of source, and what a mount it can't do says. */
export const MOUNT_KINDS = {
	bundle: { feature: HOST_FEATURES.mountsBundle, refusal: "This host can't mount bundles yet" },
	bucket: { feature: HOST_FEATURES.mountsBucket, refusal: "This host can't mount buckets yet" },
	manifest: { feature: HOST_FEATURES.mountsManifest, refusal: "This host can't mount manifests yet" },
} as const;

/** A boot's mounts as a host with some features takes them. */
export interface MountHandoff {
	/** The mounts the host can do, for the call's `mounts` (sent only when there are some). */
	readonly send: readonly HostMount[];
	/**
	 * Every mount's status once the host answered with `sandbox`, in the order given: `failed` (and `unsent`) for one it
	 * can't do, else what it reported for that path, or `pending`. Undefined when there were no mounts.
	 */
	status(sandbox: HostSandbox | undefined): HandoffMountStatus[] | undefined;
}

/**
 * A mount's status after a hand-off. `unsent`: the host was never sent it (it can't do that kind), so this `failed` is
 * the only word it will get, whatever the order of the host's own reports.
 */
export type HandoffMountStatus = HostMountStatus & { readonly unsent?: true };

/**
 * Splits `mounts` by what a host with `features` can mount. A host that predates mounts would ignore the field and
 * answer as if it had mounted them, so it is sent only those it reports doing, and the others are `failed` at once.
 */
export function mountHandoff(
	features: readonly string[] | undefined,
	mounts: readonly HostMount[] | undefined,
): MountHandoff {
	const all = mounts ?? [];
	const can = (mount: HostMount) => features?.includes(MOUNT_KINDS[mount.kind].feature) === true;
	return {
		send: all.filter(can),
		status(sandbox) {
			if (all.length === 0) return undefined;
			const reported = new Map((parseMountStatuses(sandbox?.mounts) ?? []).map((status) => [status.path, status]));
			return all.map((mount): HandoffMountStatus => {
				if (!can(mount)) {
					return { path: mount.path, status: "failed", error: MOUNT_KINDS[mount.kind].refusal, unsent: true };
				}
				return reported.get(mount.path) ?? { path: mount.path, status: "pending" };
			});
		},
	};
}

/** `mounts` for a call's params: present only when there are some. */
export const mountsParam = (handoff: MountHandoff) => (handoff.send.length === 0 ? {} : { mounts: handoff.send });
