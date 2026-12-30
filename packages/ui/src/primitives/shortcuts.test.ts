import { describe, expect, it, vi } from "vitest";
import { createShortcutSwitch, SHORTCUTS_OFF_KEY } from "./shortcuts.ts";

describe("the one-key shortcuts' switch", () => {
	it("is on until turned off, and stays off in this browser", () => {
		const kept = new Map<string, string>();
		const storage = () => ({
			getItem: (key: string) => kept.get(key) ?? null,
			setItem: (key: string, value: string) => void kept.set(key, value),
			removeItem: (key: string) => void kept.delete(key),
		});
		const first = createShortcutSwitch(storage);
		const heard = vi.fn();
		first.subscribe(heard);
		expect(first.on()).toBe(true);
		first.set(false);
		expect([first.on(), heard.mock.calls.length]).toEqual([false, 1]);
		expect(createShortcutSwitch(storage).on()).toBe(false);
		first.set(true);
		expect(kept.has(SHORTCUTS_OFF_KEY)).toBe(false);
	});

	it("works for the page where the browser refuses storage", () => {
		const refused = createShortcutSwitch(() => {
			throw new Error("denied");
		});
		refused.set(false);
		expect(refused.on()).toBe(false);
	});
});
