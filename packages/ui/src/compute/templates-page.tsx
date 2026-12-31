// The Templates pages (compute console, experimental): how a sandbox's machine is made. A template is a Kantel base
// image the deployment publishes (a channel it follows, or a digest it pins), or a custom image (a Dockerfile, or an
// image reference, built in an isolated build microVM behind its egress grants), its default vCPUs and memory, variables,
// a setup script that installs what it needs inside the machine, and egress grants, versioned. Kantel builds each
// version once (image to disk, boot, setup, snapshot) and new sandboxes start from that snapshot; the snapshot is only
// a cache, rebuilt in the background whenever what it was built from changes (the version, the base's digest, the
// kernel, Firecracker or the size), and until one is ready sandboxes boot the image fresh. The list shows each
// template's base, size and build; a template's page its definition, what new sandboxes start from, its snapshot cache
// and its versions. Every call goes through the `TemplatesSource` the host binds.

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Button } from "../primitives/button.tsx";
import { PageHeader } from "../primitives/form-layout.tsx";
import { numberText } from "../primitives/format.ts";
import { PlusIcon } from "../primitives/icons.tsx";
import { useLoad } from "../primitives/load.ts";
import { EmptyState } from "../primitives/surface.tsx";
import type { ComputeAccount, Template, TemplatesSource } from "./compute-model.ts";
import { cellSub, computePage, ReadFailed, TableFrame, TableSkeleton, table, td, tdName, th } from "./parts.tsx";
import { TemplateEditor } from "./template-editor.tsx";
import { BuildStatus, experimental } from "./template-status.tsx";
import { resourcesText } from "./template-summary.ts";
import { buildPollMs, NewTemplateView, TEMPLATE_POLL_MS } from "./template-view.ts";
import { behindText, bootsText, freshnessText, shortFreshnessText } from "./template-words.ts";

export { TemplatePage } from "./template-page.tsx";

export interface TemplatesPageProps {
	readonly source: TemplatesSource;
	readonly account: ComputeAccount;
	/** A template's own page. */
	readonly templateHref: (templateId: string) => string;
	/** Goes to a path without reloading: where New template lands. */
	readonly navigate?: (path: string) => void;
	/** A fixed time, for stories. */
	readonly now?: number;
	/** Open New template when the page opens. */
	readonly creating?: boolean;
	/** How often it reads the list again while a build runs. */
	readonly pollMs?: number;
}

export function TemplatesPage({
	source,
	account,
	templateHref,
	navigate,
	now: fixedNow,
	creating = false,
	pollMs = TEMPLATE_POLL_MS,
}: TemplatesPageProps) {
	const { state, reload } = useLoad(() => source.list(account.id), [source, account.id]);
	// New template's draft while it's open, and its create (see template-view.ts).
	const creator = useMemo(
		() => new NewTemplateView({ source, accountId: account.id, open: creating }),
		[source, account.id, creating],
	);
	const { draft: newDraft, saving: newSaving = false } = useSyncExternalStore(
		creator.subscribe,
		creator.state,
		creator.state,
	);
	const newOpen = newDraft !== undefined;
	// Read again while a build runs, so a row's build shows when it's ready or failed.
	const wait = state.status === "ready" && !newOpen ? buildPollMs(state.value, pollMs) : undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: each read schedules the next while a build runs.
	useEffect(() => {
		if (wait === undefined) return;
		const timer = setTimeout(reload, wait);
		return () => clearTimeout(timer);
	}, [wait, reload, state]);
	const now = fixedNow ?? Date.now();
	const addButton = (
		<Button variant="primary" icon={<PlusIcon size="sm" />} onClick={creator.open}>
			New template
		</Button>
	);

	if (newDraft !== undefined) {
		return (
			<div className={computePage}>
				<PageHeader title="New template" actions={experimental} />
				<TemplateEditor
					source={source}
					now={now}
					draft={newDraft}
					saving={newSaving}
					onChange={creator.change}
					submitLabel="Create template"
					onCancel={creator.cancel}
					onSave={async () => {
						const made = await creator.save();
						if (navigate !== undefined) navigate(templateHref(made.id));
						else reload();
					}}
				/>
			</div>
		);
	}

	return (
		<div className={computePage}>
			<PageHeader
				title={<span className="inline-flex items-center gap-2">Templates {experimental}</span>}
				lede="Machines set up once, so sandboxes made from them start in about a second."
				actions={addButton}
			/>
			{state.status === "error" ? (
				<ReadFailed error={state.error} otherwise="Kantel couldn't read the templates." onRetry={reload} />
			) : state.status === "loading" ? (
				<TableSkeleton rows={3} lines={2} />
			) : state.value.length === 0 ? (
				<EmptyState title="No templates yet" action={addButton}>
					Give sandboxes your tools from the start, such as Python with your packages installed.
				</EmptyState>
			) : (
				<TemplatesTable templates={state.value} templateHref={templateHref} navigate={navigate} now={now} />
			)}
		</div>
	);
}

function TemplatesTable({
	templates,
	templateHref,
	navigate,
	now,
}: {
	templates: readonly Template[];
	templateHref: (templateId: string) => string;
	navigate: ((path: string) => void) | undefined;
	now: number;
}) {
	const go = (href: string) => (event: { preventDefault: () => void }) => {
		if (navigate === undefined) return;
		event.preventDefault();
		navigate(href);
	};
	return (
		<TableFrame>
			<table className={table}>
				<thead>
					<tr>
						<th className={th} scope="col">
							Name
						</th>
						<th className={th} scope="col">
							Image
						</th>
						<th className={th} scope="col">
							Size
						</th>
						<th className={th} scope="col">
							Version
						</th>
						<th className={th} scope="col">
							Build
						</th>
						<th className={`${th} text-right`} scope="col">
							Sandboxes
						</th>
					</tr>
				</thead>
				<tbody>
					{templates.map((template) => {
						const behind = behindText(template);
						return (
							<tr key={template.id} data-template={template.id} className="hover:bg-hover">
								<td className={tdName}>
									<a
										className="block max-w-(--kt-card-width) truncate font-medium text-fg underline decoration-border-strong underline-offset-2"
										href={templateHref(template.id)}
										onClick={go(templateHref(template.id))}
									>
										{template.name}
									</a>
									{template.description === undefined ? null : (
										<span className={`${cellSub} max-w-(--kt-card-width) truncate`}>{template.description}</span>
									)}
								</td>
								<td className={td}>
									<span className="block max-w-56 truncate font-mono text-code" title={bootsText(template.spec)}>
										{bootsText(template.spec)}
									</span>
									{behind === undefined ? (
										<span className={cellSub}>
											{template.spec.image.kind === "image"
												? "Image reference"
												: template.spec.image.kind === "dockerfile"
													? "Dockerfile on its base"
													: template.spec.base.channel === undefined
														? "Pinned base"
														: "Follows its base"}
										</span>
									) : (
										<span className="block text-xs text-status-approval">{behind}</span>
									)}
								</td>
								<td className={`${td} tabular-nums`}>{resourcesText(template.spec)}</td>
								<td className={`${td} tabular-nums`}>v{template.version}</td>
								<td className={td}>
									<BuildStatus build={template.build} />
									<span className={cellSub} title={freshnessText(template, now)}>
										{shortFreshnessText(template, now)}
									</span>
								</td>
								<td className={`${td} text-right tabular-nums`}>{numberText(template.sandboxCount)}</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</TableFrame>
	);
}
