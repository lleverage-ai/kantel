// Egress: the account's proxy settings, a sandbox's own, and what has gone out.

import type { EgressLogFilters } from "../egress/egress-filters.ts";
import type { DestinationBinding, EgressGrant, EnvironmentRef } from "./environments.ts";

/** What sandboxes may reach: anything, the allowed hosts, or nothing. */
export type EgressPolicy = "open" | "allowlist" | "closed";

/**
 * An account's egress proxy. HTTPS inspection has no setting: the proxy looks inside the HTTPS of the hosts protected
 * variables are bound to and rules name methods or paths for, which swaps and path rules need. Credentials go on a
 * request as protected variables, bound to hosts, not as headers the proxy adds.
 */
export interface ProxySettings {
	readonly accountId: string;
	readonly enabled: boolean;
	readonly policy: EgressPolicy;
	/** Hosts sandboxes may reach with `allowlist`, one per entry: `api.github.com`, `*.npmjs.org`. */
	readonly allow: readonly string[];
	/** Hosts never reachable, whatever the policy. */
	readonly deny: readonly string[];
	/** An upstream proxy every request goes through, such as a credential-injecting gateway. */
	readonly upstream?: { readonly url: string; readonly authSet: boolean };
	/**
	 * Keep a log of every request: host, method, status and bytes. Absent where the log is always kept and has no
	 * switch, as with Kantel's API, which keeps each sandbox's newest requests.
	 */
	readonly logRequests?: boolean;
}

export type ProxySettingsChange = Partial<
	Omit<ProxySettings, "accountId" | "upstream"> & {
		readonly upstream: { readonly url: string; readonly auth?: string } | null;
		/**
		 * The settings as read, which the change was made from. Given, the change is refused with `conflict` if they have
		 * changed since, for the caller to make again on a fresh read. Left out, the change is made on the settings as
		 * they are when it is written.
		 */
		readonly expected: ProxySettings;
	}
>;

/** Whether two reads of an account's proxy settings are the same: for a change's `expected`. */
export const sameProxySettings = (a: ProxySettings, b: ProxySettings): boolean => {
	const key = (settings: ProxySettings) =>
		JSON.stringify([
			settings.accountId,
			settings.enabled,
			settings.policy,
			settings.allow,
			settings.deny,
			settings.upstream === undefined ? null : [settings.upstream.url, settings.upstream.authSet],
			settings.logRequests ?? null,
		]);
	return key(a) === key(b);
};

/** An account's proxy settings. */
export interface ProxySource {
	get(accountId: string): Promise<ProxySettings>;
	update(accountId: string, change: ProxySettingsChange): Promise<ProxySettings>;
}

/** One request or connection a sandbox made through its host's egress proxy. Never a credential's value. */
export interface EgressEntry {
	readonly id: string;
	readonly at: number;
	/** `CONNECT` for a tunnel the proxy didn't look inside. */
	readonly method: string;
	readonly host: string;
	readonly port: number;
	/** The path, when the proxy saw it (plain HTTP, or HTTPS it inspected); never the query. */
	readonly path?: string;
	readonly decision: "allowed" | "denied";
	/** Why it was denied, or what failed, in words. */
	readonly reason?: string;
	/** The rule that decided it, such as `deny *.example-tracker.io`. */
	readonly rule?: string;
	/** A refusal's code, such as `placeholder-unbound`: a protected variable's placeholder sent to another host. */
	readonly code?: string;
	/** The protected variable whose placeholder was refused. Absent too from an older host, whose `reason` names it. */
	readonly variable?: string;
	/** Denied only as no rule allows its host. Absent too from an older host, whose `reason` says so. */
	readonly noRule?: boolean;
	/** The protected variables whose values the proxy put in, by name. Empty: none. */
	readonly swapped: readonly string[];
	/** Whether the proxy looked inside the HTTPS (a protected variable's host or a method or path grant). */
	readonly inspected: boolean;
	/** The answer's status, when the proxy saw one. */
	readonly status?: number;
	readonly bytesUp: number;
	readonly bytesDown: number;
}

/** A protected variable as one sandbox has it: the placeholder it sees, never the value. */
export interface SandboxProtectedVariable {
	readonly name: string;
	/** The first characters of its placeholder, `kph_7Qx2`, to tell it apart in a log or a command's output. */
	readonly placeholderPrefix: string;
	readonly bindings: readonly DestinationBinding[];
	/** The environment whose value it takes: the last of the sandbox's that has it. */
	readonly environmentId?: string;
}

/** A sandbox's egress: what it was made with, its own grants and its log. */
export interface SandboxEgress {
	readonly sandboxId: string;
	readonly sandboxName: string;
	/** The account the sandbox is in. */
	readonly accountId: string;
	/** Its environments, in order. */
	readonly environments: readonly EnvironmentRef[];
	readonly protectedVariables: readonly SandboxProtectedVariable[];
	/** Its environments' grants, which this sandbox has too: they add up. */
	readonly environmentGrants: readonly EgressGrant[];
	/** This sandbox's own grants, on top of its environments'. */
	readonly grants: readonly EgressGrant[];
	/** Its host hasn't taken its latest rules yet. Absent: it has, or Kantel can't say. */
	readonly pending?: boolean;
	/** Newest first. */
	readonly entries: readonly EgressEntry[];
	/** Reads what has been logged since, for Follow. Absent where Kantel can't say (an older one). */
	readonly newer?: ReadNewerEgress;
}

/** An entry of an egress log that may be several sandboxes', with the one it came from. */
export interface EgressLogEntry extends EgressEntry {
	readonly sandboxId: string;
	readonly sandboxName: string;
}

/**
 * Reads what has been logged since the last read, in no order, an entry perhaps twice; `newer` reads on from there. None
 * when too much has been to say: the log is read again.
 */
export type ReadNewerEgress = () => Promise<
	{ readonly items: readonly EgressLogEntry[]; readonly newer: ReadNewerEgress } | undefined
>;

/** Part of an account's egress log. With a filter it may have few entries, or none, and still have `more`. */
export interface EgressLogPage {
	readonly items: readonly EgressLogEntry[];
	readonly more?: () => Promise<EgressLogPage>;
	/** As a sandbox's. */
	readonly newer?: ReadNewerEgress;
	/** It is all there is, whatever was asked for: another filter needs no other read. */
	readonly whole?: true;
	/** The sandboxes whose logs an older Kantel, asked for each, couldn't read, by name. */
	readonly unread?: readonly string[];
}

export interface EgressSource {
	get(sandboxId: string): Promise<SandboxEgress>;
	/** The account's log, newest first, of the sandboxes the viewer may read: what `filters` leaves of it. */
	log(accountId: string, filters: EgressLogFilters): Promise<EgressLogPage>;
	/** Replaces the sandbox's own grants; they apply to its next request. With `expected`, as for an environment's. */
	setGrants(
		sandboxId: string,
		grants: readonly EgressGrant[],
		expected?: readonly EgressGrant[],
	): Promise<SandboxEgress>;
}

/** The account Egress page's tabs, kept here so the console router doesn't statically import the Egress page. */
export type EgressTab = "log" | "rules" | "settings";

export const EGRESS_TABS: readonly EgressTab[] = ["log", "rules", "settings"];
