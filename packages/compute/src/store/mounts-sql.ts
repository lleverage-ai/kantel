/** What sandboxes mount, and signed URLs of their files, in SQL (`store/mounts.ts`). */
import type { SqlDriver } from "@kantel/sql";
import type { MountsStore } from "./mounts.ts";
import { deleteSome, numberField, sqlCollection } from "./sql.ts";

/** `MountsStore` in SQL. */
export function sqlMounts(driver: SqlDriver): MountsStore {
	return {
		bundles: sqlCollection(driver, "bundles"),
		bucketSources: sqlCollection(driver, "bucketSources"),
		fileUrls: sqlCollection(driver, "fileUrls"),
		pruneExpiredFileUrls: (before, limit) =>
			deleteSome(
				driver,
				"fileUrls",
				`${numberField(driver.dialect === "postgres", "expiresAt")} <= ?`,
				[before],
				limit,
			),
	};
}
