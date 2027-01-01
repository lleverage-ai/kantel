import { get } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { startComputeServer } from "../src/serve.ts";

describe("the dev server", () => {
	it("answers /healthz and /v1/whoami over HTTP with the bootstrap key", async () => {
		const server = await startComputeServer({ port: 0 });
		try {
			expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			expect(server.apiKey).toMatch(/^ksk_/);

			const health = await fetch(`${server.url}/healthz`);
			expect(health.status).toBe(200);
			expect(await health.json()).toEqual({ ok: true });

			const whoami = await fetch(`${server.url}/v1/whoami`, {
				headers: { authorization: `Bearer ${server.apiKey}` },
			});
			expect(whoami.status).toBe(200);
			const caller = (await whoami.json()) as { superAdmin: boolean; apiKey?: { scopes: string[] } };
			expect(caller.superAdmin).toBe(true);
			expect(caller.apiKey?.scopes).toContain("hosts:admin");

			const anonymous = await fetch(`${server.url}/v1/whoami`);
			expect(anonymous.status).toBe(401);
			expect(await anonymous.json()).toMatchObject({ error: { code: "unauthenticated" } });

			const elsewhere = await fetch(`${server.url}/nowhere`);
			expect(elsewhere.status).toBe(404);
			await elsewhere.body?.cancel();
		} finally {
			await server.close();
		}
	});

	it("logs a failure it can't answer, under the reference its caller is told", async () => {
		const server = await startComputeServer({ port: 0 });
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			// Not a path a URL can be made of.
			const body = await new Promise<string>((resolve, reject) => {
				get({ host: "127.0.0.1", port: new URL(server.url).port, path: "//" }, async (response) => {
					let text = "";
					for await (const part of response) text += String(part);
					resolve(`${response.statusCode} ${text}`);
				}).on("error", reject);
			});
			const reference = /^500 .*The server failed \((err_\w+)\)/.exec(body)?.[1];
			expect(reference).toBeDefined();
			expect(logged.mock.calls.flat().join("\n")).toContain(reference);
		} finally {
			logged.mockRestore();
			await server.close();
		}
	});

	it("keeps a fixed bootstrap key", async () => {
		const key = `ksk_${"a".repeat(32)}`;
		const server = await startComputeServer({ port: 0, bootstrapKey: key });
		try {
			expect(server.apiKey).toBe(key);
			const whoami = await fetch(`${server.url}/v1/whoami`, { headers: { authorization: `Bearer ${key}` } });
			expect(whoami.status).toBe(200);
			await whoami.body?.cancel();
		} finally {
			await server.close();
		}
	});
});
