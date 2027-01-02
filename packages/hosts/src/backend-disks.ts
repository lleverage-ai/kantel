/**
 * Sticky disks on hosts, committed, deleted and counted, and what a host is asked to fetch from its peers. It needs the
 * hosts service and calls to a sandbox's host, and keeps nothing.
 */
import type { BackendDiskSync, SandboxBackend } from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import type { BackendCalls } from "./backend-calls.ts";
import { isMapDigest } from "./facts.ts";
import { HOST_FEATURES, HostMethods, type HostStickyCommitResult } from "./protocol.ts";
import type { HostsService } from "./service.ts";

export interface BackendDisksOptions {
	readonly hosts: Pick<HostsService, "diskFetch" | "list" | "sandboxes" | "stickyDelete" | "stickyReports">;
	readonly calls: Pick<BackendCalls, "featuresOf" | "tierOf">;
	readonly warn: (message: string) => void;
}

export type BackendDisks = Pick<
	Required<SandboxBackend>,
	"commitStickyDisk" | "deleteStickyDisk" | "stickyHoldings"
> & { readonly fetchDisk: BackendDiskSync["fetch"] };

export function createBackendDisks({ hosts, calls, warn }: BackendDisksOptions): BackendDisks {
	const { featuresOf, tierOf } = calls;

	return {
		async commitStickyDisk(sandboxId, diskId, version) {
			const { hostId, placed } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.stickyDisks)) {
				throw new KantelError("not_supported", "This sandbox's host has no sticky disks; upgrade kantel-host");
			}
			const result = await hosts.sandboxes.call<HostStickyCommitResult>(
				sandboxId,
				HostMethods.stickyCommit,
				{
					diskId,
					version,
				},
				// Later sandboxes start from what this commits, so it is looked at again that this is still the one asked of.
				{ hostId, placed, waited: true },
			);
			return {
				hostId,
				sizeBytes: Number.isSafeInteger(result.sizeBytes) ? result.sizeBytes : 0,
				allocatedBytes: Number.isSafeInteger(result.allocatedBytes) ? result.allocatedBytes : 0,
				...(isMapDigest(result.mapDigest) ? { mapDigest: result.mapDigest } : {}),
			};
		},
		async deleteStickyDisk(diskId) {
			const left: string[] = [];
			const holding = (await hosts.list({ allocations: false })).filter(
				(host) => host.state !== "revoked" && host.features.includes(HOST_FEATURES.stickyDisks),
			);
			await Promise.all(
				holding.map(async (host) => {
					// Away: it keeps its copy until it deletes it itself (it keeps two), or is asked again once it is back.
					if (host.state === "unreachable") return void left.push(host.id);
					try {
						await hosts.stickyDelete(host.id, diskId);
					} catch (error) {
						left.push(host.id);
						warn(`[hosts] sticky disk ${diskId} not deleted from ${host.id}: ${String(error)}`);
					}
				}),
			);
			return left;
		},
		async stickyHoldings() {
			return (await hosts.stickyReports()).map((report) => ({
				hostId: report.hostId,
				reportedAt: report.at,
				...(report.stickyDisks === undefined
					? {}
					: {
							disks: report.stickyDisks.map((holding) => {
								const mapDigests = Object.fromEntries(
									holding.versions.flatMap((held) =>
										held.mapDigest === undefined ? [] : [[held.version, held.mapDigest] as const],
									),
								);
								return {
									diskId: holding.diskId,
									versions: holding.versions.map((held) => held.version),
									...(Object.keys(mapDigests).length === 0 ? {} : { mapDigests }),
								};
							}),
						}),
			}));
		},
		async fetchDisk(hostId, fetch) {
			const features = await featuresOf(hostId);
			if (!features.includes(HOST_FEATURES.diskSync)) {
				throw new KantelError(
					"not_supported",
					"This host doesn't fetch disk versions from its peers; upgrade kantel-host, and turn on sync in its pool",
				);
			}
			if (fetch.kind === "snapshot" && !features.includes(HOST_FEATURES.snapshotSync)) {
				throw new KantelError("not_supported", "This host doesn't fetch snapshots from its peers; upgrade kantel-host");
			}
			await hosts.diskFetch(hostId, {
				kind: fetch.kind,
				objectId: fetch.objectId,
				version: fetch.version,
				...(fetch.mapDigest === undefined ? {} : { mapDigest: fetch.mapDigest }),
				holders: fetch.holders,
				...(fetch.grant === undefined ? {} : { grant: fetch.grant }),
			});
		},
	};
}
