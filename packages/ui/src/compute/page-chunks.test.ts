import { afterEach, describe, expect, it, vi } from "vitest";
import { isChunkLoadError, reloadForNewBuild } from "../primitives/stale-build.ts";
import {
	type ChunkLoaders,
	type ComputeChunkKey,
	chunkKeyForRoute,
	createChunkRegistry,
	scheduleIdlePreload,
} from "./page-chunks.ts";

const StubPage = () => null;

function fakeLoaders(overrides: Partial<Record<ComputeChunkKey, () => Promise<unknown>>> = {}): {
	loaders: ChunkLoaders;
	calls: Record<string, number>;
} {
	const calls: Record<string, number> = {};
	const loaders = new Proxy({} as ChunkLoaders, {
		get(_target, prop: string) {
			return () => {
				calls[prop] = (calls[prop] ?? 0) + 1;
				const override = overrides[prop as ComputeChunkKey];
				return override !== undefined ? override() : Promise.resolve({ loaded: prop });
			};
		},
	});
	return { loaders, calls };
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("chunkKeyForRoute", () => {
	it("splits sandbox detail and sandbox egress into their own chunks", () => {
		expect(chunkKeyForRoute("sandboxes", { page: "sandboxes" })).toBe("sandboxes");
		expect(chunkKeyForRoute("sandboxes", { page: "sandboxes", sandboxId: "sbx_1", sandboxView: "overview" })).toBe(
			"sandbox",
		);
		expect(chunkKeyForRoute("egress", { page: "egress" })).toBe("egress");
		expect(chunkKeyForRoute("egress", { page: "egress", sandboxId: "sbx_1" })).toBe("sandbox-egress");
		expect(chunkKeyForRoute("snapshots", { page: "snapshots" })).toBe("snapshots");
		expect(chunkKeyForRoute("hosts", { page: "hosts" })).toBe("hosts");
	});
});

describe("createChunkRegistry", () => {
	it("caches loaded chunks synchronously and deduplicates concurrent loads", async () => {
		let resolveSandboxes!: (mod: unknown) => void;
		const { loaders, calls } = fakeLoaders({
			sandboxes: () =>
				new Promise((resolve) => {
					resolveSandboxes = resolve;
				}),
		});
		const registry = createChunkRegistry(loaders);
		expect(registry.get("sandboxes")).toBeUndefined();

		const first = registry.load("sandboxes");
		const second = registry.load("sandboxes");
		registry.preload("sandboxes");
		expect(calls.sandboxes).toBe(1);

		const mod = { SandboxesPage: StubPage };
		resolveSandboxes(mod);
		expect(await first).toBe(mod);
		expect(await second).toBe(mod);
		expect(registry.get("sandboxes")).toBe(mod);

		// A later load returns the cached module without invoking the loader again.
		expect(await registry.load("sandboxes")).toBe(mod);
		expect(calls.sandboxes).toBe(1);
	});

	it("clears a failed load so retry succeeds and triggers stale-build reload once", async () => {
		let attempt = 0;
		const { loaders, calls } = fakeLoaders({
			snapshots: async () => {
				attempt += 1;
				if (attempt === 1) throw new TypeError("Failed to fetch dynamically imported module: /assets/snapshots-OLD.js");
				return { SnapshotsPage: StubPage };
			},
		});
		const registry = createChunkRegistry(loaders);

		const values = new Map<string, string>();
		const storage = {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => {
				values.set(key, value);
			},
		};
		const reload = vi.fn();

		let caught: unknown;
		try {
			await registry.load("snapshots");
		} catch (error) {
			caught = error;
		}
		expect(isChunkLoadError(caught)).toBe(true);
		expect(reloadForNewBuild({ storage, reload, now: () => 1_000 })).toBe(true);
		// A second failure right after doesn't reload in a loop.
		expect(reloadForNewBuild({ storage, reload, now: () => 2_000 })).toBe(false);
		expect(reload).toHaveBeenCalledTimes(1);

		// Retrying after failure calls the loader again instead of returning a cached rejection.
		const recovered = await registry.load("snapshots");
		expect(recovered).toEqual({ SnapshotsPage: expect.any(Function) });
		expect(calls.snapshots).toBe(2);
	});

	it("swallows speculative preload rejections without caching the failure", async () => {
		let attempt = 0;
		const { loaders } = fakeLoaders({
			egress: async () => {
				attempt += 1;
				if (attempt === 1) throw new Error("network down");
				return { AccountEgressPage: StubPage };
			},
		});
		const registry = createChunkRegistry(loaders);
		registry.preload("egress");
		await Promise.resolve();
		await Promise.resolve();
		expect(registry.get("egress")).toBeUndefined();

		const loaded = await registry.load("egress");
		expect(loaded).toEqual({ AccountEgressPage: expect.any(Function) });
	});
});

describe("scheduleIdlePreload", () => {
	it("preloads unloaded pages sequentially after first paint and cancels cleanly", async () => {
		vi.useFakeTimers();
		const { loaders, calls } = fakeLoaders();
		const registry = createChunkRegistry(loaders);
		await registry.load("sandboxes");

		const cancel = scheduleIdlePreload(["sandboxes", "snapshots", "environments"], {
			registry,
			startDelayMs: 100,
			fallbackDelayMs: 50,
		});
		expect(calls.snapshots).toBeUndefined();

		await vi.advanceTimersByTimeAsync(150);
		expect(calls.sandboxes).toBe(1);
		expect(calls.snapshots).toBe(1);
		expect(calls.environments).toBeUndefined();

		cancel();
		await vi.advanceTimersByTimeAsync(200);
		expect(calls.environments).toBeUndefined();
	});

	it("does not preload when the browser has Save-Data enabled", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("navigator", { connection: { saveData: true } });
		const { loaders, calls } = fakeLoaders();
		const registry = createChunkRegistry(loaders);

		scheduleIdlePreload(["snapshots", "environments"], { registry, startDelayMs: 0, fallbackDelayMs: 0 });
		await vi.advanceTimersByTimeAsync(500);
		expect(calls.snapshots).toBeUndefined();
		expect(calls.environments).toBeUndefined();
	});
});
