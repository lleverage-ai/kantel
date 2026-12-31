/** OpenTelemetry export. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery } from "./common.ts";

export const TelemetryExport = Type.Object(
	{
		accountId: Type.String(),
		endpoint: Type.String({
			description: "An OTLP/HTTP collector's base URL; `/v1/metrics` and `/v1/logs` are added.",
		}),
		headerNames: Type.Array(Type.String(), { description: "The headers sent with each export; values never shown." }),
		signals: Type.Array(Type.Union([Type.Literal("metrics"), Type.Literal("logs")])),
		lastExport: Type.Optional(
			Type.Object(
				{
					at: Timestamp,
					ok: Type.Boolean(),
					status: Type.Optional(Type.Integer()),
					error: Type.Optional(Type.String()),
				},
				{ title: "TelemetryLastExport" },
			),
		),
		updatedAt: Timestamp,
	},
	{
		title: "TelemetryExport",
		description:
			"Where an account's telemetry goes: sandbox metrics (`kantel.sandbox.cpu`, `kantel.sandbox.memory_bytes` and " +
			"`kantel.sandbox.running_seconds`) every 60 seconds, and each lifecycle event as an OTLP log record when it happens.",
	},
);

export const PutTelemetryBody = Type.Object(
	{
		account: accountQuery,
		endpoint: Type.String(),
		headers: Type.Optional(Type.Record(Type.String(), Type.String())),
		signals: Type.Optional(Type.Array(Type.Union([Type.Literal("metrics"), Type.Literal("logs")]), { minItems: 1 })),
	},
	{ title: "PutTelemetryBody" },
);

export const TelemetryTest = Type.Object(
	{
		telemetry: TelemetryExport,
		test: Type.Object(
			{ ok: Type.Boolean(), status: Type.Optional(Type.Integer()), error: Type.Optional(Type.String()) },
			{ title: "TelemetryTestResult", description: "What the collector answered to an empty export sent on save." },
		),
	},
	{ title: "TelemetryTest" },
);

export type TelemetryExport = Static<typeof TelemetryExport>;
