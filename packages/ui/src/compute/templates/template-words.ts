// What the Templates pages say about a template: what it boots, what its snapshot was built from, and what new
// sandboxes start from now.

import { agoText, plural } from "../../primitives/format.ts";
import { startingSnapshot, type Template, type TemplateSnapshot, type TemplateSpec } from "../compute-model.ts";
import { type TemplateAvailability, waitsForImage } from "./template-summary.ts";

/** A digest's first twelve hex digits, as Docker shows one. */
export const shortDigest = (digest: string): string =>
	digest === "" ? "none yet" : digest.replace(/^sha256:/, "").slice(0, 12);

/**
 * What a template's machines boot, in a few words: "Kantel base (kantel/sandbox)", "Dockerfile on kantel/sandbox" or
 * "Image python:3.13-slim".
 */
export function imageText(spec: Pick<TemplateSpec, "base" | "image">): string {
	switch (spec.image.kind) {
		case "dockerfile":
			return `Dockerfile on ${spec.base.image}`;
		case "image":
			return `Image ${spec.image.ref}`;
		default:
			return `Kantel base (${spec.base.image})`;
	}
}

/** What a snapshot was built from, in one line: its base at its digest, or its custom image at the digest built. */
export function builtFromText(snapshot: Pick<TemplateSnapshot, "builtFrom">): string {
	const from = snapshot.builtFrom;
	const built = from.imageDigest === undefined ? "" : `@${shortDigest(from.imageDigest)}`;
	if (from.source === "image") return `${(from.imageRef ?? "image").replace(/@sha256:[0-9a-f]{64}$/, "")}${built}`;
	if (from.source === "dockerfile") {
		return `Dockerfile ${shortDigest(from.dockerfileDigest ?? "")}${built === "" ? "" : `, built ${built.slice(1)}`}`;
	}
	return `${from.baseImage}${from.channel === undefined ? "" : `:${from.channel}`}@${shortDigest(from.baseDigest)}`;
}

/** Its base: the channel it follows (`kantel/sandbox:stable`), or the digest it's pinned to. */
export function baseText(spec: Pick<TemplateSpec, "base">): string {
	return spec.base.channel !== undefined
		? `${spec.base.image}:${spec.base.channel}`
		: `${spec.base.image}@${shortDigest(spec.base.digest)}`;
}

/** What its machines boot, as a reference: its custom image's, or its base's. */
export const bootsText = (spec: Pick<TemplateSpec, "base" | "image">): string =>
	spec.image.kind === "image" ? spec.image.ref : baseText(spec);

/** What new sandboxes do while none of its current version is built: boot fresh, or wait for its image. */
const unbuiltText = (template: TemplateAvailability): string =>
	waitsForImage(template) ? "new sandboxes wait for its image to build" : "new sandboxes boot the image fresh";

/**
 * What new sandboxes made from it start from now, in one line: the snapshot they restore (and how old it is), or, while
 * none of its current version is built, a fresh boot of the image (a Kantel base) or a wait for its image (a custom one).
 */
export function freshnessText(template: TemplateAvailability, now: number): string {
	const { build } = template;
	const ready = build.ready;
	const start = startingSnapshot(template);
	const serving =
		start === undefined
			? unbuiltText(template)
			: `new sandboxes start from its snapshot, built ${agoText(start.readyAt ?? start.startedAt, now)}`;
	switch (build.state) {
		case "ready":
			return ready === undefined ? "Ready" : `Snapshot built ${agoText(ready.readyAt ?? ready.startedAt, now)}`;
		case "building":
			return `Building v${build.building?.version ?? template.version}; ${serving}`;
		case "stale":
			return `Out of date, rebuilding soon; ${serving}`;
		case "failed":
			return `Build failed; ${serving}`;
		case "none":
			return `Not built yet; ${unbuiltText(template)}`;
	}
}

/**
 * What Rebuild says once Kantel has started it, from the template it answers: a snapshot of its current version goes on
 * serving, stale, until the rebuild's replaces it, and after a rebuild that fails; with none, sandboxes boot fresh (a
 * Kantel base) or wait for its image (a custom one) until it's ready.
 */
export function rebuildText(template: TemplateAvailability): string {
	const start = startingSnapshot(template);
	if (start === undefined) {
		return waitsForImage(template)
			? "Rebuilding. New sandboxes can't start from it until its image is built."
			: "Rebuilding. New sandboxes boot the image fresh until it's ready.";
	}
	return `Rebuilding. New sandboxes start from v${start.version}'s current snapshot until the new one is ready, and still do if the rebuild fails.`;
}

/**
 * The same, in a few words for the list: "Built 2h ago", "v3 serves while it rebuilds", "Boots fresh until built", or a
 * custom image's "Waits for its image".
 */
export function shortFreshnessText(template: TemplateAvailability, now: number): string {
	const { build } = template;
	const ready = build.ready;
	if (build.state === "ready" && ready !== undefined) return `Built ${agoText(ready.readyAt ?? ready.startedAt, now)}`;
	const start = startingSnapshot(template);
	if (start === undefined && waitsForImage(template))
		return build.state === "failed" ? "Can't start until built" : "Waits for its image";
	if (start === undefined) return build.state === "failed" ? "Boots fresh" : "Boots fresh until built";
	if (build.state === "building") return `v${start.version} serves while it rebuilds`;
	return `v${start.version}'s snapshot serves`;
}

/** How far a pinned base is behind its channel: "3 releases behind stable". */
export function behindText(template: Pick<Template, "build" | "spec">): string | undefined {
	const behind = template.build.behind;
	if (behind === undefined || behind.releases === 0) return undefined;
	return `Base ${plural(behind.releases, "release")} behind`;
}
