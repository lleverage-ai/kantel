/** Template snapshots, which hosts build and keep: the hosts that can, and a build admitted to one. */
import { KantelError, placementError } from "@kantel/contracts";
import { type OnHost, TEMPLATE_BUILD_TIMEOUT_MS, TEMPLATE_IMAGE_BUILD_TIMEOUT_MS } from "./checked-calls.ts";
import { storedFacts } from "./facts.ts";
import type { ReliableHub } from "./host-calls.ts";
import type { HostRoom } from "./host-room.ts";
import type { PlacementRecords } from "./placement-records.ts";
import {
	HOST_FEATURES,
	HostMethods,
	type HostSize,
	type HostTemplateBuild,
	type HostTemplateBuilt,
} from "./protocol.ts";
import { buildsTemplateImages, runsTemplates, sane } from "./reported-host.ts";
import { buildFitsOn, shapeOn } from "./scheduler.ts";
import type { HostRecord, HostStore } from "./store.ts";

/** A template build as the compute plane asks for it: the host gives the disk, as it would for a create of the shape. */
export type TemplateBuildInput = Omit<HostTemplateBuild, "diskGiB">;

/** A microVM host's runtime, from its facts: what a template snapshot made there restores onto. */
export interface HostTemplateRuntime {
	readonly hostId: string;
	/** Absent for a host from before templates. */
	readonly guestKernel?: string;
	readonly firecracker?: string;
	/** It builds templates' custom images in a build microVM (`HOST_FEATURES.templateImages`). */
	readonly customImages?: boolean;
}

export interface TemplateBuildsOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected">;
	readonly onHost: OnHost;
	readonly hostOf: PlacementRecords["hostOf"];
	readonly room: Pick<HostRoom, "reservedOn" | "holdBuild">;
}

export interface TemplateBuilds {
	/** The runtime of each connected microVM host that isn't draining and runs templates (`HOST_FEATURES.templates`). */
	runtimes(): Promise<HostTemplateRuntime[]>;
	/**
	 * Builds one on `hostId`, which must be one the build's owner may use, as a create's host must, and run templates.
	 * Admitted as a create is, it holds its machine's memory and disk until it ends: `exhausted` while the host has no
	 * room for them, whether this replica sees that or the host refuses it (`capacity`), having less room than its
	 * last report said (another replica's builds and creates since). Either is for trying again later.
	 */
	build(hostId: string, input: TemplateBuildInput): Promise<HostTemplateBuilt>;
	delete(hostId: string, snapshotId: string): Promise<void>;
}

export function createTemplateBuilds(options: TemplateBuildsOptions): TemplateBuilds {
	const { store, hub, onHost, hostOf, room } = options;
	const { reservedOn } = room;

	/**
	 * The machine a template build boots on `host`: what the host would make for a create of the vCPUs and memory asked
	 * for (`shapeOn`: one of its named sizes, or a custom shape where it makes them), disk and all, so a sandbox of that
	 * shape restored from the build is the machine a fresh boot of it would be. `not_supported` where it can make neither.
	 */
	const buildShape = (host: HostRecord, input: TemplateBuildInput): HostSize => {
		const shaped = shapeOn(host, { tier: "microvm", shape: { vcpus: input.vcpus, memoryMiB: input.memoryMiB } });
		if (shaped === undefined) {
			throw new KantelError(
				"not_supported",
				`The host ${host.name} can't make a microVM of ${input.vcpus} vCPUs and ${input.memoryMiB} MiB to build the template in`,
			);
		}
		return shaped.size;
	};

	/**
	 * Admits a template build to `host` as placement admits a sandbox: refused (`exhausted`) unless the memory and disk
	 * its last report left free, less what this replica placed and is building there unreported, fit its machine.
	 * Admitted, it holds them (`building`) until a report names the build or the caller lets the hold go, when the call
	 * has ended. The host admits it again, and alone for certain (`build`).
	 */
	const admitBuild = (
		host: HostRecord,
		snapshotId: string,
		shape: { readonly memoryMiB: number; readonly diskGiB: number },
	) => {
		if (!hub.connected(host.id)) {
			throw placementError("unavailable", "host_unavailable", `The host ${host.name} isn't connected`);
		}
		if (host.draining) throw placementError("unavailable", "host_unavailable", `The host ${host.name} is draining`);
		const capacity = host.capacity;
		const held = reservedOn(host);
		if (
			capacity === undefined ||
			!buildFitsOn(capacity, held.memory, shape.memoryMiB) ||
			capacity.freeDiskGiB - held.diskGiB < shape.diskGiB
		) {
			throw placementError(
				"exhausted",
				"insufficient_capacity",
				`The host ${host.name} has no room to build the template now`,
			);
		}
		return room.holdBuild(host.id, snapshotId, { memoryMiB: shape.memoryMiB, diskGiB: shape.diskGiB });
	};

	return {
		async runtimes() {
			const out: HostTemplateRuntime[] = [];
			for (const host of (await store.listHosts()).map(sane)) {
				if (host.revoked || host.draining || !hub.connected(host.id) || !runsTemplates(host)) continue;
				const facts = host.facts;
				if (facts === undefined || !facts.tiers.includes("microvm")) continue;
				out.push({
					hostId: host.id,
					...(facts.guestKernel === undefined ? {} : { guestKernel: facts.guestKernel }),
					...(facts.firecracker === undefined ? {} : { firecracker: facts.firecracker }),
					...(buildsTemplateImages(host) ? { customImages: true } : {}),
				});
			}
			return out;
		},
		async build(hostId, input) {
			const host = sane(await hostOf(hostId));
			// An account's own host builds only that account's templates, as it takes only its sandboxes.
			if (host.revoked || (host.accountId !== undefined && host.accountId !== input.owner)) {
				throw new KantelError("unavailable", `The host ${host.name} can't build this template`);
			}
			if (host.facts?.tiers.includes("microvm") !== true) {
				throw new KantelError("not_supported", `The host ${host.name} doesn't run microVMs, which templates make`);
			}
			if (!runsTemplates(host)) {
				throw new KantelError("not_supported", `The host ${host.name} doesn't run templates; upgrade its kantel-host`);
			}
			// A custom image only to a host that builds it in a build microVM: an older one would drop `image` and build the
			// base instead.
			if (input.image !== undefined && !buildsTemplateImages(host)) {
				throw new KantelError(
					"not_supported",
					`The host ${host.name} doesn't build templates' custom images; switch its templateBuilder on`,
				);
			}
			// A copy only to a host that keeps it to the entry's image: an older one would drop `copy`, and might build or
			// pull another image under the entry's ID.
			if (
				input.copy !== undefined &&
				storedFacts(host.facts)?.features?.includes(HOST_FEATURES.templateImageCopies) !== true
			) {
				throw new KantelError(
					"not_supported",
					`The host ${host.name} doesn't copy templates' custom images; upgrade its kantel-host`,
				);
			}
			const shape = buildShape(host, input);
			const params: HostTemplateBuild = {
				...input,
				vcpus: shape.vcpus,
				memoryMiB: shape.memoryMiB,
				diskGiB: shape.diskGiB,
			};
			// Its machine's memory and disk, held from before the call until a report counts the build or the call ends.
			const release = admitBuild(host, input.snapshotId, shape);
			try {
				return await onHost<HostTemplateBuilt>(
					hostId,
					HostMethods.templateBuild,
					params,
					{ timeoutMs: input.image === undefined ? TEMPLATE_BUILD_TIMEOUT_MS : TEMPLATE_IMAGE_BUILD_TIMEOUT_MS },
					host,
				);
			} finally {
				release();
			}
		},
		async delete(hostId, snapshotId) {
			await onHost(hostId, HostMethods.templateDelete, { snapshotId });
		},
	};
}
