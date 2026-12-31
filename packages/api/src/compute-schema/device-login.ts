/** Signing in a device (the command line) in a browser. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { ApiKeyPreset, IssuedApiKey, IssuedPersonalToken } from "./api-keys.ts";
import { accountQuery } from "./common.ts";

export const StartDeviceLoginBody = Type.Object(
	{
		clientName: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 100,
				description:
					"What is signing in, shown to the person who approves it and given to its key: `kantel on build-01`.",
			}),
		),
		personal: Type.Optional(
			Type.Boolean({
				description:
					"Ask for a personal access token, which acts in every account its approver belongs to, rather than an API " +
					"key in one account. Default false, for a device from before personal tokens.",
			}),
		),
	},
	{ title: "StartDeviceLoginBody" },
);

export const DeviceLogin = Type.Object(
	{
		deviceCode: Type.String({ description: "`kdc_…`: the device's secret, which it polls with. Never show it." }),
		userCode: Type.String({ description: "`ABCD-EFGH`: the code the person checks in the browser." }),
		verificationUrl: Type.String({ description: "The console's page where a signed-in person approves it." }),
		verificationUrlComplete: Type.String({ description: "The same page with the code filled in." }),
		intervalSeconds: Type.Integer({ description: "Poll no more often than this." }),
		expiresAt: Timestamp,
	},
	{
		title: "DeviceLogin",
		description: "A sign-in in the browser under way, as RFC 8628's device authorisation grant.",
	},
);

export const PollDeviceLoginBody = Type.Object(
	{ deviceCode: Type.String({ minLength: 1 }) },
	{ title: "PollDeviceLoginBody" },
);

export const DeviceLoginState = Type.Union(
	[Type.Literal("pending"), Type.Literal("approved"), Type.Literal("denied"), Type.Literal("expired")],
	{
		title: "DeviceLoginState",
		description:
			"`pending`: no one has approved it yet. `approved`: the poll that sees it first gets the key; later polls are " +
			"`expired`. `denied`: the person refused it. `expired`: too late, or already collected.",
	},
);

export const DeviceLoginResult = Type.Object(
	{
		state: DeviceLoginState,
		issued: Type.Optional(IssuedApiKey),
		token: Type.Optional(IssuedPersonalToken),
	},
	{
		title: "DeviceLoginResult",
		description:
			"With `approved`, the new key (`issued`) or, for a sign-in that asked for one, personal access token (`token`), " +
			"and its secret, shown this once.",
	},
);

export const DeviceLoginPath = Type.Object(
	{ userCode: Type.String({ minLength: 1, description: "The code the device showed, such as `ABCD-EFGH`." }) },
	{ title: "DeviceLoginPath" },
);

export const DeviceLoginRequest = Type.Object(
	{
		userCode: Type.String(),
		clientName: Type.String(),
		personal: Type.Optional(
			Type.Boolean({ description: "It asks for a personal access token, not an API key in one account." }),
		),
		state: DeviceLoginState,
		createdAt: Timestamp,
		expiresAt: Timestamp,
	},
	{
		title: "DeviceLoginRequest",
		description: "A device waiting for a person to approve it, as the approval page shows it.",
	},
);

export const ApproveDeviceLoginBody = Type.Object(
	{
		account: accountQuery,
		preset: Type.Optional(ApiKeyPreset),
		personal: Type.Optional(
			Type.Boolean({
				description:
					"True to approve a sign-in that asked for a personal token, which then acts as the approver in `accounts` or all " +
					"of theirs. Required for one: an approval without it, as from a console that showed an API key, is refused.",
			}),
		),
		accounts: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				description: "For a personal token: only these accounts. Absent: every account of the approver's.",
			}),
		),
		expiresInDays: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 3650,
				description: "Default 90. It stops working after it. A personal token lasts at most 366.",
			}),
		),
	},
	{
		title: "ApproveDeviceLoginBody",
		description:
			"What the device gets. A sign-in that asked for a personal token is approved with `personal: true`, and gets one " +
			"acting as the approver, in `accounts` or all of theirs, capped by `preset` when given; `account` is ignored. Any " +
			"other gets an API key " +
			"in the approver's personal account unless `account` names an organisation, which needs admin or owner there; " +
			"without `preset`, every scope the approver may grant there, `hosts:admin` included for a super-admin.",
	},
);

export type DeviceLogin = Static<typeof DeviceLogin>;
export type DeviceLoginState = Static<typeof DeviceLoginState>;
export type DeviceLoginResult = Static<typeof DeviceLoginResult>;
export type DeviceLoginRequest = Static<typeof DeviceLoginRequest>;
