import { useNow } from "../primitives/clock.ts";
import { MINUTE } from "../primitives/format.ts";
import type { Sandbox } from "./compute-model.ts";

/**
 * The time to count a sandbox down to its auto-stop from (`stopsInText`), moving each second once its last minute, said
 * in seconds, is near, and each 30 seconds before. `now`, where it isn't `live`.
 */
export function useStopClock(
	{ state, stopsAt }: Pick<Sandbox, "state" | "stopsAt">,
	now: number,
	live: boolean,
): number {
	const left = stopsAt === undefined ? undefined : stopsAt - Date.now();
	useNow(
		left !== undefined && left < 2 * MINUTE ? 1000 : 30_000,
		live && (state === "running" || state === "starting") && left !== undefined && left > -1000,
	);
	return live ? Date.now() : now;
}
