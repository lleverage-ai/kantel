/**
 * What `check` answers once it passes; after `timeoutMs`, it fails as `check` last did. These tests run on Vitest
 * (ci.yml) and on Bun (selfhosted-spike.yml), which has neither `vi.waitFor` nor `expect.poll`: this stands in for both.
 */
export async function eventually<T>(check: () => T | Promise<T>, timeoutMs = 5000): Promise<T> {
	const until = Date.now() + timeoutMs;
	for (;;) {
		try {
			return await check();
		} catch (error) {
			if (Date.now() > until) throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
