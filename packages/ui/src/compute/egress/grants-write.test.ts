import { describe, expect, it } from "vitest";
import type { EgressGrant } from "../compute-model.ts";
import { createComputeFixtures, SCRATCH } from "../fixtures.ts";
import { changeGrants, type GrantsChange, withoutGrant } from "./grants-write.ts";

const allow = (host: string): EgressGrant => ({ id: `grt_${host}`, action: "allow", host, methods: [], paths: [] });
const add =
	(host: string): GrantsChange =>
	(grants) => [...grants, allow(host)];

describe("a change to a list of grants", () => {
	it("keeps what someone else changed since the list was read", async () => {
		const { egress } = createComputeFixtures();
		const { grants: read } = await egress.get(SCRATCH.id);
		const save = (next: GrantsChange) =>
			changeGrants(
				read,
				next,
				() => egress.get(SCRATCH.id),
				(grants, expected) => egress.setGrants(SCRATCH.id, grants, expected),
			);
		// Two people with the page open: both add one, then the first takes theirs out again.
		await save(add("one.example"));
		const both = await save(add("two.example"));
		expect(both.grants.map(({ host }) => host)).toEqual([
			...read.map(({ host }) => host),
			"one.example",
			"two.example",
		]);
		const left = await save((grants) => grants.filter(({ host }) => host !== "one.example"));
		expect(left.grants.map(({ host }) => host)).toEqual([...read.map(({ host }) => host), "two.example"]);
	});

	it("removes only the grant that was shown: one edited since stays, and one gone already is no matter", async () => {
		const { egress } = createComputeFixtures();
		const [one, two] = [allow("one.example"), allow("two.example")];
		const { grants: shown } = await egress.setGrants(SCRATCH.id, [one, two]);
		const remove = (grant: EgressGrant) =>
			changeGrants(
				shown,
				withoutGrant(grant),
				() => egress.get(SCRATCH.id),
				(grants, expected) => egress.setGrants(SCRATCH.id, grants, expected),
			);
		const denied: EgressGrant = { ...one, action: "deny" };
		await egress.setGrants(SCRATCH.id, [denied, two]);
		await expect(remove(one)).rejects.toThrow("The rule for one.example was changed");
		expect((await egress.get(SCRATCH.id)).grants).toEqual([denied, two]);
		expect((await remove(two)).grants).toEqual([denied]);
		expect((await remove(two)).grants).toEqual([denied]);
	});

	it("gives up on what isn't a conflict, and on one that goes on", async () => {
		let writes = 0;
		const refused = (code: string) => () => {
			writes += 1;
			return Promise.reject(Object.assign(new Error("No"), { code }));
		};
		const read = async () => ({ grants: [] });
		await expect(changeGrants([], add("a.example"), read, refused("forbidden"))).rejects.toThrow("No");
		expect(writes).toBe(1);
		await expect(changeGrants([], add("a.example"), read, refused("conflict"))).rejects.toThrow("No");
		expect(writes).toBe(4);
	});
});
