// Trusted reverse proxies (`KANTEL_TRUSTED_PROXIES`) for self-hosted sign-in rate limiting: off by default,
// ignores `X-Forwarded-For` from untrusted peers, walks right-to-left across trusted proxy hops, and isolates clients
// behind a trusted proxy on both email OTP and OAuth sign-in routes.
import { MemoryOtpMailer } from "@kantel/identity/otp";
import { createMockOAuth } from "@kantel/identity/testing/oauth";
import { afterEach, describe, expect, it } from "vitest";
import { createGatewayComponents } from "../../src/gateway/components.ts";
import { createGateway } from "../../src/gateway/gateway.ts";
import { gatewayConfig } from "../../src/gateway/main.ts";
import { listen } from "../../src/gateway/node-http.ts";
import { parseTrustedProxies, resolveClientAddress } from "../../src/gateway/trusted-proxies.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

describe("parseTrustedProxies", () => {
	it("is empty when unset or blank", () => {
		expect(parseTrustedProxies(undefined)).toEqual([]);
		expect(parseTrustedProxies("")).toEqual([]);
		expect(parseTrustedProxies("  , \n ")).toEqual([]);
	});

	it("parses IPv4, IPv6, CIDRs and IPv4-mapped IPv6 entries", () => {
		const ranges = parseTrustedProxies("127.0.0.1, ::1, 10.0.0.0/8 172.16.0.0/12, fd00::/8, ::ffff:192.168.0.0/112");
		expect(ranges).toHaveLength(6);
		expect(ranges[0]).toEqual({ base: [127, 0, 0, 1], bits: 32 });
		expect(ranges[1]).toEqual({ base: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], bits: 128 });
		expect(ranges[2]).toEqual({ base: [10, 0, 0, 0], bits: 8 });
		expect(ranges[5]).toEqual({ base: [192, 168, 0, 0], bits: 16 });
	});

	it("refuses malformed entries and /0 ranges", () => {
		for (const bad of [
			"proxy.internal",
			"10.0.0.999",
			"010.0.0.1",
			"10.0.0.0/33",
			"10.0.0.0/-1",
			"10.0.0.0/8/16",
			"fd00::/129",
			"10.0.0.1:8080",
			"fe80::1%eth0",
		]) {
			expect(() => parseTrustedProxies(bad), bad).toThrow(
				"KANTEL_TRUSTED_PROXIES must list IP addresses or CIDR ranges",
			);
		}
		for (const all of ["0.0.0.0/0", "::/0", "::ffff:0.0.0.0/96"]) {
			expect(() => parseTrustedProxies(all), all).toThrow("KANTEL_TRUSTED_PROXIES cannot trust every address");
		}
	});
});

describe("resolveClientAddress", () => {
	const trusted = parseTrustedProxies("127.0.0.1, ::1, 10.0.0.0/8, fd00::/8");

	it("ignores X-Forwarded-For when trustedProxies is empty (default) or the peer is untrusted", () => {
		expect(resolveClientAddress("10.0.0.1", "198.51.100.10", [])).toBe("10.0.0.1");
		expect(resolveClientAddress("127.0.0.1", "198.51.100.10")).toBe("127.0.0.1");
		expect(resolveClientAddress("192.0.2.50", "198.51.100.10", trusted)).toBe("192.0.2.50");
		expect(resolveClientAddress(undefined, "198.51.100.10", trusted)).toBe("unknown");
	});

	it("walks X-Forwarded-For right-to-left across trusted hops and ignores spoofed left-hand entries", () => {
		// Single trusted proxy
		expect(resolveClientAddress("10.0.0.1", "198.51.100.10", trusted)).toBe("198.51.100.10");
		// Multi-hop trusted chain with attacker-prepended spoofed IPs
		expect(resolveClientAddress("10.0.0.1", "1.2.3.4, 5.6.7.8, 198.51.100.10, 10.0.0.2", trusted)).toBe(
			"198.51.100.10",
		);
		// Attacker-prepended non-IP garbage to the left is never reached
		expect(resolveClientAddress("10.0.0.1", "not-an-ip, 198.51.100.10", trusted)).toBe("198.51.100.10");
		// Malformed rightmost untrusted entry fails closed to the nearest trusted hop / peer
		expect(resolveClientAddress("10.0.0.1", "198.51.100.10, garbage, 10.0.0.2", trusted)).toBe("10.0.0.2");
		expect(resolveClientAddress("10.0.0.1", "garbage", trusted)).toBe("10.0.0.1");
		// All hops trusted -> leftmost trusted hop
		expect(resolveClientAddress("10.0.0.1", "10.0.0.5, 10.0.0.2", trusted)).toBe("10.0.0.5");
		// Empty / absent header -> peer
		expect(resolveClientAddress("10.0.0.1", null, trusted)).toBe("10.0.0.1");
		expect(resolveClientAddress("10.0.0.1", "  ", trusted)).toBe("10.0.0.1");
	});

	it("normalises dual-stack IPv4-mapped IPv6 sockets and canonicalises IPv6 spellings", () => {
		expect(resolveClientAddress("::ffff:127.0.0.1", "198.51.100.10", trusted)).toBe("198.51.100.10");
		expect(resolveClientAddress("::ffff:10.0.0.1", "::ffff:198.51.100.10", trusted)).toBe("198.51.100.10");
		expect(resolveClientAddress("fd00::1", "2001:0db8:0000::0001", trusted)).toBe("2001:db8::1");
		expect(resolveClientAddress("fd00::1", "2001:db8::1", trusted)).toBe("2001:db8::1");
	});
});

describe("gateway sign-in rate limit with KANTEL_TRUSTED_PROXIES", () => {
	it("isolates clients behind a trusted proxy on email OTP and OAuth while blocking untrusted spoofing", async () => {
		const components = createGatewayComponents();
		closers.push(() => components.close());
		const mockOAuth = createMockOAuth();
		const gateway = createGateway({
			components,
			mailer: new MemoryOtpMailer(),
			publicOrigin: "https://kantel.example",
			oauth: { github: mockOAuth.clients.github },
			oauthProviders: { fetch: mockOAuth.fetch, endpoints: mockOAuth.endpoints },
			signInLimit: { requests: 2, windowMilliseconds: 60_000 },
			trustedProxies: parseTrustedProxies("10.0.0.0/8"),
		});
		closers.push(() => gateway.close());

		const otpStart = (peer: string, xff?: string) =>
			gateway
				.fetch(
					new Request("http://gateway/auth/otp/start", {
						method: "POST",
						headers: {
							"content-type": "application/json",
							...(xff === undefined ? {} : { "x-forwarded-for": xff }),
						},
						body: JSON.stringify({ email: `u-${crypto.randomUUID()}@example.com` }),
					}),
					{ address: peer },
				)
				.then((response) => response.status);

		// Client A behind trusted proxy exhausts its own bucket; spoofed left-hand IPs cannot escape it.
		expect(await otpStart("10.0.0.1", "1.1.1.1, 198.51.100.10")).toBe(202);
		expect(await otpStart("10.0.0.1", "2.2.2.2, 198.51.100.10")).toBe(202);
		expect(await otpStart("10.0.0.1", "3.3.3.3, 198.51.100.10")).toBe(429);

		// Client B behind the same trusted proxy is unaffected.
		expect(await otpStart("10.0.0.1", "198.51.100.20")).toBe(202);
		expect(await otpStart("10.0.0.1", "198.51.100.20")).toBe(202);
		expect(await otpStart("10.0.0.1", "198.51.100.20")).toBe(429);

		// Untrusted direct peer rotating X-Forwarded-For is still limited on its own socket address.
		expect(await otpStart("192.0.2.99", "203.0.113.1")).toBe(202);
		expect(await otpStart("192.0.2.99", "203.0.113.2")).toBe(202);
		expect(await otpStart("192.0.2.99", "203.0.113.3")).toBe(429);

		// OAuth sign-in uses the same trusted-proxy resolution.
		const oauthStart = (peer: string, xff: string) =>
			gateway
				.fetch(
					new Request("https://kantel.example/auth/oauth/github/start", {
						headers: { "x-forwarded-for": xff },
					}),
					{ address: peer },
				)
				.then((response) => response.status);
		expect(await oauthStart("10.0.0.2", "198.51.100.30")).toBe(303);
		expect(await oauthStart("10.0.0.2", "198.51.100.30")).toBe(303);
		expect(await oauthStart("10.0.0.2", "198.51.100.30")).toBe(429);
		expect(await oauthStart("10.0.0.2", "198.51.100.31")).toBe(303);
	});

	it("works end-to-end over node-http: off by default, opt-in via KANTEL_TRUSTED_PROXIES", async () => {
		const startServer = async (trustedProxies?: string) => {
			const components = createGatewayComponents();
			closers.push(() => components.close());
			const cfg = gatewayConfig(trustedProxies === undefined ? {} : { KANTEL_TRUSTED_PROXIES: trustedProxies });
			const gateway = createGateway({
				components,
				mailer: new MemoryOtpMailer(),
				signInLimit: { requests: 2, windowMilliseconds: 60_000 },
				...(cfg.trustedProxies === undefined ? {} : { trustedProxies: cfg.trustedProxies }),
			});
			closers.push(() => gateway.close());
			const server = await listen(gateway.fetch, 0, { host: "127.0.0.1" });
			closers.push(() => server.close());
			return server.url;
		};

		const post = (base: string, xff: string) =>
			fetch(`${base}/auth/otp/start`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-forwarded-for": xff },
				body: JSON.stringify({ email: `u-${crypto.randomUUID()}@example.com` }),
			}).then((r) => r.status);

		// Default (off): loopback proxy's X-Forwarded-For is ignored; client B shares client A's socket bucket.
		const offUrl = await startServer();
		expect(await post(offUrl, "198.51.100.10")).toBe(202);
		expect(await post(offUrl, "198.51.100.10")).toBe(202);
		expect(await post(offUrl, "198.51.100.20")).toBe(429);

		// Opt-in (127.0.0.1 trusted): client A and client B get separate buckets.
		const onUrl = await startServer("127.0.0.1");
		expect(await post(onUrl, "198.51.100.10")).toBe(202);
		expect(await post(onUrl, "198.51.100.10")).toBe(202);
		expect(await post(onUrl, "198.51.100.10")).toBe(429);
		expect(await post(onUrl, "198.51.100.20")).toBe(202);
		expect(await post(onUrl, "198.51.100.20")).toBe(202);
		expect(await post(onUrl, "198.51.100.20")).toBe(429);
	});

	it("reads KANTEL_TRUSTED_PROXIES in gatewayConfig and refuses invalid values", () => {
		expect(gatewayConfig({})).not.toHaveProperty("trustedProxies");
		expect(gatewayConfig({ KANTEL_TRUSTED_PROXIES: "127.0.0.1, 10.0.0.0/8" }).trustedProxies).toHaveLength(2);
		expect(() => gatewayConfig({ KANTEL_TRUSTED_PROXIES: "not-a-cidr" })).toThrow("KANTEL_TRUSTED_PROXIES");
	});
});
