import { useCallback, useEffect, useRef, useState } from "react";
import { useLoad } from "../primitives/load.ts";
import type { Story, StoryDefault } from "../workbench/ladle.ts";
import { ComputeConsole } from "./compute-console.tsx";
import type { AccountRole, ComputeSource, HostingMode } from "./compute-model.ts";
import { type ComputePage, computePath } from "./compute-paths.ts";
import { type ComputeFixtureOptions, createComputeFixtures, FIXTURE_NOW } from "./fixtures.ts";

export default { title: "Compute/Console" } satisfies StoryDefault;

// The whole console on sample data: every page in both modes, as the PR's screenshots show them. Each story keeps its
// own source and its own address, so the sidebar's links and the account switcher work inside the story.
function Scenario({
	page = "sandboxes",
	hosting = "self-hosted",
	account = "org_lleverage",
	options,
	narrow,
	sandboxId,
	at,
	change,
}: {
	page?: ComputePage;
	hosting?: HostingMode;
	account?: string;
	options?: ComputeFixtureOptions;
	/** The phone layout; by default it follows the story's width, as the console's does (max-width: 640px). */
	narrow?: boolean;
	sandboxId?: string;
	/** The address, where no page has it. */
	at?: string;
	/** Changes the source before the console has it. */
	change?: (source: ComputeSource) => ComputeSource;
}) {
	const first = at ?? computePath(page, "/compute", sandboxId);
	const [fits] = useState(() => window.matchMedia("(max-width: 640px)").matches);
	const [source] = useState(() => {
		const made = createComputeFixtures({ hosting, ...options });
		return change === undefined ? made : change(made);
	});
	const [path, setPath] = useState(first);
	// Back and Forward go between the story's pages, whose addresses are its own: the window's stays the workbench's.
	useEffect(() => {
		history.replaceState({ path: first }, "");
		const onPop = ({ state }: PopStateEvent) => state?.path !== undefined && setPath(state.path);
		window.addEventListener("popstate", onPop);
		return () => window.removeEventListener("popstate", onPop);
	}, [first]);
	const navigate = useCallback((next: string, options?: { readonly replace?: boolean }) => {
		if (options?.replace === true) history.replaceState({ path: next }, "");
		else history.pushState({ path: next }, "");
		setPath(next);
	}, []);
	const [pathname = "/compute", search = ""] = path.split(/(?=\?)/);
	// The workbench pads every story; the console is a whole window, so it takes the padding back.
	return (
		<div className="-m-(--kt-space-9) max-sm:-m-(--kt-space-6)">
			<ComputeConsole
				source={source}
				pathname={pathname}
				search={search}
				navigate={navigate}
				now={FIXTURE_NOW}
				narrow={narrow ?? fits}
				sample
				initialAccountId={account}
			/>
		</div>
	);
}

export const Sandboxes: Story = () => <Scenario />;
export const SandboxesHosted: Story = () => <Scenario hosting="hosted" />;
export const Personal: Story = () => <Scenario account="acc_tom" />;
export const Snapshots: Story = () => <Scenario page="snapshots" />;
export const SnapshotsHosted: Story = () => <Scenario page="snapshots" hosting="hosted" />;
export const ApiKeys: Story = () => <Scenario page="keys" />;
export const ApiKeysHosted: Story = () => <Scenario page="keys" hosting="hosted" />;
export const Egress: Story = () => <Scenario page="egress" />;
export const EgressHosted: Story = () => <Scenario page="egress" hosting="hosted" />;
export const Webhooks: Story = () => <Scenario page="webhooks" />;
/** The account's environments: secrets and variables a sandbox starts with. */
export const Environments: Story = () => <Scenario page="environments" />;
export const WebhooksHosted: Story = () => <Scenario page="webhooks" hosting="hosted" />;
export const Telemetry: Story = () => <Scenario page="telemetry" />;
export const TelemetryHosted: Story = () => <Scenario page="telemetry" hosting="hosted" />;
export const Organisation: Story = () => <Scenario page="organisation" />;
export const OrganisationHosted: Story = () => <Scenario page="organisation" hosting="hosted" />;
export const Billing: Story = () => <Scenario page="billing" hosting="hosted" />;
/** Settings' Mounts, where the deployment has turned mounts on. */
export const Mounts: Story = () => <Scenario page="mounts" />;
/** Mounts off: no Mounts in Settings, and its address opens Sandboxes. */
export const MountsOff: Story = () => <Scenario page="mounts" options={{ noMounts: true }} />;
/** Settings' Runners, where the deployment offers GitHub runners. */
export const Runners: Story = () => <Scenario page="runners" options={{ runners: "working", templates: true }} />;
export const RunnersEmpty: Story = () => (
	<Scenario page="runners" account="acc_tom" options={{ runners: "working", templates: true }} />
);
/**
 * Someone kept off the deployment's shared hosts, whose account's own are the sample's. `may`: what the gateway says of
 * them, or nothing, as one from before it did.
 */
const ownHostsOnly =
	({ role = "owner", may = false }: { role?: AccountRole; may?: boolean | "unsaid" } = {}) =>
	({ hosts, ...source }: ComputeSource): ComputeSource => {
		if (hosts === undefined) return source;
		const { publicUrl: _, checkForUpdates: __, ...own } = hosts;
		return {
			...source,
			accounts: {
				...source.accounts,
				viewer: async () => ({
					...(await source.accounts.viewer()),
					superAdmin: false,
					...(may === "unsaid" ? {} : { sharedHosts: may }),
				}),
				list: async () => (await source.accounts.list()).map((account) => ({ ...account, role })),
			},
			ownHosts: () => own,
		};
	};

/** Marks each read of the hosts and the pools, for the flow that counts them. */
const markReads = (source: ComputeSource): ComputeSource => {
	const { hosts } = source;
	if (hosts?.pools === undefined) return source;
	const { pools } = hosts;
	const marked = <T,>(name: string, read: () => T) => {
		performance.mark(name);
		return read();
	};
	return {
		...source,
		hosts: {
			...hosts,
			list: () => marked("hosts read", () => hosts.list()),
			pools: { ...pools, list: () => marked("pools read", () => pools.list()) },
		},
	};
};
export const Hosts: Story = () => <Scenario page="hosts" change={markReads} />;
/** Admin's Install: the public URL, a default install's loopback until one is set here. */
export const Install: Story = () => <Scenario page="install" />;
/** A new install's first run: no host yet, so adding one is the step to do, its address loopback. */
export const FirstRun: Story = () => <Scenario options={{ noHosts: true }} />;
/** The first run where the deployment already has an address hosts can reach. */
export const FirstRunReachable: Story = () => (
	<Scenario options={{ noHosts: true, publicUrl: "https://kantel.example.com" }} />
);
/** The first run on a phone. */
export const MobileFirstRun: Story = () => <Scenario options={{ noHosts: true }} narrow />;
MobileFirstRun.meta = { width: 390 };
const PUBLIC = { noHosts: true, publicUrl: "https://kantel.example.com" };
/** The deployment's one host, there from the start, or joining a while after its command shows. */
const withHost =
	(when: "already" | "later") =>
	(source: ComputeSource): ComputeSource => {
		const { hosts } = source;
		if (hosts === undefined) return source;
		let token: string | undefined;
		let reads = 0;
		const joined = async () => {
			const [host] = (await createComputeFixtures().hosts?.list()) ?? [];
			return host === undefined ? [] : [{ ...host, ...(token === undefined ? {} : { joinTokenId: token }) }];
		};
		return {
			...source,
			hosts: {
				...hosts,
				join: async (input) => {
					const join = await hosts.join(input);
					token = join.id;
					return join;
				},
				// Once the wait has read none twice.
				list: async () => (when === "already" || (token !== undefined && ++reads > 2) ? joined() : []),
			},
		};
	};
/** The first run once there is a host: its step ticked, and making a sandbox the one to do. */
export const FirstRunHostAdded: Story = () => <Scenario options={PUBLIC} change={withHost("already")} />;
/** The same on a phone. */
export const MobileFirstRunHostAdded: Story = () => <Scenario options={PUBLIC} change={withHost("already")} narrow />;
MobileFirstRunHostAdded.meta = { width: 390 };
/** The same as it happens: the host joins a few seconds after its command shows. Press New to end the first run. */
export const FirstRunJoins: Story = () => <Scenario options={PUBLIC} change={withHost("later")} />;
/** The first run of someone who may use the deployment's hosts and add none: making a sandbox alone, with no steps. */
export const FirstRunSharedHosts: Story = () => <Scenario options={{ empty: true, notSuperAdmin: true }} />;
/** The first run of someone kept off the deployment's shared hosts, whose account has none of its own: no New. */
export const FirstRunOwnHost: Story = () => <Scenario hosting="hosted" options={PUBLIC} change={ownHostsOnly()} />;
/** The same on a phone. */
export const MobileFirstRunOwnHost: Story = () => (
	<Scenario hosting="hosted" options={PUBLIC} change={ownHostsOnly()} narrow />
);
MobileFirstRunOwnHost.meta = { width: 390 };
/** The same for a member of an organisation, who can't add a host to it. */
export const NoHostMember: Story = () => (
	<Scenario hosting="hosted" options={PUBLIC} change={ownHostsOnly({ role: "member" })} />
);
/** No host of the account's own, where there may be shared ones it can use, as a gateway that doesn't say has: New. */
export const NoOwnHost: Story = () => (
	<Scenario hosting="hosted" options={PUBLIC} change={ownHostsOnly({ may: "unsaid" })} />
);
/** Admin's Install on a phone: Hosts and Install in a row over the page. */
export const MobileInstall: Story = () => <Scenario page="install" narrow />;
MobileInstall.meta = { width: 390 };
/** Templates (experimental, `KANTEL_TEMPLATES`): in the sidebar after Environments. */
export const Templates: Story = () => <Scenario page="templates" options={{ templates: true }} />;
export const TemplateDetail: Story = () => (
	<Scenario page="templates" sandboxId="tpl_node" options={{ templates: true }} />
);
/** On a phone, where Environments and Templates share a tab. */
export const MobileTemplates: Story = () => <Scenario page="templates" options={{ templates: true }} narrow />;
MobileTemplates.meta = { width: 390 };
/** A sandbox lost with its host. */
export const SandboxLost: Story = () => <Scenario sandboxId="sbx_7f3k2m9qa1" options={{ lost: ["sbx_7f3k2m9qa1"] }} />;
export const HostsHosted: Story = () => <Scenario page="hosts" hosting="hosted" />;
/** Admin's Images: the base images, their scans and the templates. */
export const Images: Story = () => <Scenario page="images" />;
/** A member who isn't a super-admin has no Hosts. */
export const NotSuperAdmin: Story = () => <Scenario options={{ notSuperAdmin: true }} />;
/** One sandbox open on its overview. */
export const Sandbox: Story = () => <Scenario sandboxId="sbx_7f3k2m9qa1" />;
/** A link to a sandbox in another of the viewer's accounts than the one open: the console moves to it. */
export const SandboxInAnotherAccount: Story = () => <Scenario account="acc_tom" sandboxId="sbx_7f3k2m9qa1" />;
/** An account with nothing yet: no sandboxes, snapshots, keys, webhooks or hosts. */
export const Empty: Story = () => <Scenario options={{ empty: true }} />;
/** The first read still on its way. */
export const Loading: Story = () => <Scenario options={{ hang: true }} />;
export const Failed: Story = () => <Scenario options={{ fail: true }} />;
/** An address with no page. */
export const NotFound: Story = () => <Scenario at="/compute/nowhere" />;

/** A page that throws as it's drawn, over a record it can't show, the first two times it is read. */
const brokenTwice = (source: ComputeSource): ComputeSource => {
	let reads = 0;
	const list: ComputeSource["sandboxes"]["list"] = async (...asked) =>
		reads++ < 2 ? [undefined as never] : source.sandboxes.list(...asked);
	return { ...source, sandboxes: { ...source.sandboxes, list } };
};
export const PageStopped: Story = () => <Scenario change={brokenTwice} />;

/** Kantel refuses to revoke a key: close the dialog before it answers, and the console says so over the page. */
export const RevokeRefused: Story = () => (
	<Scenario
		page="keys"
		change={(source) => ({
			...source,
			keys: {
				...source.keys,
				revoke: async () => {
					await new Promise((resolve) => setTimeout(resolve, 60));
					throw new Error("Kantel can't be reached right now.");
				},
			},
		})}
	/>
);

/** A phone: the top bar, the page and the five pages along the bottom. */
export const Mobile: Story = () => <Scenario narrow />;
Mobile.meta = { width: 390 };
/** Settings on a phone: its pages in a row over the page. */
export const MobileSettings: Story = () => <Scenario page="keys" narrow />;
MobileSettings.meta = { width: 390 };
/** Runners on a phone. */
export const MobileRunners: Story = () => (
	<Scenario page="runners" options={{ runners: "working", templates: true }} narrow />
);
MobileRunners.meta = { width: 420 };
/** Egress on a phone: the log as two-line rows over the tab bar. */
export const MobileEgress: Story = () => <Scenario page="egress" narrow />;
MobileEgress.meta = { width: 390 };
/** Admin on a phone: a way back to the console, and no tab bar. */
export const MobileAdmin: Story = () => <Scenario page="hosts" narrow />;
MobileAdmin.meta = { width: 390 };

/** A read that answers once and never again, as every page's do while Kantel is away; it says how many times it was asked. */
function AnsweredOnce() {
	const reads = useRef(0);
	const { state, reload } = useLoad(async () => {
		reads.current += 1;
		if (reads.current > 1) throw new TypeError("Failed to fetch");
	}, []);
	useEffect(() => {
		if (state.status === "ready" && state.stale === undefined) reload();
	}, [state, reload]);
	return <span hidden data-reads={reads.current} />;
}
/** Kantel stopped answering: the list stays, under a notice that it may be out of date. */
export const OutOfDate: Story = () => (
	<>
		<AnsweredOnce />
		<Scenario />
	</>
);
