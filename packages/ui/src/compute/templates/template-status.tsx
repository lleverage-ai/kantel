import { Badge, StatusLabel } from "../../primitives/status.tsx";
import type { Status } from "../../tokens/tokens.ts";
import type { TemplateBuild } from "../compute-model.ts";

const BUILD_STATUS: Readonly<Record<TemplateBuild["state"], { status: Status; label: string }>> = {
	none: { status: "idle", label: "Not built" },
	building: { status: "working", label: "Building" },
	ready: { status: "done", label: "Ready" },
	stale: { status: "approval", label: "Out of date" },
	failed: { status: "error", label: "Failed" },
};

export function BuildStatus({ build }: { build: TemplateBuild }) {
	const { status, label } = BUILD_STATUS[build.state];
	return <StatusLabel status={status}>{label}</StatusLabel>;
}

export const experimental = <Badge tone="accent">Experimental</Badge>;
