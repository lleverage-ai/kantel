// The whole compute API over the samples, in memory: the state its parts share, made once, and each subject's fake of it.

import type { ComputeSource } from "../compute-model.ts";
import { DEFAULT_SANDBOX_SHAPES } from "../compute-model.ts";
import { createRunnerFixtures } from "../runners/runner-fixtures.ts";
import { createTemplateFixtures } from "../templates/template-fixtures.ts";
import { createAccountFixtures, EVALS, LLEVERAGE, PERSONAL } from "./accounts.ts";
import { createBillingFixtures } from "./billing.ts";
import { createDeviceFixtures } from "./devices.ts";
import { createEgressFixtures, seedSandboxGrants } from "./egress.ts";
import { createEnvironmentFixtures, seedEnvironments, seedPendingEnvironments } from "./environments.ts";
import { createHostFixtures, seedHosts } from "./hosts.ts";
import { createImageFixtures } from "./images.ts";
import { createKeyFixtures, createPersonalTokenFixtures } from "./keys.ts";
import { createMountFixtures } from "./mounts.ts";
import type { ComputeFixtureOptions } from "./options.ts";
import { poolView, seedPools } from "./pools.ts";
import { createProxyFixtures } from "./proxy.ts";
import { seedSandboxes } from "./sandbox-samples.ts";
import { createSandboxFixtures } from "./sandboxes.ts";
import { createSnapshotFixtures, seedHistory, seedSaved } from "./snapshots.ts";
import { createFixtureAnswers, createFixtureClock, type FixtureState } from "./state.ts";
import { createStickyDiskFixtures } from "./sticky-disks.ts";
import { createTelemetryFixtures } from "./telemetry.ts";
import { FIXTURE_NOW } from "./time.ts";
import { createWebhookFixtures } from "./webhooks.ts";

function createFixtureState(options: ComputeFixtureOptions): FixtureState {
	const clock = createFixtureClock(options);
	const accounts = [PERSONAL, LLEVERAGE, EVALS];
	const sandboxes = seedSandboxes(options, clock);
	return {
		...clock,
		...createFixtureAnswers(options),
		options,
		hosting: options.hosting ?? "self-hosted",
		accounts,
		planOf: new Map(accounts.map((account) => [account.id, account.planId ?? "plan_starter"])),
		sandboxes,
		history: seedHistory(sandboxes),
		saved: seedSaved(options, clock),
		environments: seedEnvironments(options, clock),
		pendingEnvironments: seedPendingEnvironments(options),
		sandboxGrants: seedSandboxGrants(options),
		hosts: seedHosts(options, clock),
		pools: seedPools(options, clock),
	};
}

/** In-memory sample data behind every page of the compute console. */
export function createComputeFixtures(options: ComputeFixtureOptions = {}): ComputeSource {
	const state = createFixtureState(options);
	const { hosting, pools, gate, at, now } = state;
	const empty = options.empty === true;
	const templates =
		options.templates === true
			? createTemplateFixtures({ now: at(FIXTURE_NOW), clock: now, empty, gate, accountId: LLEVERAGE.id })
			: undefined;
	return {
		hosting,
		domain: "kantel.example.com",
		accounts: createAccountFixtures(state),
		sandboxes: createSandboxFixtures(state, templates),
		snapshots: createSnapshotFixtures(state),
		personalTokens: createPersonalTokenFixtures(state),
		keys: createKeyFixtures(state),
		proxy: createProxyFixtures(state),
		...(templates === undefined ? {} : { templates }),
		environments: createEnvironmentFixtures(state),
		egress: createEgressFixtures(state),
		webhooks: createWebhookFixtures(state),
		telemetry: createTelemetryFixtures(state),
		...(options.noMounts === true ? {} : { mounts: createMountFixtures(state) }),
		...(options.noStickyDisks === true ? {} : { stickyDisks: createStickyDiskFixtures(state) }),
		...(options.runners === undefined
			? {}
			: {
					runners: createRunnerFixtures({
						scenario: options.runners,
						empty,
						now,
						accountId: LLEVERAGE.id,
						gate,
						pools: () => [...pools.values()].map((pool) => poolView(state, pool)),
						// The sample's, and the one its runners are made from.
						templates: async () => [
							...((await templates?.list(LLEVERAGE.id)) ?? []),
							{ id: "tpl_runner", name: "github-runner" },
						],
						shapes: () => DEFAULT_SANDBOX_SHAPES,
					}),
				}),
		...(options.notSuperAdmin === true ? {} : { hosts: createHostFixtures(state), images: createImageFixtures(state) }),
		devices: createDeviceFixtures(state),
		...(hosting === "hosted" ? { billing: createBillingFixtures(state) } : {}),
	};
}
