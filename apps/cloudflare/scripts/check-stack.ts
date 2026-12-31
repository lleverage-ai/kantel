/**
 * After a deploy of `harbour`: waits for the stack object to run the version just deployed and to answer, by asking
 * `/healthz/stack` (src/stack-object.ts) on the public origin. The Worker is new within seconds, but Cloudflare gives a
 * Durable Object the new code up to 5 minutes later, so until then the old version answers. One that can't start answers
 * 503 to everyone, which nothing else in the deploy would notice.
 *
 * Usage: node scripts/check-stack.ts --origin https://app.example.com [--config wrangler.deploy.json] [--timeout 480]
 */
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { type Deployment, wranglerJson } from "./control-plane.ts";

export interface StackCheck {
	readonly origin: string;
	/** The version to wait for. */
	readonly version: string;
	readonly timeoutMs: number;
	readonly fetch?: (url: string) => Promise<Response>;
	readonly wait?: (ms: number) => Promise<unknown>;
	readonly now?: () => number;
	readonly log?: (line: string) => void;
}

const EVERY_MS = 10_000;

/** Resolves once the stack object answers with `version`; throws with what it last said when it hasn't in time. */
export async function checkStack(check: StackCheck): Promise<void> {
	const { origin, version, timeoutMs, wait = sleep, now = Date.now, log = console.log } = check;
	const ask = check.fetch ?? ((url) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) }));
	const deadline = now() + timeoutMs;
	let said = "";
	for (;;) {
		let saying: string;
		try {
			const response = await ask(`${origin}/healthz/stack`);
			const body = (await response.json().catch(() => undefined)) as { version?: unknown } | undefined;
			if (response.status === 200 && body?.version === version) return log(`the stack object runs ${version}`);
			saying = response.status === 200 ? `runs ${String(body?.version)}` : `answers HTTP ${response.status}`;
		} catch (error) {
			saying = `can't be reached (${error instanceof Error ? error.message : String(error)})`;
		}
		if (saying !== said) log(`the stack object ${saying}; waiting for ${version}`);
		said = saying;
		if (now() + EVERY_MS > deadline) throw new Error(`The stack object ${said}, not ${version}, after the deploy`);
		await wait(EVERY_MS);
	}
}

async function main(): Promise<void> {
	const { values: args } = parseArgs({
		options: {
			origin: { type: "string" },
			config: { type: "string", default: "wrangler.deploy.json" },
			timeout: { type: "string", default: "480" },
		},
	});
	const origin = args.origin?.trim().replace(/\/+$/, "");
	if (!origin) throw new Error("Pass --origin <https://…>");
	const deployed = wranglerJson(["deployments", "status", "--config", args.config]) as Deployment | undefined;
	const version = deployed?.versions?.[0]?.version_id;
	if (typeof version !== "string") throw new Error("Cloudflare didn't say which version is deployed");
	await checkStack({ origin, version, timeoutMs: Number(args.timeout) * 1000 });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error: unknown) => {
		console.error(`::error::${error instanceof Error ? error.message : error}`);
		process.exit(1);
	});
}
