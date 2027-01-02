/** Which connection each host is on here, and this replica's claim on the host for it (`cluster.ts`). */
import type { HostCluster } from "./cluster.ts";
import { shortId } from "./ids.ts";

/** One connection of a host here, by its claim on the host among replicas. */
export interface HostLink {
	/** Its name on the host's record (`HostRecord.connection`), once its hello is taken. */
	readonly connection: string;
	/** Settles once its hello is taken, or refused (false): what the host says after it is judged only then. */
	readonly taken: Promise<boolean>;
	settle(taken: boolean): void;
	claimed: boolean;
	claim: Promise<number | undefined>;
}

export function createHostLinks({
	cluster,
	report,
}: {
	readonly cluster?: HostCluster;
	readonly report: (work: Promise<unknown>) => void;
}) {
	/**
	 * The connection each host is on here, or was last: from its hello, and with its claim on the host (`cluster.claim`),
	 * made in the order the connections came. `claimed` once it has that.
	 */
	const links = new Map<string, HostLink>();
	const linked = (hostId: string): HostLink => {
		const before = links.get(hostId);
		let settle: (taken: boolean) => void = () => undefined;
		const taken = new Promise<boolean>((resolve) => {
			settle = resolve;
		});
		const link: HostLink = {
			connection: shortId("con"),
			taken,
			settle,
			claimed: false,
			claim: Promise.resolve(undefined),
		};
		links.set(hostId, link);
		// What an earlier one said, its own hello still being taken, this one's hello says over again.
		before?.settle(false);
		if (cluster !== undefined) {
			link.claim = Promise.resolve(before?.claim)
				.catch(() => undefined)
				.then(() => cluster.claim(hostId));
		}
		link.claim.then(
			() => {
				link.claimed = true;
			},
			() => undefined,
		);
		return link;
	};
	/** A connection's claim as it is now: the cluster may have had to make it again. */
	const claimOf = (hostId: string, link: HostLink) =>
		link.claimed && links.get(hostId) === link ? cluster?.claimOf(hostId) : link.claim;
	/**
	 * Whether `link`, the connection a host is on here now unless given, is still its last, whenever the answer is called:
	 * no other has been taken since, here or on another replica, though this one may have ended (what it said before it did
	 * still counts). Kept by counting connections, never by comparing clocks.
	 */
	const stillHolds = (hostId: string, link = links.get(hostId)): (() => Promise<boolean>) => {
		const claim = link === undefined ? undefined : claimOf(hostId, link);
		return async () =>
			links.get(hostId) === link && (cluster === undefined || (await cluster.holds(hostId, await claim)));
	};
	/** A host's connection ended: its claim is let go. */
	const unlinked = (hostId: string): void => {
		const link = links.get(hostId);
		if (cluster !== undefined && link !== undefined) {
			const claim = claimOf(hostId, link);
			if (claim instanceof Promise) report(claim.then((made) => cluster.release(hostId, made)));
			else cluster.release(hostId, claim);
		}
	};

	/** The connection a host is on here, or was last. */
	const linkOf = (hostId: string): HostLink | undefined => links.get(hostId);

	return { linked, linkOf, stillHolds, unlinked };
}
