// The gateway: `bun src/gateway/main.ts` (or `pnpm --filter @kantel/selfhosted gateway`). It serves the compute plane
// and Kantel's identity, sign-in and audit APIs, and the console. Configuration is environment only:
//
//   PORT                        default 8080
//   HOST                        the address to listen on; default 0.0.0.0. 127.0.0.1 on the host's network
//   KANTEL_CONSOLE_DIR          the console's build; default apps/console/dist in this checkout
//   KANTEL_BOOTSTRAP_FILE       where the bootstrap's IDs and keys are written (mode 0600), and read back on the next
//                               start; default .harbour/bootstrap.json under the working directory. Its directory is
//                               the gateway's on disk: with KANTEL_MOUNTS, bundles' tars are kept in `bundles/` there
//   KANTEL_BUNDLES_DIR          with KANTEL_MOUNTS, where bundles' tars are kept instead. Gateway replicas over one
//                               database must share one (a shared volume): a gateway whose directory isn't the one
//                               the deployment's bundles are in refuses to upload, serve or delete them (503)
//   KANTEL_DATABASE_URL         Postgres for identity, sign-in, audit, the compute API's records and the registry of
//                               hosts (durable.ts), so they outlast a restart and gateways over one database share
//                               them; unset, everything is in memory
//   KANTEL_GATEWAY_SCHEMA       the schema their tables go in; default harbour_m1
//   KANTEL_DATABASE_CONNECT_TIMEOUT_MS, KANTEL_DATABASE_STATEMENT_TIMEOUT_MS,
//   KANTEL_DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS, KANTEL_DATABASE_KEEPALIVE_MS
//                               how long the gateway waits on Postgres, in milliseconds, 0 for no limit (durable.ts):
//                               to open a connection or get one from the pool (default 5000), for a statement
//                               (`statement_timeout`, default 30000; the gateway gives up 5 s after it), in an idle
//                               transaction (`idle_in_transaction_session_timeout`, default 30000), and the idle time
//                               before TCP keepalive starts (default 10000). A `-c` setting in the URL's `options` wins
//                               over these. At start the gateway waits for Postgres with backoff, for as long as it
//                               takes, instead of exiting
//   KANTEL_DATABASE_MAX_CONNECTIONS
//                               the most connections to Postgres this gateway's calls share, 2 to 500; default 10. It
//                               has one more, for live changes. A log line says when calls wait for one
//   KANTEL_ORGANISATION_NAME    default "Kantel"
//   KANTEL_PROJECT_NAME         default "default"
//   KANTEL_PROJECTS             comma-separated names of more projects: each made once and found by name after that,
//                               all on the bootstrap's operator key, and named with their IDs in the bootstrap file.
//                               Naming a new one issues a new key over them all and revokes the old one
//   KANTEL_SMTP_URL             where sign-in codes are sent (see mail.ts); unset, sign-in by email answers 503
//   KANTEL_MAIL_FROM            their From address; required with KANTEL_SMTP_URL
//   KANTEL_ADMIN_EMAIL          invited as an organisation admin at start, unless someone can already sign in with it,
//                               so a person can sign in by email one-time PIN (Kantel is invite-only)
//   KANTEL_PUBLIC_URL           where people reach the console, such as https://kantel.example.com: invites link to it,
//                               and hosts on other machines reach the gateway there. Default: the request's own origin
//   KANTEL_TRUSTED_PROXIES      reverse proxies whose X-Forwarded-For header sign-in rate limiting trusts: comma-separated
//                               IPv4/IPv6 addresses or CIDR ranges, such as 127.0.0.1,10.0.0.0/8. Default unset (off:
//                               X-Forwarded-For is ignored and rate limits key on the socket peer address)
//   KANTEL_GITHUB_CLIENT_ID, KANTEL_GITHUB_CLIENT_SECRET
//                               a GitHub OAuth app's client, for sign-in with GitHub; its callback URL is
//                               KANTEL_PUBLIC_URL/auth/oauth/github/callback. Both or it stays off, and it needs
//                               KANTEL_PUBLIC_URL. Invite-only as email codes are: a verified primary email that an
//                               invite or an existing user has signs in
//   KANTEL_GOOGLE_CLIENT_ID, KANTEL_GOOGLE_CLIENT_SECRET
//                               a Google OAuth client (web application), for sign-in with Google; its redirect URI is
//                               KANTEL_PUBLIC_URL/auth/oauth/google/callback. The same terms as GitHub's
//   KANTEL_COMPUTE_BACKEND, KANTEL_COMPUTE_PUBLIC_URL
//                               the compute plane's API (compute.ts, @kantel/compute), always on: accounts, sandboxes,
//                               snapshots, `ksk_` keys, webhooks, OpenTelemetry and hosts; its super-admin key is
//                               `computeKey` in the bootstrap file. Sandboxes run on machines running kantel-host
//                               (@kantel/hosts) wherever KANTEL_COMPUTE_PUBLIC_URL or KANTEL_PUBLIC_URL says where they
//                               reach the gateway, else on the stub; KANTEL_COMPUTE_BACKEND=stub picks the stub. The
//                               other settings are in compute-config.ts
//   KANTEL_REPLICA_URL          with hosts and a database, where other gateway replicas over the database reach this
//                               one (cluster.ts), such as http://10.0.3.7:8080; default this machine's first
//                               non-loopback IPv4 address on PORT. Several replicas may run behind one load balancer:
//                               a call for a host connected to another replica goes there
//
// Settings of the agent plane an older version read (S3_*, KANTEL_VAULT_CIPHER_KEY*, KANTEL_CPA_*, KANTEL_MODEL_*,
// KANTEL_BROWSER_*, KANTEL_CONNECTIONS*, KANTEL_EGRESS_*, KANTEL_SUBAGENTS and the rest) are ignored, and what they
// pointed at is left as it is.
//
// It runs on node:http, so it needs nothing Bun-specific; the image runs it on Bun.
// First: HARBOUR_* settings from before the rename still count.
import "@kantel/contracts/legacy-env";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequestTimingLogger, secretsKeyMissing } from "@kantel/compute";
import { systemContext } from "@kantel/contracts";
import { failureKind, failurePlace } from "@kantel/contracts/failure-log";
import { createAuthenticator } from "@kantel/identity/authenticator";
import { oauthClientsFromEnv } from "@kantel/identity/oauth";
import { kantelSessionProvider } from "@kantel/identity/otp";
import { replicaUrl } from "./cluster.ts";
import { type Bootstrap, bootstrap, createGatewayComponents } from "./components.ts";
import { computeInvites, gatewayCompute, gatewayRelay, withHostUpgrades } from "./compute.ts";
import { computeConfig } from "./compute-config.ts";
import {
	createDurableGatewayComponents,
	DATABASE_CONNECTIONS,
	type DatabaseTimeouts,
	type DurableConfig,
} from "./durable.ts";
import { createGateway } from "./gateway.ts";
import { createMailer, describeMail, mailConfig, plausibleAddress } from "./mail.ts";
import { listen } from "./node-http.ts";
import { parseTrustedProxies } from "./trusted-proxies.ts";

export function gatewayConfig(env: NodeJS.ProcessEnv = process.env) {
	const adminEmail = env.KANTEL_ADMIN_EMAIL?.trim() ?? "";
	if (adminEmail !== "" && !plausibleAddress(adminEmail)) throw new Error("KANTEL_ADMIN_EMAIL must be one address");
	const publicUrl = env.KANTEL_PUBLIC_URL?.trim() ?? "";
	if (publicUrl !== "" && !/^https?:\/\/[^/]+\/?$/.test(publicUrl)) {
		throw new Error("KANTEL_PUBLIC_URL must be an origin, such as https://kantel.example.com");
	}
	const trustedProxies = parseTrustedProxies(env.KANTEL_TRUSTED_PROXIES);
	return {
		compute: computeConfig(env),
		...(publicUrl === "" ? {} : { publicOrigin: new URL(publicUrl).origin }),
		...(trustedProxies.length === 0 ? {} : { trustedProxies }),
		port: Number(env.PORT ?? "8080"),
		host: env.HOST?.trim() || "0.0.0.0",
		consoleDir: env.KANTEL_CONSOLE_DIR ?? fileURLToPath(new URL("../../../console/dist", import.meta.url)),
		bootstrapFile: resolve(env.KANTEL_BOOTSTRAP_FILE ?? ".harbour/bootstrap.json"),
		organisation: env.KANTEL_ORGANISATION_NAME ?? "Kantel",
		project: env.KANTEL_PROJECT_NAME ?? "default",
		projects: projectList(env.KANTEL_PROJECTS),
		...(adminEmail === "" ? {} : { adminEmail }),
		mail: mailConfig(env),
		oauth: oauthConfig(env, publicUrl !== ""),
		durable: durableConfig(env),
	};
}

/**
 * The OAuth clients of the providers whose ID and secret are both set, or undefined when none is. They need
 * KANTEL_PUBLIC_URL (`hasPublicUrl`): set without it, the log says they are off.
 */
export function oauthConfig(env: NodeJS.ProcessEnv, hasPublicUrl: boolean) {
	const clients = oauthClientsFromEnv(env, (message) => console.warn(`[gateway] ${message.replace(/^kantel: /, "")}`));
	if (Object.keys(clients).length === 0) return undefined;
	if (!hasPublicUrl) {
		console.warn(
			"[gateway] sign-in with GitHub and Google needs KANTEL_PUBLIC_URL, their callbacks' origin; it is off",
		);
		return undefined;
	}
	return clients;
}

/**
 * Writes `content` to `path` readable by its owner only, whatever was there before: a new file with mode 0600 in the
 * same directory, renamed over the old one, so the secret never sits in a file with wider permissions.
 */
export async function writePrivateFile(path: string, content: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
		// The mode passed to writeFile is masked by the umask; set it outright.
		await chmod(temporary, 0o600);
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}

/** KANTEL_PROJECTS: comma-separated project names, each once. */
export function projectList(value: string | undefined): string[] {
	return [...new Set((value ?? "").split(",").map((name) => name.trim()))].filter((name) => name !== "");
}

/** The real components' configuration, or undefined (in memory) when KANTEL_DATABASE_URL is unset. */
export function durableConfig(env: NodeJS.ProcessEnv = process.env): DurableConfig | undefined {
	const databaseUrl = env.KANTEL_DATABASE_URL?.trim() ?? "";
	if (databaseUrl === "") return undefined;
	const maxConnections = databaseConnections(env);
	return {
		databaseUrl,
		schema: env.KANTEL_GATEWAY_SCHEMA?.trim() || "harbour_m1",
		timeouts: databaseTimeouts(env),
		...(maxConnections === undefined ? {} : { maxConnections }),
	};
}

/** KANTEL_DATABASE_MAX_CONNECTIONS, when it is set: a whole number within `DATABASE_CONNECTIONS`. */
export function databaseConnections(env: NodeJS.ProcessEnv = process.env): number | undefined {
	const value = env.KANTEL_DATABASE_MAX_CONNECTIONS?.trim() ?? "";
	if (value === "") return undefined;
	const { least, most } = DATABASE_CONNECTIONS;
	if (!/^\d{1,4}$/.test(value) || Number(value) < least || Number(value) > most) {
		throw new Error(`KANTEL_DATABASE_MAX_CONNECTIONS must be a whole number from ${least} to ${most}`);
	}
	return Number(value);
}

/** The KANTEL_DATABASE_*_MS settings that are set, each a whole number of milliseconds, 0 for no limit. */
export function databaseTimeouts(env: NodeJS.ProcessEnv = process.env): Partial<DatabaseTimeouts> {
	const settings: Record<keyof DatabaseTimeouts, string> = {
		connectMs: "KANTEL_DATABASE_CONNECT_TIMEOUT_MS",
		statementMs: "KANTEL_DATABASE_STATEMENT_TIMEOUT_MS",
		idleInTransactionMs: "KANTEL_DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS",
		keepAliveMs: "KANTEL_DATABASE_KEEPALIVE_MS",
	};
	const timeouts: Partial<Record<keyof DatabaseTimeouts, number>> = {};
	for (const [key, name] of Object.entries(settings) as [keyof DatabaseTimeouts, string][]) {
		const value = env[name]?.trim() ?? "";
		if (value === "") continue;
		if (!/^\d{1,10}$/.test(value) || Number(value) > 2_147_483_647) {
			throw new Error(`${name} must be a whole number of milliseconds (0 for no limit)`);
		}
		timeouts[key] = Number(value);
	}
	return timeouts;
}

/** What the last start wrote to the bootstrap file, if anything readable; an older version's file reads the same. */
export async function readBootstrap(path: string): Promise<Bootstrap | undefined> {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<Bootstrap>;
		const fields = ["organisationId", "projectId", "apiKey"] as const;
		return fields.every((field) => typeof parsed[field] === "string") ? (parsed as Bootstrap) : undefined;
	} catch {
		return undefined;
	}
}

export async function serveGateway(cfg = gatewayConfig()) {
	const computeHosts = cfg.compute.hosts;
	const components =
		cfg.durable === undefined
			? createGatewayComponents(computeHosts === undefined ? {} : { computeHosts })
			: await createDurableGatewayComponents({
					...cfg.durable,
					...(computeHosts === undefined ? {} : { computeHosts, replicaUrl: replicaUrl(process.env, cfg.port) }),
				});
	const previous = await readBootstrap(cfg.bootstrapFile);
	let seeded = await bootstrap(
		components,
		{
			organisation: cfg.organisation,
			project: cfg.project,
			projects: cfg.projects,
			...(cfg.adminEmail === undefined ? {} : { adminEmail: cfg.adminEmail }),
		},
		previous,
	);
	// The compute plane signs people in as the gateway does, so it and the gateway share one authenticator.
	const authenticator = createAuthenticator({
		identity: components.identity,
		providers: [kantelSessionProvider({ sessions: components.otp.sessions })],
	});
	// With hosts: the registry of hosts, and the relay's tickets and exposed ports, kept with the gateway's records.
	const hosts =
		components.computeHosts === undefined || computeHosts === undefined || components.relayStore === undefined
			? undefined
			: gatewayRelay(
					computeHosts,
					components.computeHosts,
					components.relayStore,
					components.cluster === undefined ? {} : { cluster: components.cluster },
				);
	const sessions = components.otp.sessions;
	const secretsKey = process.env.KANTEL_SECRETS_KEY?.trim() || undefined;
	// Users are told only that protected values aren't supported here; the operator is told why, and what turns them on.
	if (secretsKey === undefined && components.computeStore?.persistent === true) {
		const how = "Add it to the control plane's settings: 32 random bytes in base64, from openssl rand -base64 32";
		console.warn(`[gateway] ${secretsKeyMissing(how).replace(/^kantel: /, "")}`);
	}
	// Bun's `fetch`, which sent them before, took these; a connection made to a checked address doesn't go through one.
	if ((process.env.HTTPS_PROXY ?? process.env.https_proxy ?? "") !== "") {
		console.warn(
			"[gateway] HTTPS_PROXY is set, but webhooks and OpenTelemetry exports connect directly, not through it",
		);
	}
	// One mailer for sign-in codes and both kinds of invite: the deployment's organisation's and a compute organisation's.
	const mailer = cfg.mail === undefined ? undefined : createMailer(cfg.mail);
	const onRequest = createRequestTimingLogger();
	const { hosts: _hosts, mounts, ...settings } = cfg.compute;
	const compute = await gatewayCompute({
		...settings,
		authenticator,
		identity: components.identity,
		onRequest,
		sessionLive: async (session) => (await sessions.find(session, Date.now())) !== undefined,
		// Someone who deletes their account is signed out, then forgotten by sign-in.
		deletePerson: async (userId) => {
			await sessions.deleteForUser(userId);
			await components.identity.deleteUser(systemContext("compute"), userId);
		},
		...(previous?.computeKey === undefined ? {} : { superAdminKey: previous.computeKey }),
		...(cfg.publicOrigin === undefined ? {} : { publicUrl: cfg.publicOrigin }),
		...(hosts === undefined ? {} : { hosts }),
		...(components.computeStore === undefined ? {} : { store: components.computeStore }),
		...(components.liveRelay === undefined ? {} : { liveRelay: components.liveRelay }),
		...(secretsKey === undefined ? {} : { secretsKey }),
		// KANTEL_BUNDLES_DIR, else beside the bootstrap file: the directory the gateway keeps on disk (Compose's
		// gatewaystate volume).
		...(mounts === true
			? {
					mounts: {
						bundlesDir: process.env.KANTEL_BUNDLES_DIR?.trim()
							? resolve(process.env.KANTEL_BUNDLES_DIR.trim())
							: join(dirname(cfg.bootstrapFile), "bundles"),
					},
				}
			: {}),
		...(mailer === undefined ? {} : { invites: computeInvites(mailer, cfg.publicOrigin, components.identity) }),
	});
	seeded = { ...seeded, computeKey: compute.superAdminKey };
	console.log(
		`[gateway] compute plane on: ${compute.binding}; the super-admin's key is computeKey in ${cfg.bootstrapFile}`,
	);
	await writePrivateFile(cfg.bootstrapFile, `${JSON.stringify(seeded, null, "\t")}\n`);

	const gateway = createGateway({
		components,
		authenticator,
		compute: compute.api,
		onRequest,
		...(compute.hostRoutes === undefined ? {} : { computeHosts: compute.hostRoutes }),
		...(compute.portRoutes === undefined ? {} : { computePorts: compute.portRoutes }),
		consoleDir: cfg.consoleDir,
		...(cfg.mail === undefined || mailer === undefined ? {} : { mail: describeMail(cfg.mail), mailer }),
		...(cfg.publicOrigin === undefined ? {} : { publicOrigin: cfg.publicOrigin }),
		...(cfg.trustedProxies === undefined ? {} : { trustedProxies: cfg.trustedProxies }),
		...(cfg.oauth === undefined ? {} : { oauth: cfg.oauth }),
	});
	const onUpgrade = withHostUpgrades(hosts, undefined);
	const server = await listen(gateway.fetch, cfg.port, {
		host: cfg.host,
		...(onUpgrade === undefined ? {} : { onUpgrade }),
	});
	console.log(
		`[gateway] listening on ${server.port}; organisation ${seeded.organisationId}, project ${seeded.projectId}` +
			`${seeded.projects === undefined ? "" : `, projects ${JSON.stringify(seeded.projects)}`}; ` +
			`bootstrap key in ${cfg.bootstrapFile}; bindings ${JSON.stringify(components.bindings)}; ` +
			`mail ${cfg.mail === undefined ? "off" : JSON.stringify(describeMail(cfg.mail))}; ` +
			`sign-in with ${cfg.oauth === undefined ? "no provider" : Object.keys(cfg.oauth).join(" and ")}`,
	);

	const shutdown = async () => {
		await compute.close();
		await gateway.close();
		await server.close();
		await components.close();
		process.exit(0);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
	// A failure nothing waited for would end the process, and every host's link and request with it. It is a bug to fix
	// where it is, and logged for that. One as the gateway starts, before this, still ends it.
	process.on("unhandledRejection", (error) => {
		console.error(`[gateway] a failure nothing waited for (${failureKind(error)})${failurePlace(error)}`);
	});
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await serveGateway();
}
