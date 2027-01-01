/**
 * The ground every other part stands on: the store as all of them have it, sandboxes' records and the claims on them,
 * work in the background, when to wake, and what the deployment's options come to where several parts ask.
 *
 * Needs the options alone, and is made first. No part may write through `options.store`: `base.store` is the one whose
 * writes the live feed, the wakes and the runner broker hear of.
 */
import { KantelError } from "@kantel/contracts";
import { createActivity } from "../activity.ts";
import { createSandboxClaims } from "../claims.ts";
import { createExpiry } from "../expiry.ts";
import { createIdempotency } from "../idempotency.ts";
import { createLiveFeed } from "../live.ts";
import { createMakers } from "../makers.ts";
import { START_POLL_MS } from "../not-running.ts";
import { createSandboxRecords } from "../sandbox-records.ts";
import type { Sealer } from "../secrets.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import { createImagePatching } from "../templates/image-patching.ts";
import type { RateTable } from "../usage/usage.ts";
import { createWakes } from "../wakes.ts";
import { createWatchedStore } from "../watched-store.ts";
import { createGatewayWork } from "../work.ts";

/** A placeholder until real pricing exists: rough figures so the console has something to show. */
export const PLACEHOLDER_RATES: RateTable = {
	currency: "USD",
	microvmPerVcpuHour: 0.0075,
	microvmPerGbHour: 0.00125,
	isolatePerGbHour: 0.02,
};

/**
 * What a user is told when the deployment has no secrets key (`ComputeApiOptions.secretsKey`) and a persistent store:
 * nothing they can do about it, so no operator advice. The gateways log that (`secretsKeyMissing`), and the caller says
 * it up front (`Caller.protectedValues`).
 */
export const PROTECTED_VALUES_UNSUPPORTED =
	"This deployment doesn't support protected variables or secret files; plain variables still work";

export type Ground = ReturnType<typeof createGround>;

export function createGround(options: ComputeServiceOptions) {
	const { backend, now, sealer } = options;
	const live = createLiveFeed({
		now,
		...(options.liveRelay === undefined ? {} : { relay: options.liveRelay }),
	});
	// Whoever changes a sandbox, its watchers, the deployment's wakes and the runner broker hear of it (`watched-store.ts`).
	const watched = createWatchedStore({ store: options.store, now, live });
	const { store } = watched;

	const limits = options.limits ?? {};
	const records = createSandboxRecords({
		store,
		now,
		...(limits.concurrentSandboxes === undefined ? {} : { activeLimit: limits.concurrentSandboxes }),
	});
	const claims = createSandboxClaims({ now, records });
	const rates = options.rates ?? PLACEHOLDER_RATES;
	const apiBasePath = (options.apiBasePath ?? "/v1").replace(/\/+$/, "");
	const startPollMs = options.startPollMs ?? START_POLL_MS;
	// Kantel's base images, and how far behind them a recorded base is (`image-patching.ts`).
	const imagePatching = createImagePatching({
		store,
		now,
		...(options.baseImages === undefined ? {} : { baseImages: options.baseImages }),
	});
	const requireSealer = (): Sealer => {
		if (sealer === undefined) throw new KantelError("not_supported", PROTECTED_VALUES_UNSUPPORTED);
		return sealer;
	};

	const work = createGatewayWork({ now });
	/** What most parts are made with: each one's options say which of it it uses. */
	const base = { store, backend, now, work };

	const { once } = createIdempotency({
		store,
		now,
		...(sealer === undefined ? {} : { sealer }),
		requireSealer,
	});
	const expiry = createExpiry({ store, now, work });

	const activity = createActivity({ store, now, work });

	// When the deployment is next to wake (`wakes.ts`).
	const wakes = createWakes({
		...(options.wakeAt === undefined ? {} : { wakeAt: options.wakeAt }),
		backend,
		now,
		sandboxes: watched,
		activity,
	});

	const makers = createMakers({ store });

	return {
		base,
		live,
		watched,
		records,
		claims,
		once,
		requireSealer,
		limits,
		rates,
		apiBasePath,
		startPollMs,
		imagePatching,
		expiry,
		activity,
		wakes,
		makers,
	};
}
