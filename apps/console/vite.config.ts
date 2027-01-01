// First: HARBOUR_GATEWAY and HARBOUR_DEV_EMAIL from before the rename still count.
import "@kantel/contracts/legacy-env";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { themeBootScript } from "@kantel/ui/theme-boot";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { devGateway } from "./scripts/dev-gateway.ts";

// The default theme's font files (@kantel/ui's src/tokens/fonts.css), which the dev server serves from their packages,
// outside this app. A build copies them into its assets.
const fromUi = createRequire(new URL("../../packages/ui/package.json", import.meta.url));
const fonts = ["@fontsource-variable/public-sans", "@fontsource/fragment-mono"].map((name) =>
	dirname(fromUi.resolve(`${name}/package.json`)),
);

/**
 * @kantel/ui's theme boot script, inline at the top of <head>: the first paint is in the theme this browser last
 * showed, with no flash of the default before the bundle loads.
 */
const themeBoot = (): Plugin => ({
	name: "kantel-theme-boot",
	transformIndexHtml: () => [{ tag: "script", children: themeBootScript, injectTo: "head" }],
});

/**
 * Preload the two above-the-fold latin variable fonts (`Public Sans` for UI copy and `Fragment Mono` for sandbox IDs)
 * right from `index.html`, so they download in parallel with the entry script instead of waiting for CSS parse and layout.
 */
const ABOVE_FOLD_FONTS = ["public-sans-latin-wght-normal-", "fragment-mono-latin-400-normal-"] as const;
const preloadFonts = (): Plugin => ({
	name: "kantel-preload-fonts",
	transformIndexHtml: {
		order: "post",
		handler(_html, ctx) {
			if (ctx.bundle === undefined) return [];
			return Object.keys(ctx.bundle)
				.filter((file) => file.endsWith(".woff2") && ABOVE_FOLD_FONTS.some((prefix) => file.includes(prefix)))
				.sort()
				.map((file) => ({
					tag: "link",
					attrs: {
						rel: "preload",
						href: `/${file}`,
						as: "font",
						type: "font/woff2",
						crossorigin: "",
					},
					injectTo: "head" as const,
				}));
		},
	},
});

/**
 * The built page's own policy. It runs the build's scripts and the inline one above, by its hash, and no other, so
 * markup that got into the page could still not act as the person signed in. Everything else comes from the page's own
 * origin (calls and event streams, styles, fonts, images), whichever that is, as a build doesn't know where it will be
 * served. Two things don't:
 * - A sandbox's screen is a frame at the deployment's public address, or the address a host gives it, which needn't be
 *   the one this page was opened at.
 * - Connecting GitHub runners posts a form to GitHub, which may send an organisation's people on to their own sign-in.
 *   Browsers hold a form's redirects to `form-action` too, so that isn't set: no list of addresses would be right.
 *
 * Not for `pnpm dev`, whose scripts are inline. What may frame the page is a header's to say (`CONSOLE_PAGE_HEADERS`).
 */
const pagePolicy = (): Plugin => ({
	name: "kantel-page-policy",
	apply: "build",
	transformIndexHtml: {
		order: "post",
		handler(html) {
			// Its hash is of what stands in the page, to the letter.
			if (!html.includes(`<script>${themeBootScript}</script>`))
				throw new Error("The theme's script isn't in the page as is");
			const boot = createHash("sha256").update(themeBootScript).digest("base64");
			const content = [
				"default-src 'self'",
				`script-src 'self' 'sha256-${boot}'`,
				"frame-src http: https:",
				"object-src 'none'",
				"base-uri 'none'",
			].join("; ");
			return [
				{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content }, injectTo: "head-prepend" as const },
			];
		},
	},
});

export default defineConfig(() => ({
	// `pnpm dev` forwards /v1 to a local gateway; KANTEL_GATEWAY points it elsewhere, and KANTEL_DEV_EMAIL signs in as
	// another invited person than the dev admin.
	plugins: [
		themeBoot(),
		preloadFonts(),
		pagePolicy(),
		// @kantel/ui's components are styled with Tailwind utilities, built from its src/tokens/tailwind.css.
		tailwindcss(),
		react(),
		devGateway(process.env.KANTEL_GATEWAY ?? "http://127.0.0.1:8787", process.env.KANTEL_DEV_EMAIL || undefined),
	],
	server: {
		host: "127.0.0.1",
		port: 5173,
		fs: { allow: [".", ...fonts] },
	},
	build: {
		rolldownOptions: {
			output: {
				codeSplitting: {
					groups: [
						// Consolidate shared UI primitives and small compute helpers used by the shell and Sandboxes
						// into one shared chunk instead of ~15 tiny 1–6 kB files that add HTTP/1.1 round trips on 3G.
						{
							name: "ui-shared",
							test: /packages\/ui\/src\/(?:primitives\/(?:button|controls|dialog|format|icons|load|lucide|menu|sidebar|side-scroll|spinner|stale-build|status|surface|tab-bar|time|tooltip|form-layout|popover-placement|clock)|compute\/(?:[a-z]+\/)?(?:parts|base-outdated|pool-picker|template-summary|live-usage|sandbox-actions))\./,
							minShareCount: 2,
							priority: 10,
						},
					],
				},
			},
		},
	},
	preview: { host: "127.0.0.1", port: 4173 },
	test: {
		environment: "node",
		include: ["src/**/*.test.ts"],
	},
}));
