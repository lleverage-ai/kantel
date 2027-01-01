/**
 * The stub backend for a stack object whose memory goes while its records stay (`revivingStub`).
 */
import type { Collection, SandboxBackend, StoredSandbox } from "@kantel/compute";
import { STUB_HOST_ID } from "@kantel/compute/stub";
import { isKantelError, KantelError } from "@kantel/contracts";
import { isSavedSnapshotRef } from "@kantel/hosts/snapshot-refs";

/**
 * An account's host's snapshot reference is `{hostId}/{snapshotId}`, or a saved snapshot's ID alone
 * (`isSavedSnapshotRef`); the stub's are `ref_…`.
 */
export const isHostSnapshotRef = (ref: string): boolean =>
	(ref.startsWith("host_") && ref.includes("/")) || isSavedSnapshotRef(ref);

const lost = (error: unknown, prefix: string): error is KantelError =>
	isKantelError(error) && error.code === "not_found" && error.message.startsWith(prefix);
/** The stub's refusal for a sandbox it has no machine for (`stub-backend.ts`). */
const NO_MACHINE = "The stub has no machine for ";
/** The stub's refusal for a snapshot it doesn't hold. */
const NO_SNAPSHOT = "The stub has no snapshot ";

/**
 * The stub, for a stub whose memory can go while the records stay. A call for a sandbox it has no machine for gives that
 * sandbox a fresh machine (an empty disk, or its template's setup run on one, its type, size and environment from the
 * record) and is made again; a boot
 * from a snapshot it no longer holds boots from an empty disk. Anything else, and a sandbox the records don't have,
 * fails as the stub does.
 */
export function revivingStub(stub: SandboxBackend, sandboxes: Collection<StoredSandbox>): SandboxBackend {
	/**
	 * A sandbox or snapshot an account's host holds is never the stub's to revive: with account hosts off (or its host's
	 * placement gone) it's refused, so its disk and its host stay as they are for when the host is back.
	 */
	const onHost = () =>
		new KantelError("unavailable", "It is on one of an account's own hosts, which this deployment can't reach now");
	const hostBacked = async (sandboxId: string) => {
		const hostId = (await sandboxes.get(sandboxId))?.hostId;
		return hostId !== undefined && hostId !== STUB_HOST_ID;
	};
	const refuseHostSnapshot = (ref: string | undefined) => {
		if (ref !== undefined && isHostSnapshotRef(ref)) throw onHost();
	};
	/**
	 * Revivals under way, by sandbox: every call that finds the sandbox's machine gone while one runs waits for it, so a
	 * sandbox has one creation attempt at a time and no later one replaces a machine already answered. It goes once that
	 * attempt ends, made or failed, so a failed one (its template's setup, say) can be tried again.
	 */
	const reviving = new Map<string, Promise<void>>();
	const revive = (sandboxId: string, cause: KantelError): Promise<void> => {
		const under = reviving.get(sandboxId);
		if (under !== undefined) return under;
		const attempt = reviveOnce(sandboxId, cause).finally(() => {
			if (reviving.get(sandboxId) === attempt) reviving.delete(sandboxId);
		});
		reviving.set(sandboxId, attempt);
		return attempt;
	};
	const reviveOnce = async (sandboxId: string, cause: KantelError): Promise<void> => {
		const record = await sandboxes.get(sandboxId);
		if (record === undefined || record.state === "deleted") throw cause;
		if (record.hostId !== undefined && record.hostId !== STUB_HOST_ID) throw onHost();
		// Its custom image's holders are the service's to place by; here there's only the stub.
		const template =
			record.templateBoot === undefined ? undefined : (({ holders: _holders, ...boot }) => boot)(record.templateBoot);
		const made = stub.create({
			sandboxId,
			accountId: record.accountId,
			type: record.type,
			subdomain: record.subdomain,
			...(record.size === undefined ? {} : { size: record.size }),
			// What it asked for, so it revives as the shape it was made.
			...(record.shape === undefined ? {} : { shape: record.shape }),
			...(record.image === undefined ? {} : { image: record.image }),
			// One made from a template is made again from the base and setup its create resolved, booted fresh, as `bootAgain`
			// makes it: what its template is now, or whether it still is, doesn't matter.
			...(template === undefined ? {} : { template }),
			env: record.env,
			eligibleHosts: [STUB_HOST_ID],
		});
		// Another call revived it first.
		await made.catch((error: unknown) => {
			if (!isKantelError(error) || error.code !== "conflict") throw error;
		});
	};
	const onMachine = async <T>(sandboxId: string, call: () => Promise<T>): Promise<T> => {
		try {
			return await call();
		} catch (error) {
			if (!lost(error, NO_MACHINE)) throw error;
			await revive(sandboxId, error);
			return call();
		}
	};
	/** `call` with `options`, or without its snapshot when the stub no longer holds it. */
	const fromAny = async <O extends { readonly fromSnapshot?: string }, T>(
		options: O,
		call: (options: O) => Promise<T>,
	): Promise<T> => {
		refuseHostSnapshot(options.fromSnapshot);
		try {
			return await call(options);
		} catch (error) {
			if (!lost(error, NO_SNAPSHOT) || options.fromSnapshot === undefined) throw error;
			const { fromSnapshot: _gone, ...rest } = options;
			return call(rest as O);
		}
	};
	return {
		...stub,
		create: (spec) => fromAny(spec, (given) => stub.create(given)),
		start: (id, options) => onMachine(id, () => fromAny(options, (given) => stub.start(id, given))),
		stop: (id, options) => onMachine(id, () => stub.stop(id, options)),
		resume: (id, options) => onMachine(id, () => fromAny(options, (given) => stub.resume(id, given))),
		recover: (id, options) => onMachine(id, () => fromAny(options, (given) => stub.recover(id, given))),
		fork: async (source, targets) => {
			refuseHostSnapshot(source.snapshot);
			return source.snapshot === undefined
				? onMachine(source.sandboxId, () => stub.fork(source, targets))
				: stub.fork(source, targets);
		},
		async destroy(id, options) {
			// The stub would answer that it has nothing to delete, and the host's machine would be left running. With account
			// hosts on, the routed backend sends a host's sandbox's destroy to the hosts, placed or not; this is with them off.
			if (await hostBacked(id)) throw onHost();
			return stub.destroy(id, options);
		},
		listSnapshotFiles: async (ref, path, page) => {
			refuseHostSnapshot(ref);
			return stub.listSnapshotFiles(ref, path, page);
		},
		readSnapshotFile: async (ref, path, maxBytes) => {
			refuseHostSnapshot(ref);
			return stub.readSnapshotFile(ref, path, maxBytes);
		},
		deleteSnapshot: async (ref) => {
			refuseHostSnapshot(ref);
			return stub.deleteSnapshot(ref);
		},
		keepSnapshot: async (ref, options) => {
			refuseHostSnapshot(ref);
			return stub.keepSnapshot(ref, options);
		},
		exec: (id, request) => onMachine(id, () => stub.exec(id, request)),
		readFile: (id, path, range) => onMachine(id, () => stub.readFile(id, path, range)),
		writeFile: (id, path, content, mode) => onMachine(id, () => stub.writeFile(id, path, content, mode)),
		deleteFile: (id, path) => onMachine(id, () => stub.deleteFile(id, path)),
		listFiles: (id, path, page) => onMachine(id, () => stub.listFiles(id, path, page)),
		takeSnapshot: (id, options) => onMachine(id, () => stub.takeSnapshot(id, options)),
		exposePort: (id, port, options) => onMachine(id, () => stub.exposePort(id, port, options)),
		openSsh: (id, options) => onMachine(id, () => stub.openSsh(id, options)),
		openDesktop: (id, options) => onMachine(id, () => stub.openDesktop(id, options)),
		openBrowser: (id, options) => onMachine(id, () => stub.openBrowser(id, options)),
		usage: (id) => onMachine(id, () => stub.usage(id)),
	};
}
