/** The service tests' set-up: the compute API over a stub backend, called as people its authenticator knows. */
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { afterEach } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import type { SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import type { ComputeStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

export const BASE_URL = "http://compute.test/v1";

/** People the injected authenticator knows, by bearer. */
export const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"ann-token": { userId: "usr_ann", name: "Ann", email: "ann@example.com" },
	"root-token": { userId: "usr_root", name: "Root", email: "root@example.com", superAdmin: true },
};

export const opened: ComputeApi[] = [];

/** A call no answer comes to until the test fails it. */
export function unanswered() {
	let reject: (error: Error) => void = () => {};
	const promise = new Promise<never>((_resolve, fail) => {
		reject = fail;
	});
	return { promise, reject };
}

afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
});

export function setup(
	backend: SandboxBackend = createStubBackend(),
	extra: Pick<
		Parameters<typeof createComputeApi>[0],
		| "sharedHosts"
		| "invites"
		| "limits"
		| "rates"
		| "mode"
		| "startHoldMs"
		| "startPollMs"
		| "store"
		| "deletePerson"
		| "deploymentAdmin"
		| "accountHosts"
		| "duties"
		| "now"
		| "fetch"
		| "githubRunners"
		| "stickyDisks"
		| "requireConfinedVms"
		| "snapshotExpiry"
		| "snapshotExpiryDelayMs"
		| "liveRelay"
	> = {},
) {
	const api = createComputeApi({
		fetch: async () => new Response(null, { status: 204 }),
		...extra,
		backend,
		authenticatePerson: async (request) => {
			const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
			return token === undefined ? undefined : PEOPLE[token];
		},
	});
	opened.push(api);
	const client = (token: string | undefined) =>
		createKantelClient({
			baseUrl: BASE_URL,
			...(token === undefined ? {} : { token }),
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
	return { api, client, tom: client("tom-token"), ann: client("ann-token"), root: client("root-token") };
}

/** The error a call failed with; fails the test when it succeeded. */
export async function failure(call: Promise<unknown>): Promise<KantelApiError> {
	try {
		await call;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected the call to fail");
}

/** `store`, for a gateway that goes at its `left`th call from when it is armed: nothing it asks from then on lands. */
export function going(store: ComputeStore) {
	const gateway = { left: Number.POSITIVE_INFINITY, gone: false };
	const wrap = (value: unknown): unknown => {
		if (typeof value === "function") {
			return async (...args: unknown[]) => {
				gateway.gone ||= gateway.left-- <= 0;
				if (gateway.gone) throw new Error("the gateway went");
				return value(...args);
			};
		}
		if (typeof value !== "object" || value === null) return value;
		return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, wrap(part)]));
	};
	return { gateway, store: wrap(store) as ComputeStore };
}
