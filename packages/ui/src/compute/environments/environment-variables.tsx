// An environment's variables: what each is in a sandbox, and what a protected one is swapped in for.

import { Button } from "../../primitives/button.tsx";
import { agoText, fullTime } from "../../primitives/format.ts";
import { PencilIcon, PlusIcon } from "../../primitives/icons.tsx";
import { EllipsisIcon, ReconnectIcon, TrashIcon } from "../../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../../primitives/menu.tsx";
import { Badge } from "../../primitives/status.tsx";
import type { DestinationBinding, Environment, EnvironmentVariable } from "../compute-model.ts";
import { bindingText } from "../egress/egress-rules.ts";
import { cellMono, SectionHeading, TableFrame, table, td, th } from "../parts.tsx";

/** What both pages say on a deployment that keeps no protected values (`EnvironmentsSource.protectedValues`). */
export const NO_PROTECTED_VALUES_TEXT =
	"This deployment doesn't support protected variables or secret files. Plain variables, repositories and egress grants work.";

function Bindings({ bindings }: { bindings: readonly DestinationBinding[] }) {
	return (
		<span className="flex max-w-(--kt-card-width) flex-col gap-0.5">
			{bindings.map((binding) => (
				<span key={bindingText(binding)} className={`${cellMono} truncate`} title={bindingText(binding)}>
					{binding.methods.length === 0 ? null : <span className="text-muted">{binding.methods.join(", ")} </span>}
					<span className="text-fg">{binding.host}</span>
					{binding.pathPrefixes.length === 0 ? null : (
						<span className="text-muted"> {binding.pathPrefixes.join(", ")}</span>
					)}
				</span>
			))}
		</span>
	);
}

/**
 * A variable's actions. A protected variable kept from when the deployment had its secrets key can only be removed
 * without it: an edit or a rotation would be refused, and its dialog must never save it plain instead.
 */
export function variableMenu(
	variable: EnvironmentVariable,
	canProtect: boolean,
	actions: { readonly [action in "edit" | "rotate" | "remove"]: (variable: EnvironmentVariable) => void },
): MenuEntry[] {
	const editable = canProtect || !variable.protected;
	return [
		...(editable
			? [
					{
						kind: "item" as const,
						id: "edit",
						label: variable.protected ? "Edit bindings" : "Edit",
						icon: <PencilIcon size="sm" />,
						onSelect: () => actions.edit(variable),
					},
				]
			: []),
		...(variable.protected && canProtect
			? [
					{
						kind: "item" as const,
						id: "rotate",
						label: "Rotate value",
						icon: <ReconnectIcon />,
						onSelect: () => actions.rotate(variable),
					},
				]
			: []),
		...(editable ? [{ kind: "separator" as const, id: "sep-remove" }] : []),
		{
			kind: "item",
			id: "remove",
			label: "Remove",
			icon: <TrashIcon />,
			danger: true,
			onSelect: () => actions.remove(variable),
		},
	];
}

/**
 * The variable dialog's protection: an existing variable keeps its own, whatever the deployment offers now, so a
 * protected one is never saved plain because the key is missing. Only a new one is plain without it.
 */
export function dialogProtection(
	variable: EnvironmentVariable | undefined,
	askedProtected: boolean | undefined,
	canProtect: boolean,
): { readonly protect: boolean; readonly canProtect: boolean } {
	return {
		protect: variable?.protected ?? (canProtect && (askedProtected ?? false)),
		canProtect: canProtect || variable?.protected === true,
	};
}

/** Exported for the tests, which render it alone: the page reads its environment before it shows it. */
export function VariablesSection({
	env,
	now,
	canProtect,
	onAdd,
	onEdit,
	onRotate,
	onRemove,
}: {
	env: Environment;
	now: number;
	/** Whether the deployment keeps protected values: without, there's no Add protected variable. */
	canProtect: boolean;
	onAdd: (protect: boolean) => void;
	onEdit: (variable: EnvironmentVariable) => void;
	onRotate: (variable: EnvironmentVariable) => void;
	onRemove: (variable: EnvironmentVariable) => void;
}) {
	return (
		<section className="flex min-w-0 flex-col gap-2" aria-labelledby="environment-variables-title">
			<SectionHeading
				id="environment-variables-title"
				title="Variables"
				actions={
					<>
						<Button size="sm" icon={<PlusIcon size="sm" />} onClick={() => onAdd(false)}>
							Add variable
						</Button>
						{canProtect ? (
							<Button size="sm" icon={<PlusIcon size="sm" />} onClick={() => onAdd(true)}>
								Add protected variable
							</Button>
						) : null}
					</>
				}
			/>
			{env.variables.length === 0 ? (
				<p className="m-0 text-sm text-muted">
					{canProtect
						? "No variables. A plain one is its value in the sandbox; a protected one is a placeholder there."
						: "No variables. Each is its value in the sandbox."}
				</p>
			) : (
				<TableFrame>
					<table className={table}>
						<thead>
							<tr>
								<th className={th} scope="col">
									Name
								</th>
								<th className={th} scope="col">
									In the sandbox
								</th>
								<th className={th} scope="col">
									Swapped in for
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
							{env.variables.map((variable) => {
								const entries = variableMenu(variable, canProtect, {
									edit: onEdit,
									rotate: onRotate,
									remove: onRemove,
								});
								return (
									<tr key={variable.name} data-variable={variable.name}>
										<td className={td}>
											<span className="font-mono text-code text-fg">{variable.name}</span>
										</td>
										<td className={td}>
											{variable.protected ? (
												<span className="flex items-center gap-2">
													<Badge tone="accent">Protected</Badge>
													<span className={cellMono}>kph_ placeholder</span>
												</span>
											) : (
												<span
													className={`${cellMono} block max-w-(--kt-popover-width) truncate`}
													title={variable.value}
												>
													{variable.value}
												</span>
											)}
										</td>
										<td className={td}>
											{variable.protected ? (
												<Bindings bindings={variable.bindings} />
											) : (
												<span className="text-faint">Not swapped</span>
											)}
										</td>
										<td className={td}>
											<span className="text-muted" title={fullTime(variable.updatedAt)}>
												{agoText(variable.updatedAt, now)}
											</span>
										</td>
										<td className={`${td} w-0 text-right`}>
											<Menu
												label={`Actions for ${variable.name}`}
												icon={<EllipsisIcon />}
												entries={entries}
												align="end"
											/>
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</TableFrame>
			)}
		</section>
	);
}
