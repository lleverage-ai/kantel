import { describe, expect, it } from "vitest";
import { createComputeFixtures, DEV_STACK, LLEVERAGE } from "../fixtures.ts";
import { EgressEditor } from "./egress-editor.ts";
import {
	denialFixes,
	type EgressOverview,
	type LoggedEntry,
	methodsAndPaths,
	protectedVariablesOf,
	rulesOf,
} from "./egress-overview.ts";

async function read(): Promise<EgressOverview> {
	const editor = new EgressEditor({ source: createComputeFixtures(), accountId: LLEVERAGE.id, publish: () => {} });
	await editor.read();
	return editor.current;
}

describe("the account's egress", () => {
	it("puts every level's rules in one list, the account's first", async () => {
		const rules = rulesOf(await read());
		expect(rules.map((rule) => [rule.action, rule.host, rule.scope.kind === "account" ? "" : rule.scope.name])).toEqual(
			[
				["allow", "api.github.com", ""],
				["allow", "*.githubusercontent.com", ""],
				["allow", "registry.npmjs.org", ""],
				["allow", "pypi.org", ""],
				["allow", "*.pythonhosted.org", ""],
				["deny", "169.254.169.254", ""],
				["allow", "api.github.com", "backend-dev"],
				["deny", "api.github.com", "backend-dev"],
				["allow", "registry.npmjs.org", "backend-dev"],
				["deny", "*.example-tracker.io", "backend-dev"],
				["allow", "api.anthropic.com", "evals"],
				["allow", "github.com", "lleverage-github"],
				["allow", "pypi.org", "dev-stack"],
			],
		);
		expect(new Set(rules.map((rule) => rule.key)).size).toBe(rules.length);
	});

	it("allows nothing for every sandbox when the policy is closed", async () => {
		const overview = await read();
		if (overview.proxy === undefined) throw new Error("No proxy");
		const closed: EgressOverview = { ...overview, proxy: { ...overview.proxy, policy: "closed" } };
		expect(rulesOf(closed).filter((rule) => rule.scope.kind === "account" && rule.action === "allow")).toEqual([]);
	});

	it("lists the rules there are while the rest is read", async () => {
		const { proxy } = await read();
		expect(rulesOf({})).toEqual([]);
		expect(rulesOf(proxy === undefined ? {} : { proxy }).every((rule) => rule.scope.kind === "account")).toBe(true);
		expect(protectedVariablesOf({})).toEqual([]);
	});

	it("lists protected variables with their environment", async () => {
		const variables = protectedVariablesOf(await read());
		expect(variables.map((row) => `${row.environment.name}/${row.name}`)).toEqual([
			"backend-dev/GH_TOKEN",
			"backend-dev/NPM_TOKEN",
			"backend-dev/OPENAI_API_KEY",
			"evals/ANTHROPIC_API_KEY",
			"lleverage-github/GH_TOKEN",
		]);
	});
});

describe("a denial's fixes", () => {
	const base: LoggedEntry = {
		id: "e",
		at: 0,
		method: "POST",
		host: "webhook.site",
		port: 443,
		decision: "denied",
		swapped: [],
		inspected: true,
		bytesUp: 0,
		bytesDown: 0,
		sandboxId: DEV_STACK.id,
		sandboxName: DEV_STACK.name,
		environments: [{ id: "env_backend", name: "backend-dev" }],
	};
	const variables = [
		{ name: "GH_TOKEN", bindings: [], environment: { id: "env_backend", name: "backend-dev" } },
		{ name: "GH_TOKEN", bindings: [], environment: { id: "env_other", name: "other" } },
	];

	it("binds the variable whose placeholder it carried, in its environment", () => {
		const entry = { ...base, code: "placeholder-unbound", reason: "GH_TOKEN may not be sent to webhook.site" };
		expect(denialFixes(entry, variables)).toEqual([
			{ kind: "bind", variable: "GH_TOKEN", environment: { id: "env_backend", name: "backend-dev" } },
		]);
		// No name in the reason: the environment still.
		expect(denialFixes({ ...entry, reason: "placeholder-unbound" }, variables)).toEqual([
			{ kind: "bind", environment: { id: "env_backend", name: "backend-dev" } },
		]);
	});

	it("takes the whole name of the variable refused, from its field or an older host's words", () => {
		const environment = { id: "env_backend", name: "backend-dev" };
		const both = ["TOKEN", "GH_TOKEN"].map((name) => ({ name, bindings: [], environment }));
		const unbound = { ...base, code: "placeholder-unbound" };
		for (const list of [both, both.toReversed()]) {
			for (const variable of ["TOKEN", "GH_TOKEN"]) {
				const fix = [{ kind: "bind", variable, environment }];
				expect(denialFixes({ ...unbound, variable, reason: "A placeholder was refused." }, list)).toEqual(fix);
				// The host named like the other variable doesn't matter.
				const reason = `${variable} may not be sent to TOKEN.example, which isn't one of its destinations`;
				expect(denialFixes({ ...unbound, reason }, list)).toEqual(fix);
			}
		}
	});

	it("binds it in the environment that wins its name, of a sandbox's several", () => {
		const backend = { id: "env_backend", name: "backend-dev" };
		const other = { id: "env_other", name: "other" };
		const entry = {
			...base,
			environments: [backend, other],
			code: "placeholder-unbound",
			reason: "GH_TOKEN may not be sent to webhook.site",
		};
		// The later one has it, so its value is the one sent.
		expect(denialFixes(entry, variables)).toEqual([{ kind: "bind", variable: "GH_TOKEN", environment: other }]);
		// No name, and several: no saying which.
		expect(denialFixes({ ...entry, reason: "placeholder-unbound" }, variables)).toEqual([]);
	});

	it("allows a host no rule allows, as the host records it", () => {
		// apps/host/internal/egress: `Decide`'s reason, recorded with the code `denied`.
		const miss = { ...base, code: "denied", reason: "not on the account's allow list" };
		expect(denialFixes(miss, [])).toEqual([{ kind: "allow" }]);
		// Its words before it named the account's policy, from an older host.
		expect(denialFixes({ ...miss, reason: "not on the proxy settings' allow list" }, [])).toEqual([{ kind: "allow" }]);
		// Sample data with no code.
		expect(denialFixes({ ...base, reason: "webhook.site isn't on the proxy settings' allow list." }, [])).toEqual([
			{ kind: "allow" },
		]);
		expect(denialFixes(base, [])).toEqual([{ kind: "allow" }]);
		// Said in a field, whatever the words.
		expect(denialFixes({ ...miss, noRule: true, reason: "nothing lets it through" }, [])).toEqual([{ kind: "allow" }]);
	});

	it("offers no allow where an allow rule wouldn't help", () => {
		const denied = { ...base, code: "denied" };
		expect(
			denialFixes({ ...denied, reason: "denied by a grant (deny webhook.site)", rule: "deny webhook.site" }, []),
		).toEqual([]);
		// The account's deny list: deny wins over an allow.
		expect(denialFixes({ ...denied, reason: "denied by the account's deny list (webhook.site)" }, [])).toEqual([]);
		expect(denialFixes({ ...denied, reason: "denied by the proxy settings (webhook.site)" }, [])).toEqual([]);
		expect(denialFixes({ ...denied, reason: "this sandbox has no network" }, [])).toEqual([]);
		expect(denialFixes({ ...denied, host: "169.254.169.254", noRule: true }, [])).toEqual([]);
		expect(
			denialFixes({ ...denied, host: "169.254.169.254", reason: "not on the proxy settings' allow list" }, []),
		).toEqual([]);
		expect(denialFixes({ ...base, code: "protected-unavailable", reason: "can't be fetched right now" }, [])).toEqual(
			[],
		);
		expect(denialFixes({ ...base, decision: "allowed" }, [])).toEqual([]);
	});

	it("writes methods and paths as the table does", () => {
		expect(methodsAndPaths({ methods: [], paths: [] })).toBe("Any");
		expect(methodsAndPaths({ methods: ["DELETE"], paths: ["/repos/*"] })).toBe("DELETE /repos/*");
		expect(methodsAndPaths({ methods: [], paths: ["/v1/"] })).toBe("/v1/");
	});
});
