/** Ports, desktop, browser and SSH. */
import {
	BrowserAccess,
	DesktopAccess,
	ExposedPort,
	ExposedPortList,
	ExposePortBody,
	PortPath,
	SandboxPath,
	SshAccess,
	SshAccessBody,
	ViewAccessBody,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, readErrors, scope } from "./common.ts";

export const listPorts = defineRoute({
	operationId: "listPorts",
	method: "GET",
	path: "/sandboxes/{sandboxId}/ports",
	tag: "access",
	summary: "List a sandbox's public ports",
	description: describe(scope("access")),
	params: SandboxPath,
	answer: { status: 200, description: "The ports.", schema: ExposedPortList },
	errors: readErrors,
});

export const exposePort = defineRoute({
	operationId: "exposePort",
	method: "POST",
	path: "/sandboxes/{sandboxId}/ports",
	tag: "access",
	summary: "Expose a port",
	description: describe(
		"Gives a port in the sandbox an HTTPS URL through its host's tunnel. The app must listen on the port; on",
		"`0.0.0.0` or `localhost` both work. Exposing it again answers its URL.",
		scope("access"),
	),
	params: SandboxPath,
	body: ExposePortBody,
	idempotent: true,
	answer: { status: 201, description: "The port's URL.", schema: ExposedPort },
	errors: [...changeErrors, "not_supported"],
});

export const hidePort = defineRoute({
	operationId: "hidePort",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/ports/{port}",
	tag: "access",
	summary: "Hide a port",
	description: describe("Its URL stops working at once.", scope("access")),
	params: PortPath,
	answer: { status: 204, description: "Hidden." },
	errors: readErrors,
});

export const openSsh = defineRoute({
	operationId: "openSsh",
	method: "POST",
	path: "/sandboxes/{sandboxId}/ssh",
	tag: "access",
	summary: "Get SSH access",
	description: describe(
		"Lets a key in to the sandbox's SSH gateway for a while, and answers the command that connects. microVMs only.",
		scope("access"),
	),
	params: SandboxPath,
	body: SshAccessBody,
	answer: { status: 201, description: "How to connect.", schema: SshAccess },
	errors: [...changeErrors, "not_supported"],
});

export const openDesktop = defineRoute({
	operationId: "openDesktop",
	method: "POST",
	path: "/sandboxes/{sandboxId}/desktop",
	tag: "access",
	summary: "Open the desktop",
	description: describe(
		"A short-lived URL that streams the sandbox's Linux desktop to a browser, to watch or drive. microVMs only.",
		scope("access"),
	),
	params: SandboxPath,
	body: ViewAccessBody,
	answer: { status: 201, description: "The desktop's URL.", schema: DesktopAccess },
	errors: [...changeErrors, "not_supported"],
});

export const openBrowser = defineRoute({
	operationId: "openBrowser",
	method: "POST",
	path: "/sandboxes/{sandboxId}/browser",
	tag: "access",
	summary: "Open the browser",
	description: describe(
		"Starts the sandbox's Chromium if it isn't running, and answers a live view URL and a CDP URL for Playwright or",
		"Puppeteer. microVMs only.",
		scope("access"),
	),
	params: SandboxPath,
	body: ViewAccessBody,
	answer: { status: 201, description: "The browser's URLs.", schema: BrowserAccess },
	errors: [...changeErrors, "not_supported"],
});

export const accessRoutes = { listPorts, exposePort, hidePort, openSsh, openDesktop, openBrowser } as const;
