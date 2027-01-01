/**
 * Hosts, and the key the control plane signs fetch grants with (docs/design/disk-store.md, 2c): the deployment's
 * super-admins only. The host agent's own protocol is not part of the public API.
 */
import {
	CreateHostJoinTokenBody,
	FetchHostSnapshotBody,
	FetchHostStickyDiskBody,
	GrantKeys,
	Host,
	HostEvacuation,
	HostJoinToken,
	HostList,
	HostPath,
	HostReleaseCheck,
	HostUsage,
	HostUsageQuery,
	PublicUrl,
	SetPublicUrlBody,
	UpdateHostBody,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, lifecycleErrors, readErrors, SUPER_ADMIN } from "./common.ts";
import { createPool, deletePool, listPools, updatePool } from "./pools.ts";

export const listHosts = defineRoute({
	operationId: "listHosts",
	method: "GET",
	path: "/admin/hosts",
	tag: "hosts",
	summary: "List hosts",
	description: describe("Every host that has joined, revoked ones included.", SUPER_ADMIN),
	answer: { status: 200, description: "The hosts.", schema: HostList },
	errors: ["forbidden"],
});

export const getHost = defineRoute({
	operationId: "getHost",
	method: "GET",
	path: "/admin/hosts/{hostId}",
	tag: "hosts",
	summary: "Get a host",
	description: describe(SUPER_ADMIN),
	params: HostPath,
	answer: { status: 200, description: "The host.", schema: Host },
	errors: readErrors,
});

export const updateHost = defineRoute({
	operationId: "updateHost",
	method: "PATCH",
	path: "/admin/hosts/{hostId}",
	tag: "hosts",
	summary: "Change a host",
	description: describe(
		"Renames it, replaces its labels, drains it, moves it to another pool (a drained host with no sandboxes), or sets",
		"its limit on each account's saved snapshots.",
		SUPER_ADMIN,
	),
	params: HostPath,
	body: UpdateHostBody,
	answer: { status: 200, description: "The host.", schema: Host },
	errors: changeErrors,
});

export const revokeHost = defineRoute({
	operationId: "revokeHost",
	method: "DELETE",
	path: "/admin/hosts/{hostId}",
	tag: "hosts",
	summary: "Revoke a host",
	description: describe(
		"Revokes its credential and closes its connection. Its sandboxes keep their disks but can't be reached until it",
		"joins again. `unavailable`, and not revoked, when its credential is kept by a part of the deployment that is",
		"off (an account's own host, with account hosts switched off).",
		SUPER_ADMIN,
	),
	params: HostPath,
	answer: { status: 200, description: "The host, revoked.", schema: Host },
	errors: [...readErrors, "unavailable"],
});

export const updateHostAgent = defineRoute({
	operationId: "updateHostAgent",
	method: "POST",
	path: "/admin/hosts/{hostId}/update",
	tag: "hosts",
	summary: "Update a host's agent",
	description: describe(
		"Asks the host to update its host agent to `latestVersion`, which it does when `updateAvailable` says so: it",
		"fetches that release's `kantel-host`, checks it against the release's `SHA256SUMS` and restarts into it. Its",
		"sandboxes keep running, but connections to them through Kantel (SSH, terminals, ports) drop for the few seconds",
		"it takes to connect again. Answers once the host has the new binary, with `updating` set until it connects on",
		"it. `conflict` when it's revoked or already up to date, `unavailable` when it isn't connected or the latest",
		"release can't be read, and `not_supported` when the host refuses.",
		SUPER_ADMIN,
	),
	params: HostPath,
	answer: { status: 200, description: "The host, updating.", schema: Host },
	errors: [...readErrors, "conflict", "unavailable", "not_supported"],
});

export const startHostEvacuation = defineRoute({
	operationId: "startHostEvacuation",
	method: "POST",
	path: "/admin/hosts/{hostId}/evacuation",
	tag: "hosts",
	summary: "Move every sandbox off a host",
	description: describe(
		"It drains the host first, where it isn't draining yet, then moves each running, stopped and paused sandbox on it",
		"to another host in its pool, two at a time, each as `POST /sandboxes/{sandboxId}/move` does by default: its memory",
		"kept where the hosts' CPU and runtime match, restarted otherwise. A stopped sandbox boots on its new host, as a moved",
		"one does. Those that can't move (an isolate, one kept to its host by its create, one in error, one no other host in",
		"its pool can take) are skipped with the reason; a move that fails leaves its sandbox where it was, with the reason.",
		"It carries on across a control plane restart. Undrain the host to stop it: a move under way finishes. Asked again",
		"while one is running, it answers that one; after one has ended, it begins again with the sandboxes still there.",
		"`conflict` when the host is revoked, `unavailable` while it isn't connected, `not_supported` where the",
		"deployment's hosts don't move sandboxes.",
		SUPER_ADMIN,
	),
	params: HostPath,
	answer: { status: 200, description: "The evacuation, under way.", schema: HostEvacuation },
	errors: lifecycleErrors,
});

export const getHostEvacuation = defineRoute({
	operationId: "getHostEvacuation",
	method: "GET",
	path: "/admin/hosts/{hostId}/evacuation",
	tag: "hosts",
	summary: "Get a host's evacuation",
	description: describe(
		"How far its last evacuation has got: each sandbox's state, where it went, and why one was skipped or failed.",
		"`not_found` when it has had none.",
		SUPER_ADMIN,
	),
	params: HostPath,
	answer: { status: 200, description: "The evacuation.", schema: HostEvacuation },
	errors: readErrors,
});

export const fetchHostStickyDisk = defineRoute({
	operationId: "fetchHostStickyDisk",
	method: "POST",
	path: "/admin/hosts/{hostId}/sticky-disk-fetches",
	tag: "hosts",
	summary: "Fetch a sticky disk version onto a host",
	description: describe(
		"Has the host fetch a version of a sticky disk from the hosts in its pool that hold it, over the pool's mesh",
		"(its pool needs sync on). The host moves only the blocks that differ from the newest version of the disk it",
		"holds, and lists the version among its sticky disks once it has it. Answers once the fetch has started.",
		"`not_found` for a disk or version the catalogue doesn't have, or one the host may not hold (another account's, or",
		"a disk of another pool);",
		"`conflict` when no other host in its pool holds it, or the host is revoked; `not_supported` when the host doesn't",
		"fetch from its peers (an older kantel-host) or the deployment can't sign fetch grants; `unavailable` while it's",
		"away. Experimental.",
		SUPER_ADMIN,
	),
	params: HostPath,
	body: FetchHostStickyDiskBody,
	answer: { status: 204, description: "The fetch has started." },
	errors: lifecycleErrors,
});

export const fetchHostSnapshot = defineRoute({
	operationId: "fetchHostSnapshot",
	method: "POST",
	path: "/admin/hosts/{hostId}/snapshot-fetches",
	tag: "hosts",
	summary: "Fetch a saved snapshot onto a host",
	description: describe(
		"Has the host fetch a copy of a saved snapshot from the hosts in its pool that hold it, over the pool's mesh (its",
		"pool needs sync on). The host first makes sure it has the root image the snapshot's disk is a layer over (the host",
		"image version, downloaded from its release, or the template's root filesystem, fetched from a peer), then fetches",
		"the disk, and the memory too only when its CPU and runtime match the ones the snapshot was made on; otherwise its",
		"copy boots on its disk. It lists the snapshot among its holdings once it has it. Answers once the fetch has started.",
		"`not_found` for a snapshot that isn't a saved one, or one the host may not hold (another account's, or of another",
		"pool); `conflict` when no other host in its pool holds it, or the host is revoked; `exhausted` when the copy would",
		"take the snapshot's account past the host's `savedSnapshotBytesLimit`; `not_supported` when the host doesn't fetch",
		"snapshots from its peers (an older kantel-host) or the deployment can't sign fetch grants;",
		"`unavailable` while it's away. Experimental.",
		SUPER_ADMIN,
	),
	params: HostPath,
	body: FetchHostSnapshotBody,
	answer: { status: 204, description: "The fetch has started." },
	errors: [...lifecycleErrors, "exhausted"],
});

export const checkHostUpdates = defineRoute({
	operationId: "checkHostUpdates",
	method: "POST",
	path: "/admin/hosts/check-for-updates",
	tag: "hosts",
	summary: "Check for host updates",
	description: describe(
		"Reads Kantel's latest kantel-host release again now, rather than within the hour, so hosts behind a release",
		"just published show `updateAvailable` at once. It reads the release itself and names no version. At most one",
		"check every 30 seconds: within that, `checked` is false and nothing more is read. `not_supported` when the",
		"deployment sets the version hosts run (`KANTEL_HOST_VERSION`) or reads no release, `unavailable` when the",
		"release can't be read.",
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "What the check found.", schema: HostReleaseCheck },
	errors: ["forbidden", "unavailable", "not_supported"],
});

export const createHostJoinToken = defineRoute({
	operationId: "createHostJoinToken",
	method: "POST",
	path: "/admin/hosts/join-tokens",
	tag: "hosts",
	summary: "Make a host join token",
	description: describe(
		"A one-use token, shown once, and the one-line command that installs the host agent on a Linux machine and joins",
		"it with the token.",
		SUPER_ADMIN,
	),
	body: CreateHostJoinTokenBody,
	idempotent: true,
	answer: { status: 201, description: "The token and its command.", schema: HostJoinToken },
	errors: ["invalid", "forbidden"],
});

export const getHostUsage = defineRoute({
	operationId: "getHostUsage",
	method: "GET",
	path: "/admin/hosts/{hostId}/usage",
	tag: "hosts",
	summary: "Get a host's usage",
	description: describe(
		"Its CPU, memory and disk as it reported them, every 5 seconds over the last hour. Poll with `since` set to the",
		"last point's `at` for only the newer points.",
		SUPER_ADMIN,
	),
	params: HostPath,
	query: HostUsageQuery,
	answer: { status: 200, description: "The host's readings.", schema: HostUsage },
	errors: readErrors,
});

export const getPublicUrl = defineRoute({
	operationId: "getPublicUrl",
	method: "GET",
	path: "/admin/public-url",
	tag: "hosts",
	summary: "Get the public URL",
	description: describe(
		"Where hosts reach this control plane: the address join commands give them, and whether only a host on the same",
		"machine could use it.",
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "The public URL.", schema: PublicUrl },
	errors: ["forbidden"],
});

export const setPublicUrl = defineRoute({
	operationId: "setPublicUrl",
	method: "PUT",
	path: "/admin/public-url",
	tag: "hosts",
	summary: "Set the public URL",
	description: describe(
		"Sets where hosts reach this control plane, for the join commands made from now on, ahead of the deployment's own",
		"`KANTEL_PUBLIC_URL`. `null` goes back to the deployment's own. Hosts that have joined keep the address they",
		"joined with.",
		SUPER_ADMIN,
	),
	body: SetPublicUrlBody,
	answer: { status: 200, description: "The public URL.", schema: PublicUrl },
	errors: ["invalid", "forbidden"],
});

const GRANT_KEYS =
	"`not_supported` when the deployment has no grant key: sticky disks are off, or there is no secrets key " +
	"(`KANTEL_SECRETS_KEY`) to keep one.";

export const getGrantKeys = defineRoute({
	operationId: "getGrantKeys",
	method: "GET",
	path: "/admin/grant-key",
	tag: "hosts",
	summary: "Get the grant keys",
	description: describe(
		"The Ed25519 key the control plane signs hosts' fetch grants with, made on first use; the key a rotation made, until",
		"it begins signing; and the keys rotated out that hosts still accept. Only public keys: private keys are kept sealed",
		"and never shown.",
		GRANT_KEYS,
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "The grant keys.", schema: GrantKeys },
	errors: ["forbidden", "unavailable", "not_supported"],
});

export const rotateGrantKey = defineRoute({
	operationId: "rotateGrantKey",
	method: "POST",
	path: "/admin/grant-key/rotate",
	tag: "hosts",
	summary: "Rotate the grant key",
	description: describe(
		"Makes a new grant key and sends connected hosts their welcome again with it (`next`). It signs grants from 3",
		"minutes on, once every connected host has it, and the key it replaces is still accepted for 16 minutes after that,",
		"a grant's lifetime and a minute, so fetches under way finish. Hosts too old to hold more than one key take the new",
		"one when it begins signing, and fetch again with a new grant one the old key signed. Each call rotates again: a",
		"key published and not yet signing is replaced.",
		GRANT_KEYS,
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "The grant keys after the rotation.", schema: GrantKeys },
	errors: ["forbidden", "unavailable", "not_supported"],
});

export const hostRoutes = {
	listHosts,
	createHostJoinToken,
	getHost,
	getHostUsage,
	updateHost,
	updateHostAgent,
	startHostEvacuation,
	getHostEvacuation,
	fetchHostStickyDisk,
	fetchHostSnapshot,
	checkHostUpdates,
	revokeHost,
	getPublicUrl,
	setPublicUrl,
	getGrantKeys,
	rotateGrantKey,
	listPools,
	createPool,
	updatePool,
	deletePool,
} as const;
