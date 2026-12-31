/** Sticky disks: an account's named, versioned disks, cloned into microVMs and kept warm between them. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery, id } from "./common.ts";

export const SandboxStickyDiskInput = Type.Object(
	{
		disk: Type.String({ minLength: 1, description: "The sticky disk, by ID or name." }),
		path: Type.String({
			pattern: "^/[^\\0]*$",
			maxLength: 255,
			description:
				"Where it is mounted in the sandbox, such as `/var/lib/ci`: absolute, not `/` or a system directory.",
		}),
	},
	{ title: "SandboxStickyDiskInput" },
);

export const SandboxStickyDisk = Type.Object(
	{
		diskId: Type.String(),
		name: Type.String(),
		path: Type.String(),
		version: Type.Optional(
			Type.String({ description: "The version its copy was cloned from; absent for an empty disk." }),
		),
		state: Type.Union([Type.Literal("pending"), Type.Literal("mounted"), Type.Literal("failed")]),
		reason: Type.Optional(Type.String()),
	},
	{ title: "SandboxStickyDisk" },
);

const StickyDiskName = Type.String({
	pattern: "^[a-z0-9][a-z0-9-]{0,62}$",
	description: "Lower-case letters, digits and hyphens, unique in the account.",
});

export const StickyDiskVersion = Type.Object(
	{
		id: id("The version's ID, such as `sdv_3m4n5b`."),
		parent: Type.Optional(Type.String({ description: "The version it was cloned from; absent for one made empty." })),
		hostId: Type.String({ description: "The host it was committed on." }),
		sandboxId: Type.String({ description: "The sandbox it was committed from." }),
		sizeBytes: Type.Integer(),
		allocatedBytes: Type.Integer({ description: "What it takes on its host's disk, blocks it shares included." }),
		createdAt: Timestamp,
	},
	{ title: "StickyDiskVersion" },
);

export const StickyDisk = Type.Object(
	{
		id: id("The sticky disk's ID, such as `sdk_3m4n5b`."),
		accountId: Type.String(),
		name: StickyDiskName,
		description: Type.Optional(Type.String()),
		sizeGb: Type.Integer({ description: "Each copy's size: what a sandbox can fill." }),
		head: Type.Optional(Type.String({ description: "The newest committed version; absent until one is." })),
		versions: Type.Optional(
			Type.Array(StickyDiskVersion, {
				description: "The newest 20, newest first; an older gateway has them only on a get.",
			}),
		),
		poolId: Type.Optional(
			Type.String({
				description:
					"The pool it belongs to (`Pool`): the one its create named, else the pool of the first sandbox it was " +
					"attached to. It is attached only to sandboxes in that pool. Absent until then.",
			}),
		),
		createdAt: Timestamp,
		updatedAt: Timestamp,
	},
	{
		title: "StickyDisk",
		description:
			"A named, versioned disk, attached to microVMs at a path. Each sandbox gets its own copy-on-write copy of the " +
			"newest version its host has (an empty disk at first), writes what it likes, and its writes go when it does " +
			"unless it is committed: a commit makes that sandbox's copy the disk's next version. For caches that jobs warm " +
			"and reuse, such as a pnpm store, Docker's images or a git mirror. Experimental.",
	},
);

export const StickyDiskList = Type.Object({ items: Type.Array(StickyDisk) }, { title: "StickyDiskList" });

export const StickyDiskPath = Type.Object(
	{ stickyDiskId: id("The sticky disk's ID or name.") },
	{ title: "StickyDiskPath" },
);

export const CreateStickyDiskBody = Type.Object(
	{
		account: accountQuery,
		name: StickyDiskName,
		description: Type.Optional(Type.String({ maxLength: 500 })),
		sizeGb: Type.Integer({ minimum: 1, maximum: 2048 }),
		pool: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					"The pool it belongs to, an ID or name, as a sandbox's create names one: it is attached only to sandboxes in " +
					"that pool. Default: the pool of the first sandbox it is attached to.",
			}),
		),
	},
	{ title: "CreateStickyDiskBody" },
);

export const CommitStickyDiskPath = Type.Object(
	{ sandboxId: id("The sandbox's ID."), stickyDiskId: id("The sticky disk's ID or name.") },
	{ title: "CommitStickyDiskPath" },
);

export type StickyDisk = Static<typeof StickyDisk>;
export type StickyDiskVersion = Static<typeof StickyDiskVersion>;
export type SandboxStickyDisk = Static<typeof SandboxStickyDisk>;
export type SandboxStickyDiskInput = Static<typeof SandboxStickyDiskInput>;
