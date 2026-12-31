/** Pools of hosts, the deployment's and an account's own. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery, id } from "./common.ts";
import { ENVIRONMENT_NAME_PATTERN } from "./environments.ts";
import { GithubRunnerKind } from "./github-runners.ts";

/** A pool's name: lower-case letters, digits and dashes, as an environment's. */
export const POOL_NAME_PATTERN = ENVIRONMENT_NAME_PATTERN;

export const Pool = Type.Object(
	{
		id: id("The pool's ID, such as `pool_6t5r4e`."),
		name: Type.String({ pattern: POOL_NAME_PATTERN, description: "Its name, unique among its owner's pools." }),
		accountId: Type.Optional(
			id("The account whose pool it is. Absent for one of the deployment's pools, which hold its shared hosts."),
		),
		default: Type.Boolean({
			description: "Whether it is its owner's default pool: where a host joins, and a sandbox goes, naming no pool.",
		}),
		hosts: Type.Integer({ minimum: 0, description: "How many hosts are in it, revoked ones not counted." }),
		sync: Type.Boolean({
			description:
				"Whether its hosts sync with each other: each that can joins the pool's mesh, a WireGuard network between the " +
				"pool's hosts alone. Off by default.",
		}),
		vcpusPerCpu: Type.Optional(
			Type.Number({
				description:
					"The most vCPUs each of its hosts may book for each of its CPUs (threads), such as `1` for no more vCPUs " +
					"than threads: a microVM that would take a host past it goes on another, or waits for room, as one that " +
					"doesn't fit its memory does. A host with no microVM booked always takes one. Absent: no cap, and vCPUs " +
					"only decide which host is emptiest.",
			}),
		),
		placement: Type.Union([Type.Literal("warm"), Type.Literal("balanced")], {
			description:
				"How placement chooses among its hosts. `warm` (the default): a host that already holds what a create needs " +
				"(the newest version of each sticky disk it attaches, its template's snapshot) is preferred until it would be " +
				"half full and a quarter fuller than the emptiest. `balanced`: such a host wins only over hosts as full as it, " +
				"so sandboxes spread evenly over the pool's hosts whatever each holds.",
		}),
		runners: Type.Optional(
			Type.Array(GithubRunnerKind, {
				description:
					"Its GitHub runner kinds, one for each `runs-on` label of an integration: an account's pool, where the " +
					"deployment runs GitHub runners.",
			}),
		),
		createdAt: Timestamp,
	},
	{
		title: "Pool",
		description:
			"A set of an account's hosts (or of the deployment's shared hosts), each host in exactly one. Every account and the " +
			"deployment start with a pool named `default`, which their hosts are in until moved.",
	},
);

export const PoolList = Type.Object({ items: Type.Array(Pool) }, { title: "PoolList" });

export const PoolPath = Type.Object({ poolId: id("The pool's ID or name.") }, { title: "PoolPath" });

const poolVcpusPerCpu = Type.Union([Type.Number({ minimum: 0.25, maximum: 16 }), Type.Null()], {
	description:
		"The most vCPUs each of its hosts may book for each of its CPUs (threads), from 0.25 to 16: " +
		"`1` books no more vCPUs than a host has threads. A microVM that would take a host past it goes on another, or " +
		"waits for room. `null` removes the cap.",
});

const poolPlacementMode = Type.Union([Type.Literal("warm"), Type.Literal("balanced")], {
	description:
		"How placement chooses among its hosts: `warm` (the default) prefers a host that already holds what a create " +
		"needs, its sticky disks' newest versions or its template's snapshot, until it is half full and a quarter fuller " +
		"than the emptiest; `balanced` spreads sandboxes evenly, such a host winning only over hosts as full as it (within " +
		"a twentieth of a host). For work whose time is set by the CPUs it shares more than by a warm cache.",
});

const poolSync = Type.Boolean({
	description:
		"Whether its hosts sync with each other: each that can joins the pool's mesh, a WireGuard network between the " +
		"pool's hosts alone. Turned off, they leave it.",
});

export const CreatePoolBody = Type.Object(
	{
		name: Type.String({ pattern: POOL_NAME_PATTERN }),
		sync: Type.Optional(poolSync),
		vcpusPerCpu: Type.Optional(poolVcpusPerCpu),
		placement: Type.Optional(poolPlacementMode),
	},
	{ title: "CreatePoolBody" },
);

export const CreateAccountPoolBody = Type.Object(
	{
		account: accountQuery,
		name: Type.String({ pattern: POOL_NAME_PATTERN }),
		sync: Type.Optional(poolSync),
		vcpusPerCpu: Type.Optional(poolVcpusPerCpu),
		placement: Type.Optional(poolPlacementMode),
	},
	{ title: "CreateAccountPoolBody" },
);

export const UpdatePoolBody = Type.Object(
	{
		name: Type.Optional(Type.String({ pattern: POOL_NAME_PATTERN })),
		default: Type.Optional(
			Type.Literal(true, {
				description:
					"Makes it its owner's default pool, in place of the one that was. Another pool is made the default to " +
					"change it again.",
			}),
		),
		sync: Type.Optional(poolSync),
		vcpusPerCpu: Type.Optional(poolVcpusPerCpu),
		placement: Type.Optional(poolPlacementMode),
		runners: Type.Optional(
			Type.Array(GithubRunnerKind, {
				maxItems: 100,
				description:
					"Its GitHub runner kinds, in place of those it has: an account's pool only. A kind whose integration has its " +
					"label in another pool moves here; runners already made finish where they are.",
			}),
		),
	},
	{ title: "UpdatePoolBody" },
);

export type Pool = Static<typeof Pool>;
export type PoolList = Static<typeof PoolList>;
export type CreatePoolBody = Static<typeof CreatePoolBody>;
export type CreateAccountPoolBody = Static<typeof CreateAccountPoolBody>;
export type UpdatePoolBody = Static<typeof UpdatePoolBody>;
