/** Who is calling, accounts, organisations, their members and invites. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { ApiKeyScope } from "./api-keys.ts";
import { id } from "./common.ts";
import { SandboxVisibility } from "./sandboxes.ts";

export const AccountKind = Type.Union([Type.Literal("personal"), Type.Literal("organisation")], {
	title: "AccountKind",
	description:
		"`personal`: one person's own account, made at their first sign-in; what they create is theirs alone unless they " +
		"move it. `organisation`: an account people create or join, where sandboxes and snapshots are shared.",
});

export const MemberRole = Type.Union([Type.Literal("member"), Type.Literal("admin"), Type.Literal("owner")], {
	title: "MemberRole",
	description:
		"`member`: uses the organisation's shared sandboxes and snapshots and makes their own. `admin`: also manages " +
		"members, API keys, webhooks, telemetry and the proxy. `owner`: also renames or deletes the organisation. A " +
		"personal account's person is its `owner`.",
});

export const PersonalTokenPolicy = Type.Union([Type.Literal("allowed"), Type.Literal("blocked")], {
	title: "PersonalTokenPolicy",
	description:
		"Whether members' personal access tokens (`kpt_…`) may act in the organisation. `blocked`: a call made with one " +
		"is `forbidden` there, and members use the console or one of the organisation's API keys. Always `allowed` in a " +
		"personal account. Absent from a gateway before it: `allowed`.",
});

export const Account = Type.Object(
	{
		id: id("The account's ID, such as `acc_7f3k2m9q`."),
		kind: AccountKind,
		name: Type.String(),
		role: MemberRole,
		defaultVisibility: SandboxVisibility,
		personalTokens: Type.Optional(PersonalTokenPolicy),
		snapshotCopies: Type.Optional(
			Type.Boolean({
				description:
					"Whether Kantel keeps each saved snapshot on two hosts of its pool, where the pool has two or more that can hold " +
					"it, so losing one host loses none of the account's saved snapshots. Default true. Absent from a gateway before it.",
			}),
		),
		memberCount: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"Only in the list of accounts (`listAccounts`): how many people are in it. Absent from a gateway before it.",
			}),
		),
		createdAt: Timestamp,
	},
	{
		title: "Account",
		description: "An account the caller may act in, with the caller's role in it.",
	},
);

export const AccountList = Type.Object({ items: Type.Array(Account) }, { title: "AccountList" });

export const AccountPath = Type.Object({ accountId: id("The account's ID.") }, { title: "AccountPath" });

export const CallerFeatures = Type.Object(
	{
		accountHosts: Type.Optional(
			Type.Boolean({ description: "Whether accounts may add their own hosts (`/v1/hosts`)." }),
		),
		mounts: Type.Optional(
			Type.Boolean({ description: "Whether read-only mounts, bundles and bucket sources are on." }),
		),
		stickyDisks: Type.Optional(Type.Boolean({ description: "Whether sticky disks (`/v1/sticky-disks`) are on." })),
		templates: Type.Optional(Type.Boolean({ description: "Whether templates (`/v1/templates`) are on." })),
		images: Type.Optional(
			Type.Boolean({ description: "Whether base image patching (`/v1/admin/hosts/images`) is on." }),
		),
		githubRunners: Type.Optional(
			Type.Boolean({ description: "Whether GitHub Actions runners (`/v1/github-runners`) are on." }),
		),
	},
	{
		title: "CallerFeatures",
		description:
			"Which optional deployment features are turned on, so a console or client doesn't have to probe each route. " +
			"Absent from a gateway older than this field: probe the route and check for `not_supported` or 404.",
	},
);

export const Caller = Type.Object(
	{
		user: Type.Optional(
			Type.Object(
				{ id: Type.String(), name: Type.String(), email: Type.Optional(Type.String()) },
				{ title: "CallerUser" },
			),
		),
		apiKey: Type.Optional(
			Type.Object(
				{
					id: Type.String(),
					name: Type.String(),
					scopes: Type.Array(ApiKeyScope),
				},
				{ title: "CallerApiKey", description: "The key the call was signed in with, when it was a key." },
			),
		),
		personalToken: Type.Optional(
			Type.Object(
				{
					id: Type.String(),
					name: Type.String(),
					scopes: Type.Optional(Type.Array(ApiKeyScope)),
					accounts: Type.Optional(Type.Array(Type.String())),
					expiresAt: Timestamp,
				},
				{
					title: "CallerPersonalToken",
					description: "The personal access token the call was signed in with, when it was one, and its limits.",
				},
			),
		),
		accountId: Type.String({ description: "The account the call acts in when it names none." }),
		accounts: Type.Array(Account),
		superAdmin: Type.Boolean({ description: "Whether the caller may manage the deployment's hosts." }),
		sharedHosts: Type.Optional(
			Type.Boolean({
				description:
					"Whether the caller's sandboxes may go on the deployment's shared hosts. Where they may not, a sandbox needs a " +
					"host of its account's own (`/v1/hosts`). Absent from a gateway before it.",
			}),
		),
		mode: Type.Union([Type.Literal("selfhosted"), Type.Literal("hosted")], {
			title: "DeploymentMode",
			description: "`selfhosted`: an install someone runs for themselves. `hosted`: a hosted service with plans.",
		}),
		sandboxDomain: Type.Optional(
			Type.String({
				description:
					"The domain sandboxes' addresses are under: a sandbox's is `<subdomain>.<sandboxDomain>` and its exposed ports " +
					"`<port>-<subdomain>.<sandboxDomain>`, such as `kantel.run` on Kantel's hosted service. Absent when the " +
					"deployment names none.",
			}),
		),
		protectedValues: Type.Optional(
			Type.Boolean({
				description:
					"Whether the deployment keeps environments' protected variables and secret files (and bucket sources' " +
					"credentials). `false`: setting one is refused with `not_supported`, and plain variables still work. Absent " +
					"from a deployment older than this field: try, and read the error.",
			}),
		),
		features: Type.Optional(CallerFeatures),
	},
	{
		title: "Caller",
		description: "Who is calling, the accounts they may act in, and the deployment's mode and what it supports.",
	},
);

export const CreateOrganisationBody = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 100 }),
		defaultVisibility: Type.Optional(SandboxVisibility),
	},
	{ title: "CreateOrganisationBody" },
);

export const UpdateAccountBody = Type.Object(
	{
		name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
		defaultVisibility: Type.Optional(SandboxVisibility),
		personalTokens: Type.Optional(PersonalTokenPolicy),
		snapshotCopies: Type.Optional(
			Type.Boolean({
				description:
					"Keep each saved snapshot on two hosts of its pool (`Account.snapshotCopies`). Off, no new copies are made; " +
					"those there are stay until their snapshots are deleted.",
			}),
		),
	},
	{ title: "UpdateAccountBody" },
);

export const Member = Type.Object(
	{
		userId: Type.String(),
		name: Type.String(),
		email: Type.Optional(Type.String()),
		role: MemberRole,
		joinedAt: Timestamp,
	},
	{ title: "Member" },
);

export const MemberList = Type.Object({ items: Type.Array(Member) }, { title: "MemberList" });

export const MemberPath = Type.Object(
	{ accountId: id("The organisation's account ID."), userId: id("The member's user ID.") },
	{ title: "MemberPath" },
);

export const UpdateMemberBody = Type.Object({ role: MemberRole }, { title: "UpdateMemberBody" });

export const CreateInviteBody = Type.Object(
	{
		role: Type.Optional(MemberRole),
		email: Type.Optional(Type.String({ description: "Only this person may use it. Absent: anyone with the code." })),
		expiresInHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720, description: "Default 168 (a week)." })),
	},
	{ title: "CreateInviteBody" },
);

export const Invite = Type.Object(
	{
		id: id("The invite's ID."),
		accountId: Type.String(),
		role: MemberRole,
		email: Type.Optional(Type.String()),
		code: Type.Optional(
			Type.String({ description: "The join code, such as `kji_…`. Shown once, when the invite is made." }),
		),
		emailed: Type.Optional(
			Type.Boolean({
				description:
					"Only when the invite is made: whether Kantel emailed it, with a link that joins with its code. False " +
					"without an email, where the deployment sends no mail, or when the send failed.",
			}),
		),
		expiresAt: Timestamp,
		createdAt: Timestamp,
	},
	{ title: "Invite", description: "A way into an organisation: whoever joins with its code becomes a member." },
);

export const InviteList = Type.Object({ items: Type.Array(Invite) }, { title: "InviteList" });

export const InvitePath = Type.Object(
	{ accountId: id("The organisation's account ID."), inviteId: id("The invite's ID.") },
	{ title: "InvitePath" },
);

export const JoinOrganisationBody = Type.Object(
	{ code: Type.String({ description: "An invite's join code." }) },
	{ title: "JoinOrganisationBody" },
);

export type Account = Static<typeof Account>;
export type AccountKind = Static<typeof AccountKind>;
export type MemberRole = Static<typeof MemberRole>;
export type Member = Static<typeof Member>;
export type Invite = Static<typeof Invite>;
export type CallerFeatures = Static<typeof CallerFeatures>;
export type Caller = Static<typeof Caller>;
export type PersonalTokenPolicy = Static<typeof PersonalTokenPolicy>;
