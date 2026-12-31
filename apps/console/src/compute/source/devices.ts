// Device sign-ins: a command line's, approved in the browser.

import type { DeviceLoginRequest } from "@kantel/api/sdk";
import type { DeviceLogin, DeviceLoginsSource } from "@kantel/ui";
import type { Context } from "./shared.ts";

const deviceLoginOf = (login: DeviceLoginRequest): DeviceLogin => ({
	userCode: login.userCode,
	clientName: login.clientName,
	...(login.personal === true ? { personal: true } : {}),
	state: login.state,
	createdAt: login.createdAt,
	expiresAt: login.expiresAt,
});

export function devicesSource({ api }: Context): DeviceLoginsSource {
	return {
		get: async (userCode) => deviceLoginOf(await api.getDeviceLogin(userCode)),
		approve: async (userCode, input) =>
			deviceLoginOf(
				await api.approveDeviceLogin(userCode, {
					account: input.accountId,
					...(input.personal === true ? { personal: true } : {}),
					...(input.accounts === undefined ? {} : { accounts: [...input.accounts] }),
				}),
			),
		deny: async (userCode) => deviceLoginOf(await api.denyDeviceLogin(userCode)),
	};
}
