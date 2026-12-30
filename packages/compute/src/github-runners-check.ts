/**
 * What GitHub says of a runner integration's App (`checkGithubRunners`): each thing that keeps jobs from getting
 * runners, as a sentence for the person who can put it right. Kantel only hears from a webhook that arrives, so what
 * is wrong when none does is GitHub's to say.
 */
import type { computeSchema } from "@kantel/api";
import { isKantelError } from "@kantel/contracts";
import type { AppRegistration, GithubApp } from "./github-app.ts";
import type { StoredGithubRunners } from "./github-runners.ts";

/** The permissions an App needs for its runners, by where they are registered: GitHub's names, and its page's. */
export const RUNNER_PERMISSIONS = {
	organization: { organization_self_hosted_runners: "write", actions: "read" },
	repository: { administration: "write", actions: "read" },
} as const satisfies Record<computeSchema.GithubRunnersScope, Record<string, "read" | "write">>;
const PERMISSION_NAMES: { readonly [permission: string]: string } = {
	organization_self_hosted_runners: "Organization, Self-hosted runners",
	administration: "Repository, Administration",
	actions: "Repository, Actions",
};
export const RUNNER_EVENT = "workflow_job";

export async function checkGithubApp(
	app: GithubApp,
	record: Pick<StoredGithubRunners, "owner" | "scope" | "runnerGroupId" | "createdAt">,
	webhookUrl: string,
): Promise<computeSchema.GithubRunnersCheck> {
	let registration: AppRegistration;
	try {
		registration = await app.registration();
	} catch (error) {
		// GitHub away says nothing of the App: only its refusal does.
		if (!isKantelError(error) || error.code !== "invalid") throw error;
		return { problems: [`GitHub refuses the App's ID and private key. ${error.message}.`] };
	}
	const problems: string[] = [];
	const { hook } = registration;
	if (hook === undefined) problems.push("The App has no webhook. Give it this page's webhook URL and secret.");
	else if (hook.url !== webhookUrl) problems.push(`The App sends its webhooks to ${hook.url}, not to Kantel.`);
	else if (hook.contentType !== "json") problems.push("The App's webhook must send application/json.");
	if (!registration.events.includes(RUNNER_EVENT)) {
		problems.push("The App isn't subscribed to the Workflow job event.");
	}
	for (const [permission, level] of Object.entries(RUNNER_PERMISSIONS[record.scope])) {
		const has = registration.permissions[permission];
		if (has === "write" || has === level) continue;
		problems.push(`The App needs the permission ${PERMISSION_NAMES[permission]}: ${level}.`);
	}

	const installationId = await app.findInstallation(record.owner);
	if (installationId === undefined) {
		problems.push(`The App isn't installed on ${record.owner}.`);
		return { problems, installUrl: `${registration.url}/installations/new` };
	}
	// Deliveries from before Kantel had the App (its first ping comes as it is made) say nothing of now.
	const last = await app.lastDelivery(record.createdAt);
	if (last !== undefined && (last.statusCode < 200 || last.statusCode >= 300)) {
		problems.push(
			last.statusCode === 401
				? "Kantel refused GitHub's last webhook: the App's webhook secret isn't the one Kantel has."
				: `GitHub's last webhook to Kantel failed: ${last.statusCode === 0 ? last.status : `${last.statusCode} ${last.status}`}.`,
		);
	}
	if (record.scope !== "organization") return { problems };

	const runnerGroups = await app.runnerGroups(installationId, record.owner).catch((error: unknown) => {
		// Without the permission (said above) GitHub refuses the list.
		if (isKantelError(error) && error.code === "invalid") return undefined;
		throw error;
	});
	if (runnerGroups === undefined) return { problems };
	const group = runnerGroups.find((each) => each.id === record.runnerGroupId);
	if (group === undefined) {
		problems.push(`${record.owner} has no runner group ${record.runnerGroupId}. Choose another.`);
	} else if (group.publicRepositories) {
		problems.push(
			`Public repositories may use the runner group ${group.name}, so anyone who opens a pull request there could run code on your hosts.`,
		);
	}
	return { problems, runnerGroups };
}
