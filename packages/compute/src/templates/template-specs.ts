/**
 * A template's spec as given: checked, with every default filled in, in one order. It needs the service's own checks of
 * a variable's name, a machine's resources and egress grants, and keeps nothing.
 */
import { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import {
	DEFAULT_TEMPLATE_BASE,
	DEFAULT_TEMPLATE_IMAGE,
	DEFAULT_TEMPLATE_RESOURCES,
	type TemplateSpec,
} from "./template-records.ts";

/** An egress grant as a body gives it. */
export interface GrantInput {
	readonly id?: string;
	readonly action: "allow" | "deny";
	readonly host: string;
	readonly methods?: readonly string[];
	readonly paths?: readonly string[];
}

/** A spec as a body gives it, before `normaliseSpec`. */
export interface SpecInput {
	readonly image?: Readonly<computeSchema.TemplateImage>;
	readonly base?: Readonly<computeSchema.TemplateBase>;
	readonly resources?: Readonly<computeSchema.TemplateResources>;
	readonly env?: { readonly [name: string]: string };
	readonly setup?: string;
	readonly network?: { readonly grants: readonly GrantInput[] };
}

/** The longest Dockerfile a template may give, as the API allows. */
const MAX_DOCKERFILE_LENGTH = 65_536;
/** An image reference a template may name (`TEMPLATE_IMAGE_REF_PATTERN`). */
const IMAGE_REF = new RegExp(computeSchema.TEMPLATE_IMAGE_REF_PATTERN);

export const copySpec = (spec: TemplateSpec): TemplateSpec => structuredClone(spec);

/** A spec as compared for a new version: its grants' IDs left out, which an edit that names none makes afresh. */
export const specKey = (spec: TemplateSpec): string =>
	JSON.stringify({
		...spec,
		network: { grants: (spec.network?.grants ?? []).map(({ id: _id, ...grant }) => grant) },
	});

/**
 * A template's image as given, checked: a Dockerfile that isn't blank and isn't too long, or an image reference of the
 * API's form (`TEMPLATE_IMAGE_REF_PATTERN`, which the route checks too), lower case where OCI requires it.
 */
export function normaliseImage(given: Readonly<computeSchema.TemplateImage>): computeSchema.TemplateImage {
	switch (given.kind) {
		case "kantel-base":
			return { kind: "kantel-base" };
		case "dockerfile": {
			if (given.dockerfile.trim() === "") throw new KantelError("invalid", "A template's Dockerfile is empty");
			if (given.dockerfile.length > MAX_DOCKERFILE_LENGTH) {
				throw new KantelError("invalid", `A template's Dockerfile is at most ${MAX_DOCKERFILE_LENGTH} characters`);
			}
			return { kind: "dockerfile", dockerfile: given.dockerfile };
		}
		case "image": {
			const ref = given.ref.trim();
			if (!IMAGE_REF.test(ref) || ref.length > 512) {
				throw new KantelError("invalid", `${JSON.stringify(given.ref)} isn't an image reference`);
			}
			return { kind: "image", ref };
		}
		default:
			throw new KantelError("invalid", "A template's image is kantel-base, a dockerfile or an image reference");
	}
}

export interface TemplateSpecsOptions {
	/** Checks grants as given, keeping their well-formed IDs and making the rest. */
	readonly normaliseGrants: (grants: readonly GrantInput[]) => computeSchema.EgressGrant[];
	/** Refuses a variable's name that isn't one, or is Kantel's own. */
	readonly checkVariableName: (name: string) => void;
	/** Refuses resources a microVM can't ask for (`checkShape`): a template's sandboxes ask for them. */
	readonly checkResources: (resources: computeSchema.TemplateResources) => void;
}

export interface TemplateSpecs {
	/** A spec as given, checked, with every default filled in, in one order. */
	normaliseSpec(input: SpecInput): TemplateSpec;
}

export function createTemplateSpecs(options: TemplateSpecsOptions): TemplateSpecs {
	/** A spec as given, checked, with every default filled in, in one order. */
	function normaliseSpec(input: SpecInput): TemplateSpec {
		const image = normaliseImage(input.image ?? DEFAULT_TEMPLATE_IMAGE);
		const given = input.base ?? DEFAULT_TEMPLATE_BASE;
		if ("digest" in given && "channel" in given) {
			throw new KantelError("invalid", "A template's base follows a channel or pins a digest, not both");
		}
		const base: computeSchema.TemplateBase =
			"digest" in given ? { image: given.image, digest: given.digest } : { image: given.image, channel: given.channel };
		const env: { [name: string]: string } = {};
		for (const [name, value] of Object.entries(input.env ?? {})) {
			options.checkVariableName(name);
			env[name] = value;
		}
		const resources = input.resources ?? DEFAULT_TEMPLATE_RESOURCES;
		options.checkResources(resources);
		return {
			image,
			base,
			resources: { vcpus: resources.vcpus, memoryMb: resources.memoryMb },
			env,
			...(input.setup === undefined || input.setup.trim() === "" ? {} : { setup: input.setup }),
			network: { grants: options.normaliseGrants(input.network?.grants ?? []) },
		};
	}

	return { normaliseSpec };
}
