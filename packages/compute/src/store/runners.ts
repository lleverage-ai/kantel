/**
 * GitHub Actions runners' records (`RunnersStore`; what they are is in `github-runners.ts`), in memory here and in
 * SQL in `runners-sql.ts`.
 */
import type {
	StoredGithubRunnerJob,
	StoredGithubRunnerMachine,
	StoredGithubRunners,
} from "../runners/github-runners.ts";
import type { Collection } from "./collection.ts";
import type { StoredApiKey } from "./keys.ts";
import { type MemoryTable, memoryCollection, memoryTable, removeSome } from "./memory.ts";

/** The runners' integrations, their jobs and their machines. */
export interface RunnersStore {
	/** GitHub Actions runners (`github-runners.ts`): the integrations, the jobs their webhooks told of, and their runners. */
	readonly githubRunners: Collection<StoredGithubRunners>;
	/** Stores a new integration and the key its runners act through: both, or neither. */
	connectGithubRunners(record: StoredGithubRunners, key: StoredApiKey): Promise<void>;
	/** Takes a new integration back: removes its record and stores its key as `revoked`, both or neither. */
	disconnectGithubRunners(id: string, revoked: StoredApiKey): Promise<void>;
	readonly githubRunnerJobs: Collection<StoredGithubRunnerJob>;
	/**
	 * Returns up to `limit` newest `githubRunnerJobs` of `integrationId`, ordered by `queuedAt DESC, jobId DESC`
	 * directly in the database without loading older jobs into memory.
	 */
	listRecentGithubRunnerJobs(integrationId: string, limit: number): Promise<StoredGithubRunnerJob[]>;
	/**
	 * Deletes up to `limit` ended (`completed` or `ignored`) `githubRunnerJobs` of `integrationId` whose `updatedAt < before`
	 * directly in the database without loading them into memory; answers how many rows were removed.
	 */
	pruneGithubRunnerJobs(integrationId: string, before: number, limit: number): Promise<number>;
	/**
	 * Deletes up to `limit` `githubRunnerJobs` matching `where` directly in the database without loading them into
	 * memory; answers how many rows were removed.
	 */
	deleteGithubRunnerJobs(
		where: { readonly integrationId: string } | { readonly accountId: string },
		limit: number,
	): Promise<number>;
	readonly githubRunnerMachines: Collection<StoredGithubRunnerMachine>;
}

/** `RunnersStore` in memory, but the keys' table (`apiKeys`), which an integration's own key is stored in. */
export function memoryRunners(apiKeys: MemoryTable<StoredApiKey>): RunnersStore {
	const githubRunners = memoryTable<StoredGithubRunners>();
	const githubRunnerJobs = memoryTable<StoredGithubRunnerJob>();
	return {
		githubRunners: githubRunners.collection,
		async connectGithubRunners(record, key) {
			// Both copied before either is written.
			const made = structuredClone({ record, key });
			apiKeys.set(made.key);
			githubRunners.set(made.record);
		},
		async disconnectGithubRunners(id, revoked) {
			if (apiKeys.records.has(revoked.id)) apiKeys.set(revoked);
			githubRunners.remove(id);
		},
		githubRunnerJobs: githubRunnerJobs.collection,
		async listRecentGithubRunnerJobs(integrationId, limit) {
			const batch = Math.max(1, limit);
			return githubRunnerJobs
				.entries()
				.filter(({ record }) => record.integrationId === integrationId)
				.sort((a, b) => b.record.queuedAt - a.record.queuedAt || b.record.jobId - a.record.jobId)
				.slice(0, batch)
				.map(({ record }) => structuredClone(record));
		},
		async pruneGithubRunnerJobs(integrationId, before, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of githubRunnerJobs.entries()) {
				if (removed >= batch) break;
				if (
					record.integrationId === integrationId &&
					(record.state === "completed" || record.state === "ignored") &&
					record.updatedAt < before &&
					githubRunnerJobs.remove(record.id)
				) {
					removed++;
				}
			}
			return removed;
		},
		async deleteGithubRunnerJobs(where, limit) {
			return removeSome(githubRunnerJobs, limit, (record) =>
				"integrationId" in where ? record.integrationId === where.integrationId : record.accountId === where.accountId,
			);
		},
		githubRunnerMachines: memoryCollection(),
	};
}
