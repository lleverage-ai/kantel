// The compute plane on the self-hosted gateway, through its fetch handler: the super-admin's key drives a sandbox
// through the SDK, makes a scoped key that works, and the gateway's own routes and keys are as they were.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { createMemoryStore } from "@kantel/compute";
import { type CallContext, EMAIL_OTP_ISSUER, externalSubjectOf, type Role } from "@kantel/contracts";
import { createMemoryRelayStore } from "@kantel/hosts/relay-store";
import { createMemoryHostStore } from "@kantel/hosts/store";
import { createTunnelTickets } from "@kantel/hosts/tunnel";
import { createAuthenticator } from "@kantel/identity/authenticator";
import { MemoryInviteMailer } from "@kantel/identity/invites";
import { hashSessionToken, kantelSessionProvider } from "@kantel/identity/otp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootstrap, createGatewayComponents } from "../../src/gateway/components.ts";
import {
	computeConfig,
	computeInvites,
	DEFAULT_HOST_IMAGES,
	DEFAULT_HOST_RELEASES_URL,
	DEFAULT_HOST_UPDATE_URL,
	gatewayCompute,
	gatewayHosts,
	gatewayRelay,
	hostImages,
} from "../../src/gateway/compute.ts";

/** What a hosts config has without KANTEL_HOST_VERSION: where an update comes from, and the latest release is read. */
const RELEASES = { updateUrl: DEFAULT_HOST_UPDATE_URL, releasesUrl: DEFAULT_HOST_RELEASES_URL };

import { createGateway } from "../../src/gateway/gateway.ts";
import { eventually } from "./eventually.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function serve(on: boolean, superAdminKey?: string, mailer?: MemoryInviteMailer) {
	const components = createGatewayComponents();
	cleanups.push(() => components.close());
	const seeded = await bootstrap(components, { organisation: "Compute", project: "compute" });
	const authenticator = createAuthenticator({
		identity: components.identity,
		providers: [kantelSessionProvider({ sessions: components.otp.sessions })],
	});
	const compute = on
		? await gatewayCompute({
				authenticator,
				identity: components.identity,
				...(superAdminKey === undefined ? {} : { superAdminKey }),
				...(mailer === undefined
					? {}
					: { invites: computeInvites(mailer, "https://kantel.example.com", components.identity) }),
			})
		: undefined;
	if (compute !== undefined) cleanups.push(() => compute.close());
	const gateway = createGateway({
		components,
		authenticator,
		...(compute === undefined ? {} : { compute: compute.api }),
	});
	cleanups.push(() => gateway.close());
	const client = (token: string) =>
		createKantelClient({
			baseUrl: "http://gateway.test/v1",
			token,
			fetch: (input, init) => gateway.fetch(new Request(input, init)),
		});
	/** A person with `role` across the organisation, signed in with a Kantel session: their bearer token. */
	const person = async (name: string, role: Role) => {
		const system: CallContext = { actor: { kind: "system", component: "test" }, organisationId: seeded.organisationId };
		const email = `${name}@kantel.example.com`;
		// As an email-code sign-in leaves them: linked to that subject, which their session names.
		const user = await components.identity.createUser(system, {
			name,
			email,
			externalSubject: externalSubjectOf(EMAIL_OTP_ISSUER, email),
		});
		await components.identity.grantRole(system, { principal: { kind: "user", userId: user.id }, role });
		const token = `kts_${crypto.randomUUID().replaceAll("-", "")}`;
		await components.otp.sessions.create({
			id: `s_${name}`,
			tokenHash: await hashSessionToken(token),
			userId: user.id,
			issuer: EMAIL_OTP_ISSUER,
			subject: email,
			email,
			createdAt: Date.now(),
			expiresAt: Date.now() + 3_600_000,
		});
		return token;
	};
	return { components, gateway, seeded, compute, client, person };
}

async function failure(call: Promise<unknown>): Promise<KantelApiError> {
	try {
		await call;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected the call to fail");
}

describe("the compute plane on the gateway", () => {
	it("answers 503 while sessions can't be read, and takes the same session again once they can", async () => {
		const { components, client, person } = await serve(true);
		const ann = client(await person("ann", "admin"));
		expect((await ann.getCaller()).superAdmin).toBe(true);
		const find = vi.spyOn(components.otp.sessions, "find").mockRejectedValue(new Error("the database is away"));
		expect(await failure(ann.getCaller())).toMatchObject({ status: 503, code: "unavailable" });
		find.mockRestore();
		expect((await ann.getCaller()).superAdmin).toBe(true);
		expect((await failure(client("kts_never").getCaller())).status).toBe(401);
	});

	it("answers none of its routes on a gateway made without it", async () => {
		const { gateway, seeded } = await serve(false);
		const response = await gateway.fetch(
			new Request("http://gateway.test/v1/sandboxes", { headers: { authorization: `Bearer ${seeded.apiKey}` } }),
		);
		expect(response.status).toBe(404);
	});

	it("runs a sandbox with the super-admin's key, makes a scoped key, and leaves the gateway's routes alone", async () => {
		const { gateway, seeded, compute, client } = await serve(true);
		const key = compute?.superAdminKey ?? "";
		expect(key).toMatch(/^ksk_/);
		const admin = client(key);
		const caller = await admin.getCaller();
		expect(caller.superAdmin).toBe(true);

		const sandbox = await admin.createSandbox({ wait: true });
		const run = await admin.runCommand(sandbox.id, { command: "echo on the gateway" });
		expect(run.stdout).toBe("on the gateway\n");
		expect((await admin.listHosts()).items.length).toBe(1);

		const issued = await admin.createApiKey({ name: "agent", preset: "agent" });
		const agent = client(issued.secret);
		expect((await agent.listSandboxes()).items.map((item) => item.id)).toEqual([sandbox.id]);
		expect((await failure(agent.listHosts())).code).toBe("forbidden");

		// The gateway's own key isn't a compute key or a person, and its own routes still answer it.
		expect((await failure(client(seeded.apiKey).listSandboxes())).status).toBe(401);
		const me = await gateway.fetch(
			new Request("http://gateway.test/v1/me", { headers: { authorization: `Bearer ${seeded.apiKey}` } }),
		);
		expect(me.status).toBe(200);
	});

	it("makes an organisation admin who signs in the super-admin, who sees the hosts, and nobody else", async () => {
		const { client, person } = await serve(true);
		const admin = client(await person("ada", "admin"));
		expect((await admin.getCaller()).superAdmin).toBe(true);
		expect((await admin.listHosts()).items.length).toBe(1);

		const operator = client(await person("otto", "operator"));
		expect((await operator.getCaller()).superAdmin).toBe(false);
		expect((await failure(operator.listHosts())).code).toBe("forbidden");
	});

	it("lets the person an invite was made for join with its code, and nobody else (#657)", async () => {
		const { client, person } = await serve(true);
		const tom = client(await person("tom", "admin"));
		const ann = client(await person("ann", "operator"));
		const bob = client(await person("bob", "operator"));
		const org = await tom.createOrganisation({ name: "Acme" });
		// The address as someone might type it: the match ignores case.
		const invite = await tom.createInvite(org.id, { email: "Ann@Kantel.Example.com", role: "member" });
		const code = invite.code ?? "";

		const refused = await failure(bob.joinOrganisation({ code }));
		expect(refused.code).toBe("forbidden");
		expect(refused.message).toBe(
			"This invite is for ann@kantel.example.com, but you're signed in as bob@kantel.example.com. Sign in as ann@kantel.example.com to join.",
		);
		expect(await ann.joinOrganisation({ code })).toMatchObject({ id: org.id, role: "member" });
	});

	it("names people in the compute plane as identity has them, never by their user ID", async () => {
		const { client, person } = await serve(true);
		const tom = client(await person("tom", "admin"));
		const ann = client(await person("ann", "operator"));
		const org = await tom.createOrganisation({ name: "Acme" });
		const invite = await tom.createInvite(org.id, { email: "ann@kantel.example.com", role: "member" });
		await ann.joinOrganisation({ code: invite.code ?? "" });

		const members = await tom.listMembers(org.id);
		expect(members.items.map((member) => member.name).sort()).toEqual(["ann", "tom"]);
		expect((await tom.getCaller()).user?.name).toBe("tom");
		const sandbox = await ann.createSandbox({ account: org.id, wait: true });
		expect(sandbox.createdBy).toMatchObject({ kind: "user", name: "ann" });
	});

	it("emails an organisation's invite with the deployment's mailer, linking to the console at its public URL", async () => {
		const mailer = new MemoryInviteMailer();
		const { client, person } = await serve(true, undefined, mailer);
		const tom = client(await person("tom", "admin"));
		await person("ann", "viewer");
		const org = await tom.createOrganisation({ name: "Acme" });
		const invite = await tom.createInvite(org.id, { email: "ann@kantel.example.com" });
		expect(invite.emailed).toBe(true);
		expect(mailer.sent).toEqual([
			{
				to: "ann@kantel.example.com",
				organisation: "Acme",
				invitedBy: "tom@kantel.example.com",
				link: `https://kantel.example.com/organisation#join=${invite.code}`,
				expiresAt: invite.expiresAt,
			},
		]);
	});

	it("doesn't email an invite to someone who can't sign in to the deployment, and shows its code instead", async () => {
		// Sign-in is invite-only here: a stranger gets no sign-in code, so a link would lead nowhere. Letting them in is
		// the deployment's admins' call; an organisation's invite doesn't.
		const mailer = new MemoryInviteMailer();
		const { client, person } = await serve(true, undefined, mailer);
		const tom = client(await person("tom", "admin"));
		const org = await tom.createOrganisation({ name: "Acme" });
		const invite = await tom.createInvite(org.id, { email: "stranger@kantel.example.com" });
		expect(invite).toMatchObject({ email: "stranger@kantel.example.com", emailed: false });
		expect(invite.code).toMatch(/^kji_/);
		expect(mailer.sent).toEqual([]);
	});

	it("is always on: on joined hosts wherever it knows where hosts reach it, else on the stub", () => {
		expect(computeConfig({})).toEqual({});
		// The old switch is no longer read: off or on, the same.
		expect(computeConfig({ KANTEL_COMPUTE: "experimental" })).toEqual({});
		expect(computeConfig({ KANTEL_COMPUTE: "", KANTEL_PUBLIC_URL: "", KANTEL_COMPUTE_PUBLIC_URL: "" })).toEqual({});
		expect(computeConfig({ KANTEL_COMPUTE_PUBLIC_URL: "http://127.0.0.1:58090" })).toEqual({
			hosts: { publicUrl: "http://127.0.0.1:58090", images: DEFAULT_HOST_IMAGES, ...RELEASES },
		});
		expect(computeConfig({ KANTEL_COMPUTE_PUBLIC_URL: "", KANTEL_PUBLIC_URL: "https://kantel.example.com" })).toEqual({
			hosts: { publicUrl: "https://kantel.example.com", images: DEFAULT_HOST_IMAGES, ...RELEASES },
		});
		// The stand-in on request, with an address or without.
		expect(computeConfig({ KANTEL_COMPUTE_BACKEND: "stub", KANTEL_PUBLIC_URL: "https://kantel.example.com" })).toEqual(
			{},
		);
		expect(() => computeConfig({ KANTEL_COMPUTE_BACKEND: "hosts" })).toThrow(/KANTEL_PUBLIC_URL/);
		expect(() => computeConfig({ KANTEL_COMPUTE_BACKEND: "cloud" })).toThrow();
		// Warm pools are gone: an install that still sets KANTEL_COMPUTE_POOLS starts, with a warning, and keeps none.
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(
				computeConfig({
					KANTEL_COMPUTE_BACKEND: "hosts",
					KANTEL_PUBLIC_URL: "https://kantel.example.com/",
					KANTEL_COMPUTE_POOLS: '{"microvm/default": 2}',
				}),
			).toEqual({ hosts: { publicUrl: "https://kantel.example.com", images: DEFAULT_HOST_IMAGES, ...RELEASES } });
			expect(warn).toHaveBeenCalledWith(expect.stringMatching(/KANTEL_COMPUTE_POOLS is ignored/));
		} finally {
			warn.mockRestore();
		}
	});

	it("turns templates on only for KANTEL_TEMPLATES=experimental, on the stub or on hosts", () => {
		expect(computeConfig({ KANTEL_TEMPLATES: "off" })).toEqual({});
		expect(computeConfig({ KANTEL_TEMPLATES: "experimental" })).toEqual({ templates: true });
		expect(
			computeConfig({ KANTEL_TEMPLATES: "experimental", KANTEL_COMPUTE_PUBLIC_URL: "http://127.0.0.1:58090" }),
		).toMatchObject({ templates: true, hosts: { publicUrl: "http://127.0.0.1:58090" } });
		expect(() => computeConfig({ KANTEL_TEMPLATES: "on" })).toThrow(/KANTEL_TEMPLATES/);
	});

	it("is given KANTEL_SNAPSHOT_EXPIRY and the other compute switches by the Compose stack, off unless set", () => {
		const compose = readFileSync(new URL("../../../../deploy/compose/compose.yaml", import.meta.url), "utf8");
		for (const name of [
			"KANTEL_SNAPSHOT_EXPIRY",
			"KANTEL_REQUIRE_CONFINED_VMS",
			"KANTEL_HOST_LOST_AFTER_MINUTES",
			"KANTEL_OUTBOUND_ALLOW",
			"KANTEL_SEAL_STORED_SECRETS",
			"KANTEL_SECRETS_KEY",
			"KANTEL_SECRETS_OTHER_KEYS",
			"KANTEL_TEMPLATES",
			"KANTEL_MOUNTS",
			"KANTEL_ACCOUNT_HOSTS",
		]) {
			expect(compose).toContain(`${name}: \${${name}:-}`);
		}
	});

	it("turns snapshot expiry on only for KANTEL_SNAPSHOT_EXPIRY=on, off by default, on the stub or on hosts", () => {
		expect(computeConfig({})).toEqual({});
		expect(computeConfig({ KANTEL_SNAPSHOT_EXPIRY: "off" })).toEqual({});
		expect(computeConfig({ KANTEL_SNAPSHOT_EXPIRY: "on" })).toEqual({ snapshotExpiry: true });
		expect(
			computeConfig({ KANTEL_SNAPSHOT_EXPIRY: "on", KANTEL_COMPUTE_PUBLIC_URL: "http://127.0.0.1:58090" }),
		).toMatchObject({ snapshotExpiry: true, hosts: { publicUrl: "http://127.0.0.1:58090" } });
		expect(() => computeConfig({ KANTEL_SNAPSHOT_EXPIRY: "yes" })).toThrow(/KANTEL_SNAPSHOT_EXPIRY/);
	});

	it("asks shared hosts to confine their VMs only for KANTEL_REQUIRE_CONFINED_VMS=on", () => {
		expect(computeConfig({ KANTEL_REQUIRE_CONFINED_VMS: "off" })).toEqual({});
		expect(computeConfig({ KANTEL_REQUIRE_CONFINED_VMS: "on" })).toEqual({ requireConfinedVms: true });
		expect(() => computeConfig({ KANTEL_REQUIRE_CONFINED_VMS: "true" })).toThrow(/KANTEL_REQUIRE_CONFINED_VMS/);
	});

	it("opens with the keys in KANTEL_SECRETS_OTHER_KEYS, none by default, and stops on one that isn't a key", () => {
		const [one, two, three] = [1, 2, 3].map((fill) => Buffer.alloc(32, fill).toString("base64"));
		expect(computeConfig({ KANTEL_SECRETS_KEY: one, KANTEL_SECRETS_OTHER_KEYS: "" })).toEqual({});
		expect(computeConfig({ KANTEL_SECRETS_KEY: one, KANTEL_SECRETS_OTHER_KEYS: `${two},${three}` })).toEqual({
			otherSecretsKeys: [two, three],
		});
		const wrong = { KANTEL_SECRETS_KEY: one, KANTEL_SECRETS_OTHER_KEYS: "hunter2" };
		expect(() => computeConfig(wrong)).toThrow(/KANTEL_SECRETS_OTHER_KEYS must be 32 bytes/);
		expect(() => computeConfig({ KANTEL_SECRETS_OTHER_KEYS: two })).toThrow(/needs KANTEL_SECRETS_KEY/);
	});

	it("seals stored secrets only for KANTEL_SEAL_STORED_SECRETS=on, off by default, and stops on anything else", () => {
		expect(computeConfig({ KANTEL_SEAL_STORED_SECRETS: "off" })).toEqual({});
		expect(computeConfig({ KANTEL_SEAL_STORED_SECRETS: "on" })).toEqual({ sealStoredSecrets: "on" });
		expect(computeConfig({ KANTEL_SEAL_STORED_SECRETS: "undo" })).toEqual({ sealStoredSecrets: "undo" });
		expect(() => computeConfig({ KANTEL_SEAL_STORED_SECRETS: "yes" })).toThrow(/KANTEL_SEAL_STORED_SECRETS/);
	});

	it("reads KANTEL_HOST_LOST_AFTER_MINUTES as minutes, left out unset, and stops on anything else", () => {
		expect(computeConfig({ KANTEL_HOST_LOST_AFTER_MINUTES: "" })).toEqual({});
		expect(computeConfig({ KANTEL_HOST_LOST_AFTER_MINUTES: "10" })).toEqual({ hostLostAfterMs: 600_000 });
		expect(
			computeConfig({ KANTEL_HOST_LOST_AFTER_MINUTES: "2", KANTEL_COMPUTE_PUBLIC_URL: "http://127.0.0.1:58090" }),
		).toMatchObject({ hostLostAfterMs: 120_000, hosts: { publicUrl: "http://127.0.0.1:58090" } });
		for (const bad of ["0", "5m", "soon"]) {
			expect(() => computeConfig({ KANTEL_HOST_LOST_AFTER_MINUTES: bad })).toThrow(/KANTEL_HOST_LOST_AFTER_MINUTES/);
		}
	});

	it("sends webhooks to its own network only where KANTEL_OUTBOUND_ALLOW says, and names those it doesn't at start", async () => {
		expect(computeConfig({ KANTEL_OUTBOUND_ALLOW: " " })).toEqual({});
		expect(() => computeConfig({ KANTEL_OUTBOUND_ALLOW: "http://collector" })).toThrow(/KANTEL_OUTBOUND_ALLOW/);

		const received: string[] = [];
		const receiver = createServer((request, response) => {
			received.push(request.url ?? "");
			response.writeHead(204).end();
		});
		await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
		cleanups.push(async () => void receiver.close());
		const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/in`;

		const store = createMemoryStore();
		const components = createGatewayComponents();
		cleanups.push(() => components.close());
		const authenticator = createAuthenticator({ identity: components.identity, providers: [] });
		const started = async (env: NodeJS.ProcessEnv) => {
			const config = computeConfig(env);
			const compute = await gatewayCompute({
				authenticator,
				store,
				superAdminKey: "ksk_outboundtest",
				...(config.outboundAllow === undefined ? {} : { outboundAllow: config.outboundAllow }),
			});
			cleanups.push(() => compute.close());
			return createKantelClient({
				baseUrl: "http://gateway.test/v1",
				token: compute.superAdminKey,
				fetch: async (input, init) =>
					(await compute.api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
			});
		};
		const allowed = await started({ KANTEL_OUTBOUND_ALLOW: "127.0.0.0/8" });
		const { webhook } = await allowed.createWebhook({ name: "hook", url, events: ["sandbox.created"] });
		expect(await allowed.testWebhook(webhook.id)).toMatchObject({ state: "delivered", lastStatus: 204 });

		// The same records under a gateway without the setting, as an install upgraded from before it has them.
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			const refusing = await started({});
			await eventually(() =>
				expect(warn.mock.calls.flat().join()).toMatch(new RegExp(`${webhook.id}.*127\\.0\\.0\\.1`)),
			);
			await expect(refusing.createWebhook({ name: "two", url, events: ["sandbox.created"] })).rejects.toMatchObject({
				code: "invalid",
			});
			expect((await refusing.testWebhook(webhook.id)).lastError).toMatch(/^Not sent: /);
			expect((await refusing.getWebhook(webhook.id)).enabled).toBe(true);
			expect(received).toEqual(["/in"]);
		} finally {
			warn.mockRestore();
		}
	});

	it("asks hosts to update only for KANTEL_HOST_VERSION, from its GitHub Release by default", () => {
		const env = { KANTEL_COMPUTE_BACKEND: "hosts", KANTEL_PUBLIC_URL: "https://kantel.example.com" };
		expect(computeConfig(env)?.hosts?.desiredVersion).toBeUndefined();
		expect(computeConfig({ ...env, KANTEL_HOST_VERSION: "0.2.0" })?.hosts).toMatchObject({
			desiredVersion: "0.2.0",
			updateUrl: "https://github.com/lleverage-ai/kantel/releases/download/v{version}/kantel-host-{os}-{arch}",
		});
		expect(
			computeConfig({ ...env, KANTEL_HOST_VERSION: "0.2.0", KANTEL_HOST_UPDATE_URL: "https://dl.example/{version}" })
				?.hosts?.updateUrl,
		).toBe("https://dl.example/{version}");
	});

	it("reads the latest release to flag out-of-date hosts, unless KANTEL_HOST_VERSION names one or it's off", () => {
		const env = { KANTEL_COMPUTE_BACKEND: "hosts", KANTEL_PUBLIC_URL: "https://kantel.example.com" };
		expect(computeConfig(env)?.hosts?.releasesUrl).toBe(DEFAULT_HOST_RELEASES_URL);
		expect(computeConfig({ ...env, KANTEL_HOST_RELEASES: "OFF" })?.hosts?.releasesUrl).toBeUndefined();
		expect(computeConfig({ ...env, KANTEL_HOST_RELEASES: "https://dl.example/latest.json" })?.hosts?.releasesUrl).toBe(
			"https://dl.example/latest.json",
		);
		// A version the operator set is the one hosts run: the release isn't read.
		expect(computeConfig({ ...env, KANTEL_HOST_VERSION: "0.2.0" })?.hosts?.releasesUrl).toBeUndefined();
		expect(() => computeConfig({ ...env, KANTEL_HOST_RELEASES: "latest.json" })).toThrow(/KANTEL_HOST_RELEASES/);
		// The release check's bearer, trimmed; empty is none.
		const token = "t".repeat(64);
		expect(computeConfig({ ...env, KANTEL_RELEASE_CHECK_TOKEN: ` ${token}\n` })?.hosts?.releaseToken).toBe(token);
		expect(computeConfig({ ...env, KANTEL_RELEASE_CHECK_TOKEN: " " })?.hosts).not.toHaveProperty("releaseToken");
	});

	it("points hosts at Kantel's published images unless KANTEL_COMPUTE_IMAGES says otherwise", () => {
		const env = {
			KANTEL_COMPUTE_BACKEND: "hosts",
			KANTEL_PUBLIC_URL: "https://kantel.example.com",
		};
		expect(DEFAULT_HOST_IMAGES).toMatch(
			/^https:\/\/github\.com\/lleverage-ai\/kantel\/releases\/download\/host-images-/,
		);
		expect(computeConfig(env)?.hosts?.images).toBe(DEFAULT_HOST_IMAGES);
		expect(computeConfig({ ...env, KANTEL_COMPUTE_IMAGES: "/srv/images" })?.hosts?.images).toBe("/srv/images");
		expect(computeConfig({ ...env, KANTEL_COMPUTE_IMAGES: "off" })?.hosts?.images).toBeUndefined();
	});

	it("takes a domain for exposed ports that isn't the gateway's own name or a parent of it", () => {
		const env = {
			KANTEL_COMPUTE_BACKEND: "hosts",
			KANTEL_PUBLIC_URL: "https://kantel.example.com",
		};
		expect(computeConfig({ ...env, KANTEL_COMPUTE_PORTS_DOMAIN: "*.Kantel-Ports.example." })?.hosts?.portsDomain).toBe(
			"kantel-ports.example",
		);
		for (const domain of ["kantel.example.com", "example.com", "not a domain", "-x.example"]) {
			expect(() => computeConfig({ ...env, KANTEL_COMPUTE_PORTS_DOMAIN: domain })).toThrow(
				/KANTEL_COMPUTE_PORTS_DOMAIN/,
			);
		}
		expect(computeConfig(env)?.hosts?.portsDomain).toBeUndefined();
	});

	it("tells the caller the ports domain as the domain sandboxes are under, and names none without one", async () => {
		const components = createGatewayComponents();
		cleanups.push(() => components.close());
		const authenticator = createAuthenticator({
			identity: components.identity,
			providers: [kantelSessionProvider({ sessions: components.otp.sessions })],
		});
		for (const [portsDomain, named] of [
			["kantel-ports.example", "kantel-ports.example"],
			[undefined, undefined],
		] as const) {
			const config = { publicUrl: "https://kantel.example.com", ...(portsDomain === undefined ? {} : { portsDomain }) };
			const service = gatewayHosts(config, createMemoryHostStore(), () => undefined);
			cleanups.push(async () => service.close());
			const compute = await gatewayCompute({
				authenticator,
				hosts: gatewayRelay(config, service, createMemoryRelayStore()),
			});
			cleanups.push(() => compute.close());
			const gateway = createGateway({ components, authenticator, compute: compute.api });
			cleanups.push(() => gateway.close());
			const admin = createKantelClient({
				baseUrl: "http://gateway.test/v1",
				token: compute.superAdminKey,
				fetch: (input, init) => gateway.fetch(new Request(input, init)),
			});
			expect((await admin.getCaller()).sandboxDomain).toBe(named);
		}
	});

	it("lets a host register with a join token the API minted, through the gateway, with no sign-in", async () => {
		const components = createGatewayComponents();
		cleanups.push(() => components.close());
		const authenticator = createAuthenticator({
			identity: components.identity,
			providers: [kantelSessionProvider({ sessions: components.otp.sessions })],
		});
		const config = { publicUrl: "https://kantel.example.com" };
		const service = gatewayHosts(config, createMemoryHostStore(), () => undefined);
		cleanups.push(async () => service.close());
		const relay = createMemoryRelayStore();
		const compute = await gatewayCompute({
			authenticator,
			hosts: gatewayRelay(config, service, relay),
		});
		cleanups.push(() => compute.close());
		const gateway = createGateway({
			components,
			authenticator,
			compute: compute.api,
			...(compute.hostRoutes === undefined ? {} : { computeHosts: compute.hostRoutes }),
		});
		cleanups.push(() => gateway.close());
		const admin = createKantelClient({
			baseUrl: "http://gateway.test/v1",
			token: compute.superAdminKey,
			fetch: (input, init) => gateway.fetch(new Request(input, init)),
		});
		const token = await admin.createHostJoinToken({ name: "box" });
		const register = () =>
			gateway.fetch(
				new Request("http://gateway.test/v1/hosts/register", {
					method: "POST",
					headers: { "content-type": "application/json" },
					// As kantel-host 0.1.0-dev sends it: Go's nil map is null.
					body: JSON.stringify({ token: token.token, labels: null }),
				}),
			);
		const first = await register();
		expect(first.status).toBe(201);
		const { hostId, credential } = (await first.json()) as { hostId: string; credential: string };
		expect(credential).toMatch(/^khc_/);
		expect((await register()).status).toBe(403);
		expect((await service.get(hostId)).name).toBe("box");
		const hosts = (await admin.listHosts()).items;
		expect(hosts.map((host) => [host.id, host.state])).toEqual([[hostId, "unreachable"]]);
		// The registry's own admin routes aren't served: the API's are.
		const images = await gateway.fetch(new Request("http://gateway.test/v1/hosts/images/manifest.json"));
		expect(images.status).toBe(404);

		// A desktop's page answers only a live desktop ticket the relay issued, with no sign-in.
		const tickets = createTunnelTickets(relay);
		const ticket = (port: number, desktop?: "control" | "view", expiresAt = Date.now() + 60_000, grantee?: string) =>
			tickets.issue({
				sandboxId: "sbx_1",
				port,
				expiresAt,
				...(desktop === undefined ? {} : { desktop }),
				...(grantee === undefined ? {} : { grantee }),
			});
		const view = (path: string) => gateway.fetch(new Request(`http://gateway.test/v1/hosts/desktop/${path}`));
		const bare = await view(await ticket(6080, "view"));
		expect(bare.status).toBe(308);
		// No such sandbox on any host: the ticket is good, but there is no page to check and serve.
		expect((await view(`${await ticket(6080, "control")}/`)).status).toBe(502);
		expect((await view(`${await ticket(6080)}/`)).status).toBe(404);
		expect((await view(`${await ticket(22, "control")}/`)).status).toBe(404);
		expect((await view(`${await ticket(6080, "control", Date.now() - 1)}/`)).status).toBe(404);
		const elsewhere = await createTunnelTickets(createMemoryRelayStore()).issue({
			sandboxId: "sbx_1",
			port: 6080,
			expiresAt: Date.now() + 60_000,
			desktop: "control",
		});
		expect((await view(`${elsewhere}/`)).status).toBe(404);
		// Given to a key since revoked: no page.
		const gone = JSON.stringify({ kind: "key", keyId: "key_gone" });
		expect((await view(`${await ticket(6080, "control", undefined, gone)}/`)).status).toBe(404);
		// noVNC's page is gone with its route.
		expect(
			(await gateway.fetch(new Request(`http://gateway.test/v1/hosts/view/${await ticket(5901)}`))).status,
		).not.toBe(200);
	});

	it("turns account hosts on only for KANTEL_ACCOUNT_HOSTS=experimental, with hosts", () => {
		const env = { KANTEL_COMPUTE_BACKEND: "hosts", KANTEL_PUBLIC_URL: "https://kantel.example.com" };
		expect(computeConfig(env)?.hosts?.accountHosts).toBeUndefined();
		expect(computeConfig({ ...env, KANTEL_ACCOUNT_HOSTS: "off" })?.hosts?.accountHosts).toBeUndefined();
		expect(computeConfig({ ...env, KANTEL_ACCOUNT_HOSTS: " Experimental " })?.hosts?.accountHosts).toBe(true);
		expect(() => computeConfig({ ...env, KANTEL_ACCOUNT_HOSTS: "on" })).toThrow(/KANTEL_ACCOUNT_HOSTS/);
		// On the stub there are no hosts to add: nothing to turn on.
		expect(computeConfig({ KANTEL_ACCOUNT_HOSTS: "experimental" })).toEqual({});
	});

	it("turns mounts on only for KANTEL_MOUNTS=experimental, with either backend", () => {
		const env = { KANTEL_COMPUTE_BACKEND: "hosts", KANTEL_PUBLIC_URL: "https://kantel.example.com" };
		expect(computeConfig(env).mounts).toBeUndefined();
		expect(computeConfig({ ...env, KANTEL_MOUNTS: "off" }).mounts).toBeUndefined();
		expect(computeConfig({ ...env, KANTEL_MOUNTS: "" }).mounts).toBeUndefined();
		expect(computeConfig({ ...env, KANTEL_MOUNTS: " Experimental " }).mounts).toBe(true);
		expect(() => computeConfig({ ...env, KANTEL_MOUNTS: "on" })).toThrow(/KANTEL_MOUNTS/);
		// On the stub too: bundles, file URLs and archives work there.
		expect(computeConfig({ KANTEL_MOUNTS: "experimental" })).toEqual({ mounts: true });
		expect(computeConfig({ KANTEL_COMPUTE_BACKEND: "stub", KANTEL_MOUNTS: "OFF" })).toEqual({});
		expect(() => computeConfig({ KANTEL_MOUNTS: "yes" })).toThrow(/KANTEL_MOUNTS/);
	});

	it("serves mounts' routes only when they are on", async () => {
		const components = createGatewayComponents();
		cleanups.push(() => components.close());
		const authenticator = createAuthenticator({
			identity: components.identity,
			providers: [kantelSessionProvider({ sessions: components.otp.sessions })],
		});
		const bundles = async (on: boolean) => {
			const compute = await gatewayCompute({ authenticator, ...(on ? { mounts: {} } : {}) });
			cleanups.push(() => compute.close());
			const gateway = createGateway({ components, authenticator, compute: compute.api });
			cleanups.push(() => gateway.close());
			const response = await gateway.fetch(
				new Request("http://gateway.test/v1/bundles", {
					headers: { authorization: `Bearer ${compute.superAdminKey}` },
				}),
			);
			return { status: response.status, binding: compute.binding };
		};
		const off = await bundles(false);
		expect(off.status).toBe(501);
		expect(off.binding).not.toContain("mounts");
		const on = await bundles(true);
		expect(on.binding).toContain("mounts on with bundles in memory");
		expect(on.status).not.toBe(501);
	});

	it("lets a signed-in person who isn't a super-admin add a host of their own, with account hosts on", async () => {
		const components = createGatewayComponents();
		cleanups.push(() => components.close());
		const seeded = await bootstrap(components, { organisation: "Compute", project: "compute" });
		const authenticator = createAuthenticator({
			identity: components.identity,
			providers: [kantelSessionProvider({ sessions: components.otp.sessions })],
		});
		const serveWith = async (accountHosts: boolean) => {
			const config = { publicUrl: "https://kantel.example.com", ...(accountHosts ? { accountHosts } : {}) };
			const service = gatewayHosts(config, createMemoryHostStore(), () => undefined);
			cleanups.push(async () => service.close());
			const compute = await gatewayCompute({
				authenticator,
				identity: components.identity,
				hosts: gatewayRelay(config, service, createMemoryRelayStore()),
			});
			cleanups.push(() => compute.close());
			const gateway = createGateway({
				components,
				authenticator,
				compute: compute.api,
				...(compute.hostRoutes === undefined ? {} : { computeHosts: compute.hostRoutes }),
			});
			cleanups.push(() => gateway.close());
			return { gateway, service };
		};
		const system: CallContext = { actor: { kind: "system", component: "test" }, organisationId: seeded.organisationId };
		const user = await components.identity.createUser(system, {
			name: "otto",
			email: "otto@kantel.example.com",
			externalSubject: externalSubjectOf(EMAIL_OTP_ISSUER, "otto@kantel.example.com"),
		});
		await components.identity.grantRole(system, { principal: { kind: "user", userId: user.id }, role: "operator" });
		const session = `kts_${crypto.randomUUID().replaceAll("-", "")}`;
		await components.otp.sessions.create({
			id: "s_otto",
			tokenHash: await hashSessionToken(session),
			userId: user.id,
			issuer: EMAIL_OTP_ISSUER,
			subject: "otto@kantel.example.com",
			email: "otto@kantel.example.com",
			createdAt: Date.now(),
			expiresAt: Date.now() + 3_600_000,
		});
		const as = (gateway: { fetch(request: Request): Promise<Response> }) =>
			createKantelClient({
				baseUrl: "http://gateway.test/v1",
				token: session,
				fetch: (input, init) => gateway.fetch(new Request(input, init)),
			});

		// Off (the default): 501.
		const off = as((await serveWith(false)).gateway);
		const refused = await failure(off.createAccountJoinToken({}));
		expect([refused.status, refused.code]).toEqual([501, "not_supported"]);

		const { gateway, service } = await serveWith(true);
		const otto = as(gateway);
		expect((await otto.getCaller()).superAdmin).toBe(false);
		const joinToken = await otto.createAccountJoinToken({ name: "otto-box" });
		expect(joinToken.command).toContain("--url https://kantel.example.com --token kth_");
		const registered = await gateway.fetch(
			new Request("http://gateway.test/v1/hosts/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token: joinToken.token }),
			}),
		);
		expect(registered.status).toBe(201);
		const { hostId } = (await registered.json()) as { hostId: string };
		expect((await service.get(hostId)).accountId).toBe(joinToken.accountId);
		const listed = (await otto.listAccountHosts()).items;
		expect(listed.map((host) => [host.id, host.name, host.accountId])).toEqual([
			[hostId, "otto-box", joinToken.accountId],
		]);
		// Not a super-admin: the deployment's host routes stay closed to them.
		expect((await failure(otto.listHosts())).code).toBe("forbidden");
	});

	it("serves host images by plain file name only", async () => {
		const serve = hostImages("https://images.example.com/v1/");
		const moved = await serve(new Request("http://gateway.test/v1/hosts/images/manifest.json"));
		expect(moved?.status).toBe(302);
		expect(moved?.headers.get("location")).toBe("https://images.example.com/v1/manifest.json");
		const outside = await serve(new Request("http://gateway.test/v1/hosts/images/..%2Fsecret"));
		expect(outside?.status).toBe(404);
		expect(await serve(new Request("http://gateway.test/v1/other"))).toBeUndefined();
	});

	it("makes the super-admin's key again from the secret an earlier start kept", async () => {
		const first = await serve(true);
		const secret = first.compute?.superAdminKey ?? "";
		const second = await serve(true, secret);
		expect(second.compute?.superAdminKey).toBe(secret);
		expect((await second.client(secret).getCaller()).superAdmin).toBe(true);
	});
});
