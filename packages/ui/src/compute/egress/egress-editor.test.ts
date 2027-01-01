import { describe, expect, it, vi } from "vitest";
import type { ComputeSource, EgressGrant, ProxySettings, ProxySettingsChange } from "../compute-model.ts";
import { createComputeFixtures, DEV_STACK, LLEVERAGE } from "../fixtures.ts";
import { EgressEditor } from "./egress-editor.ts";
import { type EgressOverview, type RuleScope, rulesOf } from "./egress-overview.ts";
import { accountHostProblem, hostProblem } from "./egress-rules.ts";

const BACKEND: RuleScope = { kind: "environment", id: "env_backend", name: "backend-dev" };

/** A promise the test settles. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

/** What an editor has, once all of it is read. */
function has(editor: EgressEditor): Required<EgressOverview> {
	const { proxy, environments, sandboxes } = editor.current;
	if (proxy === undefined || environments === undefined || sandboxes === undefined) throw new Error("Not all read");
	return { proxy, environments, sandboxes };
}

/**
 * Sample data, with a hold on environment grant writes, a count of reads, and a write someone else makes once, just
 * before the next proxy write.
 */
function harness() {
	const source = createComputeFixtures();
	const sent: (readonly EgressGrant[])[] = [];
	/** Each proxy change, without its `expected`. */
	const proxyChanges: ProxySettingsChange[] = [];
	/** Each proxy change's `expected`. */
	const proxyExpected: (ProxySettings | undefined)[] = [];
	let meanwhile: (() => Promise<unknown>) | undefined;
	let hold: Promise<void> | undefined;
	let reads = 0;
	const counted =
		<A extends readonly unknown[], T>(read: (...args: A) => Promise<T>) =>
		(...args: A): Promise<T> => {
			reads += 1;
			return read(...args);
		};
	const wrapped: ComputeSource = {
		...source,
		environments: {
			...source.environments,
			list: counted(source.environments.list),
			get: counted(source.environments.get),
			setGrants: async (id, grants, expected) => {
				sent.push(grants);
				if (hold !== undefined) await hold;
				return source.environments.setGrants(id, grants, expected);
			},
		},
		sandboxes: { ...source.sandboxes, list: counted(source.sandboxes.list) },
		egress: { ...source.egress, get: counted(source.egress.get), log: counted(source.egress.log) },
		proxy: {
			get: counted(source.proxy.get),
			update: async (accountId, change) => {
				const { expected, ...rest } = change;
				proxyChanges.push(rest);
				proxyExpected.push(expected);
				const other = meanwhile;
				meanwhile = undefined;
				if (other !== undefined) await other();
				return source.proxy.update(accountId, change);
			},
		},
	};
	const published: EgressOverview[] = [];
	const make = async () => {
		const editor = new EgressEditor({
			source: wrapped,
			accountId: LLEVERAGE.id,
			publish: (overview) => published.push(overview),
		});
		await editor.read();
		return editor;
	};
	return {
		make,
		wrapped,
		reads: () => reads,
		sent,
		source,
		proxyChanges,
		proxyExpected,
		published,
		meanwhile: (other: () => Promise<unknown>) => {
			meanwhile = other;
		},
		holdWrites: () => {
			const gate = deferred();
			hold = gate.promise;
			return () => {
				hold = undefined;
				gate.resolve();
			};
		},
	};
}

const backendGrants = (overview: EgressOverview) =>
	overview.environments?.find((env) => env.id === "env_backend")?.grants.map((grant) => grant.id) ?? [];

const backendRule = (overview: EgressOverview, grantId: string) => {
	const rule = rulesOf(overview).find((each) => each.grant?.id === grantId);
	if (rule === undefined) throw new Error(`No rule for ${grantId}`);
	return rule;
};

describe("the Egress page's changes", () => {
	it("runs one at a time: a second change while one is saving writes nothing", async () => {
		const h = harness();
		const editor = await h.make();
		const release = h.holdWrites();
		const removing = editor.removeRule(backendRule(editor.current, "grt_gh"));
		expect(editor.running).toBe(backendRule(editor.current, "grt_gh").key);
		const adding = await editor.addRule({ action: "allow", host: "pypi.org", methods: [], paths: [], scope: BACKEND });
		expect(adding).toEqual({ status: "busy" });
		expect(h.sent).toHaveLength(1);
		release();
		expect(await removing).toEqual({ status: "saved" });
		expect(editor.running).toBeUndefined();

		// Then the addition is written from the list without the removed grant: both changes stand.
		expect(await editor.addRule({ action: "allow", host: "pypi.org", methods: [], paths: [], scope: BACKEND })).toEqual(
			{ status: "saved" },
		);
		const grants = has(editor).environments.find((env) => env.id === "env_backend")?.grants ?? [];
		expect(grants.map((grant) => grant.host)).toEqual([
			"api.github.com",
			"registry.npmjs.org",
			"*.example-tracker.io",
			"pypi.org",
		]);
		expect(grants.some((grant) => grant.id === "grt_gh")).toBe(false);
	});

	it("reads nothing again for a change: the page has what its write answered", async () => {
		const h = harness();
		const editor = await h.make();
		const read = h.reads();
		await editor.removeRule(backendRule(editor.current, "grt_gh"));
		expect(backendGrants(editor.current)).toEqual(["grt_gh_delete", "grt_npm", "grt_tracker"]);
		expect(h.published.at(-1)).toBe(editor.current);
		const scope: RuleScope = { kind: "sandbox", id: DEV_STACK.id, name: DEV_STACK.name };
		await editor.addRule({ action: "allow", host: "crates.io", methods: [], paths: [], scope });
		await editor.addRule({ action: "deny", host: "*.ru", methods: [], paths: [], scope: { kind: "account" } });
		await editor.updateProxy("enabled", { enabled: false });
		expect(h.reads()).toBe(read);
		// Every rule on the page is as Kantel has it.
		const fresh = await h.make();
		const texts = (each: EgressEditor) =>
			rulesOf(each.current).map((rule) => `${rule.key} ${rule.action} ${rule.host}`);
		expect(texts(editor)).toEqual(texts(fresh));
		expect(has(editor).proxy.enabled).toBe(false);
	});

	it("keeps what was written while the settings were being read, whichever answers first", async () => {
		const h = harness();
		const before = await h.make();
		// A read that began before any of the writes, and answers after them all.
		const gate = deferred();
		const late =
			<A extends readonly unknown[], T>(read: (...args: A) => Promise<T>) =>
			async (...args: A) => {
				const answer = await read(...args);
				await gate.promise;
				return answer;
			};
		const editor = new EgressEditor({
			source: {
				...h.source,
				proxy: { ...h.source.proxy, get: late(h.source.proxy.get) },
				environments: { ...h.source.environments, list: late(h.source.environments.list) },
				sandboxes: { ...h.source.sandboxes, list: late(h.source.sandboxes.list) },
			},
			accountId: LLEVERAGE.id,
			// What the last visit read: a change needs no more.
			initial: before.current,
			publish: () => {},
		});
		const reading = editor.read();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(editor.proxyRead).toBe(false);
		await editor.removeRule(backendRule(editor.current, "grt_gh"));
		const scope: RuleScope = { kind: "sandbox", id: DEV_STACK.id, name: DEV_STACK.name };
		await editor.addRule({ action: "allow", host: "crates.io", methods: [], paths: [], scope });
		await editor.updateProxy("policy", { policy: "open" });
		const written = has(editor);
		gate.resolve();
		await reading;
		expect(editor.proxyRead).toBe(true);
		expect(has(editor).proxy).toEqual(written.proxy);
		expect(has(editor).proxy.policy).toBe("open");
		expect(backendGrants(editor.current)).not.toContain("grt_gh");
		const devStack = has(editor).sandboxes.find((box) => box.id === DEV_STACK.id);
		expect(devStack?.grants?.map((grant) => grant.host)).toEqual(["pypi.org", "crates.io"]);
		// A read that begins after them has the last word again.
		await h.source.proxy.update(LLEVERAGE.id, { policy: "closed" });
		await editor.read();
		expect(has(editor).proxy.policy).toBe("closed");
	});

	it("keeps a part that is read while a change is being written", async () => {
		const h = harness();
		const others = deferred();
		const writing = deferred();
		h.meanwhile(() => writing.promise);
		const editor = new EgressEditor({
			source: {
				...h.wrapped,
				environments: {
					...h.source.environments,
					list: (id) => others.promise.then(() => h.source.environments.list(id)),
				},
				sandboxes: { ...h.source.sandboxes, list: (id) => others.promise.then(() => h.source.sandboxes.list(id)) },
			},
			accountId: LLEVERAGE.id,
			publish: () => {},
		});
		const reading = editor.read();
		await vi.waitFor(() => expect(editor.proxyRead).toBe(true));
		const adding = editor.addRule({ action: "deny", host: "*.ru", methods: [], paths: [], scope: { kind: "account" } });
		await vi.waitFor(() => expect(h.proxyChanges).toHaveLength(1));
		others.resolve();
		await reading;
		writing.resolve();
		expect(await adding).toEqual({ status: "saved" });
		expect(has(editor).environments.length).toBeGreaterThan(0);
		expect(has(editor).sandboxes.length).toBeGreaterThan(0);
		expect(rulesOf(editor.current).some((rule) => rule.host === "*.ru")).toBe(true);
	});

	it("shows each part as it is read, and the rest though one can't be", async () => {
		const source = createComputeFixtures();
		const published: EgressOverview[] = [];
		const editor = new EgressEditor({
			source: { ...source, sandboxes: { ...source.sandboxes, list: () => Promise.reject(new Error("down")) } },
			accountId: LLEVERAGE.id,
			publish: (overview) => published.push(overview),
		});
		await expect(editor.read()).rejects.toThrow("down");
		expect(editor.current.proxy).toBeDefined();
		expect(editor.current.sandboxes).toBeUndefined();
		expect(published.length).toBeGreaterThan(0);
	});

	it("adds an account's rule someone else removed since it was read", async () => {
		const h = harness();
		const mine = await h.make();
		const [first, ...rest] = has(mine).proxy.allow;
		if (first === undefined) throw new Error("No host allowed for every sandbox");
		await h.source.proxy.update(LLEVERAGE.id, { allow: rest });
		await mine.addRule({ action: "allow", host: first, methods: [], paths: [], scope: { kind: "account" } });
		expect(has(mine).proxy.allow).toEqual([...rest, first]);
	});

	it("leaves the snapshot as it was when a write fails", async () => {
		const h = harness();
		const editor = await h.make();
		const before = editor.current;
		const failing = new EgressEditor({
			source: {
				...createComputeFixtures(),
				environments: {
					...createComputeFixtures().environments,
					setGrants: () => Promise.reject(new Error("No.")),
				},
			},
			accountId: LLEVERAGE.id,
			initial: before,
			publish: () => {},
		});
		await expect(failing.removeRule(backendRule(before, "grt_gh"))).rejects.toThrow("No.");
		expect(failing.current).toBe(before);
		expect(failing.running).toBeUndefined();
	});

	it("chooses Allowed domains with its first host in one write, from Nothing", async () => {
		const h = harness();
		const editor = await h.make();
		await editor.updateProxy("policy", { policy: "closed" });
		expect(has(editor).proxy).toMatchObject({ policy: "closed", allow: [] });

		h.proxyChanges.length = 0;
		await editor.choosePolicy("allowlist", "pypi.org");
		expect(h.proxyChanges).toEqual([{ policy: "allowlist", allow: ["pypi.org"] }]);
		expect(has(editor).proxy).toMatchObject({ policy: "allowlist", allow: ["pypi.org"] });
	});

	it("makes a rule allowing a host for every sandbox while closed Allowed domains, in one write", async () => {
		const h = harness();
		const editor = await h.make();
		await editor.updateProxy("policy", { policy: "closed" });
		h.proxyChanges.length = 0;
		await editor.addRule({ action: "allow", host: "1.1.1.1", methods: [], paths: [], scope: { kind: "account" } });
		expect(h.proxyChanges).toEqual([{ policy: "allowlist", allow: ["1.1.1.1"] }]);
		expect(has(editor).proxy).toMatchObject({ policy: "allowlist", allow: ["1.1.1.1"] });
	});

	it("reads Allowed domains with no host as Nothing, as Kantel's API does", async () => {
		const editor = await harness().make();
		for (const rule of rulesOf(editor.current).filter(
			(each) => each.scope.kind === "account" && each.action === "allow",
		)) {
			await editor.removeRule(rule);
		}
		expect(has(editor).proxy).toMatchObject({ policy: "closed", allow: [] });
	});

	it("shows the policy the write answered with, not the one asked for", async () => {
		const source = createComputeFixtures();
		// As Kantel's API reads it with no host allowed for every sandbox.
		const asApi = (next: ProxySettings): ProxySettings =>
			next.allow.length === 0 && next.policy === "allowlist" ? { ...next, policy: "closed" } : next;
		const editor = new EgressEditor({
			source: {
				...source,
				proxy: {
					get: async (accountId) => asApi(await source.proxy.get(accountId)),
					update: async (accountId, change) => asApi(await source.proxy.update(accountId, change)),
				},
			},
			accountId: LLEVERAGE.id,
			publish: () => {},
		});
		await editor.read();
		expect((await editor.updateProxy("allow", { allow: [] })).status).toBe("saved");
		expect(has(editor).proxy.policy).toBe("closed");
	});
});

describe("changes made somewhere else meanwhile", () => {
	it("keeps an environment's grants another page changed: the stale write is refused and made again", async () => {
		const h = harness();
		const mine = await h.make();
		const theirs = await h.make();
		expect((await theirs.removeRule(backendRule(theirs.current, "grt_gh"))).status).toBe("saved");

		// Mine still has grt_gh, but its addition doesn't bring it back.
		expect(backendGrants(mine.current)).toContain("grt_gh");
		const added = await mine.addRule({ action: "allow", host: "pypi.org", methods: [], paths: [], scope: BACKEND });
		expect(added.status).toBe("saved");
		const hosts = has(mine)
			.environments.find((env) => env.id === "env_backend")
			?.grants.map((g) => g.host);
		expect(hosts).toEqual(["api.github.com", "registry.npmjs.org", "*.example-tracker.io", "pypi.org"]);
		expect(backendGrants(mine.current)).not.toContain("grt_gh");
		expect(h.sent).toHaveLength(3);
	});

	it("doesn't restore a sandbox grant another page removed", async () => {
		const h = harness();
		const mine = await h.make();
		const theirs = await h.make();
		const pypi = (editor: EgressEditor) => {
			const rule = rulesOf(editor.current).find((each) => each.grant?.id === "grt_dev_pypi");
			if (rule === undefined) throw new Error("No grt_dev_pypi");
			return rule;
		};
		expect((await theirs.removeRule(pypi(theirs))).status).toBe("saved");
		const scope: RuleScope = { kind: "sandbox", id: DEV_STACK.id, name: DEV_STACK.name };
		expect((await mine.addRule({ action: "allow", host: "crates.io", methods: [], paths: [], scope })).status).toBe(
			"saved",
		);
		const devStack = has(mine).sandboxes.find((box) => box.id === DEV_STACK.id);
		expect(devStack?.grants?.map((grant) => grant.host)).toEqual(["crates.io"]);
	});

	it("keeps an account rule another page added: the list is changed as read just before writing", async () => {
		const h = harness();
		const mine = await h.make();
		const theirs = await h.make();
		const every: RuleScope = { kind: "account" };
		const denyBefore = has(mine).proxy.deny;
		await theirs.addRule({ action: "deny", host: "*.ru", methods: [], paths: [], scope: every });
		await mine.addRule({ action: "deny", host: "registry", methods: [], paths: [], scope: every });
		expect(has(mine).proxy.deny).toEqual([...denyBefore, "*.ru", "registry"]);
	});

	it("keeps an account rule added between its read and its write: the stale write is refused and made again", async () => {
		const h = harness();
		const mine = await h.make();
		const every: RuleScope = { kind: "account" };
		const denyBefore = has(mine).proxy.deny;
		h.meanwhile(async () => {
			const theirs = await h.source.proxy.get(LLEVERAGE.id);
			await h.source.proxy.update(LLEVERAGE.id, { deny: [...theirs.deny, "*.ru"] });
		});
		expect(
			(await mine.addRule({ action: "deny", host: "registry", methods: [], paths: [], scope: every })).status,
		).toBe("saved");
		expect(has(mine).proxy.deny).toEqual([...denyBefore, "*.ru", "registry"]);
		// The first write was made from the read before *.ru, and refused; the second from the read after it.
		expect(h.proxyChanges).toEqual([
			{ deny: [...denyBefore, "registry"] },
			{ deny: [...denyBefore, "*.ru", "registry"] },
		]);
		expect(h.proxyExpected.map((read) => read?.deny)).toEqual([denyBefore, [...denyBefore, "*.ru"]]);
	});

	it("doesn't bring back an account rule removed between its read and its write", async () => {
		const h = harness();
		const mine = await h.make();
		const every: RuleScope = { kind: "account" };
		const [first, ...rest] = has(mine).proxy.allow;
		if (first === undefined) throw new Error("No host allowed for every sandbox");
		h.meanwhile(() => h.source.proxy.update(LLEVERAGE.id, { allow: rest }));
		await mine.addRule({ action: "allow", host: "crates.io", methods: [], paths: [], scope: every });
		expect(has(mine).proxy.allow).toEqual([...rest, "crates.io"]);
	});

	it("gives up after three refusals, with the conflict, and writes nothing", async () => {
		const h = harness();
		const mine = await h.make();
		const every: RuleScope = { kind: "account" };
		const before = await h.source.proxy.get(LLEVERAGE.id);
		let n = 0;
		const another = async () => {
			n += 1;
			const theirs = await h.source.proxy.get(LLEVERAGE.id);
			await h.source.proxy.update(LLEVERAGE.id, { deny: [...theirs.deny, `x${n}.example`] });
			if (n < 3) h.meanwhile(another);
		};
		h.meanwhile(another);
		await expect(
			mine.addRule({ action: "deny", host: "registry", methods: [], paths: [], scope: every }),
		).rejects.toMatchObject({ code: "conflict" });
		expect((await h.source.proxy.get(LLEVERAGE.id)).deny).toEqual([
			...before.deny,
			"x1.example",
			"x2.example",
			"x3.example",
		]);
	});
});

describe("hosts for the account's lists", () => {
	it("takes an IPv4 address there, and only there", () => {
		expect(accountHostProblem("1.1.1.1")).toBeUndefined();
		expect(accountHostProblem("203.0.113.9")).toBeUndefined();
		expect(accountHostProblem("api.github.com")).toBeUndefined();
		expect(accountHostProblem("*.example.com")).toBeUndefined();
		expect(accountHostProblem("https://1.1.1.1")).toBeDefined();
		expect(accountHostProblem("1.1.1.1/32")).toBeDefined();
		expect(accountHostProblem("256.1.1.1")).toBeDefined();
		// Grants and bindings keep names only.
		expect(hostProblem("1.1.1.1")).toBeDefined();
	});

	it("takes one label and a top-level wildcard there, as the old list editor did", () => {
		expect(accountHostProblem("*.ru")).toBeUndefined();
		expect(accountHostProblem("*.internal")).toBeUndefined();
		expect(accountHostProblem("registry")).toBeUndefined();
		expect(accountHostProblem("registry:5000")).toBeDefined();
		expect(accountHostProblem("*")).toBeDefined();
		expect(accountHostProblem("bad_host")).toBeDefined();
		expect(accountHostProblem("1.2.3")).toBeDefined();
		// Grants and bindings still want a dotted name.
		expect(hostProblem("*.ru")).toBeDefined();
		expect(hostProblem("registry")).toBeDefined();
	});
});
