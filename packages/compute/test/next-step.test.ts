// What to do first about a sandbox that isn't working, for each way one comes to be so.
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { HOST_REVOKED_REASON } from "../src/host-admin.ts";
import { nextStepOf } from "../src/next-step.ts";
import { sandboxNotRunning } from "../src/not-running.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";

describe("a sandbox's next step", () => {
	it.each([
		["a boot or machine that failed is resumed", { state: "error", hostId: "h1", reason: "out of memory" }, "resume"],
		["a create that was never placed is resumed", { state: "error" }, "resume"],
		["so is one from a snapshot", { state: "error", source: { snapshotId: "snp_1" } }, "resume"],
		["a live copy that was never made is deleted", { state: "error", source: { sandboxId: "sbx_1" } }, "delete"],
		[
			"a live copy that was made is resumed",
			{ state: "error", hostId: "h1", source: { sandboxId: "sbx_1" } },
			"resume",
		],
		["one on a revoked host is deleted", { state: "error", hostId: "h1", reason: HOST_REVOKED_REASON }, "delete"],
		["one whose agent doesn't answer is recovered", { state: "running", health: "unresponsive" }, "recover"],
		["a lost one is deleted", { state: "lost" }, "delete"],
		["one that runs has none", { state: "running", health: "ok" }, undefined],
		["nor has a stopped one", { state: "stopped" }, undefined],
	] as const)("%s", (_what, sandbox, step) => {
		expect(nextStepOf(sandbox)).toBe(step);
	});

	it("is in the sandbox's answer and its refusals, and does what it says", async () => {
		let failing = true;
		const stub = createStubBackend();
		const refuse = () => Promise.reject(new KantelError("unavailable", "the host is full"));
		const backend: SandboxBackend = {
			...stub,
			create: (spec) => (failing ? refuse() : stub.create(spec)),
			fork: (source, targets) => (failing ? refuse() : stub.fork(source, targets)),
		};
		const { tom } = setup(backend);
		const failed = await tom.createSandbox({ type: "microvm", wait: true });
		expect(failed).toMatchObject({ state: "error", nextStep: "resume" });
		expect(await failure(tom.runCommand(failed.id, { command: "true" }))).toMatchObject({
			details: { code: "sandbox_error", nextStep: "resume" },
		});
		failing = false;
		const resumed = await tom.resumeSandbox(failed.id, { wait: true });
		expect(resumed.state).toBe("running");
		expect(resumed.nextStep).toBeUndefined();

		failing = true;
		const [copy] = (await tom.forkSandbox(failed.id, { wait: true })).items;
		expect(copy).toMatchObject({ state: "error", nextStep: "delete" });
	});

	it("says a sandbox nothing can start again can only be deleted", () => {
		const refused = sandboxNotRunning({ id: "sbx_1", state: "error", reason: HOST_REVOKED_REASON }, "/v1");
		expect(refused.message).toContain("it can only be deleted");
		expect(refused.details).toMatchObject({ nextStep: "delete", hint: expect.stringContaining("kantel delete sbx_1") });
	});
});
