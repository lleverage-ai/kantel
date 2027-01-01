/** Environments: what a sandbox starts with, its secrets sealed. */
import type { computeSchema } from "@kantel/api";
import type { SealedValue } from "../secrets.ts";
import type { Collection } from "./collection.ts";

/** An environment's variable: a plain one's value, or a protected one's sealed. */
export interface StoredEnvironmentVariable {
	readonly name: string;
	readonly protected: boolean;
	/** A plain variable's value. */
	readonly value?: string;
	/** A protected variable's value, sealed with `environmentAad(id, "variables", name)`. Never answered. */
	readonly sealed?: SealedValue;
	readonly bindings: readonly computeSchema.DestinationBinding[];
	readonly updatedAt: number;
}

/** An environment's secret file; its contents sealed with `environmentAad(id, "files", path)`. */
export interface StoredEnvironmentFile {
	readonly path: string;
	readonly mode: number;
	readonly sizeBytes: number;
	readonly sealed: SealedValue;
	readonly updatedAt: number;
}

/** An environment's host-side Git signing key; its private key and optional passphrase stay sealed at rest. */
export interface StoredEnvironmentGitSigning {
	readonly format: computeSchema.GitSigningFormat;
	readonly keyId: string;
	readonly fingerprint: string;
	readonly publicKey: string;
	readonly allowedEmails: readonly string[];
	/** Sealed with `gitSigningAad(envId, "privateKey")`. Never answered. */
	readonly sealedKey: SealedValue;
	/** Sealed with `gitSigningAad(envId, "passphrase")`. Never answered. */
	readonly sealedPassphrase?: SealedValue;
	readonly version: number;
	readonly updatedAt: number;
}

export interface StoredEnvironment {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly description?: string;
	readonly variables: readonly StoredEnvironmentVariable[];
	readonly files: readonly StoredEnvironmentFile[];
	readonly repos: readonly computeSchema.EnvironmentRepo[];
	readonly grants: readonly computeSchema.EgressGrant[];
	readonly gitSigning?: StoredEnvironmentGitSigning;
	/** Moves on with every change to its protected variables, so a host knows its copy of them is stale. */
	readonly secretsVersion: number;
	/** Moves on with every change to its Git signing key (set, rotate, update or remove). */
	readonly signingVersion?: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/** What of an environment says whether a sandbox's Git signing is behind: a whole one does, or `environmentSigning`'s. */
export interface EnvironmentSigning {
	readonly id: string;
	readonly signingVersion?: number;
	/** Its key's own version, for one from before `signingVersion`. */
	readonly gitSigning?: { readonly version: number };
}

/** The version of an environment's Git signing key; none where it never had one. */
export const environmentSigningVersion = (environment: EnvironmentSigning): number | undefined =>
	environment.signingVersion ?? environment.gitSigning?.version;

export interface EnvironmentsStore {
	/**
	 * The signing versions of these environments, by ID, without reading out their records, which carry their secret files;
	 * one there isn't is left out.
	 */
	environmentSigning(ids: readonly string[]): Promise<ReadonlyMap<string, EnvironmentSigning>>;
	/** The IDs among `ids` whose environment record still exists, without reading their records' data. */
	existingEnvironmentIds(ids: readonly string[]): Promise<ReadonlySet<string>>;
}

/** `EnvironmentsStore` over a memory collection. */
export function memoryEnvironments(environments: Pick<Collection<StoredEnvironment>, "list">): EnvironmentsStore {
	return {
		async environmentSigning(ids) {
			const read = ids.length === 0 ? [] : await environments.list(undefined, { id: ids });
			return new Map(
				read.map((environment) => {
					const signingVersion = environmentSigningVersion(environment);
					return [environment.id, { id: environment.id, ...(signingVersion === undefined ? {} : { signingVersion }) }];
				}),
			);
		},
		async existingEnvironmentIds(ids) {
			if (ids.length === 0) return new Set();
			const read = await environments.list(undefined, { id: [...new Set(ids)] });
			return new Set(read.map((environment) => environment.id));
		},
	};
}

/**
 * The key no two environments may share, an account's and a name: the store refuses a write that would give a second
 * environment one (`UniqueViolation`), in the write itself, so a create or rename on any gateway, however delayed,
 * never commits a name another environment holds.
 */
export const environmentNameKey = (environment: { readonly accountId: string; readonly name: string }) =>
	JSON.stringify([environment.accountId, environment.name]);
