/** API keys and their scopes, the proxy settings they may see, and signing a device in. */
import { describe, expect, it } from "vitest";
import { createMemoryStore } from "../src/store.ts";
import { failure, setup } from "./service-fixture.ts";

describe("keys and scopes", () => {
	it("refuses a read-only key a create, and a call with no bearer or a bad one", async () => {
		const { client, tom } = setup();
		const issued = await tom.createApiKey({ name: "reader", preset: "read-only" });
		expect(issued.secret).toMatch(/^ksk_[0-9A-Za-z]{32}$/);
		expect(issued.key.prefix).toBe(issued.secret.slice(0, 8));
		expect(issued.key.scopes).toEqual(["sandboxes:read", "snapshots:read", "account:read"]);

		const reader = client(issued.secret);
		expect((await reader.listSandboxes()).items).toEqual([]);
		const refused = await failure(reader.createSandbox({}));
		expect(refused.status).toBe(403);
		expect(refused.code).toBe("forbidden");

		const anonymous = await failure(client(undefined).getCaller());
		expect(anonymous.status).toBe(401);
		expect(anonymous.code).toBe("unauthenticated");
		expect((await failure(client("ksk_notakey").getCaller())).status).toBe(401);

		await tom.revokeApiKey(issued.key.id);
		expect((await failure(reader.listSandboxes())).status).toBe(401);
	});

	it("lets a key grant only the scopes it holds", async () => {
		const { client, tom } = setup();
		const admin = client(
			(await tom.createApiKey({ name: "admin", scopes: ["account:admin", "sandboxes:read"] })).secret,
		);
		const refused = await failure(admin.createApiKey({ name: "more", scopes: ["exec"] }));
		expect(refused.code).toBe("forbidden");
		const narrower = await admin.createApiKey({ name: "less", scopes: ["sandboxes:read"] });
		expect(narrower.key.scopes).toEqual(["sandboxes:read"]);
		expect((await failure(admin.createApiKey({ name: "hosts", scopes: ["hosts:admin"] }))).code).toBe("forbidden");
	});

	it("rotates a key, so the old secret stops working", async () => {
		const { client, tom } = setup();
		const issued = await tom.createApiKey({ name: "ci", preset: "ci" });
		const rotated = await tom.rotateApiKey(issued.key.id);
		expect(rotated.secret).not.toBe(issued.secret);
		expect((await failure(client(issued.secret).listSandboxes())).status).toBe(401);
		expect((await client(rotated.secret).getCaller()).apiKey?.id).toBe(issued.key.id);
	});

	it("won't let a key rotate a key holding scopes it lacks, which would hand it their secret", async () => {
		const { client, root } = setup();
		const admin = await root.createApiKey({ name: "admin", preset: "admin" });
		const wide = await root.createApiKey({ name: "hosts", scopes: ["account:read", "hosts:admin"] });
		const refused = await failure(client(admin.secret).rotateApiKey(wide.key.id));
		expect(refused.code).toBe("forbidden");
		expect((await client(wide.secret).getCaller()).apiKey?.id).toBe(wide.key.id);
	});

	it("never answers the proxy's upstream header values", async () => {
		const { tom } = setup();
		const settings = await tom.putProxySettings({
			enabled: true,
			defaultAction: "deny",
			allow: ["api.github.com"],
			upstream: { url: "https://mehen.example", headers: { authorization: "Bearer hush-123" } },
		});
		expect(settings.upstream?.headerNames).toEqual(["authorization"]);
		expect(JSON.stringify(settings)).not.toContain("hush-123");
		expect(JSON.stringify(await tom.getProxySettings())).not.toContain("hush-123");
	});

	it("sends saved header values only where they were given for: a new origin needs them again", async () => {
		const exported: { url: string; key: string | null }[] = [];
		const store = createMemoryStore();
		const { tom } = setup(undefined, {
			store,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				exported.push({ url: request.url, key: request.headers.get("x-api-key") });
				return new Response(null, { status: 200 });
			},
		});
		const account = (await tom.getCaller()).accountId;
		const old = "https://otlp.example.com";
		await tom.putTelemetry({ endpoint: old, headers: { "x-api-key": "hush-123" } });
		// The same origin, by another path, port written out and all, keeps them.
		await tom.putTelemetry({ endpoint: "https://OTLP.example.com:443/collect" });
		expect(exported.length).toBeGreaterThan(0);
		expect(exported.every(({ key }) => key === "hush-123")).toBe(true);
		await tom.putTelemetry({ endpoint: old });

		exported.length = 0;
		for (const endpoint of [
			"https://other.example",
			"https://otlp.example.com.other.example",
			"https://otlp.example.com:8443",
			"http://otlp.example.com",
		]) {
			const refused = await failure(tom.putTelemetry({ endpoint }));
			expect(refused).toMatchObject({ code: "invalid", message: expect.stringMatching(/x-api-key|must be HTTPS/) });
			expect(refused.message).not.toContain("hush-123");
		}
		// Nothing was sent, and the export goes on as it was.
		expect(exported).toEqual([]);
		expect(await store.telemetry.get(account)).toMatchObject({ endpoint: old, headers: { "x-api-key": "hush-123" } });
		// Given again, or none asked for, it moves; and with none saved, freely.
		await tom.putTelemetry({ endpoint: "https://other.example", headers: { "x-api-key": "new-456" } });
		expect(new Set(exported.map(({ key }) => key))).toEqual(new Set(["new-456"]));
		await tom.putTelemetry({ endpoint: "https://third.example", headers: {} });
		expect((await tom.putTelemetry({ endpoint: "https://fourth.example" })).telemetry.headerNames).toEqual([]);

		const upstream = { url: "http://gateway.example:3128", headers: { "x-gateway-key": "hush-789" } };
		const first = await tom.putProxySettings({ enabled: true, upstream });
		for (const expected of [undefined, first]) {
			const refused = await failure(
				tom.putProxySettings({
					enabled: true,
					upstream: { url: "http://other.example:3128" },
					...(expected === undefined ? {} : { expected }),
				}),
			);
			expect(refused).toMatchObject({ code: "invalid", message: expect.stringContaining("x-gateway-key") });
		}
		expect(await store.proxies.get(account)).toMatchObject({
			upstream: { url: upstream.url },
			upstreamHeaders: upstream.headers,
		});
		// Removing the upstream lets its values go, so one set later starts with none.
		await tom.putProxySettings({ enabled: true, upstream: null });
		expect(
			(await tom.putProxySettings({ enabled: true, upstream: { url: "http://other.example:3128" } })).upstream
				?.headerNames,
		).toEqual([]);
	});

	it("refuses a proxy write made from an older read, with `expected`, and leaves the settings as they were", async () => {
		const { tom } = setup();
		// Never written: the defaults are what was read.
		const unset = await tom.getProxySettings();
		const first = await tom.putProxySettings({
			enabled: true,
			defaultAction: "deny",
			allow: ["api.github.com"],
			upstream: { url: "https://mehen.example", headers: { authorization: "Bearer hush-123" } },
			expected: unset,
		});
		// Someone else adds a host from that read.
		const theirs = await tom.putProxySettings({
			...first,
			upstream: { url: "https://mehen.example" },
			allow: [...first.allow, "pypi.org"],
			expected: first,
		});
		expect(theirs.upstream?.headerNames).toEqual(["authorization"]);

		// A write from the same, now older, read would drop pypi.org: it is refused.
		const stale = await failure(
			tom.putProxySettings({
				...first,
				upstream: { url: "https://mehen.example" },
				deny: ["evil.example"],
				expected: first,
			}),
		);
		expect(stale.code).toBe("conflict");
		const now = await tom.getProxySettings();
		expect(now).toMatchObject({ allow: ["api.github.com", "pypi.org"], deny: [] });

		// From the defaults too, once the settings have been written.
		expect((await failure(tom.putProxySettings({ enabled: false, expected: unset }))).code).toBe("conflict");
		// Without `expected` the write replaces them whatever they hold, as before.
		expect(await tom.putProxySettings({ enabled: false })).toMatchObject({ enabled: false, allow: [] });
	});

	it("refuses a first proxy write whose `expected` isn't the defaults", async () => {
		const { tom } = setup();
		const unset = await tom.getProxySettings();
		const refused = await failure(
			tom.putProxySettings({ enabled: true, expected: { ...unset, allow: ["api.github.com"] } }),
		);
		expect(refused.code).toBe("conflict");
		expect(await tom.getProxySettings()).toEqual(unset);
	});
});

describe("device sign-in", () => {
	it("signs a device in once a person approves its code, and hands its key over once", async () => {
		const { client, tom } = setup();
		const device = client(undefined);
		const started = await device.startDeviceLogin({ clientName: "kantel on build-01" });
		expect(started.deviceCode).toMatch(/^kdc_/);
		expect(started.userCode).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);
		expect(started.verificationUrl).toBe("http://compute.test/device");
		expect(started.verificationUrlComplete).toBe(`http://compute.test/device?code=${started.userCode}`);

		expect(await device.pollDeviceLogin({ deviceCode: started.deviceCode })).toEqual({ state: "pending" });

		// The person may type it in lower case and without the dash.
		const typed = started.userCode.toLowerCase().replace("-", "");
		expect(await tom.getDeviceLogin(typed)).toMatchObject({ clientName: "kantel on build-01", state: "pending" });
		expect(await tom.approveDeviceLogin(typed, { preset: "agent" })).toMatchObject({ state: "approved" });

		const approved = await device.pollDeviceLogin({ deviceCode: started.deviceCode });
		expect(approved.state).toBe("approved");
		expect(approved.issued?.secret).toMatch(/^ksk_/);
		expect(approved.issued?.key.name).toBe("kantel on build-01");
		expect(approved.issued?.key.expiresAt).toBeTypeOf("number");
		const caller = await client(approved.issued?.secret).getCaller();
		expect(caller.apiKey?.scopes).not.toContain("account:admin");
		expect(caller.apiKey?.id).toBe(approved.issued?.key.id);
		expect(approved.issued?.key.createdBy).toMatchObject({ kind: "user", id: "usr_tom" });

		// The secret is handed over once.
		expect(await device.pollDeviceLogin({ deviceCode: started.deviceCode })).toEqual({ state: "expired" });
		expect((await failure(tom.approveDeviceLogin(started.userCode, {}))).code).toBe("conflict");
	});

	it("tells the device when the person denies it, and needs a person to approve", async () => {
		const { client, tom } = setup();
		const device = client(undefined);
		const started = await device.startDeviceLogin({});
		const key = await tom.createApiKey({ name: "admin", preset: "admin" });
		expect((await failure(client(key.secret).approveDeviceLogin(started.userCode, {}))).code).toBe("forbidden");
		expect((await failure(device.approveDeviceLogin(started.userCode, {}))).status).toBe(401);
		await tom.denyDeviceLogin(started.userCode);
		expect(await device.pollDeviceLogin({ deviceCode: started.deviceCode })).toEqual({ state: "denied" });
		expect((await failure(device.pollDeviceLogin({ deviceCode: "kdc_nope" }))).code).toBe("not_found");
		expect((await failure(tom.getDeviceLogin("BBBB-BBBB"))).code).toBe("not_found");
	});
});
