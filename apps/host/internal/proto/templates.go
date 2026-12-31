package proto

// FeatureTemplateBuild: the host can build templates (template.build) now: it runs the microVM tier, and Docker is
// installed on it and its daemon answers. Without it, template.build answers ErrUnsupported; restoring or booting a
// template already built doesn't need it.
const FeatureTemplateBuild = "template-build"

// FeatureTemplateImageBuild: the host builds templates' custom images (a Dockerfile, or an image reference) in a build
// microVM whose only network is the sandbox egress proxy, and boots them through Kantel's initramfs (the injected
// guest agent). Reported only when its settings switch the builder on (templateBuilder) and it injects the agent. A
// host without it is never sent a TemplateImage, in a build or a boot.
const FeatureTemplateImageBuild = "template-image-build"

// Template image kinds besides a Kantel base (the default, which has no TemplateImage).
const (
	TemplateImageDockerfile = "dockerfile"
	TemplateImageRef        = "image"
)

// TemplateImage is a template's custom image: a Dockerfile built with no build context, or an image reference pulled,
// in a build microVM. Scope names the build the image belongs to (the template, its version and its rebuild), so a
// rebuild builds or pulls it again, and no other account's or template's build shares it.
type TemplateImage struct {
	Kind       string `json:"kind"`
	Dockerfile string `json:"dockerfile,omitempty"`
	Ref        string `json:"ref,omitempty"`
	Scope      string `json:"scope"`
}

// TemplateBoot is how a sandbox made from a template boots.
type TemplateBoot struct {
	// RootfsKey names the image's root filesystem (images/templates/<key>.ext4); empty, it is worked out from the base
	// image and its digest, as a template.build does.
	RootfsKey string `json:"rootfsKey,omitempty"`
	// BaseImage and BaseDigest are the template's Kantel base: an image name such as kantel/sandbox (no registry, tag
	// or digest) and the digest the host pulls it by from its templateRegistry. With no digest (the default base, while
	// its channel has none published), the template is the host's own sandbox image.
	BaseImage  string `json:"baseImage"`
	BaseDigest string `json:"baseDigest,omitempty"`
	// Image is the template's custom image (FeatureTemplateImageBuild); nil for a Kantel base. A fresh boot of one
	// boots the root filesystem RootfsKey names, which a build on this host made; it is never built in a create.
	Image *TemplateImage `json:"image,omitempty"`
	// Setup is run as root in a sandbox that boots fresh (no Snapshot), once it has its identity.
	Setup string `json:"setup,omitempty"`
	// Snapshot is a template snapshot on this host (a template.build's Ref) to restore; empty: boot fresh. It is
	// restored only when it was built with the create's vCPUs and memory (its Size's, or its custom shape's); else the
	// template boots fresh.
	Snapshot string `json:"snapshot,omitempty"`
}

// TemplateBuildParams is template.build: take the image's root filesystem (the host's own image, or the base pulled by
// its digest and made into one, or that from the cache), boot it once as the machine asked (the named size with those
// vCPUs, memory and disk, else that custom shape), run Setup as root, and snapshot it as
// template-snapshots/<SnapshotID>. The host refuses it (ErrCapacity) while its budget hasn't the machine's memory and
// disk left beside its sandboxes and other builds, and counts it as used, naming it in Capacity.Builds, until its
// machine has gone; a machine beyond its custom shapes' limits is ErrInvalid. A base with a digest
// is ErrUnsupported on a host with no templateRegistry, and a bad base image name or digest ErrInvalid.
type TemplateBuildParams struct {
	SnapshotID string `json:"snapshotId"`
	// BaseImage and BaseDigest are the template's Kantel base, as TemplateBoot's.
	BaseImage  string `json:"baseImage"`
	BaseDigest string `json:"baseDigest,omitempty"`
	// Image is the template's custom image (FeatureTemplateImageBuild): built or pulled in a build microVM, under
	// Egress with the operator's registries, then booted as the snapshot's root filesystem. Nil: the Kantel base.
	Image     *TemplateImage    `json:"image,omitempty"`
	Setup     string            `json:"setup,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	VCPUs     int               `json:"vcpus"`
	MemoryMiB int               `json:"memoryMiB"`
	// DiskGiB is the snapshot's disk: that of the named size with these vCPUs and memory, else the custom shape's
	// (the control plane's diskFor), so a create of the same shape gets the same disk.
	DiskGiB int    `json:"diskGiB"`
	KeyHash string `json:"keyHash"`
	// Egress is the build's way out while its setup runs (the template's grants); nil is the host's default.
	Egress *Egress `json:"egress,omitempty"`
	// Owner is the account the template is of, which the egress proxy names the build's requests after.
	Owner string `json:"owner,omitempty"`
	// Copy makes a custom image's build a copy of an entry built on another host (FeatureTemplateImageCopies), over
	// only that entry's image. Nil: a root filesystem no peer holds is built or pulled here.
	Copy *TemplateCopy `json:"copy,omitempty"`
}

// TemplateCopy is the image a copy of a custom image's template snapshot is over: the root filesystem the entry's
// build made (its TemplateBuildResult.RootfsKey) and the image digest that build named (ImageDigest).
type TemplateCopy struct {
	RootfsKey   string `json:"rootfsKey"`
	ImageDigest string `json:"imageDigest"`
}

// TemplateBuildResult is template.build's answer. Ref names the snapshot on this host (its ID).
type TemplateBuildResult struct {
	Ref string `json:"ref"`
	// ImageDigest is the pulled base's image ID, as Docker answers it; empty for the host's own image. For a custom
	// image, the digest the build microVM reported: an image reference's resolved digest, a Dockerfile's built image ID.
	ImageDigest string `json:"imageDigest,omitempty"`
	// RootfsKey names a custom image's root filesystem on this host (images/templates/<key>.ext4), which a create's
	// fresh boot of the template names (TemplateBoot.RootfsKey). Empty for a Kantel base.
	RootfsKey string `json:"rootfsKey,omitempty"`
	// Source is the custom image's kind, and DockerfileDigest (sha256: of the Dockerfile built) or ImageRef (the
	// reference pulled) what it was: the build's provenance. Empty for a Kantel base.
	Source           string             `json:"source,omitempty"`
	DockerfileDigest string             `json:"dockerfileDigest,omitempty"`
	ImageRef         string             `json:"imageRef,omitempty"`
	SizeBytes        int64              `json:"sizeBytes"`
	Timings          map[string]float64 `json:"timings,omitempty"`
	// CPU and Runtime are what the template snapshot was made on, as SnapshotInfo's are; absent from a host from before
	// they were kept.
	CPU     *CPUFingerprint `json:"cpu,omitempty"`
	Runtime string          `json:"runtime,omitempty"`
}

// TemplateDeleteParams is template.delete: the template snapshot's directory goes; nothing else does.
type TemplateDeleteParams struct {
	SnapshotID string `json:"snapshotId"`
}
