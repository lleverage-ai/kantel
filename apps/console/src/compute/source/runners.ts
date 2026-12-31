// GitHub Actions runners (experimental).

import type { GithubRunnerJob, GithubRunners } from "@kantel/api/sdk";
import type { RunnersSource } from "@kantel/ui";
import { accountPools } from "./hosts.ts";
import { shapesOf } from "./sandbox-records.ts";
import type { Context } from "./shared.ts";
import { templateOf } from "./templates.ts";

const DEFAULT_MAX_RUNNERS = 20;

function connectionOf(found: GithubRunners): Awaited<ReturnType<RunnersSource["finishApp"]>> {
	const { id, accountId, owner, enabled, webhookUrl, lastWebhookAt, lastError } = found;
	return {
		id,
		accountId,
		owner,
		enabled,
		webhookUrl,
		...(found.scope === "organization" && found.runnerGroupId !== undefined
			? { runnerGroupId: found.runnerGroupId }
			: {}),
		...(lastWebhookAt === undefined ? {} : { lastWebhookAt }),
		...(lastError === undefined ? {} : { lastError }),
		kinds: found.pools.map(({ label, template, resources, maxRunners }) => {
			const now = found.status?.find((each) => each.label === label);
			return {
				queued: 0,
				starting: 0,
				idle: 0,
				busy: 0,
				...now,
				label,
				template,
				...resources,
				maxRunners: maxRunners ?? DEFAULT_MAX_RUNNERS,
			};
		}),
	};
}

/** Posts GitHub's form from this page, as making an App from a manifest asks: the browser goes to GitHub. */
function postForm({ url, manifest }: { readonly url: string; readonly manifest: string }): void {
	const form = document.createElement("form");
	form.method = "post";
	form.action = url;
	const field = document.createElement("input");
	field.type = "hidden";
	field.name = "manifest";
	field.value = manifest;
	form.append(field);
	document.body.append(form);
	form.submit();
}

function runnerJobOf({ pool, ...job }: GithubRunnerJob) {
	return {
		...job,
		...(pool === undefined ? {} : { kind: pool }),
	};
}

export function runnersSource(context: Context): RunnersSource {
	const { api } = context;
	return {
		watch: (accountId, changed) => context.live.watch(accountId, changed),
		following: (accountId) => context.live.following(accountId),
		// One request for every connection with its queues and shown jobs; falls back to per-connection reads on older gateways.
		list: async (accountId) => {
			const { items } = await api.listGithubRunners({ account: accountId, status: true, jobs: true });
			return Promise.all(
				items.map(async (item) => {
					const full = item.status === undefined ? await api.getGithubRunners(item.id) : item;
					const connection = connectionOf(full);
					return item.jobs === undefined ? connection : { ...connection, jobs: item.jobs.map(runnerJobOf) };
				}),
			);
		},
		jobs: async (id) => (await api.listGithubRunnerJobs(id)).items.map(runnerJobOf),
		check: (id) => api.checkGithubRunners(id),
		makeApp: async ({ accountId, owner }) =>
			postForm(await api.startGithubApp({ account: accountId, ...(owner === undefined ? {} : { owner }) })),
		finishApp: async (back) => connectionOf(await api.finishGithubApp(back)),
		connect: async ({ accountId, privateKey, runnerGroupId, ...app }) => {
			const { githubRunners, webhookSecret } = await api.createGithubRunners({
				account: accountId,
				name: app.owner,
				...app,
				privateKey: await privateKey.text(),
				...(runnerGroupId === undefined ? { scope: "repository" } : { runnerGroupId }),
			});
			return { connection: connectionOf(githubRunners), webhookSecret };
		},
		update: async (id, change) => {
			await api.updateGithubRunners(id, change);
		},
		newSecret: async (id) => (await api.rotateGithubRunnersSecret(id)).webhookSecret,
		disconnect: (id) => api.deleteGithubRunners(id),
		addKind: async (id, label, { vcpus, memoryMb, diskGb, poolId, ...input }) => {
			await api.putGithubRunnerKind(id, label, {
				...input,
				resources: { vcpus, memoryMb, ...(diskGb === undefined ? {} : { diskGb }) },
				...(poolId === undefined ? {} : { pool: poolId }),
			});
		},
		changeKind: async (id, label, { size, poolId, ...change }) => {
			await api.updateGithubRunnerKind(id, label, {
				...change,
				...(size === undefined ? {} : { resources: size }),
				...(poolId === undefined ? {} : { pool: poolId }),
			});
		},
		removeKind: (id, label) => api.deleteGithubRunnerKind(id, label),
		pools: (accountId) => accountPools(context, accountId),
		templates: async (accountId) => (await api.listTemplates({ account: accountId })).items.map(templateOf),
		shapes: async (accountId) => shapesOf(await api.getSandboxShapes({ account: accountId })),
	};
}
