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
