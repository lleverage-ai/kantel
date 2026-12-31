// One template (compute console, experimental): its definition, what new sandboxes start from, its snapshot cache and
// its versions, or its editor.

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Button } from "../primitives/button.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { PageHeader } from "../primitives/form-layout.tsx";
import { plural } from "../primitives/format.ts";
import { PencilIcon, PlusIcon } from "../primitives/icons.tsx";
import { EllipsisIcon, ReconnectIcon, TrashIcon } from "../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../primitives/menu.tsx";
import { Badge } from "../primitives/status.tsx";
import type { Template, TemplatesSource } from "./compute-model.ts";
import { useDialogChange } from "./dialog-change.tsx";
import { type OpenAccount, OtherAccount } from "./other-account.tsx";
import { BackLink, type Said, SaidNotice, useSaid } from "./page-top.tsx";
import { computePage, ReadFailed, SectionHeading, TableSkeleton } from "./parts.tsx";
import { BuildPanel } from "./template-build.tsx";
import { Definition } from "./template-definition.tsx";
import { TemplateEditor } from "./template-editor.tsx";
import { SnapshotCache, VersionTable } from "./template-history.tsx";
import { experimental } from "./template-status.tsx";
import { TEMPLATE_POLL_MS, type TemplateEditing, TemplateView } from "./template-view.ts";
import { rebuildText } from "./template-words.ts";

export interface TemplatePageProps {
	readonly source: TemplatesSource;
	readonly templateId: string;
	/** The account the console has selected: a template of another account is opened there (`openAccount`). */
	readonly accountId?: string;
	/** Opens another of the viewer's accounts, for a link to something in one. */
	readonly openAccount?: OpenAccount;
	/** The list, for the way back and after a delete. */
	readonly listHref: string;
	/** New sandbox with this template picked. */
	readonly newSandboxHref?: (templateId: string) => string;
	readonly navigate?: (path: string) => void;
	/** Its name, once read and when it changes: for the window's title. */
	readonly onName?: (id: string, name: string) => void;
	/** A fixed time, for stories. */
	readonly now?: number;
	/** Open the editor when the page opens, for a story. */
	readonly editing?: boolean;
	/** How often it reads the template again while a build runs. */
	readonly pollMs?: number;
}

/** Rebuild: its current version's snapshot built again, saying what new sandboxes start from meanwhile. */
function useRebuild(source: TemplatesSource, { say, sayFailed }: Said, reload: () => void) {
	const [rebuilding, setRebuilding] = useState(false);
	const rebuild = (templateId: string) => {
		setRebuilding(true);
		source.rebuild(templateId).then(
			(rebuilt) => {
				setRebuilding(false);
				say(rebuildText(rebuilt));
				reload();
			},
			(caught: unknown) => {
				setRebuilding(false);
				sayFailed(caught, "Kantel couldn't rebuild the template.");
			},
		);
	};
	return { rebuilding, rebuild };
}

export function TemplatePage({
	source,
	templateId,
	accountId,
	openAccount,
	listHref,
	newSandboxHref,
	navigate,
	onName,
	now: fixedNow,
	editing: startEditing = false,
	pollMs = TEMPLATE_POLL_MS,
}: TemplatePageProps) {
	// The template, its snapshot cache and versions, read again while a build runs so the page shows it ready or failed,
	// and the editor, which no read reaches once it's open (see template-view.ts).
	const view = useMemo(
		() => new TemplateView({ source, templateId, pollMs, editing: startEditing }),
		[source, templateId, pollMs, startEditing],
	);
	useEffect(() => {
		view.start();
		return () => view.stop();
	}, [view]);
	const { read: state, editing } = useSyncExternalStore(view.subscribe, view.state, view.state);
	const name = state.status === "ready" ? state.value.template.name : undefined;
	useEffect(() => {
		if (name !== undefined) onName?.(templateId, name);
	}, [onName, templateId, name]);
	const reload = view.reload;
	const [deleting, setDeleting] = useState(false);
	const said = useSaid();
	const { say } = said;
	const { rebuilding, rebuild } = useRebuild(source, said, reload);
	const now = fixedNow ?? Date.now();
	const back = (
		<BackLink href={listHref} navigate={navigate}>
			Templates
		</BackLink>
	);

	const otherAccount = (template: Pick<Template, "accountId">) => (
		<div className={computePage}>
			{back}
			<OtherAccount thing="template" accountId={template.accountId} openAccount={openAccount} />
		</div>
	);

	// The editor comes before the reads: what they answer, or a failure, waits until it closes.
	if (editing !== undefined) {
		const { template: edited } = editing;
		if (accountId !== undefined && edited.accountId !== accountId) return otherAccount(edited);
		return (
			<div className={computePage}>
				{back}
				<EditTemplate
					source={source}
					editing={editing}
					view={view}
					now={now}
					onSaved={(next) =>
						say(next.version === edited.version ? "Saved." : `Saved v${next.version}. Kantel is building it.`)
					}
				/>
			</div>
		);
	}

	if (state.status !== "ready") {
		return (
			<div className={computePage}>
				{back}
				{state.status === "error" ? (
					<ReadFailed error={state.error} otherwise="Kantel couldn't read the template." onRetry={reload} />
				) : (
					<TableSkeleton rows={3} lines={2} />
				)}
			</div>
		);
	}

	const { template, snapshots, versions } = state.value;
	if (accountId !== undefined && template.accountId !== accountId) return otherAccount(template);

	const pageMenu: MenuEntry[] = [
		{
			kind: "item",
			id: "edit",
			label: "Edit template",
			icon: <PencilIcon size="sm" />,
			onSelect: view.edit,
		},
		{ kind: "separator", id: "sep-delete" },
		{
			kind: "item",
			id: "delete",
			label: "Delete template",
			icon: <TrashIcon />,
			danger: true,
			onSelect: () => setDeleting(true),
		},
	];

	return (
		<div className={computePage}>
			{back}
			<PageHeader
				title={
					<span className="inline-flex items-center gap-2">
						{template.name} <Badge>v{template.version}</Badge>
					</span>
				}
				{...(template.description === undefined ? {} : { lede: template.description })}
				actions={
					<>
						{experimental}
						<Button icon={<ReconnectIcon />} busy={rebuilding} onClick={() => rebuild(template.id)}>
							Rebuild
						</Button>
						{newSandboxHref === undefined ? null : (
							<Button
								variant="primary"
								icon={<PlusIcon size="sm" />}
								onClick={() => navigate?.(newSandboxHref(template.id))}
							>
								New sandbox
							</Button>
						)}
						<Menu label={`Actions for ${template.name}`} icon={<EllipsisIcon />} entries={pageMenu} align="end" />
					</>
				}
			/>
			<SaidNotice of={said} />

			<BuildPanel template={template} now={now} />
			<Definition template={template} />
			<SnapshotCache template={template} snapshots={snapshots} now={now} />
			<section className="flex flex-col gap-3" aria-labelledby="template-versions">
				<SectionHeading id="template-versions" title="Versions" />
				<VersionTable versions={versions} now={now} />
			</section>

			{deleting ? (
				<DeleteTemplateDialog
					template={template}
					onClose={() => setDeleting(false)}
					onDelete={async () => {
						await source.remove(template.id);
						navigate?.(listHref);
					}}
				/>
			) : null}
		</div>
	);
}

/** The template's editor, over the draft its page's `view` keeps. */
function EditTemplate({
	source,
	editing: { template, draft, saving = false },
	view,
	now,
	onSaved,
}: {
	source: TemplatesSource;
	editing: TemplateEditing;
	view: TemplateView;
	now: number;
	onSaved: (saved: Template) => void;
}) {
	return (
		<>
			<PageHeader
				title={`Edit ${template.name}`}
				lede={`Saving makes v${template.version + 1} and builds it. Until it's ready, new sandboxes ${
					draft.imageKind !== "kantel-base" ? "can't start from it" : "take longer to start"
				}.`}
				actions={experimental}
			/>
			<TemplateEditor
				source={source}
				now={now}
				draft={draft}
				saving={saving}
				onChange={view.change}
				submitLabel="Save"
				onCancel={view.cancel}
				onSave={async () => onSaved(await view.save())}
			/>
		</>
	);
}

function DeleteTemplateDialog({
	template,
	onClose,
	onDelete,
}: {
	template: Template;
	onClose: () => void;
	onDelete: () => Promise<void>;
}) {
	const { busy, failure, close, make } = useDialogChange(onClose, "Kantel couldn't delete the template.");
	return (
		<Dialog
			open
			title={`Delete ${template.name}?`}
			onClose={close}
			onSubmit={() => make(onDelete())}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="danger" busy={busy}>
						Delete
					</Button>
				</>
			}
		>
			<p className="m-0 text-sm text-muted">
				Its versions and built snapshots go.{" "}
				{template.sandboxCount === 0
					? "No sandbox was made from it."
					: `The ${plural(template.sandboxCount, "sandbox", "sandboxes")} made from it keep running, and keep their own snapshots.`}
			</p>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}
