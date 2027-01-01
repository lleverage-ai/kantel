// Adding, editing and rotating an environment's variable: its value, and for a protected one the hosts it may be sent to.

import { useState } from "react";
import { Button, IconButton } from "../../primitives/button.tsx";
import { TextAreaField, TextField } from "../../primitives/controls.tsx";
import { FormField } from "../../primitives/form-layout.tsx";
import { PlusIcon } from "../../primitives/icons.tsx";
import { TrashIcon } from "../../primitives/lucide.tsx";
import { Switch } from "../../primitives/switch.tsx";
import type { DestinationBinding, EnvironmentVariable, HttpMethod, VariableInput } from "../compute-model.ts";
import { hostProblem, isMethod, pathProblem, splitList, variableNameProblem } from "../egress/egress-rules.ts";
import { FormDialog } from "./environment-dialogs.tsx";

/** One binding as the dialog edits it: its fields as typed. */
interface BindingDraft {
	readonly key: number;
	readonly host: string;
	readonly paths: string;
	readonly methods: string;
}

let bindingKeys = 0;
const bindingDraft = (binding?: DestinationBinding): BindingDraft => {
	bindingKeys += 1;
	return {
		key: bindingKeys,
		host: binding?.host ?? "",
		paths: binding?.pathPrefixes.join(", ") ?? "",
		methods: binding?.methods.join(", ") ?? "",
	};
};

/** A draft binding as a binding, or what's wrong with it. */
function checkBinding(draft: BindingDraft): {
	binding?: DestinationBinding;
	host?: string;
	paths?: string;
	methods?: string;
} {
	const host = hostProblem(draft.host);
	const pathPrefixes = splitList(draft.paths);
	const paths = pathPrefixes.map(pathProblem).find((problem) => problem !== undefined);
	const typed = splitList(draft.methods).map((method) => method.toUpperCase());
	const unknown = typed.find((method) => !isMethod(method));
	const methods = unknown === undefined ? undefined : `${unknown} isn't an HTTP method Kantel knows.`;
	if (host !== undefined || paths !== undefined || methods !== undefined) {
		return {
			...(host === undefined ? {} : { host }),
			...(paths === undefined ? {} : { paths }),
			...(methods === undefined ? {} : { methods }),
		};
	}
	return {
		binding: {
			host: draft.host.trim().toLowerCase(),
			pathPrefixes,
			methods: typed.filter(isMethod) as HttpMethod[],
		},
	};
}

/** Where a protected variable may be sent: a host each, with its paths and methods. */
function BindingFields({
	drafts,
	problems,
	onChange,
}: {
	drafts: readonly BindingDraft[];
	/** What's wrong with each, once a save was tried. */
	problems: readonly ReturnType<typeof checkBinding>[] | undefined;
	onChange: (change: (current: readonly BindingDraft[]) => readonly BindingDraft[]) => void;
}) {
	const setDraft = (key: number, change: Partial<Omit<BindingDraft, "key">>) =>
		onChange((current) => current.map((draft) => (draft.key === key ? { ...draft, ...change } : draft)));
	return (
		<FormField
			id="variable-bindings"
			label="Swapped in only for"
			hint="A domain, and optionally path prefixes and methods (comma-separated). The proxy looks inside HTTPS to these domains only."
		>
			<div className="flex flex-col gap-3">
				{drafts.map((draft, at) => {
					const wrong = problems?.[at] ?? {};
					return (
						<div
							key={draft.key}
							className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 gap-y-2 rounded-panel border border-border p-3"
						>
							<TextField
								label="Domain"
								value={draft.host}
								onChange={(event) => setDraft(draft.key, { host: event.currentTarget.value })}
								placeholder="api.github.com"
								mono
								spellCheck={false}
								{...(wrong.host !== undefined ? { error: wrong.host } : {})}
							/>
							<IconButton
								size="sm"
								variant="ghost"
								icon={<TrashIcon />}
								label={`Remove the binding to ${draft.host || "this domain"}`}
								disabled={drafts.length === 1}
								onClick={() => onChange((current) => current.filter((each) => each.key !== draft.key))}
								className="mt-6"
							/>
							<div className="col-span-2 grid grid-cols-2 gap-2">
								<TextField
									label="Path prefixes"
									value={draft.paths}
									onChange={(event) => setDraft(draft.key, { paths: event.currentTarget.value })}
									placeholder="Any path"
									mono
									spellCheck={false}
									{...(wrong.paths !== undefined ? { error: wrong.paths } : {})}
								/>
								<TextField
									label="Methods"
									value={draft.methods}
									onChange={(event) => setDraft(draft.key, { methods: event.currentTarget.value })}
									placeholder="Any method"
									mono
									spellCheck={false}
									{...(wrong.methods !== undefined ? { error: wrong.methods } : {})}
								/>
							</div>
						</div>
					);
				})}
				<div>
					<Button
						size="xs"
						icon={<PlusIcon size="sm" />}
						onClick={() => onChange((current) => [...current, bindingDraft()])}
					>
						Add another domain
					</Button>
				</div>
			</div>
		</FormField>
	);
}

/** Add variable, Add protected variable and Edit: a name, a value, and for a protected one where it may go. */
export function VariableDialog({
	environmentId,
	variable,
	protect,
	canProtect = true,
	taken,
	onClose,
	onSave,
}: {
	environmentId: string;
	variable?: EnvironmentVariable;
	protect: boolean;
	/** Whether the deployment keeps protected values: without, there's no Protected switch. */
	canProtect?: boolean;
	taken: readonly string[];
	onClose: () => void;
	onSave: (input: VariableInput) => Promise<void>;
}) {
	const editing = variable !== undefined;
	const [name, setName] = useState(variable?.name ?? "");
	const [value, setValue] = useState(variable?.protected === false ? (variable.value ?? "") : "");
	const [isProtected, setProtected] = useState(protect);
	const [drafts, setDrafts] = useState<readonly BindingDraft[]>(() =>
		variable !== undefined && variable.bindings.length > 0 ? variable.bindings.map(bindingDraft) : [bindingDraft()],
	);
	const [tried, setTried] = useState(false);
	// Keeping a protected value: an edit of a protected variable that stays protected may leave the value empty.
	const keepsValue = editing && variable.protected && isProtected;
	const nameError = editing
		? undefined
		: (variableNameProblem(name) ?? (taken.includes(name) ? `There's already a ${name}.` : undefined));
	const valueError = value === "" && !keepsValue ? "Give it a value." : undefined;
	const checked = drafts.map(checkBinding);
	const bindingsBad = isProtected && checked.some((each) => each.binding === undefined);
	const title = editing ? `Edit ${variable.name}` : isProtected ? "Add protected variable" : "Add variable";
	const save = () => {
		setTried(true);
		if (nameError !== undefined || valueError !== undefined || bindingsBad) return undefined;
		return onSave({
			name,
			protected: isProtected,
			...(value === "" && keepsValue ? {} : { value }),
			bindings: isProtected ? checked.flatMap((each) => (each.binding === undefined ? [] : [each.binding])) : [],
		});
	};
	return (
		<FormDialog
			title={title}
			submitLabel={editing ? "Save" : "Add variable"}
			what={`save ${name}`}
			of={`${environmentId} ${name}`}
			onClose={onClose}
			onSubmit={save}
		>
			{editing ? null : (
				<TextField
					label="Name"
					value={name}
					onChange={(event) => setName(event.currentTarget.value)}
					placeholder={isProtected ? "GH_TOKEN" : "NODE_ENV"}
					mono
					spellCheck={false}
					{...(tried && nameError !== undefined ? { error: nameError } : {})}
				/>
			)}
			{canProtect ? (
				<Switch
					label="Protected"
					checked={isProtected}
					onChange={setProtected}
					hint={
						isProtected
							? "Each sandbox gets a kph_ placeholder. The host's egress proxy swaps it for the value only on requests to the domains below; sent anywhere else, the request is refused."
							: "The sandbox gets the value itself, readable by anything in it."
					}
				/>
			) : null}
			<TextAreaField
				label={keepsValue ? "New value" : "Value"}
				hint={
					keepsValue
						? "Leave it empty to keep the current value. Kantel never shows a protected value again."
						: isProtected
							? "Write-only: Kantel keeps it encrypted and never shows it again."
							: "Shown to anyone who can see this environment."
				}
				value={value}
				onChange={(event) => setValue(event.currentTarget.value)}
				rows={isProtected ? 2 : 3}
				mono
				spellCheck={false}
				autoComplete="off"
				{...(tried && valueError !== undefined ? { error: valueError } : {})}
			/>
			{isProtected ? (
				<BindingFields drafts={drafts} problems={tried ? checked : undefined} onChange={setDrafts} />
			) : null}
			{isProtected ? (
				<p className="m-0 text-sm text-muted">
					For a token sent in a header or a body, as most HTTP APIs take. Not for one that signs requests (AWS), a
					database password or an SSH key.
				</p>
			) : null}
		</FormDialog>
	);
}

/** Rotate value: a protected variable's new value, nothing else. */
export function RotateDialog({
	environmentId,
	variable,
	onClose,
	onRotate,
}: {
	environmentId: string;
	variable: EnvironmentVariable;
	onClose: () => void;
	onRotate: (value: string) => Promise<void>;
}) {
	const [value, setValue] = useState("");
	return (
		<FormDialog
			title={`Rotate ${variable.name}`}
			submitLabel="Rotate"
			disabled={value === ""}
			what={`rotate ${variable.name}`}
			of={`${environmentId} ${variable.name}`}
			lead={
				<p>
					Running sandboxes use the new value from their next request. Their placeholder doesn't change, so nothing in
					them needs restarting.
				</p>
			}
			onClose={onClose}
			onSubmit={() => (value === "" ? undefined : onRotate(value))}
		>
			<TextField
				label="New value"
				type="password"
				autoComplete="off"
				value={value}
				onChange={(event) => setValue(event.currentTarget.value)}
				mono
			/>
		</FormDialog>
	);
}
