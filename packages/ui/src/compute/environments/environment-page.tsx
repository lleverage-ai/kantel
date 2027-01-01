// One environment (compute console): its variables, secret files, repositories and egress grants, each with its own add
// and remove.

import { useEffect, useState } from "react";
import { PageHeader } from "../../primitives/form-layout.tsx";
import { plural } from "../../primitives/format.ts";
import { PencilIcon } from "../../primitives/icons.tsx";
import { useLoad } from "../../primitives/load.ts";
import { EllipsisIcon, TrashIcon } from "../../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../../primitives/menu.tsx";
import { Badge } from "../../primitives/status.tsx";
import { Notice } from "../../primitives/surface.tsx";
import type {
	Environment,
	EnvironmentFile,
	EnvironmentRepo,
	EnvironmentsSource,
	EnvironmentVariable,
} from "../compute-model.ts";
import { inspectedHosts } from "../egress/egress-rules.ts";
import { changeGrants } from "../egress/grants-write.ts";
import { GrantsSection } from "../grants-section.tsx";
import { type OpenAccount, OtherAccount } from "../other-account.tsx";
import { BackLink, SaidNotice, useSaid } from "../page-top.tsx";
import { computePage, ReadFailed, TableSkeleton } from "../parts.tsx";
import { DeleteEnvironmentDialog, DetailsDialog } from "./environment-dialogs.tsx";
import { FileDialog, FilesSection } from "./environment-files.tsx";
import { RepoDialog, ReposSection } from "./environment-repos.tsx";
import { RotateDialog, VariableDialog } from "./environment-variable-dialog.tsx";
import { dialogProtection, NO_PROTECTED_VALUES_TEXT, VariablesSection } from "./environment-variables.tsx";

export interface EnvironmentPageProps {
	readonly source: EnvironmentsSource;
	readonly environmentId: string;
	/**
	 * The account the console has selected. An environment of another account (a link, or Back after switching) is
	 * opened there (`openAccount`).
	 */
	readonly accountId?: string;
	/** Opens another of the viewer's accounts, for a link to something in one. */
	readonly openAccount?: OpenAccount;
	/** The list, for the way back and after a delete. */
	readonly listHref: string;
	readonly navigate?: (path: string) => void;
	/** Its name, once read and when it changes: for the window's title. */
	readonly onName?: (id: string, name: string) => void;
	/** A fixed time, for stories. */
	readonly now?: number;
	/** Open Add variable when the page opens, protected, for a story. */
	readonly addingProtected?: boolean;
}

type Editing =
	| { readonly kind: "variable"; readonly variable?: EnvironmentVariable; readonly protect?: boolean }
	| { readonly kind: "rotate"; readonly variable: EnvironmentVariable }
	| { readonly kind: "file"; readonly file?: EnvironmentFile }
	| { readonly kind: "repo" }
	| { readonly kind: "details" }
	| { readonly kind: "delete" };

export function EnvironmentPage({
	source,
	environmentId,
	accountId,
	openAccount,
	listHref,
	navigate,
	onName,
	now: fixedNow,
	addingProtected = false,
}: EnvironmentPageProps) {
	const { state, reload } = useLoad(() => source.get(environmentId), [source, environmentId]);
	// What a change answered, ahead of the next read.
	const [saved, setSaved] = useState<Environment>();
	const [editing, setEditing] = useState<Editing | undefined>(
		addingProtected ? { kind: "variable", protect: true } : undefined,
	);
	const said = useSaid();
	const { say, sayFailed } = said;
	const canProtect = source.protectedValues !== false;
	// The repository list is saved whole, from the list it was changed from, so one change waits for the last.
	const [savingRepos, setSavingRepos] = useState(false);
	const now = fixedNow ?? Date.now();
	const env = saved ?? (state.status === "ready" ? state.value : undefined);
	const name = env?.name;
	useEffect(() => {
		if (name !== undefined) onName?.(environmentId, name);
	}, [onName, environmentId, name]);

	const apply = async (change: Promise<Environment>, done: string): Promise<void> => {
		const next = await change;
		setSaved(next);
		say(done);
	};
	const applyRepos = async (repos: readonly EnvironmentRepo[], done: string): Promise<void> => {
		if (env === undefined) return;
		if (savingRepos) throw new Error("The repositories are still being saved. Try again in a moment.");
		setSavingRepos(true);
		try {
			await apply(source.setRepos(env.id, repos), done);
		} finally {
			setSavingRepos(false);
		}
	};

	const back = (
		<BackLink href={listHref} navigate={navigate}>
			Environments
		</BackLink>
	);

	if (env === undefined) {
		return (
			<div className={computePage}>
				{back}
				{state.status === "error" ? (
					<ReadFailed error={state.error} otherwise="Kantel couldn't read the environment." onRetry={reload} />
				) : (
					<TableSkeleton rows={2} lines={2} />
				)}
			</div>
		);
	}

	if (accountId !== undefined && env.accountId !== accountId) {
		return (
			<div className={computePage}>
				{back}
				<OtherAccount thing="environment" accountId={env.accountId} openAccount={openAccount} />
			</div>
		);
	}

	const bindings = env.variables.flatMap((variable) => variable.bindings);
	const inspected = inspectedHosts(bindings, env.grants);
	const pageMenu: MenuEntry[] = [
		{
			kind: "item",
			id: "details",
			label: "Edit name and description",
			icon: <PencilIcon size="sm" />,
			onSelect: () => setEditing({ kind: "details" }),
		},
		{ kind: "separator", id: "sep-delete" },
		{
			kind: "item",
			id: "delete",
			label: "Delete environment",
			icon: <TrashIcon />,
			danger: true,
			onSelect: () => setEditing({ kind: "delete" }),
		},
	];

	return (
		<div className={computePage}>
			{back}
			<PageHeader
				title={env.name}
				{...(env.description === undefined ? {} : { lede: env.description })}
				actions={
					<>
						<Badge>{plural(env.sandboxCount, "sandbox", "sandboxes")}</Badge>
						<Menu label={`Actions for ${env.name}`} icon={<EllipsisIcon />} entries={pageMenu} align="end" />
					</>
				}
			/>
			<Notice announce={false}>
				{canProtect
					? "A sandbox gets what's here when it's made using this environment, or when this is attached to it. A protected variable's new value reaches running sandboxes on their next request, with the same placeholder."
					: `A sandbox gets what's here when it's made using this environment, or when this is attached to it. ${NO_PROTECTED_VALUES_TEXT}`}
			</Notice>
			<SaidNotice of={said} />

			<VariablesSection
				env={env}
				now={now}
				canProtect={canProtect}
				onAdd={(protect) => setEditing({ kind: "variable", protect })}
				onEdit={(variable) => setEditing({ kind: "variable", variable })}
				onRotate={(variable) => setEditing({ kind: "rotate", variable })}
				onRemove={(variable) =>
					apply(source.removeVariable(env.id, variable.name), `Removed ${variable.name}.`).catch((caught: unknown) =>
						sayFailed(caught, `Kantel couldn't remove ${variable.name}.`),
					)
				}
			/>

			<FilesSection
				env={env}
				now={now}
				canAdd={canProtect}
				onAdd={() => setEditing({ kind: "file" })}
				onReplace={(file) => setEditing({ kind: "file", file })}
				onRemove={(file) =>
					apply(source.removeFile(env.id, file.path), `Removed ${file.path}.`).catch((caught: unknown) =>
						sayFailed(caught, `Kantel couldn't remove ${file.path}.`),
					)
				}
			/>

			<ReposSection
				env={env}
				saving={savingRepos}
				onAdd={() => setEditing({ kind: "repo" })}
				onRemove={(repo) =>
					applyRepos(
						env.repos.filter((each) => each.url !== repo.url),
						`Removed ${repo.url}.`,
					).catch((caught: unknown) => sayFailed(caught, `Kantel couldn't remove ${repo.url}.`))
				}
			/>

			<GrantsSection
				id="environment-grants-title"
				title="Egress grants"
				description={`On top of the account's egress policy. Deny wins.${
					inspected.length === 0 ? "" : ` The proxy decrypts HTTPS only to ${inspected.join(", ")}.`
				}`}
				grants={env.grants}
				onSave={(next) =>
					apply(
						changeGrants(
							env.grants,
							next,
							async () => {
								const newest = await source.get(env.id);
								setSaved(newest);
								return newest;
							},
							(grants, expected) => source.setGrants(env.id, grants, expected),
						),
						"Saved the grants.",
					)
				}
			/>

			<EnvironmentDialogs
				source={source}
				env={env}
				editing={editing}
				canProtect={canProtect}
				apply={apply}
				applyRepos={applyRepos}
				onClose={() => setEditing(undefined)}
				onDeleted={() => navigate?.(listHref)}
			/>
		</div>
	);
}

/** The dialog that's open over the page: each makes its change, which the page shows, and closes. */
function EnvironmentDialogs({
	source,
	env,
	editing,
	canProtect,
	apply,
	applyRepos,
	onClose,
	onDeleted,
}: {
	source: EnvironmentsSource;
	env: Environment;
	editing: Editing | undefined;
	canProtect: boolean;
	/** Shows the environment a change answers, and says what was done. */
	apply: (change: Promise<Environment>, done: string) => Promise<void>;
	applyRepos: (repos: readonly EnvironmentRepo[], done: string) => Promise<void>;
	onClose: () => void;
	onDeleted: () => void;
}) {
	switch (editing?.kind) {
		case "variable":
			return (
				<VariableDialog
					environmentId={env.id}
					{...(editing.variable === undefined ? {} : { variable: editing.variable })}
					{...dialogProtection(editing.variable, editing.protect, canProtect)}
					taken={env.variables.map((variable) => variable.name)}
					onClose={onClose}
					onSave={(input) =>
						apply(
							source.setVariable(env.id, input),
							editing.variable === undefined ? `Added ${input.name}.` : `Saved ${input.name}.`,
						)
					}
				/>
			);
		case "rotate":
			return (
				<RotateDialog
					environmentId={env.id}
					variable={editing.variable}
					onClose={onClose}
					onRotate={(value) =>
						apply(
							source.setVariable(env.id, {
								name: editing.variable.name,
								protected: true,
								value,
								bindings: editing.variable.bindings,
							}),
							`Rotated ${editing.variable.name}. Running sandboxes use the new value from their next request.`,
						)
					}
				/>
			);
		case "file":
			return (
				<FileDialog
					environmentId={env.id}
					{...(editing.file === undefined ? {} : { file: editing.file })}
					onClose={onClose}
					onSave={(input) => apply(source.setFile(env.id, input), `Saved ${input.path}.`)}
				/>
			);
		case "repo":
			return (
				<RepoDialog
					environmentId={env.id}
					taken={env.repos.map((repo) => repo.url)}
					onClose={onClose}
					onAdd={(repo) => applyRepos([...env.repos, repo], `Added ${repo.url}.`)}
				/>
			);
		case "details":
			return (
				<DetailsDialog
					title="Edit environment"
					submitLabel="Save"
					environment={env}
					onClose={onClose}
					onSave={(input) => apply(source.update(env.id, input), "Saved.")}
				/>
			);
		case "delete":
			return (
				<DeleteEnvironmentDialog
					env={env}
					onClose={onClose}
					onDelete={async () => {
						await source.remove(env.id);
						onDeleted();
					}}
				/>
			);
		default:
			return null;
	}
}
