/** Reading users in the SQL identity directory, by ID or by a sign-in's subject. It needs the driver. */
import type { SqlDriver } from "@kantel/sql";
import { type StoredUser, storedUserOf, USER_COLUMNS, USER_COLUMNS_OF_U, type UserRow } from "./sql-rows.ts";

export interface SqlUserReads {
	userById(userId: unknown): Promise<StoredUser | undefined>;
	/** The user whose subject `externalSubject` is, or who was linked to it. */
	userBySubject(externalSubject: string): Promise<StoredUser | undefined>;
}

export function createSqlUserReads({ driver }: { readonly driver: SqlDriver }): SqlUserReads {
	async function userById(userId: unknown): Promise<StoredUser | undefined> {
		if (typeof userId !== "string") return undefined;
		const [row] = await driver.query<UserRow>(`SELECT ${USER_COLUMNS} FROM identity_users WHERE id = ?`, [userId]);
		return row === undefined ? undefined : storedUserOf(row);
	}

	/** The user whose subject `externalSubject` is, or who was linked to it (`identity_user_subjects`): one statement. */
	async function userBySubject(externalSubject: string): Promise<StoredUser | undefined> {
		const [row] = await driver.query<UserRow>(
			`SELECT ${USER_COLUMNS} FROM identity_users WHERE external_subject = ?
			UNION ALL
			SELECT ${USER_COLUMNS_OF_U} FROM identity_user_subjects s JOIN identity_users u ON u.id = s.user_id
			WHERE s.external_subject = ?`,
			[externalSubject, externalSubject],
		);
		return row === undefined ? undefined : storedUserOf(row);
	}

	return { userById, userBySubject };
}
