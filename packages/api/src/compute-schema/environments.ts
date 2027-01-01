/** Environments: what a sandbox starts with. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery, id } from "./common.ts";
import { DestinationBinding, EgressGrant, EgressGrantInput } from "./egress.ts";
import { FileEncoding } from "./files.ts";

/** An environment's name: lower-case letters, digits and dashes, as a DNS label. */
export const ENVIRONMENT_NAME_PATTERN = "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$";

export const EnvironmentVariable = Type.Object(
	{
		name: Type.String(),
		protected: Type.Boolean({
			description:
				"A protected variable is a `kph_` placeholder in the sandbox, its own per sandbox, which the host's egress proxy " +
				"swaps for the value on requests to its bindings: the value never enters the sandbox.",
		}),
		value: Type.Optional(Type.String({ description: "A plain variable's value. Never answered for a protected one." })),
		bindings: Type.Array(DestinationBinding, {
			description: "A protected variable's destinations, at least one. Empty for a plain one.",
		}),
		updatedAt: Timestamp,
	},
	{ title: "EnvironmentVariable" },
);

export const EnvironmentFile = Type.Object(
	{
		path: Type.String({ description: "Absolute, such as `/home/user/.npmrc`." }),
		mode: Type.Integer({ description: "Its permissions, such as 384 (0o600)." }),
		sizeBytes: Type.Integer(),
		updatedAt: Timestamp,
	},
	{
		title: "EnvironmentFile",
		description: "A secret file every new sandbox starts with. Its contents are write-only, and kept encrypted.",
	},
);

export const EnvironmentRepo = Type.Object(
	{
		url: Type.String({
			minLength: 1,
			maxLength: 2048,
			description: "HTTPS with no credentials in it, such as `https://github.com/lleverage-ai/kantel`.",
		}),
		path: Type.Optional(
			Type.String({ minLength: 1, maxLength: 1024, description: "Where it is cloned; default `~/<name>`." }),
		),
		ref: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 255,
				description: "A branch or tag; default the repository's default branch.",
			}),
		),
	},
	{
		title: "EnvironmentRepo",
		description: "A repository every new sandbox starts with, cloned through the egress proxy once it is running.",
	},
);

export const GitSigningFormat = Type.Union([Type.Literal("gpg"), Type.Literal("ssh")], {
	title: "GitSigningFormat",
	description: "OpenPGP (`gpg`) or OpenSSH (`ssh`, SSHSIG with the `git` namespace).",
});

export const EnvironmentGitSigning = Type.Object(
	{
		format: GitSigningFormat,
		keyId: Type.String({
			description:
				"Short identifier for the key: the 16-character OpenPGP key ID, or the SSH key's SHA-256 fingerprint prefix.",
		}),
		fingerprint: Type.String({
			description: "Full key fingerprint: 40-character uppercase OpenPGP fingerprint, or `SHA256:...` for SSH.",
		}),
		publicKey: Type.String({
			description: "Public key material: ASCII-armored OpenPGP public key, or OpenSSH `authorized_keys` line.",
		}),
		allowedEmails: Type.Array(Type.String(), {
			description: "Lower-case committer/tagger email addresses this key may sign for.",
		}),
		updatedAt: Timestamp,
	},
	{
		title: "EnvironmentGitSigning",
		description:
			"Host-side Git commit and tag signing key attached to an environment. The private key stays sealed in Kantel " +
			"and in host memory only; sandboxes never see it.",
	},
);

export const Environment = Type.Object(
	{
		id: id("The environment's ID, such as `env_4kq9x2mt`."),
		accountId: Type.String(),
		name: Type.String(),
		description: Type.Optional(Type.String()),
		variables: Type.Array(EnvironmentVariable),
		files: Type.Array(EnvironmentFile),
		repos: Type.Array(EnvironmentRepo),
		grants: Type.Array(EgressGrant),
		gitSigning: Type.Optional(EnvironmentGitSigning),
		sandboxCount: Type.Integer({ description: "How many sandboxes were made from it and still exist." }),
		createdAt: Timestamp,
		updatedAt: Timestamp,
	},
	{
		title: "Environment",
		description:
			"What a sandbox starts with: variables, secret files, repositories, egress grants and an optional host-side " +
			"Git signing key. A change reaches sandboxes made after it, except a protected variable's value, bindings, " +
			"grants and the Git signing key, which reach running ones within seconds.",
	},
);

export const EnvironmentList = Type.Object({ items: Type.Array(Environment) }, { title: "EnvironmentList" });

export const EnvironmentPath = Type.Object(
	{ environmentId: id("The environment's ID.") },
	{ title: "EnvironmentPath" },
);

export const EnvironmentVariablePath = Type.Object(
	{ environmentId: id("The environment's ID."), name: Type.String({ description: "The variable's name." }) },
	{ title: "EnvironmentVariablePath" },
);

export const CreateEnvironmentBody = Type.Object(
	{
		account: accountQuery,
		name: Type.String({
			pattern: ENVIRONMENT_NAME_PATTERN,
			description: "Unique in the account: lower-case letters, digits and dashes, at most 63.",
		}),
		description: Type.Optional(Type.String({ maxLength: 500 })),
	},
	{ title: "CreateEnvironmentBody" },
);

export const UpdateEnvironmentBody = Type.Object(
	{
		name: Type.Optional(Type.String({ pattern: ENVIRONMENT_NAME_PATTERN })),
		description: Type.Optional(Type.String({ maxLength: 500, description: "Empty clears it." })),
	},
	{ title: "UpdateEnvironmentBody" },
);

export const SetEnvironmentVariableBody = Type.Object(
	{
		protected: Type.Optional(Type.Boolean({ description: "Default false." })),
		value: Type.Optional(
			Type.String({
				maxLength: 32_768,
				description:
					"Required for a new variable and when it becomes protected or plain. Left out on a protected one, it keeps " +
					"its value (to change its bindings); a new value for a protected one is a rotation.",
			}),
		),
		bindings: Type.Optional(
			Type.Array(DestinationBinding, {
				maxItems: 32,
				description: "A protected variable's destinations, at least one. Left out, a protected one keeps its own.",
			}),
		),
	},
	{ title: "SetEnvironmentVariableBody" },
);

export const SetEnvironmentGitSigningBody = Type.Object(
	{
		format: Type.Optional(GitSigningFormat),
		privateKey: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 262_144,
				description:
					"ASCII-armored OpenPGP secret key or OpenSSH private key. Sealed at rest and never shown again. " +
					"Leave out to update `allowedEmails` while keeping the stored key.",
			}),
		),
		passphrase: Type.Optional(
			Type.String({
				maxLength: 4096,
				description: "Passphrase to unlock the private key, if encrypted. Sealed at rest and never shown again.",
			}),
		),
		allowedEmails: Type.Optional(
			Type.Array(Type.String({ minLength: 1, maxLength: 320 }), {
				minItems: 1,
				maxItems: 64,
				description:
					"Committer/tagger email addresses permitted to sign with this key. For GPG keys, defaults to the " +
					"key's User ID email addresses if omitted.",
			}),
		),
	},
	{
		title: "SetEnvironmentGitSigningBody",
		description: "Sets or rotates an environment's host-side Git signing key, or updates its allowed emails.",
	},
);

export const SetEnvironmentFileBody = Type.Object(
	{
		path: Type.String({ minLength: 1, maxLength: 1024, description: "Absolute, or relative to `/home/user`." }),
		mode: Type.Optional(Type.Integer({ minimum: 0, maximum: 4095, description: "Default 384 (0o600)." })),
		content: Type.Optional(
			Type.String({
				description: "At most 1 MiB, in `encoding`. Required for a new file; left out, the file keeps its contents.",
			}),
		),
		encoding: Type.Optional(FileEncoding),
	},
	{
		title: "SetEnvironmentFileBody",
		description: "`encoding` says how `content` is written: `utf8` (the default) or `base64`.",
	},
);

export const EnvironmentFileQuery = Type.Object(
	{ path: Type.String({ minLength: 1, maxLength: 1024 }) },
	{ title: "EnvironmentFileQuery" },
);

const EXPECTED =
	"The list as you last read it. Given, the write is refused with `conflict` if the list has changed since, so an " +
	"edit made from an older read can't undo someone else's: read it again and redo the edit. Left out, the list is " +
	"replaced whatever it holds.";

export const PutEnvironmentReposBody = Type.Object(
	{
		repos: Type.Array(EnvironmentRepo, { maxItems: 20 }),
		expected: Type.Optional(Type.Array(EnvironmentRepo, { maxItems: 20, description: EXPECTED })),
	},
	{ title: "PutEnvironmentReposBody" },
);

export const PutEgressGrantsBody = Type.Object(
	{
		grants: Type.Array(EgressGrantInput, { maxItems: 200 }),
		expected: Type.Optional(Type.Array(EgressGrantInput, { maxItems: 200, description: EXPECTED })),
	},
	{ title: "PutEgressGrantsBody" },
);

export const SandboxEnvironmentPath = Type.Object(
	{ sandboxId: id("The sandbox's ID."), environmentId: id("The environment's ID.") },
	{ title: "SandboxEnvironmentPath" },
);

export const AttachSandboxEnvironmentBody = Type.Object(
	{
		environment: Type.String({ description: "The environment, its ID or name in the sandbox's account." }),
		position: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"Where it goes in the sandbox's environments, from 0 (first, so every other one wins over it). Absent: last, " +
					"so it wins over the others.",
			}),
		),
	},
	{ title: "AttachSandboxEnvironmentBody" },
);

export const SandboxEnvironmentShadowed = Type.Object(
	{
		variables: Type.Array(Type.String(), {
			description: "Its variables a later environment, or the sandbox's own env, sets instead.",
		}),
		files: Type.Array(Type.String(), { description: "Its secret files' paths a later environment writes instead." }),
		repos: Type.Array(Type.String(), {
			description: "Its repositories' paths a later environment clones into instead.",
		}),
		gitSigning: Type.Optional(
			Type.Boolean({ description: "True when a later environment's Git signing key shadows this one's." }),
		),
	},
	{ title: "SandboxEnvironmentShadowed", description: "What of an environment a sandbox doesn't take from it." },
);

export const SandboxGitSigning = Type.Object(
	{
		environmentId: Type.String({ description: "The environment supplying the active signing key." }),
		format: GitSigningFormat,
		keyId: Type.String(),
		fingerprint: Type.String(),
		allowedEmails: Type.Array(Type.String()),
	},
	{ title: "SandboxGitSigning", description: "The host-side Git signing key active on a sandbox." },
);

export const SandboxEnvironment = Type.Object(
	{
		id: Type.String(),
		name: Type.String(),
		shadowed: SandboxEnvironmentShadowed,
		pending: Type.Boolean({
			description:
				"Some of its secret files and repositories aren't set up yet: a running sandbox's are being set up, unless " +
				"`pendingUntilStart`, and any other's are when it next runs.",
		}),
		pendingUntilStart: Type.Optional(
			Type.Boolean({
				description:
					"True where the sandbox runs and what is `pending` is set up only the next time it starts, as it couldn't be " +
					"now (a `sandbox.degraded` event says what failed). Otherwise absent, as from a Kantel from before this.",
			}),
		),
	},
	{ title: "SandboxEnvironment", description: "One of a sandbox's environments." },
);

export const SandboxEnvironments = Type.Object(
	{
		sandboxId: Type.String(),
		environments: Type.Array(SandboxEnvironment, {
			description:
				"In order: where two set the same variable, file, repository path or Git signing key, the later one wins.",
		}),
		gitSigning: Type.Optional(SandboxGitSigning),
		rulesPending: Type.Optional(
			Type.Boolean({
				description:
					"True while its machine runs, or may (in `error`), and its host hasn't said it has the grants, protected " +
					"variables and Git signing key these give it, so it may go by earlier ones: they are sent until the host " +
					"has them. Otherwise absent, as from a Kantel from before this.",
			}),
		),
	},
	{ title: "SandboxEnvironments", description: "A sandbox's environments, and what each gives it." },
);

export type EnvironmentVariable = Static<typeof EnvironmentVariable>;
export type EnvironmentFile = Static<typeof EnvironmentFile>;
export type EnvironmentRepo = Static<typeof EnvironmentRepo>;
export type GitSigningFormat = Static<typeof GitSigningFormat>;
export type EnvironmentGitSigning = Static<typeof EnvironmentGitSigning>;
export type SetEnvironmentGitSigningBody = Static<typeof SetEnvironmentGitSigningBody>;
export type SandboxGitSigning = Static<typeof SandboxGitSigning>;
export type Environment = Static<typeof Environment>;
export type AttachSandboxEnvironmentBody = Static<typeof AttachSandboxEnvironmentBody>;
export type SandboxEnvironment = Static<typeof SandboxEnvironment>;
export type SandboxEnvironments = Static<typeof SandboxEnvironments>;
