// The Runners page's dialogs: Connect GitHub (an App GitHub makes, or one made by hand), Add runner and Edit, and an
// organisation's runner group. Each is handed what saves it, and closes once that has.

import { useRef, useState } from "react";
import { Button, buttonClass } from "../primitives/button.tsx";
import { FileField, SegmentedControl, SelectField, TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { FormGrid } from "../primitives/form-layout.tsx";
import { useLoad } from "../primitives/load.ts";
import { Notice } from "../primitives/surface.tsx";
import { DEFAULT_SANDBOX_SHAPES, type Pool, type SandboxShapes } from "./compute-model.ts";
import { useDialogChange } from "./dialog-change.ts";
import { messageOf } from "./parts.tsx";
import {
	kindMemoryError,
	kindTemplate,
	RUNNER_LABEL_PATTERN,
	type RunnerKind,
	type RunnerKindInput,
	type RunnersCheck,
	type RunnersConnection,
	type RunnersSource,
} from "./runners.ts";
import { DOCS_HREF } from "./user-menu.tsx";

const fields = "flex w-(--kt-card-width) max-w-full flex-col gap-4 pt-2";

/** Connect GitHub: whose App, then GitHub makes it; or one made by hand. */
export function ConnectDialog({
	byHand,
	onByHand,
	onClose,
	onMake,
	onConnect,
}: {
	byHand: boolean;
	onByHand: (byHand: boolean) => void;
	onClose: () => void;
	onMake: (owner: string | undefined) => Promise<void>;
	onConnect: (app: { owner: string; appId: number; privateKey: Blob; runnerGroupId?: number }) => Promise<void>;
}) {
	const { busy, failure, make } = useDialogChange({
		onClose,
		what: "connect GitHub",
		of: undefined,
	});
	const [where, setWhere] = useState<"organisation" | "person">("organisation");
	const [owner, setOwner] = useState("");
	const [appId, setAppId] = useState("");
	const [key, setKey] = useState<File>();
	const organisation = where === "organisation";
	const named = owner.trim();
	const appNumber = Number(appId);
	const valid = byHand
		? named !== "" && Number.isInteger(appNumber) && appNumber > 0 && key !== undefined
		: !organisation || named !== "";
	const submit = () => {
		if (!valid) return;
		make(() =>
			byHand && key !== undefined
				? onConnect({
						owner: named,
						appId: appNumber,
						privateKey: key,
						// GitHub's Default group: Runner group, in the menu, has the rest once Kantel can ask for them.
						...(organisation ? { runnerGroupId: 1 } : {}),
					})
				: onMake(organisation ? named : undefined),
		);
	};
	return (
		<Dialog
			open
			title={byHand ? "Connect a GitHub App" : "Connect GitHub"}
			onClose={onClose}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={!valid}>
						{byHand ? "Connect" : "Continue on GitHub"}
					</Button>
				</>
			}
		>
			<div className={fields}>
				<SegmentedControl
					label="Runners for"
					value={where}
					onChange={setWhere}
					options={[
						{ value: "organisation", label: "An organisation" },
						{ value: "person", label: "Your own account" },
					]}
				/>
				{organisation || byHand ? (
					<TextField
						label={organisation ? "GitHub organisation" : "GitHub username"}
						value={owner}
						onChange={(event) => setOwner(event.currentTarget.value)}
						placeholder="octo-org"
						mono
						spellCheck={false}
						autoCapitalize="off"
						required
					/>
				) : null}
				{byHand ? (
					<>
						<p className="m-0 text-sm text-muted">
							The App needs {organisation ? "Organization, Self-hosted runners" : "Repository, Administration"}: read
							and write; Repository, Actions: read; and the Workflow job event.
						</p>
						<TextField
							label="App ID"
							value={appId}
							onChange={(event) => setAppId(event.currentTarget.value)}
							inputMode="numeric"
							width="short"
							required
						/>
						<FileField
							label="Private key"
							hint="The .pem file GitHub gave you. Kantel keeps it sealed and never shows it."
							accept=".pem"
							onChange={(event) => setKey(event.currentTarget.files?.[0])}
							required
						/>
					</>
				) : (
					<p className="m-0 text-sm text-muted">
						GitHub opens with an App filled in. Press Create there, and it sends you back here to install it.
					</p>
				)}
				<div className="-ml-2">
					<Button size="xs" variant="ghost" onClick={() => onByHand(!byHand)}>
						{byHand ? "Have GitHub make an App" : "Use an App you made"}
					</Button>
				</div>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

const GB = 1024;
const wholeError = (text: string, least: number, most: number): string | undefined => {
	const value = Number(text);
	if (text.trim() === "") return undefined;
	return Number.isInteger(value) && value >= least && value <= most ? undefined : `From ${least} to ${most}.`;
};

/** What a runner's template must be, to how to make one. */
const templateDocs = (
	<a
		className="text-fg"
		href={`${DOCS_HREF}sandboxes/github-runners/#the-runner-template`}
		target="_blank"
		rel="noreferrer"
	>
		a template with GitHub's runner in it
	</a>
);

/** Add runner and Edit: its label, template, size, pool and limit. */
export function KindDialog({
	connectionId,
	kind,
	taken,
	pools,
	templates: loadTemplates,
	shapes: loadShapes,
	templatesHref,
	onClose,
	onSave,
}: {
	connectionId: string;
	kind: RunnerKind | undefined;
	taken: readonly string[];
	pools: readonly Pool[];
	templates: () => ReturnType<RunnersSource["templates"]>;
	shapes: () => Promise<SandboxShapes>;
	templatesHref: string;
	onClose: () => void;
	onSave: (label: string, kind: RunnerKindInput, tried: Set<string>) => Promise<void>;
}) {
	/** The settings a save from here has sent (`kindChange`): the dialog closes with the first that succeeds. */
	const tried = useRef(new Set<string>()).current;
	const { state } = useLoad(loadTemplates, []);
	const templates = state.status === "ready" ? state.value : undefined;
	const offered = useLoad(loadShapes, []).state;
	const shapes = offered.status === "ready" ? offered.value : DEFAULT_SANDBOX_SHAPES;
	const [label, setLabel] = useState(kind?.label ?? "");
	const { busy, failure, make } = useDialogChange({
		onClose,
		what: `save the runner ${kind?.label ?? label}`,
		of: `${connectionId} ${kind?.label ?? label}`,
	});
	const [picked, setPicked] = useState<string>();
	const [vcpus, setVcpus] = useState(String(kind?.vcpus ?? 4));
	const [memory, setMemory] = useState(String((kind?.memoryMb ?? 16 * GB) / GB));
	const [disk, setDisk] = useState(kind === undefined ? "50" : String(kind.diskGb ?? ""));
	const [most, setMost] = useState(String(kind?.maxRunners ?? 20));
	const [pickedPool, setPool] = useState(kind?.poolId);
	const pool = pickedPool ?? pools.find((each) => each.default)?.id;
	const poolId = kind === undefined ? pool : pickedPool;
	const template = kindTemplate(kind, templates, picked);
	const templateName = templates?.find((each) => each.id === template)?.name ?? template;
	const labelError =
		label === "" || kind !== undefined
			? undefined
			: !RUNNER_LABEL_PATTERN.test(label)
				? "Lower-case letters, digits, dots, dashes and underscores."
				: taken.includes(label)
					? "There is a runner with this label."
					: undefined;
	const vcpusError = wholeError(vcpus, 1, 32);
	const size = { vcpus: Number(vcpus), memoryMb: Math.round(Number(memory) * GB) };
	const kept = size.vcpus === kind?.vcpus && size.memoryMb === kind.memoryMb;
	const errors = {
		vcpus: vcpusError,
		// Its range follows the vCPUs, so it waits for those to be right.
		memory:
			memory.trim() === "" || vcpus.trim() === "" || vcpusError !== undefined || kept
				? undefined
				: kindMemoryError(shapes, size),
		disk: wholeError(disk, 1, 4096),
		most: wholeError(most, 1, 500),
	};
	const errorOf = (name: keyof typeof errors) => (errors[name] === undefined ? {} : { error: errors[name] });
	const valid =
		label !== "" &&
		labelError === undefined &&
		template !== undefined &&
		vcpus.trim() !== "" &&
		memory.trim() !== "" &&
		most.trim() !== "" &&
		Object.values(errors).every((each) => each === undefined);
	const submit = () => {
		if (!valid) return;
		make(() =>
			onSave(
				label,
				{
					template,
					...size,
					...(disk.trim() === "" ? {} : { diskGb: Number(disk) }),
					...(poolId === undefined ? {} : { poolId }),
					maxRunners: Number(most),
				},
				tried,
			),
		);
	};
	return (
		<Dialog
			open
			title={kind === undefined ? "Add runner" : `Edit ${kind.label}`}
			onClose={onClose}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={!valid}>
						{kind === undefined ? "Add" : "Save"}
					</Button>
				</>
			}
		>
			<div className={fields}>
				{kind === undefined ? (
					<TextField
						label="Label"
						hint="What a job's runs-on names."
						value={label}
						onChange={(event) => setLabel(event.currentTarget.value)}
						placeholder="kantel-4vcpu"
						mono
						spellCheck={false}
						autoCapitalize="off"
						maxLength={63}
						required
						{...(labelError === undefined ? {} : { error: labelError })}
					/>
				) : null}
				{state.status === "error" ? (
					<Notice level="error">{messageOf(state.error, "Kantel couldn't read the templates.")}</Notice>
				) : templates?.length === 0 ? (
					<Notice
						level="warning"
						action={
							<a className={`${buttonClass("secondary", "xs")} no-underline`} href={templatesHref}>
								Templates
							</a>
						}
					>
						A runner is made from {templateDocs}. Make one first.
					</Notice>
				) : (
					<SelectField
						label="Template"
						hint={<>Must be {templateDocs}.</>}
						value={templateName ?? ""}
						disabled={templates === undefined}
						onChange={(event) => setPicked(event.currentTarget.value)}
						options={[
							...(templateName === undefined ? [{ value: "", label: "Choose a template" }] : []),
							...(templates ?? (templateName === undefined ? [] : [{ name: templateName }])).map(({ name }) => ({
								value: name,
								label: name,
							})),
						]}
						{...(kind !== undefined && template === undefined
							? { error: `${kind.template} is gone. Choose another.` }
							: {})}
					/>
				)}
				<FormGrid columns={3}>
					<TextField
						label="vCPUs"
						value={vcpus}
						onChange={(event) => setVcpus(event.currentTarget.value)}
						inputMode="numeric"
						required
						{...errorOf("vcpus")}
					/>
					<TextField
						label="Memory (GB)"
						value={memory}
						onChange={(event) => setMemory(event.currentTarget.value)}
						inputMode="decimal"
						required
						{...errorOf("memory")}
					/>
					<TextField
						label="Disk (GB)"
						value={disk}
						onChange={(event) => setDisk(event.currentTarget.value)}
						inputMode="numeric"
						{...errorOf("disk")}
					/>
				</FormGrid>
				{pools.length < 2 ? null : (
					<SelectField
						label="Pool"
						hint="Whose hosts it runs on."
						value={pool ?? ""}
						onChange={(event) => setPool(event.currentTarget.value)}
						options={pools.map((each) => ({ value: each.id, label: each.name }))}
					/>
				)}
				<TextField
					label="At most"
					hint="Runners at once. More jobs wait."
					value={most}
					onChange={(event) => setMost(event.currentTarget.value)}
					inputMode="numeric"
					width="short"
					required
					{...errorOf("most")}
				/>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

/** The organisation's runner group its runners join, from GitHub's list where Kantel could read it. */
export function GroupDialog({
	connection,
	check,
	onClose,
	onSave,
}: {
	connection: RunnersConnection;
	check: RunnersCheck | undefined;
	onClose: () => void;
	onSave: (runnerGroupId: number) => Promise<void>;
}) {
	const { busy, failure, make } = useDialogChange({
		onClose,
		what: `change the runner group of ${connection.owner}`,
		of: connection.id,
	});
	const [group, setGroup] = useState(String(connection.runnerGroupId ?? ""));
	const groups = check?.runnerGroups ?? [];
	const valid = groups.some((each) => String(each.id) === group);
	return (
		<Dialog
			open
			title="Runner group"
			onClose={onClose}
			onSubmit={() => {
				if (valid) make(() => onSave(Number(group)));
			}}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={!valid}>
						Save
					</Button>
				</>
			}
		>
			<div className={fields}>
				{groups.length === 0 ? (
					<p className="m-0">GitHub lists its groups once the App is installed.</p>
				) : (
					<SelectField
						label="Group"
						hint={`GitHub decides which of ${connection.owner}'s repositories may use a group's runners.`}
						value={group}
						onChange={(event) => setGroup(event.currentTarget.value)}
						options={[
							...(valid ? [] : [{ value: group, label: "Choose a group" }]),
							...groups.map((each) => ({
								value: String(each.id),
								label: each.publicRepositories ? `${each.name} (public repositories too)` : each.name,
							})),
						]}
					/>
				)}
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}
