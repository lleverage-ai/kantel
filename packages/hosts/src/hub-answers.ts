/**
 * What hosts ask of Kantel, answered for the host the connection was checked against.
 *
 * A welcomed host may call Kantel for `secrets.fetch`, `env.fetch`, `bucket.fetch` and `disk.locate`: the hub answers
 * them through `secrets`, `env`, `bucketSource` and `diskLocate`, naming the host the connection was checked against,
 * never one the host names, so a host is given only its own sandboxes' values and bucket sources, and grants naming it.
 */
import type { BackendPlaced } from "@kantel/compute";
import { isKantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { type Connection, send } from "./hub-connections.ts";
import { isObject } from "./is-object.ts";
import {
	type HostBucketSource,
	type HostDiskLocateParams,
	type HostDiskLocateResult,
	type HostEnvAnswer,
	type HostError,
	type HostMessage,
	HostMethods,
	type HostSecrets,
	type HostSigningKey,
} from "./protocol.ts";

/** The errors of `diskLocate` a host is answered with as they are; any other is `unavailable`. */
const LOCATE_ERRORS: ReadonlySet<string> = new Set(["not_found", "not_supported", "invalid"]);
/** The longest kind, object ID or version a `disk.locate` may name. */
const LOCATE_NAME_LIMIT = 200;

export interface HubAnswersOptions {
	/**
	 * A host's `secrets.fetch`: the sandbox's protected values, and its upstream's credentials where the host asks for
	 * them, or `undefined` unless the sandbox is on `hostId` (answered `not_found`). Absent, every fetch is answered
	 * `unavailable`.
	 */
	secrets?(
		hostId: string,
		sandboxId: string,
		options: { readonly upstream: boolean },
	): Promise<HostSecrets | undefined>;
	/**
	 * A host's `env.fetch`: the sandbox's env as Kantel has it now, or `undefined` unless the sandbox is on `hostId`
	 * (answered `not_found`). Absent, every fetch is answered `unsupported`, and the host applies the env it was sent.
	 */
	env?(hostId: string, sandboxId: string): Promise<HostEnvAnswer | undefined>;
	/**
	 * A host's `signing.fetch`: the sandbox's Git signing key (for host memory only), or `undefined` unless the sandbox
	 * is on `hostId` (answered `not_found`). Absent, every fetch is answered `unavailable`.
	 */
	signing?(hostId: string, sandboxId: string): Promise<HostSigningKey | undefined>;
	/**
	 * A host's `bucket.fetch`: the bucket source with its credentials, or `undefined` unless the sandbox is on `hostId`
	 * and mounts it (answered `not_found`). Absent, every fetch is answered `unavailable`.
	 */
	bucketSource?(hostId: string, sandboxId: string, bucketSourceId: string): Promise<HostBucketSource | undefined>;
	/**
	 * Whether the sandbox is placed on `hostId` now, as `placed` where that is given, and may be sent what is for it
	 * (`requirePlaced`): asked by whoever holds the host's link elsewhere (`link-holder.ts`), which has no placements to
	 * read.
	 */
	placedOn?(hostId: string, sandboxId: string, placed?: BackendPlaced): Promise<boolean>;
	/**
	 * A host's `disk.locate`: where the version is, and a grant to fetch it naming `hostId`. A `KantelError` it throws
	 * (`not_found`, `not_supported`, `invalid`) is answered with its code and message, anything else `unavailable`.
	 * Absent, every call is answered `unsupported`.
	 */
	diskLocate?(hostId: string, params: HostDiskLocateParams): Promise<HostDiskLocateResult>;
}

export interface HubAnswers {
	/**
	 * Answers a host's call (`secrets.fetch`, `env.fetch`, `signing.fetch`, `bucket.fetch` or `disk.locate`) for the
	 * host its connection was checked against.
	 */
	answer(connection: Connection, message: HostMessage): Promise<void>;
}

export function createHubAnswers(options: HubAnswersOptions): HubAnswers {
	/** Answers a host's `bucket.fetch`, for the host the connection was checked against, as `secrets.fetch` is. */
	const answerBucket = async (
		connection: Connection,
		params: unknown,
		reply: (body: { readonly result: unknown } | { readonly error: HostError }) => void,
	) => {
		const named: { readonly sandboxId?: unknown; readonly bucketSourceId?: unknown } = isObject(params) ? params : {};
		const { sandboxId, bucketSourceId } = named;
		if (typeof sandboxId !== "string" || sandboxId === "") {
			reply({ error: { code: "not_found", message: "bucket.fetch names no sandbox" } });
			return;
		}
		if (typeof bucketSourceId !== "string" || bucketSourceId === "") {
			reply({ error: { code: "not_found", message: "bucket.fetch names no bucket source" } });
			return;
		}
		if (!connection.welcomed || options.bucketSource === undefined) {
			reply({ error: { code: "unavailable", message: "Kantel has no bucket sources to give now" } });
			return;
		}
		try {
			const source = await options.bucketSource(connection.hostId, sandboxId, bucketSourceId);
			if (source === undefined) {
				const message = `No bucket source ${bucketSourceId} for sandbox ${sandboxId} on this host`;
				reply({ error: { code: "not_found", message } });
			} else {
				reply({ result: source });
			}
		} catch (error) {
			loggedAs("answering a host's bucket source", connection.hostId)(error);
			// Not the error's own text, as for secrets: the host needs only to retry later.
			reply({ error: { code: "unavailable", message: "The bucket source is unavailable now" } });
		}
	};

	/** Answers a host's `env.fetch`, for the host the connection was checked against, as `secrets.fetch` is. */
	const answerEnv = async (
		connection: Connection,
		params: unknown,
		reply: (body: { readonly result: unknown } | { readonly error: HostError }) => void,
	) => {
		const sandboxId = (params as { readonly sandboxId?: unknown } | null | undefined)?.sandboxId;
		if (typeof sandboxId !== "string" || sandboxId === "") {
			reply({ error: { code: "not_found", message: "env.fetch names no sandbox" } });
			return;
		}
		if (options.env === undefined) {
			reply({ error: { code: "unsupported", message: "Kantel answers no env.fetch call" } });
			return;
		}
		if (!connection.welcomed) {
			reply({ error: { code: "unavailable", message: "Kantel has no env to give now" } });
			return;
		}
		try {
			const answer = await options.env(connection.hostId, sandboxId);
			if (answer === undefined)
				reply({ error: { code: "not_found", message: `No sandbox ${sandboxId} on this host` } });
			else reply({ result: answer });
		} catch (error) {
			loggedAs("answering a host's env", connection.hostId)(error);
			reply({ error: { code: "unavailable", message: "The sandbox's env is unavailable now" } });
		}
	};

	/** Answers a host's `disk.locate`, for the host the connection was checked against. */
	const answerDiskLocate = async (
		connection: Connection,
		params: unknown,
		reply: (body: { readonly result: unknown } | { readonly error: HostError }) => void,
	) => {
		const named: { readonly kind?: unknown; readonly objectId?: unknown; readonly version?: unknown } = isObject(params)
			? params
			: {};
		const name = (value: unknown) =>
			typeof value === "string" && value !== "" && value.length <= LOCATE_NAME_LIMIT ? value : undefined;
		const kind = name(named.kind);
		const objectId = name(named.objectId);
		const version = name(named.version);
		if (kind === undefined || objectId === undefined || version === undefined) {
			reply({ error: { code: "invalid", message: "disk.locate names a kind, an object and a version" } });
			return;
		}
		if (options.diskLocate === undefined) {
			reply({ error: { code: "unsupported", message: "Kantel answers no disk.locate call" } });
			return;
		}
		if (!connection.welcomed) {
			reply({ error: { code: "unavailable", message: "Kantel can't locate disks now" } });
			return;
		}
		try {
			reply({
				result: await options.diskLocate(connection.hostId, { kind, objectId, version }),
			});
		} catch (error) {
			if (isKantelError(error) && LOCATE_ERRORS.has(error.code)) {
				reply({ error: { code: error.code, message: error.message } });
			} else {
				reply({ error: { code: "unavailable", message: "Kantel can't locate disks now" } });
			}
		}
	};

	/** Answers a host's `signing.fetch`, for the host the connection was checked against. */
	const answerSigning = async (
		connection: Connection,
		params: unknown,
		reply: (body: { readonly result: unknown } | { readonly error: HostError }) => void,
	) => {
		const sandboxId = (params as { readonly sandboxId?: unknown } | null | undefined)?.sandboxId;
		if (typeof sandboxId !== "string" || sandboxId === "") {
			reply({ error: { code: "not_found", message: "signing.fetch names no sandbox" } });
			return;
		}
		if (!connection.welcomed || options.signing === undefined) {
			reply({ error: { code: "unavailable", message: "Kantel has no Git signing key to give now" } });
			return;
		}
		try {
			const key = await options.signing(connection.hostId, sandboxId);
			if (key === undefined) {
				reply({ error: { code: "not_found", message: `No sandbox ${sandboxId} on this host` } });
			} else {
				reply({ result: key });
			}
		} catch (error) {
			loggedAs("answering a host's Git signing key", connection.hostId)(error);
			reply({ error: { code: "unavailable", message: "The sandbox's Git signing key is unavailable now" } });
		}
	};

	const answer = async (connection: Connection, message: HostMessage) => {
		const id = message.id;
		if (typeof id !== "string" || id === "") return;
		const reply = (body: { readonly result: unknown } | { readonly error: HostError }) =>
			send(connection, { type: "result", id, ...body });
		if (message.method === HostMethods.bucketFetch) {
			await answerBucket(connection, message.params, reply);
			return;
		}
		if (message.method === HostMethods.envFetch) {
			await answerEnv(connection, message.params, reply);
			return;
		}
		if (message.method === HostMethods.signingFetch) {
			await answerSigning(connection, message.params, reply);
			return;
		}
		if (message.method === HostMethods.diskLocate) {
			await answerDiskLocate(connection, message.params, reply);
			return;
		}
		if (message.method !== HostMethods.secretsFetch) {
			reply({ error: { code: "unsupported", message: `Kantel answers no ${String(message.method)} call` } });
			return;
		}
		const asked = message.params as { readonly sandboxId?: unknown; readonly upstream?: unknown } | null | undefined;
		const sandboxId = asked?.sandboxId;
		if (typeof sandboxId !== "string" || sandboxId === "") {
			reply({ error: { code: "not_found", message: "secrets.fetch names no sandbox" } });
			return;
		}
		if (!connection.welcomed || options.secrets === undefined) {
			reply({ error: { code: "unavailable", message: "Kantel has no protected values to give now" } });
			return;
		}
		try {
			const secrets = await options.secrets(connection.hostId, sandboxId, { upstream: asked?.upstream === true });
			if (secrets === undefined) {
				reply({ error: { code: "not_found", message: `No sandbox ${sandboxId} on this host` } });
			} else {
				reply({ result: secrets });
			}
		} catch (error) {
			loggedAs("answering a host's protected values", connection.hostId)(error);
			// Not the error's own text: it is the control plane's business, and the host needs only to retry later.
			reply({ error: { code: "unavailable", message: "The sandbox's protected values are unavailable now" } });
		}
	};

	return { answer };
}
