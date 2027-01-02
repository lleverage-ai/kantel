/**
 * What a sandbox is used for and what is kept of it: its files and ports, mounts, sticky disks, commands and snapshots;
 * and its stops, which end the commands and take a snapshot.
 *
 * Needs the ground, the hosts and disks, and access and events. Before the egress, which stops a sandbox whose host
 * can't enforce it, and before the rest of a sandbox's life (`sandbox-life.ts`), which starts from snapshots and disks.
 */
import { KantelError } from "@kantel/contracts";
import { createCommands } from "../commands/commands.ts";
import { createStickyDisks } from "../disks/sticky-disks.ts";
import { createFileUrls } from "../file-urls.ts";
import { createGuestCalls } from "../guest-calls.ts";
import { createMounts } from "../mounts/mounts-service.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import { createSnapshots } from "../snapshots/snapshots.ts";
import { createStops } from "../stops.ts";
import type { AccessAndEvents } from "./access-and-events.ts";
import type { Ground } from "./ground.ts";
import type { HostsAndDisks } from "./hosts-and-disks.ts";

export const BUCKET_CREDENTIALS_UNSUPPORTED = "This deployment doesn't support bucket sources with credentials";

export type SandboxUse = ReturnType<typeof createSandboxUse>;

export function createSandboxUse(
	options: ComputeServiceOptions,
	groups: {
		readonly ground: Ground;
		readonly hostsAndDisks: HostsAndDisks;
		readonly accessAndEvents: AccessAndEvents;
	},
) {
	const { sealer } = options;
	const { base, live, records, claims, once, limits, apiBasePath, startPollMs, imagePatching, activity, makers } =
		groups.ground;
	const { store, backend, now } = base;
	const { baseView } = imagePatching;
	const { hostRegistry, diskHolders, snapshotBytes } = groups.hostsAndDisks;
	const { access, fence, events, failures } = groups.accessAndEvents;
	const { sandboxFor, sandboxStillFor, requireRunning } = access;
	const { takesNew } = fence;
	const { saying, sayingOfSnapshot } = events;

	// Sticky disks (`disks/sticky-disks.ts`).
	const stickyDisks = createStickyDisks({
		...base,
		...(options.stickyDisks === undefined ? {} : { stickyDisks: options.stickyDisks }),
		...(options.templates === undefined ? {} : { templates: options.templates }),
		hosts: hostRegistry,
		access,
		diskHolders,
		once,
	});

	// Signed file URLs (`file-urls.ts`).
	const fileUrls = createFileUrls({
		store,
		backend,
		now,
		publicUrl: (request) => (options.publicUrl ?? new URL(request.url).origin).replace(/\/+$/, ""),
		apiBasePath,
		access,
	});

	/** Mounts, bundles, bucket sources and archives, when the deployment turned them on. */
	const mounts =
		options.mounts === undefined
			? undefined
			: createMounts({
					store,
					backend,
					options: options.mounts,
					now,
					sealer: () => {
						if (sealer === undefined) throw new KantelError("not_supported", BUCKET_CREDENTIALS_UNSUPPORTED);
						return sealer;
					},
					sandboxFor,
					sandboxStillFor,
					requireRunning,
					accountOpen: takesNew,
					once,
				});

	// Calls into a running sandbox (`guest-calls.ts`).
	const guestCalls = createGuestCalls({
		store,
		backend,
		now,
		apiBasePath,
		records,
		access,
		hosts: hostRegistry,
		once,
	});
	const { fileEntry } = guestCalls;

	// Commands (`commands/commands.ts`).
	const commands = createCommands({
		...base,
		startPollMs,
		live,
		access,
		makers,
		activity,
		fence,
		once,
	});

	// Snapshots (`snapshots/snapshots.ts`).
	const snapshots = createSnapshots({
		...base,
		limits,
		records,
		access,
		hosts: hostRegistry,
		diskHolders,
		snapshotBytes,
		fence,
		makers,
		once,
		sayingOfSnapshot,
		fileEntry,
		baseView,
	});

	// Stops, pauses and deletes (`stops.ts`).
	const stops = createStops({
		...base,
		records,
		claims,
		commands,
		snapshots,
		snapshotBytes,
		fence,
		makers,
		failures,
		saying,
	});

	return { stickyDisks, fileUrls, mounts, guestCalls, commands, snapshots, stops };
}
