/**
 * Who made something: as its record keeps them, and named as they are now when it is answered.
 */
import type { computeSchema } from "@kantel/api";
import type { Principal } from "./auth.ts";
import { isPlaceholderName, personName } from "./names.ts";
import type { ComputeStore, StoredUser } from "./store.ts";
import { unique } from "./util.ts";

type Sandbox = computeSchema.Sandbox;

export interface Makers {
	/** Whoever makes a call, as the record of what they make keeps them. */
	actorOf(principal: Principal): Sandbox["createdBy"];
	nameOfUser(userId: string): Promise<string | undefined>;
	withMakersNamed<T extends { readonly createdBy: Sandbox["createdBy"] }>(items: readonly T[]): Promise<T[]>;
	withMakerNamed<T extends { readonly createdBy: Sandbox["createdBy"] }>(item: T): Promise<T>;
}

export function createMakers({ store }: { readonly store: ComputeStore }): Makers {
	const actorOf = (principal: Principal): Sandbox["createdBy"] =>
		principal.kind === "key"
			? { kind: "api_key", id: principal.keyId, name: principal.keyName }
			: { kind: "user", id: principal.userId, name: personName(principal) };

	const nameOf = ({ id, name, email }: StoredUser) => personName({ userId: id, name, email });

	/** What a person is called now, by user ID: undefined for someone the store doesn't know. */
	async function nameOfUser(userId: string): Promise<string | undefined> {
		const user = await store.users.get(userId);
		return user === undefined ? undefined : nameOf(user);
	}

	/**
	 * `items` with each person who made one named as they are now when their record names them by a user ID: gateways
	 * named everyone that way once, and what they made then still says so. They are looked up together.
	 */
	async function withMakersNamed<T extends { readonly createdBy: Sandbox["createdBy"] }>(
		items: readonly T[],
	): Promise<T[]> {
		const unnamed = ({ createdBy }: T) =>
			createdBy.kind === "user" && isPlaceholderName(createdBy.name, createdBy.id) ? [createdBy.id] : [];
		const ids = unique(items.flatMap(unnamed));
		if (ids.length === 0) return [...items];
		const names = new Map((await store.users.list(undefined, { id: ids })).map((user) => [user.id, nameOf(user)]));
		return items.map((item) => {
			const name = unnamed(item).map((id) => names.get(id))[0];
			return name === undefined ? item : { ...item, createdBy: { ...item.createdBy, name } };
		});
	}

	const withMakerNamed = async <T extends { readonly createdBy: Sandbox["createdBy"] }>(item: T): Promise<T> =>
		(await withMakersNamed([item]))[0] ?? item;

	return { actorOf, nameOfUser, withMakersNamed, withMakerNamed };
}
