// What sandboxes sent out: their logs, one by one and as the account's, and the grants each has of its own.

import { MINUTE } from "../../primitives/format.ts";
import type { EgressEntry } from "../compute-model.ts";
import { DEV_STACK, EVAL_RUNNER, SCRATCH } from "./sandbox-samples.ts";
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
		// As the host records it: every refusal by the rules is `denied`, its reason saying which.
		code: "denied",
		reason: "example-tracker.io isn't on the proxy settings' allow list.",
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
export const EGRESS_LOGS: Readonly<Record<string, readonly EgressEntry[]>> = {
	[DEV_STACK.id]: EGRESS_LOG,
	[SCRATCH.id]: SCRATCH_EGRESS_LOG,
	[EVAL_RUNNER.id]: EVAL_EGRESS_LOG,
};

/** Placeholders as each of the environment's sandboxes has them: sample text, not real ones. */
export const placeholderOf = (sandboxId: string, name: string): string => {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
	let seed = 0;
	for (const char of `${sandboxId}/${name}`) seed = (seed * 31 + char.charCodeAt(0)) % 1_000_003;
	return `kph_${Array.from({ length: 4 }, (_, at) => alphabet[(seed * (at + 7)) % alphabet.length]).join("")}`;
};
