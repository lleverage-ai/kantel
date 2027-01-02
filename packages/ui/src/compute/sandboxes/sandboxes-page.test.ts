import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { MenuEntry } from "../../primitives/menu.tsx";
import {
	autoStopText,
	FOLLOWED_POLL_MS,
	HOST_CHECK_POLL_MS,
	HOST_UNREACHABLE_LABEL,
	type HostChoice,
	idleStopText,
	type Pool,
	type Sandbox,
	type SandboxState,
	sandboxActions,
	sandboxesPollMs,
	sandboxMachineText,
	sandboxStep,
	showsCpu,
	stoppedByText,
	stopsInOrIdleText,
	stopsInText,
	type Template,
} from "../compute-model.ts";
import { API_SERVER, createComputeFixtures, FIXTURE_NOW, LLEVERAGE } from "../fixtures.ts";
import { SandboxStateLabel } from "../parts.tsx";
import { SettingsFrame } from "../settings-nav.tsx";
import { sampleTemplates } from "../templates/template-fixtures.ts";
import { sandboxTimeline } from "./logs-timeline.ts";
import {
	hostOptions,
	hostProblem,
	hostsInPool,
	newSandboxInput,
	newSandboxType,
	poolChoices,
	poolSent,
	requestedTemplate,
} from "./new-sandbox-form.ts";
import { canRestartOnLatest, type StopInMenu, useSandboxMenu, whyNoSave } from "./sandbox-actions.tsx";
import { filesShown } from "./sandbox-files.tsx";
import {
	allFilterCounts,
	creatorCount,
	creatorFilters,
	creatorText,
	filterCounts,
	filtered,
	hostFilters,
	labelFilters,
	labelValue,
	NO_FILTERS,
	poolFilters,
	type SandboxFilters,
	STATE_FILTERS,
	sandboxesShown,
	TYPE_FILTERS,
} from "./sandbox-filters.ts";
import { forkIsLeft, whyNoFork, whyNoForkFrom } from "./sandbox-fork.ts";
import type { SandboxTab } from "./sandbox-page.tsx";
import { shortId } from "./sandbox-row-cells.tsx";
import { Failure, failureOf } from "./sandbox-row-failure.tsx";
import { AUTO_STOP_CHOICES, autoStopChoices, IDLE_STOP_CHOICES, stopChoices } from "./sandbox-stops.tsx";
import { filtersOffered } from "./sandbox-toolbar.tsx";
import { sandboxViewShown } from "./sandbox-view.ts";
import { quickSandbox } from "./sandboxes-new.tsx";
import { SandboxesPage } from "./sandboxes-page.tsx";
import { mergeSandboxes } from "./sandboxes-read.ts";

const box = (name: string, state: SandboxState): Sandbox => ({
	id: `sbx_${name}`,
	name,
	hostname: "",
	accountId: "org_test",
	kind: "microvm",
	state,
	createdAt: 0,
	createdBy: "",
	usage: [],
});

/** Says what a sandbox's menu offers: its row's, or its page's, where Stop has a button unless it's a phone's. */
function MenuProbe({
	sandbox,
	stop,
	busy,
	onEntries,
}: {
	sandbox: Sandbox;
	stop: StopInMenu;
	busy: "resume" | undefined;
	onEntries: (entries: readonly MenuEntry[]) => void;
}) {
	const { sandboxes: source, snapshots } = createComputeFixtures();
	const nothing = () => undefined;
	const calls = { source, save: snapshots.save, onLike: nothing, onChange: nothing, asked: () => 0, onNotice: nothing };
	onEntries(useSandboxMenu(sandbox, calls, { act: async () => undefined, busy, rename: nothing }, stop).entries);
	return null;
}

function menuOf(sandbox: Sandbox, stop: StopInMenu = "always", busy?: "resume"): readonly MenuEntry[] {
	let entries: readonly MenuEntry[] = [];
	const onEntries = (offered: readonly MenuEntry[]) => {
		entries = offered;
	};
	renderToStaticMarkup(createElement(MenuProbe, { sandbox, stop, busy, onEntries }));
	return entries;
}

const idsOf = (entries: readonly MenuEntry[]) => entries.map(({ id }) => id);

describe("a sandbox's logs", () => {
	it("puts its commands, its making and its snapshots in one timeline, newest first", () => {
		const sandbox = {
			...box("api", "running"),
			createdAt: 100,
			createdBy: "Ada",
			environments: [{ id: "e", name: "dev" }],
		};
		const silent = { stdout: "", stderr: "", outputCut: false };
		const timeline = sandboxTimeline(
			sandbox,
			[
				{ id: "cmd_a", command: "ls", startedAt: 300, by: "Ada", state: "running", ...silent },
				{ id: "cmd_b", command: "make", startedAt: 500, state: "exited", exitCode: 2, by: "", ...silent },
			],
			[
				{ id: "snap_1", sandboxId: sandbox.id, takenAt: 200, reason: "manual", sizeBytes: 0, expiresAt: 0 },
				{ id: "snap_2", sandboxId: sandbox.id, takenAt: 400, reason: "stop", sizeBytes: 0, expiresAt: 0 },
			],
			[
				{ id: "evt_1", at: 350, type: "sandbox.oom_kill", reason: "Its kernel killed a process." },
				{ id: "evt_2", at: 340, type: "sandbox.upgraded" },
				{ id: "evt_5", at: 320, type: "sandbox.error", reason: "its host was removed" },
				// Said already, or another tab's.
				{ id: "evt_3", at: 100, type: "sandbox.created" },
				{ id: "evt_4", at: 330, type: "sandbox.git_signed" },
			],
		);
		expect(timeline.map((entry) => (entry.kind === "command" ? entry.command.command : entry.text))).toEqual([
			"make",
			"Stopped, snapshot taken",
			"Its kernel killed a process.",
			"Upgraded to a microVM",
			"Failed: its host was removed",
			"ls",
			"Snapshot taken",
			"Created",
		]);
	});

	it("names the sandbox a fork came from, and not its environments, which change after it's made", () => {
		const made = (sandbox: Pick<Sandbox, "environments" | "forkedFrom">) => {
			const [entry] = sandboxTimeline({ ...box("api", "running"), ...sandbox }, [], [], []);
			return entry?.kind === "event" ? entry.text : undefined;
		};
		const dev = [{ id: "e", name: "dev" }];
		expect(made({ environments: dev, forkedFrom: "sbx_parent" })).toBe("Forked from sbx_parent");
		expect(made({ forkedFrom: "sbx_parent" })).toBe("Forked from sbx_parent");
		expect(made({ environments: dev })).toBe("Created");
		expect(made({})).toBe("Created");
	});
});

describe("a sandbox's page", () => {
	const tabs: readonly SandboxTab[] = ["overview", "logs", "snapshots", "files"];

	it("says when its idle stop comes while it runs, and that it stopped it once it has", () => {
		const running = { state: "running" as const, idleStopMinutes: 30, idleStopsAt: FIXTURE_NOW + 24 * MINUTE };
		expect(idleStopText(running, FIXTURE_NOW)).toBe("Idle stop in 24m");
		expect(idleStopText(running, FIXTURE_NOW + HOUR)).toBe("Idle stop now");
		expect(idleStopText({ state: "running" }, FIXTURE_NOW)).toBeUndefined();
		expect(idleStopText({ ...running, state: "stopped" }, FIXTURE_NOW)).toBeUndefined();
		expect(stoppedByText({ state: "stopped", stopReason: "idle-stop", idleStopMinutes: 30 })).toBe(
			"Stopped after 30m unused",
		);
		expect(stoppedByText({ state: "stopped", stopReason: "auto-stop" })).toBe("Stopped by its auto-stop");
		// Someone stopped it: nothing to say.
		expect(stoppedByText({ state: "stopped" })).toBeUndefined();
		expect(stoppedByText({ state: "running", stopReason: "idle-stop" })).toBeUndefined();
	});

	it("shows Browser and Desktop in the console, and Overview where it has none to show", () => {
		const running = { windows: true, known: true, tabs };
		for (const screen of ["desktop", "watch", "browser"] as const) {
			expect(sandboxViewShown(screen, running)).toBe(screen);
			// Nothing to show once it's known to have none.
			expect(sandboxViewShown(screen, { ...running, windows: false })).toBe("overview");
			expect(sandboxViewShown(screen, { ...running, windows: false, known: false })).toBe(screen);
		}
		expect(sandboxViewShown("logs", running)).toBe("logs");
		expect(sandboxViewShown("egress", running)).toBe("overview");
	});

	it("reads a running sandbox's files from its host, and a stopped one's from its latest snapshot", () => {
		const source = {
			files: {
				list: async () => ({ items: [] }),
				read: async () => ({ bytes: new Uint8Array(), size: 0 }),
			},
		};
		const running = { state: "running" as const };
		const snapshot = { id: "snap_1", takenAt: 0 };
		const stopped = { ...running, state: "stopped" as const, snapshot };
		expect(filesShown(running, source)).toBe("live");
		expect(filesShown(stopped, source)).toBe("snapshot");
		expect(filesShown({ ...running, state: "stopped" }, source)).toBe("none");
		expect(filesShown(running, {})).toBe("none");
		// One whose guest agent doesn't answer shows its snapshot's, as a stopped one does.
		expect(filesShown({ ...stopped, state: "running", unresponsive: "It is out of memory" }, source)).toBe("snapshot");
		// So does one whose host isn't connected.
		expect(filesShown({ ...stopped, state: "running", hostUnreachable: true }, source)).toBe("snapshot");
	});
});

describe("a sandbox whose host isn't connected", () => {
	const label = (sandbox: Pick<Sandbox, "state" | "unresponsive" | "hostUnreachable">) =>
		renderToStaticMarkup(createElement(SandboxStateLabel, { sandbox })).replace(/<[^>]+>/g, "");

	it("shows Host unreachable in place of a state its host could have changed, and keeps stopped and error", () => {
		for (const state of ["starting", "running", "stopping", "paused"] as const) {
			expect(label({ state, hostUnreachable: true })).toBe(HOST_UNREACHABLE_LABEL);
		}
		expect(label({ state: "stopped", hostUnreachable: true })).toBe("Stopped");
		expect(label({ state: "error", hostUnreachable: true })).toBe("Error");
		// Its host being away says more than its guest agent not answering, which can't be known now.
		expect(label({ state: "running", hostUnreachable: true, unresponsive: "It is out of memory" })).toBe(
			HOST_UNREACHABLE_LABEL,
		);
		expect(label({ state: "running" })).toBe("Running");
	});

	it("offers only Stop: connecting, forking, resuming and recovering all need its host", () => {
		expect(sandboxActions("running", false, true)).toEqual({
			connect: false,
			stop: true,
			pause: false,
			resume: false,
			fork: false,
			recover: false,
		});
		expect(sandboxActions("paused", false, true)).toMatchObject({ stop: true, resume: false });
		expect(sandboxActions("stopped", false, true)).toMatchObject({ stop: false, resume: false, fork: false });
		expect(sandboxActions("error", false, true)).toMatchObject({ resume: false, recover: false });
		expect(sandboxActions("running")).toMatchObject({ connect: true, fork: true });
	});

	it("offers no Save snapshot or Restart on latest base, which need the host that holds its disk", () => {
		// On a base six days behind.
		const { base } = API_SERVER;
		const snapshot = { id: "snap_1", takenAt: 0 };
		expect(whyNoSave({ state: "stopped", snapshot })).toBeUndefined();
		expect(whyNoSave({ state: "running", snapshot, hostUnreachable: true })).toBe("Host unreachable");
		expect(canRestartOnLatest({ state: "running", base })).toBe(true);
		expect(canRestartOnLatest({ state: "running", base, hostUnreachable: true })).toBe(false);
		expect(canRestartOnLatest({ state: "stopped", base, hostUnreachable: true })).toBe(false);
	});

	it("says why Save snapshot and Fork can't be chosen: a running one's disk is saved without a snapshot of it", () => {
		const snapshot = { id: "snap_1", takenAt: 0 };
		expect(whyNoSave({ state: "running" })).toBeUndefined();
		expect(whyNoSave({ state: "starting" })).toBe("No snapshot yet");
		expect(whyNoFork({ state: "running", snapshot })).toBeUndefined();
		// Copied as it is now, so with no snapshot too; any other is copied from its newest.
		expect(whyNoFork({ state: "running" })).toBeUndefined();
		for (const state of ["stopped", "paused", "error"] as const) {
			expect(whyNoFork({ state, snapshot })).toBeUndefined();
			expect(whyNoFork({ state })).toBe("No snapshot yet");
		}
		expect(whyNoFork({ state: "stopping", snapshot })).toBe("Stopping");
		expect(whyNoFork({ state: "running", snapshot, unresponsive: "It stopped answering." })).toBe("Unresponsive");
		expect(whyNoFork({ state: "stopped", snapshot, hostUnreachable: true })).toBe("Host unreachable");
		// From a snapshot in its history, only its host matters.
		for (const state of ["starting", "running", "stopping", "stopped", "error"] as const) {
			expect(whyNoForkFrom({ state })).toBeUndefined();
		}
		expect(whyNoForkFrom({ state: "running", hostUnreachable: true })).toBe("Host unreachable");
		expect(whyNoForkFrom({ state: "lost" })).toBe("Lost");
	});

	it("is read again every 15 seconds, as is any running one, so a missed word of its host is put right", () => {
		expect(sandboxesPollMs([{ state: "running" }], 1_000)).toBe(HOST_CHECK_POLL_MS);
		expect(sandboxesPollMs([{ state: "stopped", hostUnreachable: true }], 1_000)).toBe(HOST_CHECK_POLL_MS);
		// With none that runs, or none at all, one made elsewhere still comes to show, whatever became of the feed.
		expect(sandboxesPollMs([{ state: "stopped" }, { state: "error" }], 1_000)).toBe(FOLLOWED_POLL_MS);
		expect(sandboxesPollMs([], 1_000)).toBe(FOLLOWED_POLL_MS);
		expect(sandboxesPollMs([], 1_000, true)).toBeUndefined();
		// Anything between states is read sooner, frozen or not.
		expect(sandboxesPollMs([{ state: "running" }, { state: "starting" }], 1_000)).toBe(1_000);
		expect(sandboxesPollMs([{ state: "starting" }], 1_000, true)).toBe(1_000);
		// A story's page, frozen at one time, isn't read again for its host.
		expect(sandboxesPollMs([{ state: "running", hostUnreachable: true }], 1_000, true)).toBeUndefined();
		expect(HOST_CHECK_POLL_MS).toBe(15_000);
	});
});

describe("a sandbox's menu", () => {
	it("has the same on its row and its page, Rename among it, but for Stop, which has a button on a wide page", () => {
		const row = idsOf(menuOf(API_SERVER));
		expect(row.slice(0, 6)).toEqual(["stop", "pause", "sep-stop", "like", "rename", "fork"]);
		expect(idsOf(menuOf(API_SERVER, "able"))).toEqual(row);
		expect(idsOf(menuOf(API_SERVER, "never"))).toEqual(row.filter((id) => id !== "stop"));
	});

	it("keeps Stop on a stopped one's row, greyed, so the menu keeps its shape, and leaves it out of a phone's page", () => {
		const stopped = box("api", "stopped");
		expect(menuOf(stopped)[0]).toMatchObject({ id: "stop", disabled: true });
		expect(idsOf(menuOf(stopped, "able"))[0]).toBe("like");
	});

	it("says why of everything it greys, in words the item's own name can't be read on into", () => {
		const whys = (sandbox: Sandbox, busy?: "resume") =>
			Object.fromEntries(
				menuOf({ ...sandbox, pausable: true }, "always", busy).flatMap((entry) =>
					entry.kind === "item" && entry.disabled === true ? [[entry.id, entry.detail]] : [],
				),
			);
		const stopped: Sandbox = { ...API_SERVER, state: "stopped", snapshot: { id: "snap_1", takenAt: 1 } };
		const off = "Not running";
		expect(whys(stopped)).toEqual({ stop: off, pause: off, "auto-stop": off, "idle-stop": off });
		expect(whys(stopped, "resume")).toMatchObject({ stop: "Starting", pause: "Starting" });
		expect(whys({ ...stopped, state: "error" })).toMatchObject({ "auto-stop": off, move: "Error" });
		expect(whys({ ...API_SERVER, hostUnreachable: true })).toEqual({
			pause: "Host unreachable",
			fork: "Host unreachable",
			save: "Host unreachable",
			move: "Host unreachable",
		});
		expect(whys({ ...API_SERVER, unresponsive: "No answer." })).toMatchObject({ pause: "Unresponsive" });
		// Nothing greyed goes unexplained, whatever the state.
		for (const state of ["starting", "stopping", "moving", "paused", "stopped", "error", "running"] as const)
			for (const kind of ["microvm", "isolate"] as const)
				for (const why of Object.values(whys({ ...API_SERVER, state, kind }))) expect(why).toBeTruthy();
	});

	it("waits for a call on its way before another stop, pause or recovery", () => {
		const greyed = (busy?: "resume") =>
			menuOf({ ...box("api", "error"), pausable: true }, "always", busy).flatMap((entry) =>
				entry.kind === "item" && ["stop", "pause", "recover"].includes(entry.id) && entry.disabled === true
					? [entry.id]
					: [],
			);
		expect(greyed()).toEqual(["stop", "pause"]);
		expect(greyed("resume")).toEqual(["stop", "pause", "recover"]);
	});
});

describe("a sandbox lost with its host", () => {
	const lost = { ...API_SERVER, state: "lost" as const };

	it("says Lost, and why under its row", () => {
		const label = renderToStaticMarkup(createElement(SandboxStateLabel, { sandbox: lost })).replace(/<[^>]+>/g, "");
		expect(label).toBe("Lost");
		expect(failureOf({ state: "lost", error: "Its host stayed disconnected." })).toBe(
			"Its host stayed disconnected. Its files went with it.",
		);
		expect(failureOf({ state: "lost" })).toBe("Its host was lost. Its files went with it.");
	});

	it("offers a new one like it beside why, where one can be made", () => {
		const shown = (onLike: (() => void) | undefined) =>
			renderToStaticMarkup(
				createElement(Failure, {
					sandbox: lost,
					text: "",
					step: undefined,
					act: () => {},
					calls: { source: createComputeFixtures().sandboxes, onNotice: () => {}, onLike },
					busy: undefined,
				}),
			);
		expect(shown(() => {})).toContain("New like this");
		expect(shown(undefined)).not.toContain("button");
	});

	it("offers nothing the API refuses: no way in, start, fork or recovery, and only New like this and Delete in its menu", () => {
		expect(sandboxActions("lost")).toEqual({
			connect: false,
			stop: false,
			pause: false,
			resume: false,
			fork: false,
			recover: false,
		});
		expect(idsOf(menuOf(lost))).toEqual(["like", "delete"]);
	});

	it("has a filter of its own, and counts under neither Error nor Running", () => {
		const all = [box("gone", "lost"), box("broken", "error"), box("up", "running")];
		const shown = (state: SandboxFilters["state"]) =>
			sandboxesShown(all, { ...NO_FILTERS, state }, 0).map((each) => each.name);
		expect(shown("lost")).toEqual(["gone"]);
		expect(shown("error")).toEqual(["broken"]);
		expect(shown("running")).toEqual(["up"]);
		expect(filterCounts(all, NO_FILTERS, "state", STATE_FILTERS, 0).get("lost")).toBe(1);
	});

	it("is read again only now and then, nor for its usage", () => {
		expect(sandboxesPollMs([{ state: "lost" }], 1_000)).toBe(FOLLOWED_POLL_MS);
		expect(showsCpu({ state: "lost" })).toBe(false);
	});
});

describe("the sandboxes list", () => {
	it("reads usage live while a sandbox runs or has just failed, isolates and new ones too, never for a stopped one", () => {
		expect(showsCpu({ state: "running" })).toBe(true);
		expect(showsCpu({ state: "stopping" })).toBe(true);
		expect(showsCpu({ state: "error" })).toBe(true);
		for (const state of ["stopped", "paused", "starting"] as const) expect(showsCpu({ state })).toBe(false);
	});

	it("leaves the type of New's sandbox to Kantel, in the one call that makes it", async () => {
		expect(quickSandbox("acc_1")).toEqual({ accountId: "acc_1", kind: "auto", autoStopMinutes: 60 });
	});

	it("filters by state and by a trimmed, case-blind search, and shows everything with no search", () => {
		const all = [
			box("api-server", "running"),
			box("API-worker", "paused"),
			box("eval", "error"),
			box("web", "stopped"),
		];
		const names = (list: readonly Sandbox[]) => list.map((each) => each.name);
		const shown = (state: SandboxFilters["state"], search: string) =>
			names(sandboxesShown(all, { ...NO_FILTERS, state, search }, 0));
		expect(shown("all", "")).toEqual(["api-server", "API-worker", "eval", "web"]);
		expect(shown("all", "  api ")).toEqual(["api-server", "API-worker"]);
		// Paused counts as stopped; a failed one only under Error.
		expect(shown("stopped", "")).toEqual(["API-worker", "web"]);
		expect(shown("error", "")).toEqual(["eval"]);
		expect(shown("running", "api")).toEqual(["api-server"]);
	});

	it("searches a sandbox's address and ID as well as its name", () => {
		const all = [
			{ ...box("api", "running"), id: "sbx_9f2k7d1q", hostname: "api.acme.kantel.dev" },
			{ ...box("web", "running"), id: "sbx_33aa", hostname: "web.acme.kantel.dev" },
		];
		const names = (search: string) => sandboxesShown(all, { ...NO_FILTERS, search }, 0).map((each) => each.name);
		expect(names("9F2K")).toEqual(["api"]);
		expect(names("acme.kantel")).toEqual(["api", "web"]);
		expect(names("web.acme")).toEqual(["web"]);
	});

	it("filters by the latest snapshot's age and by type, and counts each option with the others as they are", () => {
		const now = 10 * DAY;
		const all: Sandbox[] = [
			{ ...box("fresh", "running"), snapshot: { id: "snp_1", takenAt: now - HOUR } },
			{ ...box("old", "stopped"), snapshot: { id: "snp_2", takenAt: now - 3 * DAY } },
			{ ...box("never", "running"), kind: "isolate" },
		];
		const names = (filters: Partial<SandboxFilters>) =>
			sandboxesShown(all, { ...NO_FILTERS, ...filters }, now).map((each) => each.name);
		expect(names({ snapshot: "day" })).toEqual(["fresh"]);
		expect(names({ snapshot: "older" })).toEqual(["old"]);
		expect(names({ snapshot: "none" })).toEqual(["never"]);
		expect(names({ type: "isolate" })).toEqual(["never"]);
		expect(names({ type: "microvm", state: "running" })).toEqual(["fresh"]);
		// A snapshot whose time the source doesn't say is in no age's filter, only Any's.
		const unknown = [...all, { ...box("undated", "stopped"), snapshot: { id: "snp_3" } }];
		const shown = (filters: Partial<SandboxFilters>) =>
			sandboxesShown(unknown, { ...NO_FILTERS, ...filters }, now).map((each) => each.name);
		expect(shown({ snapshot: "day" })).toEqual(["fresh"]);
		expect(shown({ snapshot: "older" })).toEqual(["old"]);
		expect(shown({ snapshot: "none" })).toEqual(["never"]);
		expect(shown({})).toContain("undated");
		const counts = filterCounts(all, { ...NO_FILTERS, state: "running" }, "type", TYPE_FILTERS, now);
		expect([...counts]).toEqual([
			["all", 2],
			["microvm", 1],
			["isolate", 1],
		]);
	});

	it("filters by who made it, offering You first, and says You for the viewer's and names an API key", () => {
		const made = (name: string, kind: "user" | "api_key", id: string, by: string): Sandbox => ({
			...box(name, "running"),
			createdBy: by,
			creator: { kind, id },
		});
		const all = [
			made("mine", "user", "usr_me", "Tom Davies"),
			made("theirs", "user", "usr_ada", "Ada Lovelace"),
			made("ci", "api_key", "key_ci", "ci-runner"),
			made("also-mine", "user", "usr_me", "Tom Davies"),
		];
		const names = (creator: string) => sandboxesShown(all, { ...NO_FILTERS, creator }, 0).map((each) => each.name);
		expect(names("all")).toEqual(["mine", "theirs", "ci", "also-mine"]);
		expect(names("usr_me")).toEqual(["mine", "also-mine"]);
		expect(names("key_ci")).toEqual(["ci"]);
		expect(filtered({ ...NO_FILTERS, creator: "usr_me" })).toBe(true);
		// A story's filters from before Created by leave it out: anyone.
		const { creator: _, ...older } = NO_FILTERS;
		expect(filtered(older)).toBe(false);
		expect(sandboxesShown(all, older, 0)).toHaveLength(4);

		expect(creatorText(all[0] as Sandbox, "usr_me")).toBe("You");
		expect(creatorText(all[1] as Sandbox, "usr_me")).toBe("Ada Lovelace");
		expect(creatorText(all[2] as Sandbox, "usr_me")).toBe("ci-runner (API key)");
		// Without the viewer, a person's own are named like anyone's.
		expect(creatorText(all[0] as Sandbox, undefined)).toBe("Tom Davies");

		const options = creatorFilters(all, "usr_me");
		expect(options).toEqual([
			{ value: "all", label: "Anyone" },
			{ value: "usr_me", label: "You" },
			{ value: "usr_ada", label: "Ada Lovelace" },
			{ value: "key_ci", label: "ci-runner (API key)" },
		]);
		expect([...filterCounts(all, NO_FILTERS, "creator", options, 0)]).toEqual([
			["all", 4],
			["usr_me", 2],
			["usr_ada", 1],
			["key_ci", 1],
		]);
		// You stays an option where the viewer made none, so it can say none are theirs.
		expect(creatorFilters([all[1] as Sandbox], "usr_me").map((option) => option.label)).toEqual([
			"Anyone",
			"You",
			"Ada Lovelace",
		]);
	});

	it("filters by pool, host and label, each option counted and named", () => {
		const placed = (
			name: string,
			poolId: string | undefined,
			hostId: string | undefined,
			labels?: Record<string, string>,
		): Sandbox => ({
			...box(name, "running"),
			...(poolId === undefined ? {} : { poolId }),
			...(hostId === undefined ? {} : { hostId, hostName: hostId.replace("hst_", "") }),
			...(labels === undefined ? {} : { labels }),
		});
		const all = [
			placed("a", "pool_ci", "hst_ci_1", { team: "platform", ticket: "LLE-1" }),
			placed("b", "pool_ci", "hst_ci_2", { team: "research" }),
			placed("c", "pool_default", "hst_home"),
			placed("d", undefined, undefined, { team: "platform" }),
		];
		const names = (filters: Partial<SandboxFilters>) =>
			sandboxesShown(all, { ...NO_FILTERS, ...filters }, 0).map((each) => each.name);
		expect(names({ pool: "pool_ci" })).toEqual(["a", "b"]);
		expect(names({ host: "hst_home" })).toEqual(["c"]);
		const platform = labelValue("team", "platform");
		expect(names({ label: platform })).toEqual(["a", "d"]);
		expect(names({ pool: "pool_ci", label: platform })).toEqual(["a"]);
		// A label's key alone, or a value under another key, isn't the label.
		expect(names({ label: "team" })).toEqual([]);
		expect(names({ label: labelValue("ticket", "platform") })).toEqual([]);
		expect(filtered({ ...NO_FILTERS, host: "hst_home" })).toBe(true);
		// Filters from before these leave them out: any.
		const { pool: _p, host: _h, label: _l, ...older } = NO_FILTERS;
		expect(filtered(older)).toBe(false);
		expect(sandboxesShown(all, older, 0)).toHaveLength(4);

		const pools = poolFilters(all, new Map([["pool_ci", "ci"]]));
		// A pool the account's list doesn't name goes by its ID.
		expect(pools).toEqual([
			{ value: "all", label: "Any pool" },
			{ value: "pool_ci", label: "ci" },
			{ value: "pool_default", label: "pool_default" },
		]);
		expect([...filterCounts(all, NO_FILTERS, "pool", pools, 0)]).toEqual([
			["all", 4],
			["pool_ci", 2],
			["pool_default", 1],
		]);
		expect(hostFilters(all).map((option) => option.label)).toEqual(["Any host", "ci_1", "ci_2", "home"]);
		expect(labelFilters(all)).toEqual([
			{ value: "all", label: "Any label" },
			{ value: platform, label: "team=platform" },
			{ value: labelValue("team", "research"), label: "team=research" },
			{ value: labelValue("ticket", "LLE-1"), label: "ticket=LLE-1" },
		]);
		// Labels that read the same as key=value stay apart, and each matches only its own sandbox.
		const lookalikes = [
			placed("x", undefined, undefined, { "a=b": "c" }),
			placed("y", undefined, undefined, { a: "b=c" }),
		];
		const options = labelFilters(lookalikes);
		expect(options.map((option) => option.label)).toEqual(["Any label", "a=b=c", "a=b=c"]);
		expect(
			options.slice(1).map((option) => sandboxesShown(lookalikes, { ...NO_FILTERS, label: option.value }, 0).length),
		).toEqual([1, 1]);
		// The chosen one stays an option when no sandbox has it any more, so the menu still says what it filters by.
		expect(poolFilters([], new Map([["pool_gone", "gone"]]), "pool_gone").map((option) => option.label)).toEqual([
			"Any pool",
			"gone",
		]);
		expect(hostFilters([], "hst_gone").map((option) => option.label)).toEqual(["Any host", "hst_gone"]);
		// A host's name, once seen, outlasts its last sandbox.
		expect(hostFilters([], "hst_gone", new Map([["hst_gone", "old-box"]])).map((option) => option.label)).toEqual([
			"Any host",
			"old-box",
		]);
		expect(labelFilters([], labelValue("team", "gone"))).toEqual([
			{ value: "all", label: "Any label" },
			{ value: labelValue("team", "gone"), label: "team=gone" },
		]);
	});

	it("counts down to auto-stop in minutes, and in seconds for its last", () => {
		const running = { state: "running" as const };
		expect(stopsInText({ ...running, stopsAt: 52 * MINUTE }, 0)).toBe("52m");
		expect(stopsInText({ ...running, stopsAt: 9 * MINUTE }, 0)).toBe("9m");
		expect(stopsInText({ ...running, stopsAt: MINUTE + 1 }, 0)).toBe("2m");
		expect(stopsInText({ ...running, stopsAt: MINUTE }, 0)).toBe("1m");
		expect(stopsInText({ ...running, stopsAt: 44_001 }, 0)).toBe("45s");
		expect(stopsInText({ ...running, stopsAt: 0 }, 0)).toBe("Now");
		expect(stopsInText(running, 0)).toBe("Always on");
		expect(stopsInText({ state: "stopped", stopsAt: 5 * MINUTE }, 0)).toBe("–");
	});

	it("names its idle stop on a phone only where that is the shorter", () => {
		const running = { state: "running", idleStopMinutes: 30 } as const;
		expect(stopsInOrIdleText({ ...running, stopsAt: 52 * MINUTE }, 0)).toBe("52m or 30m idle");
		expect(stopsInOrIdleText({ ...running, stopsAt: 30 * MINUTE }, 0)).toBe("30m");
		expect(stopsInOrIdleText({ ...running, stopsAt: 9 * MINUTE }, 0)).toBe("9m");
		expect(stopsInOrIdleText({ ...running, stopsAt: 0 }, 0)).toBe("Now");
		expect(stopsInOrIdleText({ ...running, autoStopMinutes: null }, 0)).toBe("30m idle");
		expect(stopsInOrIdleText({ state: "starting", autoStopMinutes: 60, idleStopMinutes: 30 }, 0)).toBe(
			"1h or 30m idle",
		);
		expect(stopsInOrIdleText({ state: "stopped", stopsAt: 52 * MINUTE, idleStopMinutes: 30 }, 0)).toBe("–");
		expect(stopsInOrIdleText({ state: "running", stopsAt: 52 * MINUTE }, 0)).toBe("52m");
	});

	it("says what stops a sandbox by itself, and Always on only where nothing does", () => {
		const says = (sandbox: Parameters<typeof stopsInText>[0]) => [
			stopsInText(sandbox, 0),
			autoStopText(sandbox, 0),
			idleStopText(sandbox, 0),
		];
		const at = { stopsAt: 52 * MINUTE, autoStopMinutes: 60 };
		const idle = { idleStopMinutes: 30, idleStopsAt: 24 * MINUTE };
		expect(says({ state: "running", ...at })).toEqual(["52m", "Stops in 52m", undefined]);
		expect(says({ state: "running", ...at, ...idle })).toEqual(["52m", "Stops in 52m", "Idle stop in 24m"]);
		expect(says({ state: "running", autoStopMinutes: null, ...idle })).toEqual([
			"30m idle",
			undefined,
			"Idle stop in 24m",
		]);
		expect(says({ state: "running", autoStopMinutes: null })).toEqual(["Always on", "Always on", undefined]);
		// The API has no time for one that starts, only its limits.
		expect(says({ state: "starting", autoStopMinutes: 60 })).toEqual(["1h", "Stops 1h after it starts", undefined]);
		expect(says({ state: "starting", autoStopMinutes: 60, idleStopMinutes: 30 })).toEqual([
			"1h",
			"Stops 1h after it starts",
			"Idle stop after 30m",
		]);
		expect(says({ state: "starting", autoStopMinutes: null, idleStopMinutes: 30 })).toEqual([
			"30m idle",
			undefined,
			"Idle stop after 30m",
		]);
		expect(says({ state: "starting", autoStopMinutes: null })).toEqual(["Always on", "Always on", undefined]);
		// Not known: an older gateway's while it starts, or one running with a limit and no time.
		expect(says({ state: "starting" })).toEqual(["–", undefined, undefined]);
		expect(says({ state: "running", autoStopMinutes: 60 })).toEqual(["–", undefined, undefined]);
	});

	it("lists a starting sandbox as the machine it asked for, never a sample size", () => {
		// A custom 4 vCPU, 16 GB microVM while it starts: no size names it, and its host hasn't said.
		const custom: Sandbox = { ...box("dev", "starting"), shape: { vcpus: 4, memoryGb: 16 } };
		expect(sandboxMachineText(custom)).toBe("MicroVM, 4 vCPU, 16 GB");
		// A fork of it while it starts: its source's machine, recorded from the moment it was made.
		const fork: Sandbox = {
			...custom,
			id: "sbx_fork",
			forkedFrom: custom.id,
			resources: { vcpus: 4, memoryGb: 16, diskGb: 50 },
		};
		expect(sandboxMachineText(fork)).toBe("MicroVM, 4 vCPU, 16 GB");
		// Nothing known yet (a named size its host hasn't placed): unknown, not a size's sample figures.
		expect(sandboxMachineText(box("named", "starting"))).toBe("MicroVM, –");
	});

	it("says what went wrong under a failed or unresponsive row, and leaves a host that's away to its state", () => {
		expect(failureOf({ state: "error", error: "Out of disk." })).toBe("Out of disk.");
		// An error with no words still has a line to put its button on.
		expect(failureOf({ state: "error" })).toBe("It stopped working.");
		expect(failureOf({ state: "running", unresponsive: "No answer." })).toBe("No answer.");
		expect(failureOf({ state: "running", unresponsive: "No answer.", hostUnreachable: true })).toBeUndefined();
		expect(failureOf({ state: "running" })).toBeUndefined();
	});

	it("offers one step for a sandbox that isn't running, the one Kantel names, with Recover in the menu of one that failed", () => {
		const resumeFirst = { first: "resume", recover: true };
		expect(sandboxStep({ state: "error", nextStep: "resume" })).toEqual(resumeFirst);
		expect(sandboxStep({ state: "error", nextStep: "recover" })).toEqual({ first: "recover", recover: false });
		expect(sandboxStep({ state: "error", nextStep: "delete" })).toEqual({ first: undefined, recover: false });
		// One its host no longer has, and a step from a later Kantel than this console.
		expect(sandboxStep({ state: "error", nextStep: "wait" })).toEqual({ first: undefined, recover: false });
		expect(sandboxStep({ state: "error", nextStep: "later" as "wait" })).toEqual({ first: undefined, recover: false });
		// An older Kantel names none.
		expect(sandboxStep({ state: "error" })).toEqual(resumeFirst);
		expect(sandboxStep({ state: "running", unresponsive: "No answer." })).toEqual({ first: "recover", recover: false });
		expect(sandboxStep({ state: "stopped" })).toEqual({ first: "resume", recover: false });
		// One named for a state it has left since.
		expect(sandboxStep({ state: "running", nextStep: "resume" })).toEqual({ first: undefined, recover: false });
		expect(sandboxStep({ state: "error", nextStep: "resume", hostUnreachable: true })).toEqual({
			first: undefined,
			recover: false,
		});
	});

	it("offers a fork of its snapshot for one its host no longer has, and no restart on the latest base", () => {
		const gone = { state: "error", nextStep: "wait", snapshot: { id: "snp_1" } } as const;
		expect(forkIsLeft(gone)).toBe(true);
		expect(forkIsLeft({ state: "error", nextStep: "wait" })).toBe(false);
		expect(forkIsLeft({ ...gone, hostUnreachable: true })).toBe(false);
		expect(forkIsLeft({ ...gone, nextStep: "resume" })).toBe(false);
		const base = { image: "sandbox", outdated: true };
		expect(canRestartOnLatest({ state: "error", nextStep: "resume", base })).toBe(true);
		expect(canRestartOnLatest({ ...gone, base })).toBe(false);
		expect(canRestartOnLatest({ state: "error", nextStep: "delete", base })).toBe(false);
	});

	it("offers only the filters that tell sandboxes apart, and keeps a chosen one so it can be cleared", () => {
		const offered = (sandboxes: readonly Sandbox[], filters = NO_FILTERS) =>
			filtersOffered(sandboxes, filters, {
				viewerId: undefined,
				poolNames: new Map(),
				hostNames: new Map(),
				now: 0,
			}).map((filter) => filter.key);
		expect(offered([box("a", "running"), box("b", "running")])).toEqual(["state", "snapshot"]);
		expect(offered([box("a", "running"), { ...box("b", "running"), kind: "isolate" }])).toEqual([
			"state",
			"type",
			"snapshot",
		]);
		expect(offered([box("a", "running")], { ...NO_FILTERS, host: "gone" })).toEqual(["state", "snapshot", "host"]);
	});

	it("matches full-list filter counts when reusing the already-filtered list", () => {
		const all: Sandbox[] = [
			box("a", "running"),
			{ ...box("b", "stopped"), kind: "isolate" },
			box("c", "error"),
			{ ...box("d", "running"), kind: "isolate" },
		];
		for (const active of [
			NO_FILTERS,
			{ ...NO_FILTERS, state: "running" as const },
			{ ...NO_FILTERS, type: "isolate" as const, search: "b" },
		]) {
			const matched = sandboxesShown(all, active, 0);
			expect([...filterCounts(all, active, "state", STATE_FILTERS, 0, matched)]).toEqual([
				...filterCounts(all, active, "state", STATE_FILTERS, 0),
			]);
			expect([...filterCounts(all, active, "type", TYPE_FILTERS, 0, matched)]).toEqual([
				...filterCounts(all, active, "type", TYPE_FILTERS, 0),
			]);
		}
	});

	it("computes every filter's counts in one pass matching individual filterCounts across active filter combinations", () => {
		const now = 10 * DAY;
		const teamA = labelValue("team", "a");
		const teamB = labelValue("team", "b");
		const all: Sandbox[] = [
			{
				...box("api-1", "running"),
				kind: "microvm",
				creator: { kind: "user", id: "u_1" },
				poolId: "pool_1",
				hostId: "hst_1",
				hostName: "box-1",
				labels: { team: "a", env: "prod" },
				snapshot: { id: "s1", takenAt: now - HOUR },
			},
			{
				...box("api-2", "stopped"),
				kind: "isolate",
				creator: { kind: "user", id: "u_2" },
				poolId: "pool_1",
				hostId: "hst_2",
				hostName: "box-2",
				labels: { team: "b" },
				snapshot: { id: "s2", takenAt: now - 3 * DAY },
			},
			{
				...box("web-3", "error"),
				kind: "microvm",
				creator: { kind: "user", id: "u_1" },
				poolId: "pool_2",
				hostId: "hst_1",
				hostName: "box-1",
				labels: { team: "a" },
			},
			{
				...box("worker-4", "running"),
				kind: "isolate",
				creator: { kind: "user", id: "u_2" },
				poolId: "pool_2",
				hostId: "hst_2",
				hostName: "box-2",
				snapshot: { id: "s4" },
			},
		];
		const poolNames = new Map([
			["pool_1", "ci"],
			["pool_2", "gpu"],
		]);
		const hostNames = new Map([
			["hst_1", "box-1"],
			["hst_2", "box-2"],
		]);
		for (const active of [
			NO_FILTERS,
			{ ...NO_FILTERS, state: "running" as const },
			{ ...NO_FILTERS, state: "running" as const, type: "microvm" as const },
			{ ...NO_FILTERS, state: "running" as const, pool: "pool_1", label: teamA, search: "api" },
			{ ...NO_FILTERS, snapshot: "day" as const, label: teamB },
		]) {
			const offered = filtersOffered(all, active, { viewerId: "u_1", poolNames, hostNames });
			const matched = sandboxesShown(all, active, now);
			const batchedWithMatched = allFilterCounts(all, active, offered, now, matched);
			const batchedWithoutMatched = allFilterCounts(all, active, offered, now);
			for (const filter of offered) {
				const expected = [...filterCounts(all, active, filter.key, filter.options, now, matched)];
				expect([...(batchedWithMatched.get(filter.key) ?? new Map())], filter.key).toEqual(expected);
				expect([...(batchedWithoutMatched.get(filter.key) ?? new Map())], filter.key).toEqual(expected);
			}
		}
	});

	it("shortens a long ID to its start and end, and leaves a short one whole", () => {
		expect(shortId("sbx_9f2k7d1qzz4m")).toBe("sbx_9f2k…zz4m");
		expect(shortId("sbx_33aa")).toBe("sbx_33aa");
	});

	it("returns the input array untouched when no filter or search is active, and counts creators without allocations", () => {
		const all: Sandbox[] = [
			{ ...box("a", "running"), creator: { kind: "user", id: "u_1" } },
			{ ...box("b", "stopped"), creator: { kind: "user", id: "u_1" } },
			{ ...box("c", "running") },
		];
		expect(sandboxesShown(all, NO_FILTERS, 0)).toBe(all);
		expect(creatorCount(all)).toBe(1);
		expect(creatorCount([...all, { ...box("d", "running"), creator: { kind: "api_key", id: "key_1" } }])).toBe(2);
		expect(creatorCount([])).toBe(0);
	});

	it("keeps already-ordered pages in place without sorting, keeps ties stable, and preserves local changes", () => {
		const at = (name: string, createdAt: number, state: SandboxState = "running"): Sandbox => ({
			...box(name, state),
			createdAt,
		});
		const empty = new Map();
		const page1 = [at("newest", 300), at("tie-a", 200), at("tie-b", 200)];
		// First page, already newest-first and unique: returned as-is.
		const first = mergeSandboxes(page1, empty, []);
		expect(first).toBe(page1);

		// Later pages appended with the same first-page object references: prefix stays identical and no row jumps.
		const full = [...page1, at("older", 100), at("oldest", 50)];
		const afterPages = mergeSandboxes(full, empty, first);
		expect(afterPages).toBe(full);
		expect(afterPages.slice(0, 3).map((each, i) => each === first[i])).toEqual([true, true, true]);
		expect(afterPages.map((each) => each.name)).toEqual(["newest", "tie-a", "tie-b", "older", "oldest"]);

		// Reload with fresh objects of equal value: keeps previous references for unchanged rows and takes changed ones.
		const reloaded = full.map((each) => (each.name === "tie-a" ? { ...each, state: "stopped" as const } : { ...each }));
		const afterReload = mergeSandboxes(reloaded, empty, afterPages);
		expect(afterReload.map((each, i) => each === afterPages[i])).toEqual([true, false, true, true, true]);
		expect(afterReload[1]?.state).toBe("stopped");

		// Out-of-order timestamps, NaN, or duplicate IDs fall back to deduplicating and sorting newest-first.
		const unsorted = [at("old", 100), at("new", 300), at("old", 150, "stopped")];
		const sorted = mergeSandboxes(unsorted, empty, []);
		expect(sorted.map((each) => [each.name, each.state])).toEqual([
			["new", "running"],
			["old", "stopped"],
		]);
		const withNaN = [at("a", Number.NaN), at("b", 100)];
		expect(mergeSandboxes(withNaN, empty, []).map((each) => each.name)).toEqual(["a", "b"]);

		// Changes that arrive during the load (stop, create, delete) are never lost when later pages land.
		const stopped = { ...page1[0]!, state: "stopped" as const };
		const created = at("brand-new", 400, "starting");
		const local = new Map([
			[stopped.id, { box: stopped, read: 1 }],
			[created.id, { box: created, read: 1 }],
			[page1[2]!.id, { box: null, read: 1 }],
		]);
		const merged = mergeSandboxes(full, local, first);
		expect(merged.map((each) => [each.name, each.state])).toEqual([
			["brand-new", "starting"],
			["newest", "stopped"],
			["tie-a", "running"],
			["older", "running"],
			["oldest", "running"],
		]);
	});
});

describe("Settings' navigation", () => {
	// Crossing the phone breakpoint must not remount the settings page (losing a draft or a new key's secret), so the
	// page sits in the same elements in both layouts and only their classes change.
	it("keeps the page in the same elements on a phone and a wide screen", () => {
		const items = [{ id: "keys", label: "API keys", href: "#keys", selected: true }];
		const skeleton = (narrow: boolean) =>
			renderToStaticMarkup(
				// It has no hooks, so it can be called as it is.
				SettingsFrame({ items, narrow, children: createElement("form", { id: "page" }, "The page") }),
			).replace(/ class="[^"]*"/g, "");
		expect(skeleton(true)).toBe(skeleton(false));
		expect(skeleton(true)).toContain('<form id="page">');
	});
});

describe("New sandbox", () => {
	const python = sampleTemplates(FIXTURE_NOW).find((template) => template.id === "tpl_python") as Template;
	const form = {
		accountId: LLEVERAGE.id,
		name: "",
		kind: "microvm" as const,
		shape: { vcpus: 2, memoryMb: 4096 },
		shapeChosen: false,
		from: "",
		environments: [],
		autoStop: "60",
	};

	it("names no shape for a template's sandbox unless a slider moved, so the template's own applies", () => {
		const own = newSandboxInput({ ...form, template: python });
		expect(own).toEqual({ accountId: LLEVERAGE.id, kind: "microvm", templateId: "tpl_python", autoStopMinutes: 60 });
		expect("shape" in own).toBe(false);
		const moved = { vcpus: 4, memoryMb: 8192 };
		expect(newSandboxInput({ ...form, template: python, shape: moved, shapeChosen: true }).shape).toEqual(moved);
		// Without a template, and for an isolate, the shape the sliders show.
		expect(newSandboxInput(form).shape).toEqual({ vcpus: 2, memoryMb: 4096 });
		expect(newSandboxInput({ ...form, kind: "isolate", shape: { vcpus: 0, memoryMb: 256 }, template: python })).toEqual(
			{
				accountId: LLEVERAGE.id,
				kind: "isolate",
				shape: { vcpus: 0, memoryMb: 256 },
				autoStopMinutes: 60,
			},
		);
	});

	it("sends the environments picked, in the order picked, and none without any", () => {
		expect(newSandboxInput({ ...form, environments: ["env_b", "env_a"] }).environmentIds).toEqual(["env_b", "env_a"]);
		expect("environmentIds" in newSandboxInput(form)).toBe(false);
	});

	it("puts it on the host picked, and leaves Kantel to pick without one", () => {
		expect(newSandboxInput({ ...form, host: "hst_home" }).hostId).toBe("hst_home");
		expect("hostId" in newSandboxInput({ ...form, host: "" })).toBe(false);
		expect("hostId" in newSandboxInput(form)).toBe(false);
	});

	describe("in a pool", () => {
		const pool = (id: string, name: string, isDefault = false): Pool => ({
			id,
			name,
			default: isDefault,
			hosts: 1,
			createdAt: FIXTURE_NOW,
		});
		const pools = [pool("pool_default", "default", true), pool("pool_ci", "ci")];

		it("offers a picker only once the pools are read and there's more than one, so one pool changes nothing", () => {
			expect(poolChoices(pools)).toEqual(pools);
			expect(poolChoices([pools[0] as Pool])).toBeUndefined();
			expect(poolChoices([])).toBeUndefined();
			expect(poolChoices(undefined)).toBeUndefined();
		});

		it("sends the pool picked, and none for the default, so a sandbox may still go on shared hosts", () => {
			expect(newSandboxInput({ ...form, pool: poolSent(pools, "pool_ci") }).poolId).toBe("pool_ci");
			expect("poolId" in newSandboxInput({ ...form, pool: poolSent(pools, "pool_default") })).toBe(false);
			expect("poolId" in newSandboxInput({ ...form, pool: poolSent(pools, "") })).toBe(false);
			// One the account no longer has, or with no picker (one pool, or pools not read): the default.
			expect(poolSent(pools, "pool_gone")).toBe("");
			expect(poolSent(undefined, "pool_ci")).toBe("");
			expect("poolId" in newSandboxInput(form)).toBe(false);
		});

		it("offers only the pool's hosts once one is picked, and every host for the default", () => {
			const hosts: HostChoice[] = [
				{ id: "hst_a", name: "box-a", state: "online", kinds: ["microvm"], shared: false, poolId: "pool_ci" },
				{ id: "hst_b", name: "box-b", state: "online", kinds: ["microvm"], shared: false, poolId: "pool_default" },
				{ id: "hst_c", name: "box-c", state: "online", kinds: ["microvm"], shared: true, poolId: "pool_shared" },
			];
			expect(hostsInPool(hosts, "pool_ci").map((host) => host.id)).toEqual(["hst_a"]);
			expect(hostsInPool(hosts, "")).toEqual(hosts);
			expect(hostsInPool(hosts, "pool_empty")).toEqual([]);
		});

		it("is placed in the pool picked, and refused naming it when none of its hosts can take it", async () => {
			const source = createComputeFixtures({ hostsAway: ["hst_hetzner_1"] });
			const made = await source.sandboxes.create({ accountId: LLEVERAGE.id, kind: "isolate", poolId: "pool_default" });
			expect(made.hostId).toBe("hst_home");
			await expect(
				source.sandboxes.create({ accountId: LLEVERAGE.id, kind: "microvm", poolId: "pool_ci" }),
			).rejects.toThrow("No host in pool ci can run a microvm sandbox now");
			// And its shapes say so: no microVMs in ci while its hosts are away.
			expect((await source.sandboxes.shapes?.(LLEVERAGE.id, undefined, "pool_ci"))?.microvm.available).toBe(false);
			expect((await source.sandboxes.shapes?.(LLEVERAGE.id))?.microvm.available).not.toBe(false);
		});
	});

	it("offers the hosts that can take the type now, and keeps a picked one that can't with why", () => {
		const hosts: HostChoice[] = [
			{ id: "hst_a", name: "box-a", state: "online", kinds: ["microvm", "isolate"], shared: false },
			{ id: "hst_b", name: "box-b", state: "draining", kinds: ["microvm", "isolate"], shared: false },
			{ id: "hst_c", name: "box-c", state: "online", kinds: ["isolate"], shared: true },
		];
		expect(hostOptions(hosts, "microvm", "")).toEqual([
			{ value: "", label: "Any host" },
			{ value: "hst_a", label: "box-a" },
		]);
		expect(hostOptions(hosts, "isolate", "").map((option) => option.label)).toEqual([
			"Any host",
			"box-a",
			"box-c (shared)",
		]);
		// Picked for an isolate, then the type changed: it stays, with why, and the create waits for another.
		expect(hostOptions(hosts, "microvm", "hst_c").at(-1)).toEqual({
			value: "hst_c",
			label: "box-c (shared): no microvms",
		});
		expect(hostProblem(hosts, "microvm", "hst_c")).toBe("box-c doesn't run microvms.");
		expect(hostProblem(hosts, "microvm", "hst_b")).toBe("box-b is draining, so it takes no new sandboxes.");
		expect(hostProblem(hosts, "microvm", "hst_gone")).toBe("That host is gone. Pick another.");
		expect(hostProblem(hosts, "microvm", "hst_a")).toBeUndefined();
		expect(hostProblem(hosts, "microvm", "")).toBeUndefined();
	});

	it("opens Auto-stop on leaving it as it is, whatever it has, with every time still there to start from now", () => {
		const first = (minutes: number | null | undefined) => autoStopChoices(minutes)[0];
		expect(first(480)).toEqual({ value: "", label: "No change (8 hours)" });
		// One no preset has, set by the CLI or API.
		expect(first(90)).toEqual({ value: "", label: "No change (90 minutes)" });
		expect(first(null)).toEqual({ value: "", label: "No change (never)" });
		expect(first(undefined)).toEqual({ value: "", label: "No change" });
		expect(autoStopChoices(480).slice(1)).toEqual(AUTO_STOP_CHOICES);
	});

	it("offers a stop no preset is as it is, in its place among them, so an untouched Save or Create keeps it", () => {
		const labels = (presets: typeof IDLE_STOP_CHOICES | typeof AUTO_STOP_CHOICES, value: string) =>
			stopChoices(presets, value).map((choice) => choice.label);
		// Below, between and above the presets, as the CLI or API may set them. Never stays first, or last, as it was.
		expect(labels(IDLE_STOP_CHOICES, "1").slice(0, 3)).toEqual(["Never", "1 minute", "15 minutes"]);
		expect(labels(IDLE_STOP_CHOICES, "45").slice(2, 5)).toEqual(["30 minutes", "45 minutes", "1 hour"]);
		expect(labels(IDLE_STOP_CHOICES, "43200").slice(-2)).toEqual(["4 hours", "30 days"]);
		expect(labels(AUTO_STOP_CHOICES, "120").slice(1, 4)).toEqual(["1 hour", "2 hours", "8 hours"]);
		expect(labels(AUTO_STOP_CHOICES, "4320").slice(-3)).toEqual(["1 day", "3 days", "Never"]);
		// A preset, or none: the presets alone.
		expect(stopChoices(IDLE_STOP_CHOICES, "30")).toBe(IDLE_STOP_CHOICES);
		expect(stopChoices(AUTO_STOP_CHOICES, "never")).toBe(AUTO_STOP_CHOICES);
	});

	it("sends an idle stop only when one is chosen", () => {
		expect(newSandboxInput({ ...form, idleStop: "30" }).idleStopMinutes).toBe(30);
		expect("idleStopMinutes" in newSandboxInput({ ...form, idleStop: "never" })).toBe(false);
		expect("idleStopMinutes" in newSandboxInput(form)).toBe(false);
		// Beside auto-stop, which stays as chosen.
		expect(newSandboxInput({ ...form, autoStop: "never", idleStop: "15" })).toMatchObject({ idleStopMinutes: 15 });
		expect("autoStopMinutes" in newSandboxInput({ ...form, autoStop: "never", idleStop: "15" })).toBe(false);
	});

	it("names no shape from a saved snapshot that holds memory, which restores only into its own machine", () => {
		const fromMemory = newSandboxInput({ ...form, from: "ssn_dev_stack_warm", fromMemory: true });
		expect(fromMemory).toEqual({
			accountId: LLEVERAGE.id,
			kind: "microvm",
			fromSnapshot: "ssn_dev_stack_warm",
			autoStopMinutes: 60,
		});
		// A snapshot of the disk alone boots, so it takes the sliders' shape.
		expect(newSandboxInput({ ...form, from: "ssn_node22_base", fromMemory: false })).toMatchObject({
			fromSnapshot: "ssn_node22_base",
			shape: { vcpus: 2, memoryMb: 4096 },
		});
	});

	it("keeps a requested template until the list is read, and says so when it can't be had", () => {
		const microvm = newSandboxType(undefined, true);
		expect(requestedTemplate("tpl_python", { status: "loading" }, microvm)).toEqual({ pending: true });
		expect(requestedTemplate("tpl_python", { status: "ready", value: [python] }, microvm)).toEqual({
			template: python,
			pending: false,
		});
		expect(requestedTemplate("tpl_python", { status: "failed" }, microvm).problem).toMatch(
			/couldn't read the templates/,
		);
		expect(requestedTemplate("tpl_gone", { status: "ready", value: [python] }, microvm).problem).toMatch(
			/isn't in this account/,
		);
		expect(requestedTemplate("", { status: "loading" }, microvm)).toEqual({ pending: false });
	});

	it("keeps a requested template, refused, when the hosts' answer says none runs microVMs", () => {
		const list = { status: "ready", value: [python] } as const;
		// Before the hosts answer, a microVM from the template, waiting for its list.
		const before = newSandboxType(undefined, true);
		expect(before).toEqual({ kind: "microvm", chosen: false });
		expect(requestedTemplate("tpl_python", { status: "loading" }, before)).toEqual({ pending: true });
		// The answer lands with no microVM host: an isolate is picked, but the template isn't dropped for it.
		const after = newSandboxType(undefined, false);
		expect(after).toEqual({ kind: "isolate", chosen: false });
		for (const read of [{ status: "loading" } as const, list]) {
			const requested = requestedTemplate("tpl_python", read, after);
			expect(requested.pending).toBe(false);
			expect(requested.template).toBeUndefined();
			expect(requested.problem).toMatch(/none of this organisation's hosts run them\. Pick None or choose Isolate/);
		}
		// A clean isolate takes the user's own choice: None, or Isolate chosen.
		expect(requestedTemplate("", list, after)).toEqual({ pending: false });
		expect(requestedTemplate("tpl_python", list, newSandboxType("isolate", false))).toEqual({ pending: false });
		expect(requestedTemplate("tpl_python", list, newSandboxType("isolate", true))).toEqual({ pending: false });
		// A microVM chosen before the answer can't be made once it says there are none.
		expect(newSandboxType("microvm", false)).toEqual({ kind: "isolate", chosen: false });
	});

	it("opens from a template's page with it picked, and waits for the list rather than dropping it", () => {
		const markup = renderToStaticMarkup(
			createElement(SandboxesPage, {
				source: createComputeFixtures().sandboxes,
				account: LLEVERAGE,
				hosting: "self-hosted",
				templates: () => new Promise<readonly Template[]>(() => {}),
				template: "tpl_python",
				creating: true,
				now: FIXTURE_NOW,
				sandboxHref: (id) => `#${id}`,
			}),
		);
		expect(markup).toMatch(/<option value="tpl_python" selected="">tpl_python<\/option>/);
		expect(markup).toContain("Reading the templates.");
		expect(markup).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*aria-busy="true"/);
	});
});

it("gives a sample sandbox an address a browser can open, whatever its name", async () => {
	const { sandboxes } = createComputeFixtures();
	const create = (name: string) => sandboxes.create({ accountId: "acc_lleverage", kind: "isolate", name });
	const box = await create("My box.2");
	expect([box.name, box.hostname]).toEqual(["My box.2", expect.stringMatching(/^my-box-2\./)]);
	const renamed = await sandboxes.rename?.(box.id, "Über box");
	expect([renamed?.name, renamed?.hostname]).toEqual(["Über box", box.hostname]);
	const fork = await sandboxes.fork(box.id);
	expect([fork.name, fork.hostname]).toEqual(["Über box-fork", expect.stringMatching(/^ber-box-fork\./)]);
	expect((await create("箱")).hostname).toMatch(/^sandbox\./);
});
