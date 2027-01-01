// The form New template and a template's Edit share, over a draft its page keeps (template-draft.ts, template-view.ts).

import { useId, useState } from "react";
import { Button, IconButton } from "../../primitives/button.tsx";
import { SegmentedControl, SelectField, TextAreaField, TextField } from "../../primitives/controls.tsx";
import { FormActions, FormField, FormGrid, FormLayout, FormSection } from "../../primitives/form-layout.tsx";
import { agoText } from "../../primitives/format.ts";
import { PlusIcon } from "../../primitives/icons.tsx";
import { type Loaded, useLoad } from "../../primitives/load.ts";
import { TrashIcon } from "../../primitives/lucide.tsx";
import { Notice } from "../../primitives/surface.tsx";
import type { TemplateBaseChannel, TemplatesSource } from "../compute-model.ts";
import { messageOf } from "../parts.tsx";
import {
	DOCKERFILE_EXAMPLE,
	type TemplateDraft,
	templateBaseChoices,
	templateBasePicked,
	templateDraftProblems,
	templateVariableDraft,
} from "./template-draft.ts";
import { memoryText } from "./template-summary.ts";
import { shortDigest } from "./template-words.ts";

const VCPU_CHOICES = [1, 2, 4, 8, 16];
const MEMORY_CHOICES = [1024, 2048, 4096, 8192, 16_384, 32_768];

type FieldsProps = {
	draft: TemplateDraft;
	problems: ReturnType<typeof templateDraftProblems>;
	/** Changes the draft from what it is then. */
	onChange: (update: (draft: TemplateDraft) => TemplateDraft) => void;
	/** Sets some of its fields. */
	set: (change: Partial<TemplateDraft>) => void;
};

/** The base it follows a channel of, or is pinned to a digest of. */
function BaseFields({
	bases,
	draft,
	now,
	onChange,
	set,
}: Omit<FieldsProps, "problems"> & {
	/** The published bases; while they load, or if they can't be read, the default base is offered alone. */
	bases: Loaded<readonly TemplateBaseChannel[]>;
	now: number;
}) {
	const published = bases.status === "ready" ? bases.value : [];
	const choices = templateBaseChoices(draft, published);
	const { baseImage, baseMode, digest, imageKind } = draft;
	return (
		<>
			<SegmentedControl
				label={imageKind === "dockerfile" ? "Base (KANTEL_BASE)" : "Base"}
				options={[
					{ value: "channel", label: "Follow a channel" },
					{ value: "digest", label: "Pin a digest" },
				]}
				value={baseMode}
				onChange={(mode) => onChange((current) => templateBasePicked(current, { mode }, published))}
			/>
			<FormGrid columns={2}>
				<SelectField
					label="Base image"
					hint={
						bases.status === "error"
							? "Kantel couldn't read the published bases, so only the default is offered."
							: "Published by this deployment."
					}
					value={baseImage}
					onChange={(event) => {
						const image = event.currentTarget.value;
						onChange((current) => templateBasePicked(current, { image }, published));
					}}
					options={choices.images.map((image) => ({ value: image, label: image }))}
				/>
				<SelectField
					label="Channel"
					hint={
						baseMode === "digest"
							? "The channel whose digests you pick from."
							: choices.current === ""
								? "Not published yet: until it is, each host boots its own sandbox image."
								: `Publishes ${shortDigest(choices.current)} now.`
					}
					value={choices.channel}
					onChange={(event) => {
						const picked = event.currentTarget.value;
						onChange((current) => templateBasePicked(current, { channel: picked }, published));
					}}
					options={choices.channels.map((each) => ({ value: each, label: each }))}
				/>
			</FormGrid>
			{baseMode === "channel" ? null : (
				<SelectField
					label="Digest"
					value={digest}
					disabled={choices.digests.length === 0}
					onChange={(event) => set({ digest: event.currentTarget.value, channel: choices.channel })}
					{...(choices.digests.length === 0
						? { error: "This channel hasn't published a digest to pin yet. Follow it instead." }
						: {})}
					options={
						choices.digests.length === 0
							? [{ value: "", label: "Nothing published yet" }]
							: choices.digests.map((release) => ({
									value: release.digest,
									label: `${shortDigest(release.digest)}${release.digest === choices.current ? " (current)" : ""}, ${
										release.publishedAt === undefined
											? `not one ${choices.channel} published`
											: `published ${agoText(release.publishedAt, now)}`
									}`,
								}))
					}
				/>
			)}
		</>
	);
}

/** What its machines boot. */
function ImageSection({
	source,
	draft,
	problems,
	now,
	onChange,
	set,
}: FieldsProps & {
	/** Where the published bases are read from. */
	source: TemplatesSource;
	now: number;
}) {
	const { imageKind, dockerfile, imageRef } = draft;
	// Read once, whichever source is chosen meanwhile.
	const { state: bases } = useLoad(() => source.bases(), [source]);
	return (
		<FormSection
			title="Image"
			description="What its machines boot. Following a channel rebuilds it with each patched release."
		>
			<SegmentedControl
				label="Source"
				options={[
					{ value: "kantel-base", label: "Kantel base" },
					{ value: "dockerfile", label: "Dockerfile" },
					{ value: "image", label: "Image reference" },
				]}
				value={imageKind}
				onChange={(kind) =>
					onChange((current) => ({
						...current,
						imageKind: kind,
						...(kind === "dockerfile" && current.dockerfile === "" ? { dockerfile: DOCKERFILE_EXAMPLE } : {}),
					}))
				}
			/>
			{imageKind !== "dockerfile" ? null : (
				<TextAreaField
					label="Dockerfile"
					hint="Built with no build context, so COPY has nothing to copy: fetch what it needs with RUN, behind the template's egress grants. FROM $KANTEL_BASE (after ARG KANTEL_BASE) starts from the base below; any other FROM image is pulled."
					rows={8}
					mono
					spellCheck={false}
					value={dockerfile}
					onChange={(event) => set({ dockerfile: event.currentTarget.value })}
					placeholder={DOCKERFILE_EXAMPLE}
					{...(problems.dockerfile === undefined ? {} : { error: problems.dockerfile })}
				/>
			)}
			{imageKind !== "image" ? null : (
				<TextField
					label="Image reference"
					hint="Pulled when the template builds, and again on a rebuild; pin @sha256:… to hold it still. Its machines boot with Kantel's guest agent added."
					value={imageRef}
					onChange={(event) => set({ imageRef: event.currentTarget.value })}
					placeholder="python:3.13-slim"
					mono
					spellCheck={false}
					autoComplete="off"
					{...(problems.imageRef === undefined ? {} : { error: problems.imageRef })}
				/>
			)}
			{imageKind === "image" ? null : (
				<BaseFields bases={bases} draft={draft} now={now} onChange={onChange} set={set} />
			)}
		</FormSection>
	);
}

function SizeSection({ draft: { vcpus, memory }, set }: Pick<FieldsProps, "draft" | "set">) {
	return (
		<FormSection
			title="Size"
			description="Only this size starts from the snapshot. Another boots fresh, which takes longer."
		>
			<FormGrid columns={2}>
				<SelectField
					label="vCPUs"
					value={vcpus}
					onChange={(event) => set({ vcpus: event.currentTarget.value })}
					options={VCPU_CHOICES.map((count) => ({ value: String(count), label: `${count} vCPU` }))}
				/>
				<SelectField
					label="Memory"
					value={memory}
					onChange={(event) => set({ memory: event.currentTarget.value })}
					options={MEMORY_CHOICES.map((mb) => ({ value: String(mb), label: memoryText(mb) }))}
				/>
			</FormGrid>
		</FormSection>
	);
}

/** The variables its setup and its sandboxes have, a row each. */
function VariableFields({ draft: { variables }, problems, onChange }: Omit<FieldsProps, "set">) {
	const variablesId = useId();
	const setVariable = (key: number, change: { name?: string; value?: string }) =>
		onChange((current) => ({
			...current,
			variables: current.variables.map((variable) => (variable.key === key ? { ...variable, ...change } : variable)),
		}));
	return (
		<FormField
			id={variablesId}
			label="Variables"
			hint="Plain values, not secrets: an environment's protected variables are for those. A value is kept exactly as typed, line breaks and all."
		>
			<div className="flex flex-col gap-2">
				{variables.map((variable, at) => {
					const problem = problems.variables[at];
					const called = variable.name === "" ? `variable ${at + 1}` : variable.name;
					return (
						<div
							key={variable.key}
							data-template-variable={at}
							className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] items-start gap-2"
						>
							<TextField
								label={`Name of variable ${at + 1}`}
								hideLabel
								value={variable.name}
								onChange={(event) => setVariable(variable.key, { name: event.currentTarget.value })}
								placeholder="NAME"
								mono
								spellCheck={false}
								autoComplete="off"
								{...(problem === undefined ? {} : { error: problem })}
							/>
							<TextAreaField
								label={`Value of ${called}`}
								hideLabel
								rows={1}
								value={variable.value}
								onChange={(event) => setVariable(variable.key, { value: event.currentTarget.value })}
								placeholder="value"
								mono
								spellCheck={false}
								autoComplete="off"
							/>
							<div className="flex h-control-md items-center">
								<IconButton
									size="sm"
									variant="ghost"
									icon={<TrashIcon />}
									label={`Remove ${called}`}
									onClick={() =>
										onChange((current) => ({
											...current,
											variables: current.variables.filter((each) => each.key !== variable.key),
										}))
									}
								/>
							</div>
						</div>
					);
				})}
				<div>
					<Button
						size="xs"
						icon={<PlusIcon size="sm" />}
						onClick={() =>
							onChange((current) => ({
								...current,
								variables: [...current.variables, templateVariableDraft()],
							}))
						}
					>
						Add variable
					</Button>
				</div>
			</div>
		</FormField>
	);
}

function SetupSection({ draft, problems, onChange, set }: FieldsProps) {
	return (
		<FormSection title="Setup" description="Runs once as root when the snapshot is built, with the variables below.">
			<VariableFields draft={draft} problems={problems} onChange={onChange} />
			<TextAreaField
				label="Setup script"
				hint="Optional. Installs what the template needs: packages, tools, warm caches. It runs inside the machine, behind the template's egress grants, so it reaches only the domains under Network."
				rows={5}
				mono
				spellCheck={false}
				value={draft.setup}
				onChange={(event) => set({ setup: event.currentTarget.value })}
				placeholder={
					"apt-get update && apt-get install -y --no-install-recommends ripgrep jq\nuv pip install --system pandas"
				}
			/>
		</FormSection>
	);
}

/**
 * New template's and Edit's form, over a draft its page keeps (see template-draft.ts and template-view.ts), so nothing
 * but the person's own typing changes what's in it. While its save is on its way every field and Cancel are disabled,
 * so the save's answer closes nothing typed after it was sent.
 */
export function TemplateEditor({
	source,
	now,
	draft,
	saving,
	onChange,
	submitLabel,
	onCancel,
	onSave,
}: {
	/** Where the published bases are read from. */
	source: TemplatesSource;
	now: number;
	draft: TemplateDraft;
	saving: boolean;
	onChange: (update: (draft: TemplateDraft) => TemplateDraft) => void;
	submitLabel: string;
	onCancel: () => void;
	/** Saves the draft its page keeps. */
	onSave: () => Promise<void>;
}) {
	const [failure, setFailure] = useState<string>();
	const set = (change: Partial<TemplateDraft>) => onChange((current) => ({ ...current, ...change }));
	const problems = templateDraftProblems(draft);
	const fields = { draft, problems, onChange, set };

	const submit = () => {
		if (!problems.ready || saving) return;
		setFailure(undefined);
		onSave().catch((caught: unknown) => {
			setFailure(messageOf(caught, "Kantel couldn't save the template. Try again."));
		});
	};

	return (
		<form
			className="contents"
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<fieldset className="contents" disabled={saving}>
				<FormLayout className="max-w-content">
					<FormSection title="Name">
						<FormGrid columns={2}>
							<TextField
								label="Name"
								hint="Lowercase letters, digits and dashes. kantel new --template takes it."
								value={draft.name}
								onChange={(event) => set({ name: event.currentTarget.value })}
								placeholder="python-data"
								mono
								spellCheck={false}
								{...(problems.name === undefined ? {} : { error: problems.name })}
							/>
							<TextField
								label="Description"
								hint="Optional. What it's for."
								value={draft.description}
								onChange={(event) => set({ description: event.currentTarget.value })}
								placeholder="Python with our data stack"
							/>
						</FormGrid>
					</FormSection>
					<ImageSection {...fields} source={source} now={now} />
					<SizeSection draft={draft} set={set} />
					<SetupSection {...fields} />
					<FormSection
						title="Network"
						description="Domains it may reach, building and running, on top of the account's egress policy."
					>
						<TextField
							label="Allowed domains"
							hint="Comma separated."
							value={draft.hosts}
							onChange={(event) => set({ hosts: event.currentTarget.value })}
							placeholder="snapshot.ubuntu.com, pypi.org, files.pythonhosted.org"
							mono
							spellCheck={false}
						/>
					</FormSection>
					{failure === undefined ? null : <Notice level="error">{failure}</Notice>}
					<FormActions>
						<Button type="submit" variant="primary" busy={saving} disabled={!problems.ready}>
							{submitLabel}
						</Button>
						<Button onClick={onCancel}>Cancel</Button>
					</FormActions>
				</FormLayout>
			</fieldset>
		</form>
	);
}
