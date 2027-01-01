// What a deletion's last pass counts as still there, a kind at a time: one missed here would outlive its account unseen.
import { expect, it } from "vitest";
import { stillOwned } from "../src/accounts/still-owned.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { openAccounts } from "./accounts-fixture.ts";

const ACCOUNT = "acc_1";
type Kind = {
	[K in keyof ComputeStore]-?: ComputeStore[K] extends { put(record: never): unknown } ? K : never;
}[keyof ComputeStore];

/** What is left of `kind` in an account, as the last pass says it, of one record with these fields. */
async function left(kind: Kind, fields: object = { accountId: ACCOUNT }): Promise<string[]> {
	const store = await openAccounts(createMemoryStore(), ACCOUNT, "acc_2", "other");
	await (store[kind] as { put(record: object): Promise<void> }).put({ id: "one", ...fields });
	return stillOwned(store, ACCOUNT);
}

it.each<[Kind, string, fields?: object]>([
	["sandboxes", "sandboxes"],
	["snapshots", "snapshots"],
	["bundles", "bundles"],
	["hosts", "hosts"],
	["joinTokens", "join tokens"],
	["bucketSources", "bucket sources"],
	["fileUrls", "file URLs"],
	["invites", "invites"],
	["webhooks", "webhooks"],
	["deliveries", "deliveries"],
	["apiKeys", "API keys"],
	["environments", "environments"],
	["templates", "templates"],
	["templateSnapshots", "template snapshots"],
	["githubRunners", "GitHub runners"],
	["githubRunnerJobs", "runner jobs"],
	["githubRunnerMachines", "runners"],
	["stickyDisks", "sticky disks"],
	["events", "events"],
	["eventOutbox", "events to deliver"],
	["egress", "egress"],
	["sandboxSamples", "sandbox samples"],
	["telemetry", "telemetry", { id: ACCOUNT }],
	["proxies", "proxy settings", { id: ACCOUNT }],
	["pools", "pools", { owner: ACCOUNT }],
])("counts %s", async (kind, said, fields) => {
	expect(await left(kind, fields)).toEqual([said]);
	expect(await left(kind, { id: "other", accountId: "acc_2", owner: "acc_2" })).toEqual([]);
});

it.each<[string, Kind, object]>([
	["a snapshot whose bytes are being deleted", "snapshots", { state: "deleting" }],
	["a template snapshot whose bytes are", "templateSnapshots", { state: "deleting" }],
	["a template snapshot let go", "templateSnapshots", { state: "discarded" }],
	["a revoked host's record", "hosts", { state: "revoked" }],
	["a revoked key's", "apiKeys", { revokedAt: 1 }],
	["a deleted sticky disk's tombstone", "stickyDisks", { deletedAt: 1 }],
])("doesn't count %s, which outlives the account", async (_name, kind, fields) => {
	expect(await left(kind, { accountId: ACCOUNT, ...fields })).toEqual([]);
});
