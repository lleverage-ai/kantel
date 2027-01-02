/** How many of a host's sandboxes are seen to at once: well under a gateway's database connections (10 by default). */
const AT_ONCE = 4;

/**
 * Does `work` for each of `items`, a few at once. Once one fails no more are begun, and it rejects only when those under
 * way have settled: nothing of a hello refused is still being written when the host's next one is taken.
 */
export async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
	const left = items.values();
	const failures: unknown[] = [];
	const worker = async () => {
		for (const item of left) {
			await work(item).catch((error: unknown) => failures.push(error));
			if (failures.length > 0) return;
		}
	};
	await Promise.all(Array.from({ length: AT_ONCE }, worker));
	if (failures.length > 0) throw failures[0];
}
