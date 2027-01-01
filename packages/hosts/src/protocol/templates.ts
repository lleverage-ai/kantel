/**
 * Templates: what a sandbox made from one boots, and the builds of their snapshots.
 */
import type { HostEgress } from "./egress.ts";
import type { HostCpuFingerprint } from "./hosts.ts";

/**
 * A template's image: a Kantel base image, which the host pulls by digest from its operator's registry
 * (`templateRegistry`), never building one.
 */
interface HostTemplateBase {
	/** The base image's name, such as `kantel/sandbox`: a repository path, with no registry, tag or digest. */
	readonly baseImage: string;
	/** Absent while the default base's channel has no published digest: the host's own sandbox image. */
	readonly baseDigest?: string;
}

/**
 * A template's custom image, built or pulled in a build microVM (`HOST_FEATURES.templateImages`). `scope` is the
 * template, its version and its rebuild (`<templateId>@<version>#<epoch>`): a rebuild builds or pulls it again.
 */
export type HostTemplateImage =
	| { readonly kind: "dockerfile"; readonly dockerfile: string; readonly scope: string }
	| { readonly kind: "image"; readonly ref: string; readonly scope: string };

/** How a sandbox made from a template boots, on `sandbox.create` (microVMs only). */
export interface HostTemplateBoot extends HostTemplateBase {
	/**
	 * Its custom image; a fresh boot boots the root filesystem `rootfsKey` names, which a build on the host made (a
	 * create never builds one).
	 */
	readonly image?: HostTemplateImage;
	/** The image's root filesystem on the host (`images/templates/<key>.ext4`); absent, the host works it out. */
	readonly rootfsKey?: string;
	/** Run as root in a sandbox booted fresh (no `snapshot`), once it has its identity. */
	readonly setup?: string;
	/**
	 * A template snapshot on that host (`template.build`'s `ref`) to restore, only when it was built with the create's
	 * vCPUs and memory (its `size`'s, or its custom shape's); absent, or built as another machine, the image boots fresh.
	 */
	readonly snapshot?: string;
}

/**
 * `template.build`: the base image booted once, its setup run as root, snapshotted as `snapshotId`. The host admits it
 * against its memory budget and free disk, refusing it (`capacity`) while its sandboxes and other builds leave too
 * little, and counts it in its reports' free memory and disk, naming it (`HostCapacity.builds`), until its machine has
 * gone.
 */
export interface HostTemplateBuild extends HostTemplateBase {
	readonly snapshotId: string;
	/** Its custom image, built in a build microVM under `egress` and the operator's registries; absent, the base. */
	readonly image?: HostTemplateImage;
	readonly setup?: string;
	readonly env?: { readonly [name: string]: string };
	readonly vcpus: number;
	readonly memoryMiB: number;
	/** The disk a create of the vCPUs and memory gets on the host: its named size's, or its custom shape's (`diskFor`). */
	readonly diskGiB: number;
	readonly keyHash: string;
	/** The build's way out while its setup runs: the template's grants. */
	readonly egress?: HostEgress;
	/** The account the template is of. */
	readonly owner?: string;
	/**
	 * Makes a custom image's build a copy of an entry built on another host (`HOST_FEATURES.templateImageCopies`), over
	 * only that entry's image: the root filesystem its build made (`HostTemplateBuilt.rootfsKey`) and the digest it named.
	 * Absent: a root filesystem no peer holds is built or pulled on the host.
	 */
	readonly copy?: HostTemplateCopy;
}

/** The image a copy of a custom image's template snapshot is over (`HostTemplateBuild.copy`). */
export interface HostTemplateCopy {
	readonly rootfsKey: string;
	readonly imageDigest: string;
}

/** `template.build`'s answer: `ref` names the snapshot on its host. */
export interface HostTemplateBuilt {
	readonly ref: string;
	/** The pulled base's image ID; for a custom image, its resolved digest (a reference's) or built image ID. */
	readonly imageDigest?: string;
	/** A custom image's root filesystem on the host, which a create's fresh boot names (`HostTemplateBoot.rootfsKey`). */
	readonly rootfsKey?: string;
	/** A custom image's provenance: its kind, and the Dockerfile's digest or the reference pulled. */
	readonly source?: "dockerfile" | "image";
	readonly dockerfileDigest?: string;
	readonly imageRef?: string;
	readonly sizeBytes: number;
	readonly timings?: { readonly [step: string]: number };
	/** What it was made on, as a snapshot's are (`HostSnapshot.cpu`, `runtime`); absent from a host from before. */
	readonly cpu?: HostCpuFingerprint;
	readonly runtime?: string;
}
