// Ways into a sandbox: its ports' URLs, its screen and SSH.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { SandboxPort } from "../compute-model.ts";
import { API_SERVER, DEV_STACK } from "./sandbox-samples.ts";
import { FIXTURE_NOW } from "./time.ts";

/** The ports the sample sandboxes have given a URL. */
export const PORTS: Readonly<Record<string, readonly SandboxPort[]>> = {
	[API_SERVER.id]: [
		{ port: 3000, url: `https://3000-${API_SERVER.hostname}`, public: false, createdAt: FIXTURE_NOW - 2 * HOUR },
		{ port: 8080, url: `https://8080-${API_SERVER.hostname}`, public: true, createdAt: FIXTURE_NOW - 40 * MINUTE },
	],
	[DEV_STACK.id]: [
		{ port: 5173, url: `https://5173-${DEV_STACK.hostname}`, public: false, createdAt: FIXTURE_NOW - DAY },
	],
};
