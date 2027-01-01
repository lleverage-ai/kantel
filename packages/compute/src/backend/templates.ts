/**
 * Templates: what a sandbox made from one boots, and the builds of their snapshots.
 */

import type { BackendEgress } from "./egress.ts";
import type { BackendShape } from "./hosts.ts";
import type { SnapshotMadeOn } from "./snapshots.ts";

/**
 * A template's custom image as a backend builds it (`TemplateBuildSpec.image`) or boots it (`SandboxTemplateBoot.image`):
 * a Dockerfile, or an image reference, built or pulled only in an isolated build microVM whose sole way out is the
 * sandbox egress proxy, never on a host's Docker. `scope` is the template, its version and its rebuild
 * (`<templateId>@<version>#<epoch>`): a rebuild builds or pulls it again.
 */
export type BackendTemplateImage =
	| { readonly kind: "dockerfile"; readonly dockerfile: string; readonly scope: string }
	| { readonly kind: "image"; readonly ref: string; readonly scope: string };

/**
 * How a sandbox made from a template boots, as its spec's `shape` either way: a snapshot is picked only when it was
 * built with those vCPUs and memory, so a restore and a fresh boot get the same machine.
 */
export interface SandboxTemplateBoot {
	/**
	 * Its custom image, which only a host that built it boots: a fresh boot boots the root filesystem `rootfsKey` names on
	 * its host, which a build there made (`BuiltTemplate.rootfsKey`), and never builds one. The spec's eligible hosts are
	 * only hosts holding it.
	 */
	readonly image?: BackendTemplateImage;
	readonly rootfsKey?: string;
	/** The custom image's digest (`BuiltTemplate.imageDigest`): what the sandbox records it boots. */
	readonly imageDigest?: string;
	/** The base image's name, such as `kantel/sandbox`, which a host pulls from its operator's registry by digest. */
	readonly baseImage: string;
	/** Empty while the default base's channel has no published digest: each host's own sandbox image. */
	readonly baseDigest: string;
	readonly setup?: string;
	/**
	 * A template snapshot's `ref` (`BuiltTemplate.ref`) to start from, on the host that built it, which must be one of
	 * the spec's eligible hosts. Absent: a fresh boot, which boots the template's base image and runs its setup in the
	 * new machine. A backend that no longer holds the snapshot boots fresh too, and one whose host has no room for the
	 * machine boots it fresh on another eligible host, either way saying so (`Placement.bootedFresh`): the snapshot only
	 * speeds a create up.
	 */
	readonly snapshot?: string;
	/**
	 * Every host that holds a copy of `snapshot` that restores there (its own build's, or one fetched from a peer: the
	 * catalogue's `template` holders), each one of the spec's eligible hosts; the host in `snapshot`'s ref among them
	 * when it is one. A backend starts the sandbox from the snapshot on whichever of them it places it on. Absent: only
	 * `snapshot`'s host. Never kept for a retry (`StoredSandbox.templateBoot`), which boots fresh.
	 */
	readonly snapshotHosts?: readonly string[];
	/**
	 * Per-host template snapshot refs (`BuiltTemplate.ref`) when a pool spans multiple runtimes (for example during a
	 * rolling kernel or host-image update). Present only when more than one distinct snapshot ref covers `snapshotHosts`;
	 * a backend uses the chosen host's ref instead of `snapshot`. Never kept for a retry (`StoredSandbox.templateBoot`).
	 */
	readonly hostSnapshots?: Readonly<Record<string, string>>;
	/**
	 * Per-host resolved image provenance (`templateBootImage(entry.builtFrom)`) matching `hostSnapshots` for base-image
	 * templates, so restoring a secondary snapshot records that snapshot's own base digest even if the template is retired
	 * before settlement. Never kept for a retry (`StoredSandbox.templateBoot`).
	 */
	readonly hostSnapshotImages?: Readonly<Record<string, string>>;
}

/** A host's runtime, which a template snapshot is only good for: the guest kernel and Firecracker it runs. */
export interface TemplateRuntime {
	readonly hostId: string;
	readonly kernel: string;
	readonly firecracker: string;
	/** It builds templates' custom images, in a build microVM; only such a host is given one to build or boot. */
	readonly customImages?: boolean;
}

/** A template snapshot to build: the template's base image booted once, its setup run, then snapshotted. */
export interface TemplateBuildSpec {
	/** The template snapshot's ID, `tsn_…`, which names its bytes on the host. */
	readonly snapshotId: string;
	readonly accountId: string;
	readonly templateId: string;
	readonly version: number;
	/** As `SandboxTemplateBoot.baseImage`. */
	readonly baseImage: string;
	/** As `SandboxTemplateBoot.baseDigest`. */
	readonly baseDigest: string;
	/**
	 * The template's vCPUs and memory to build it as, which its sandboxes ask for too: its host gives the disk it would
	 * give a create of that shape, so a restore of it is the machine a fresh boot would be.
	 */
	readonly shape: BackendShape;
	readonly env: { readonly [name: string]: string };
	readonly setup?: string;
	/**
	 * Its custom image, built or pulled in a build microVM under `egress` (and the registries the host's operator allows)
	 * before the boot; absent, the base. Only a runtime with `customImages` is given one.
	 */
	readonly image?: BackendTemplateImage;
	/** The template's grants (and the account's proxy settings), for the build's boot, and a custom image's build. */
	readonly egress?: BackendEgress;
	readonly keyHash: string;
	/** The host to build on: the one whose runtime the key names. */
	readonly hostId: string;
	/**
	 * A custom image's build that is a copy of an entry built on another host: over only that entry's image, its root
	 * filesystem (`rootfsKey`, fetched from a host that holds it) and the digest its build named, never built or pulled
	 * again. Only a host that keeps a copy to it (`template-image-copies`) is given one.
	 */
	readonly copy?: { readonly rootfsKey: string; readonly imageDigest: string };
}

/**
 * A template snapshot's bytes to delete: by `ref` once its build answered, else by its ID on the host it was built on,
 * which may have made them although its build's answer never came (it timed out, say).
 */
export interface TemplateSnapshotBytes {
	readonly snapshotId: string;
	readonly hostId: string;
	readonly ref?: string;
}

/** A template snapshot built: its opaque reference, the host holding it, its size, and what it was made on. */
export interface BuiltTemplate extends SnapshotMadeOn {
	readonly ref: string;
	readonly hostId: string;
	/** The image booted: a pulled base's ID, or a custom image's digest (a reference's resolved one, a build's image ID). */
	readonly imageDigest?: string;
	readonly sizeBytes: number;
	/** A custom image's root filesystem on its host, which a fresh boot there names (`SandboxTemplateBoot.rootfsKey`). */
	readonly rootfsKey?: string;
}
