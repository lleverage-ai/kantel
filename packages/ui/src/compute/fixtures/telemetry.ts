// OpenTelemetry export: Lleverage's, to a hosted collector, and none for anyone else.

import type { TelemetrySettings } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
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
