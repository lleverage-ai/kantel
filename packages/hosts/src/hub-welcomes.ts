/**
 * Welcomes and mesh peers sent again to connected hosts, each read afresh and sent in turn, so an older one never lands
 * after a newer one.
 */
import { loggedAs } from "@kantel/contracts/failure-log";
import type { HostHub } from "./hub.ts";
import { type Connection, type HubConnections, send } from "./hub-connections.ts";
import type { HostMeshPeer, HostWelcome } from "./protocol.ts";

export interface HubWelcomesOptions {
	/**
	 * The host's welcome as its record says now. Given, `rewelcome` sends this, read afresh (one read at a time per
	 * connection, each after the last was sent), not the welcome it was handed, which may be older; and settings changed
	 * while a hello is being answered are read again once it is welcomed.
	 */
	welcomeNow?(hostId: string): Promise<HostWelcome>;
	/**
	 * The host's mesh peers as its pool has them now (`HOST_FEATURES.mesh`): what `remesh` sends as `mesh.peers`, read
	 * afresh in turn with the welcomes, so an older list never lands after a newer one. Undefined sends nothing (a host
	 * without the mesh); an empty list is no peers (its pool's sync is off).
	 */
	meshPeersNow?(hostId: string): Promise<readonly HostMeshPeer[] | undefined>;
}

export interface HubWelcomes extends Pick<HostHub, "remesh" | "rewelcome"> {
	/**
	 * Sends the host its welcome as its record says now (`welcomeNow`), one read at a time per connection, each after
	 * the last was sent: the last sent was read after the last change that asked for it.
	 */
	refresh(connection: Connection): void;
}

export function createHubWelcomes(options: HubWelcomesOptions, { held }: Pick<HubConnections, "held">): HubWelcomes {
	const refresh = (connection: Connection) => {
		const read = options.welcomeNow;
		if (read === undefined) return;
		connection.rewelcoming = (connection.rewelcoming ?? Promise.resolve()).then(async () => {
			if (connection.closed) return;
			try {
				const welcome = await read(connection.hostId);
				send(connection, { type: "welcome", welcome });
			} catch (error) {
				loggedAs("sending a host its settings again", connection.hostId)(error);
				// A host revoked meanwhile is disconnected by its revoke.
			}
		});
	};

	/**
	 * Sends the host its mesh peers as they are now (`meshPeersNow`), in turn with its welcomes: the list sent last was
	 * read after the last change that asked for one.
	 */
	const sendPeers = (connection: Connection) => {
		const read = options.meshPeersNow;
		if (read === undefined) return;
		connection.rewelcoming = (connection.rewelcoming ?? Promise.resolve()).then(async () => {
			if (connection.closed) return;
			try {
				const peers = await read(connection.hostId);
				if (peers !== undefined) send(connection, { type: "mesh.peers", peers });
			} catch (error) {
				loggedAs("sending a host its settings again", connection.hostId)(error);
				// A host revoked meanwhile is disconnected by its revoke.
			}
		});
	};

	return {
		refresh,
		rewelcome(hostId, welcome) {
			const connection = held.get(hostId);
			if (connection === undefined || connection.closed) return;
			// Mid-hello it waits for the welcome, not dropped: the hello's own may be older.
			const read = options.welcomeNow !== undefined;
			if (!connection.welcomed) connection.later = read ? true : welcome;
			else if (read) refresh(connection);
			else send(connection, { type: "welcome", welcome });
		},
		remesh(hostId) {
			const connection = held.get(hostId);
			if (connection === undefined || connection.closed) return;
			// Mid-hello, the welcome read again once it is sent carries the peers as they are then.
			if (!connection.welcomed) {
				if (options.welcomeNow !== undefined) connection.later = true;
				return;
			}
			sendPeers(connection);
		},
	};
}
