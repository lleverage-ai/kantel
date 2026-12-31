// The account's OpenTelemetry export.

import type { KantelClient, PutTelemetryBody, TelemetryExport } from "@kantel/api/sdk";
import type { TelemetrySource } from "@kantel/ui";
import { type Context, isCode, notYet } from "./shared.ts";

type UiTelemetrySettings = Awaited<ReturnType<TelemetrySource["get"]>>;

/** The account's export, or undefined when it has none (the API's `not_found`). */
async function readTelemetry(api: KantelClient, accountId: string): Promise<TelemetryExport | undefined> {
	try {
		return await api.getTelemetry({ account: accountId });
	} catch (error) {
		if (isCode(error, "not_found")) return undefined;
		throw error;
	}
}

function telemetryOf(accountId: string, telemetry: TelemetryExport | undefined): UiTelemetrySettings {
	if (telemetry === undefined) {
		// No export: the API keeps nothing while it's off.
		return {
			accountId,
			enabled: false,
			endpoint: "",
			protocol: "http/protobuf",
			headers: [],
			metrics: true,
			events: true,
			attributes: {},
		};
	}
	return {
		accountId: telemetry.accountId,
		// The API has no off switch: an export that exists is on.
		enabled: true,
		endpoint: telemetry.endpoint,
		// The API exports over OTLP/HTTP only.
		protocol: "http/protobuf",
		headers: telemetry.headerNames,
		metrics: telemetry.signals.includes("metrics"),
		events: telemetry.signals.includes("logs"),
		// The API adds no resource attributes.
		attributes: {},
		...(telemetry.lastExport === undefined
			? {}
			: {
					lastExport: {
						at: telemetry.lastExport.at,
						ok: telemetry.lastExport.ok,
						...(telemetry.lastExport.error === undefined ? {} : { message: telemetry.lastExport.error }),
					},
				}),
	};
}

const signalsOf = (metrics: boolean, logs: boolean): ("metrics" | "logs")[] => [
	...(metrics ? (["metrics"] as const) : []),
	...(logs ? (["logs"] as const) : []),
];

export function telemetrySource({ api }: Context): TelemetrySource {
	return {
		// The API exports over OTLP/HTTP and adds no resource attributes, so the page offers neither choice.
		protocols: ["http/protobuf"],
		attributes: false,
		get: async (accountId) => telemetryOf(accountId, await readTelemetry(api, accountId)),
		update: async (accountId, change) => {
			if (change.protocol === "grpc") throw notYet("Kantel's API exports over OTLP/HTTP only, not gRPC.");
			if (change.attributes !== undefined && Object.keys(change.attributes).length > 0) {
				throw notYet("Kantel's API can't add resource attributes to exports yet.");
			}
			// Turning export off removes it: the API has no switch, so the endpoint and headers go too.
			if (change.enabled === false || change.endpoint === "") {
				await api.deleteTelemetry({ account: accountId });
				return telemetryOf(accountId, undefined);
			}
			const current = await readTelemetry(api, accountId);
			const changes =
				change.endpoint !== undefined ||
				change.metrics !== undefined ||
				change.events !== undefined ||
				change.headers !== undefined;
			if (!changes) {
				if (change.enabled === true && current === undefined) {
					throw notYet("Save an endpoint first: Kantel's API turns export on by saving one.");
				}
				return telemetryOf(accountId, current);
			}
			const endpoint = change.endpoint ?? current?.endpoint;
			if (endpoint === undefined) throw notYet("Save an endpoint first.");
			const body: PutTelemetryBody = {
				account: accountId,
				endpoint,
				signals: signalsOf(
					change.metrics ?? current?.signals.includes("metrics") ?? true,
					change.events ?? current?.signals.includes("logs") ?? true,
				),
				...headersFor(change.headers, current?.headerNames ?? []),
			};
			return telemetryOf(accountId, (await api.putTelemetry(body)).telemetry);
		},
		test: async (accountId) => {
			// The API tests on save: saving the export as it is sends an empty export and answers what the collector said.
			const current = await readTelemetry(api, accountId);
			if (current === undefined) throw notYet("Save an endpoint first.");
			const { test } = await api.putTelemetry({
				account: accountId,
				endpoint: current.endpoint,
				signals: current.signals,
			});
			if (!test.ok) return { ok: false, message: test.error ?? "The collector didn't take the test export." };
			return {
				ok: true,
				message:
					test.status === undefined ? "The collector took the test export." : `The collector answered ${test.status}.`,
			};
		},
	};
}

/**
 * The headers a telemetry PUT sends. The API replaces every value or keeps them all, and never shows one, so a change
 * that sets or removes some while keeping others can't be sent.
 */
function headersFor(
	change: Readonly<Record<string, string | null>> | undefined,
	saved: readonly string[],
): { readonly headers?: { readonly [name: string]: string } } {
	if (change === undefined) return {};
	const kept = saved.filter((name) => !(name in change));
	if (kept.length > 0) {
		throw notYet("Kantel's API can't change one header and keep the others yet. Enter every header's value again.");
	}
	const headers: { [name: string]: string } = {};
	for (const [name, value] of Object.entries(change)) if (value !== null) headers[name] = value;
	return { headers };
}
