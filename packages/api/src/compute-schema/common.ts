/** What the compute plane's shapes share: IDs, pages and the account a request acts in. */
import Type from "typebox";

export const id = (description: string) => Type.String({ description });

export const limit = Type.Optional(
	Type.Integer({ minimum: 1, maximum: 500, description: "At most this many; default 50." }),
);

export const cursor = Type.Optional(Type.String({ description: "A previous page's `nextCursor`." }));

export const nextCursor = Type.Optional(Type.String({ description: "Present when more items follow." }));

export const accountQuery = Type.Optional(
	Type.String({
		description:
			"The account to act in: the caller's personal account (the default for a person) or an organisation they belong " +
			"to. An API key always acts in its own account, and naming another is `forbidden`.",
	}),
);

export const PageQueryCompute = Type.Object({ limit, cursor }, { title: "ComputePageQuery" });

export const MOUNTS_EXPERIMENTAL =
	"Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`).";

export const AccountScopedQuery = Type.Object({ account: accountQuery }, { title: "AccountScopedQuery" });
