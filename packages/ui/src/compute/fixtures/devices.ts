// Two command lines waiting to sign in, for `/device`.

import { MINUTE } from "../../primitives/format.ts";
import type { DeviceLogin, DeviceLoginsSource } from "../compute-model.ts";
import { type FixtureState, find } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

/** The code the fixtures' waiting command line showed: an older one, asking for an API key in one account. */
export const FIXTURE_DEVICE_CODE = "BCDF-GHJK";
/** The code of the fixtures' laptop signing in, which asks for a personal access token. */
export const FIXTURE_PERSONAL_DEVICE_CODE = "MNPQ-RSTV";

export function createDeviceFixtures({ gate, at }: FixtureState): DeviceLoginsSource {
	// One command line waiting to sign in, as `kantel login` on a build machine shows its code.
	const deviceLogins = new Map<string, DeviceLogin>([
		[
			FIXTURE_DEVICE_CODE,
			{
				userCode: FIXTURE_DEVICE_CODE,
				clientName: "kantel on build-01",
				state: "pending",
				createdAt: at(FIXTURE_NOW - MINUTE),
				expiresAt: at(FIXTURE_NOW + 14 * MINUTE),
			},
		],
		[
			FIXTURE_PERSONAL_DEVICE_CODE,
			{
				userCode: FIXTURE_PERSONAL_DEVICE_CODE,
				clientName: "kantel on toms-laptop",
				personal: true,
				state: "pending",
				createdAt: at(FIXTURE_NOW - MINUTE),
				expiresAt: at(FIXTURE_NOW + 14 * MINUTE),
			},
		],
	]);
	const deviceLogin = (userCode: string): DeviceLogin => {
		const typed = userCode.toUpperCase().replace(/[^A-Z]/g, "");
		return find(deviceLogins, `${typed.slice(0, 4)}-${typed.slice(4)}`, "sign-in with the code");
	};
	const decide = (userCode: string, state: "approved" | "denied"): DeviceLogin => {
		const login = deviceLogin(userCode);
		if (login.state !== "pending") throw new Error(`That sign-in is already ${login.state}.`);
		const decided = { ...login, state };
		deviceLogins.set(login.userCode, decided);
		return decided;
	};
	return {
		get: (userCode) => gate(() => deviceLogin(userCode)),
		approve: (userCode) => gate(() => decide(userCode, "approved")),
		deny: (userCode) => gate(() => decide(userCode, "denied")),
	};
}
