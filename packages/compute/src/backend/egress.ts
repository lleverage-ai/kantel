/**
 * What a sandbox may reach and sign with, when it boots and as it runs.
 */
import type { computeSchema } from "@kantel/api";

/**
 * Where a sandbox's outbound traffic may go, from its account's proxy settings and its environment's and its own grants,
 * as the backend applies them when it boots the machine (create, start, resume, fork), and on `BackendPolicyUpdates.egress`.
 */
export interface BackendEgress {
	readonly defaultAction: "allow" | "deny";
	readonly allow: readonly string[];
	readonly deny: readonly string[];
	/** Another proxy allowed requests go on to, with the headers (secret values) it's sent. */
	readonly upstream?: { readonly url: string; readonly headers: { readonly [name: string]: string } };
	/** Tell the upstream which sandbox and account each request came from, signed. */
	readonly attribution: boolean;
	/**
	 * Present only when the sandbox has protected variables: the hosts their bindings name (patterns, never a value),
	 * which the host's proxy intercepts with a CA of the sandbox's own, and the version of the sandbox's protected values,
	 * which the host fetches over its link to Kantel (`secrets.fetch`).
	 */
	readonly protected?: { readonly version: number; readonly intercept: readonly string[] };
	/** The environment's grants, then the sandbox's own, on top of `allow` and `deny`; deny wins. */
	readonly grants?: readonly BackendEgressGrant[];
	/**
	 * The sandbox's `egressRevision` when this was read: a backend that orders updates ignores one older than the egress
	 * the sandbox has.
	 */
	readonly revision?: number;
}

/** An egress grant as the host's proxy applies it; one with methods or paths makes its host intercepted too. */
export interface BackendEgressGrant {
	readonly action: "allow" | "deny";
	readonly host: string;
	readonly methods?: readonly string[];
	readonly paths?: readonly string[];
	/** The rule as the egress log names it, such as `deny DELETE api.github.com /repos/*`. */
	readonly rule: string;
}

/** Public metadata for a sandbox's host-side Git signing key (never holds private key material or passphrases). */
export interface BackendGitSigning {
	readonly format: computeSchema.GitSigningFormat;
	readonly keyId: string;
	readonly fingerprint: string;
	readonly publicKey: string;
	readonly version: number;
}

/** What a host's `signing.fetch` answers: held in host memory only. */
export interface ResolvedSigningKey {
	readonly version: number;
	readonly enabled: boolean;
	readonly format?: computeSchema.GitSigningFormat;
	readonly keyId?: string;
	readonly fingerprint?: string;
	readonly allowedEmails?: readonly string[];
	readonly privateKey?: string;
	readonly passphrase?: string;
}

/** One host-side Git signing decision reported by a host (`signing` event). */
export interface ReportedSigning {
	/** The host's name for the decision, the same each time it reports it; absent from an older host. */
	readonly id?: string;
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

/** What a running sandbox may reach and sign with, changed while it runs. */
export interface BackendPolicyUpdates {
	/**
	 * The account's proxy settings, or the sandbox's grants, changed: apply them (undefined when there are none now). It
	 * resolves once the sandbox's guest trusts the certificates they need too. `taken` is called before that, once they are
	 * in force, by a host that can say so, which then sees to the guest itself, though this fails.
	 */
	egress(sandboxId: string, egress: BackendEgress | undefined, revision?: number, taken?: () => void): Promise<void>;
	/**
	 * The sandbox's protected values changed (a rotation, a binding edit, a variable added or removed): the host drops
	 * what it holds of them, and fetches them again on the sandbox's next request.
	 */
	secrets(sandboxId: string, version: number): Promise<void>;
	/**
	 * The sandbox's host-side Git signing key changed (set, rotated, updated, detached or removed): the host drops its
	 * cached private key, enforces the version floor and updates a running microVM's signing config. `taken` is called, by
	 * a host that can say so, once only that last is left.
	 */
	signing(sandboxId: string, signing: BackendGitSigning | null, version: number, taken?: () => void): Promise<void>;
}
