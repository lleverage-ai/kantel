// Host link close diagnostics and host RPC wait attribution: every close logs one structured event with its close
// code, side ("local" or "peer"), silence since last frame, link age, hub/object uptime and calls in flight, and
// `onCallDone` runs inside the caller's async context even though the host's result arrives on the WebSocket listener.
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostHub, type HostHub } from "../src/hub.ts";
import type { HostLinkClose } from "../src/hub-connections.ts";
import { HOST_CLOSE_REPLACED, HOST_CLOSE_SILENT, type HostMessage } from "../src/protocol.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { FakeHost, facts } from "./fake-host.ts";

const hubs: HostHub[] = [];

afterEach(() => {
	for (const hub of hubs.splice(0)) hub.closeAll(1000, "done");
	vi.useRealTimers();
});

const helloFrame = (hostId: string) =>
	JSON.stringify({
		type: "hello",
		hello: {
			hostId,
			facts: facts(),
			sandboxes: [],
			capacity: { freeMemoryMiB: 1, freeDiskGiB: 1, running: 0, stopped: 0, load1: 0 },
		},
	});

const heartbeatFrame = () =>
	JSON.stringify({
		type: "heartbeat",
		heartbeat: { capacity: { freeMemoryMiB: 1, freeDiskGiB: 1, running: 0, stopped: 0, load1: 0 } },
	});

describe("host link close logging", () => {
	it("logs peer closes with code, side, silence, link age, uptime and calls in flight", async () => {
		let clock = 10_000;
		const lines: string[] = [];
		const events: HostLinkClose[] = [];
		const hub = createHostHub({
			startedAt: 0,
			now: () => clock,
			heartbeatDeadlineMs: 0,
			log: (line) => lines.push(line),
			onLinkClose: (event) => events.push(event),
			onHello: async (hostId) => ({ hostId, heartbeatSeconds: 15 }),
		});
		hubs.push(hub);

		const accepted = hub.accept("host_a", {
			sendText: () => undefined,
			sendBinary: () => undefined,
			close: () => undefined,
		});
		clock = 10_500;
		accepted.receive(helloFrame("host_a"));
		await Promise.resolve();
		await Promise.resolve();

		clock = 15_000;
		accepted.receive(heartbeatFrame());

		const inFlightOne = hub.call("host_a", "sandbox.exec", {}).catch(() => undefined);
		const inFlightTwo = hub.call("host_a", "sandbox.info", {}).catch(() => undefined);

		clock = 22_500;
		accepted.closed(1006, "abnormal closure");
		// A second close notification must not emit a duplicate log line.
		accepted.closed(1006, "duplicate");
		await Promise.all([inFlightOne, inFlightTwo]);

		expect(events).toHaveLength(1);
		expect(lines).toHaveLength(1);
		const expected: HostLinkClose = {
			event: "host.link_close",
			hostId: "host_a",
			code: 1006,
			side: "peer",
			sinceLastFrameMs: 7_500,
			linkAgeMs: 12_500,
			uptimeMs: 22_500,
			callsInFlight: 2,
			welcomed: true,
			reason: "abnormal closure",
		};
		expect(events[0]).toEqual(expected);
		expect(JSON.parse(lines[0] as string)).toEqual(expected);
	});

	it("logs local closes as side=local even when socket.close triggers closed() synchronously", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(100_000);
		const events: HostLinkClose[] = [];
		const lines: string[] = [];
		const hub = createHostHub({
			startedAt: 40_000,
			heartbeatDeadlineMs: 10_000,
			log: (line) => lines.push(line),
			onLinkClose: (event) => events.push(event),
			onHello: async (hostId) => ({ hostId, heartbeatSeconds: 15 }),
		});
		hubs.push(hub);

		let acceptedRef: ReturnType<HostHub["accept"]> | undefined;
		acceptedRef = hub.accept("host_b", {
			sendText: () => undefined,
			sendBinary: () => undefined,
			// Simulate a synchronous transport close callback firing before `close()` returns.
			close: (code, reason) => acceptedRef?.closed(code, reason),
		});
		acceptedRef.receive(helloFrame("host_b"));
		await vi.advanceTimersByTimeAsync(0);

		const call = hub.call("host_b", "sandbox.exec", {}).catch(() => undefined);
		await vi.advanceTimersByTimeAsync(10_000);
		await call;

		expect(events).toHaveLength(1);
		expect(lines).toHaveLength(1);
		expect(events[0]).toMatchObject({
			event: "host.link_close",
			hostId: "host_b",
			code: HOST_CLOSE_SILENT,
			side: "local",
			sinceLastFrameMs: 10_000,
			linkAgeMs: 10_000,
			uptimeMs: 70_000,
			callsInFlight: 1,
			welcomed: true,
		});
	});

	it("logs replaced links as side=local with HOST_CLOSE_REPLACED", async () => {
		let clock = 5_000;
		const events: HostLinkClose[] = [];
		const hub = createHostHub({
			startedAt: 1_000,
			now: () => clock,
			heartbeatDeadlineMs: 0,
			log: () => undefined,
			onLinkClose: (event) => events.push(event),
			onHello: async (hostId) => ({ hostId, heartbeatSeconds: 15 }),
		});
		hubs.push(hub);

		const first = hub.accept("host_c", {
			sendText: () => undefined,
			sendBinary: () => undefined,
			close: () => undefined,
		});
		first.receive(helloFrame("host_c"));
		await Promise.resolve();
		await Promise.resolve();

		clock = 8_000;
		hub.accept("host_c", {
			sendText: () => undefined,
			sendBinary: () => undefined,
			close: () => undefined,
		});

		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			hostId: "host_c",
			code: HOST_CLOSE_REPLACED,
			side: "local",
			linkAgeMs: 3_000,
			uptimeMs: 7_000,
			callsInFlight: 0,
			welcomed: true,
		});
	});

	it("goes to the log its service was given", async () => {
		const logs: string[] = [];
		const service = createHostsService({
			store: createMemoryHostStore(),
			publicUrl: "https://kantel.example.com/",
			log: (message) => logs.push(message),
		});
		const { token } = await service.createJoinToken({ name: "box" });
		const { hostId } = await service.register({ token, facts: facts() });
		const host = new FakeHost(service, hostId);
		host.connect();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		service.close();
		expect(logs.filter((line) => line.includes("host.link_close"))).toHaveLength(1);
	});

	it("attributes host RPC duration to the caller's AsyncLocalStorage context", async () => {
		const requestCtx = new AsyncLocalStorage<{ id: string; hostMs: number }>();
		const sent: HostMessage[] = [];
		const hub = createHostHub({
			heartbeatDeadlineMs: 0,
			log: () => undefined,
			onHello: async (hostId) => ({ hostId, heartbeatSeconds: 15 }),
			onCallDone: (durationMs) => {
				const ctx = requestCtx.getStore();
				if (ctx !== undefined) ctx.hostMs += durationMs;
			},
		});
		hubs.push(hub);

		const accepted = hub.accept("host_d", {
			sendText: (text) => sent.push(JSON.parse(text) as HostMessage),
			sendBinary: () => undefined,
			close: () => undefined,
		});
		accepted.receive(helloFrame("host_d"));
		await Promise.resolve();
		await Promise.resolve();

		const store = { id: "req_1", hostMs: 0 };
		const promise = requestCtx.run(store, () => hub.call("host_d", "sandbox.list", {}));
		const callMsg = sent.find((msg) => msg.type === "call") as { type: "call"; id: number } | undefined;
		expect(callMsg).toBeDefined();

		// Simulate the WebSocket frame arriving outside `requestCtx`.
		await new Promise((resolve) => setTimeout(resolve, 15));
		accepted.receive(JSON.stringify({ type: "result", id: callMsg?.id, result: [] }));
		await promise;

		expect(store.hostMs).toBeGreaterThanOrEqual(10);
	});
});
