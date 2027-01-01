// What sandboxes may reach, as the Egress page shows it: the choice itself on Rules, and one line on the other tabs.

import { Button } from "../../primitives/button.tsx";
import { SegmentedControl } from "../../primitives/controls.tsx";
import type { EgressPolicy } from "../compute-model.ts";

const POLICIES: readonly { value: EgressPolicy; label: string }[] = [
	{ value: "open", label: "Anything" },
	{ value: "allowlist", label: "Allowed domains" },
	{ value: "closed", label: "Nothing" },
];

/** The policy in a sentence, with the way to change it: on the tabs where the policy itself isn't set. */
export function PolicySummary({ policy, onChange }: { policy: EgressPolicy; onChange: () => void }) {
	const label = POLICIES.find((each) => each.value === policy)?.label ?? policy;
	return (
		<p className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
			<span>
				Sandboxes may reach <span className="font-medium text-fg">{label.toLowerCase()}</span>.
			</span>
			<Button size="sm" onClick={onChange}>
				Change
			</Button>
			<span className="basis-full">Deny wins. The cloud metadata address is always blocked.</span>
		</p>
	);
}

/** "Sandboxes may reach": the policy, applied the moment it is chosen. */
export function PolicyControl({
	policy,
	busy,
	narrow,
	onChange,
}: {
	policy: EgressPolicy;
	busy: boolean;
	narrow: boolean;
	onChange: (policy: EgressPolicy) => void;
}) {
	return (
		<div
			className={
				narrow ? "flex min-w-0 flex-col items-start gap-2" : "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2"
			}
			aria-busy={busy || undefined}
		>
			<span className="text-sm font-medium text-fg" aria-hidden="true">
				Sandboxes may reach
			</span>
			<SegmentedControl label="Sandboxes may reach" options={POLICIES} value={policy} onChange={onChange} />
			<span className="text-sm text-muted">Deny wins. The cloud metadata address is always blocked.</span>
		</div>
	);
}
