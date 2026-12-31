// Device sign-ins (`kantel login` in a browser).

export type DeviceLoginState = "pending" | "approved" | "denied" | "expired";

/** A command line waiting for a person to approve the code it showed. */
export interface DeviceLogin {
	/** `BCDF-GHJK`. */
	readonly userCode: string;
	/** What is signing in, as it named itself: `kantel on build-01`. */
	readonly clientName: string;
	/** It asks for a personal access token, which acts as you in your accounts, not an API key in one. */
	readonly personal?: boolean;
	readonly state: DeviceLoginState;
	readonly createdAt: number;
	readonly expiresAt: number;
}

export interface DeviceLoginsSource {
	/** The sign-in with this code; rejects when no sign-in has it. */
	get(userCode: string): Promise<DeviceLogin>;
	/**
	 * Makes the device a key in the account, or for a personal sign-in a personal token (in `accounts` only, when given),
	 * which its next poll collects.
	 */
	approve(
		userCode: string,
		input: {
			readonly accountId: string;
			/** The sign-in asked for a personal token, and the page showed the person what it gets. */
			readonly personal?: boolean;
			readonly accounts?: readonly string[];
		},
	): Promise<DeviceLogin>;
	deny(userCode: string): Promise<DeviceLogin>;
}
