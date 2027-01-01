// A sandbox's use of its machine: the line in its row, its graphs' points, and its processes.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { Sandbox, SandboxProcess, UsageRange } from "../compute-model.ts";
import { sandboxScreen } from "../compute-model.ts";

/** A day of CPU use, shaped by `seed`: a few busy stretches on a quiet line. */
export function usageSeries(seed: number, busy = 0.5, points = 30): readonly number[] {
	const out: number[] = [];
	let value = 0.1 + (seed % 7) / 40;
	for (let at = 0; at < points; at += 1) {
		const wave = Math.sin((at + seed) / 3) * 0.5 + 0.5;
		const spike = (at * 7 + seed * 13) % 11 === 0 ? 0.35 : 0;
		value = Math.min(1, Math.max(0.02, value * 0.5 + (wave * busy + spike) * 0.5));
		out.push(Number(value.toFixed(3)));
	}
	return out;
}

/** A line for one with nothing running. */
export const flat = (points = 30): readonly number[] => Array.from({ length: points }, () => 0);

/** What a sandbox's history range spans, and the interval its points are at, as the API keeps them. */
export const HISTORY: Readonly<Record<UsageRange, { readonly spanMs: number; readonly intervalMs: number }>> = {
	"1h": { spanMs: HOUR, intervalMs: 5_000 },
	"24h": { spanMs: DAY, intervalMs: 5 * MINUTE },
	"1w": { spanMs: 7 * DAY, intervalMs: HOUR },
};

/** A running sandbox's busiest processes, as `ps` would list them: a desktop's for one with a screen, else a server's. */
export function sampleProcesses(box: Sandbox): readonly SandboxProcess[] {
	const mb = 1024 ** 2;
	// They move a little on each read, as a live list does.
	const wobble = (base: number, at: number) =>
		Math.max(0, Math.round((base + Math.sin(Date.now() / 7_000 + at) * base * 0.15) * 10) / 10);
	const desktop: readonly [string, number, number][] = [
		[
			"/opt/google/chrome/chrome --type=gpu-process --disable-dev-shm-usage --use-gl=angle --use-angle=swiftshader-webgl --field-trial-handle=3,i,1738263561934",
			38.4,
			269,
		],
		["/usr/bin/sunshine /etc/kantel/sunshine.conf", 11.8, 268],
		[
			"/opt/google/chrome/chrome --type=renderer --disable-dev-shm-usage --lang=en-GB --num-raster-threads=2 --enable-main-frame-before-activation",
			6.1,
			204,
		],
		["/usr/lib/xorg/Xorg -core :0 -seat seat0 -auth /var/run/lightdm/root/:0 -nolisten tcp vt7 -novtswitch", 0.8, 50],
		["node /home/kantel/app/node_modules/.bin/next dev --port 3000", 0.6, 302],
		["/usr/local/bin/kantel-guest serve --vsock 1024", 0.3, 18],
		["/usr/sbin/sshd -D -e", 0, 7],
	];
	const server: readonly [string, number, number][] = [
		["node --enable-source-maps dist/server.js --port 8080", 24.6, 412],
		["postgres: kantel app 127.0.0.1(51422) SELECT", 7.2, 96],
		["/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock", 1.4, 88],
		["/usr/bin/containerd", 0.7, 41],
		["redis-server *:6379", 0.4, 12],
		["/usr/local/bin/kantel-guest serve --vsock 1024", 0.3, 18],
		["/usr/sbin/sshd -D -e", 0, 7],
	];
	const rows = sandboxScreen(box) === "desktop" ? desktop : server;
	return rows
		.map(([command, cpu, memory], at) => ({
			pid: 412 + at * 37,
			command,
			cpuPercent: wobble(cpu, at),
			memoryBytes: Math.round(wobble(memory, at + 3) * mb),
		}))
		.sort((a, b) => b.cpuPercent - a.cpuPercent);
}
