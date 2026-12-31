/**
 * Signing in a device in a browser: the command line's `kantel login`, as RFC 8628's device authorisation grant. The
 * device starts it and polls with no credential; a signed-in person approves it on the console's page, and the
 * device's next poll gets a new API key made for that person.
 */
import {
	ApproveDeviceLoginBody,
	DeviceLogin,
	DeviceLoginPath,
	DeviceLoginRequest,
	DeviceLoginResult,
	PollDeviceLoginBody,
	StartDeviceLoginBody,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, readErrors } from "./common.ts";

export const startDeviceLogin = defineRoute({
	operationId: "startDeviceLogin",
	method: "POST",
	path: "/auth/device",
	tag: "auth",
	summary: "Start a device sign-in",
	description: describe(
		"Answers a code to show the person and the console page to open, where a signed-in person approves it. Then poll",
		"`pollDeviceLogin` with the `deviceCode`. Takes no credential. A code lasts 15 minutes.",
	),
	body: StartDeviceLoginBody,
	public: true,
	answer: { status: 201, description: "The sign-in, pending.", schema: DeviceLogin },
	errors: ["invalid", "exhausted"],
});

export const pollDeviceLogin = defineRoute({
	operationId: "pollDeviceLogin",
	method: "POST",
	path: "/auth/device/token",
	tag: "auth",
	summary: "Poll a device sign-in",
	description: describe(
		"Its state, and once approved the new key's secret, answered to the first poll that sees it. Takes no credential:",
		"the `deviceCode` is the secret.",
	),
	body: PollDeviceLoginBody,
	public: true,
	answer: { status: 200, description: "Its state, with the key once approved.", schema: DeviceLoginResult },
	errors: ["invalid", "not_found"],
});

export const getDeviceLogin = defineRoute({
	operationId: "getDeviceLogin",
	method: "GET",
	path: "/auth/device/{userCode}",
	tag: "auth",
	summary: "Get a device sign-in",
	description: describe("What is asking to sign in with this code, for the approval page.", "A person only."),
	params: DeviceLoginPath,
	answer: { status: 200, description: "The sign-in.", schema: DeviceLoginRequest },
	errors: readErrors,
});

export const approveDeviceLogin = defineRoute({
	operationId: "approveDeviceLogin",
	method: "POST",
	path: "/auth/device/{userCode}/approve",
	tag: "auth",
	summary: "Approve a device sign-in",
	description: describe(
		"Makes an API key for the person, named after the device, and hands it to the device's next poll. A person only,",
		"who needs admin or owner in the account (`account:admin`), as for `createApiKey`.",
	),
	params: DeviceLoginPath,
	body: ApproveDeviceLoginBody,
	answer: { status: 200, description: "The sign-in, approved.", schema: DeviceLoginRequest },
	errors: changeErrors,
});

export const denyDeviceLogin = defineRoute({
	operationId: "denyDeviceLogin",
	method: "POST",
	path: "/auth/device/{userCode}/deny",
	tag: "auth",
	summary: "Deny a device sign-in",
	description: describe("The device's next poll is `denied`. A person only."),
	params: DeviceLoginPath,
	answer: { status: 200, description: "The sign-in, denied.", schema: DeviceLoginRequest },
	errors: changeErrors,
});

export const deviceLoginRoutes = {
	startDeviceLogin,
	pollDeviceLogin,
	getDeviceLogin,
	approveDeviceLogin,
	denyDeviceLogin,
} as const;
