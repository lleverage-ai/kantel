/**
 * Sample data for the compute console's pages, and a fake of the whole compute API over it. `createComputeFixtures`
 * serves the samples from memory as a `ComputeSource`, so stories and the console's sample data can create, stop,
 * resume, fork and delete. Nothing leaves the page.
 *
 * A subject's file has its samples and its fake, `create…Fixtures`. What more than one of them reads or changes is the
 * `FixtureState`, made once for each source; a `seed…` function makes a part of it from the samples.
 *
 * Its parts, in `fixtures/`; import them from here:
 * - `source.ts`: `createComputeFixtures`, which makes the state and puts the subjects' fakes together
 * - `options.ts`: what a story can ask of it (`ComputeFixtureOptions`)
 * - `state.ts`: the state the fakes share, with its clock and how a call is answered
 * - `time.ts`: the moment the samples are at
 * - `ids.ts`: IDs and secrets for what is made while they are open
 * - `accounts.ts`: the viewer, a personal account and two organisations, with members and invites
 * - `billing.ts`: the hosted plans, and an account's bill
 * - `keys.ts`: API keys and personal access tokens
 * - `devices.ts`: command lines waiting to sign in
 * - `sandbox-samples.ts`: the sandboxes, in every state and on both types
 * - `sandboxes.ts`: the fake that lists and changes them, from the next five and the subjects below
 * - `sandbox-lifecycle.ts`: one made, stopped, started, forked, moved and deleted
 * - `access.ts`: its ports, screen and SSH
 * - `activity.ts`: its events, its commands and their output
 * - `usage.ts`: its usage and processes
 * - `machines.ts`: its machine's figures, and what is in its image
 * - `files.ts`: the files in a sandbox or a snapshot
 * - `snapshots.ts`: snapshots, saved ones, and the hosts those are on
 * - `environments.ts`: environments, and the ones each sandbox has
 * - `egress.ts`: egress logs, and a sandbox's own grants
 * - `proxy.ts`: an account's egress proxy settings
 * - `webhooks.ts`: webhooks and their deliveries
 * - `telemetry.ts`: OpenTelemetry export
 * - `mounts.ts`: the bundles and bucket sources sandboxes mount read-only
 * - `sticky-disks.ts`: sticky disks
 * - `hosts.ts`: the hosts, and what an operator does to them
 * - `evacuations.ts`: a host's sandboxes moving off it
 * - `pools.ts`: the pools the hosts are in
 * - `images.ts`: the base images with their scans and templates, and the base a sandbox is on
 *
 * Templates and GitHub runners have theirs in `template-fixtures.ts` and `runner-fixtures.ts`.
 */

export { PORTS } from "./fixtures/access.ts";
export { EVALS, INVITES, LLEVERAGE, MEMBERS, PERSONAL, VIEWER } from "./fixtures/accounts.ts";
export { COMMANDS, LISTED_OUTPUT, sampleCommandOutput } from "./fixtures/activity.ts";
export { PLANS } from "./fixtures/billing.ts";
export { FIXTURE_DEVICE_CODE, FIXTURE_PERSONAL_DEVICE_CODE } from "./fixtures/devices.ts";
export { EGRESS_LOG, EVAL_EGRESS_LOG, SCRATCH_EGRESS_LOG } from "./fixtures/egress.ts";
export { ENVIRONMENTS } from "./fixtures/environments.ts";
export { sampleFolder, samplePart } from "./fixtures/files.ts";
export { HOSTS } from "./fixtures/hosts.ts";
export { BROWSER_FINDINGS, BROWSER_IMAGE_LATEST, SANDBOX_IMAGE_LATEST, sampleDigest } from "./fixtures/images.ts";
export { KEYS, PERSONAL_TOKENS } from "./fixtures/keys.ts";
export { ALPINE_IMAGE, DEBIAN_DOCKER_IMAGE, KANTEL_IMAGE } from "./fixtures/machines.ts";
export {
	ATTACHMENTS_DIGEST,
	BUCKET_SOURCES,
	BUNDLES,
	DATASETS_ID,
	MODELS_DIGEST,
	ORG_FILES_ID,
	SKILLS_DIGEST,
} from "./fixtures/mounts.ts";
export type { ComputeFixtureOptions } from "./fixtures/options.ts";
export { PROXY } from "./fixtures/proxy.ts";
export {
	ALPINE_WORKER,
	API_SERVER,
	BROWSER_AGENT,
	DEBIAN_CI,
	DEV_STACK,
	EVAL_RUNNER,
	NEW_ONE,
	PERSONAL_BOX,
	PERSONAL_OLD,
	RENDER,
	SANDBOXES,
	SCRATCH,
} from "./fixtures/sandbox-samples.ts";
export { SAVED, SAVED_HOSTS } from "./fixtures/snapshots.ts";
export { createComputeFixtures } from "./fixtures/source.ts";
export { STICKY_DISKS } from "./fixtures/sticky-disks.ts";
export { TELEMETRY } from "./fixtures/telemetry.ts";
export { FIXTURE_NOW } from "./fixtures/time.ts";
export { usageSeries } from "./fixtures/usage.ts";
export { DELIVERIES, WEBHOOKS } from "./fixtures/webhooks.ts";
