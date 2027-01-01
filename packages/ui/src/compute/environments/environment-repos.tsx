// An environment's repositories, and adding one.

import { useState } from "react";
import { Button, IconButton } from "../../primitives/button.tsx";
import { TextField } from "../../primitives/controls.tsx";
import { PlusIcon } from "../../primitives/icons.tsx";
import { TrashIcon } from "../../primitives/lucide.tsx";
import type { Environment, EnvironmentRepo } from "../compute-model.ts";
import { repoUrlProblem } from "../egress/egress-rules.ts";
import { cellMono, SectionHeading, TableFrame, table, td, th } from "../parts.tsx";
import { FormDialog } from "./environment-dialogs.tsx";

export function ReposSection({
	env,
	saving,
	onAdd,
	onRemove,
}: {
	env: Environment;
	/** A change to the list is being saved: nothing else changes it until it's done. */
	saving: boolean;
	onAdd: () => void;
	onRemove: (repo: EnvironmentRepo) => void;
}) {
	return (
		<section className="flex min-w-0 flex-col gap-2" aria-labelledby="environment-repos-title">
			<SectionHeading
				id="environment-repos-title"
				title="Repositories"
				actions={
					<Button size="sm" icon={<PlusIcon size="sm" />} disabled={saving} onClick={onAdd}>
						Add repository
					</Button>
				}
			/>
			<p className="m-0 text-sm text-muted">
				Cloned into each sandbox. A private one needs a protected token bound to its domain.
			</p>
			{env.repos.length === 0 ? null : (
				<TableFrame>
					<table className={table}>
						<thead>
							<tr>
								<th className={th} scope="col">
									Repository
								</th>
								<th className={th} scope="col">
									Cloned to
								</th>
								<th className={th} scope="col">
									Ref
								</th>
								<th className={th} scope="col">
									<span className="kt-sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{env.repos.map((repo) => (
								<tr key={repo.url}>
									<td className={td}>
										<span className={`${cellMono} text-fg`}>{repo.url}</span>
									</td>
									<td className={td}>
										<span className={cellMono}>{repo.path ?? `~/${repoName(repo.url)}`}</span>
									</td>
									<td className={td}>
										<span className={cellMono}>{repo.ref ?? "Default branch"}</span>
									</td>
									<td className={`${td} w-0 text-right`}>
										<IconButton
											size="xs"
											variant="ghost"
											icon={<TrashIcon />}
											label={`Remove ${repo.url}`}
											disabled={saving}
											onClick={() => onRemove(repo)}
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

const repoName = (url: string): string =>
	url
		.replace(/\.git$/, "")
		.split("/")
		.filter(Boolean)
		.at(-1) ?? "repo";

export function RepoDialog({
	environmentId,
	taken,
	onClose,
	onAdd,
}: {
	environmentId: string;
	/** The environment's repositories' addresses: a repository is known by its address, so one can't be added twice. */
	taken: readonly string[];
	onClose: () => void;
	onAdd: (repo: EnvironmentRepo) => Promise<void>;
}) {
	const [url, setUrl] = useState("");
	const [path, setPath] = useState("");
	const [ref, setRef] = useState("");
	const [tried, setTried] = useState(false);
	const urlError = repoUrlProblem(url, taken);
	const pathError = path === "" || path.startsWith("/") ? undefined : "Give the whole path, starting /.";
	const add = () => {
		setTried(true);
		if (urlError !== undefined || pathError !== undefined) return undefined;
		return onAdd({
			url: url.trim(),
			...(path === "" ? {} : { path }),
			...(ref.trim() === "" ? {} : { ref: ref.trim() }),
		});
	};
	return (
		<FormDialog
			title="Add repository"
			submitLabel="Add repository"
			what={`add ${url.trim()}`}
			of={`${environmentId} ${url.trim()}`}
			onClose={onClose}
			onSubmit={add}
		>
			<TextField
				label="Address"
				value={url}
				onChange={(event) => setUrl(event.currentTarget.value)}
				placeholder="https://github.com/lleverage-ai/kantel"
				mono
				spellCheck={false}
				{...(tried && urlError !== undefined ? { error: urlError } : {})}
			/>
			<TextField
				label="Clone to"
				hint="Optional. Default: a folder of its name in the home directory."
				value={path}
				onChange={(event) => setPath(event.currentTarget.value)}
				placeholder="/home/user/src/kantel"
				mono
				spellCheck={false}
				{...(tried && pathError !== undefined ? { error: pathError } : {})}
			/>
			<TextField
				label="Ref"
				hint="Optional. A branch, tag or commit."
				value={ref}
				onChange={(event) => setRef(event.currentTarget.value)}
				placeholder="main"
				mono
				spellCheck={false}
			/>
		</FormDialog>
	);
}
