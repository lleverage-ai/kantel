import { describe, expect, it } from "vitest";
import { PRE_OPEN_BYTES, PRE_OPEN_MESSAGES, preOpenBuffer } from "../src/pre-open-buffer.ts";

describe("preOpenBuffer", () => {
	it("holds at most PRE_OPEN_BYTES bytes for a tunnel whose port isn't open yet", () => {
		const pending = preOpenBuffer();
		expect(pending.hold(new Uint8Array(1024))).toBe(true);
		expect(pending.hold(new Uint8Array(2048))).toBe(true);
		expect(pending.take().map((chunk) => chunk.byteLength)).toEqual([1024, 2048]);
		expect(pending.take()).toEqual([]);
		const flooded = preOpenBuffer();
		let held = 0;
		while (flooded.hold(new Uint8Array(64 * 1024))) held++;
		expect(held * 64 * 1024).toBeLessThanOrEqual(PRE_OPEN_BYTES);
		// Past the limit nothing is kept: the tunnel is closed, not written.
		expect(flooded.take()).toEqual([]);
		// Empty messages count too.
		const empties = preOpenBuffer();
		let kept = 0;
		while (empties.hold(new Uint8Array(0))) kept++;
		expect(kept).toBe(PRE_OPEN_MESSAGES);
		expect(empties.held()).toEqual({ messages: 0, bytes: 0 });
		// A tunnel that ends before its port opens lets go of what it held, and holds nothing after.
		const ended = preOpenBuffer();
		ended.hold(new TextEncoder().encode("SSH-2.0-client\r\n"));
		ended.clear();
		expect(ended.held()).toEqual({ messages: 0, bytes: 0 });
		expect(ended.hold(new Uint8Array(1))).toBe(false);
		expect(ended.take()).toEqual([]);
	});
});
