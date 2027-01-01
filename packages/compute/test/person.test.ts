// The sign-in both gateways hand the compute API: a credential that isn't valid is 401, one that may not act here 403,
// and sign-in that can't be asked now 503, as a console forgets its session on a 401 alone.
import { authenticationError, KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type PersonSignInOptions, personSignedIn, SIGN_IN_UNAVAILABLE } from "../src/accounts/person.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

const opened: ComputeApi[] = [];
afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
});

/** Ada, an admin of the deployment, signed in, until a test makes one of these fail. */
function setup(over: Partial<PersonSignInOptions> = {}) {
	const store = createMemoryStore();
	const logged: unknown[] = [];
	const parts: PersonSignInOptions = {
		authenticator: {
			authenticate: async () => ({
				method: "harbour_session",
				actor: { kind: "human", userId: "usr_ada" },
				organisationId: "org_1",
			}),
		},
		identity: { authorize: async () => undefined },
		sessionOf: async () => undefined,
		onUnavailable: (error) => void logged.push(error),
		...over,
	};
	const api = createComputeApi({
		store,
		backend: createStubBackend(),
		authenticatePerson: (request) => personSignedIn(request, parts),
	});
	opened.push(api);
	const whoami = async () => {
		const response = await api.fetch(
			new Request("http://compute.test/v1/whoami", { headers: { authorization: "Bearer session" } }),
		);
		return { status: response?.status, body: (await response?.json()) as Record<string, unknown> };
	};
	return { store, logged, whoami };
}
const failing = (error: unknown) => ({ authenticator: { authenticate: () => Promise.reject(error) } });

describe("a person's sign-in", () => {
	it.each([
		["no credential", authenticationError("missing", "none"), 401, "unauthenticated"],
		["a credential that isn't valid", authenticationError("invalid", "bad"), 401, "unauthenticated"],
		["an organisation that isn't theirs", authenticationError("organisation", "not yours"), 403, "forbidden"],
		["a provider that is away", new KantelError("unavailable", "The keys could not be loaded"), 503, "unavailable"],
		["a directory that is down", new Error("connect ECONNREFUSED 10.0.0.1"), 503, "unavailable"],
	])("answers %s apart", async (_what, error, status, code) => {
		const { whoami, logged } = setup(failing(error));
		const answer = await whoami();
		expect(answer).toMatchObject({ status, body: { error: { code } } });
		// An outage is the operator's to read about; the caller is told only that there is one.
		expect(logged).toEqual(status === 503 ? [error] : []);
		if (status === 503) expect(answer.body).toEqual({ error: { code, message: SIGN_IN_UNAVAILABLE } });
	});

	it("doesn't take a directory that is down for someone who isn't an admin, nor write them down as one", async () => {
		let down = false;
		const { whoami, store } = setup({
			identity: { authorize: () => (down ? Promise.reject(new Error("the database is away")) : Promise.resolve()) },
		});
		expect(await whoami()).toMatchObject({ status: 200, body: { superAdmin: true } });
		down = true;
		expect((await whoami()).status).toBe(503);
		expect((await store.users.get("usr_ada"))?.superAdmin).toBe(true);
		down = false;
		expect(await whoami()).toMatchObject({ status: 200, body: { superAdmin: true } });
	});

	it("lets someone in who isn't an admin, and someone whose name can't be read now", async () => {
		const { whoami } = setup({
			identity: {
				authorize: () => Promise.reject(new KantelError("forbidden", "This needs admin")),
				getUser: () => Promise.reject(new Error("the database is away")),
			},
		});
		expect(await whoami()).toMatchObject({ status: 200, body: { superAdmin: false, user: { id: "usr_ada" } } });
	});
});
