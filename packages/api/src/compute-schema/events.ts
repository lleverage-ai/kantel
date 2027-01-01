/** Events and webhooks. */
import Type, { type Static } from "typebox";
import { PlacementReason, Timestamp } from "../schema.ts";
import { accountQuery, cursor, id, limit, nextCursor } from "./common.ts";
import { GitSigningFormat } from "./environments.ts";
import { SandboxType } from "./sandbox-shapes.ts";
import { CreatedBy, SandboxStartup, SandboxState } from "./sandboxes.ts";

export const EventType = Type.Union(
	[
		Type.Literal("sandbox.created"),
		Type.Literal("sandbox.running"),
		Type.Literal("sandbox.stopped"),
		Type.Literal("sandbox.paused"),
		Type.Literal("sandbox.error"),
		Type.Literal("sandbox.degraded"),
		Type.Literal("sandbox.recovered"),
		Type.Literal("sandbox.environments_changed"),
		Type.Literal("sandbox.git_signed"),
		Type.Literal("sandbox.git_sign_refused"),
		Type.Literal("sandbox.oom_kill"),
		Type.Literal("sandbox.upgraded"),
		Type.Literal("sandbox.lost"),
		Type.Literal("sandbox.recreated"),
		Type.Literal("sandbox.deleted"),
		Type.Literal("snapshot.saved"),
		Type.Literal("snapshot.deleted"),
	],
	{
		title: "EventType",
		description:
			"`sandbox.created`: made, before it runs. `sandbox.running`: it runs commands now, after a create, resume, fork " +
			"or recovery. `sandbox.stopped`, `sandbox.paused`: it stopped (by a call, its auto-stop or its idle stop), or paused. " +
			"`sandbox.error`: it entered `error`. `sandbox.degraded`, `sandbox.recovered`: its host lost and regained it; " +
			"`sandbox.degraded` also when its environment's secret file or repository couldn't be set up (its reason " +
			"says which), which leaves it running, and when its guest agent stops answering (its `health` " +
			"`unresponsive`), with `sandbox.recovered` once it answers again. " +
			"`sandbox.environments_changed`: an environment was attached to it or detached from it (`data.attached` or " +
			"`data.detached`, and `data.environmentIds`, in order). " +
			"`sandbox.git_signed`, `sandbox.git_sign_refused`: the host signed or refused a Git commit/tag object for the " +
			"sandbox (`data.format`, `data.keyId`, `data.fingerprint`, `data.objectType`, `data.committer`, `data.object`, " +
			"`data.reason`, and `data.occurredAt`, when it did). " +
			"`sandbox.oom_kill`: a microVM ran out of memory and its kernel killed processes (`data.oomKills` of them since " +
			"its last reading); it keeps running. " +
			"`sandbox.upgraded`: an isolate became a microVM with the same ID (`upgradeSandbox`, or its `autoUpgrade`): " +
			"`data.from` and `data.to` the types, `data.previousState`, `data.path` (`host` when its own host made the " +
			"microVM, `control-plane` when its files were moved to another host), `data.files`, `data.bytes` and " +
			"`data.durationMs`. " +
			"`sandbox.lost`: its host stayed disconnected past the deployment's deadline, so it moved to `lost` " +
			"(`data.previousState`, and `data.reason`); it can only be deleted now. " +
			"`sandbox.recreated`: its host was lost, and it was made again on another host in its pool (its `onHostLost` " +
			"`recreate`), from the saved snapshot `snapshotId` names (`data.previousState`, the state it was lost in). " +
			"`sandbox.deleted`: erased. `snapshot.saved`, `snapshot.deleted`: a saved snapshot was made or deleted.",
	},
);

export const Event = Type.Object(
	{
		id: id("The event's ID, such as `evt_8x7w6v`: a webhook's delivery ID, so deduplicate on it."),
		type: EventType,
		accountId: Type.String(),
		createdAt: Timestamp,
		sandboxId: Type.Optional(Type.String()),
		snapshotId: Type.Optional(Type.String()),
		data: Type.Object(
			{
				name: Type.Optional(Type.String()),
				state: Type.Optional(SandboxState),
				previousState: Type.Optional(SandboxState),
				reason: Type.Optional(Type.String()),
				placementReason: Type.Optional(PlacementReason),
				actor: Type.Optional(CreatedBy),
				oomKills: Type.Optional(
					Type.Integer({
						minimum: 1,
						description: "`sandbox.oom_kill`: how many processes its kernel killed for memory since its last reading.",
					}),
				),
				// On `sandbox.running`, where its host said: the sandbox's `startup`.
				startup: Type.Optional(SandboxStartup),
				attached: Type.Optional(
					Type.String({ description: "`sandbox.environments_changed`: the environment attached." }),
				),
				detached: Type.Optional(
					Type.String({ description: "`sandbox.environments_changed`: the environment detached." }),
				),
				environmentIds: Type.Optional(
					Type.Array(Type.String(), {
						description: "`sandbox.environments_changed`: the sandbox's environments now, in order.",
					}),
				),
				from: Type.Optional(SandboxType),
				to: Type.Optional(SandboxType),
				path: Type.Optional(
					Type.Union([Type.Literal("host"), Type.Literal("control-plane")], {
						description:
							"`sandbox.upgraded`: `host` when the isolate's own host made the microVM and moved its files, " +
							"`control-plane` when the microVM went on another host and Kantel moved them.",
					}),
				),
				files: Type.Optional(
					Type.Integer({ minimum: 0, description: "`sandbox.upgraded`: the files, links and directories moved." }),
				),
				bytes: Type.Optional(Type.Integer({ minimum: 0, description: "`sandbox.upgraded`: the files' bytes." })),
				durationMs: Type.Optional(
					Type.Integer({ minimum: 0, description: "`sandbox.upgraded`: how long the upgrade took." }),
				),
				occurredAt: Type.Optional(
					Type.Integer({
						description:
							"`sandbox.git_signed` / `sandbox.git_sign_refused`: when the host signed or refused, by its own clock, in " +
							"milliseconds since the epoch. `createdAt` is when Kantel heard of it, which is later where the host was " +
							"cut off.",
					}),
				),
				format: Type.Optional(GitSigningFormat),
				keyId: Type.Optional(
					Type.String({ description: "`sandbox.git_signed` / `sandbox.git_sign_refused`: the signing key ID." }),
				),
				fingerprint: Type.Optional(
					Type.String({
						description: "`sandbox.git_signed` / `sandbox.git_sign_refused`: the signing key fingerprint.",
					}),
				),
				objectType: Type.Optional(
					Type.Union([Type.Literal("commit"), Type.Literal("tag"), Type.Literal("unknown")], {
						description: "`sandbox.git_signed` / `sandbox.git_sign_refused`: the Git object kind.",
					}),
				),
				committer: Type.Optional(
					Type.String({
						description: "`sandbox.git_signed` / `sandbox.git_sign_refused`: the committer or tagger email.",
					}),
				),
				object: Type.Optional(
					Type.String({
						description:
							"`sandbox.git_signed` / `sandbox.git_sign_refused`: the commit tree or tag target object hash.",
					}),
				),
			},
			{ title: "EventData" },
		),
	},
	{
		title: "Event",
		description: "Something that happened in an account: what webhooks deliver and the history shows.",
	},
);

export const EventPage = Type.Object({ items: Type.Array(Event), nextCursor }, { title: "EventPage" });

export const LiveHello = Type.Object(
	{
		type: Type.Literal("hello"),
		at: Timestamp,
		resumed: Type.Optional(
			Type.Boolean({
				description:
					"True when the stream goes on from the `position` it was opened with: nothing was missed, and what changed " +
					"since follows, so there is nothing to read again.",
			}),
		),
	},
	{
		title: "LiveHello",
		description:
			"The stream is open, or, over one that is, changes may have been missed (the gateway lost its own feed for a " +
			"while, or this stream fell far behind). Read what you show again after each one: changes made while no stream " +
			"was open are not sent, but for those of the few seconds before it opened, which follow its first.",
	},
);

export const LiveSandboxChange = Type.Object(
	{
		type: Type.Literal("sandbox"),
		sandboxId: Type.String(),
		accountId: Type.String(),
		state: SandboxState,
		previousState: Type.Optional(SandboxState),
		at: Timestamp,
	},
	{
		title: "LiveSandboxChange",
		description:
			"A sandbox moved to `state`, whoever moved it (a call from the console, the CLI, the API or an SDK, its auto-stop, " +
			"its host). Changes that come close together may be sent as one, to the latest state from the one before them all. " +
			"No `previousState`: it was just made. Read the sandbox for the rest.",
	},
);

export const LiveEnd = Type.Object(
	{
		type: Type.Literal("end"),
		position: Type.String({ description: "Where the stream got to: `position` of the next one." }),
	},
	{
		title: "LiveEnd",
		description:
			"The server is ending the stream, at the end of its 10 minutes, with everything until now sent. Open the next one " +
			"at once with this `position`, and its `hello` says whether it `resumed` from there.",
	},
);

export const WatchEventsQuery = Type.Object(
	{
		account: accountQuery,
		position: Type.Optional(
			Type.String({
				description:
					"The last stream's, from its `end`: this one goes on from there where Kantel still holds every change since, a few " +
					"seconds' worth, and its first `hello` then says `resumed`.",
			}),
		),
	},
	{ title: "WatchEventsQuery" },
);

export const LiveFrame = Type.Union([LiveHello, LiveSandboxChange, LiveEnd], {
	title: "LiveFrame",
	description: "One frame of the account's live stream.",
});

export const ListEventsQuery = Type.Object(
	{
		account: accountQuery,
		sandboxId: Type.Optional(Type.String()),
		type: Type.Optional(EventType),
		since: Type.Optional(Type.Integer()),
		limit,
		cursor,
	},
	{ title: "ListEventsQuery" },
);

export const Webhook = Type.Object(
	{
		id: id("The webhook's ID, such as `whk_3m4n5b`."),
		accountId: Type.String(),
		name: Type.String(),
		url: Type.String(),
		events: Type.Array(EventType),
		enabled: Type.Boolean(),
		createdAt: Timestamp,
		lastDelivery: Type.Optional(
			Type.Object(
				{ at: Timestamp, ok: Type.Boolean(), status: Type.Optional(Type.Integer()) },
				{ title: "WebhookLastDelivery" },
			),
		),
	},
	{
		title: "Webhook",
		description:
			"An HTTPS endpoint that gets an account's events, signed as Standard Webhooks are: `webhook-id`, " +
			"`webhook-timestamp` and `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of `id.timestamp.body`, keyed " +
			"by the secret after its `whsec_`). Failed deliveries are retried with backoff, up to 8 attempts.",
	},
);

export const WebhookList = Type.Object({ items: Type.Array(Webhook) }, { title: "WebhookList" });

export const WebhookPath = Type.Object({ webhookId: id("The webhook's ID.") }, { title: "WebhookPath" });

export const CreateWebhookBody = Type.Object(
	{
		account: accountQuery,
		name: Type.String({ minLength: 1, maxLength: 100 }),
		url: Type.String({ description: "HTTPS; a self-hosted install may allow `http://` to a private address." }),
		events: Type.Array(EventType, { minItems: 1 }),
	},
	{ title: "CreateWebhookBody" },
);

export const UpdateWebhookBody = Type.Object(
	{
		name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
		url: Type.Optional(Type.String()),
		events: Type.Optional(Type.Array(EventType, { minItems: 1 })),
		enabled: Type.Optional(Type.Boolean()),
	},
	{ title: "UpdateWebhookBody" },
);

export const WebhookWithSecret = Type.Object(
	{ webhook: Webhook, secret: Type.String({ description: "The signing secret, `whsec_…`. Shown once." }) },
	{ title: "WebhookWithSecret" },
);

export const WebhookDelivery = Type.Object(
	{
		id: id("The delivery's ID."),
		webhookId: Type.String(),
		eventId: Type.String(),
		eventType: EventType,
		state: Type.Union([Type.Literal("pending"), Type.Literal("delivered"), Type.Literal("failed")]),
		attempts: Type.Integer(),
		lastStatus: Type.Optional(Type.Integer()),
		lastError: Type.Optional(Type.String()),
		nextAttemptAt: Type.Optional(Timestamp),
		createdAt: Timestamp,
		deliveredAt: Type.Optional(Timestamp),
	},
	{ title: "WebhookDelivery" },
);

export const WebhookDeliveryPage = Type.Object(
	{ items: Type.Array(WebhookDelivery), nextCursor },
	{ title: "WebhookDeliveryPage" },
);

export type EventType = Static<typeof EventType>;
export type Event = Static<typeof Event>;
export type LiveFrame = Static<typeof LiveFrame>;
export type LiveSandboxChange = Static<typeof LiveSandboxChange>;
export type Webhook = Static<typeof Webhook>;
export type WebhookDelivery = Static<typeof WebhookDelivery>;

/** Every event type. */
export const EVENT_TYPES: readonly EventType[] = [
	"sandbox.created",
	"sandbox.running",
	"sandbox.stopped",
	"sandbox.paused",
	"sandbox.error",
	"sandbox.degraded",
	"sandbox.recovered",
	"sandbox.environments_changed",
	"sandbox.git_signed",
	"sandbox.git_sign_refused",
	"sandbox.oom_kill",
	"sandbox.upgraded",
	"sandbox.lost",
	"sandbox.recreated",
	"sandbox.deleted",
	"snapshot.saved",
	"snapshot.deleted",
];
