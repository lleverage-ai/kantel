/**
 * What sandboxes may reach, and the Git signing done for them on their hosts: worked out from the account's proxy
 * settings, their environments and their own grants (`egressFor`), numbered as it changes, sent to each sandbox's host
 * until the host has it, and what the hosts then report. A sandbox whose host can't enforce it is stopped.
 *
 * Put together here from its parts: what a sandbox has (`egress-resolution.ts`), whether its host can enforce it
 * (`egress-enforcement.ts`), changes sent to the hosts (`egress-delivery.ts`), the secrets hosts ask for
 * (`egress-values.ts`), and what they report (`egress-reports.ts`). The proxy settings they read are `readProxy`'s, which
 * may change a record it reads: that is what `changing` is for (`upstream-credentials.ts`).
 */
import { createEgressDelivery, type EgressDelivery, type EgressDeliveryOptions } from "./egress-delivery.ts";
import {
	createEgressEnforcement,
	type EgressEnforcement,
	type EgressEnforcementOptions,
} from "./egress-enforcement.ts";
import { createEgressReports, type EgressReports, type EgressReportsOptions } from "./egress-reports.ts";
import { createEgressResolver, type EgressResolver, type EgressResolverOptions } from "./egress-resolution.ts";
import { createEgressValues, type EgressValues, type EgressValuesOptions } from "./egress-values.ts";
import { createProxyReader, type ProxyReaderOptions, type ReadProxy } from "./upstream-credentials.ts";

/** What its parts need besides each other. */
export type EgressOptions = ProxyReaderOptions &
	Omit<EgressResolverOptions, "readProxy"> &
	EgressEnforcementOptions &
	Omit<EgressDeliveryOptions, "enforcement" | "resolver"> &
	Omit<EgressValuesOptions, "readProxy" | "resolver"> &
	Omit<EgressReportsOptions, "resolver">;

export interface Egress extends EgressResolver, EgressEnforcement, EgressDelivery, EgressValues, EgressReports {
	readonly readProxy: ReadProxy;
}

export function createEgress(options: EgressOptions): Egress {
	const readProxy = createProxyReader(options);
	const resolver = createEgressResolver({ ...options, readProxy });
	const enforcement = createEgressEnforcement(options);
	return {
		readProxy,
		...resolver,
		...enforcement,
		...createEgressDelivery({ ...options, resolver, enforcement }),
		...createEgressValues({ ...options, readProxy, resolver }),
		...createEgressReports({ ...options, resolver }),
	};
}
