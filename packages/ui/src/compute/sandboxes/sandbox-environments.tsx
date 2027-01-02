// A sandbox's environments, on its Overview: in order, each a link to the environment, with what it loses to a later
// one (or to the sandbox's own env) said quietly under it, and whether its secret files and repositories are being set up
// or come when the sandbox next starts. Attach picks one of the account's environments and puts it last, so it wins; Detach
// asks first, since the environment's protected values stop resolving. Every call goes through the
// `SandboxEnvironmentsSource` the host binds.

import { useEffect, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { SelectField } from "../../primitives/controls.tsx";
import { Dialog } from "../../primitives/dialog.tsx";
import { PlusIcon } from "../../primitives/icons.tsx";
import { useLoad, useReloadOn } from "../../primitives/load.ts";
import { Skeleton } from "../../primitives/spinner.tsx";
import { Badge } from "../../primitives/status.tsx";
import { Notice } from "../../primitives/surface.tsx";
import {
	type Environment,
	MAX_SANDBOX_ENVIRONMENTS,
	type SandboxEnvironment,
	type SandboxEnvironmentList,
	type SandboxEnvironmentShadowed,
	type SandboxEnvironmentsSource,
	type SandboxState,
} from "../compute-model.ts";
import { ConfirmDialog } from "../confirm-dialog.tsx";
import { useDialogChange } from "../dialog-change.ts";
import { useReadAgain } from "../follow.ts";
import { messageOf, RulesPending, SectionHeading } from "../parts.tsx";
import type { SandboxNotice } from "./sandbox-actions.tsx";

/** What of an environment a later one takes over, a line for each kind it loses any of. */
export function shadowedLines(shadowed: SandboxEnvironmentShadowed): { label: string; items: readonly string[] }[] {
	return [
		{ label: "Variables set later", items: shadowed.variables },
		{ label: "Files written by a later one", items: shadowed.files },
		{ label: "Repositories cloned by a later one", items: shadowed.repos },
	].filter((line) => line.items.length > 0);
}

/** Whether an environment's files and repositories are being set up now, rather than left for the sandbox's next start. */
export const isSettingUp = (
	state: SandboxState,
	env: Pick<SandboxEnvironment, "pending" | "pendingUntilStart">,
): boolean => state === "running" && env.pending && env.pendingUntilStart !== true;

export interface SandboxEnvironmentsProps {
	readonly source: SandboxEnvironmentsSource;
	readonly sandboxId: string;
	/** Its state: a stopped sandbox gets an attached environment's files and repositories when it next starts. */
	readonly state: SandboxState;
	/** The account's environments, which Attach offers. Absent: no Attach. */
	readonly available?: () => Promise<readonly Environment[]>;
	/** An environment's page. */
	readonly environmentHref?: (environmentId: string) => string;
	/** Changes when the sandbox is read again, so its environments are too: a start clears Pending. */
	readonly refreshKey?: unknown;
	/** After an attach or a detach: the page reads the sandbox again. */
	readonly onChanged?: () => void;
	readonly onNotice: (notice: SandboxNotice | undefined) => void;
	/** Open Attach on mount, for a story. */
	readonly attachOpen?: boolean;
}

export function SandboxEnvironments({
	source,
	sandboxId,
	state,
	available,
	environmentHref,
	refreshKey,
	onChanged,
	onNotice,
	attachOpen = false,
}: SandboxEnvironmentsProps) {
	const { state: read, reload, pending } = useLoad(() => source.list(sandboxId), [source, sandboxId]);
	useReloadOn(refreshKey, reload);
	// What an attach or a detach answered, ahead of the next read.
	const [answered, setAnswered] = useState<SandboxEnvironmentList>();
	// Each read replaces what a change answered.
	useEffect(() => {
		if (read.status === "ready") setAnswered(undefined);
	}, [read]);
	const [attaching, setAttaching] = useState(attachOpen);
	const [detaching, setDetaching] = useState<SandboxEnvironment>();
	const shown = answered ?? (read.status === "ready" ? read.value : undefined);
	const listed = shown?.environments;
	const changed = (next: SandboxEnvironmentList) => {
		setAnswered(next);
		onChanged?.();
	};
	const full = listed !== undefined && listed.length >= MAX_SANDBOX_ENVIRONMENTS;
	// A running sandbox sets up what is pending in the background, and its host takes its rules, with nothing else about
	// it changing. What is left for its next start doesn't change until then, when its state does.
	const settingUp = (listed ?? []).some((env) => isSettingUp(state, env));
	useReadAgain(settingUp || shown?.rulesPending === true, { state: read, pending, reload });

	return (
		<section className="flex min-w-0 flex-col gap-2" aria-labelledby="sandbox-environments">
			<SectionHeading
				id="sandbox-environments"
				title="Environments"
				actions={
					available === undefined || listed === undefined ? undefined : (
						<Button
							size="sm"
							variant="ghost"
							className="-mr-3"
							icon={<PlusIcon size="sm" />}
							disabled={full}
							{...(full ? { title: `A sandbox has at most ${MAX_SANDBOX_ENVIRONMENTS} environments.` } : {})}
							onClick={() => setAttaching(true)}
						>
							Attach
						</Button>
					)
				}
			/>
			{shown?.rulesPending === true ? <RulesPending /> : null}
			{listed === undefined && read.status === "error" ? (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={reload}>
							Try again
						</Button>
					}
				>
					{messageOf(read.error, "Kantel couldn't read its environments.")}
				</Notice>
			) : listed === undefined ? (
				<Skeleton lines={2} />
			) : listed.length === 0 ? (
				<p className="m-0 text-sm text-muted">
					None. Attach one to give it an environment's variables, secret files, repositories and egress rules.
				</p>
			) : (
				<>
					{listed.length > 1 ? (
						<p className="m-0 text-sm text-muted">Where two set the same thing, the later one wins.</p>
					) : null}
					<ol className="kt-card-marks m-0 flex min-w-0 flex-col rounded-panel border border-border bg-raised p-0 text-sm">
						{listed.map((env, at) => (
							<EnvironmentRow
								key={env.id}
								env={env}
								position={at + 1}
								{...(environmentHref === undefined ? {} : { href: environmentHref(env.id) })}
								settingUp={isSettingUp(state, env)}
								onDetach={() => setDetaching(env)}
							/>
						))}
					</ol>
				</>
			)}
			{attaching && available !== undefined ? (
				<AttachDialog
					sandboxId={sandboxId}
					available={available}
					attached={listed ?? []}
					stopped={state !== "running"}
					onClose={() => setAttaching(false)}
					onAttach={async (environmentId) => {
						const next = await source.attach(sandboxId, environmentId);
						changed(next);
						const name = next.environments.find((env) => env.id === environmentId)?.name ?? "The environment";
						onNotice({
							level: "info",
							text:
								state === "running"
									? `${name} is attached. New commands see its variables now; running processes keep theirs.`
									: `${name} is attached. Its files and repositories come when the sandbox next starts.`,
						});
					}}
				/>
			) : null}
			{detaching === undefined ? null : (
				<DetachDialog
					sandboxId={sandboxId}
					env={detaching}
					onClose={() => setDetaching(undefined)}
					onDetach={async () => {
						const next = await source.detach(sandboxId, detaching.id);
						changed(next);
						onNotice({ level: "info", text: `${detaching.name} is detached.` });
					}}
				/>
			)}
		</section>
	);
}

function EnvironmentRow({
	env,
	position,
	href,
	settingUp,
	onDetach,
}: {
	env: SandboxEnvironment;
	position: number;
	href?: string;
	/** What is pending is being set up now, not on the next start. */
	settingUp: boolean;
	onDetach: () => void;
}) {
	const lines = shadowedLines(env.shadowed);
	return (
		<li
			className="flex min-w-0 gap-3 border-b border-border py-2.5 pr-2 pl-4 last:border-b-0"
			data-environment={env.id}
		>
			<span className="mt-0.5 w-4 flex-none text-right text-faint tabular-nums" aria-hidden="true">
				{position}
			</span>
			<div className="flex min-w-0 flex-1 flex-col gap-1">
				<div className="flex min-h-control-xs min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
					{href === undefined ? (
						<span className="min-w-0 truncate font-medium text-fg" title={env.name}>
							{env.name}
						</span>
					) : (
						<a
							className="min-w-0 truncate font-medium text-fg underline decoration-border-strong underline-offset-2"
							href={href}
							title={env.name}
						>
							{env.name}
						</a>
					)}
					{env.pending ? <Badge tone="approval">{settingUp ? "Setting up" : "On next start"}</Badge> : null}
				</div>
				{env.pending ? (
					<span className="text-muted">
						{settingUp
							? "Its secret files and repositories are being written now."
							: env.pendingUntilStart === true
								? "Some of its secret files or repositories couldn't be set up. They come when the sandbox next starts."
								: "Its secret files and repositories come when the sandbox next starts."}
					</span>
				) : null}
				{lines.map((line) => (
					<span key={line.label} className="min-w-0 text-faint wrap-anywhere">
						{line.label}: <span className="font-mono text-code">{line.items.join(", ")}</span>
					</span>
				))}
			</div>
			<Button size="xs" variant="ghost" aria-label={`Detach ${env.name}`} onClick={onDetach}>
				Detach
			</Button>
		</li>
	);
}

function AttachDialog({
	sandboxId,
	available,
	attached,
	stopped,
	onClose,
	onAttach,
}: {
	sandboxId: string;
	available: () => Promise<readonly Environment[]>;
	attached: readonly SandboxEnvironment[];
	stopped: boolean;
	onClose: () => void;
	onAttach: (environmentId: string) => Promise<void>;
}) {
	const { state, reload } = useLoad(available, []);
	const [chosen, setChosen] = useState("");
	const offered =
		state.status === "ready" ? state.value.filter((env) => !attached.some((each) => each.id === env.id)) : [];
	const { busy, failure, make } = useDialogChange({
		onClose,
		what: `attach ${offered.find((env) => env.id === chosen)?.name}`,
		of: `${sandboxId} ${chosen}`,
	});
	const submit = () => {
		if (chosen !== "") make(() => onAttach(chosen));
	};
	return (
		<Dialog
			open
			title="Attach an environment"
			onClose={onClose}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={chosen === ""}>
						Attach
					</Button>
				</>
			}
		>
			<div className="flex w-(--kt-card-width) max-w-full flex-col gap-3 pt-2">
				{state.status === "error" ? (
					<Notice
						level="error"
						action={
							<Button size="sm" onClick={reload}>
								Try again
							</Button>
						}
					>
						{messageOf(state.error, "Kantel couldn't read the environments.")}
					</Notice>
				) : state.status === "loading" ? (
					<div aria-busy="true">
						<Skeleton lines={1} />
					</div>
				) : offered.length === 0 ? (
					<p className="m-0 text-sm text-muted">
						{state.value.length === 0
							? "This account has no environments yet."
							: "It has every environment in this account already."}
					</p>
				) : (
					<SelectField
						label="Environment"
						value={chosen}
						onChange={(event) => setChosen(event.currentTarget.value)}
						options={[
							{ value: "", label: "Pick an environment" },
							...offered.map((env) => ({ value: env.id, label: env.name })),
						]}
						hint={
							attached.length === 0
								? "New commands get its variables. Its egress rules and protected variables apply once the host has them."
								: "It goes last, so it wins where it sets what another does. New commands get its variables. Its egress rules and protected variables apply once the host has them."
						}
					/>
				)}
				<p className="m-0 text-sm text-muted">
					{stopped
						? "Its secret files and repositories come when the sandbox next starts."
						: "Its secret files and repositories are set up now. Running processes keep the env they started with."}
				</p>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

function DetachDialog({
	sandboxId,
	env,
	onClose,
	onDetach,
}: {
	sandboxId: string;
	env: SandboxEnvironment;
	onClose: () => void;
	onDetach: () => Promise<void>;
}) {
	return (
		<ConfirmDialog
			title="Detach this environment?"
			action="Detach"
			what={`detach ${env.name}`}
			of={`${sandboxId} ${env.id}`}
			onClose={onClose}
			onConfirm={onDetach}
		>
			<p>
				<strong>{env.name}</strong>'s variables go from new commands, its egress rules go, and its protected variables
				stop resolving, so requests that use them fail.
			</p>
			<p>Files it wrote and repositories it cloned stay. Running processes keep the env they started with.</p>
		</ConfirmDialog>
	);
}
