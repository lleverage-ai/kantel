/**
 * `KantelHostLink`: a Durable Object that holds one host's WebSocket and carries what passes between clients and the
 * ports of that host's sandboxes, so neither goes with the stack object nor slows it (`HOST-OBJECTS.md`). Used only with
 * KANTEL_HOST_OBJECTS; without it no object is ever made.
 *
 * It decides nothing and stores nothing. The Worker hands it a request the stack has let in, saying what for
 * (`HostWay`); what the host says and asks goes to the stack, over the seat it takes there (`@kantel/hosts/link-holder`);
 * and a client's session is asked about there for as long as it is open, as the stack asks itself.
 *
 * Its socket isn't hibernated: a host says something every few seconds, so it would never be idle long enough.
 */
import { DurableObject } from "cloudflare:workers";
import { withKantelEnv } from "@kantel/contracts/env";
import type { Attach } from "@kantel/hosts/held-link";
import { createLinkHolder, type LinkHolder } from "@kantel/hosts/link-holder";
import { passPort } from "@kantel/hosts/ports";
import { createRelayAccess } from "@kantel/hosts/relay-access";
import { withDeclaredLength } from "./declared-length.ts";
import type { HostWay, StillOpen } from "./host-ways.ts";
import { createPortServing } from "./port-serving.ts";
import { createRelays, type Relays, socketTargetOf } from "./relays.ts";
import { namedObject, STACK_NAME, tryAgain, wayOf } from "./route.ts";
import { hostConnection, rawTunnel, relaySocket } from "./sockets.ts";
import type { Env, KantelStackBase } from "./stack-object.ts";

type Stack = Pick<KantelStackBase, "attachHost" | "stillOpen" | "portNotRunning">;
type Page = Extract<HostWay, { readonly to: "page" }>;

interface Serving {
	readonly holder: LinkHolder;
	readonly relays: Relays;
	page(way: Page, request: Request): Promise<Response>;
}

export class KantelHostLink extends DurableObject<Env> {
	#serving: Serving | undefined;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, withKantelEnv(env));
	}

	/** The stack, got afresh each time: a stub is no use once the object it named was reset. */
	#stack(): Stack {
		return namedObject(this.env.STACK, STACK_NAME, this.env) as unknown as Stack;
	}

	/** This object is named by the host's ID, so it is only ever the one host's. */
	#serve(hostId: string): Serving {
		if (this.#serving !== undefined) return this.#serving;
		const attach: Attach = (hello, link) => this.#stack().attachHost(hostId, hello, link);
		const holder = createLinkHolder({ hostId, attach });
		const ask = asOne((questions) => this.#stack().stillOpen(questions));
		const access = createRelayAccess({
			stillAllowed: (grantee, sandboxId) => ask({ sandboxId, ...(grantee === undefined ? {} : { grantee }) }),
			stillExposed: (exposure) => ask({ exposure }),
		});
		const openPort: LinkHolder["openPort"] = (...port) => holder.openPort(...port);
		const notRunning = (sandboxId: string) => this.#stack().portNotRunning(sandboxId);
		/** The pages under way, by the request passed on: `createPortServing` bounds them all together. */
		const pages = createPortServing<Page>(
			{
				fetch: (request, client, way) => {
					client?.admitted?.(way.passage.sandboxId);
					return passPort(way.passage, request, {
						openPort: (sandboxId, port, sink) => openPort(sandboxId, port, sink, way.sent),
						notRunning,
						scheme: "https",
						address: client?.address,
					});
				},
			},
			async (_, way) => way.accountId,
		);
		this.#serving = {
			holder,
			relays: createRelays({ openPort, access, notRunning }),
			page: (way, request) => pages(request, way),
		};
		return this.#serving;
	}

	override async fetch(incoming: Request): Promise<Response> {
		const { way, request } = wayOf<HostWay>(incoming);
		if (way === undefined) return tryAgain("1");
		const { holder, relays, page } = this.#serve(way.hostId);
		const sent = way.sent === undefined ? {} : { sent: way.sent };
		switch (way.to) {
			case "connect":
				return hostConnection(request, async (socket) => holder.accept(socket));
			case "tunnel":
				return rawTunnel(request, (client) => relays.tunnel({ ...way.target, ...sent }, client));
			case "socket":
				return relaySocket(request, (client, offered) =>
					relays.relay({ ...socketTargetOf(way.target, request), ...sent }, client, offered),
				);
			case "page":
				return withDeclaredLength(await page(way, request));
			default:
				// A way of another version's.
				return tryAgain("1");
		}
	}
}

/** Asks what is asked in one turn as one: every session open here is asked about at once, every two seconds. */
function asOne(
	ask: (questions: readonly StillOpen[]) => Promise<boolean[]>,
): (question: StillOpen) => Promise<boolean> {
	let questions: StillOpen[] = [];
	let answers: Promise<boolean[]> | undefined;
	return async (question) => {
		const at = questions.push(question) - 1;
		answers ??= Promise.resolve().then(() => {
			const asked = questions;
			questions = [];
			answers = undefined;
			return ask(asked);
		});
		return (await answers)[at] === true;
	};
}
