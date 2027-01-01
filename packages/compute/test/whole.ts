import { KantelError } from "@kantel/contracts";
import type { BackendKeptCommands, BackendPolicyUpdates } from "../src/backend.ts";

/**
 * A whole capability of a backend (`SandboxBackend.moves`, say) of which a test gives only what it is about: anything
 * else asked of it rejects, saying so.
 */
export const whole = <T extends object>(given: Partial<NoInfer<T>>): T =>
	new Proxy(given, {
		get: (target, name) =>
			Reflect.get(target, name) ??
			// Not a thenable: one may be awaited.
			(name === "then"
				? undefined
				: async () => Promise.reject(new Error(`the test's backend has no ${String(name)}`))),
	}) as T;

/** A backend's `policyUpdates` as a test gives them: those it leaves out are taken, and nothing more. */
export const policyUpdates = (given: Partial<BackendPolicyUpdates>): BackendPolicyUpdates => ({
	egress: async () => undefined,
	secrets: async () => undefined,
	signing: async () => undefined,
	...given,
});

/** A backend's `keptCommands` as a test gives them: it has no more to say of a command, nor any of its output kept. */
export const keptCommands = (given: Partial<BackendKeptCommands>): BackendKeptCommands => ({
	result: async () => undefined,
	output: async () => {
		throw new KantelError("not_supported", "This sandbox's host keeps no command output");
	},
	...given,
});
