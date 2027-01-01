// The machines sandboxes run on, and what an operator does to them.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { Host, HostDisk, HostsSource, PublicUrl } from "../compute-model.ts";
import { stubUsage } from "../usage-stub.ts";
import { createEvacuations } from "./evacuations.ts";
import { fakeSecret, nextId } from "./ids.ts";
import type { ComputeFixtureOptions } from "./options.ts";
import { createPoolFixtures } from "./pools.ts";
import { type FixtureClock, type FixtureState, find } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

/** A host's disk as it measured it 3 minutes before `FIXTURE_NOW`: what is used of it and its parts in GB, the rest other. */
function sampleDiskUsage(
	totalGb: number,
	usedGb: number,
	parts: {
		readonly saved: number;
		readonly automatic: number;
		readonly sandboxes: number;
		readonly images: number;
		readonly templates: number;
		readonly bundles: number;
	},
): HostDisk {
	const gb = (value: number) => Math.round(value * 1024 ** 3);
	const known = gb(parts.saved + parts.automatic + parts.sandboxes + parts.images + parts.templates + parts.bundles);
	return {
		totalBytes: gb(totalGb),
		usedBytes: gb(usedGb),
		savedSnapshots: gb(parts.saved),
		automaticSnapshots: gb(parts.automatic),
		sandboxes: gb(parts.sandboxes),
		images: gb(parts.images),
		templates: gb(parts.templates),
		bundles: gb(parts.bundles),
		other: gb(usedGb) - known,
		measuredAt: FIXTURE_NOW - 3 * MINUTE,
	};
}

export const HOSTS: readonly Host[] = [
	{
		id: "hst_hetzner_1",
		name: "hetzner-fsn1-01",
		state: "online",
		arch: "x86_64",
		os: "Ubuntu 24.04",
		version: "0.4.2",
		vcpus: 64,
		memoryGb: 256,
		diskGb: 3_840,
		used: { vcpus: 38, memoryGb: 141, diskGb: 1_210 },
		sandboxes: 126,
		kvm: true,
		nestedVirtualisation: true,
		labels: { site: "fsn1", tier: "microvm" },
		lastSeenAt: FIXTURE_NOW - 3_000,
		joinedAt: FIXTURE_NOW - 30 * DAY,
		disk: sampleDiskUsage(3_840, 1_210, {
			saved: 82,
			automatic: 231,
			sandboxes: 524,
			images: 38,
			templates: 96,
			bundles: 9,
		}),
		poolId: "pool_ci",
		// Its pool syncs: it reaches the other Hetzner host directly, and the home server not at all.
		mesh: {
			address: "fd4b:91c2:7e10:0:5a1e:3f20:9c4d:1b07",
			peers: [
				{
					hostId: "hst_hetzner_2",
					path: "direct",
					endpoint: "203.0.113.24:51820",
					lastHandshake: FIXTURE_NOW - 42_000,
					rttMs: 0.4,
				},
				{ hostId: "hst_home", path: "none", endpoint: "198.51.100.7:51820", lastHandshake: FIXTURE_NOW - 26 * MINUTE },
			],
		},
	},
	{
		id: "hst_hetzner_2",
		name: "hetzner-fsn1-02",
		state: "draining",
		arch: "x86_64",
		os: "Ubuntu 24.04",
		version: "0.4.1",
		updateAvailable: "0.4.2",
		vcpus: 64,
		memoryGb: 256,
		diskGb: 3_840,
		used: { vcpus: 12, memoryGb: 40, diskGb: 3_570 },
		sandboxes: 7,
		kvm: true,
		nestedVirtualisation: true,
		labels: { site: "fsn1", tier: "microvm" },
		lastSeenAt: FIXTURE_NOW - 5_000,
		joinedAt: FIXTURE_NOW - 30 * DAY,
		disk: sampleDiskUsage(3_840, 3_570, {
			saved: 1_310,
			automatic: 1_604,
			sandboxes: 288,
			images: 38,
			templates: 96,
			bundles: 4,
		}),
		savedSnapshotLimitBytes: 200 * 1024 ** 3,
		poolId: "pool_ci",
	},
	{
		id: "hst_home",
		name: "home-server",
		state: "online",
		arch: "x86_64",
		os: "Debian 13",
		version: "0.4.2",
		vcpus: 16,
		memoryGb: 64,
		diskGb: 1_000,
		used: { vcpus: 6, memoryGb: 21, diskGb: 310 },
		sandboxes: 39,
		kvm: true,
		nestedVirtualisation: false,
		labels: { owner: "tom", site: "home" },
		lastSeenAt: FIXTURE_NOW - 2_000,
		joinedAt: FIXTURE_NOW - 6 * DAY,
		disk: sampleDiskUsage(1_000, 310, {
			saved: 41,
			automatic: 66,
			sandboxes: 96,
			images: 21,
			templates: 24,
			bundles: 2,
		}),
		savedSnapshotLimitBytes: 50 * 1024 ** 3,
		poolId: "pool_default",
	},
	{
		id: "hst_mac",
		name: "toms-macbook",
		state: "offline",
		arch: "aarch64",
		os: "macOS 15 (helper VM)",
		version: "0.4.0",
		updateAvailable: "0.4.2",
		vcpus: 8,
		memoryGb: 24,
		diskGb: 200,
		used: { vcpus: 0, memoryGb: 0, diskGb: 22 },
		sandboxes: 0,
		kvm: true,
		nestedVirtualisation: false,
		labels: { owner: "tom", site: "laptop" },
		lastSeenAt: FIXTURE_NOW - 14 * HOUR,
		joinedAt: FIXTURE_NOW - 3 * DAY,
		poolId: "pool_default",
	},
];

/** The hosts a source starts with, as its options have them. */
export const seedHosts = (options: ComputeFixtureOptions, { moved }: FixtureClock): Map<string, Host> =>
	new Map(
		(options.empty === true || options.noHosts === true ? [] : HOSTS).map((host) => [
			host.id,
			{
				...moved(host, ["lastSeenAt", "joinedAt"]),
				...(host.disk === undefined ? {} : { disk: moved(host.disk, ["measuredAt"]) }),
				...(options.hostsAway?.includes(host.id) === true ? { state: "offline" as const } : {}),
				...(options.pools === "one" ? { poolId: "pool_default" } : {}),
				...options.hostOverrides?.[host.id],
			},
		]),
	);

export function createHostFixtures(state: FixtureState): HostsSource {
	const { options, hosting, hosts, pools, gate, now } = state;
	const { evacuate, evacuationView, withEvacuation } = createEvacuations(state);
	/** When each host updating comes back on its new version (wall-clock, so a story sees it finish). */
	const updateDone = new Map<string, number>();
	const deploymentUrl =
		options.publicUrl ?? (hosting === "hosted" ? "https://kantel.example.com" : "http://127.0.0.1:58090");
	let publicUrlSet: string | undefined;
	const publicUrl = (): PublicUrl => {
		const url = publicUrlSet ?? deploymentUrl;
		return {
			publicUrl: url,
			setHere: publicUrlSet !== undefined,
			deploymentUrl,
			loopback: /^https?:\/\/(127\.|localhost|\[::1\]|0\.0\.0\.0)/.test(url),
		};
	};
	return {
		// An update finishes a few seconds after it's asked for, as a host's restart does.
		list: () =>
			gate(() => {
				for (const [id, host] of hosts) {
					const done = updateDone.get(id);
					if (host.updating === undefined || done === undefined || Date.now() < done) continue;
					const { updating, updateAvailable: _, ...rest } = host;
					hosts.set(id, { ...rest, version: updating.version });
					updateDone.delete(id);
				}
				return [...hosts.values()].map(withEvacuation);
			}),
		evacuate: (id) => gate(() => evacuate(id)),
		evacuation: (id) => gate(() => evacuationView(id)),
		update: (id) =>
			gate(() => {
				const host = find(hosts, id, "host");
				if (host.updateAvailable === undefined) throw new Error(`${host.name} is up to date.`);
				if (host.state === "offline") throw new Error(`${host.name} isn't connected: update it once it's back.`);
				const { updateFailed: _, ...rest } = host;
				const next = { ...rest, updating: { version: host.updateAvailable, since: now() } };
				hosts.set(id, next);
				updateDone.set(id, Date.now() + 8_000);
				return next;
			}),
		// The release the sample hosts are behind.
		checkForUpdates: () => gate(() => ({ checked: true, latestVersion: "0.4.2" })),
		usage: (id, since) =>
			gate(() => {
				const host = find(hosts, id, "host");
				const memLimitBytes = host.memoryGb * 1024 ** 3;
				const diskTotalBytes = host.diskGb * 1024 ** 3;
				if (host.state === "offline" || host.state === "joining") {
					return { intervalMs: 5_000, memLimitBytes, diskTotalBytes, points: [] };
				}
				// Round what's allocated on it, which is what its sandboxes could use.
				return stubUsage(id, {
					since,
					now: Date.now(),
					memLimitBytes,
					diskTotalBytes,
					busy: Math.max(0.03, (host.used.vcpus / Math.max(1, host.vcpus)) * 0.6),
					memory: Math.max(0.05, (host.used.memoryGb / Math.max(1, host.memoryGb)) * 0.8),
					disk: host.used.diskGb / Math.max(1, host.diskGb),
				});
			}),
		// The command as the control plane makes it (packages/compute, createHostJoinToken): the host's name and
		// labels go with the token, not on the command line.
		join: () =>
			gate(() => {
				const token = fakeSecret("kth_");
				return {
					id: nextId("hjt"),
					token,
					expiresAt: now() + HOUR,
					command: `curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url ${publicUrl().publicUrl} --token ${token}`,
				};
			}),
		publicUrl: {
			get: () => gate(publicUrl),
			set: (url) =>
				gate(() => {
					if (url !== null && !/^https?:\/\/[^/\s]+\/?$/.test(url.trim())) {
						throw new Error("The public URL is an origin, with no path, such as https://kantel.example.com");
					}
					publicUrlSet = url === null ? undefined : url.trim().replace(/\/$/, "");
					return publicUrl();
				}),
		},
		drain: (id) =>
			gate(() => {
				const host = { ...find(hosts, id, "host"), state: "draining" as const };
				hosts.set(id, host);
				return withEvacuation(host);
			}),
		undrain: (id) =>
			gate(() => {
				const host = { ...find(hosts, id, "host"), state: "online" as const };
				hosts.set(id, host);
				return host;
			}),
		remove: (id) =>
			gate(() => {
				hosts.delete(id);
			}),
		setSnapshotLimit: (id, bytes) =>
			gate(() => {
				const { savedSnapshotLimitBytes: _, ...rest } = find(hosts, id, "host");
				const host: Host = bytes === null ? rest : { ...rest, savedSnapshotLimitBytes: bytes };
				hosts.set(id, host);
				return host;
			}),
		// As Kantel's API moves a host: only a draining one with no sandboxes, refused otherwise with the reason.
		...(options.pools === "none"
			? {}
			: {
					move: (id: string, poolId: string) =>
						gate(() => {
							const host = find(hosts, id, "host");
							const into = find(pools, poolId, "pool");
							if (host.poolId === into.id) return host;
							if (host.state !== "draining") {
								throw Object.assign(
									new Error("Drain the host before moving it to another pool, and move it once it has no sandboxes"),
									{ code: "conflict" },
								);
							}
							if (host.sandboxes > 0) {
								throw Object.assign(new Error("The host still has sandboxes: move it once they are deleted"), {
									code: "conflict",
								});
							}
							const moved = { ...host, poolId: into.id };
							hosts.set(id, moved);
							return moved;
						}),
					pools: createPoolFixtures(state),
				}),
	};
}
