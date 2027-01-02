/**
 * What sandboxes mount, and signed URLs of their files (`MountsStore`), in memory here and in SQL in `mounts-sql.ts`.
 */
import type { computeSchema } from "@kantel/api";
import type { SealedValue } from "../secrets.ts";
import type { Collection } from "./collection.ts";
import { memoryCollection, memoryTable, removeSome } from "./memory.ts";

/**
 * A delete's claim on a record (mounts): while it is fresh, a create mounting the source refuses, so the delete's count
 * of sandboxes mounting it can't miss one. A claim older than a minute is a delete that never finished, and ignored.
 */
export interface DeleteClaim {
	readonly token: string;
	readonly at: number;
}

/**
 * A bundle an account uploaded (mounts): its ID is `<accountId>/<digest>`, so an account has a digest once. Its bytes
 * are the bundle store's, kept as `generation` of the digest, which this record alone owns: they are kept before it is
 * published and removed only once it is gone, so they are there for as long as it is.
 */
export interface StoredBundle {
	readonly id: string;
	readonly accountId: string;
	/** `sha256:<hex>`. */
	readonly digest: string;
	readonly sizeBytes: number;
	readonly createdAt: number;
	readonly createdBy?: string;
	/** The generation of the digest its bytes are kept as (`BundleBlobStore`). Absent: 0, from before generations. */
	readonly generation?: number;
	readonly deleting?: DeleteClaim;
}

/** A bucket an account's sandboxes may mount prefixes of (mounts). Its credentials are sealed, and never answered. */
export interface StoredBucketSource {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly provider: computeSchema.BucketProvider;
	readonly bucket: string;
	readonly endpoint?: string;
	readonly region?: string;
	/** The credentials' JSON, sealed at `bucketSources:<id>:credentials`. */
	readonly credentials?: SealedValue;
	readonly createdAt: number;
	readonly deleting?: DeleteClaim;
}

/**
 * A signed file URL: its ID is the SHA-256 hex of its token, which only its answer shows. It is for one file
 * of one sandbox, one way, until `expiresAt`.
 */
export interface StoredFileUrl {
	readonly id: string;
	readonly sandboxId: string;
	readonly accountId: string;
	/** Absolute. */
	readonly path: string;
	/** `GET` downloads the file, `PUT` uploads it. */
	readonly method: "GET" | "PUT";
	readonly expiresAt: number;
	readonly createdAt: number;
	/**
	 * Who made it (`encodeGrantee`): checked again each time it is used. Such a URL's ID is `boundFileUrlId`'s, so a
	 * gateway from before it never finds it. Absent from one made before it was kept, whose ID is its token's SHA-256.
	 */
	readonly grantee?: string;
	/** An upload's permissions, where asked for: a gateway from before it was kept writes the file 0644. */
	readonly mode?: number;
	/** An upload's, where it is to replace nothing. Such a URL is kept where a gateway from before it finds none (`fileUrlId`). */
	readonly ifAbsent?: true;
}

/** Mounts' bundles and bucket sources, and file URLs. */
export interface MountsStore {
	readonly bundles: Collection<StoredBundle>;
	readonly bucketSources: Collection<StoredBucketSource>;
	readonly fileUrls: Collection<StoredFileUrl>;
	/**
	 * Deletes up to `limit` expired signed file URLs (`expiresAt <= before`) directly in the database without loading
	 * the collection into memory; answers how many rows were removed.
	 */
	pruneExpiredFileUrls(before: number, limit: number): Promise<number>;
}

/** `MountsStore` in memory. */
export function memoryMounts(): MountsStore {
	const fileUrls = memoryTable<StoredFileUrl>();
	return {
		bundles: memoryCollection(),
		bucketSources: memoryCollection(),
		fileUrls: fileUrls.collection,
		pruneExpiredFileUrls: async (before, limit) => removeSome(fileUrls, limit, (url) => url.expiresAt <= before),
	};
}
