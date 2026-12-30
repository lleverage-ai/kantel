/**
 * Who made something: as its record keeps them, and named as they are now when it is answered.
 */
import type { computeSchema } from "@kantel/api";
import type { Principal } from "./auth.ts";
import { isPlaceholderName, personName } from "./names.ts";
import type { ComputeStore } from "./store.ts";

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

	/** What a person is called now, by user ID: undefined for someone the store doesn't know. */
	async function nameOfUser(userId: string): Promise<string | undefined> {
		const user = await store.users.get(userId);
		return user === undefined ? undefined : personName({ userId: user.id, name: user.name, email: user.email });
	}

	/**
	 * `items` with each person who made one named as they are now when their record names them by a user ID: gateways
	 * named everyone that way once, and what they made then still says so. Each person is looked up once.
	 */
	async function withMakersNamed<T extends { readonly createdBy: Sandbox["createdBy"] }>(
		items: readonly T[],
	): Promise<T[]> {
		const names = new Map<string, Promise<string | undefined>>();
		return Promise.all(
			items.map(async (item) => {
				const maker = item.createdBy;
				if (maker.kind !== "user" || !isPlaceholderName(maker.name, maker.id)) return item;
				let name = names.get(maker.id);
				if (name === undefined) {
					name = nameOfUser(maker.id);
					names.set(maker.id, name);
				}
				const named = await name;
				return named === undefined || named === maker.name ? item : { ...item, createdBy: { ...maker, name: named } };
			}),
		);
	}

	const withMakerNamed = async <T extends { readonly createdBy: Sandbox["createdBy"] }>(item: T): Promise<T> =>
		(await withMakersNamed([item]))[0] ?? item;

	return { actorOf, nameOfUser, withMakersNamed, withMakerNamed };
}
