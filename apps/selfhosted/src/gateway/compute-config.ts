/**
 * The compute plane's settings on the self-hosted gateway: every one it reads from the environment, each with what it
 * does beside how it is read (`COMPUTE_SETTINGS`), and what they come to (`computeConfig`).
 *
 * `test/gateway/compute-config.test.ts` holds the operator's list to this one: each is passed on by the Compose stack
 * and in the install guide's table, or is named there as left out, and why.
 */
import {
	baseImageIndexUrl,
	type DeploymentSettings,
	experimentalSwitch,
	hostLostAfterSetting,
	type OutboundAllow,
	parseOtherKeys,
	parseOutboundAllow,
	parseSealMode,
} from "@kantel/compute";
import { DEFAULT_HOST_IMAGES } from "@kantel/hosts/http";
import { DEFAULT_HOST_RELEASES_URL, DEFAULT_HOST_UPDATE_URL } from "@kantel/hosts/releases";

/** The `hosts` backend's settings. */
export interface ComputeHostsConfig {
	readonly publicUrl: string;
	readonly joinCommand?: string;
	readonly desiredVersion?: string;
	readonly updateUrl?: string;
	/** Where the latest kantel-host release is read; absent, it isn't (KANTEL_HOST_RELEASES=off). */
	readonly releasesUrl?: string;
	/** KANTEL_RELEASE_CHECK_TOKEN: the bearer `POST /v1/hosts/releases/check` takes. Absent, it refuses every call. */
	readonly releaseToken?: string;
	readonly images?: string;
	readonly attributionKey?: string;
	/** Exposed ports' wildcard name's parent, such as `kantel-ports.example`. */
	readonly portsDomain?: string;
	/** Account hosts (KANTEL_ACCOUNT_HOSTS=experimental): accounts add hosts of their own. */
	readonly accountHosts?: boolean;
}

/** The compute plane's settings: `hosts` is set when sandboxes run on joined hosts, not the stub. */
export interface ComputeConfig extends DeploymentSettings {
	readonly hosts?: ComputeHostsConfig;
	/** Mounts and bundles (KANTEL_MOUNTS=experimental), on either backend. */
	readonly mounts?: boolean;
	/** Where webhooks and exports may go besides public HTTPS endpoints, from KANTEL_OUTBOUND_ALLOW. Absent, nowhere. */
	readonly outboundAllow?: OutboundAllow;
}

type Raw = string | undefined;
const text = (raw: Raw): string => raw?.trim() ?? "";
/** A setting for which `off` is none: "" then. */
const unlessOff = (value: string): string => (value.toLowerCase() === "off" ? "" : value);

/** A switch that is `on` or off (unset, empty or `off`). Anything else stops the gateway. */
function onOffSwitch(raw: Raw, name: string): boolean {
	const value = text(raw).toLowerCase();
	if (value === "" || value === "off") return false;
	if (value === "on") return true;
	throw new Error(`${name} is \`on\` or \`off\``);
}

/** Every setting by its name, and how it is read: what it is set to, its name and the rest of the environment. */
export const COMPUTE_SETTINGS = {
	/** `hosts` runs sandboxes on joined hosts, `stub` on the stand-in; default `hosts` when one of the URLs below is set, else `stub`. */
	KANTEL_COMPUTE_BACKEND: (raw: Raw) => text(raw).toLowerCase(),
	/**
	 * With `hosts`: where hosts and clients reach this gateway (join commands, desktop, browser and SSH tunnels); default
	 * KANTEL_PUBLIC_URL, one of which `hosts` needs. deploy/compose/compose.yaml sets it to the gateway's local address by
	 * default.
	 */
	KANTEL_COMPUTE_PUBLIC_URL: (raw: Raw, _name: string, env: NodeJS.ProcessEnv) =>
		text(raw) || text(env.KANTEL_PUBLIC_URL),
	/**
	 * No longer read: hosts keep no warm pools (a create restores a snapshot). An install from before they were removed may
	 * still set it: it starts, without them, and with a warning.
	 */
	KANTEL_COMPUTE_POOLS: text,
	/**
	 * The join command shown with a token, with {url} and {token}; default the host installer from Kantel's latest GitHub
	 * Release (DEFAULT_HOST_JOIN_COMMAND).
	 */
	KANTEL_COMPUTE_JOIN_COMMAND: text,
	/** The kantel-host version hosts should run; without one, hosts aren't asked to update on their own. */
	KANTEL_HOST_VERSION: text,
	/**
	 * Where hosts fetch the version they are moved to ({version}, {os}, {arch}): KANTEL_HOST_VERSION's, or the latest
	 * release's; default that version's GitHub Release, DEFAULT_HOST_UPDATE_URL.
	 */
	KANTEL_HOST_UPDATE_URL: (raw: Raw) => text(raw) || DEFAULT_HOST_UPDATE_URL,
	/**
	 * Without KANTEL_HOST_VERSION: where the latest kantel-host release is read, hourly, to say which hosts are out of date
	 * and update one from the console. A URL answering `{"tag_name": "v0.4.2"}` or `{"version": "0.4.2"}`; default Kantel's
	 * latest GitHub Release (DEFAULT_HOST_RELEASES_URL); `off` reads none.
	 */
	KANTEL_HOST_RELEASES: (raw: Raw) => {
		const url = unlessOff(text(raw) || DEFAULT_HOST_RELEASES_URL);
		if (url !== "" && !/^https?:\/\/[^/\s]+/.test(url)) {
			throw new Error("KANTEL_HOST_RELEASES is an http(s) URL, or `off`");
		}
		return url;
	},
	/**
	 * With KANTEL_HOST_RELEASES read: a shared secret (32 characters or more, such as `openssl rand -hex 32`) that `POST
	 * /v1/hosts/releases/check` takes as its bearer to read the latest release again at once, as the hosted control plane's
	 * release workflow does. Unset, every call there is refused; a super-admin's Check for updates (`POST
	 * /v1/admin/hosts/check-for-updates`) works either way.
	 */
	KANTEL_RELEASE_CHECK_TOKEN: text,
	/**
	 * Where `kantel-host install` gets the kernel and images (GET /v1/hosts/images/...): a directory this gateway serves
	 * (with manifest.json from `kantel-host manifest <dir>`), or an http(s) URL it redirects to; `off` serves none. Default:
	 * Kantel's published images, DEFAULT_HOST_IMAGES. The images are public (an Ubuntu root file system with Chromium,
	 * Docker and a desktop, the guest agent, a kernel), so the route asks no credential.
	 */
	KANTEL_COMPUTE_IMAGES: (raw: Raw) => unlessOff(text(raw) || DEFAULT_HOST_IMAGES),
	/**
	 * With `hosts`: the name exposed ports are served under, `{port}-{subdomain}.{domain}`; point a wildcard DNS name and
	 * certificate (`*.{domain}`) at this gateway. Use a registrable domain of its own (not under the gateway's), so a
	 * sandbox's page can't set cookies for the console. Unset, sandboxes expose no ports.
	 */
	KANTEL_COMPUTE_PORTS_DOMAIN: (raw: Raw) => {
		const domain = text(raw)
			.toLowerCase()
			.replace(/^\*?\.+|\.+$/g, "");
		if (domain !== "" && !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(domain)) {
			throw new Error("KANTEL_COMPUTE_PORTS_DOMAIN is a DNS name such as kantel-ports.example");
		}
		return domain;
	},
	/**
	 * Signs the Kantel-Sandbox and Kantel-Account headers hosts send an account's proxy upstream when its settings ask for
	 * attribution (share it with the upstream); unset, they go unsigned.
	 */
	KANTEL_EGRESS_ATTRIBUTION_KEY: text,
	/**
	 * `experimental` turns on account hosts with `hosts`: an account's people add machines of their own (`POST
	 * /v1/hosts/join-tokens`, `kantel hosts add`), which dial out to this gateway like any host and run only that account's
	 * sandboxes. Default off: the `/v1/hosts` routes for them answer 501 not_supported.
	 */
	KANTEL_ACCOUNT_HOSTS: experimentalSwitch,
	/**
	 * `experimental` turns on image patching: sandboxes and saved snapshots say which base image they are on and how far
	 * behind it is (`base`), `POST /v1/sandboxes/{id}/restart-on-latest` moves one onto the newest, `GET
	 * /v1/admin/hosts/images` lists the base images and their CVE scans, and hosts are told the host images to fetch in
	 * their welcome. Default off: no `base`, and those routes answer 501 not_supported.
	 */
	KANTEL_IMAGE_PATCHING: experimentalSwitch,
	/**
	 * With image patching: where the base image index CI publishes is read, an http(s) URL; default the `base-images` GitHub
	 * Release's index.json (DEFAULT_BASE_IMAGE_INDEX). Read at most every 5 minutes; a failure is kept for a minute and
	 * shown in the admin list.
	 */
	KANTEL_BASE_IMAGE_INDEX: baseImageIndexUrl,
	/**
	 * `experimental` turns on read-only mounts (bundles and bucket prefixes in a sandbox), bundles (`POST /v1/bundles`),
	 * bucket sources and archive extraction, with either backend. A bundle's tar is kept once per account under `bundles/`
	 * beside the bootstrap file (KANTEL_BOOTSTRAP_FILE, a volume in Compose), or in KANTEL_BUNDLES_DIR, which replicas over
	 * one database must share: one whose store isn't the deployment's refuses bundles' bytes (`BundleBlobStore.mark`).
	 * Default off: their routes answer 501 not_supported.
	 */
	KANTEL_MOUNTS: experimentalSwitch,
	/**
	 * `on` puts new microVMs only on those of the deployment's shared hosts that say they confine each VM's process
	 * (`vmsConfined`). Default off.
	 */
	KANTEL_REQUIRE_CONFINED_VMS: onOffSwitch,
	/**
	 * `on` deletes automatic snapshots past their expiry, on hosts that keep their own copies (off by default; a replicated
	 * install turns it on once every gateway runs this version).
	 */
	KANTEL_SNAPSHOT_EXPIRY: onOffSwitch,
	/**
	 * Where webhooks and OpenTelemetry exports may go besides public HTTPS endpoints: host names, addresses and ranges
	 * (CIDR), separated by commas, such as `collector.internal:4318, 10.20.0.0/16`, over http:// too. Default none. One
	 * saved already that isn't allowed is named in the log at start and keeps its settings (`refusedDestinations`).
	 */
	KANTEL_OUTBOUND_ALLOW: parseOutboundAllow,
	/**
	 * Keys, separated by commas, that open what they sealed while KANTEL_SECRETS_KEY is changed; it is sealed again with
	 * KANTEL_SECRETS_KEY in the background.
	 */
	KANTEL_SECRETS_OTHER_KEYS: (raw: Raw, _name: string, env: NodeJS.ProcessEnv) =>
		parseOtherKeys(raw, env.KANTEL_SECRETS_KEY),
	/**
	 * `on` keeps webhooks' signing secrets and the header values of OpenTelemetry exports and proxies' upstreams sealed with
	 * KANTEL_SECRETS_KEY, those stored already included (off by default: gateways from before this can't read them sealed,
	 * so a replicated install turns it on once every gateway runs this version). `undo` opens them again, before going back
	 * to such a version.
	 */
	KANTEL_SEAL_STORED_SECRETS: parseSealMode,
	/**
	 * How long a host may stay disconnected before it counts as lost (default 5, at least 1): its sandboxes move to `lost`,
	 * with a `sandbox.lost` event each, and it deletes them when it connects again, before it is used. Counted from when the
	 * gateway started at the earliest, so a restart alone loses nothing. Undefined when unset.
	 */
	KANTEL_HOST_LOST_AFTER_MINUTES: (raw: Raw) => (text(raw) === "" ? undefined : hostLostAfterSetting(raw)),
	/**
	 * `experimental` turns on templates: versioned microVM profiles whose snapshots are built in the background
	 * (`/v1/templates`, `/v1/template-bases`), on the stub or on hosts that build them. Default off: those routes answer 501
	 * not_supported.
	 */
	KANTEL_TEMPLATES: experimentalSwitch,
	/**
	 * `experimental` turns on sticky disks (`/v1/sticky-disks`): an account's named, versioned disks, cloned into microVMs.
	 * Default off: those routes answer 501 not_supported.
	 */
	KANTEL_STICKY_DISKS: experimentalSwitch,
	/**
	 * `experimental` turns on GitHub Actions runners (`/v1/github-runners`): GitHub Apps whose `workflow_job` webhooks get an
	 * ephemeral microVM runner each, made from a template (so KANTEL_TEMPLATES too). Default off: those routes answer 501
	 * not_supported.
	 */
	KANTEL_GITHUB_RUNNERS: experimentalSwitch,
} as const;

type Settings = typeof COMPUTE_SETTINGS;

/**
 * The compute plane's settings. One left at its default is left out, so a config is as it was before the setting was.
 * (`KANTEL_COMPUTE`, which once had to be `experimental` to turn it on, is no longer read.)
 */
export function computeConfig(env: NodeJS.ProcessEnv): ComputeConfig {
	const read = <N extends keyof Settings>(name: N) => {
		const parse = COMPUTE_SETTINGS[name] as (raw: Raw, name: string, env: NodeJS.ProcessEnv) => ReturnType<Settings[N]>;
		return parse(env[name], name, env);
	};
	const publicUrl = read("KANTEL_COMPUTE_PUBLIC_URL");
	const backend = read("KANTEL_COMPUTE_BACKEND") || (publicUrl === "" ? "stub" : "hosts");
	// Read whatever the backend, so a typo stops the gateway on the stub too.
	const patching = read("KANTEL_IMAGE_PATCHING")
		? { imagePatching: { indexUrl: read("KANTEL_BASE_IMAGE_INDEX") } }
		: undefined;
	const mounts = read("KANTEL_MOUNTS");
	const templates = read("KANTEL_TEMPLATES");
	const githubRunners = read("KANTEL_GITHUB_RUNNERS");
	const stickyDisks = read("KANTEL_STICKY_DISKS");
	const outboundAllow = read("KANTEL_OUTBOUND_ALLOW");
	const sealStoredSecrets = read("KANTEL_SEAL_STORED_SECRETS");
	const otherSecretsKeys = read("KANTEL_SECRETS_OTHER_KEYS");
	const snapshotExpiry = read("KANTEL_SNAPSHOT_EXPIRY");
	const requireConfinedVms = read("KANTEL_REQUIRE_CONFINED_VMS");
	const hostLostAfterMs = read("KANTEL_HOST_LOST_AFTER_MINUTES");
	const shared: ComputeConfig = {
		...(mounts ? { mounts } : {}),
		...(templates ? { templates } : {}),
		...(githubRunners ? { githubRunners } : {}),
		...(stickyDisks ? { stickyDisks } : {}),
		...patching,
		...(outboundAllow.length === 0 ? {} : { outboundAllow }),
		...(sealStoredSecrets === "off" ? {} : { sealStoredSecrets }),
		...(otherSecretsKeys.length === 0 ? {} : { otherSecretsKeys }),
		...(snapshotExpiry ? { snapshotExpiry } : {}),
		...(requireConfinedVms ? { requireConfinedVms } : {}),
		...(hostLostAfterMs === undefined ? {} : { hostLostAfterMs }),
	};
	if (backend === "stub") return shared;
	if (backend !== "hosts") throw new Error("KANTEL_COMPUTE_BACKEND is `stub` or `hosts`");
	if (!/^https?:\/\/[^/]+\/?$/.test(publicUrl)) {
		throw new Error(
			"KANTEL_COMPUTE_BACKEND=hosts needs KANTEL_COMPUTE_PUBLIC_URL or KANTEL_PUBLIC_URL: where hosts reach this gateway",
		);
	}
	if (read("KANTEL_COMPUTE_POOLS") !== "") {
		console.warn("[compute] KANTEL_COMPUTE_POOLS is ignored: hosts keep no warm pools, a create restores a snapshot");
	}
	const desiredVersion = read("KANTEL_HOST_VERSION");
	const releasesUrl = read("KANTEL_HOST_RELEASES");
	const releaseToken = read("KANTEL_RELEASE_CHECK_TOKEN");
	const images = read("KANTEL_COMPUTE_IMAGES");
	const joinCommand = read("KANTEL_COMPUTE_JOIN_COMMAND");
	const accountHosts = read("KANTEL_ACCOUNT_HOSTS");
	const attributionKey = read("KANTEL_EGRESS_ATTRIBUTION_KEY");
	const portsDomain = read("KANTEL_COMPUTE_PORTS_DOMAIN");
	const { hostname: gateway, origin } = new URL(publicUrl);
	if (portsDomain !== "" && (gateway === portsDomain || gateway.endsWith(`.${portsDomain}`))) {
		throw new Error("KANTEL_COMPUTE_PORTS_DOMAIN can't be the gateway's own name or a parent of it");
	}
	return {
		...shared,
		hosts: {
			publicUrl: origin,
			...(accountHosts ? { accountHosts } : {}),
			...(portsDomain === "" ? {} : { portsDomain }),
			...(attributionKey === "" ? {} : { attributionKey }),
			...(images === "" ? {} : { images }),
			...(joinCommand === "" ? {} : { joinCommand }),
			...(desiredVersion === "" ? {} : { desiredVersion }),
			updateUrl: read("KANTEL_HOST_UPDATE_URL"),
			...(desiredVersion !== "" || releasesUrl === "" ? {} : { releasesUrl }),
			...(releaseToken === "" ? {} : { releaseToken }),
		},
	};
}
