// Lleverage's sticky disks, in two pools, in one never attached and in none.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { StickyDisk, StickyDiskVersion } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
import { HOSTS } from "./hosts.ts";
import { FIXTURE_NOW } from "./time.ts";

const GIB = 1024 ** 3;

/** A sample sticky disk version, named by its host as Kantel's source names it. */
const diskVersion = (id: string, hostId: string, allocatedGb: number, age: number): StickyDiskVersion => {
	const hostName = HOSTS.find((host) => host.id === hostId)?.name;
	return {
		id,
		hostId,
		...(hostName === undefined ? {} : { hostName }),
		sizeBytes: 150 * GIB,
		allocatedBytes: Math.round(allocatedGb * GIB),
		createdAt: FIXTURE_NOW - age,
	};
};

/**
 * Lleverage's sticky disks: CI's cache and Docker images in the `ci` pool, committed on both Hetzner hosts; a pnpm store
 * in the default pool on the home server and the MacBook; a git mirror there with no commit yet; and a scratch disk in no
 * pool, never attached.
 */
export const STICKY_DISKS: readonly StickyDisk[] = [
	{
		id: "sdk_ci_cache",
		accountId: LLEVERAGE.id,
		name: "ci-cache",
		description: "pnpm store, Turbo cache and Docker layers for Lleverage CI",
		sizeGb: 150,
		head: "sdv_ci4",
		versions: [
			diskVersion("sdv_ci4", "hst_hetzner_1", 9.4, 40 * MINUTE),
			diskVersion("sdv_ci3", "hst_hetzner_2", 8.8, 2 * HOUR),
			diskVersion("sdv_ci2", "hst_hetzner_1", 8.9, 3 * HOUR),
			diskVersion("sdv_ci1", "hst_hetzner_2", 7.6, 5 * HOUR),
		],
		poolId: "pool_ci",
		createdAt: FIXTURE_NOW - 12 * DAY,
	},
	{
		id: "sdk_docker",
		accountId: LLEVERAGE.id,
		name: "docker-images",
		sizeGb: 200,
		head: "sdv_dk1",
		versions: [diskVersion("sdv_dk1", "hst_hetzner_1", 31.2, 2 * DAY)],
		poolId: "pool_ci",
		createdAt: FIXTURE_NOW - 9 * DAY,
	},
	{
		id: "sdk_pnpm",
		accountId: LLEVERAGE.id,
		name: "pnpm-store",
		description: "Shared pnpm store for agent sandboxes",
		sizeGb: 40,
		head: "sdv_pn2",
		versions: [diskVersion("sdv_pn2", "hst_home", 2.1, 6 * HOUR), diskVersion("sdv_pn1", "hst_mac", 1.8, 3 * DAY)],
		poolId: "pool_default",
		createdAt: FIXTURE_NOW - 20 * DAY,
	},
	{
		id: "sdk_git",
		accountId: LLEVERAGE.id,
		name: "git-mirror",
		sizeGb: 20,
		versions: [],
		poolId: "pool_default",
		createdAt: FIXTURE_NOW - HOUR,
	},
	{
		id: "sdk_scratch",
		accountId: LLEVERAGE.id,
		name: "scratch",
		sizeGb: 10,
		versions: [],
		createdAt: FIXTURE_NOW - 2 * DAY,
	},
];
