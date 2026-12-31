// The account's OpenTelemetry export.

export type TelemetryProtocol = "http/protobuf" | "grpc";

export interface TelemetrySettings {
	readonly accountId: string;
	readonly enabled: boolean;
	/** The OTLP endpoint: `https://otlp-gateway-prod-eu-west-2.grafana.net/otlp`. */
	readonly endpoint: string;
	readonly protocol: TelemetryProtocol;
	/** Header names whose values are set (an API key's); the values never come back. */
	readonly headers: readonly string[];
	readonly metrics: boolean;
	readonly events: boolean;
	/** Extra resource attributes on everything sent: `deployment.environment=prod`. */
	readonly attributes: Readonly<Record<string, string>>;
	readonly lastExport?: { readonly at: number; readonly ok: boolean; readonly message?: string };
}

export type TelemetryChange = Partial<Omit<TelemetrySettings, "accountId" | "headers" | "lastExport">> & {
	/** Header values to set, by name; `null` removes one. */
	readonly headers?: Readonly<Record<string, string | null>>;
};

export interface TelemetrySource {
	/** The protocols this Kantel exports over; both when left out. With one, the page offers no choice. */
	readonly protocols?: readonly TelemetryProtocol[];
	/** False where exports can't carry extra resource attributes: the page leaves that section out. */
	readonly attributes?: boolean;
	get(accountId: string): Promise<TelemetrySettings>;
	update(accountId: string, change: TelemetryChange): Promise<TelemetrySettings>;
	/** Sends one test metric and event, and says how it went. */
	test(accountId: string): Promise<{ readonly ok: boolean; readonly message: string }>;
}
