// The machines sandboxes run on, and what an operator does to them.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { Host, HostDisk } from "../compute-model.ts";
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
