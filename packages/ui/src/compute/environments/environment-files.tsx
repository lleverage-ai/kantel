// An environment's secret files, and adding or replacing one.

import { useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { SelectField, TextAreaField, TextField } from "../../primitives/controls.tsx";
import { agoText } from "../../primitives/format.ts";
import { PencilIcon, PlusIcon } from "../../primitives/icons.tsx";
import { EllipsisIcon, TrashIcon } from "../../primitives/lucide.tsx";
import { Menu } from "../../primitives/menu.tsx";
import { bytesText, type Environment, type EnvironmentFile } from "../compute-model.ts";
import { modeText } from "../egress/egress-rules.ts";
import { cellMono, SectionHeading, TableFrame, table, td, th } from "../parts.tsx";
import { FormDialog } from "./environment-dialogs.tsx";

export function FilesSection({
	env,
	now,
	canAdd,
	onAdd,
	onReplace,
	onRemove,
}: {
	env: Environment;
	now: number;
	/** Whether the deployment keeps secret files: without, there's no Add file. */
	canAdd: boolean;
	onAdd: () => void;
	onReplace: (file: EnvironmentFile) => void;
	onRemove: (file: EnvironmentFile) => void;
}) {
	return (
		<section className="flex min-w-0 flex-col gap-2" aria-labelledby="environment-files-title">
			<SectionHeading
				id="environment-files-title"
				title="Secret files"
				{...(canAdd
					? {
							actions: (
								<Button size="sm" icon={<PlusIcon size="sm" />} onClick={onAdd}>
									Add file
								</Button>
							),
						}
					: {})}
			/>
			<p className="m-0 text-sm text-muted">
				{canAdd
					? "On each sandbox's disk, where anything in it can read them. Never shown here again."
					: "This deployment doesn't support secret files."}
			</p>
			{env.files.length === 0 ? null : (
				<TableFrame>
					<table className={table}>
						<thead>
							<tr>
								<th className={th} scope="col">
									Path
								</th>
								<th className={th} scope="col">
									Mode
								</th>
								<th className={`${th} text-right`} scope="col">
									Size
								</th>
								<th className={th} scope="col">
									Updated
								</th>
								<th className={th} scope="col">
									<span className="kt-sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{env.files.map((file) => (
								<tr key={file.path}>
									<td className={td}>
										<span className={`${cellMono} text-fg`}>{file.path}</span>
									</td>
									<td className={td}>
										<span className={cellMono}>{modeText(file.mode)}</span>
									</td>
									<td className={`${td} text-right tabular-nums`}>{bytesText(file.sizeBytes)}</td>
									<td className={td}>
										<span className="text-muted">{agoText(file.updatedAt, now)}</span>
									</td>
									<td className={`${td} w-0 text-right`}>
										<Menu
											label={`Actions for ${file.path}`}
											icon={<EllipsisIcon />}
											align="end"
											entries={[
												// Without a secrets key new contents would be refused: the file can only be removed.
												...(canAdd
													? [
															{
																kind: "item" as const,
																id: "replace",
																label: "Replace",
																icon: <PencilIcon size="sm" />,
																onSelect: () => onReplace(file),
															},
															{ kind: "separator" as const, id: "sep-remove" },
														]
													: []),
												{
													kind: "item",
													id: "remove",
													label: "Remove",
													icon: <TrashIcon />,
													danger: true,
													onSelect: () => onRemove(file),
												},
											]}
										/>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</TableFrame>
			)}
		</section>
	);
}

const MODES = [
	{ value: "384", label: "0600: only its owner reads and writes it" },
	{ value: "256", label: "0400: only its owner reads it" },
	{ value: "420", label: "0644: everyone reads it" },
	{ value: "493", label: "0755: everyone runs it" },
] as const;

export function FileDialog({
	environmentId,
	file,
	onClose,
	onSave,
}: {
	environmentId: string;
	file?: EnvironmentFile;
	onClose: () => void;
	onSave: (input: { path: string; mode: number; content?: string }) => Promise<void>;
}) {
	const [path, setPath] = useState(file?.path ?? "");
	const [mode, setMode] = useState(String(file?.mode ?? 0o600));
	const [content, setContent] = useState("");
	const [tried, setTried] = useState(false);
	const pathError = path.startsWith("/") ? undefined : "Give the whole path, starting /.";
	const contentError = content === "" && file === undefined ? "Give the file's contents." : undefined;
	const save = () => {
		setTried(true);
		if (pathError !== undefined || contentError !== undefined) return undefined;
		return onSave({ path, mode: Number(mode), ...(content === "" ? {} : { content }) });
	};
	return (
		<FormDialog
			title={file === undefined ? "Add secret file" : `Replace ${file.path}`}
			submitLabel="Save"
			what={`save ${path}`}
			of={`${environmentId} ${path}`}
			onClose={onClose}
			onSubmit={save}
		>
			{file === undefined ? (
				<TextField
					label="Path"
					value={path}
					onChange={(event) => setPath(event.currentTarget.value)}
					placeholder="/home/user/.npmrc"
					mono
					spellCheck={false}
					{...(tried && pathError !== undefined ? { error: pathError } : {})}
				/>
			) : null}
			<SelectField
				label="Permissions"
				value={mode}
				onChange={(event) => setMode(event.currentTarget.value)}
				options={MODES}
			/>
			<TextAreaField
				label="Contents"
				hint={file === undefined ? "Write-only." : "Leave it empty to keep the current contents."}
				value={content}
				onChange={(event) => setContent(event.currentTarget.value)}
				rows={5}
				mono
				spellCheck={false}
				{...(tried && contentError !== undefined ? { error: contentError } : {})}
			/>
		</FormDialog>
	);
}
