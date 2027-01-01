// Opens the built console in headless Chromium under its own content policy (vite.config.ts's `pagePolicy`), and fails on
// anything the policy stops. `pnpm dev` runs without it, so what it doesn't allow (a script, a font, a frame) would
// otherwise first go missing once deployed.
//
// Every page is opened on the compute API over its stub backend, and again on the sample data, which fills those the stub
// has nothing for. Then the sign-in screen, and a sandbox's screen: a frame from an origin that isn't the console's.
//   pnpm --filter @kantel/console build && node apps/console/scripts/policy-check.ts [--jobs 4] [--chromium path]

import { readFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { parseArgs } from "node:util";
import { createComputeApi } from "@kantel/compute";
import { createMemoryBundleStore } from "@kantel/compute/bundles";
import { createStubBackend } from "@kantel/compute/stub";
import type { UnauthenticatedResponse } from "@kantel/contracts";
import { CONSOLE_PAGE_HEADERS } from "@kantel/contracts/console-page";
import type { ComputePage } from "@kantel/ui";
import { type Browser, type BrowserContextOptions, chromium, type Page } from "playwright-core";

const { values } = parseArgs({
	options: {
		build: { type: "string", default: new URL("../dist/", import.meta.url).pathname },
		chromium: { type: "string", default: process.env.CHROMIUM ?? "/usr/bin/chromium" },
		jobs: { type: "string", default: "4" },
	},
});

/**
 * Every page, by the heading it opens under: what fails has another, and so has Sandboxes, which opens for a page not
 * offered. A record, so that a new one missing here is a type error.
 */
const PAGES: Readonly<Record<ComputePage, string>> = {
	sandboxes: "Sandboxes",
	snapshots: "Snapshots",
	environments: "Environments",
	templates: "Templates",
	egress: "Egress",
	keys: "API keys",
	webhooks: "Webhooks",
	telemetry: "OpenTelemetry",
	organisation: "Organisation",
	profile: "Profile",
	billing: "Plan and billing",
	hosts: "Hosts",
	mounts: "Mounts",
	disks: "Disks",
	runners: "Runners",
	install: "Install",
	images: "Images",
	device: "Sign in a device",
};

/** What each source doesn't have, which opens Sandboxes instead: the other has it. */
const NOT_ON: { readonly api: readonly ComputePage[]; readonly sample: readonly ComputePage[] } = {
	api: ["billing"],
	sample: ["templates", "runners"],
};

/** The page's own heading, or a settings page's under that of the settings; a badge may follow its words. */
const headed = (heading: string): string => `main >> role=heading[name=/^${heading}/]`;

/** What a page opens on, what has to show before it counts as opened, and what else to do there. */
interface Visit {
	readonly name: string;
	readonly path: string;
	readonly shows: string;
	readonly signedOut?: boolean;
	readonly act?: (page: Page) => Promise<void>;
}

const TYPES: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".webmanifest": "application/manifest+json",
};

async function listen(listener: RequestListener): Promise<{ origin: string; close: () => void }> {
	const server = createServer(listener);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => {
			server.close();
			server.closeAllConnections();
		},
	};
}

const SIGNED_OUT: UnauthenticatedResponse = {
	error: { code: "unauthenticated", message: "Sign in", signIn: ["email_otp", "github", "google"] },
};

/** The console as a gateway serves it: its build, with the page's headers, and the API on the same origin. */
async function serveConsole(build: string, screen: string) {
	const api = createComputeApi({
		backend: {
			...createStubBackend(),
			openDesktop: async () => ({ url: screen, embedUrl: screen }),
		},
		authenticatePerson: async () => ({ userId: "u_ada", name: "Ada", superAdmin: true }),
		templates: true,
		stickyDisks: true,
		githubRunners: {},
		mounts: { bundles: createMemoryBundleStore() },
		baseImages: { indexUrl: "https://images.kantel.test/index.json", index: async () => undefined },
		fetch: async () => new Response(null, { status: 204 }),
	});
	const answer = async (request: Request): Promise<Response> => {
		const { pathname } = new URL(request.url);
		if (pathname === "/v1/me") {
			return Response.json({
				actor: { kind: "human", userId: "u_ada" },
				organisationId: "org_1",
				method: "email_otp",
				name: "Ada",
				roles: [{ role: "admin" }],
			});
		}
		// Signed in by the gateway, as Access does at the edge.
		request.headers.set("authorization", "Bearer person");
		if (pathname.startsWith("/v1/"))
			return (await api.fetch(request)) ?? Response.json({ error: { code: "not_found" } }, { status: 404 });
		const asset = extname(pathname) !== "";
		const file = join(build, asset ? normalize(pathname) : "index.html");
		const bytes = await readFile(file).catch(() => undefined);
		if (bytes === undefined) return new Response("Not found", { status: 404 });
		return new Response(new Uint8Array(bytes), {
			headers: {
				"content-type": TYPES[extname(file)] ?? "application/octet-stream",
				...(asset ? {} : CONSOLE_PAGE_HEADERS),
			},
		});
	};
	const server = await listen((incoming, outgoing) => {
		const gone = new AbortController();
		outgoing.on("close", () => gone.abort());
		void (async () => {
			const method = incoming.method ?? "GET";
			const body =
				method === "GET" || method === "HEAD"
					? undefined
					: await new Response(Readable.toWeb(incoming) as BodyInit).arrayBuffer();
			const response = await answer(
				new Request(new URL(incoming.url ?? "/", server.origin), {
					method,
					headers: incoming.headers as Record<string, string>,
					signal: gone.signal,
					...(body === undefined ? {} : { body }),
				}),
			);
			outgoing.writeHead(response.status, Object.fromEntries(response.headers));
			if (response.body === null) outgoing.end();
			else
				Readable.fromWeb(response.body as ReadableStream)
					.on("error", () => outgoing.destroy())
					.pipe(outgoing);
		})().catch(() => outgoing.destroy());
	});
	return {
		origin: server.origin,
		close: async () => {
			server.close();
			await api.close();
		},
	};
}

/** A running sandbox with a desktop, made on the API as the console makes one. */
async function makeSandbox(origin: string): Promise<string> {
	const made = await fetch(`${origin}/v1/sandboxes`, {
		method: "POST",
		headers: { "content-type": "application/json", origin },
		body: JSON.stringify({ name: "policy", type: "microvm" }),
	});
	if (!made.ok) throw new Error(`The stub made no sandbox: ${made.status} ${await made.text()}`);
	const { id } = (await made.json()) as { id: string };
	for (let tries = 0; tries < 100; tries += 1) {
		const { state } = (await (await fetch(`${origin}/v1/sandboxes/${id}`)).json()) as { state: string };
		if (state === "running") return id;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("The stub's sandbox never ran");
}

/** What the policy stopped while `visit` was open, and why it couldn't be opened, if it couldn't. */
async function open(browser: Browser, origin: string, visit: Visit, options: BrowserContextOptions): Promise<string[]> {
	const context = await browser.newContext(options);
	const found: string[] = [];
	try {
		await context.exposeBinding("policyStopped", (_source, what: string) => {
			if (!found.includes(what)) found.push(what);
		});
		await context.addInitScript(() => {
			document.addEventListener(
				"securitypolicyviolation",
				({ effectiveDirective, blockedURI, sourceFile, lineNumber }) => {
					const where = sourceFile ? `, at ${sourceFile}:${lineNumber}` : "";
					(window as unknown as { policyStopped(what: string): void }).policyStopped(
						`${effectiveDirective} stopped ${blockedURI}${where}`,
					);
				},
			);
		});
		if (visit.signedOut === true) {
			await context.route("**/v1/{me,whoami}", (route) => route.fulfill({ status: 401, json: SIGNED_OUT }));
		}
		const page = await context.newPage();
		page.setDefaultTimeout(10_000);
		await page.goto(`${origin}${visit.path}`);
		await page.locator(visit.shows).first().waitFor();
		await visit.act?.(page);
		// What it loads once it shows: its lists, and the chunks it reads ahead.
		await page.waitForTimeout(500);
	} catch (error) {
		found.push(`didn't open: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
	} finally {
		await context.close();
	}
	return found;
}

const screen = await listen((_request, response) => {
	response.writeHead(200, { "content-type": TYPES[".html"] });
	response.end("<!doctype html><title>Screen</title><h1>The sandbox's screen</h1>");
});
const served = await serveConsole(values.build, screen.origin);
const browser = await chromium.launch({ executablePath: values.chromium, args: ["--no-sandbox"] });
let failed = 0;
try {
	const sandbox = await makeSandbox(served.origin);
	const visits: Visit[] = [
		{ name: "Sign in", path: "/", shows: 'input[type="email"]', signedOut: true },
		...(Object.entries(PAGES) as [ComputePage, string][]).flatMap(([page, heading]) => [
			...(NOT_ON.api.includes(page) ? [] : [{ name: page, path: `/${page}`, shows: headed(heading) }]),
			...(NOT_ON.sample.includes(page)
				? []
				: [{ name: `${page}, on the sample data`, path: `/${page}?hosting=hosted`, shows: headed(heading) }]),
		]),
		...["overview", "logs", "egress", "snapshots", "files"].map((view) => ({
			name: `a sandbox's ${view}`,
			path: `/sandboxes/${sandbox}/${view}`,
			shows: headed("policy"),
		})),
		{
			name: "a file, on the sample data",
			path: "/sandboxes/sbx_7f3k2m9qa1/files?hosting=hosted&path=home/user/app&file=package.json",
			shows: "code span[class^=hljs]",
		},
		{
			name: "a sandbox's metrics, on the sample data",
			path: "/sandboxes?hosting=hosted",
			shows: headed(PAGES.sandboxes),
			act: async (page) => {
				await page
					.getByRole("button", { name: /^Metrics of/ })
					.first()
					.click();
				await page.getByRole("dialog").getByRole("slider").waitFor();
			},
		},
		{
			name: "a sandbox's screen",
			path: `/sandboxes/${sandbox}/desktop`,
			shows: "iframe",
			act: (page) => page.frameLocator("iframe").getByText("The sandbox's screen").waitFor(),
		},
	];
	const jobs = Math.max(1, Number(values.jobs) || 1);
	let next = 0;
	const job = async () => {
		for (let visit = visits[next++]; visit !== undefined; visit = visits[next++]) {
			const found = await open(browser, served.origin, visit, { viewport: { width: 1280, height: 900 } });
			if (found.length > 0) failed += 1;
			console.log(`${found.length === 0 ? "pass" : "FAIL"}  ${visit.name}`);
			for (const what of found) console.log(`      ${what}`);
		}
	};
	await Promise.all(Array.from({ length: jobs }, job));
	// That it sees what the policy stops at all: a script of markup's own, which the policy is there for.
	const stopped = await open(
		browser,
		served.origin,
		{
			name: "",
			path: "/",
			shows: headed(PAGES.sandboxes),
			act: (page) =>
				page.evaluate(() => {
					document.body.append(Object.assign(document.createElement("script"), { textContent: "0" }));
				}),
		},
		{},
	);
	if (!stopped.some((what) => what.startsWith("script-src"))) {
		failed += 1;
		console.log(
			`FAIL  the page has no policy that stops an inline script: ${stopped.join("; ") || "nothing was stopped"}`,
		);
	}
} finally {
	await browser.close();
	await served.close();
	screen.close();
}
process.exitCode = failed === 0 ? 0 : 1;
