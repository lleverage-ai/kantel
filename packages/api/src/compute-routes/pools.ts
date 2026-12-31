/** Pools: sets of hosts, each host in exactly one, where sandboxes are placed (docs/design/disk-store.md, "Pools"). */
import { CreatePoolBody, Pool, PoolList, PoolPath, UpdatePoolBody } from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, POOL_MOVE, SUPER_ADMIN } from "./common.ts";

export const listPools = defineRoute({
	operationId: "listPools",
	method: "GET",
	path: "/admin/pools",
	tag: "hosts",
	summary: "List the deployment's pools",
	description: describe(
		"The pools the deployment's shared hosts are in, the default first made if there is none yet.",
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "The pools.", schema: PoolList },
	errors: ["forbidden"],
});

export const createPool = defineRoute({
	operationId: "createPool",
	method: "POST",
	path: "/admin/pools",
	tag: "hosts",
	summary: "Make a pool of shared hosts",
	description: describe(
		"An empty pool, for join tokens and moves to put shared hosts in. `conflict` when the name is taken.",
		POOL_MOVE,
		SUPER_ADMIN,
	),
	body: CreatePoolBody,
	idempotent: true,
	answer: { status: 201, description: "The pool.", schema: Pool },
	errors: ["invalid", "forbidden", "conflict"],
});

export const updatePool = defineRoute({
	operationId: "updatePool",
	method: "PATCH",
	path: "/admin/pools/{poolId}",
	tag: "hosts",
	summary: "Change a pool of shared hosts",
	description: describe("Renames it, or makes it the deployment's default pool.", SUPER_ADMIN),
	params: PoolPath,
	body: UpdatePoolBody,
	answer: { status: 200, description: "The pool.", schema: Pool },
	errors: changeErrors,
});

export const deletePool = defineRoute({
	operationId: "deletePool",
	method: "DELETE",
	path: "/admin/pools/{poolId}",
	tag: "hosts",
	summary: "Delete a pool of shared hosts",
	description: describe("Only an empty pool that isn't the default: `conflict` while a host is in it.", SUPER_ADMIN),
	params: PoolPath,
	answer: { status: 204, description: "Deleted." },
	errors: changeErrors,
});
