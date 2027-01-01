// Ways into a sandbox: its ports' URLs, its screen and SSH.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { SandboxesSource, SandboxPort } from "../compute-model.ts";
import { cliLoginCommand, sshWithoutCliCommand } from "../compute-model.ts";
import { fakeSecret } from "./ids.ts";
import { API_SERVER, DEV_STACK } from "./sandbox-samples.ts";
import { type FixtureState, find } from "./state.ts";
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

export function createAccessFixtures({
	options,
	sandboxes,
	gate,
	now,
	moved,
}: FixtureState): Pick<SandboxesSource, "screen" | "cliLogin" | "sshKey" | "ports" | "exposePort" | "hidePort"> {
	const ports = new Map<string, readonly SandboxPort[]>(
		options.empty === true
			? []
			: Object.entries(PORTS).map(([id, list]) => [id, list.map((entry) => moved(entry, ["createdAt"]))]),
	);
	return {
		screen: (id) =>
			gate(() => {
				find(sandboxes, id, "sandbox");
				return {};
			}),
		cliLogin: cliLoginCommand("https://kantel.example.com"),
		sshKey: (id, publicKey) =>
			gate(() => {
				const box = find(sandboxes, id, "sandbox");
				const target = {
					sandboxId: box.id,
					user: "user",
					host: "kantel.example.com",
					port: 443,
					proxyUrl: `wss://kantel.example.com/v1/hosts/tunnel/${fakeSecret("").slice(0, 24)}`,
				};
				const shown = {
					hostKeyFingerprint: "SHA256:q8Yf3uZb1nO0xT4rWk7mJcVd2sLhP9aE6gRiKy5tBvU",
					expiresAt: now() + 10 * MINUTE,
				};
				if (publicKey !== undefined) return { command: sshWithoutCliCommand(target), ...shown };
				const keyFile = { name: `kantel-${box.id}`, path: `~/Downloads/kantel-${box.id}` };
				return {
					command: sshWithoutCliCommand(target, keyFile.path),
					privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${fakeSecret("sample")}\n-----END OPENSSH PRIVATE KEY-----\n`,
					keyFile,
					...shown,
				};
			}),
		ports: (id) => gate(() => [...(ports.get(id) ?? [])].sort((a, b) => a.port - b.port)),
		exposePort: (id, port, isPublic) =>
			gate(() => {
				const box = find(sandboxes, id, "sandbox");
				const url = `https://${port}-${box.hostname}`;
				const entry: SandboxPort = { port, url, public: isPublic, createdAt: now() };
				ports.set(id, [...(ports.get(id) ?? []).filter((each) => each.port !== port), entry]);
				// A private port's answer carries its token, once.
				return isPublic ? entry : { ...entry, url: `${url}?token=${fakeSecret("").slice(0, 16)}` };
			}),
		hidePort: (id, port) =>
			gate(() => {
				ports.set(
					id,
					(ports.get(id) ?? []).filter((each) => each.port !== port),
				);
			}),
	};
}
