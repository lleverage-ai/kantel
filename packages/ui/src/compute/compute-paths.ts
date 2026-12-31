// The compute console's addresses: which page a path under its `base` names, the path of each page and of the one thing
// it is about, and what a page keeps in the query (a list's filters, a file browser's place, Egress's tab).

import { type EgressTab, SANDBOX_VIEWS, type SandboxView } from "./compute-model.ts";
import { EGRESS_LOG_PARAMS } from "./egress-filters.ts";
import { SANDBOX_FILTER_PARAMS } from "./sandbox-filters.ts";
import type { FilesAt } from "./snapshot-files.tsx";

export type ComputePage =
	| "sandboxes"
	| "snapshots"
	| "environments"
	| "templates"
	| "egress"
	| "keys"
	| "webhooks"
	| "telemetry"
	| "organisation"
	| "profile"
	| "billing"
	| "hosts"
	| "mounts"
	| "disks"
	| "runners"
	| "install"
	| "images"
	| "device";

export const COMPUTE_PAGES: readonly ComputePage[] = [
	"sandboxes",
	"snapshots",
	"environments",
	"templates",
	"egress",
	"keys",
	"webhooks",
	"telemetry",
	"organisation",
	"profile",
	"billing",
	"hosts",
	"mounts",
	"disks",
	"runners",
	"install",
	"images",
	"device",
];

/**
 * What a path under the console's base shows: a page, for Sandboxes and Snapshots the sandbox it's about, for Egress
 * the sandbox when it is one sandbox's rather than the account's, for a sandbox's page its tab or screen, and for
 * Environments the environment that's open.
 */
export type ComputeRoute = {
	readonly page: ComputePage;
	readonly sandboxId?: string;
	readonly sandboxView?: SandboxView;
	readonly environmentId?: string;
	/** Templates (experimental): the template that's open. */
	readonly templateId?: string;
};

/** The parts of a path under the base, decoded; undefined for one that can't be (`/sandboxes/%`). */
function pathParts(path: string): string[] | undefined {
	try {
		return path.split("/").filter(Boolean).map(decodeURIComponent);
	} catch {
		return undefined;
	}
}

/** The route for `pathname`, or undefined when it isn't under `base` or names no page. `base` itself is Sandboxes. */
export function parseComputePath(pathname: string, base = "/compute"): ComputeRoute | undefined {
	if (pathname !== base && !pathname.startsWith(`${base}/`)) return undefined;
	const parts = pathParts(pathname.slice(base.length));
	if (parts === undefined) return undefined;
	const [first, second, third] = parts;
	if (first === undefined) return { page: "sandboxes" };
	// The Egress proxy page's address before Egress was one page: a link to it still opens Egress.
	if (first === "proxy" && parts.length === 1) return { page: "egress" };
	if (!(COMPUTE_PAGES as readonly string[]).includes(first)) return undefined;
	const page = first as ComputePage;
	// A sandbox's page, and its tab or screen: /sandboxes/<id>/<view>.
	if (page === "sandboxes" && second !== undefined && parts.length <= 3) {
		if (third !== undefined && !(SANDBOX_VIEWS as readonly string[]).includes(third)) return undefined;
		return { page, sandboxId: second, sandboxView: (third ?? "overview") as SandboxView };
	}
	if (parts.length > 2) return undefined;
	if (page === "snapshots" && second !== undefined) return { page, sandboxId: second };
	if (page === "environments" && second !== undefined) return { page, environmentId: second };
	if (page === "templates" && second !== undefined) return { page, templateId: second };
	// Egress is the account's, or one sandbox's.
	if (page === "egress" && second !== undefined) return { page, sandboxId: second };
	return parts.length === 1 ? { page } : undefined;
}

/** Each page's name, as the window's title and a screen reader say it. */
export const PAGE_NAMES: Readonly<Record<ComputePage, string>> = {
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

/** A sandbox's view as its title says it after the sandbox's name; its overview is the sandbox itself. */
const VIEW_NAMES: Readonly<Record<Exclude<SandboxView, "overview">, string>> = {
	logs: "Logs",
	egress: "Egress",
	snapshots: "Snapshots",
	files: "Files",
	desktop: "Desktop",
	watch: "Desktop",
	browser: "Browser",
};

/** The one thing a route is about, by ID: a sandbox, an environment or a template. */
export const subjectOf = (route: ComputeRoute): string | undefined =>
	route.sandboxId ?? route.environmentId ?? route.templateId;

/**
 * What a route shows, in words: "Snapshots", or for one thing's page its name (`subject`, once read), and for a
 * sandbox's the view: "api-server: Desktop".
 */
export function routeTitle(route: ComputeRoute, subject?: string): string {
	const { page, sandboxView: view } = route;
	const named =
		page === "sandboxes" && route.sandboxId !== undefined
			? (subject ?? "Sandbox")
			: page === "environments" && route.environmentId !== undefined
				? (subject ?? "Environment")
				: page === "templates" && route.templateId !== undefined
					? (subject ?? "Template")
					: PAGE_NAMES[page];
	return view === undefined || view === "overview" ? named : `${named}: ${VIEW_NAMES[view]}`;
}

/**
 * Where switching accounts goes from `pathname`, or undefined to stay. An environment, or a sandbox's egress, belongs to
 * the account it was opened in: another account goes back to its list rather than showing (and editing) the last
 * one's under the new name.
 */
export function pathAfterAccountSwitch(pathname: string, base = "/compute"): string | undefined {
	const open = parseComputePath(pathname, base);
	if (open?.page === "environments" && open.environmentId !== undefined) return computePath("environments", base);
	if (open?.page === "templates" && open.templateId !== undefined) return computePath("templates", base);
	if ((open?.page === "egress" || open?.page === "sandboxes") && open.sandboxId !== undefined)
		return computePath("sandboxes", base);
	// A snapshot's files, or a sandbox's history, are the last account's: the new one's saved snapshots instead.
	if (open?.page === "snapshots") return computePath("snapshots", base);
	return undefined;
}

/** The path of a sandbox's page under `base`, or of one of its tabs or screens. */
export function sandboxPath(base: string, sandboxId: string, view: SandboxView = "overview"): string {
	const page = computePath("sandboxes", base, sandboxId);
	return view === "overview" ? page : `${page}/${view}`;
}

/**
 * The query of a screen's page, which opens in a new tab: `tabQuery`, what this tab runs on (its source and hosting,
 * as the app chose them when it started), and this address's `?theme`. Nothing of this page's own (`?new`, a file
 * browser's place, Egress's tab) goes with it.
 */
export function screenSearch(search: string, tabQuery = ""): string {
	const params = new URLSearchParams(tabQuery);
	const theme = new URLSearchParams(search).get("theme");
	if (theme !== null) params.set("theme", theme);
	const query = params.toString();
	return query === "" ? "" : `?${query}`;
}

/** Whether a sandbox's view is one of its screens, its desktop or browser: a page of its own, the whole window. */
export const isScreen = (view: SandboxView | undefined): boolean =>
	view === "desktop" || view === "watch" || view === "browser";

/** The address of a sandbox's view: a screen's carries the query a new tab needs (`screenSearch`). */
export function sandboxViewPath(base: string, sandboxId: string, view: SandboxView, query: string): string {
	const path = sandboxPath(base, sandboxId, view);
	return isScreen(view) ? `${path}${query}` : path;
}

/** The query parameters a file browser keeps in the address: the folder, the file open in it, and whose files. */
const FILES_PARAMS = ["path", "file", "snapshot"] as const;

/**
 * Where a file browser is, from the address's query, `?path=/home/user&file=notes.md`. `path=/` is the root; without
 * `path`, where the browser starts (an isolate's /workspace, a microVM's /home/user).
 */
export function filesAtOf(search: string): FilesAt {
	const params = new URLSearchParams(search);
	const named = params.get("path");
	const folder = named === null ? {} : { path: named.replace(/^\/+|\/+$/g, "") };
	const file = params.get("file") ?? "";
	return file === "" || file.includes("/") ? folder : { ...folder, file };
}

/** A place's folder as the address has it: the API's absolute path, `/home/user`, and `/` for the root. */
const pathParam = (at: FilesAt): string | undefined => (at.path === undefined ? undefined : `/${at.path}`);

/**
 * `search` with a file browser's place in it (`snapshot`, when given, says whose files), the rest kept (`?hosting`).
 * The folder is the API's absolute path, `/home/user`; where the browser starts has none.
 */
export function filesSearch(search: string, at: FilesAt, snapshot?: string): string {
	const params = new URLSearchParams(search);
	for (const name of FILES_PARAMS) params.delete(name);
	if (snapshot !== undefined) params.set("snapshot", snapshot);
	const path = pathParam(at);
	if (path !== undefined) params.set("path", path);
	if (at.file !== undefined) params.set("file", at.file);
	// The slashes in a path read as they are.
	const query = params.toString().replaceAll("%2F", "/");
	return query === "" ? "" : `?${query}`;
}

/** The path of a page under `base`, and of one sandbox's or environment's when `id` is given. */
export function computePath(page: ComputePage, base = "/compute", id?: string): string {
	return id === undefined ? `${base}/${page}` : `${base}/${page}/${encodeURIComponent(id)}`;
}

/**
 * The address of the account's Egress on `tab`. Every tab names itself, Log too: an address with a query of its own
 * replaces the current one (`?tab=rules`) when the console navigates, so one without would keep it. The rest of
 * `search` (`?hosting`) is kept.
 */
export function egressTabPath(tab: EgressTab, search: string, base = "/compute"): string {
	const params = new URLSearchParams(search);
	params.set("tab", tab);
	return `${computePath("egress", base)}?${params}`;
}

/**
 * What a list's filters add to the address: theirs, and the account they were chosen in, so the link shows whoever
 * opens it the same list. They are that page's alone, so an app going to another page drops them.
 */
const FILTER_PARAMS: readonly string[] = [...new Set([...SANDBOX_FILTER_PARAMS, ...EGRESS_LOG_PARAMS])];
export const LIST_PARAMS: readonly string[] = [...FILTER_PARAMS, "account"];

/** The address of a list's page with its filters as `set` leaves them, the rest of `search` (`?hosting`) kept. */
export function listAddress(
	path: string,
	search: string,
	accountId: string,
	set: (params: URLSearchParams) => void,
): string {
	const params = new URLSearchParams(search);
	set(params);
	if (FILTER_PARAMS.some((name) => params.has(name))) params.set("account", accountId);
	else params.delete("account");
	return params.size === 0 ? path : `${path}?${params}`;
}

/** What `?new` starts New sandbox from: a saved snapshot (`&from`), or a sandbox to be like (`&like`), by ID. */
export function newFrom(search: string): { from?: string; like?: string } {
	const params = new URLSearchParams(search);
	const [from, like] = [params.get("from"), params.get("like")];
	return { ...(from === null ? {} : { from }), ...(like === null ? {} : { like }) };
}

/** Goes to a path in the app without reloading the page; `replace`, in this one's place, so Back skips it. */
export type Navigate = (path: string, options?: { readonly replace?: boolean }) => void;
