/** Environments: what a sandbox starts with, its secrets sealed. */
import type { computeSchema } from "@kantel/api";
import type { SealedValue } from "../secrets.ts";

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

/**
 * The key no two environments may share, an account's and a name: the store refuses a write that would give a second
 * environment one (`UniqueViolation`), in the write itself, so a create or rename on any gateway, however delayed,
 * never commits a name another environment holds.
 */
export const environmentNameKey = (environment: { readonly accountId: string; readonly name: string }) =>
	JSON.stringify([environment.accountId, environment.name]);
