// Which a host said later, an answer or an event of the same sandbox, by the order its frames came in.
import { expect, it } from "vitest";
import { createSaidSince } from "../src/said-since.ts";

it("an answer is overtaken by an event of its sandbox that came after it, whichever is heard of first", () => {
	const since = createSaidSince();
	const call = since.follow("host-a", "sbx-a");
	// The one before every answer, which says the same.
	since.heard("host-a", "sbx-a", 1);
	call.answered(2);
	expect(call.overtaken).toBe(false);
	// Another sandbox's, and another host's.
	since.heard("host-a", "sbx-b", 3);
	since.heard("host-b", "sbx-a", 4);
	expect(call.overtaken).toBe(false);
	since.heard("host-a", "sbx-a", 5);
	expect(call.overtaken).toBe(true);

	const early = since.follow("host-a", "sbx-a");
	since.heard("host-a", "sbx-a", 7);
	early.answered(6);
	expect(early.overtaken).toBe(true);
});

it("isn't known to be where the order isn't, and hears nothing once its call is done", () => {
	const since = createSaidSince();
	const call = since.follow("host-a", "sbx-a");
	since.heard("host-a", "sbx-a", 1);
	since.heard("host-a", "sbx-a", undefined);
	expect([call.ordered, call.overtaken]).toEqual([false, false]);
	call.answered(2);
	call.done();
	since.heard("host-a", "sbx-a", 3);
	expect([call.ordered, call.overtaken]).toEqual([true, false]);
});

it("what was answered is waited for until its call is done, and a call not answered yet isn't", async () => {
	const since = createSaidSince();
	const [answered, waiting] = [since.follow("host-a", "sbx-a"), since.follow("host-a", "sbx-a")];
	await since.written("host-a", "sbx-a");
	answered.answered(1);
	let over = false;
	const written = since.written("host-a", "sbx-a").then(() => {
		over = true;
	});
	// Nor is another sandbox's, or one that is answered only from now on.
	await since.written("host-a", "sbx-b");
	waiting.answered(2);
	expect(over).toBe(false);
	answered.done();
	await written;
});
