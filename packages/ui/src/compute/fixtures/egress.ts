// What sandboxes sent out: their logs, one by one and as the account's, and the grants each has of its own.

import { MINUTE } from "../../primitives/format.ts";
import type {
	EgressEntry,
	EgressGrant,
	EgressLogPage,
	EgressSource,
	ReadNewerEgress,
	Sandbox,
	SandboxEgress,
} from "../compute-model.ts";
import { type EgressLogFilters, egressShown } from "../egress/egress-filters.ts";
import { environmentsOf, requireGrants, variableNames, winners } from "./environments.ts";
import type { ComputeFixtureOptions } from "./options.ts";
import { DEV_STACK, EVAL_RUNNER, SCRATCH } from "./sandbox-samples.ts";
import { type FixtureState, find } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

const egressEntry = (
	id: string,
	ago: number,
	fields: Omit<EgressEntry, "id" | "at" | "port" | "swapped" | "inspected" | "bytesUp" | "bytesDown"> &
		Partial<Pick<EgressEntry, "port" | "swapped" | "inspected" | "bytesUp" | "bytesDown">>,
): EgressEntry => ({
	id,
	at: FIXTURE_NOW - ago,
	port: 443,
	swapped: [],
	inspected: false,
	bytesUp: 0,
	bytesDown: 0,
	...fields,
});

/** dev-stack's recent egress: swaps, a tunnel, a placeholder sent to the wrong host and two refusals. */
export const EGRESS_LOG: readonly EgressEntry[] = [
	egressEntry("egr_9", 3_000, {
		method: "GET",
		host: "api.github.com",
		path: "/user",
		decision: "allowed",
		swapped: ["GH_TOKEN"],
		inspected: true,
		status: 200,
		bytesUp: 412,
		bytesDown: 1_380,
	}),
	egressEntry("egr_8", 8_000, {
		method: "POST",
		host: "webhook.site",
		path: "/3f9a1c",
		decision: "denied",
		reason: "GH_TOKEN's placeholder was sent to webhook.site, which it isn't bound to. Kantel didn't swap it.",
		code: "placeholder-unbound",
		variable: "GH_TOKEN",
		inspected: true,
		status: 403,
		bytesUp: 220,
	}),
	egressEntry("egr_7", 14_000, {
		method: "DELETE",
		host: "api.github.com",
		path: "/repos/lleverage-ai/kantel/branches/old",
		decision: "denied",
		code: "denied",
		reason: "Denied by the environment's grant.",
		rule: "deny DELETE api.github.com /repos/*",
		inspected: true,
		status: 403,
		bytesUp: 380,
	}),
	egressEntry("egr_6", 40_000, {
		method: "POST",
		host: "api.openai.com",
		path: "/v1/responses",
		decision: "allowed",
		swapped: ["OPENAI_API_KEY"],
		inspected: true,
		status: 200,
		bytesUp: 2_904,
		bytesDown: 18_220,
	}),
	egressEntry("egr_5", 55_000, {
		method: "CONNECT",
		host: "pypi.org",
		decision: "allowed",
		bytesUp: 1_840,
		bytesDown: 92_610,
	}),
	egressEntry("egr_4", 70_000, {
		method: "CONNECT",
		host: "collect.example-tracker.io",
		decision: "denied",
		code: "denied",
		reason: "Denied by the environment's grant.",
		rule: "deny *.example-tracker.io",
	}),
	egressEntry("egr_3", 2 * MINUTE, {
		method: "GET",
		host: "registry.npmjs.org",
		path: "/@lleverage-ai%2fagent-sdk",
		decision: "allowed",
		swapped: ["NPM_TOKEN"],
		inspected: true,
		status: 200,
		bytesUp: 380,
		bytesDown: 24_100,
	}),
	egressEntry("egr_2", 3 * MINUTE, {
		method: "GET",
		host: "api.github.com",
		path: "/repos/lleverage-ai/kantel/pulls",
		decision: "allowed",
		inspected: true,
		status: 200,
		bytesUp: 300,
		bytesDown: 41_280,
	}),
	egressEntry("egr_1", 4 * MINUTE, {
		method: "GET",
		host: "169.254.169.254",
		port: 80,
		path: "/latest/meta-data/",
		decision: "denied",
		reason: "169.254.169.254 isn't on the public internet.",
		status: 403,
	}),
];

/** scratch's: an isolate with no environment, so only the account's rules decide. */
export const SCRATCH_EGRESS_LOG: readonly EgressEntry[] = [
	egressEntry("egr_s3", 20_000, {
		method: "CONNECT",
		host: "registry.npmjs.org",
		decision: "allowed",
		bytesUp: 2_210,
		bytesDown: 418_400,
	}),
	egressEntry("egr_s2", 31_000, {
		method: "CONNECT",
		host: "example-tracker.io",
		decision: "denied",
		// As the host records it: every refusal by the rules is `denied`, and one for want of a rule says so.
		code: "denied",
		noRule: true,
		reason: "example-tracker.io isn't on the account's allow list.",
	}),
	egressEntry("egr_s1", 5 * MINUTE, {
		method: "CONNECT",
		host: "pypi.org",
		decision: "allowed",
		bytesUp: 1_120,
		bytesDown: 61_900,
	}),
];

/** eval-runner-12's, before its machine stopped answering: its Anthropic key swapped in. */
export const EVAL_EGRESS_LOG: readonly EgressEntry[] = [
	egressEntry("egr_e1", 12 * MINUTE, {
		method: "POST",
		host: "api.anthropic.com",
		path: "/v1/messages",
		decision: "allowed",
		swapped: ["ANTHROPIC_API_KEY"],
		inspected: true,
		status: 200,
		bytesUp: 8_400,
		bytesDown: 3_120,
	}),
];

/** Each sandbox's log; the others haven't sent anything. */
const EGRESS_LOGS: Readonly<Record<string, readonly EgressEntry[]>> = {
	[DEV_STACK.id]: EGRESS_LOG,
	[SCRATCH.id]: SCRATCH_EGRESS_LOG,
	[EVAL_RUNNER.id]: EVAL_EGRESS_LOG,
};

/** Placeholders as each of the environment's sandboxes has them: sample text, not real ones. */
const placeholderOf = (sandboxId: string, name: string): string => {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
	let seed = 0;
	for (const char of `${sandboxId}/${name}`) seed = (seed * 31 + char.charCodeAt(0)) % 1_000_003;
	return `kph_${Array.from({ length: 4 }, (_, at) => alphabet[(seed * (at + 7)) % alphabet.length]).join("")}`;
};

/** The grants a source's sandboxes start with: dev-stack's one. */
export const seedSandboxGrants = (options: ComputeFixtureOptions): Map<string, readonly EgressGrant[]> =>
	new Map(
		options.empty === true
			? []
			: [[DEV_STACK.id, [{ id: "grt_dev_pypi", action: "allow", host: "pypi.org", methods: [], paths: [] }]]],
	);

export function createEgressFixtures(state: FixtureState): EgressSource {
	const { options, sandboxes, sandboxGrants, gate, now, moved } = state;
	const egressOf = (sandboxId: string): SandboxEgress => {
		const box = find(sandboxes, sandboxId, "sandbox");
		const envs = environmentsOf(state, box);
		const won = winners(envs, variableNames);
		return {
			sandboxId: box.id,
			sandboxName: box.name,
			accountId: box.accountId,
			environments: envs.map((env) => ({ id: env.id, name: env.name })),
			// The protected one of each name, from the environment that wins it.
			protectedVariables: [...won].flatMap(([name, env]) => {
				const variable = env.variables.find((each) => each.name === name);
				return variable?.protected === true
					? [
							{
								name,
								placeholderPrefix: placeholderOf(box.id, name),
								bindings: variable.bindings,
								environmentId: env.id,
							},
						]
					: [];
			}),
			environmentGrants: envs.flatMap((env) => env.grants),
			grants: sandboxGrants.get(box.id) ?? [],
		};
	};
	const egressEntriesOf = (box: Sandbox): readonly EgressEntry[] =>
		(EGRESS_LOGS[box.id] ?? []).map((entry) => moved(entry, ["at"]));
	let arrived = 0;
	/** What has come since: nothing, but in a `busy` log another request from dev-stack each time. */
	const newerEgress = (sandboxId?: string): ReadNewerEgress => {
		const read: ReadNewerEgress = () =>
			gate(() => {
				if (options.egress !== "busy") return { items: [], newer: read };
				arrived += 1;
				const [sample] = [...EGRESS_LOG].slice(arrived % EGRESS_LOG.length);
				const box = sandboxes.get(sandboxId ?? DEV_STACK.id);
				return {
					items:
						sample === undefined || box === undefined
							? []
							: [{ ...sample, id: `egr_new_${arrived}`, at: now(), sandboxId: box.id, sandboxName: box.name }],
					newer: read,
				};
			});
		return read;
	};
	const egressLogOf = (accountId: string, filters: EgressLogFilters): EgressLogPage => {
		const { sandbox } = filters;
		const boxes = [...sandboxes.values()].filter(
			(box) => box.accountId === accountId && (sandbox === "" || box.id === sandbox),
		);
		const all = boxes
			.flatMap((box) => egressEntriesOf(box).map((entry) => ({ ...entry, sandboxId: box.id, sandboxName: box.name })))
			.sort((a, b) => b.at - a.at);
		if (options.egress === "older-kantel") {
			if (sandbox !== "") return { items: all };
			return { items: all.filter((entry) => entry.sandboxId !== SCRATCH.id), whole: true, unread: [SCRATCH.name] };
		}
		if (options.egress !== "long") {
			if (sandbox === "") return { items: all, whole: true, newer: newerEgress() };
			return { items: all.filter((entry) => egressShown(entry, filters)), newer: newerEgress(sandbox) };
		}
		// The same requests over and over, further back each time, eight to a page.
		const pageFrom = (from: number): EgressLogPage => {
			const items = Array.from({ length: 8 }, (_, n) => from + n).flatMap((n) => {
				const sample = all[n % all.length];
				return sample === undefined ? [] : [{ ...sample, id: `${sample.id}_${n}`, at: sample.at - n * 7 * MINUTE }];
			});
			return {
				items: items.filter((entry) => egressShown(entry, filters)),
				...(from < 40 && all.length > 0 ? { more: () => gate(() => pageFrom(from + 8)) } : {}),
				...(from === 0 ? { newer: newerEgress(sandbox === "" ? undefined : sandbox) } : {}),
			};
		};
		return pageFrom(0);
	};
	return {
		get: (sandboxId) => gate(() => egressOf(sandboxId)),
		log: (accountId, filters) => gate(() => egressLogOf(accountId, filters)),
		setGrants: (sandboxId, grants, expected) =>
			gate(() => {
				find(sandboxes, sandboxId, "sandbox");
				requireGrants(expected, sandboxGrants.get(sandboxId) ?? [], "The sandbox's grants");
				sandboxGrants.set(sandboxId, grants);
				return egressOf(sandboxId);
			}),
	};
}
