// Upgrade to microVM: for an isolate that is running or stopped, its host connected.
import { describe, expect, it } from "vitest";
import { whyNoUpgrade } from "./sandboxes/sandbox-actions.tsx";

describe("whyNoUpgrade", () => {
	it("lets an isolate that is running or stopped on a connected host be upgraded, and says what stops any other", () => {
		expect(whyNoUpgrade({ state: "running" })).toBeUndefined();
		expect(whyNoUpgrade({ state: "stopped" })).toBeUndefined();
		expect(whyNoUpgrade({ state: "starting" })).toBe("Starting");
		expect(whyNoUpgrade({ state: "error" })).toBe("Error");
		expect(whyNoUpgrade({ state: "running", hostUnreachable: true })).toBe("Host unreachable");
	});
});
