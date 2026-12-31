// API keys, and a person's own access tokens.

/** What a key may do: the public API's `ApiKeyScope` (the compute API contract, #541). */
export type ApiScope =
	| "sandboxes:read"
	| "sandboxes:write"
	| "sandboxes:delete"
	| "exec"
	| "files"
	| "access"
	| "snapshots:read"
	| "snapshots:write"
	| "account:read"
	| "account:admin"
	| "hosts:admin";

export const API_SCOPES: readonly { readonly scope: ApiScope; readonly label: string; readonly help: string }[] = [
	{ scope: "sandboxes:read", label: "Read sandboxes", help: "List sandboxes and read their state and usage." },
	{ scope: "sandboxes:write", label: "Manage sandboxes", help: "Create, stop, resume and fork sandboxes." },
	{ scope: "sandboxes:delete", label: "Delete sandboxes", help: "Delete sandboxes for good." },
	{ scope: "exec", label: "Run commands", help: "Run commands in sandboxes." },
	{ scope: "files", label: "Files", help: "Read and write files in sandboxes." },
	{ scope: "access", label: "Access", help: "Open ports, SSH, desktops and browsers." },
	{ scope: "snapshots:read", label: "Read snapshots", help: "List snapshots and read their files." },
	{ scope: "snapshots:write", label: "Manage snapshots", help: "Save and delete snapshots." },
	{ scope: "account:read", label: "Read the account", help: "Read members, usage and settings." },
	{
		scope: "account:admin",
		label: "Manage the account",
		help: "Change members, keys, the proxy, webhooks and telemetry.",
	},
	{ scope: "hosts:admin", label: "Manage hosts", help: "Add, drain and remove hosts. Super-admins only." },
];

/** Ready-made sets of scopes: the public API's `API_KEY_PRESETS`. */
export const SCOPE_PRESETS: readonly {
	readonly id: string;
	readonly label: string;
	readonly scopes: readonly ApiScope[];
}[] = [
	{
		id: "agent",
		label: "Agent",
		scopes: [
			"sandboxes:read",
			"sandboxes:write",
			"exec",
			"files",
			"access",
			"snapshots:read",
			"snapshots:write",
			"account:read",
		],
	},
	{
		id: "ci",
		label: "CI",
		scopes: [
			"sandboxes:read",
			"sandboxes:write",
			"sandboxes:delete",
			"exec",
			"files",
			"access",
			"snapshots:read",
			"snapshots:write",
			"account:read",
		],
	},
	{ id: "read-only", label: "Read only", scopes: ["sandboxes:read", "snapshots:read", "account:read"] },
	{
		id: "admin",
		label: "Admin",
		scopes: API_SCOPES.map((entry) => entry.scope).filter((scope) => scope !== "hosts:admin"),
	},
];

export interface ApiKey {
	readonly id: string;
	readonly name: string;
	/** The first characters of the secret, to tell keys apart: `kt_live_4f8a`. */
	readonly prefix: string;
	readonly accountId: string;
	readonly scopes: readonly ApiScope[];
	readonly createdAt: number;
	readonly createdBy: string;
	readonly lastUsedAt?: number;
	readonly expiresAt?: number;
	readonly revokedAt?: number;
}

/** A key just made: its secret is here once, never again. */
export interface CreatedApiKey {
	readonly key: ApiKey;
	readonly secret: string;
}

export interface ApiKeysSource {
	list(accountId: string): Promise<readonly ApiKey[]>;
	create(input: {
		readonly accountId: string;
		readonly name: string;
		readonly scopes: readonly ApiScope[];
		/** Days until it expires; undefined never expires. */
		readonly expiresInDays?: number;
	}): Promise<CreatedApiKey>;
	revoke(id: string): Promise<ApiKey>;
}

/** A personal access token (`kpt_…`): it acts as its person, in all their accounts or the ones it names. */
export interface PersonalToken {
	readonly id: string;
	readonly name: string;
	/** `kpt_5n2p`. */
	readonly prefix: string;
	/** At most these, on top of the person's role; undefined: whatever their role allows. */
	readonly scopes?: readonly ApiScope[];
	/** Only these accounts' IDs; undefined: every account of theirs. */
	readonly accounts?: readonly string[];
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly lastUsedAt?: number;
	readonly revokedAt?: number;
}

/** A token just made: its secret is here once, never again. */
export interface CreatedPersonalToken {
	readonly token: PersonalToken;
	readonly secret: string;
}

export interface PersonalTokensSource {
	/** The person's own tokens, revoked ones included. */
	list(): Promise<readonly PersonalToken[]>;
	create(input: {
		readonly name: string;
		readonly scopes?: readonly ApiScope[];
		readonly accounts?: readonly string[];
		readonly expiresInDays: number;
	}): Promise<CreatedPersonalToken>;
	revoke(id: string): Promise<PersonalToken>;
}
