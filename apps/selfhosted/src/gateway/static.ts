// Serves a single-page app's build: files as they are, and index.html for any path without a file extension outside
// `/assets/`, so the console's client-side routes load on a refresh while stale chunk requests fail cleanly with a
// non-cached 404. Text assets are compressed with Brotli or gzip on demand and cached in memory by mtime and size,
// with weak ETags so revalidating `index.html` answers 304 when nothing has changed.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, normalize, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import { CONSOLE_PAGE_HEADERS } from "@kantel/contracts/console-page";

const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);

const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "no-cache";
const NO_STORE = "no-store";

/** Don't spend CPU compressing tiny files where the framing would make them bigger. */
const MIN_COMPRESS_BYTES = 256;
/** Bound the in-memory compressed asset cache across rebuilds. */
const MAX_CACHED_FILES = 256;

const TYPES: { readonly [extension: string]: string } = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".jsonl": "application/x-ndjson; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".txt": "text/plain; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
};

const COMPRESSIBLE: ReadonlySet<string> = new Set([
	".html",
	".js",
	".mjs",
	".css",
	".json",
	".jsonl",
	".map",
	".svg",
	".txt",
	".webmanifest",
]);

type Encoding = "br" | "gzip";

interface CachedAsset {
	readonly mtimeMs: number;
	readonly size: number;
	readonly raw: Uint8Array<ArrayBuffer>;
	readonly etag: string;
	readonly compressible: boolean;
	br?: Uint8Array<ArrayBuffer>;
	gzip?: Uint8Array<ArrayBuffer>;
}

/**
 * Picks the best encoding the client accepts (`br` preferred over `gzip` on equal quality; `q=0` declines an encoding).
 * Returns undefined when the client accepts neither.
 */
export function negotiateEncoding(acceptEncoding: string | null): Encoding | undefined {
	if (acceptEncoding === null || acceptEncoding.trim() === "") return undefined;
	const scores = new Map<string, number>();
	for (const part of acceptEncoding.split(",")) {
		const [rawName, ...params] = part.trim().toLowerCase().split(";");
		const name = rawName?.trim();
		if (!name) continue;
		let q = 1;
		for (const param of params) {
			const [k, v] = param.trim().split("=");
			if (k?.trim() === "q" && v !== undefined) {
				const parsed = Number(v.trim());
				if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) q = parsed;
			}
		}
		scores.set(name, q);
	}
	const wildcard = scores.get("*");
	const brQ = scores.get("br") ?? wildcard ?? 0;
	const gzipQ = scores.get("gzip") ?? wildcard ?? 0;
	if (brQ <= 0 && gzipQ <= 0) return undefined;
	return brQ >= gzipQ ? "br" : "gzip";
}

/** Whether `ifNoneMatch` matches `etag` (weak comparison per RFC 9110). */
function matchesEtag(ifNoneMatch: string | null, etag: string): boolean {
	if (ifNoneMatch === null) return false;
	const strip = (value: string) => value.trim().replace(/^W\//, "");
	const target = strip(etag);
	for (const token of ifNoneMatch.split(",")) {
		const trimmed = token.trim();
		if (trimmed === "*" || strip(trimmed) === target) return true;
	}
	return false;
}

async function fileStat(path: string): Promise<{ mtimeMs: number; size: number } | undefined> {
	try {
		const info = await stat(path);
		return info.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : undefined;
	} catch {
		return undefined;
	}
}

export function createStaticHandler(root: string): (request: Request) => Promise<Response> {
	const base = resolve(root);
	const index = `${base}${sep}index.html`;
	const cache = new Map<string, CachedAsset>();

	const readAsset = async (path: string, info: { mtimeMs: number; size: number }): Promise<CachedAsset> => {
		const existing = cache.get(path);
		if (existing !== undefined && existing.mtimeMs === info.mtimeMs && existing.size === info.size) return existing;
		const buffer = await readFile(path);
		const raw = new Uint8Array(buffer.byteLength);
		raw.set(buffer);
		const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
		const ext = extname(path);
		const entry: CachedAsset = {
			mtimeMs: info.mtimeMs,
			size: info.size,
			raw,
			etag: `W/"${digest}"`,
			compressible: COMPRESSIBLE.has(ext) && raw.byteLength >= MIN_COMPRESS_BYTES,
		};
		if (cache.size >= MAX_CACHED_FILES) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
		cache.set(path, entry);
		return entry;
	};

	const encodedOf = async (asset: CachedAsset, encoding: Encoding): Promise<Uint8Array<ArrayBuffer>> => {
		if (encoding === "br") {
			if (asset.br === undefined) {
				const out = await compressBrotli(asset.raw, {
					// Quality 5 compresses JS/CSS nearly as tightly as max while staying fast on first request.
					params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
				});
				const copy = new Uint8Array(out.byteLength);
				copy.set(out);
				asset.br = copy;
			}
			return asset.br;
		}
		if (asset.gzip === undefined) {
			const out = await compressGzip(asset.raw, { level: 6 });
			const copy = new Uint8Array(out.byteLength);
			copy.set(out);
			asset.gzip = copy;
		}
		return asset.gzip;
	};

	const serveFile = async (
		request: Request,
		path: string,
		info: { mtimeMs: number; size: number },
		cacheControl: string,
	): Promise<Response> => {
		const asset = await readAsset(path, info);
		const headers: Record<string, string> = {
			"content-type": TYPES[extname(path)] ?? "application/octet-stream",
			"cache-control": cacheControl,
			etag: asset.etag,
			"x-content-type-options": "nosniff",
			...(extname(path) === ".html" ? CONSOLE_PAGE_HEADERS : {}),
		};
		if (asset.compressible) headers.vary = "Accept-Encoding";
		if (matchesEtag(request.headers.get("if-none-match"), asset.etag)) {
			return new Response(null, { status: 304, headers });
		}
		const encoding = asset.compressible ? negotiateEncoding(request.headers.get("accept-encoding")) : undefined;
		let body: Uint8Array<ArrayBuffer> = asset.raw;
		if (encoding !== undefined) {
			const compressed = await encodedOf(asset, encoding);
			if (compressed.byteLength < asset.raw.byteLength) {
				body = compressed;
				headers["content-encoding"] = encoding;
			}
		}
		headers["content-length"] = String(body.byteLength);
		return new Response(request.method === "HEAD" ? null : body, { headers });
	};

	const notFound = (request: Request, message = "Not found") =>
		new Response(request.method === "HEAD" ? null : message, {
			status: 404,
			headers: { "content-type": "text/plain; charset=utf-8", "cache-control": NO_STORE },
		});

	return async (request) => {
		if (request.method !== "GET" && request.method !== "HEAD") {
			return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
		}
		let path: string;
		try {
			path = decodeURIComponent(new URL(request.url).pathname);
		} catch {
			return new Response("Bad path", { status: 400 });
		}
		if (path.includes("\0")) return new Response("Bad path", { status: 400 });
		const target = resolve(base, `.${normalize(`/${path}`)}`);
		if (target !== base && !target.startsWith(`${base}${sep}`)) return notFound(request);
		if (!path.startsWith("/assets/") && extname(target) === "") {
			const info = await fileStat(index);
			if (info === undefined) return notFound(request, "The console has not been built");
			return serveFile(request, index, info, REVALIDATE);
		}
		const info = await fileStat(target);
		if (info === undefined) return notFound(request);
		// Vite fingerprints everything under assets/, so those never change.
		return serveFile(request, target, info, path.startsWith("/assets/") ? IMMUTABLE : REVALIDATE);
	};
}
