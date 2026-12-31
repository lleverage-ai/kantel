import { describe, expect, it } from "vitest";
import { lintPackage, lintSource } from "./token-lint.ts";

describe("token and copy lint", () => {
	it("passes on the whole package", () => {
		const findings = lintPackage(new URL("..", import.meta.url).pathname);
		expect(findings.map((finding) => `${finding.file}:${finding.line} ${finding.rule}`)).toEqual([]);
	});

	it("finds raw colours and sizes in component CSS", () => {
		const css = [
			".a {",
			"  color: #fff;",
			"  background: rgb(0 0 0 / 0.5);",
			"  padding: 12px;",
			"  border-color: white;",
			"}",
		].join("\n");
		expect(lintSource("src/x.css", css).map((finding) => finding.line)).toEqual([2, 3, 4, 5]);
	});

	it("allows raw values in the tokens file, in comments and in media and container queries", () => {
		expect(lintSource("src/tokens/tokens.css", ":root { --x: #fff; --y: 12px; }")).toEqual([]);
		expect(lintSource("src/x.css", "/* was #fff and 12px */\n.a { color: var(--kt-text); }")).toEqual([]);
		expect(lintSource("src/x.css", "@media (max-width: 600px) {")).toEqual([]);
		expect(lintSource("src/x.css", "@container kt-form (min-width: 36rem) {")).toEqual([]);
		expect(lintSource("src/x.css", "  animation: kt-spin 0.9s linear infinite;")).toHaveLength(1);
		expect(lintSource("src/x.css", "  transition: opacity 120ms;")).toHaveLength(1);
		expect(lintSource("src/x.css", "  transition: opacity var(--kt-duration-fast) var(--kt-ease);")).toEqual([]);
		expect(lintSource("src/x.css", ".kt-icons { display: flex; }")).toEqual([]);
		expect(lintSource("src/x.css", '[data-label="2s"] { display: flex; }')).toEqual([]);
		expect(lintSource("src/x.css", "@keyframes kt-spin-2s {")).toEqual([]);
	});

	it("requires token font sizes and radii", () => {
		expect(lintSource("src/x.css", "  font-size: 1.2em;")).toHaveLength(1);
		expect(lintSource("src/x.css", "  border-radius: 50%;")).toHaveLength(1);
		expect(lintSource("src/x.css", "  border-radius: var(--kt-radius);")).toEqual([]);
	});

	it("refuses capitals and letter spacing outside the label-caps utility", () => {
		expect(lintSource("src/x.css", "  text-transform: uppercase;\n  letter-spacing: 0.06em;")).toHaveLength(2);
		expect(lintSource("src/x.tsx", '<th className="text-xs uppercase" />')).toHaveLength(1);
		expect(lintSource("src/x.tsx", '<th className="sm:tracking-wide text-xs" />')).toHaveLength(1);
		for (const tracking of ["[0.06em]", "[.06em]", "(--kt-tracking-label)", "(length:--kt-tracking-label)", "0.5"]) {
			expect(lintSource("src/x.tsx", `<th className="text-xs data-[on=yes]:tracking-${tracking}" />`)).toHaveLength(1);
		}
		expect(lintSource("src/x.tsx", '<th className="label-caps text-muted" />')).toEqual([]);
		expect(lintSource("src/x.tsx", "<p>Use uppercase letters only.</p>")).toEqual([]);
	});

	it("refuses `:has()` on an attribute", () => {
		expect(lintSource("src/x.css", '.a:has([aria-expanded="true"]) .b {')).toHaveLength(1);
		expect(lintSource("src/x.css", ".a:has(.b) {")).toEqual([]);
		for (const variant of [
			"group-has-aria-expanded/row:flex",
			"has-data-open:flex",
			"has-[.b_[aria-expanded=true]]:flex",
		]) {
			expect(lintSource("src/x.tsx", `<div className="${variant}" />`)).toHaveLength(1);
		}
		expect(lintSource("src/x.tsx", '<div className="has-[.b]:flex kt-list-row-has-actions" />')).toEqual([]);
		expect(lintSource("src/x.tsx", '<div className="aria-expanded:flex data-[open]:flex" />')).toEqual([]);
	});

	it("refuses arrows and middle dots in rendered text, and raw values in TSX", () => {
		expect(lintSource("src/x.tsx", "<Button>Open in vault →</Button>")).toHaveLength(1);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the template is the source text under test.
		expect(lintSource("src/x.tsx", "<span>{`${a} · ${b}`}</span>")).toHaveLength(1);
		expect(lintSource("src/x.tsx", '<div style={{ color: "#0a0a0a" }} />')).toHaveLength(1);
		expect(lintSource("src/x.tsx", '<div style={{ width: "12px" }} />')).toHaveLength(1);
		expect(lintSource("src/x.tsx", '<div style={{ width: "var(--kt-card-width)" }} />')).toEqual([]);
		expect(lintSource("src/x.tsx", "<div style={{ padding: 12 }} />")).toHaveLength(1);
		expect(lintSource("src/x.tsx", "<div style={{ marginTop: 0.5, gap: 4 }} />")).toHaveLength(1);
		expect(lintSource("src/x.tsx", "<div style={{ margin: 0, lineHeight: 1.4, flex: 1 }} />")).toEqual([]);
		expect(lintSource("src/x.tsx", '<div style={{ transition: "opacity 200ms" }} />')).toHaveLength(1);
		expect(lintSource("src/x.tsx", "<div style={{ padding: 12.0 }} />")).toHaveLength(1);
		expect(lintSource("src/x.tsx", "<div style={{ opacity: 0.5, flex: 1 }} />")).toEqual([]);
		expect(lintSource("src/x.tsx", '<div style={{ animationName: "kt-spin-2s" }} />')).toEqual([]);
		expect(lintSource("src/x.ts", "const point = { left: 1, top: 2 };")).toEqual([]);
		expect(lintSource("src/x.tsx", "// a comment about 12px and → arrows")).toEqual([]);
	});

	it("refuses arbitrary raw values in Tailwind classes, and allows token utilities", () => {
		expect(lintSource("src/x.tsx", '<div className="p-[13px]" />')).toHaveLength(1);
		expect(lintSource("src/x.tsx", '<div className="flex max-w-[40rem]" />')).toHaveLength(1);
		expect(lintSource("src/x.tsx", '<div className="hover:bg-[#fff]" />')).toHaveLength(1);
		expect(lintSource("src/x.tsx", '<div className="text-[rgb(0_0_0)]" />')).toHaveLength(1);
		expect(lintSource("src/x.ts", 'const row = "transition-opacity duration-[150ms]";')).toHaveLength(1);
		expect(
			lintSource(
				"src/x.tsx",
				'<div className="flex gap-2 px-0.5 bg-canvas text-muted rounded-panel size-control-sm" />',
			),
		).toEqual([]);
		expect(lintSource("src/x.tsx", '<div className="z-(--kt-z-float) duration-(--kt-duration-fast)" />')).toEqual([]);
		expect(lintSource("src/x.tsx", '<div className="grid-cols-[auto_1fr] w-[60%]" />')).toEqual([]);
		expect(lintSource("src/tokens/tailwind.css", "\t--spacing: 0.25rem;")).toEqual([]);
	});
});
