/** What the compute routes' descriptions and errors share. */
export const scope = (needed: string) => `A key needs \`${needed}\`.`;

export const SUPER_ADMIN = "A deployment super-admin only (a key needs `hosts:admin`).";

export const describe = (...parts: string[]) => parts.join(" ");

export const readErrors = ["invalid", "forbidden", "not_found"] as const;

export const changeErrors = ["invalid", "forbidden", "not_found", "conflict"] as const;

export const lifecycleErrors = [
	"invalid",
	"forbidden",
	"not_found",
	"conflict",
	"not_supported",
	"unavailable",
] as const;

/** What the image patching routes say of their switch. */
export const IMAGE_PATCHING =
	"Experimental: `not_supported` unless the deployment has turned image patching on (`KANTEL_IMAGE_PATCHING`).";

export const MOUNTS =
	"Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`).";

export const POOL_MOVE =
	"A host is moved between pools with `pool` on a host's change, once it is drained and has no sandboxes.";
