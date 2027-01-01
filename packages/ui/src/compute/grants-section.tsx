// Egress grants as a section of a page: an environment's, or one sandbox's own (with its environment's shown above
// them, read-only). Each rule allows or denies a host, optionally for some methods and paths only, with no one asked.
// Add grant opens a dialog; Remove takes one out. Every change saves the whole list through `onSave`,
// made from the newest one.

import { useState } from "react";
import { Button, IconButton } from "../primitives/button.tsx";
import { CheckboxField, SegmentedControl, TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { FormField } from "../primitives/form-layout.tsx";
import { PlusIcon } from "../primitives/icons.tsx";
import { TrashIcon } from "../primitives/lucide.tsx";
import { Badge } from "../primitives/status.tsx";
import { type EgressGrant, HTTP_METHODS, type HttpMethod } from "./compute-model.ts";
import { useDialogChange } from "./dialog-change.ts";
import { hostProblem, pathProblem, splitList } from "./egress/egress-rules.ts";
import type { GrantsChange } from "./egress/grants-write.ts";
import { cellMono, cellSub, messageOf, RulesPending, SectionHeading, TableFrame, table, td, th } from "./parts.tsx";

let newGrants = 0;

export function GrantsSection({
	id,
	title,
	description,
	pending = false,
	grants,
	inherited,
	inheritedFrom,
	allowing,
	onAllowed,
	onSave,
}: {
	/** The heading's id, which labels the table. */
	id: string;
	title: string;
	description: string;
	/** A sandbox's, whose host hasn't taken its latest rules yet. */
	pending?: boolean;
	grants: readonly EgressGrant[];
	/** Grants this list sits on top of (a sandbox's environment's): shown, not editable here. */
	inherited?: readonly EgressGrant[];
	/** Where `inherited` come from, for their rows: "backend-dev". */
	inheritedFrom?: string;
	/** Opens Add grant on this host, from a denied request; `onAllowed` is told when it closes. */
	allowing?: string;
	onAllowed?: () => void;
	/** Saves what `next` makes of the grants: of a fresh read of them, where someone has changed them since (`changeGrants`). */
	onSave: (next: GrantsChange) => Promise<void>;
}) {
	const [adding, setAdding] = useState(false);
	const [failure, setFailure] = useState<string>();
	const [busy, setBusy] = useState<string>();
	// Every change replaces the whole list, so one waits for the last.
	const saving = busy !== undefined;
	const save = async (next: GrantsChange, what: string) => {
		if (saving) throw new Error("Kantel is still saving the last change.");
		setFailure(undefined);
		setBusy(what);
		try {
			await onSave(next);
		} finally {
			setBusy(undefined);
		}
	};
	const rows = [
		...(inherited ?? []).map((grant) => ({ grant, inherited: true })),
		...grants.map((grant) => ({ grant, inherited: false })),
	];
	return (
		<section className="flex min-w-0 flex-col gap-2" aria-labelledby={id}>
			<SectionHeading
				id={id}
				title={title}
				actions={
					<Button size="sm" icon={<PlusIcon size="sm" />} disabled={saving} onClick={() => setAdding(true)}>
						Add grant
					</Button>
				}
			/>
			<p className="m-0 text-sm text-muted">{description}</p>
			{pending ? <RulesPending /> : null}
			{failure === undefined ? null : <p className="m-0 text-sm text-status-error">{failure}</p>}
			{rows.length === 0 ? (
				<p className="m-0 text-sm text-muted">No grants: the account's egress policy decides.</p>
			) : (
				// The frame takes focus: inherited rows have nothing that does, and on a phone it scrolls sideways.
				<TableFrame className="kt-focusable" role="region" tabIndex={0} aria-label={`${title} table`}>
					<table className={table}>
						<thead>
							<tr>
								<th className={th} scope="col">
									Rule
								</th>
								<th className={th} scope="col">
									Domain
								</th>
								<th className={th} scope="col">
									Methods
								</th>
								<th className={th} scope="col">
									Paths
								</th>
								<th className={th} scope="col">
									<span className="kt-sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{rows.map(({ grant, inherited: fromEnvironment }) => (
								<tr key={`${fromEnvironment ? "env" : "own"}-${grant.id}`} data-grant={grant.id}>
									<td className={td}>
										{grant.action === "allow" ? <Badge tone="done">Allow</Badge> : <Badge tone="error">Deny</Badge>}
										{fromEnvironment ? (
											<span className={cellSub}>From {inheritedFrom ?? "the environment"}</span>
										) : null}
									</td>
									<td className={td}>
										<span className={`${cellMono} text-fg`}>{grant.host}</span>
									</td>
									<td className={td}>
										<span className={cellMono}>{grant.methods.length === 0 ? "Any" : grant.methods.join(", ")}</span>
									</td>
									<td className={td}>
										<span className={cellMono}>{grant.paths.length === 0 ? "Any" : grant.paths.join(", ")}</span>
									</td>
									<td className={`${td} w-0 text-right`}>
										{fromEnvironment ? null : (
											<IconButton
												size="xs"
												variant="ghost"
												icon={<TrashIcon />}
												label={`Remove the grant for ${grant.host}`}
												busy={busy === grant.id}
												disabled={saving}
												onClick={() =>
													void save((newest) => newest.filter((entry) => entry.id !== grant.id), grant.id).catch(
														(caught: unknown) =>
															setFailure(messageOf(caught, "Kantel couldn't save the grants. Try again.")),
													)
												}
											/>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</TableFrame>
			)}
			{adding || allowing !== undefined ? (
				<GrantDialog
					{...(allowing === undefined ? {} : { initialHost: allowing })}
					onClose={() => {
						setAdding(false);
						onAllowed?.();
					}}
					onAdd={(grant) => save((newest) => [...newest, grant], "add")}
				/>
			) : null}
		</section>
	);
}

/** Add grant: allow or deny, a host, and optionally methods and paths. */
function GrantDialog({
	initialHost = "",
	onClose,
	onAdd,
}: {
	initialHost?: string;
	onClose: () => void;
	onAdd: (grant: EgressGrant) => Promise<void>;
}) {
	const methodsId = "grant-methods";
	const [action, setAction] = useState<EgressGrant["action"]>("allow");
	const [host, setHost] = useState(initialHost);
	const [methods, setMethods] = useState<readonly HttpMethod[]>([]);
	const [paths, setPaths] = useState("");
	const [tried, setTried] = useState(false);
	const { busy, failure, make } = useDialogChange({
		onClose,
		what: `add the grant for ${host.trim()}`,
		of: undefined,
	});
	const hostError = hostProblem(host);
	const pathList = splitList(paths);
	const pathError = pathList.map(pathProblem).find((problem) => problem !== undefined);
	const submit = () => {
		setTried(true);
		if (hostError !== undefined || pathError !== undefined) return;
		make(() => {
			newGrants += 1;
			return onAdd({
				id: `grt_new_${newGrants}`,
				action,
				host: host.trim().toLowerCase(),
				methods,
				paths: pathList,
			});
		});
	};
	return (
		<Dialog
			open
			title="Add grant"
			onClose={onClose}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy}>
						Add grant
					</Button>
				</>
			}
		>
			<div className="flex w-(--kt-card-width) max-w-full flex-col gap-4 pt-2">
				<FormField id="grant-action" label="Rule">
					<SegmentedControl
						label="Rule"
						options={[
							{ value: "allow", label: "Allow" },
							{ value: "deny", label: "Deny" },
						]}
						value={action}
						onChange={setAction}
					/>
				</FormField>
				<TextField
					label="Domain"
					hint="*.example.com covers every subdomain."
					value={host}
					onChange={(event) => setHost(event.currentTarget.value)}
					placeholder="api.github.com"
					mono
					spellCheck={false}
					{...(tried && hostError !== undefined ? { error: hostError } : {})}
				/>
				<FormField
					id={methodsId}
					label="Methods"
					hint="None ticked: every method. Naming methods or paths makes the proxy look inside this domain's HTTPS."
				>
					<div className="flex flex-wrap gap-x-4 gap-y-2">
						{HTTP_METHODS.map((method) => (
							<CheckboxField
								key={method}
								label={method}
								checked={methods.includes(method)}
								onChange={(event) => {
									const on = event.currentTarget.checked;
									setMethods((current) =>
										HTTP_METHODS.filter((each) => (each === method ? on : current.includes(each))),
									);
								}}
							/>
						))}
					</div>
				</FormField>
				<TextField
					label="Paths"
					hint="Optional. Comma-separated; * matches one segment, ** the rest: /repos/lleverage-ai/**."
					value={paths}
					onChange={(event) => setPaths(event.currentTarget.value)}
					placeholder="/repos/lleverage-ai/**"
					mono
					spellCheck={false}
					{...(tried && pathError !== undefined ? { error: pathError } : {})}
				/>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}
