import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { cliLoginCommand, type SandboxKind } from "../compute-model.ts";
import { SandboxSsh } from "./sandbox-ssh.tsx";

// Commands carry <wbr> break hints after a path's slashes, and each word in an unbreakable span; the text read is
// the command without them.
const render = (cliLogin?: string, kind: SandboxKind = "microvm") =>
	renderToStaticMarkup(
		createElement(SandboxSsh, {
			source: { sshKey: async () => ({ command: "ssh" }), ...(cliLogin === undefined ? {} : { cliLogin }) },
			sandbox: { id: "sbx_3ucrku3aio", kind },
			now: 0,
			// The CLI's setup is folded on the page; open, so its lines can be read.
			cliSetupOpen: true,
		}),
	)
		.replaceAll("<wbr/>", "")
		.replace(/<span class="whitespace-nowrap">([^<]*)<\/span>/g, "$1");

describe("cliLoginCommand", () => {
	it("needs no --url for the hosted gateway, which kantel login uses by default", () => {
		expect(cliLoginCommand("https://app.kantel.dev")).toBe("kantel login");
		expect(cliLoginCommand("https://app.kantel.dev/")).toBe("kantel login");
		expect(cliLoginCommand("https://kantel.example.com")).toBe("kantel login --url https://kantel.example.com");
	});
});

describe("SandboxSsh", () => {
	it("says to sign the CLI in to this Kantel once, under the install line, when the page has a gateway", () => {
		const html = render("kantel login --url https://app.kantel.dev");
		expect(html).toContain("kantel ssh sbx_3ucrku3aio");
		expect(html).toContain("curl -fsSL https://kantel.dev/cli.sh | sh");
		expect(html).toContain("Install it, then sign it in to this Kantel once:");
		expect(html.indexOf("kantel login --url https://app.kantel.dev")).toBeGreaterThan(html.indexOf("cli.sh"));
		expect(html.indexOf("kantel agent setup")).toBeGreaterThan(html.indexOf("kantel login"));
	});

	it("gives an isolate the same command and set-up, as a shell, with no plain ssh, which it has no server for", () => {
		const html = render("kantel login", "isolate");
		expect(html).toContain("kantel ssh sbx_3ucrku3aio");
		expect(html).toContain("Set up the Kantel CLI");
		expect(html).not.toContain("SSH");
		expect(html).not.toContain("Without the Kantel CLI");
	});

	it("has no sign-in line where the CLI serves the page", () => {
		const html = render();
		expect(html).not.toContain("kantel login");
		expect(html).not.toContain("sign it in");
	});
});
