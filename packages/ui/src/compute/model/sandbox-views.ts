// The tabs and screens a sandbox's page has.

/** A sandbox page's tabs and full-window screen views, kept here so the console router doesn't import SandboxPage. */
export type SandboxTab = "overview" | "logs" | "egress" | "snapshots" | "files";
export type SandboxScreenView = "desktop" | "watch" | "browser";
export type SandboxView = SandboxTab | SandboxScreenView;

/** Whether a sandbox's view is one of its screens, its desktop or browser: a page of its own, the whole window. */
export const isScreen = (view: SandboxView | undefined): view is SandboxScreenView =>
	view === "desktop" || view === "watch" || view === "browser";

export const SANDBOX_VIEWS: readonly SandboxView[] = [
	"overview",
	"logs",
	"egress",
	"snapshots",
	"files",
	"desktop",
	"watch",
	"browser",
];
