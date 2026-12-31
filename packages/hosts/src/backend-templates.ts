/** Templates on hosts: how a host is given one, and building and deleting its snapshots. It needs the hosts service. */
import type { BuiltTemplate, SandboxBackend, SandboxTemplateBoot, TemplateRuntime } from "@kantel/compute";
import type { BackendSettings } from "./backend-settings.ts";
import { madeOn, onHostRef } from "./backend-snapshots.ts";
import type { CreateSandboxInput } from "./placing.ts";
import type { HostTemplateBoot } from "./protocol.ts";
import type { HostsService } from "./service.ts";

/** A template's base image as a host takes it: its name, and its digest unless there is none (the host's own image). */
function hostTemplateBase(baseImage: string, baseDigest: string): Pick<HostTemplateBoot, "baseImage" | "baseDigest"> {
	return {
		baseImage,
		...(baseDigest === "" ? {} : { baseDigest }),
	};
}

/**
 * A sandbox's template boot as the registry takes it, restoring `snapshotId` (on that host) when there is one, as the
 * create's size or shape.
 */
export function hostTemplateBoot(
	template: SandboxTemplateBoot,
	snapshotId: string | undefined,
): NonNullable<CreateSandboxInput["template"]> {
	return {
		...hostTemplateBase(template.baseImage, template.baseDigest),
		...(template.setup === undefined ? {} : { setup: template.setup }),
		...(snapshotId === undefined ? {} : { snapshot: snapshotId }),
		// A custom image boots the root filesystem a build on the host made, which `rootfsKey` names.
		...(template.image === undefined ? {} : { image: { ...template.image } }),
		...(template.rootfsKey === undefined ? {} : { rootfsKey: template.rootfsKey }),
	};
}

export interface BackendTemplatesOptions {
	readonly hosts: Pick<HostsService, "templates">;
	readonly settings: Pick<BackendSettings, "egressOf">;
}

export type BackendTemplates = Pick<SandboxBackend, "buildTemplate" | "deleteTemplateSnapshot" | "templateRuntimes">;

export function createBackendTemplates({ hosts, settings }: BackendTemplatesOptions): BackendTemplates {
	const { egressOf } = settings;

	return {
		async templateRuntimes(): Promise<TemplateRuntime[]> {
			return (await hosts.templates.runtimes()).map((runtime) => ({
				hostId: runtime.hostId,
				kernel: runtime.guestKernel ?? "unknown",
				firecracker: runtime.firecracker ?? "unknown",
				...(runtime.customImages === true ? { customImages: true } : {}),
			}));
		},
		async buildTemplate(spec): Promise<BuiltTemplate> {
			const built = await hosts.templates.build(spec.hostId, {
				snapshotId: spec.snapshotId,
				...hostTemplateBase(spec.baseImage, spec.baseDigest),
				...(spec.setup === undefined ? {} : { setup: spec.setup }),
				...(spec.image === undefined ? {} : { image: { ...spec.image } }),
				...(spec.copy === undefined ? {} : { copy: { ...spec.copy } }),
				env: { ...spec.env },
				vcpus: spec.shape.vcpus,
				memoryMiB: spec.shape.memoryMb,
				keyHash: spec.keyHash,
				owner: spec.accountId,
				...egressOf(spec.egress),
			});
			return {
				ref: `${spec.hostId}/${built.ref}`,
				hostId: spec.hostId,
				...(built.imageDigest === undefined ? {} : { imageDigest: built.imageDigest }),
				sizeBytes: built.sizeBytes,
				...(built.rootfsKey === undefined || spec.image === undefined ? {} : { rootfsKey: built.rootfsKey }),
				...madeOn(built),
			};
		},
		async deleteTemplateSnapshot(bytes) {
			// A host names a template snapshot's bytes by its ID, which its ref is too.
			const { hostId, snapshotId: id } =
				bytes.ref === undefined ? { hostId: bytes.hostId, snapshotId: bytes.snapshotId } : onHostRef(bytes.ref);
			await hosts.templates.delete(hostId, id);
		},
	};
}
