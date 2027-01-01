// OpenTelemetry export: Lleverage's, to a hosted collector, and none for anyone else.

import type { TelemetrySettings, TelemetrySource } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
import type { FixtureState } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

export const TELEMETRY: TelemetrySettings = {
	accountId: LLEVERAGE.id,
	enabled: true,
	endpoint: "https://otlp-gateway-prod-eu-west-2.grafana.net/otlp",
	protocol: "http/protobuf",
	headers: ["Authorization"],
	metrics: true,
	events: true,
	attributes: { "deployment.environment": "production", team: "platform" },
	lastExport: { at: FIXTURE_NOW - 30_000, ok: true },
};

export function createTelemetryFixtures({ gate, at }: FixtureState): TelemetrySource {
	const telemetry = new Map<string, TelemetrySettings>();
	const source: TelemetrySource = {
		get: (accountId) =>
			gate(
				() =>
					telemetry.get(accountId) ??
					(accountId === LLEVERAGE.id
						? { ...TELEMETRY, lastExport: { at: at(TELEMETRY.lastExport?.at ?? FIXTURE_NOW), ok: true } }
						: {
								accountId,
								enabled: false,
								endpoint: "",
								protocol: "http/protobuf",
								headers: [],
								metrics: true,
								events: true,
								attributes: {},
							}),
			),
		update: (accountId, change) =>
			gate(async () => {
				const current = telemetry.get(accountId) ?? (await source.get(accountId));
				const { headers, ...rest } = change;
				const names = new Set(current.headers);
				for (const [name, value] of Object.entries(headers ?? {})) {
					if (value === null) names.delete(name);
					else names.add(name);
				}
				const next: TelemetrySettings = { ...current, ...rest, headers: [...names] };
				telemetry.set(accountId, next);
				return next;
			}),
		test: (accountId) =>
			gate(async () => {
				const current = telemetry.get(accountId) ?? (await source.get(accountId));
				if (current.endpoint === "") return { ok: false, message: "Set an endpoint first." };
				return { ok: true, message: "Sent a test metric and event. The collector answered 200 in 182 ms." };
			}),
	};
	return source;
}
