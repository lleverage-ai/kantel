import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createStaticHandler, negotiateEncoding } from "../../src/gateway/static.ts";

const dirs: string[] = [];

async function makeRoot(files: Record<string, string | Uint8Array>) {
	const root = join(tmpdir(), `kantel-static-${crypto.randomUUID()}`);
	dirs.push(root);
	await mkdir(join(root, "assets"), { recursive: true });
	for (const [rel, body] of Object.entries(files)) {
		await writeFile(join(root, rel), body);
	}
	return root;
}

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("negotiateEncoding", () => {
	it("prefers br over gzip at equal quality and respects q=0", () => {
		expect(negotiateEncoding("gzip, deflate, br")).toBe("br");
		expect(negotiateEncoding("gzip, deflate")).toBe("gzip");
		expect(negotiateEncoding("br;q=0.5, gzip;q=0.9")).toBe("gzip");
		expect(negotiateEncoding("br;q=0, gzip;q=1")).toBe("gzip");
		expect(negotiateEncoding("br;q=0, gzip;q=0")).toBeUndefined();
		expect(negotiateEncoding("identity")).toBeUndefined();
		expect(negotiateEncoding(null)).toBeUndefined();
	});
});

describe("createStaticHandler", () => {
	const SCRIPT = `export const consoleBundle = ${JSON.stringify("hello-kantel-console ".repeat(80))};\n`;
	const HTML = `<!doctype html><html><head><title>Kantel</title></head><body>${"<div>shell</div>".repeat(30)}</body></html>`;

	it("serves hashed assets immutable and index.html revalidated with ETag and 304", async () => {
		const root = await makeRoot({
			"index.html": HTML,
			"assets/index-abc123.js": SCRIPT,
		});
		const handler = createStaticHandler(root);

		const asset = await handler(new Request("http://localhost/assets/index-abc123.js"));
		expect(asset.status).toBe(200);
		expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(asset.headers.get("etag")).toMatch(/^W\/"[0-9a-f]{16}"$/);
		expect(asset.headers.get("content-security-policy")).toBeNull();

		for (const path of ["/", "/index.html", "/sandboxes", "/hosts"]) {
			const page = await handler(new Request(`http://localhost${path}`));
			expect(page.status).toBe(200);
			expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
			expect(page.headers.get("cache-control")).toBe("no-cache");
			// No other site shows the console in a frame.
			expect(page.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
			expect(page.headers.get("x-frame-options")).toBe("DENY");
			const etag = page.headers.get("etag");
			expect(etag).toMatch(/^W\/"[0-9a-f]{16}"$/);

			const revalidated = await handler(
				new Request(`http://localhost${path}`, { headers: { "if-none-match": etag! } }),
			);
			expect(revalidated.status).toBe(304);
			expect(revalidated.headers.get("cache-control")).toBe("no-cache");
			expect(revalidated.headers.get("etag")).toBe(etag);
			expect(await revalidated.text()).toBe("");
		}
	});

	it("compresses text assets with Brotli or gzip and leaves binary fonts uncompressed", async () => {
		const fontBytes = new Uint8Array(512).fill(0x42);
		const root = await makeRoot({
			"index.html": HTML,
			"assets/index-abc123.js": SCRIPT,
			"assets/public-sans-abc123.woff2": fontBytes,
		});
		const handler = createStaticHandler(root);

		const br = await handler(
			new Request("http://localhost/assets/index-abc123.js", {
				headers: { "accept-encoding": "gzip, deflate, br" },
			}),
		);
		expect(br.status).toBe(200);
		expect(br.headers.get("content-encoding")).toBe("br");
		expect(br.headers.get("vary")).toBe("Accept-Encoding");
		const brBuf = Buffer.from(await br.arrayBuffer());
		expect(brBuf.byteLength).toBeLessThan(Buffer.byteLength(SCRIPT));
		expect(brotliDecompressSync(brBuf).toString("utf8")).toBe(SCRIPT);

		const gz = await handler(
			new Request("http://localhost/assets/index-abc123.js", {
				headers: { "accept-encoding": "gzip" },
			}),
		);
		expect(gz.status).toBe(200);
		expect(gz.headers.get("content-encoding")).toBe("gzip");
		expect(gz.headers.get("vary")).toBe("Accept-Encoding");
		const gzBuf = Buffer.from(await gz.arrayBuffer());
		expect(gzBuf.byteLength).toBeLessThan(Buffer.byteLength(SCRIPT));
		expect(gunzipSync(gzBuf).toString("utf8")).toBe(SCRIPT);

		const plain = await handler(
			new Request("http://localhost/assets/index-abc123.js", {
				headers: { "accept-encoding": "identity" },
			}),
		);
		expect(plain.headers.get("content-encoding")).toBeNull();
		expect(plain.headers.get("vary")).toBe("Accept-Encoding");
		expect(await plain.text()).toBe(SCRIPT);

		const font = await handler(
			new Request("http://localhost/assets/public-sans-abc123.woff2", {
				headers: { "accept-encoding": "gzip, deflate, br" },
			}),
		);
		expect(font.status).toBe(200);
		expect(font.headers.get("content-type")).toBe("font/woff2");
		expect(font.headers.get("content-encoding")).toBeNull();
		expect(new Uint8Array(await font.arrayBuffer())).toEqual(fontBytes);

		const head = await handler(
			new Request("http://localhost/assets/index-abc123.js", {
				method: "HEAD",
				headers: { "accept-encoding": "br" },
			}),
		);
		expect(head.status).toBe(200);
		expect(head.headers.get("content-encoding")).toBe("br");
		expect(Number(head.headers.get("content-length"))).toBe(brBuf.byteLength);
		expect(await head.text()).toBe("");
	});

	it("returns a non-cached 404 for missing /assets/ files and never falls back to index.html", async () => {
		const root = await makeRoot({ "index.html": HTML });
		const handler = createStaticHandler(root);

		for (const missing of ["/assets/stale-chunk.js", "/assets/missing-no-ext"]) {
			const res = await handler(new Request(`http://localhost${missing}`));
			expect(res.status).toBe(404);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(await res.text()).not.toContain("<!doctype html>");
		}
	});
});
