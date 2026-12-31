/** A host's record as its own reports make it: those checked, and what it says it can do (`HOST_FEATURES`). */
import { storedCapacity, storedFacts } from "./facts.ts";
import { HOST_FEATURES } from "./protocol.ts";
import type { HostRecord } from "./store.ts";

/** Whether a host reports enforcing egress grants and protected variables. */
export const enforcesPolicy = (host: HostRecord): boolean =>
	storedFacts(host.facts)?.features?.includes(HOST_FEATURES.egressPolicy) === true;

/** Whether a host reports supporting host-side Git signing. */
export const supportsGitSigning = (host: HostRecord): boolean =>
	storedFacts(host.facts)?.features?.includes(HOST_FEATURES.gitSigning) === true;

/** Whether a host fetches upstreams' credentials itself, rather than being sent them. */
export const fetchesUpstream = (host: HostRecord): boolean =>
	storedFacts(host.facts)?.features?.includes(HOST_FEATURES.upstreamFetch) === true;

/** Whether a host reports templates (`HOST_FEATURES.templates`): only such a host is sent a build or a template create. */
export const runsTemplates = (host: HostRecord): boolean =>
	storedFacts(host.facts)?.features?.includes(HOST_FEATURES.templates) === true;
/**
 * Whether a host builds templates' custom images in a build microVM (`HOST_FEATURES.templateImages`, beside
 * `templates`): only such a host is sent a custom image's build or create.
 */
export const buildsTemplateImages = (host: HostRecord): boolean =>
	runsTemplates(host) && storedFacts(host.facts)?.features?.includes(HOST_FEATURES.templateImages) === true;

/** A stored host with its reports checked: one that isn't shaped as a report counts as none, so it can't break placement. */
export const sane = (host: HostRecord): HostRecord => {
	const { facts: _facts, capacity: _capacity, ...rest } = host;
	const facts = storedFacts(host.facts);
	const capacity = storedCapacity(host.capacity);
	return {
		...rest,
		...(facts === undefined ? {} : { facts }),
		...(capacity === undefined ? {} : { capacity }),
	};
};
