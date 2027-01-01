/**
 * Who may administer a GitHub runner integration, whether the deployment has any, and where an integration's webhook is:
 * what each of its routes asks first. Nothing is kept here.
 */
import { KantelError } from "@kantel/contracts";
import { actingAccount, type Principal, requireScope } from "../auth.ts";
import type { HostAdmin } from "../hosts/host-admin.ts";
import type { ComputeStore } from "../store.ts";
import type { StoredGithubRunners } from "./github-runners.ts";
import type { GithubRunnersSettings } from "./runner-integrations.ts";

/** What GitHub runners' routes answer while they are off. */
const GITHUB_RUNNERS_OFF =
	"GitHub runners are off here; the deployment turns them on with KANTEL_GITHUB_RUNNERS=experimental";

export interface RunnerAccessOptions {
	readonly store: ComputeStore;
	/** Where the API's routes are served, for the webhook's address. */
	readonly apiBasePath: string;
	/** Absent, GitHub runners are off: every route answers `not_supported`. */
	readonly runnerSettings?: GithubRunnersSettings;
	readonly publicUrlView: HostAdmin["publicUrlView"];
}

export interface RunnerAccess {
	requireGithubRunners(): void;
	githubRunnersFor(principal: Principal, id: string): Promise<StoredGithubRunners>;
	githubWebhookUrl(request: Request, id: string): Promise<string>;
}

export function createRunnerAccess(options: RunnerAccessOptions): RunnerAccess {
	const { store, apiBasePath, runnerSettings, publicUrlView } = options;

	const requireGithubRunners = (): void => {
		if (runnerSettings === undefined) throw new KantelError("not_supported", GITHUB_RUNNERS_OFF);
	};
	/** The account's integration `id`, for a caller who may administer it; `not_found` for any other. */
	async function githubRunnersFor(principal: Principal, id: string): Promise<StoredGithubRunners> {
		requireGithubRunners();
		const record = await store.githubRunners.get(id);
		if (record === undefined || record.retiringAt !== undefined) {
			throw new KantelError("not_found", "No such GitHub runner integration");
		}
		const { role } = await actingAccount(store, principal, record.accountId).catch(() => {
			throw new KantelError("not_found", "No such GitHub runner integration");
		});
		requireScope(principal, "account:admin", role);
		return record;
	}
	const githubWebhookUrl = async (request: Request, id: string) =>
		`${(await publicUrlView(request)).publicUrl}${apiBasePath}/github-runners/${id}/webhook`;

	return { requireGithubRunners, githubRunnersFor, githubWebhookUrl };
}
