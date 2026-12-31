/**
 * The gateway's configuration, read from the Worker's vars and secrets. The vars aren't secret: the Access team domain
 * and AUD tag are what every visitor's token already names, and the admin email only invites someone Access must still
 * let in. The OAuth clients' secrets and KANTEL_SECRETS_KEY are Worker secrets, never vars.
 */
import {
	DEFAULT_BASE_IMAGE_INDEX,
	experimentalSwitch,
	hostLostAfterSetting,
	parseOtherKeys,
	parseSealMode,
	parseSecretsKey,
	SEAL_STORED_SETTING,
	type SealMode,
} from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import { DEFAULT_HOST_RELEASES_URL } from "@kantel/hosts/releases";
import { type OAuthClients, oauthClientsFromEnv } from "@kantel/identity/oauth";

export interface GatewayVars {
	readonly KANTEL_ACCESS_TEAM_DOMAIN?: string;
	readonly KANTEL_ACCESS_AUD?: string;
	readonly KANTEL_ADMIN_EMAIL?: string;
	/** The first admin's name, as the console shows it. Default their email. */
	readonly KANTEL_ADMIN_NAME?: string;
	/** The domain sandboxes' port URLs are under, `{port}-{subdomain}.{domain}`. Default `HOSTED_PORTS_DOMAIN`. */
	readonly KANTEL_COMPUTE_PORTS_DOMAIN?: string;
	/**
	 * The public origin, such as `https://app.kantel.dev`: a hostname with no Cloudflare Access in front, where people
	 * sign in with an email code (with KANTEL_SIGN_IN_FROM) and anyone may sign up into a personal space of their own.
	 * With KANTEL_ACCOUNT_HOSTS it is also the origin hosts dial. Unset: the Worker answers only behind Access, as before.
	 */
	readonly KANTEL_PUBLIC_URL?: string;
	/** The address sign-in codes and invites are sent from, through the `SIGN_IN_MAIL` binding. */
	readonly KANTEL_SIGN_IN_FROM?: string;
	/** How many sign-in codes and invites the Worker sends a day (UTC), at most. Default `DEFAULT_DAILY_MAIL_CAP`. */
	readonly KANTEL_SIGN_IN_DAILY_CAP?: string;
	/**
	 * Account hosts (experimental): `experimental` lets accounts add machines of their own, which dial out to this
	 * Worker at KANTEL_PUBLIC_URL and run only that account's sandboxes. Unset, empty or `off`: off, and nothing about
	 * the Worker changes.
	 */
	readonly KANTEL_ACCOUNT_HOSTS?: string;
	/**
	 * With account hosts (experimental): the hosts whose links objects of their own hold (`HOST-OBJECTS.md`), as `on` for
	 * all of them, or their IDs separated by commas or spaces. Unset, empty or `off`: none, and the stack object holds
	 * every link.
	 */
	readonly KANTEL_HOST_OBJECTS?: string;
	/**
	 * With account hosts: where the latest kantel-host release is read, hourly, to say which hosts are out of date and
	 * update one from the console. Default Kantel's latest GitHub Release; `off` reads none.
	 */
	readonly KANTEL_HOST_RELEASES?: string;
	/**
	 * With account hosts and the latest release read: the shared secret the release workflow sends as its bearer to
	 * `POST /v1/hosts/releases/check` once it publishes a release, so hosts behind it show as out of date at once. A
	 * Worker secret (`wrangler secret put KANTEL_RELEASE_CHECK_TOKEN`), the same value as the repository's Actions secret
	 * of that name. Unset, or under 32 characters: every call there is refused, and the release is read hourly as before.
	 */
	readonly KANTEL_RELEASE_CHECK_TOKEN?: string;
	/**
	 * Image patching (experimental): `experimental` reads the base image index CI publishes, so sandboxes and saved
	 * snapshots say how far behind their base is, `restart-on-latest` and the admin's image list are served, and account
	 * hosts are told the host images to fetch. Unset, empty or `off`: off, and those routes answer not_supported.
	 */
	readonly KANTEL_IMAGE_PATCHING?: string;
	/** With image patching: where the base image index is read, an http(s) URL. Default `DEFAULT_BASE_IMAGE_INDEX`. */
	readonly KANTEL_BASE_IMAGE_INDEX?: string;
	/**
	 * Sign-in with GitHub and with Google on the public origin, beside email codes: each provider's OAuth client, Worker
	 * secrets (`scripts/vault-secrets.ts`), never vars. A provider is on with both its ID and secret, and email sign-in.
	 */
	readonly KANTEL_GITHUB_CLIENT_ID?: string;
	readonly KANTEL_GITHUB_CLIENT_SECRET?: string;
	readonly KANTEL_GOOGLE_CLIENT_ID?: string;
	readonly KANTEL_GOOGLE_CLIENT_SECRET?: string;
	/**
	 * Templates (experimental): `experimental` turns on versioned microVM profiles whose snapshots are built in the
	 * background (`/v1/templates`). Unset, empty or `off`: off, and their routes answer `not_supported`.
	 */
	readonly KANTEL_TEMPLATES?: string;
	/**
	 * GitHub Actions runners (experimental): `experimental` turns on `/v1/github-runners`, GitHub Apps whose
	 * `workflow_job` webhooks get an ephemeral microVM runner each. Unset, empty or `off`: off.
	 */
	readonly KANTEL_GITHUB_RUNNERS?: string;
	/** Sticky disks (experimental): `experimental` turns on `/v1/sticky-disks`. Unset, empty or `off`: off. */
	readonly KANTEL_STICKY_DISKS?: string;
	/**
	 * Expiry of automatic snapshots: `on` deletes them past their `expiresAt`, on hosts that keep their own copies.
	 * Unset, empty or `off`: off. The deployment runs one stack object, so it is on (the first pass waits 15 minutes
	 * after the object starts, past a deploy's overlap with the instance it replaces).
	 */
	readonly KANTEL_SNAPSHOT_EXPIRY?: string;
	/** `on` puts new microVMs only on shared hosts that say they confine each VM's process. Unset, empty or `off`: off. */
	readonly KANTEL_REQUIRE_CONFINED_VMS?: string;
	/**
	 * How long a host may stay disconnected before it counts as lost, in minutes (at least 1): its sandboxes move to
	 * `lost`, and it deletes them when it connects again. Unset or empty: 5.
	 */
	readonly KANTEL_HOST_LOST_AFTER_MINUTES?: string;
	/**
	 * The key environments' protected variables and secret files (and bucket sources' credentials) are sealed with in the
	 * stack object's SQLite, as self-hosted's (`@kantel/compute/secrets`): 32 random bytes in base64, a Worker secret set
	 * with `wrangler secret put KANTEL_SECRETS_KEY` (README). Unset: they are refused, and plain variables still work.
	 * Losing it loses every value sealed with it.
	 */
	readonly KANTEL_SECRETS_KEY?: string;
	/**
	 * Keys, separated by commas, that open what they sealed while KANTEL_SECRETS_KEY is changed (README): a Worker secret
	 * too. What they sealed is sealed again with KANTEL_SECRETS_KEY in the background.
	 */
	readonly KANTEL_SECRETS_OTHER_KEYS?: string;
	/**
	 * Whether webhooks' signing secrets and the header values of telemetry exports and proxies' upstreams are kept sealed
	 * with that key: `on`, `undo` (opened again, before a rollback past the version that reads them sealed) or `off`, the
	 * default. `on` and `undo` need the key.
	 */
	readonly KANTEL_SEAL_STORED_SECRETS?: string;
}

/**
 * Mail a day, at most: 100 a day stays inside the 3,000 a month Workers Paid includes for Email Sending, so open sign-up
 * can't run up a bill however it is used.
 */
export const DEFAULT_DAILY_MAIL_CAP = 100;

/**
 * Kantel's hosted ports domain (4 Nov 2026): `kantel.run`, a registrable domain of its own, apart from the console's
 * (`app.kantel.dev`, `harbour.myslop.app`). A port's page is therefore never the same site as the console: it can't set
 * a cookie the console reads, and the console's cross-site refusal (`@kantel/identity/csrf`) refuses its writes. Port
 * names are one label under it (`3000-brave-otter-ab12cd.kantel.run`), so Cloudflare's Universal SSL certificate
 * (`kantel.run`, `*.kantel.run`) covers every one. kantel.run isn't on the Public Suffix List, so port names are one
 * site with each other: a sandbox's page can set cookies for all of kantel.run. A deployment of this Worker on another
 * domain sets KANTEL_COMPUTE_PORTS_DOMAIN to its own.
 */
export const HOSTED_PORTS_DOMAIN = "kantel.run";

/**
 * The ports domain from KANTEL_COMPUTE_PORTS_DOMAIN as `gatewayConfig` reads it (`*.` and trailing dots taken off,
 * lower case), else `HOSTED_PORTS_DOMAIN`. Never throws: routing asks it before the stack has checked the value.
 */
export function portsDomainOf(vars: Pick<GatewayVars, "KANTEL_COMPUTE_PORTS_DOMAIN">): string {
	const domain = normalisedDomain(vars.KANTEL_COMPUTE_PORTS_DOMAIN);
	return domain === "" ? HOSTED_PORTS_DOMAIN : domain;
}

/**
 * Whether `hostname` is under the ports domain: an exposed port's name, `{port}-{subdomain}.{domain}`. Any name under it
 * counts, however deep, so none of them ever reaches the console or the API; the stack answers a name that isn't a
 * port's with a 404 (`src/compute.ts` `servePort`).
 */
export function isPortName(hostname: string, domain: string): boolean {
	return hostname.toLowerCase().replace(/\.$/, "").endsWith(`.${domain}`);
}

const normalisedDomain = (value: string | undefined): string =>
	trimmed(value)
		.toLowerCase()
		.replace(/^\*?\.+|\.+$/g, "");

export interface GatewayConfig {
	/** Cloudflare Access, when people may sign in. Without it only API keys authenticate. */
	readonly access?: { readonly teamDomain: string; readonly audience: string };
	/** The person invited as the organisation's first admin. */
	readonly adminEmail?: string;
	/** The first admin's name; only used when the bootstrap invites them. */
	readonly adminName?: string;
	/** The domain port URLs are under, from KANTEL_COMPUTE_PORTS_DOMAIN. Absent, `HOSTED_PORTS_DOMAIN`. */
	readonly portsDomain?: string;
	/** Account hosts, when on: where hosts reach this Worker, and where the latest kantel-host is read (absent, off). */
	readonly accountHosts?: {
		readonly publicUrl: string;
		readonly releasesUrl?: string;
		/** KANTEL_RELEASE_CHECK_TOKEN, with `releasesUrl`: the bearer `POST /v1/hosts/releases/check` takes. */
		readonly releaseToken?: string;
		/** KANTEL_HOST_OBJECTS: the hosts whose links objects of their own hold. Absent, none. */
		readonly hostObjects?: ReadonlySet<string> | "all";
	};
	/** Image patching, when on: where the base image index is read. */
	readonly imagePatching?: { readonly indexUrl: string };
	/** Templates, from KANTEL_TEMPLATES=experimental. Absent, off. */
	readonly templates?: boolean;
	/** GitHub Actions runners, from KANTEL_GITHUB_RUNNERS=experimental. Absent, off. */
	readonly githubRunners?: boolean;
	/** Sticky disks, from KANTEL_STICKY_DISKS=experimental. Absent, off. */
	readonly stickyDisks?: boolean;
	/** Expiry of automatic snapshots, from KANTEL_SNAPSHOT_EXPIRY=on. Absent, off. */
	readonly snapshotExpiry?: boolean;
	/** New microVMs only on shared hosts that confine their VMs, from KANTEL_REQUIRE_CONFINED_VMS=on. Absent, off. */
	readonly requireConfinedVms?: boolean;
	/** How long a host may be away before it is lost, from KANTEL_HOST_LOST_AFTER_MINUTES. Absent, 5 minutes. */
	readonly hostLostAfterMs?: number;
	/** KANTEL_SECRETS_KEY, checked: 32 bytes in base64. Absent, protected values and secret files are refused. */
	readonly secretsKey?: string;
	/** From KANTEL_SECRETS_OTHER_KEYS, each checked as that is. Absent, none. */
	readonly otherSecretsKeys?: readonly string[];
	/** From KANTEL_SEAL_STORED_SECRETS. Absent, off. */
	readonly sealStoredSecrets?: SealMode;
	/**
	 * Email-code sign-in and open sign-up on the public origin. Absent unless KANTEL_PUBLIC_URL and KANTEL_SIGN_IN_FROM
	 * are both set; it then also needs the `SIGN_IN_MAIL` binding to send anything.
	 */
	readonly emailSignIn?: {
		/** The public origin, such as `https://app.kantel.dev`. */
		readonly publicUrl: string;
		readonly from: string;
		readonly dailyCap: number;
		/**
		 * The OAuth clients of the providers people may also sign in with there (GitHub, Google): those with both their
		 * ID and secret set. Absent when there are none.
		 */
		readonly oauth?: OAuthClients;
	};
}

const DNS_NAME = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

const trimmed = (value: string | undefined): string => (value ?? "").trim();

/**
 * Reads the vars. The Access team domain and AUD come as a pair: one without the other is a broken deployment, and is
 * refused rather than served with sign-in silently off.
 */
export function gatewayConfig(vars: GatewayVars): GatewayConfig {
	const teamDomain = trimmed(vars.KANTEL_ACCESS_TEAM_DOMAIN);
	const audience = trimmed(vars.KANTEL_ACCESS_AUD);
	if ((teamDomain === "") !== (audience === "")) {
		throw new KantelError("invalid", "Set both KANTEL_ACCESS_TEAM_DOMAIN and KANTEL_ACCESS_AUD, or neither");
	}
	const adminEmail = trimmed(vars.KANTEL_ADMIN_EMAIL);
	if (adminEmail !== "" && !/^[^\s@]+@[^\s@]+$/.test(adminEmail)) {
		throw new KantelError("invalid", "KANTEL_ADMIN_EMAIL must be an email address");
	}
	const adminName = trimmed(vars.KANTEL_ADMIN_NAME);
	// As the self-hosted gateway reads its own: `*.` and trailing dots taken off, lower case.
	const portsDomain = normalisedDomain(vars.KANTEL_COMPUTE_PORTS_DOMAIN);
	if (portsDomain !== "" && !DNS_NAME.test(portsDomain)) {
		throw new KantelError("invalid", "KANTEL_COMPUTE_PORTS_DOMAIN is a DNS name such as ports.example.com");
	}
	// Every name under the ports domain is a port's (`src/route.ts`): the public origin under it would be unreachable.
	const publicHost = PUBLIC_ORIGIN.test(trimmed(vars.KANTEL_PUBLIC_URL))
		? new URL(trimmed(vars.KANTEL_PUBLIC_URL)).hostname
		: "";
	const ports = portsDomainOf(vars);
	if (publicHost !== "" && (publicHost === ports || publicHost.endsWith(`.${ports}`))) {
		throw new KantelError("invalid", "KANTEL_PUBLIC_URL can't be the ports domain or a name under it");
	}
	const accountHosts = accountHostsConfig(vars);
	const imagePatching = imagePatchingConfig(vars);
	const templates = experimentalSwitch(vars.KANTEL_TEMPLATES, "KANTEL_TEMPLATES");
	const githubRunners = experimentalSwitch(vars.KANTEL_GITHUB_RUNNERS, "KANTEL_GITHUB_RUNNERS");
	const stickyDisks = experimentalSwitch(vars.KANTEL_STICKY_DISKS, "KANTEL_STICKY_DISKS");
	const snapshotExpiry = onOffSwitch(vars.KANTEL_SNAPSHOT_EXPIRY, "KANTEL_SNAPSHOT_EXPIRY");
	const requireConfinedVms = onOffSwitch(vars.KANTEL_REQUIRE_CONFINED_VMS, "KANTEL_REQUIRE_CONFINED_VMS");
	// Left out when unset, so a config without it is as it was; a value that isn't one is refused.
	const hostLostAfterMs =
		trimmed(vars.KANTEL_HOST_LOST_AFTER_MINUTES) === ""
			? undefined
			: hostLostAfterSetting(vars.KANTEL_HOST_LOST_AFTER_MINUTES);
	const secretsKey = trimmed(vars.KANTEL_SECRETS_KEY);
	const sealing = sealSwitch(vars.KANTEL_SEAL_STORED_SECRETS, secretsKey !== "");
	// A key that isn't one is refused here, as the self-hosted gateway refuses to start with it, rather than on the first
	// protected value. The message names the setting, never the value.
	let otherSecretsKeys: readonly string[];
	try {
		if (secretsKey !== "") parseSecretsKey(secretsKey);
		otherSecretsKeys = parseOtherKeys(vars.KANTEL_SECRETS_OTHER_KEYS, secretsKey);
	} catch (error) {
		throw new KantelError("invalid", error instanceof Error ? error.message : "KANTEL_SECRETS_KEY isn't a key");
	}
	// Set either way, the switch says the public origin may be for hosts alone: turning them off keeps it valid.
	const emailSignIn = emailSignInConfig(vars, trimmed(vars.KANTEL_ACCOUNT_HOSTS) !== "");
	const oauthVars = [
		vars.KANTEL_GITHUB_CLIENT_ID,
		vars.KANTEL_GITHUB_CLIENT_SECRET,
		vars.KANTEL_GOOGLE_CLIENT_ID,
		vars.KANTEL_GOOGLE_CLIENT_SECRET,
	];
	if (emailSignIn === undefined && oauthVars.some((value) => trimmed(value) !== "")) {
		// Off rather than refused: the Access hostname alone (harbour.myslop.app) stays as it is with the secrets on it.
		console.warn("kantel: sign-in with GitHub and Google needs KANTEL_PUBLIC_URL and KANTEL_SIGN_IN_FROM; it is off");
	}
	return {
		...(emailSignIn === undefined ? {} : { emailSignIn }),
		...(portsDomain === "" ? {} : { portsDomain }),
		...(teamDomain === "" ? {} : { access: { teamDomain, audience } }),
		...(adminEmail === "" ? {} : { adminEmail }),
		...(adminName === "" ? {} : { adminName }),
		...(accountHosts === undefined ? {} : { accountHosts }),
		...(imagePatching === undefined ? {} : { imagePatching }),
		...(templates ? { templates } : {}),
		...(githubRunners ? { githubRunners } : {}),
		...(stickyDisks ? { stickyDisks } : {}),
		...(snapshotExpiry ? { snapshotExpiry } : {}),
		...(requireConfinedVms ? { requireConfinedVms } : {}),
		...(hostLostAfterMs === undefined ? {} : { hostLostAfterMs }),
		...(secretsKey === "" ? {} : { secretsKey }),
		...(otherSecretsKeys.length === 0 ? {} : { otherSecretsKeys }),
		...(sealing === "off" ? {} : { sealStoredSecrets: sealing }),
	};
}

/** KANTEL_SEAL_STORED_SECRETS, which needs the key it seals with: refused here rather than leaving values in the clear. */
function sealSwitch(raw: string | undefined, hasKey: boolean): SealMode {
	let mode: SealMode;
	try {
		mode = parseSealMode(raw);
	} catch (error) {
		throw new KantelError("invalid", error instanceof Error ? error.message : `${SEAL_STORED_SETTING} isn't valid`);
	}
	if (mode !== "off" && !hasKey) {
		throw new KantelError("invalid", `${SEAL_STORED_SETTING}=${mode} needs the Worker secret KANTEL_SECRETS_KEY`);
	}
	return mode;
}

/** A switch that is `on` or off (unset, empty or `off`); anything else is refused rather than read as off. */
function onOffSwitch(raw: string | undefined, name: string): boolean {
	const value = trimmed(raw).toLowerCase();
	if (value === "" || value === "off") return false;
	if (value !== "on") throw new KantelError("invalid", `${name} must be \`on\` or \`off\``);
	return true;
}

/**
 * KANTEL_IMAGE_PATCHING and KANTEL_BASE_IMAGE_INDEX. Off unless the switch says `experimental`; a typo in either is
 * refused rather than leaving image patching silently off, as KANTEL_ACCOUNT_HOSTS is.
 */
function imagePatchingConfig(vars: GatewayVars): GatewayConfig["imagePatching"] {
	if (!experimentalSwitch(vars.KANTEL_IMAGE_PATCHING, "KANTEL_IMAGE_PATCHING")) return undefined;
	const indexUrl = trimmed(vars.KANTEL_BASE_IMAGE_INDEX) || DEFAULT_BASE_IMAGE_INDEX;
	if (!/^https?:\/\/\S+$/i.test(indexUrl)) {
		throw new KantelError("invalid", "KANTEL_BASE_IMAGE_INDEX is an http(s) URL");
	}
	return { indexUrl };
}

/**
 * KANTEL_ACCOUNT_HOSTS and KANTEL_PUBLIC_URL. Off unless the switch says `experimental`; on, it needs the origin hosts
 * dial, and a typo in either is refused rather than leaving account hosts silently off.
 */
function accountHostsConfig(vars: GatewayVars): GatewayConfig["accountHosts"] {
	if (!experimentalSwitch(vars.KANTEL_ACCOUNT_HOSTS, "KANTEL_ACCOUNT_HOSTS")) return undefined;
	const publicUrl = trimmed(vars.KANTEL_PUBLIC_URL);
	if (!PUBLIC_ORIGIN.test(publicUrl)) {
		throw new KantelError(
			"invalid",
			"KANTEL_ACCOUNT_HOSTS needs KANTEL_PUBLIC_URL: the origin hosts reach this Worker at, such as https://kantel.example.com",
		);
	}
	const objects = hostObjects(vars.KANTEL_HOST_OBJECTS);
	const hosts = { publicUrl: new URL(publicUrl).origin, ...(objects === undefined ? {} : { hostObjects: objects }) };
	const releases = trimmed(vars.KANTEL_HOST_RELEASES) || DEFAULT_HOST_RELEASES_URL;
	if (releases.toLowerCase() === "off") return hosts;
	if (!/^https?:\/\/[^/\s]+/i.test(releases)) {
		throw new KantelError("invalid", "KANTEL_HOST_RELEASES is an http(s) URL, or `off`");
	}
	const releaseToken = trimmed(vars.KANTEL_RELEASE_CHECK_TOKEN);
	return {
		...hosts,
		releasesUrl: releases,
		...(releaseToken === "" ? {} : { releaseToken }),
	};
}

/** KANTEL_HOST_OBJECTS: `on`, `off`, or host IDs. The deploy takes the same (scripts/deploy-config.ts). */
export const HOST_OBJECTS = /^(?:on|off|host_[a-z0-9]+(?:[\s,]+host_[a-z0-9]+)*)$/;

/** The hosts KANTEL_HOST_OBJECTS names; undefined for none. A typo is refused rather than read as off. */
export function hostObjects(raw: string | undefined): ReadonlySet<string> | "all" | undefined {
	const value = trimmed(raw);
	if (value === "" || value === "off") return undefined;
	if (!HOST_OBJECTS.test(value)) {
		throw new KantelError("invalid", "KANTEL_HOST_OBJECTS is `on`, `off` or host IDs separated by commas");
	}
	return value === "on" ? "all" : new Set(value.split(/[\s,]+/));
}

const PUBLIC_ORIGIN = /^https?:\/\/[^/?#\s]+\/?$/i;

/**
 * KANTEL_PUBLIC_URL, KANTEL_SIGN_IN_FROM and KANTEL_SIGN_IN_DAILY_CAP. Both of the first two or neither: one without the
 * other is refused rather than served with sign-in silently off. With the account hosts switch set (`accountHosts`, on
 * or off), the public origin is also where hosts dial, so it may be set alone: sign-in is then off.
 */
function emailSignInConfig(vars: GatewayVars, accountHosts: boolean): GatewayConfig["emailSignIn"] {
	const publicUrl = trimmed(vars.KANTEL_PUBLIC_URL);
	const from = trimmed(vars.KANTEL_SIGN_IN_FROM);
	if (publicUrl === "" && from === "") return undefined;
	if (accountHosts && publicUrl !== "" && from === "") {
		if (!PUBLIC_ORIGIN.test(publicUrl)) {
			throw new KantelError("invalid", "KANTEL_PUBLIC_URL is an origin such as https://app.kantel.dev");
		}
		return undefined;
	}
	if (publicUrl === "" || from === "") {
		throw new KantelError("invalid", "Set both KANTEL_PUBLIC_URL and KANTEL_SIGN_IN_FROM, or neither");
	}
	if (!PUBLIC_ORIGIN.test(publicUrl)) {
		throw new KantelError("invalid", "KANTEL_PUBLIC_URL is an origin such as https://app.kantel.dev");
	}
	if (!/^[^\s@]+@[^\s@]+$/.test(from)) throw new KantelError("invalid", "KANTEL_SIGN_IN_FROM must be an email address");
	const capText = trimmed(vars.KANTEL_SIGN_IN_DAILY_CAP);
	const dailyCap = capText === "" ? DEFAULT_DAILY_MAIL_CAP : Number(capText);
	if (!(Number.isInteger(dailyCap) && dailyCap >= 0)) {
		throw new KantelError("invalid", "KANTEL_SIGN_IN_DAILY_CAP must be a whole number");
	}
	const oauth = oauthClientsFromEnv(vars);
	return {
		publicUrl: new URL(publicUrl).origin,
		from,
		dailyCap,
		...(Object.keys(oauth).length === 0 ? {} : { oauth }),
	};
}
