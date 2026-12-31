import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ComputeConsole } from "./compute-console.tsx";
import {
	COMPUTE_PAGES,
	computePath,
	egressTabPath,
	parseComputePath,
	pathAfterAccountSwitch,
	routeTitle,
	sandboxPath,
	screenSearch,
} from "./compute-paths.ts";

describe("a screen's page in a new tab", () => {
	it("carries what this tab runs on and the address's theme, and nothing of the page's own", () => {
		expect(screenSearch("")).toBe("");
		expect(screenSearch("?theme=dark&path=/home/user&file=a.md&new", "source=recorded")).toBe(
			"?source=recorded&theme=dark",
		);
		// What the tab runs on, not what the address says now: it was chosen once, when the app started.
		expect(screenSearch("?hosting=hosted", "hosting=self-hosted&data=sample")).toBe("?hosting=self-hosted&data=sample");
	});
});

describe("the window's title", () => {
	const titleOf = (path: string, subject?: string) => {
		const route = parseComputePath(path, "");
		return route === undefined ? undefined : routeTitle(route, subject);
	};

	it("is the page's name, each page its own", () => {
		expect(titleOf("/")).toBe("Sandboxes");
		expect(titleOf("/keys")).toBe("API keys");
		const titles = COMPUTE_PAGES.map((page) => routeTitle({ page }));
		expect(new Set(titles).size).toBe(COMPUTE_PAGES.length);
	});

	it("is a sandbox's name, with its tab or screen, so its Desktop and Browser tell apart in tabs of their own", () => {
		expect(titleOf("/sandboxes/sbx_7f3k", "api-server")).toBe("api-server");
		expect(titleOf("/sandboxes/sbx_7f3k/logs", "api-server")).toBe("api-server: Logs");
		expect(titleOf("/sandboxes/sbx_7f3k/desktop", "api-server")).toBe("api-server: Desktop");
		expect(titleOf("/sandboxes/sbx_7f3k/browser", "api-server")).toBe("api-server: Browser");
		expect(titleOf("/environments/env_1", "backend-dev")).toBe("backend-dev");
		// Until its name is read, what it is.
		expect(titleOf("/sandboxes/sbx_7f3k/desktop")).toBe("Sandbox: Desktop");
		expect(titleOf("/templates/tpl_1")).toBe("Template");
	});
});

describe("Egress's tabs", () => {
	it("names every tab in the address, Log too, keeping the rest of the query", () => {
		expect(egressTabPath("log", "?tab=rules")).toBe("/compute/egress?tab=log");
		expect(egressTabPath("settings", "")).toBe("/compute/egress?tab=settings");
		expect(egressTabPath("rules", "?hosting=hosted&tab=log", "")).toBe("/egress?hosting=hosted&tab=rules");
	});
});

describe("the compute console's paths", () => {
	it("opens on Sandboxes at its base", () => {
		expect(parseComputePath("/compute")).toEqual({ page: "sandboxes" });
		expect(parseComputePath("/compute/")).toEqual({ page: "sandboxes" });
	});

	it("reads back every page it makes a path for", () => {
		for (const page of COMPUTE_PAGES) expect(parseComputePath(computePath(page))).toEqual({ page });
	});

	it("opens Egress at the old Egress proxy page's address", () => {
		expect(parseComputePath("/compute/proxy")).toEqual({ page: "egress" });
		expect(parseComputePath("/proxy", "")).toEqual({ page: "egress" });
		expect(parseComputePath("/compute/proxy/extra")).toBeUndefined();
	});

	it("carries the environment that's open, and the sandbox whose egress is", () => {
		const env = computePath("environments", "/compute", "env_backend");
		expect(env).toBe("/compute/environments/env_backend");
		expect(parseComputePath(env)).toEqual({ page: "environments", environmentId: "env_backend" });
		expect(parseComputePath(computePath("egress", "/compute", "sbx_4d8n"))).toEqual({
			page: "egress",
			sandboxId: "sbx_4d8n",
		});
		expect(parseComputePath("/compute/environments/env_backend/extra")).toBeUndefined();
	});

	it("carries a sandbox's page, its tab and its screens", () => {
		expect(sandboxPath("/compute", "sbx_7f3k")).toBe("/compute/sandboxes/sbx_7f3k");
		expect(parseComputePath("/compute/sandboxes/sbx_7f3k")).toEqual({
			page: "sandboxes",
			sandboxId: "sbx_7f3k",
			sandboxView: "overview",
		});
		for (const view of ["logs", "egress", "snapshots", "files", "desktop", "watch", "browser"] as const) {
			const path = sandboxPath("/compute", "sbx_7f3k", view);
			expect(path).toBe(`/compute/sandboxes/sbx_7f3k/${view}`);
			expect(parseComputePath(path)).toEqual({ page: "sandboxes", sandboxId: "sbx_7f3k", sandboxView: view });
		}
		expect(parseComputePath("/compute/sandboxes/sbx_7f3k/nowhere")).toBeUndefined();
		expect(parseComputePath("/compute/sandboxes/sbx_7f3k/logs/more")).toBeUndefined();
		expect(pathAfterAccountSwitch("/compute/sandboxes/sbx_7f3k/desktop")).toBe("/compute/sandboxes");
	});

	it("carries the sandbox whose snapshots are open", () => {
		const path = computePath("snapshots", "/compute", "sbx_7f3k2m9q");
		expect(path).toBe("/compute/snapshots/sbx_7f3k2m9q");
		expect(parseComputePath(path)).toEqual({ page: "snapshots", sandboxId: "sbx_7f3k2m9q" });
	});

	it("leaves an environment or a sandbox's egress for its list when the account changes", () => {
		expect(pathAfterAccountSwitch("/compute/environments/env_backend")).toBe("/compute/environments");
		expect(pathAfterAccountSwitch("/compute/egress/sbx_4d8n")).toBe("/compute/sandboxes");
		// The account's Egress is every account's: it stays.
		expect(pathAfterAccountSwitch("/compute/egress")).toBeUndefined();
		expect(pathAfterAccountSwitch("/compute/environments")).toBeUndefined();
		expect(pathAfterAccountSwitch("/compute/keys")).toBeUndefined();
		// A snapshot's files (`?snapshot=`) or a sandbox's history are the last account's: the new one's saved list.
		expect(pathAfterAccountSwitch("/compute/snapshots")).toBe("/compute/snapshots");
		expect(pathAfterAccountSwitch("/compute/snapshots/sbx_4d8n")).toBe("/compute/snapshots");
		expect(pathAfterAccountSwitch("/environments/env_backend", "")).toBe("/environments");
	});

	it("leaves paths that aren't its own", () => {
		expect(parseComputePath("/")).toBeUndefined();
		expect(parseComputePath("/computer")).toBeUndefined();
		expect(parseComputePath("/compute/sessions")).toBeUndefined();
		expect(parseComputePath("/compute/keys/extra")).toBeUndefined();
	});

	it("names no page for an address that can't be decoded", () => {
		for (const path of ["/sandboxes/%", "/%", "/environments/%E0%A4%A"])
			expect(parseComputePath(path, "")).toBeUndefined();
		expect(parseComputePath("/sandboxes/a%20b", "")).toMatchObject({ sandboxId: "a b" });
	});

	it("says an address that names no page isn't found, with a way to Sandboxes and nothing selected", () => {
		const at = (pathname: string) =>
			renderToStaticMarkup(createElement(ComputeConsole, { pathname, base: "", navigate: () => undefined }));
		for (const path of ["/sandboxes/%", "/nowhere", "/keys/extra"]) {
			const page = at(path);
			expect(page).toContain("Page not found");
			expect(page).toMatch(/<a[^>]*href="\/sandboxes"[^>]*><span[^>]*>Go to Sandboxes/);
			expect(page).not.toContain("aria-current");
		}
		expect(at("/")).toContain("aria-current");
		expect(at("/")).not.toContain("Page not found");
	});

	it("follows another base", () => {
		expect(computePath("hosts", "/admin/compute")).toBe("/admin/compute/hosts");
		expect(parseComputePath("/admin/compute/hosts", "/admin/compute")).toEqual({ page: "hosts" });
	});
});
