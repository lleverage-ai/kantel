// Pure template summary and polling helpers shared by the Sandboxes page (New sandbox's template picker) and the
// Templates pages. Kept apart from templates-page.tsx and template-view.ts so the Sandboxes page doesn't pull in the
// Templates page or its editor draft code.

import { compactAge } from "../primitives/format.ts";
import { startingSnapshot, type Template, type TemplateSnapshot, type TemplateSpec } from "./compute-model.ts";

/** How often a view of templates reads them again while a build runs. */
export const TEMPLATE_POLL_MS = 2000;
/** And while one is out of date, waiting for Kantel to start its rebuild. */
const STALE_POLL_MS = 30_000;

/**
 * When a view of templates reads them again: soon while a build runs (a template building, or a snapshot queued or
 * building), now and then while one is out of date and waits to rebuild, and not at all once every build has settled.
 */
export function buildPollMs(
	templates: readonly Pick<Template, "build">[],
	pollMs: number,
	snapshots: readonly Pick<TemplateSnapshot, "state">[] = [],
): number | undefined {
	if (
		templates.some((template) => template.build.state === "building") ||
		snapshots.some((entry) => entry.state === "queued" || entry.state === "building")
	)
		return pollMs;
	return templates.some((template) => template.build.state === "stale") ? STALE_POLL_MS : undefined;
}

const agoText = (at: number, now: number): string => {
	const age = compactAge(at, now);
	return age === "now" ? "just now" : `${age} ago`;
};

/** Memory in megabytes as people say it: "512 MB", "8 GB". */
export const memoryText = (mb: number): string => (mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`);

/** "4 vCPU, 8 GB". */
export const resourcesText = (spec: Pick<TemplateSpec, "vcpus" | "memoryMb">): string =>
	`${spec.vcpus} vCPU, ${memoryText(spec.memoryMb)}`;

/** A template as the availability texts read it: its spec's image tells a Kantel base from a custom image. */
export type TemplateAvailability = Pick<Template, "version" | "build"> & {
	readonly spec?: Pick<TemplateSpec, "image">;
};

/**
 * Whether its sandboxes need its current version's image built first: a Dockerfile or image reference is only on the
 * host that built it, so nothing boots it fresh before then; a Kantel base boots anywhere.
 */
export function waitsForImage(template: TemplateAvailability): boolean {
	const kind = template.spec?.image.kind;
	return kind !== undefined && kind !== "kantel-base";
}

/**
 * What picking a template in New sandbox means for how it starts, at `shape` (the template's own vCPUs and memory when
 * none is given). A snapshot restores only into the machine it was built as, so at another shape it boots fresh: a
 * custom image only once its current version is built.
 */
export function templatePickHint(
	template: Pick<Template, "version" | "build" | "spec">,
	now: number,
	shape: Pick<TemplateSpec, "vcpus" | "memoryMb"> = template.spec,
): string {
	const start = startingSnapshot(template);
	if (waitsForImage(template) && start === undefined)
		return `v${template.version}'s image isn't built yet: a sandbox can't start from it until its build finishes.`;
	if (shape.vcpus !== template.spec.vcpus || shape.memoryMb !== template.spec.memoryMb)
		return `At ${resourcesText(shape)} rather than its own ${resourcesText(template.spec)}, it boots the ${waitsForImage(template) ? "built " : ""}image and runs the setup itself, which takes longer.`;
	if (start !== undefined) return `Starts from its snapshot, built ${agoText(start.readyAt ?? start.startedAt, now)}.`;
	return template.build.ready === undefined
		? "Nothing built yet: it boots the image and runs the setup itself, which takes longer."
		: `v${template.version} isn't built yet: it boots the image and runs the setup itself, which takes longer.`;
}
