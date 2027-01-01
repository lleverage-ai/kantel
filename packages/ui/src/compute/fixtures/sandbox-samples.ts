// The sample sandboxes: in every state, on both types, some on an outdated base image, in two accounts.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { Sandbox, SandboxCreator } from "../compute-model.ts";
import { LLEVERAGE, PERSONAL, VIEWER } from "./accounts.ts";
import { movedBase, onBase, SANDBOX_IMAGE_LATEST } from "./images.ts";
import { ALPINE_IMAGE, DEBIAN_DOCKER_IMAGE, KANTEL_IMAGE, sampleResources } from "./machines.ts";
import { ATTACHMENTS_DIGEST, ORG_FILES_ID, SKILLS_DIGEST } from "./mounts.ts";
import type { ComputeFixtureOptions } from "./options.ts";
import type { FixtureClock } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";
import { flat, usageSeries } from "./usage.ts";

/** The sample's makers by name: its people, and ci-runner, an API key. */
const sampleCreator = (name: string): SandboxCreator =>
	name === VIEWER.name
		? { kind: "user", id: VIEWER.id }
		: name === "ci-runner"
			? { kind: "api_key", id: "key_ci_runner" }
			: { kind: "user", id: `usr_${name.split(" ")[0]?.toLowerCase()}` };

/** A sandbox's address, from what of its name a host name may have, as Kantel's is (there with a few letters after it). */
export function hostnameOf(name: string, account: string): string {
	const label = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 40)
		.replace(/^-+|-+$/g, "");
	return `${label === "" ? "sandbox" : label}.${account}.kantel.example.com`;
}

const sandbox = (
	fields: Omit<Sandbox, "hostname" | "usage" | "createdBy"> &
		Partial<Pick<Sandbox, "usage" | "createdBy">> & { readonly slug: string },
): Sandbox => {
	const { slug, ...rest } = fields;
	return {
		createdBy: "Tom Davies",
		creator: sampleCreator(rest.createdBy ?? VIEWER.name),
		usage: rest.state === "running" ? usageSeries(rest.id.length + rest.name.length) : flat(),
		// What its host gave it, as a real one says: the page shows only that (or the shape it asked for).
		...(rest.kind === "microvm" && rest.resources === undefined && rest.size !== undefined
			? { resources: sampleResources(rest.size) }
			: {}),
		// Its host's pool, as `HOSTS` puts them: the Hetzner machines in ci, the rest in default.
		...(rest.hostId === undefined
			? {}
			: { poolId: rest.hostId.startsWith("hst_hetzner") ? "pool_ci" : "pool_default" }),
		...rest,
		hostname: hostnameOf(rest.name, slug),
	};
};

export const API_SERVER = sandbox({
	id: "sbx_7f3k2m9qa1",
	name: "api-server",
	pausable: true,
	labels: { team: "platform" },
	slug: "lleverage",
	accountId: LLEVERAGE.id,
	kind: "microvm",
	size: "large",
	state: "running",
	createdAt: FIXTURE_NOW - 3 * HOUR - 12 * MINUTE,
	stopsAt: FIXTURE_NOW + 52 * MINUTE,
	autoStopMinutes: 480,
	snapshot: { id: "snp_api_0958", takenAt: FIXTURE_NOW - 2 * MINUTE },
	costCents: 31,
	usage: usageSeries(4, 0.8),
	hostId: "hst_hetzner_1",
	hostName: "hetzner-fsn1-01",
	shared: true,
	createdBy: "Alex Kemp",
	// lleverage-github is later, so its GH_TOKEN and its clone of kantel win over backend-dev's.
	environments: [
		{ id: "env_backend", name: "backend-dev" },
		{ id: "env_github", name: "lleverage-github" },
	],
	// Six days behind, with the openssl fix the latest was rebuilt for.
	base: onBase("sandbox", SANDBOX_IMAGE_LATEST, "2026.10.29.809", { days: 6, versions: 3 }, true),
	mounts: [
		{ path: "/mnt/skills", source: { kind: "bundle", digest: SKILLS_DIGEST }, status: "ready" },
		{
			path: "/mnt/org-files",
			source: {
				kind: "bucket",
				bucketSourceId: ORG_FILES_ID,
				prefix: "org/42/",
				refreshTtlSeconds: 60,
				bucketSourceName: "org files",
				bucket: "lleverage-org-files",
			},
			status: "ready",
		},
		{
			path: "/mnt/attachments",
			source: { kind: "bundle", digest: ATTACHMENTS_DIGEST },
			status: "failed",
			error: "This host can't mount bundles yet",
		},
	],
	image: KANTEL_IMAGE,
});

export const DEV_STACK = sandbox({
	id: "sbx_4d8n1x7pe2",
	name: "dev-stack",
	slug: "lleverage",
	accountId: LLEVERAGE.id,
	kind: "microvm",
	size: "xlarge",
	state: "running",
	createdAt: FIXTURE_NOW - 2 * DAY,
	snapshot: { id: "snp_dev_2", takenAt: FIXTURE_NOW - 14 * HOUR },
	costCents: 1094,
	usage: usageSeries(9, 0.6),
	hostId: "hst_hetzner_1",
	hostName: "hetzner-fsn1-01",
	shared: true,
	environments: [{ id: "env_backend", name: "backend-dev" }],
	base: onBase("sandbox", SANDBOX_IMAGE_LATEST, SANDBOX_IMAGE_LATEST.version),
	mounts: [
		{ path: "/mnt/skills", source: { kind: "bundle", digest: SKILLS_DIGEST }, status: "ready" },
		{
			path: "/mnt/shared",
			source: {
				kind: "bucket",
				bucketSourceId: ORG_FILES_ID,
				prefix: "shared/",
				bucketSourceName: "org files",
				bucket: "lleverage-org-files",
			},
			status: "pending",
		},
		{
			path: "/workspace/files",
			source: {
				kind: "manifest",
				bucketSourceId: ORG_FILES_ID,
				manifestKey: "manifests/dev-stack.json",
				bucketSourceName: "org files",
				bucket: "lleverage-org-files",
			},
			status: "ready",
		},
	],
	image: KANTEL_IMAGE,
});

/** Any Linux image runs: plain Alpine, with Kantel's agent put in at boot. */
export const ALPINE_WORKER = sandbox({
	id: "sbx_7c4x1n8ka2",
	name: "alpine-worker",
	slug: "lleverage",
	accountId: LLEVERAGE.id,
	kind: "microvm",
	size: "small",
	state: "running",
	createdAt: FIXTURE_NOW - 40 * MINUTE,
	stopsAt: FIXTURE_NOW + 20 * MINUTE,
	costCents: 1,
	usage: usageSeries(3, 0.3),
	hostId: "hst_hetzner_1",
	hostName: "hetzner-fsn1-01",
	shared: true,
	createdBy: "Dean Smit",
	image: ALPINE_IMAGE,
});

/** Debian with Docker and no desktop. */
export const DEBIAN_CI = sandbox({
	id: "sbx_2m6v9r3kd4",
	name: "ci-docker",
	labels: { team: "platform", ticket: "LLE-412" },
	slug: "lleverage",
	accountId: LLEVERAGE.id,
	kind: "microvm",
	size: "medium",
	state: "running",
	createdAt: FIXTURE_NOW - 2 * HOUR,
	stopsAt: FIXTURE_NOW + 30 * MINUTE,
	// Stops sooner if nobody uses it: its idle stop.
	idleStopMinutes: 30,
	idleStopsAt: FIXTURE_NOW + 24 * MINUTE,
	costCents: 8,
	usage: usageSeries(6, 0.5),
	hostId: "hst_hetzner_2",
	hostName: "hetzner-fsn1-02",
	shared: true,
	createdBy: "ci-runner",
	image: DEBIAN_DOCKER_IMAGE,
});

export const SCRATCH = sandbox({
	id: "sbx_9a2b6c4dq3",
	name: "scratch",
	slug: "lleverage",
	accountId: LLEVERAGE.id,
	kind: "isolate",
	size: "small",
	resources: { vcpus: 0, memoryGb: 0.25, diskGb: 0 },
	state: "running",
	createdAt: FIXTURE_NOW - 6 * MINUTE,
	stopsAt: FIXTURE_NOW + 9 * MINUTE,
	costCents: 0.2,
	usage: usageSeries(2, 0.2),
	hostId: "hst_home",
	hostName: "home-server",
	createdBy: "ci-runner",
});

export const RENDER = sandbox({
	id: "sbx_2q8w5e1rz4",
	name: "render-farm",
	slug: "lleverage",
	accountId: LLEVERAGE.id,
	kind: "microvm",
	size: "large",
	state: "stopped",
	createdAt: FIXTURE_NOW - 4 * DAY,
	// Its idle stop stopped it, with its disk kept.
	idleStopMinutes: 60,
	stopReason: "idle-stop",
	snapshot: { id: "snp_render_1", takenAt: FIXTURE_NOW - 20 * HOUR },
	costCents: 412,
	hostId: "hst_hetzner_2",
	hostName: "hetzner-fsn1-02",
	shared: true,
	createdBy: "Bethan Price",
	base: onBase("sandbox", SANDBOX_IMAGE_LATEST, "2026.11.02.811", { days: 2, versions: 1 }),
	// lleverage-github was attached while it was stopped: its file and repository come when it next starts.
	environments: [{ id: "env_github", name: "lleverage-github" }],
});

export const BROWSER_AGENT = sandbox({
	id: "sbx_6t3y8u2iw5",
	name: "browser-agent",
	slug: "lleverage",
	accountId: LLEVERAGE.id,
	kind: "microvm",
	size: "medium",
	state: "paused",
	createdAt: FIXTURE_NOW - 9 * HOUR,
	snapshot: { id: "snp_browser_3", takenAt: FIXTURE_NOW - 40 * MINUTE },
	costCents: 33,
	hostId: "hst_hetzner_2",
	hostName: "hetzner-fsn1-02",
	shared: true,
});

export const EVAL_RUNNER = sandbox({
	id: "sbx_1o9p4a7se6",
	name: "eval-runner-12",
	labels: { team: "research" },
	slug: "lleverage",
	accountId: LLEVERAGE.id,
	kind: "microvm",
	size: "medium",
	state: "error",
	createdAt: FIXTURE_NOW - 50 * MINUTE,
	snapshot: { id: "snp_eval_2", takenAt: FIXTURE_NOW - 12 * MINUTE },
	costCents: 3,
	hostId: "hst_home",
	hostName: "home-server",
	error: "The machine stopped answering. Its disk is safe.",
	forkedFrom: DEV_STACK.id,
	environments: [{ id: "env_evals", name: "evals" }],
});

export const NEW_ONE = sandbox({
	id: "sbx_8f2g5h3jd7",
	name: "preview-pr-412",
	labels: { ticket: "LLE-412" },
	slug: "lleverage",
	accountId: LLEVERAGE.id,
	kind: "isolate",
	size: "small",
	resources: { vcpus: 0, memoryGb: 0.25, diskGb: 0 },
	state: "starting",
	createdAt: FIXTURE_NOW - 2_000,
	stopsAt: FIXTURE_NOW + HOUR,
	costCents: 0,
	hostId: "hst_home",
	hostName: "home-server",
});

export const PERSONAL_BOX = sandbox({
	id: "sbx_3k7l1z9xc8",
	name: "playground",
	slug: "tom",
	accountId: PERSONAL.id,
	kind: "microvm",
	size: "medium",
	state: "running",
	createdAt: FIXTURE_NOW - 25 * MINUTE,
	stopsAt: FIXTURE_NOW + 35 * MINUTE,
	costCents: 2,
	usage: usageSeries(1, 0.4),
	hostId: "hst_home",
	hostName: "home-server",
});

export const PERSONAL_OLD = sandbox({
	id: "sbx_5v2b8n4mf9",
	name: "wine-test",
	slug: "tom",
	accountId: PERSONAL.id,
	kind: "microvm",
	size: "large",
	state: "stopped",
	createdAt: FIXTURE_NOW - 6 * DAY,
	snapshot: { id: "snp_wine_4", takenAt: FIXTURE_NOW - 5 * DAY },
	costCents: 96,
	hostId: "hst_hetzner_2",
	hostName: "hetzner-fsn1-02",
	base: onBase("sandbox", SANDBOX_IMAGE_LATEST, "2026.10.23.803", { days: 12, versions: 9 }),
});

export const SANDBOXES: readonly Sandbox[] = [
	NEW_ONE,
	SCRATCH,
	API_SERVER,
	ALPINE_WORKER,
	DEBIAN_CI,
	EVAL_RUNNER,
	BROWSER_AGENT,
	DEV_STACK,
	RENDER,
	PERSONAL_BOX,
	PERSONAL_OLD,
];

/** The sandboxes a source starts with, as its options have them. */
export function seedSandboxes(options: ComputeFixtureOptions, { at, moved }: FixtureClock): Map<string, Sandbox> {
	const withCost = (box: Sandbox): Sandbox => {
		if (options.hosting === "hosted") return box;
		const { costCents: _, ...rest } = box;
		return rest;
	};
	const withMounts = (box: Sandbox): Sandbox => {
		if (options.noMounts !== true) return box;
		const { mounts: _, ...rest } = box;
		return rest;
	};
	return new Map<string, Sandbox>(
		(options.empty === true || options.noHosts === true ? [] : SANDBOXES).map((box) => {
			const copy = moved(box, ["createdAt", "stopsAt", "idleStopsAt"]);
			const snapshot =
				box.snapshot?.takenAt === undefined ? {} : { snapshot: { ...box.snapshot, takenAt: at(box.snapshot.takenAt) } };
			const away =
				box.hostId !== undefined && options.hostsAway?.includes(box.hostId) === true ? { hostUnreachable: true } : {};
			const phase = options.moving?.[box.id];
			const move: Partial<Sandbox> =
				phase === undefined
					? {}
					: {
							state: "moving",
							move: {
								phase,
								hostId: "hst_hetzner_1",
								hostName: "hetzner-fsn1-01",
								keepMemory: false,
								startedAt: at(FIXTURE_NOW - 3 * MINUTE),
							},
						};
			const made = { ...copy, ...snapshot, ...away, ...move };
			if (options.lost?.includes(box.id) === true) {
				// As the console reads one: nothing of the machine that went with its host.
				const { snapshot: _, stopsAt: __, base: ___, mounts: ____, image: _____, ...rest } = made;
				const error = "Its host stayed disconnected past the deadline, and was counted as lost.";
				return [box.id, withCost({ ...rest, state: "lost", error, usage: [] })];
			}
			return [box.id, withMounts(withCost(movedBase(made, at)))];
		}),
	);
}
