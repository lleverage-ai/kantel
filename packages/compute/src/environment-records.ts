/**
 * One environment read, changed, and answered as the API shows it: for a caller who may act on it, or by the ID or name
 * a create gives. What the routes on an environment share.
 */
import type { computeSchema } from "@kantel/api";
import { type Principal, requireScope, roleIn } from "./auth.ts";
import type { Egress } from "./egress.ts";
import { copyBinding, copyGrant, copyRepo } from "./environment-forms.ts";
import type {
	ComputeStore,
	StoredEnvironment,
	StoredEnvironmentFile,
	StoredEnvironmentGitSigning,
	StoredEnvironmentVariable,
	StoredPolicyChange,
	StoredSandbox,
} from "./store.ts";
import { notFound } from "./util.ts";

export interface EnvironmentRecordsOptions {
	readonly store: ComputeStore;
	readonly egress: Pick<Egress, "sandboxesWith">;
}

export interface EnvironmentRecords {
	/** An environment as the API answers it; `account`, its account's sandboxes as `undeleted` read them, if read already. */
	environmentView(
		environment: StoredEnvironment,
		account?: readonly StoredSandbox[],
	): Promise<computeSchema.Environment>;
	/** An environment the caller may act on with `scope`; `not_found` when it doesn't exist or isn't in their accounts. */
	environmentFor(
		principal: Principal,
		environmentId: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredEnvironment>;
	/** The environment a create names in an account: an environment's ID, or its name. */
	environmentIn(accountId: string, ref: string): Promise<StoredEnvironment>;
	/** Changes an environment with `update` (what it `owes` with it), as written; `not_found` when it went meanwhile. */
	changeEnvironment(
		environmentId: string,
		change: (current: StoredEnvironment) => StoredEnvironment,
		owes?: (written: StoredEnvironment) => StoredPolicyChange | undefined,
	): Promise<StoredEnvironment>;
}

export function createEnvironmentRecords(options: EnvironmentRecordsOptions): EnvironmentRecords {
	const { store } = options;
	const { sandboxesWith } = options.egress;

	const variableView = (variable: StoredEnvironmentVariable): computeSchema.EnvironmentVariable => ({
		name: variable.name,
		protected: variable.protected,
		// Never a protected one's: it is kept sealed, and only its sandboxes' hosts are given it.
		...(variable.protected || variable.value === undefined ? {} : { value: variable.value }),
		bindings: variable.protected ? variable.bindings.map(copyBinding) : [],
		updatedAt: variable.updatedAt,
	});

	const fileView = (file: StoredEnvironmentFile): computeSchema.EnvironmentFile => ({
		path: file.path,
		mode: file.mode,
		sizeBytes: file.sizeBytes,
		updatedAt: file.updatedAt,
	});

	const gitSigningView = (signing: StoredEnvironmentGitSigning): computeSchema.EnvironmentGitSigning => ({
		format: signing.format,
		keyId: signing.keyId,
		fingerprint: signing.fingerprint,
		publicKey: signing.publicKey,
		allowedEmails: [...signing.allowedEmails],
		updatedAt: signing.updatedAt,
	});

	async function environmentView(
		environment: StoredEnvironment,
		account?: readonly StoredSandbox[],
	): Promise<computeSchema.Environment> {
		const made = await sandboxesWith(environment, account);
		return {
			id: environment.id,
			accountId: environment.accountId,
			name: environment.name,
			...(environment.description === undefined ? {} : { description: environment.description }),
			variables: environment.variables.map(variableView),
			files: environment.files.map(fileView),
			repos: environment.repos.map(copyRepo),
			grants: environment.grants.map(copyGrant),
			...(environment.gitSigning === undefined ? {} : { gitSigning: gitSigningView(environment.gitSigning) }),
			sandboxCount: made.length,
			createdAt: environment.createdAt,
			updatedAt: environment.updatedAt,
		};
	}

	async function environmentFor(
		principal: Principal,
		environmentId: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredEnvironment> {
		const environment = await store.environments.get(environmentId);
		if (environment === undefined) throw notFound("environment");
		const role = await roleIn(store, principal, environment.accountId);
		if (role === undefined) throw notFound("environment");
		requireScope(principal, scope, role);
		return environment;
	}

	async function environmentIn(accountId: string, ref: string): Promise<StoredEnvironment> {
		const byId = await store.environments.get(ref);
		if (byId !== undefined && byId.accountId === accountId) return byId;
		const [byName] = await store.environments.list({ accountId, name: ref });
		if (byName === undefined) throw notFound(`environment ${ref}`);
		return byName;
	}

	async function changeEnvironment(
		environmentId: string,
		change: (current: StoredEnvironment) => StoredEnvironment,
		owes?: (written: StoredEnvironment) => StoredPolicyChange | undefined,
	): Promise<StoredEnvironment> {
		const changed = await store.environments.update(environmentId, change, undefined, owes);
		if (changed === undefined) throw notFound("environment");
		return changed;
	}

	return { environmentView, environmentFor, environmentIn, changeEnvironment };
}
