/**
 * What a call needs of its host's version: a host from before a feature drops the fields that carry it, and answers as if
 * it had done as asked. Decided as the call is sent, by what the host said on the very link it goes over (`fitted`), since
 * one that went and came back may be another version than the one its caller chose.
 */
import type { PlacementReason } from "@kantel/contracts";
import { HostCallError } from "./host-call-error.ts";
import { MOUNT_KINDS } from "./mount-handoff.ts";
import {
	HOST_FEATURES,
	type HostEgress,
	type HostGitSigning,
	HostMethods,
	type HostMount,
	type HostTemplateImage,
	needsEgressPolicy,
} from "./protocol.ts";

export interface CallNeed {
	readonly feature: string;
	/** What a host without it doesn't do, after its name. */
	readonly lacks: string;
	/** Why a boot is refused for it: only for what placement didn't choose its host by. */
	readonly reason?: PlacementReason;
}

/** The fields of a call's params that need something of its host, whichever call they are of. */
interface Needing {
	readonly egress?: HostEgress | null;
	readonly gitSigning?: HostGitSigning;
	readonly signing?: HostGitSigning | null;
	readonly stickyDisks?: readonly unknown[];
	readonly mounts?: readonly HostMount[];
	readonly template?: { readonly image?: HostTemplateImage };
	readonly image?: HostTemplateImage;
	readonly copy?: unknown;
	readonly sync?: boolean;
	readonly ifAbsent?: boolean;
}

/** What a host must do for a call to be sent to it. */
export function needsOf(method: string, params: unknown): readonly CallNeed[] {
	const asked = (params ?? {}) as Needing;
	const needs: CallNeed[] = [];
	if (needsEgressPolicy(asked.egress)) {
		needs.push({
			feature: HOST_FEATURES.egressPolicy,
			lacks: "doesn't enforce egress grants or protected variables",
			reason: "no_host_enforces_egress",
		});
	}
	if ((asked.gitSigning ?? asked.signing ?? null) !== null) {
		needs.push({
			feature: HOST_FEATURES.gitSigning,
			lacks: "doesn't support host-side Git signing",
			reason: "no_host_for_type",
		});
	}
	if ((asked.stickyDisks?.length ?? 0) > 0) {
		needs.push({ feature: HOST_FEATURES.stickyDisks, lacks: "doesn't run sticky disks" });
	}
	for (const kind of new Set(asked.mounts?.map((mount) => mount.kind))) {
		needs.push({ feature: MOUNT_KINDS[kind].feature, lacks: `doesn't mount a ${kind}` });
	}
	if (asked.template !== undefined) needs.push({ feature: HOST_FEATURES.templates, lacks: "doesn't run templates" });
	if (asked.template?.image !== undefined || (method === HostMethods.templateBuild && asked.image !== undefined)) {
		needs.push({ feature: HOST_FEATURES.templateImages, lacks: "doesn't build templates' custom images" });
	}
	if (method === HostMethods.templateBuild && asked.copy !== undefined) {
		needs.push({ feature: HOST_FEATURES.templateImageCopies, lacks: "doesn't copy templates' custom images" });
	}
	if (method === HostMethods.mountsRefresh && asked.sync === true) {
		needs.push({ feature: HOST_FEATURES.mountsSync, lacks: "can't say when a mount's refresh is done" });
	}
	if (asked.ifAbsent === true) {
		needs.push({ feature: HOST_FEATURES.fileIfAbsent, lacks: "can't write a file only where there is none" });
	}
	return needs;
}

/** Why a call isn't sent to a host that `lacks` what it needs. */
export const refusalOf = (host: string, { lacks }: CallNeed): string =>
	`The host ${host} ${lacks}; upgrade its kantel-host`;

/**
 * A call's `params` as a host whose link said it has `features` is sent them. Throws where it couldn't do them: nothing
 * is sent then.
 *
 * A host that fetches its egress's upstream credentials (its headers, the attribution key) is told only that there are
 * some. It asks for them over that link, so the gateway that would be asked decides: one from before this, which couldn't
 * answer, passes on the credentials another gave it. A template's build is given them: that is no sandbox to fetch for,
 * and the host keeps none of a build's egress.
 */
export function fitted(hostId: string, features: readonly string[], method: string, params: unknown): unknown {
	const unmet = needsOf(method, params).find((need) => !features.includes(need.feature));
	if (unmet !== undefined) throw new HostCallError({ code: "unsupported", message: refusalOf(hostId, unmet) });
	const egress = (params as { egress?: HostEgress | null } | null | undefined)?.egress;
	if (egress?.attributionKey === undefined && egress?.headers === undefined) return params;
	if (method === HostMethods.templateBuild || !features.includes(HOST_FEATURES.upstreamFetch)) return params;
	const { attributionKey, headers, ...rules } = egress;
	const some = rules.upstream !== undefined && (attributionKey !== undefined || Object.keys(headers ?? {}).length > 0);
	return { ...(params as object), egress: { ...rules, ...(some ? { upstreamCredentials: true } : {}) } };
}
