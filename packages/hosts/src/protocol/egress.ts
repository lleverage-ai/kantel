/**
 * A sandbox's way out, its protected values and its Git signing key, and the hosts' records of their use.
 */

/** A sandbox's way out, sent with create, resume and fork. The host holds the token; the sandbox never sees it. */
export interface HostEgress {
	readonly mode?: "open" | "proxy" | "none";
	/** The proxy the host's egress proxy chains to, such as Kantel's vault proxy. */
	readonly upstream?: string;
	readonly token?: string;
	readonly caCert?: string;
	readonly attributionKey?: string;
	/** Headers for the upstream on every request (an account's upstream settings). Kantel-* ones are the host's. */
	readonly headers?: { readonly [name: string]: string };
	/**
	 * The upstream takes credentials (`headers`, `attributionKey`) that aren't here, which the host fetches
	 * (`HOST_FEATURES.upstreamFetch`).
	 */
	readonly upstreamCredentials?: boolean;
	readonly allow?: readonly string[];
	readonly deny?: readonly string[];
	readonly defaultDeny?: boolean;
	/**
	 * Present only when the sandbox has protected variables: the hosts their bindings name (patterns, never a value),
	 * which the host intercepts with a CA of the sandbox's own, and the version of its protected values, which the host
	 * fetches with `secrets.fetch`.
	 */
	readonly protected?: HostEgressProtected;
	/** The environment's grants, then the sandbox's own, on top of `allow` and `deny`; deny wins. */
	readonly grants?: readonly HostEgressGrant[];
	/**
	 * Orders the control plane's egress for a sandbox (its `egressRevision`): the host ignores a `sandbox.egress` older
	 * than the egress it has, which was read before a later change. Absent: unordered, always taken.
	 */
	readonly revision?: number;
}

export interface HostEgressProtected {
	readonly version: number;
	readonly intercept: readonly string[];
}

/** An egress grant; one naming methods or paths makes its host intercepted. */
export interface HostEgressGrant {
	readonly action: "allow" | "deny";
	readonly host: string;
	readonly methods?: readonly string[];
	/** Glob patterns: `*` one segment, `**` the rest. */
	readonly paths?: readonly string[];
	/** The rule as the egress log names it, such as `deny DELETE api.github.com /repos/*`. */
	readonly rule: string;
}

/** Whether an egress needs the `egress-policy` feature to be enforced: it has grants or protected variables. */
export function needsEgressPolicy(egress: HostEgress | null | undefined): boolean {
	return (
		egress !== undefined && egress !== null && (egress.protected !== undefined || (egress.grants?.length ?? 0) > 0)
	);
}

/** Where a protected value may go: port 443 of `host`, under these path prefixes, by these methods (empty: any). */
export interface HostSecretBinding {
	readonly host: string;
	readonly pathPrefixes?: readonly string[];
	readonly methods?: readonly string[];
}

export interface HostSecretEntry {
	readonly placeholder: string;
	readonly name: string;
	readonly value: string;
	readonly bindings: readonly HostSecretBinding[];
}

/**
 * The result of a host's `secrets.fetch` `{ sandboxId, upstream? }`: the sandbox's protected values and, asked for with
 * `upstream`, its upstream's credentials, in host memory only.
 */
export interface HostSecrets {
	readonly version: number;
	readonly entries: readonly HostSecretEntry[];
	/** For the upstream at `url` alone. Absent when it has none, or they weren't asked for. */
	readonly upstream?: HostUpstreamCredentials;
}

export interface HostUpstreamCredentials {
	readonly url: string;
	readonly headers: { readonly [name: string]: string };
	/** Only for the operator's own hosts, as in an egress. */
	readonly attributionKey?: string;
}

/** One request or connection a host's egress proxy handled, in an `egress` event. Never a value or a query string. */
export interface HostEgressRecord {
	/** Milliseconds since the epoch. */
	readonly at: number;
	readonly sandboxId: string;
	/** `CONNECT` for a tunnel the proxy didn't look inside. */
	readonly method: string;
	readonly host: string;
	readonly port: number;
	readonly path?: string;
	readonly allowed: boolean;
	readonly reason?: string;
	readonly rule?: string;
	/** The `X-Kantel-Proxy-Error` code of a refusal. */
	readonly code?: string;
	/** The protected variable whose placeholder was refused, by name. Absent too from a host from before it was sent. */
	readonly variable?: string;
	/** It was refused only as no rule allows its host. Absent too from a host from before it was sent. */
	readonly noRule?: boolean;
	/** The protected variables swapped in, by name. */
	readonly swapped: readonly string[];
	readonly inspected: boolean;
	readonly status?: number;
	readonly bytesUp: number;
	readonly bytesDown: number;
}

/** Public metadata of a sandbox's host-side Git signing key. Never holds private key material or passphrases. */
export interface HostGitSigning {
	readonly format: "gpg" | "ssh";
	readonly keyId: string;
	readonly fingerprint: string;
	readonly publicKey: string;
	readonly version: number;
}

/** `sandbox.signing`'s params (Kantel -> host, `HOST_FEATURES.gitSigning`): updates or clears a sandbox's signing key. */
export interface HostSigningParams {
	readonly sandboxId: string;
	readonly signing: HostGitSigning | null;
	readonly version: number;
}

/** The result of a host's `signing.fetch` `{ sandboxId }`: held in host memory only, never persisted or shown to guests. */
export interface HostSigningKey {
	readonly version: number;
	readonly enabled: boolean;
	readonly format?: "gpg" | "ssh";
	readonly keyId?: string;
	readonly fingerprint?: string;
	readonly allowedEmails?: readonly string[];
	readonly privateKey?: string;
	readonly passphrase?: string;
}

/** One host-side Git signing decision, in a `signing` event. Never holds key material or commit bodies. */
export interface HostSigningRecord {
	/**
	 * Names the decision, the same however often it is sent: one sent twice is kept once. Absent from a host from before
	 * acknowledgements.
	 */
	readonly id?: string;
	/** Milliseconds since the epoch. */
	readonly at: number;
	readonly sandboxId: string;
	readonly allowed: boolean;
	readonly format?: string;
	readonly keyId?: string;
	readonly fingerprint?: string;
	readonly objectType?: string;
	readonly committer?: string;
	readonly object?: string;
	readonly reason?: string;
}
