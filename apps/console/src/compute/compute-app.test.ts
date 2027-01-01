import { KantelApiError } from "@kantel/api/sdk";
import type { ComputeSource } from "@kantel/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ComputeSourceResult,
	connectWithRetry,
	RETRY_DELAYS_MS,
	resolveComputeSource,
	retryDelayMs,
	wantsSampleData,
} from "./compute-app.tsx";

function stubSource(tag: string): ComputeSource {
	return {
		hosting: "self-hosted",
		domain: `${tag}.kantel.test`,
		accounts: {
			initialViewer: { id: "u_1", name: "u_1", email: "", superAdmin: false },
			initialAccounts: [{ id: "acc_1", kind: "personal", name: "u_1", role: "owner", members: 1 }],
			viewer: async () => ({ id: "u_1", name: "u_1", email: "", superAdmin: false }),
			list: async () => [{ id: "acc_1", kind: "personal", name: "u_1", role: "owner", members: 1 }],
			members: async () => [],
			invites: async () => [],
			invite: async () => {
				throw new Error("stub");
			},
			revokeInvite: async () => {},
			changeRole: async () => {},
			removeMember: async () => {},
			rename: async () => {},
			createOrganisation: async () => {
				throw new Error("stub");
			},
			join: async () => {
				throw new Error("stub");
			},
			leave: async () => {},
			deleteOrganisation: async () => {},
		},
	} as unknown as ComputeSource;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("resolveComputeSource", () => {
	it("returns the live API source and applies signed-in name/email to initial viewer and personal account", async () => {
		const live = stubSource("live");
		const loadFixtures = vi.fn(async () => stubSource("fixtures"));
		const result = await resolveComputeSource(
			{
				hosting: "self-hosted",
				search: "",
				signedInAs: { name: "Ada Lovelace", email: "ada@kantel.test" },
				api: { headers: () => ({ authorization: "Bearer tok" }) },
			},
			{ connect: async () => live, loadFixtures },
		);

		expect(result.kind).toBe("ready");
		if (result.kind !== "ready") throw new Error("expected ready");
		expect(result.sample).toBe(false);
		expect(loadFixtures).not.toHaveBeenCalled();
		expect(result.source.accounts.initialViewer).toMatchObject({
			name: "Ada Lovelace",
			email: "ada@kantel.test",
		});
		expect(result.source.accounts.initialAccounts?.[0]?.name).toBe("Ada Lovelace");
	});

	it("reuses initialViewer when naming the viewer's row in accounts.members without calling viewer()", async () => {
		const viewer = vi.fn(async () => ({ id: "u_1", name: "u_1", email: "", superAdmin: false }));
		const live = stubSource("live");
		const withMembers: ComputeSource = {
			...live,
			accounts: {
				...live.accounts,
				viewer,
				members: async () => [
					{ id: "u_1", name: "u_1", email: "", role: "owner", joinedAt: 1 },
					{ id: "u_2", name: "Bob", email: "bob@kantel.test", role: "member", joinedAt: 2 },
				],
			},
		};
		const result = await resolveComputeSource(
			{
				hosting: "self-hosted",
				search: "",
				signedInAs: { name: "Ada Lovelace", email: "ada@kantel.test" },
				api: { headers: () => ({ authorization: "Bearer tok" }) },
			},
			{ connect: async () => withMembers, loadFixtures: async () => stubSource("fixtures") },
		);
		expect(result.kind).toBe("ready");
		if (result.kind !== "ready") throw new Error("expected ready");

		const rows = await result.source.accounts.members("acc_org");
		expect(viewer).not.toHaveBeenCalled();
		expect(rows).toEqual([
			{ id: "u_1", name: "Ada Lovelace", email: "ada@kantel.test", role: "owner", joinedAt: 1 },
			{ id: "u_2", name: "Bob", email: "bob@kantel.test", role: "member", joinedAt: 2 },
		]);

		// Without initialViewer, falls back to calling source.accounts.viewer().
		const withoutInitial: ComputeSource = {
			...withMembers,
			accounts: { ...withMembers.accounts, initialViewer: undefined },
		};
		const fallback = await resolveComputeSource(
			{
				hosting: "self-hosted",
				search: "",
				signedInAs: { name: "Ada Lovelace", email: "ada@kantel.test" },
				api: { headers: () => ({ authorization: "Bearer tok" }) },
			},
			{ connect: async () => withoutInitial, loadFixtures: async () => stubSource("fixtures") },
		);
		expect(fallback.kind).toBe("ready");
		if (fallback.kind !== "ready") throw new Error("expected ready");
		await fallback.source.accounts.members("acc_org");
		expect(viewer).toHaveBeenCalledTimes(1);
	});

	it("never falls back to sample data on 5xx errors (500, 503)", async () => {
		const loadFixtures = vi.fn(async () => stubSource("fixtures"));

		for (const status of [500, 502, 503, 504]) {
			const result = await resolveComputeSource(
				{
					hosting: "self-hosted",
					search: "",
					api: { headers: () => ({}) },
				},
				{
					connect: async () => {
						throw new KantelApiError(status, "internal", `Upstream error ${status}`);
					},
					loadFixtures,
				},
			);
			expect(result).toEqual({ kind: "failed", message: `Upstream error ${status}` });
		}
		expect(loadFixtures).not.toHaveBeenCalled();
	});

	it("never falls back to sample data on a network failure", async () => {
		const loadFixtures = vi.fn(async () => stubSource("fixtures"));
		const result = await resolveComputeSource(
			{
				hosting: "self-hosted",
				search: "",
				api: { headers: () => ({}) },
			},
			{
				connect: async () => {
					throw new TypeError("Failed to fetch");
				},
				loadFixtures,
			},
		);

		expect(result).toEqual({ kind: "failed", message: "Failed to fetch" });
		expect(loadFixtures).not.toHaveBeenCalled();
	});

	it("hands 401 back to onUnauthenticated without showing sample data", async () => {
		const loadFixtures = vi.fn(async () => stubSource("fixtures"));
		const onUnauthenticated = vi.fn();
		const result = await resolveComputeSource(
			{
				hosting: "self-hosted",
				search: "",
				api: { headers: () => ({}), onUnauthenticated },
			},
			{
				connect: async () => {
					throw new KantelApiError(401, "unauthenticated", "Session expired");
				},
				loadFixtures,
			},
		);

		expect(result).toEqual({ kind: "unauthenticated" });
		expect(onUnauthenticated).toHaveBeenCalledTimes(1);
		expect(loadFixtures).not.toHaveBeenCalled();
	});

	it("shows a refusal on 403 without showing sample data", async () => {
		const loadFixtures = vi.fn(async () => stubSource("fixtures"));
		const result = await resolveComputeSource(
			{
				hosting: "self-hosted",
				search: "",
				api: { headers: () => ({}) },
			},
			{
				connect: async () => {
					throw new KantelApiError(403, "forbidden", "Compute is not enabled for your account");
				},
				loadFixtures,
			},
		);

		expect(result).toEqual({ kind: "refused", message: "Compute is not enabled for your account" });
		expect(loadFixtures).not.toHaveBeenCalled();
	});

	it("says so on 404, when the gateway serves no compute API, without showing sample data", async () => {
		const loadFixtures = vi.fn(async () => stubSource("fixtures"));
		const result = await resolveComputeSource(
			{
				hosting: "self-hosted",
				search: "",
				api: { headers: () => ({}) },
			},
			{
				connect: async () => {
					throw new KantelApiError(404, "not_found", "No such route");
				},
				loadFixtures,
			},
		);

		expect(result).toEqual({
			kind: "failed",
			message: "The gateway at this address doesn't serve Kantel's compute API.",
		});
		expect(loadFixtures).not.toHaveBeenCalled();
	});

	it("uses sample data without calling the API when explicitly requested", async () => {
		const connect = vi.fn(async () => stubSource("live"));
		const loadFixtures = vi.fn(async (_opts: { hosting: "hosted" | "self-hosted"; now: number; empty: boolean }) =>
			stubSource("fixtures"),
		);

		for (const options of [
			{ hosting: "self-hosted" as const, search: "", api: undefined },
			{ hosting: "hosted" as const, search: "", api: { headers: () => ({}) } },
			{ hosting: "self-hosted" as const, search: "?data=sample", api: { headers: () => ({}) } },
			{ hosting: "self-hosted" as const, search: "?data=empty", api: { headers: () => ({}) } },
		]) {
			const result = await resolveComputeSource(options, { connect, loadFixtures });
			expect(result.kind).toBe("ready");
			if (result.kind === "ready") expect(result.sample).toBe(true);
		}
		expect(connect).not.toHaveBeenCalled();
		expect(loadFixtures).toHaveBeenCalledTimes(4);
		expect(loadFixtures.mock.calls[3]?.[0]?.empty).toBe(true);
	});
});

describe("wantsSampleData & retryDelayMs", () => {
	it("detects explicit sample requests", () => {
		expect(wantsSampleData("self-hosted", "")).toBe(false);
		expect(wantsSampleData("hosted", "")).toBe(true);
		expect(wantsSampleData("self-hosted", "?data=sample")).toBe(true);
		expect(wantsSampleData("self-hosted", "?data=empty")).toBe(true);
	});

	it("backs off exponentially and caps at the maximum delay", () => {
		expect(RETRY_DELAYS_MS.map((_, i) => retryDelayMs(i))).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
		expect(retryDelayMs(10)).toBe(30_000);
		expect(retryDelayMs(99)).toBe(30_000);
	});
});

describe("connectWithRetry", () => {
	it("retries failed attempts with exponential backoff and stops once the API recovers", async () => {
		vi.useFakeTimers();
		const live = stubSource("live");
		const results: ComputeSourceResult[] = [];
		const attempts: number[] = [];

		const stop = connectWithRetry({
			load: async (attempt) => {
				attempts.push(attempt);
				if (attempt === 0) return { kind: "failed", message: "Service unavailable" };
				if (attempt === 1) return { kind: "failed", message: "Failed to fetch" };
				return { kind: "ready", source: live, sample: false };
			},
			onResult: (result) => results.push(result),
		});

		// First attempt runs immediately.
		await vi.advanceTimersByTimeAsync(0);
		expect(attempts).toEqual([0]);
		expect(results).toEqual([{ kind: "failed", message: "Service unavailable" }]);

		// Second attempt fires after 1000 ms.
		await vi.advanceTimersByTimeAsync(999);
		expect(attempts).toEqual([0]);
		await vi.advanceTimersByTimeAsync(1);
		expect(attempts).toEqual([0, 1]);
		expect(results).toHaveLength(2);

		// Third attempt fires after 2000 ms and succeeds.
		await vi.advanceTimersByTimeAsync(1_999);
		expect(attempts).toEqual([0, 1]);
		await vi.advanceTimersByTimeAsync(1);
		expect(attempts).toEqual([0, 1, 2]);
		expect(results[2]).toEqual({ kind: "ready", source: live, sample: false });

		// No further retries after recovery.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(attempts).toEqual([0, 1, 2]);
		stop();
	});

	it("does not retry on 401 (unauthenticated) or 403 (refused)", async () => {
		vi.useFakeTimers();
		for (const terminal of [{ kind: "unauthenticated" as const }, { kind: "refused" as const, message: "Forbidden" }]) {
			const load = vi.fn(async () => terminal);
			const results: ComputeSourceResult[] = [];
			const stop = connectWithRetry({ load, onResult: (result) => results.push(result) });
			await vi.advanceTimersByTimeAsync(60_000);
			expect(load).toHaveBeenCalledTimes(1);
			expect(results).toEqual([terminal]);
			stop();
		}
	});

	it("cancels scheduled retries and aborts in-flight calls when stopped", async () => {
		vi.useFakeTimers();
		let observedSignal: AbortSignal | undefined;
		const load = vi.fn(async (_attempt: number, signal: AbortSignal): Promise<ComputeSourceResult> => {
			observedSignal = signal;
			return { kind: "failed", message: "Down" };
		});
		const stop = connectWithRetry({ load, onResult: () => {} });
		await vi.advanceTimersByTimeAsync(0);
		expect(load).toHaveBeenCalledTimes(1);
		expect(observedSignal?.aborted).toBe(false);

		stop();
		expect(observedSignal?.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(load).toHaveBeenCalledTimes(1);
	});

	it("pauses retries while the tab is hidden and retries at once on return when due", async () => {
		vi.useFakeTimers();
		const told = new Set<() => void>();
		const page = {
			visibilityState: "visible",
			addEventListener: (type: string, changed: () => void) => type === "visibilitychange" && told.add(changed),
			removeEventListener: (_: string, changed: () => void) => told.delete(changed),
		};
		const show = (visibilityState: string) => {
			page.visibilityState = visibilityState;
			for (const changed of [...told]) changed();
		};
		vi.stubGlobal("document", page);
		try {
			const load = vi.fn(async (): Promise<ComputeSourceResult> => ({ kind: "failed", message: "Down" }));
			const stop = connectWithRetry({ load, onResult: () => {} });
			await vi.advanceTimersByTimeAsync(0);
			expect(load).toHaveBeenCalledTimes(1);

			show("hidden");
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(load).toHaveBeenCalledTimes(1);

			show("visible");
			await vi.advanceTimersByTimeAsync(0);
			expect(load).toHaveBeenCalledTimes(2);

			stop();
			expect(told.size).toBe(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
