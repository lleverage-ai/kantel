// What a person presses, types and tabs through, in the workbench's own stories: the gates' fourth part (gates.ts).
// A component test here renders to a string, so where focus goes, what a second press does and what a near miss hits
// are only true in a browser. Each flow has a page of its own and throws, saying what was wrong. Keep them to what
// only a browser can tell; a function's answers belong in a unit test.

import { stat } from "node:fs/promises";
import type { Browser, BrowserContextOptions, Locator, Page } from "playwright-core";

type Flow = {
	name: string;
	story: string;
	/** Default: 1280px wide, as the gates' stories are. */
	page?: BrowserContextOptions;
	/** Before the story loads. */
	before?: (page: Page) => Promise<void>;
	run: (page: Page) => Promise<void>;
};

export type FlowResult = { name: string; story: string; error?: string };

const phone: BrowserContextOptions = { viewport: { width: 420, height: 900 }, hasTouch: true };

function is(what: string, found: unknown, wanted: unknown): void {
	if (found !== wanted) throw new Error(`${what}: ${JSON.stringify(found)}, not ${JSON.stringify(wanted)}`);
}

/** Waits for something to become true in the page, or says what never did. */
async function until(page: Page, what: string, test: () => unknown): Promise<void> {
	await page.waitForFunction(test, undefined, { timeout: 5_000 }).catch(() => {
		throw new Error(`never happened: ${what}`);
	});
}

/** Waits for `read` to answer `wanted`, as the page catches up with the pointer, or says what it answered instead. */
async function settles<T>(what: string, read: () => Promise<T>, wanted: T): Promise<void> {
	const until = Date.now() + 5_000;
	let found = await read();
	while (found !== wanted && Date.now() < until) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		found = await read();
	}
	is(what, found, wanted);
}

/** What has focus: its element, and its accessible name. */
const focused = (page: Page): Promise<string> =>
	page.evaluate(() => {
		const element = document.activeElement;
		return `${element?.tagName.toLowerCase()} ${element?.getAttribute("aria-label") ?? element?.textContent}`;
	});

/** How far down the window one of Logs' rows is. */
const logTop = (page: Page, id: string): Promise<number> =>
	page
		.locator(`[data-log=${id}]`)
		.first()
		.evaluate((row) => row.getBoundingClientRect().top);

/** Whether it is where it was: to the pixel a scroll is rounded to, and the one a phone's row loses as its command ends. */
const still = (what: string, found: number, wanted: number): void =>
	is(what, Math.abs(found - wanted) <= 2 ? wanted : found, wanted);

/**
 * Does `work` with the page's clock stopped (`clock.install` in the flow's `before`), so what a story answers after a
 * while is still to come however slow the machine is.
 */
async function held(page: Page, work: () => Promise<void>): Promise<void> {
	await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
	await work();
	await page.clock.resume();
}

/** Goes to one of a sandbox's tabs, or to `via` and back to Logs. */
const toTab = (page: Page, name: string) =>
	page
		.getByRole("link", { name, exact: true })
		.or(page.getByRole("tab", { name, exact: true }))
		.first()
		.click();
async function awayAndBack(page: Page, via: "tab" | "page", meanwhile?: () => Promise<void>): Promise<void> {
	const field = page.getByRole("textbox", { name: "Run a command" });
	if (via === "tab") await toTab(page, "Snapshots");
	else await page.getByRole("button", { name: "Leave the page" }).click();
	await field.waitFor({ state: "detached" });
	await meanwhile?.();
	if (via === "tab") await toTab(page, "Logs");
	else await page.getByRole("button", { name: "Come back" }).click();
	if (via === "page") await toTab(page, "Logs");
	await field.waitFor();
}

/** Puts the page's tab on screen, or off it. */
const show = (page: Page, state: "visible" | "hidden") =>
	page.evaluate((visibility) => {
		Object.defineProperty(document, "visibilityState", { configurable: true, value: visibility });
		document.dispatchEvent(new Event("visibilitychange"));
	}, state);

/**
 * What someone typed and sent, as it is once Logs has been left for another tab, or the whole page has, and come back to:
 * at each point a run goes through, and while one is being stopped.
 */
const leavingLogs = (via: "tab" | "page"): Flow[] => {
	const story = "compute--sandbox-page--logs-held";
	const where = `after another ${via}`;
	const on = (page: Page) => ({
		field: page.getByRole("textbox", { name: "Run a command" }),
		folder: page.getByRole("textbox", { name: "Folder" }),
		run: page.getByRole("button", { name: "Run", exact: true }),
		row: page.getByRole("button", { name: "make deploy", exact: true }),
		mayHave: page.getByText("make deploy may have started"),
		sent: (text: string) => page.getByText(`Runs sent: ${text}`, { exact: true }).waitFor(),
		press: (name: string) => page.getByRole("button", { name, exact: true }).click(),
	});
	return [
		{
			name: `a command and its folder, half typed, are as they were ${where}`,
			story,
			run: async (page) => {
				const { field, folder } = on(page);
				await folder.fill("/home/user/app");
				await field.fill("make dep");
				await awayAndBack(page, via);
				is("the command", await field.inputValue(), "make dep");
				is("the folder", await folder.inputValue(), "/home/user/app");
			},
		},
		{
			name: `a run on its way is still on its way ${where}, takes no second press, and shows once it is answered`,
			story,
			run: async (page) => {
				const { field, run, row, sent, press } = on(page);
				await field.fill("make deploy");
				await field.press("Enter");
				await sent("1, under keys: 1");
				await awayAndBack(page, via);
				is("the command", await field.inputValue(), "make deploy");
				is("Run", await run.getAttribute("aria-busy"), "true");
				await field.press("Enter");
				await press("Answer it");
				await row.waitFor();
				await settles("the field", () => field.inputValue(), "");
				await sent("1, under keys: 1");
				is("its rows", await row.count(), 1);
			},
		},
		{
			name: `a run answered while Logs was away is in the list ${where}, and isn't left in the field`,
			story,
			run: async (page) => {
				const { field, run, row, sent, press } = on(page);
				await field.fill("make deploy");
				await field.press("Enter");
				await sent("1, under keys: 1");
				await awayAndBack(page, via, () => press("Answer it"));
				await row.waitFor();
				is("the field", await field.inputValue(), "");
				is("Run", await run.getAttribute("aria-busy"), null);
				is("its rows", await row.count(), 1);
			},
		},
		{
			name: `a run that got no answer can still be found out about ${where}, and runs once`,
			story,
			run: async (page) => {
				const { field, row, mayHave, sent, press } = on(page);
				await field.fill("make deploy");
				await field.press("Enter");
				await sent("1, under keys: 1");
				await press("Lose the answer");
				await mayHave.waitFor();
				await awayAndBack(page, via);
				await mayHave.waitFor();
				await press("Try again");
				await sent("2, under keys: 1");
				// Lost again, this time with nobody there to see it.
				await awayAndBack(page, via, () => press("Lose the answer"));
				await mayHave.waitFor();
				// The same line typed again is another try at the same run too.
				await field.fill("make deploy");
				await field.press("Enter");
				await sent("3, under keys: 1");
				await press("Answer it");
				await mayHave.waitFor({ state: "detached" });
				is("its rows", await row.count(), 1);
			},
		},
		{
			name: `a run refused while Logs was away says why ${where}, with what was typed`,
			story,
			run: async (page) => {
				const { field, sent, press } = on(page);
				await field.fill("make deploy");
				await field.press("Enter");
				await sent("1, under keys: 1");
				await awayAndBack(page, via, () => press("Refuse it"));
				await page.getByText("as many commands as it may").waitFor();
				is("the command", await field.inputValue(), "make deploy");
			},
		},
		{
			name: `a command being stopped is still being stopped ${where}, and says how it ended`,
			story,
			run: async (page) => {
				const { press } = on(page);
				const stop = page.getByRole("button", { name: "Stop npm run dev", exact: true });
				await stop.click();
				await awayAndBack(page, via);
				is("Stop", await stop.getAttribute("aria-busy"), "true");
				await press("Answer it");
				await stop.waitFor({ state: "detached" });
			},
		},
	];
};

/** A sandbox 140 seconds from its auto-stop, `said` somewhere, counts down by minutes and then each second. */
const countsDown = (
	where: string,
	story: string,
	said: (page: Page) => Locator,
	page?: BrowserContextOptions,
): Flow => ({
	name: `an auto-stop counts down in seconds in its last minute ${where}`,
	story,
	...(page === undefined ? {} : { page }),
	before: (page) => page.clock.install(),
	run: async (page) => {
		const time = async () => (await said(page).textContent())?.replace(/^Stops in /, "");
		await said(page).waitFor();
		is("at first", await time(), "3m");
		await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 95_000);
		await said(page).filter({ hasText: /\ds$/ }).waitFor();
		const left = Number.parseInt((await time()) ?? "", 10);
		await page.clock.runFor(1_000);
		await settles("a second later", time, `${left - 1}s`);
		await page.clock.runFor(left * 1_000);
		await settles("once due", time, where === "on its page" ? "Stopping now" : "Now");
	},
});

const FLOWS: readonly Flow[] = [
	countsDown("in the table", "compute--sandboxes-page--stopping-soon", (page) =>
		page.locator("tr[data-sandbox]", { hasText: "dev-stack" }).locator("td").nth(5),
	),
	countsDown(
		"on a phone",
		"compute--sandboxes-page--stopping-soon-mobile",
		(page) => page.locator("li[data-sandbox]", { hasText: "dev-stack" }).locator("span:has(> .kt-sr-only)"),
		phone,
	),
	countsDown("on its page", "compute--sandbox-page--stopping-soon", (page) => page.getByText(/^Stop(s in |ping now)/)),
	{
		name: "a read that got no answer isn't tried again behind another tab, and is as soon as the page is back",
		story: "compute--console--out-of-date",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const reads = async () => Number(await page.locator("[data-reads]").getAttribute("data-reads"));
			await page.getByText("may be out of date").first().waitFor();
			const failed = await reads();
			await page.clock.runFor(16_000);
			await settles("read again on screen", reads, failed + 1);
			await show(page, "hidden");
			await page.clock.runFor(60_000);
			is("read behind another tab", await reads(), failed + 1);
			await show(page, "visible");
			await settles("read again once back", reads, failed + 2);
		},
	},
	{
		name: "moving between pages names the window and moves focus to the page",
		story: "compute--console--sandboxes",
		run: async (page) => {
			await page.getByRole("link", { name: "Snapshots" }).click();
			await until(page, "the title is Snapshots", () => document.title === "Snapshots – Kantel");
			is("focus", await focused(page), "main Snapshots");
			await page.getByRole("link", { name: "Sandboxes" }).click();
			await page.getByRole("link", { name: "api-server", exact: true }).click();
			await until(page, "the title is the sandbox's name", () => document.title === "api-server – Kantel");
			is("focus", await focused(page), "main api-server");
		},
	},
	{
		name: "the first run ticks adding a host as it joins, and stays, CLI and all, until there is a sandbox",
		story: "compute--console--first-run-joins",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const current = page.locator("[aria-current=step]");
			const cli = page.getByText(/kantel\.dev\/cli\.sh/);
			const add = page.getByRole("button", { name: "New", exact: true });
			await current.getByRole("heading", { name: "Step 1: Add a host" }).waitFor();
			await page.getByText("Waiting for the host").waitFor();
			is("New before there is a host", await add.count(), 0);
			is("the CLI's commands", await cli.count(), 1);
			const choose = current.getByRole("button", { name: "New sandbox" });
			is("New sandbox before there is a host", await choose.count(), 0);
			await page.clock.runFor(10_000);
			await current.getByRole("heading", { name: "Step 2: Create a sandbox" }).waitFor();
			await page.getByRole("heading", { name: "Step 1, done: Add a host" }).waitFor();
			is("the CLI's commands once it joined", await cli.count(), 1);
			await choose.click();
			await page.getByRole("dialog", { name: "New sandbox" }).getByRole("button", { name: "Cancel" }).click();
			await add.click();
			await page.locator("[data-sandbox]").waitFor();
			is("steps once there is a sandbox", await current.count(), 0);
		},
	},
	{
		name: "the sidebar's count and the Hosts page share one read, made again on the way in and when a host goes",
		story: "compute--console--hosts",
		run: async (page) => {
			const reads = () =>
				page.evaluate(() =>
					["hosts", "pools"].map((what) => performance.getEntriesByName(`${what} read`).length).join(" and "),
				);
			const remove = page.getByRole("button", { name: /^Actions for hetzner/ }).first();
			await remove.waitFor();
			await page.waitForTimeout(500);
			is("reads of hosts and pools, opened on Hosts", await reads(), "1 and 1");
			await page.getByRole("link", { name: "Console", exact: true }).click();
			await page.getByRole("link", { name: "api-server", exact: true }).waitFor();
			await page.waitForTimeout(500);
			is("after leaving", await reads(), "1 and 1");
			await page.getByRole("link", { name: "Admin" }).click();
			await remove.waitFor();
			await page.waitForTimeout(500);
			is("after coming back", await reads(), "2 and 2");
			await remove.click();
			await page.getByRole("menuitem", { name: "Remove" }).click();
			await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
			await page.getByRole("link", { name: "Hosts 3" }).waitFor();
			is("after removing one", await reads(), "3 and 3");
		},
	},
	{
		name: "a page that can't be drawn leaves the console around it, and Try again draws it afresh",
		story: "compute--console--page-stopped",
		run: async (page) => {
			const stopped = page.getByRole("heading", { name: "This page stopped working" });
			await stopped.waitFor();
			await page.getByRole("link", { name: "Environments" }).click();
			await until(page, "another page opens", () => document.title === "Environments – Kantel");
			is("the failure on another page", await stopped.count(), 0);
			await page.getByRole("link", { name: "Sandboxes" }).click();
			await stopped.waitFor();
			await page.getByRole("button", { name: "Try again" }).click();
			await stopped.waitFor({ state: "hidden" });
			await page.getByRole("link", { name: "api-server", exact: true }).waitFor();
			is("focus", await focused(page), "main Sandboxes");
		},
	},
	{
		name: "a sandbox is found, opened and made from the keyboard",
		story: "compute--console--sandboxes",
		run: async (page) => {
			await page.getByRole("link", { name: "api-server", exact: true }).waitFor();
			await page.keyboard.press("n");
			const made = page.getByRole("dialog", { name: "New sandbox" });
			await made.waitFor();
			// Enter does nothing until what it can be made with has been read.
			await made.locator("button[type=submit]:enabled").waitFor();
			await page.keyboard.type("My box");
			await page.keyboard.press("Enter");
			await made.waitFor({ state: "hidden" });
			await page.getByRole("link", { name: "My box", exact: true }).waitFor();
			await page.keyboard.press("/");
			await page.keyboard.type("er");
			await page.keyboard.press("Enter");
			is("focus, with several found", await focused(page), "a My box");
			await page.keyboard.press("/");
			await page.keyboard.press("ControlOrMeta+A");
			await page.keyboard.type("api");
			await page.keyboard.press("Enter");
			await until(page, "the one found is open", () => document.title === "api-server – Kantel");
		},
	},
	{
		name: "a filtered list is as it was after Back, at once",
		story: "compute--console--sandboxes",
		run: async (page) => {
			const search = page.getByLabel("Search sandboxes");
			await search.fill("er");
			await page.getByRole("button", { name: "State" }).click();
			await page.getByRole("menuitemradio", { name: "Running" }).click();
			const shown = await page.locator("[data-sandbox]").count();
			await page.locator("[data-sandbox]").first().getByRole("link").first().click();
			await until(page, "the sandbox is open", () => document.title !== "Sandboxes – Kantel");
			await page.evaluate(() => history.back());
			await search.waitFor();
			is("the search", await search.inputValue(), "er");
			is("the rows", await page.locator("[data-sandbox]").count(), shown);
			// Another page and back by its link starts afresh.
			await page.getByRole("link", { name: "Snapshots" }).click();
			await page.getByRole("link", { name: "Sandboxes" }).click();
			await search.waitFor();
			is("the search from the sidebar", await search.inputValue(), "");
		},
	},
	{
		name: "a link into another account opens there, and switching away by hand stays away",
		story: "compute--console--sandbox-in-another-account",
		run: async (page) => {
			await until(page, "the sandbox is open", () => document.title === "api-server – Kantel");
			await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
			const switcher = page.getByRole("complementary").locator("button[aria-haspopup=menu]").first();
			is("its account is open", (await switcher.textContent())?.includes("Lleverage"), true);
			await switcher.click();
			await page.getByRole("menuitemradio", { name: /Personal/ }).click();
			await until(page, "the list is open", () => document.title === "Sandboxes – Kantel");
			await page.getByLabel("Search sandboxes").waitFor();
			await page.waitForTimeout(500);
			is("the other account stays open", (await switcher.textContent())?.includes("Lleverage"), false);
		},
	},
	{
		name: "Up and Down walk a long list's every row, and Select all ticks them",
		story: "compute--sandboxes-page--many",
		run: async (page) => {
			const rows = page.locator("tr[data-sandbox]");
			await rows.nth(59).waitFor({ state: "attached" });
			await rows
				.first()
				.getByRole("button", { name: /^Metrics of/ })
				.focus();
			for (let at = 0; at < 59; at++) await page.keyboard.press("ArrowDown");
			const last = await rows.nth(59).getAttribute("data-sandbox");
			is("the row", await page.evaluate(() => document.activeElement?.closest("tr")?.dataset.sandbox), last);
			await page.getByLabel("Select all sandboxes").check();
			await page.getByText("60 selected").first().waitFor({ state: "attached" });
		},
	},
	...[720, 480].map(
		(height): Flow => ({
			name: `a long list mounts its next rows as it is scrolled, and not before, in a window ${height}px high`,
			story: "compute--sandboxes-page--hundreds",
			page: { viewport: { width: 1280, height } },
			run: async (page) => {
				const rows = page.locator("tr[data-sandbox]");
				await rows.nth(99).waitFor({ state: "attached" });
				// Under a short window the page scrolls and not the table, which then holds its own end at once.
				await page.waitForTimeout(500);
				is("the rows at first", await rows.count(), 100);
				await rows.first().hover();
				const until = Date.now() + 10_000;
				while ((await rows.count()) < 250 && Date.now() < until) {
					await page.mouse.wheel(0, 4_000);
					await page.waitForTimeout(50);
				}
				is("the rows", await rows.count(), 250);
			},
		}),
	),
	{
		name: "stopping several names the one refused, and leaves only it ticked",
		story: "compute--sandboxes-page--some-refused",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await held(page, async () => {
				await page.getByRole("button", { name: "Stop 3", exact: true }).click();
				await page.getByRole("button", { name: /^Stopping, \d of 3$/ }).waitFor();
			});
			await page.getByRole("alert").getByText("Kantel couldn't stop api-server: Its host is busy.").waitFor();
			await page
				.getByText(/^1 of \d+ selected$/)
				.first()
				.waitFor({ state: "attached" });
			is("api-server is ticked", await page.getByLabel("Select api-server").isChecked(), true);
			is("focus is kept", (await focused(page)).startsWith("body"), false);
			await page.getByLabel("Select all sandboxes").check();
			await page.getByRole("button", { name: "Delete", exact: true }).click();
			const dialog = page.getByRole("dialog", { name: "Delete permanently?" });
			await held(page, async () => {
				await dialog.getByRole("button", { name: "Delete" }).click();
				await dialog.getByRole("button", { name: /^Deleting, \d of \d/ }).waitFor();
			});
			await dialog.getByText("Kantel couldn't delete api-server: Its host is busy.").waitFor();
			is("what is left", await page.locator("[data-sandbox]").count(), 1);
		},
	},
	{
		name: "Try again after a failed download downloads the file",
		story: "compute--snapshots-page--file-download-failed",
		run: async (page) => {
			await page.getByRole("button", { name: "Download package.json" }).click();
			const again = page.getByRole("button", { name: "Try again" });
			await again.waitFor();
			const saved = page.waitForEvent("download", { timeout: 5_000 });
			await again.click();
			is("the file saved", (await saved).suggestedFilename(), "package.json");
			await again.waitFor({ state: "detached" });
		},
	},
	{
		name: "the saved snapshots are searched by label, and the search outlasts a look at one's files",
		story: "compute--snapshots-page--searched",
		run: async (page) => {
			const search = page.getByRole("searchbox", { name: "Search saved snapshots" });
			const rows = page.locator("[data-snapshot]");
			await settles("those with its commit", () => rows.count(), 1);
			await page.getByRole("status").filter({ hasText: "1 saved snapshot found" }).waitFor({ state: "attached" });
			await search.press("Enter");
			await page.keyboard.press("Tab");
			await page.keyboard.press("Enter");
			await page.getByRole("menuitem", { name: "Browse files" }).click();
			await page.getByRole("button", { name: "Back to saved snapshots" }).click();
			is("the search", await search.inputValue(), "commit=c0ffee2a");
			await search.fill("no such snapshot");
			await page.getByText("No saved snapshots match.").waitFor();
			await page.getByRole("button", { name: "Clear search" }).click();
			is("focus", await search.evaluate((element) => element === document.activeElement), true);
			// Clearing the search mounts the first rows alone, and the rest as they are scrolled to.
			await settles("first window mounted", () => rows.count(), 100);
			await rows.last().scrollIntoViewIfNeeded();
			await settles("all of them", async () => (await rows.count()) > 200, true);
			await search.blur();
			await page.keyboard.press("/");
			is("focus by its key", await search.evaluate((element) => element === document.activeElement), true);
		},
	},
	{
		name: "the saved snapshots scroll under their search, which stays in view",
		story: "compute--snapshots-page--saved-many",
		run: async (page) => {
			const search = page.getByRole("searchbox", { name: "Search saved snapshots" });
			const rows = page.locator("[data-snapshot]");
			await settles("first window mounted", () => rows.count(), 100);
			await rows.last().scrollIntoViewIfNeeded();
			await settles("all of them", async () => (await rows.count()) > 200, true);
			const last = rows.last();
			await last.scrollIntoViewIfNeeded();
			const box = await last.boundingBox();
			is("the last is on screen", box !== null && box.y + box.height <= 901, true);
			is("so is the search", ((await search.boundingBox())?.y ?? -1) >= 0, true);
		},
	},
	{
		name: "Hosts on a phone has Add beside its title, and the rest in a menu",
		story: "compute--hosts-page--mobile",
		page: phone,
		run: async (page) => {
			const more = page.getByRole("button", { name: "More for hosts" });
			await more.click();
			await page.getByRole("menuitem", { name: "Check for updates" }).click();
			await page.getByText(/^The latest kantel-host is/).waitFor();
			await more.click();
			await page.getByRole("menuitem", { name: "New pool" }).click();
			await page.getByRole("dialog", { name: "New pool" }).waitFor();
		},
	},
	{
		name: "a rename that is refused keeps the field, what was typed and focus",
		story: "compute--sandboxes-page--some-refused",
		run: async (page) => {
			await page.getByRole("button", { name: "Actions for api-server" }).press("Enter");
			await page.getByRole("menuitem", { name: "Rename" }).press("Enter");
			const field = page.getByLabel("New name for api-server");
			await field.fill("api");
			await field.press("Enter");
			await page.getByRole("alert").getByText("Its host is busy.").waitFor();
			is("focus", await focused(page), "input New name for api-server");
			is("what was typed", await field.inputValue(), "api");
		},
	},
	{
		name: "a rename longer than Kantel takes is refused where it is typed, and one with capitals and spaces is taken",
		story: "compute--sandbox-page--renaming",
		run: async (page) => {
			const field = page.getByLabel("New name for api-server");
			await field.fill("a".repeat(64));
			await field.press("Enter");
			await page.getByRole("alert").getByText("A name is up to 63 characters.").waitFor();
			is("focus", await focused(page), "input New name for api-server");
			await field.fill("API box 2");
			await field.press("Enter");
			await page.getByRole("heading", { name: "API box 2", exact: true }).waitFor();
		},
	},
	{
		name: "a rename closed while it is on its way holds back another, and leaves that one open",
		story: "compute--sandboxes-page--some-refused",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const rename = async (to: string) => {
				await page.getByRole("button", { name: "Actions for dev-stack" }).press("Enter");
				await page.getByRole("menuitem", { name: "Rename" }).press("Enter");
				const field = page.getByLabel("New name for dev-stack");
				await field.fill(to);
				await field.press("Enter");
				return field;
			};
			await held(page, async () => {
				await (await rename("first")).press("Escape");
				await rename("second");
				await page.getByRole("alert").getByText("Its last name is still being saved.").waitFor();
			});
			// The first has answered, and the second's field is there still, with what was typed.
			const field = page.getByLabel("New name for first");
			await field.waitFor();
			is("what was typed", await field.inputValue(), "second");
			await field.press("Enter");
			await page.getByRole("link", { name: "second", exact: true }).waitFor();
		},
	},
	{
		name: "a sandbox is renamed on its page from the keyboard, and ⋯ has focus again",
		story: "compute--sandbox-page--overview",
		run: async (page) => {
			const rename = async (name: string) => {
				await page.getByRole("button", { name: `Actions for ${name}` }).press("Enter");
				await page.getByRole("menuitem", { name: "Rename" }).press("Enter");
				const field = page.getByLabel(`New name for ${name}`);
				await settles("focus", () => focused(page), `input New name for ${name}`);
				return field;
			};
			const left = await rename("api-server");
			await left.fill("other");
			await left.press("Escape");
			await page.getByRole("heading", { name: "api-server", exact: true }).waitFor();
			is("focus after Escape", await focused(page), "button Actions for api-server");
			const field = await rename("api-server");
			await field.fill("api");
			await field.press("Enter");
			await page.getByRole("heading", { name: "api", exact: true }).waitFor();
			await settles("focus after Enter", () => focused(page), "button Actions for api");
		},
	},
	{
		name: "a row's outdated base says so, with its urgency, on focus",
		story: "compute--sandboxes-page--base-outdated",
		run: async (page) => {
			const row = page.locator("tr[data-sandbox]", { hasText: "api-server" });
			await row.getByRole("link", { name: "api-server", exact: true }).focus();
			const mark = row.getByRole("button", { name: "Base outdated, with security fixes waiting" });
			for (let tab = 0; tab < 6 && !(await mark.evaluate((it) => it === document.activeElement)); tab++)
				await page.keyboard.press("Tab");
			await page.getByRole("tooltip").getByText("Base outdated, with security fixes waiting.").waitFor();
			await page.keyboard.press("Escape");
			await page.getByRole("tooltip").waitFor({ state: "hidden" });
		},
	},
	{
		name: "and on a tap on a phone, which leaves the rest of the row's taps to its link",
		story: "compute--sandboxes-page--mobile",
		page: phone,
		run: async (page) => {
			const row = page.locator("li[data-sandbox]", { hasText: "api-server" });
			const at = page.url();
			await row.getByRole("button", { name: "Base outdated, with security fixes waiting" }).tap();
			await page.getByRole("tooltip").getByText("Base outdated, with security fixes waiting.").waitFor();
			is("the page", page.url(), at);
			await page.getByRole("heading", { name: "Sandboxes" }).tap();
			await page.getByRole("tooltip").waitFor({ state: "hidden" });
			const state = await row.getByText("Running").boundingBox();
			await page.touchscreen.tap((state?.x ?? 0) + 4, (state?.y ?? 0) + 4);
			await page.waitForURL(/#sandbox\//);
		},
	},
	{
		name: "on its page too, an answer that comes after a later change doesn't undo it",
		story: "compute--sandbox-page--answer-overtaken",
		run: async (page) => {
			await page.getByRole("button", { name: "Actions for api-server" }).press("Enter");
			await page.getByRole("menuitem", { name: "Auto-stop" }).press("Enter");
			const dialog = page.getByRole("dialog", { name: "Auto-stop" });
			await dialog.getByLabel("Stop after").selectOption({ label: "8 hours" });
			await dialog.getByRole("button", { name: "Save" }).press("Enter");
			await page.keyboard.press("Escape");
			await page.getByRole("button", { name: "Stop", exact: true }).press("Enter");
			await settles("focus once Stop has gone", () => focused(page), "button Actions for api-server");
			// Even for the moment before it is read again.
			await page.evaluate(() => {
				new MutationObserver(() => {
					if (document.querySelector("header")?.textContent?.includes("Running")) document.body.dataset.undone = "";
				}).observe(document.body, { subtree: true, childList: true, characterData: true });
			});
			await page.getByText("Auto-stops answered: 1").waitFor();
			await page.getByRole("button", { name: "Resume" }).waitFor();
			is("running again", await page.evaluate(() => "undone" in document.body.dataset), false);
		},
	},
	{
		name: "Pause keeps a sandbox's memory, from its row's menu and its page's",
		story: "compute--console--sandboxes",
		run: async (page) => {
			const menu = page.getByRole("button", { name: "Actions for api-server" });
			await menu.press("Enter");
			await page.getByRole("menuitem", { name: "Pause" }).press("Enter");
			await page.locator("tr[data-sandbox]", { hasText: "api-server" }).getByText("Paused").waitFor();
			await page.getByRole("link", { name: "api-server", exact: true }).click();
			await page.getByRole("button", { name: "Resume", exact: true }).click();
			await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
			await menu.press("Enter");
			await page.getByRole("menuitem", { name: "Pause" }).press("Enter");
			await page.getByText("Paused").first().waitFor();
		},
	},
	{
		name: "Auto-stop is set from the keyboard, and gives focus back",
		story: "compute--sandbox-page--overview",
		run: async (page) => {
			const trigger = page.getByRole("button", { name: "Actions for api-server" });
			const dialog = page.getByRole("dialog", { name: "Auto-stop" });
			const open = async () => {
				await trigger.press("Enter");
				await page.getByRole("menuitem", { name: "Auto-stop" }).press("Enter");
				await dialog.waitFor();
			};
			await open();
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden" });
			is("focus after Escape", await focused(page), "button Actions for api-server");
			await open();
			await dialog.getByLabel("Stop after").selectOption({ label: "8 hours" });
			await dialog.getByRole("button", { name: "Save" }).press("Enter");
			await dialog.waitFor({ state: "hidden" });
			await page.getByText("Stops in 8h").waitFor();
			is("focus after Save", await focused(page), "button Actions for api-server");
		},
	},
	{
		name: "a join command that ran out is made again, once, and only on screen",
		story: "compute--host-join--ran-out",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page.getByText("Commands made: 1").waitFor();
			await page.clock.runFor(2_000);
			await page.getByText("expires in 59m").waitFor();
			is("said early", await page.getByText("kantel-host doctor").count(), 0);
			await page.clock.fastForward(120_000);
			await page.getByText("kantel-host doctor").waitFor();
			await show(page, "hidden");
			for (let hour = 0; hour < 3; hour += 1) await page.clock.fastForward(3_600_000);
			await page.clock.runFor(5_000);
			is("made while hidden", await page.getByText("Commands made: 1").count(), 1);
			await show(page, "visible");
			await page.getByText("Commands made: 2").waitFor();
			await page.getByText(/expires in (1h|59m)/).waitFor();
			await page.clock.runFor(30_000);
			is("made once shown", await page.getByText("Commands made: 2").count(), 1);
			is("said of the new one", await page.getByText("kantel-host doctor").count(), 0);
			await page.clock.fastForward(3_600_000);
			await page.getByText("Commands made: 3").waitFor();
		},
	},
	{
		name: "Add host opened again after hours has a command that is good for its hour",
		story: "compute--hosts-page--adding-reachable",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const add = page.getByRole("button", { name: "Add host", exact: true });
			const dialog = page.getByRole("dialog", { name: "Add host" });
			// Its first second says 1h.
			const fresh = dialog.getByText(/expires in 59m/);
			await fresh.waitFor();
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden" });
			await page.clock.fastForward(2 * 3_600_000);
			await add.click();
			await fresh.waitFor();
		},
	},
	{
		name: "the wait for a host reads nothing while the tab is hidden, and once as it's shown again",
		story: "compute--host-join--ran-out",
		before: (page) => page.clock.install(),
		run: async (page) => {
			// Once the page has had time to draw the last one.
			const reads = async () => {
				await new Promise((resolve) => setTimeout(resolve, 200));
				return Number((await page.getByText("Hosts read:").textContent())?.split(":")[1]);
			};
			await page.getByText("Commands made: 1").waitFor();
			await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
			const first = await reads();
			await page.clock.runFor(10_000);
			is("it reads on while shown", (await reads()) > first, true);
			await show(page, "hidden");
			const before = await reads();
			await page.clock.runFor(60_000);
			is("reads while hidden", await reads(), before);
			await show(page, "visible");
			await settles("reads as it's shown again", reads, before + 1);
			await page.clock.runFor(4_000);
			await settles("reads four seconds later", reads, before + 2);
		},
	},
	{
		name: "the wait for a host reads less and less often while reads fail",
		story: "compute--host-join--unread",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page.getByText("Commands made: 1").waitFor();
			await page.clock.runFor(180_000);
			// At 3, 6, 12, 24, 48 and 60 seconds apart, where every 3 would be sixty.
			const reads = Number((await page.getByText("Hosts read:").textContent())?.split(":")[1]);
			is(`a few reads in three minutes (${reads})`, reads >= 5 && reads <= 8, true);
		},
	},
	...[undefined, phone].map(
		(size): Flow => ({
			name: `Add host gives focus to its first field once it has loaded${size === undefined ? "" : ", on a phone too"}`,
			story: "compute--hosts-page--adding",
			...(size === undefined ? {} : { page: size }),
			run: async (page) => {
				const dialog = page.getByRole("dialog", { name: "Add host" });
				const pool = dialog.getByLabel("Pool");
				await pool.waitFor();
				await settles("focus on Pool", () => pool.evaluate((field) => field === document.activeElement), true);
			},
		}),
	),
	{
		name: "a dialog still loading isn't closed by Enter, and leaves focus where the person moved it",
		story: "compute--hosts-page--adding-slowly",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const dialog = page.getByRole("dialog", { name: "Add host" });
			await held(page, async () => {
				await dialog.waitFor();
				is("focus while it loads", await focused(page), "h2 Add host");
				await page.keyboard.press("Enter");
				is("still open", await dialog.isVisible(), true);
				await page.keyboard.press("Tab");
				is("focus after Tab", await focused(page), "button Close");
			});
			await dialog.getByLabel("Pool").waitFor();
			await dialog.getByRole("radio", { name: "The machine Kantel runs on" }).waitFor();
			is("focus once it has loaded", await focused(page), "button Close");
		},
	},
	{
		name: "a console only Kantel's own machine can reach has a command for it, and for another machine asks for an address first",
		story: "compute--hosts-page--adding",
		run: async (page) => {
			const dialog = page.getByRole("dialog", { name: "Add host" });
			const command = dialog.getByText(/curl -fsSL/);
			await command.waitFor();
			await dialog.getByRole("radio", { name: "Another machine" }).click();
			await command.waitFor({ state: "detached" });
			await dialog.getByLabel("Public URL").fill("https://kantel.example.com");
			await dialog.getByRole("radio", { name: "The machine Kantel runs on" }).click();
			await dialog.getByLabel("Public URL").waitFor({ state: "hidden" });
			await dialog.getByRole("radio", { name: "Another machine" }).click();
			is("what was typed", await dialog.getByLabel("Public URL").inputValue(), "https://kantel.example.com");
			await dialog.getByRole("button", { name: "Save" }).click();
			await dialog.getByText(/curl -fsSL.*https:\/\/kantel\.example\.com/).waitFor();
			is(
				"the choice has gone with its reason",
				await dialog.getByRole("radio", { name: "The machine Kantel runs on" }).count(),
				0,
			);
		},
	},
	{
		name: "Move to host gives focus to the first host once they have loaded",
		story: "compute--move-to-host--several-hosts",
		run: async (page) => {
			const first = page.getByRole("dialog").getByRole("radio").first();
			await first.waitFor();
			await settles("focus on it", () => first.evaluate((field) => field === document.activeElement), true);
		},
	},
	{
		name: "a clock far ahead doesn't make one join command after another",
		story: "compute--host-join--clock-ahead",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page.getByText("Commands made: 1").waitFor();
			await page.clock.runFor(30_000);
			is("made in half a minute", await page.getByText("Commands made: 1").count(), 1);
		},
	},
	{
		name: "a running command's output follows while it is open and on screen, and at no other time",
		story: "compute--sandbox-logs--default",
		run: async (page) => {
			const command = page.getByRole("button", { name: "npm run dev", exact: true });
			const output = page.getByRole("region", { name: "stdout" });
			const lines = async () => ((await output.textContent()) ?? "").split("\n").length;
			await command.press("Enter");
			is("focus", await focused(page), "button npm run dev");
			await output.waitFor();
			const first = await lines();
			await page.waitForTimeout(2_500);
			const later = await lines();
			is("more came while it was open", later > first, true);
			await show(page, "hidden");
			const hidden = await lines();
			await page.waitForTimeout(2_500);
			is("lines while hidden", await lines(), hidden);
			await show(page, "visible");
			await page.waitForTimeout(1_500);
			is("it goes on when shown again", (await lines()) > hidden, true);
			await command.press("Enter");
			is("outputs once closed", await output.count(), 0);
		},
	},
	{
		name: "a command run from Logs is its newest row at once, open, and the field is ready for the next",
		story: "compute--sandbox-logs--default",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			await field.fill("echo one");
			// Two lines are one command, not run until Enter alone.
			await field.press("Shift+Enter");
			await field.pressSequentially("echo two");
			is("the draft", await field.inputValue(), "echo one\necho two");
			await field.press("Enter");
			await settles("the field", () => field.inputValue(), "");
			const row = page.locator("[data-log]").first().locator("button[aria-expanded]");
			is("the newest row", await row.getAttribute("title"), "echo one\necho two");
			is("it is open", await row.getAttribute("aria-expanded"), "true");
			is("focus", await field.evaluate((element) => element === document.activeElement), true);
			await page.getByText("You ran: echo one").waitFor();
			await page.getByRole("status").filter({ hasText: "has ended with exit 0" }).waitFor({ state: "attached" });
			// Pressed rather than entered: focus goes back to the field, as Run has nothing left to press.
			await field.fill("ls");
			await page.getByRole("button", { name: "Run", exact: true }).click();
			await settles("the field", () => field.inputValue(), "");
			is("focus", await field.evaluate((element) => element === document.activeElement), true);
			is("its rows", await page.getByRole("button", { name: "ls", exact: true }).count(), 1);
		},
	},
	{
		name: "a command run while Logs shows events shows all, with it there",
		story: "compute--sandbox-logs--default",
		run: async (page) => {
			await page
				.getByRole("radio", { name: "Events" })
				.or(page.getByRole("button", { name: "Events" }))
				.first()
				.click();
			const field = page.getByRole("textbox", { name: "Run a command" });
			await field.fill("uptime");
			await field.press("Enter");
			await page.getByRole("button", { name: "uptime", exact: true }).waitFor();
		},
	},
	{
		name: "a command that is refused says why, keeps what was typed, and runs when pressed again",
		story: "compute--sandbox-logs--run-refused",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			await field.fill("make all");
			await field.press("Enter");
			await page.getByText("as many commands as it may").waitFor();
			is("the draft", await field.inputValue(), "make all");
			await field.press("Enter");
			await page.getByRole("button", { name: "make all", exact: true }).waitFor();
			is("the refusal", await page.getByText("as many commands as it may").count(), 0);
		},
	},
	{
		name: "a command runs in the folder beside it, which stays for the next",
		story: "compute--sandbox-logs--default",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const folder = page.getByRole("textbox", { name: "Folder" });
			is("where it starts", await folder.inputValue(), "/home/user");
			await folder.fill("app");
			await folder.press("Enter");
			is("the folder, whole", await folder.inputValue(), "/home/user/app");
			is("focus", await field.evaluate((element) => element === document.activeElement), true);
			await field.fill("npm run lint");
			await field.press("Enter");
			const detail = page.locator("[data-log]").first().locator("xpath=following-sibling::tr[1]");
			await detail.getByText("In /home/user/app").waitFor();
			is("the folder after", await folder.inputValue(), "/home/user/app");
			await folder.fill("");
			await folder.press("Tab");
			is("the folder, emptied", await folder.inputValue(), "/home/user");
		},
	},
	...(["tab", "page"] as const).flatMap((via) => leavingLogs(via)),
	{
		name: "a command half typed in the console is there again after its list of sandboxes, and no other sandbox has it",
		story: "compute--console--sandboxes",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const openLogs = async (sandbox: string) => {
				await page.getByRole("link", { name: sandbox, exact: true }).click();
				await toTab(page, "Logs");
			};
			await openLogs("api-server");
			await field.fill("make dep");
			await page.getByRole("link", { name: "Sandboxes" }).first().click();
			await openLogs("dev-stack");
			is("another sandbox's", await field.inputValue(), "");
			await page.getByRole("link", { name: "Sandboxes" }).first().click();
			await openLogs("api-server");
			is("its own", await field.inputValue(), "make dep");
		},
	},
	{
		name: "Up in an empty field goes back through the last commands, each with its folder, and Down forward again",
		story: "compute--sandbox-logs--default",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const folder = page.getByRole("textbox", { name: "Folder" });
			await field.press("ArrowUp");
			is("the last", await field.inputValue(), "npm run dev");
			is("its folder", await folder.inputValue(), "/home/user/app");
			await field.press("ArrowUp");
			is("the one before", await field.inputValue(), "npm test");
			await field.press("ArrowDown");
			await field.press("ArrowDown");
			is("past the newest", await field.inputValue(), "");
			is("the folder there was", await folder.inputValue(), "/home/user");
			await field.press("ArrowUp");
			await field.press("ArrowUp");
			await field.pressSequentially(" --watch");
			is("typed after it", await field.inputValue(), "npm test --watch");
			// What someone has typed is theirs.
			await field.press("ArrowUp");
			await field.press("ArrowDown");
			is("once typed", await field.inputValue(), "npm test --watch");
		},
	},
	{
		name: "Run again, on a command run from here, runs it in its folder and goes to it, leaving what was being typed",
		story: "compute--sandbox-logs--long-output",
		run: async (page) => {
			await page.setViewportSize({ width: 1280, height: 420 });
			const field = page.getByRole("textbox", { name: "Run a command" });
			const folder = page.getByRole("textbox", { name: "Folder" });
			await folder.fill("/home/user/app");
			await field.fill("make all");
			await field.press("Enter");
			await folder.fill("");
			await field.fill("half typed");
			const again = page.getByRole("button", { name: "Run make all again" });
			await again.click();
			// The sample's clock stands still, so which of the two rows is over the other says nothing.
			const row = page.locator("[data-log]", { has: page.locator("button[aria-expanded=true]:focus") });
			await row.getByRole("button", { name: "make all", exact: true }).waitFor();
			is("its rows", await page.getByRole("button", { name: "make all", exact: true }).count(), 2);
			const box = await row.boundingBox();
			is("it is on screen", box !== null && box.y >= 0 && box.y < 420, true);
			await row.locator("xpath=following-sibling::tr[1]").getByText("In /home/user/app").waitFor();
			is("the draft", await field.inputValue(), "half typed");
			// The same words for another folder are another command, and stay too.
			await field.fill("make all");
			await again.first().click();
			await settles("its rows", () => page.getByRole("button", { name: "make all", exact: true }).count(), 3);
			is("the draft for another folder", await field.inputValue(), "make all");
		},
	},
	{
		name: "a command run elsewhere is put in the box to look at before it runs, and what was typed can be put back",
		story: "compute--sandbox-logs--long-output",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const folder = page.getByRole("textbox", { name: "Folder" });
			const rows = page.locator("[data-log]");
			const before = await rows.count();
			await field.fill("half typed");
			const edit = page.getByRole("button", { name: "Edit and run npm ci --loglevel verbose" });
			await edit.click();
			is("the command", await field.inputValue(), "npm ci --loglevel verbose");
			is("its folder", await folder.inputValue(), "/home/user/app");
			is("focus", await field.evaluate((element) => element === document.activeElement), true);
			is("nothing ran", await rows.count(), before);
			await page.getByRole("button", { name: "Put back what I typed" }).click();
			is("what was typed", await field.inputValue(), "half typed");
			is("its folder again", await folder.inputValue(), "/home/user");
			await edit.click();
			// Typed at the end, where someone adds a flag.
			await field.pressSequentially(" --omit dev");
			is("the command, edited", await field.inputValue(), "npm ci --loglevel verbose --omit dev");
			await field.press("Enter");
			await page.getByRole("button", { name: "npm ci --loglevel verbose --omit dev", exact: true }).waitFor();
			await settles("what was typed, once that has started", () => field.inputValue(), "half typed");
		},
	},
	{
		name: "emptying a box that Edit and run filled has what was typed back, and the key held down stops there",
		story: "compute--sandbox-logs--long-output",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const folder = page.getByRole("textbox", { name: "Folder" });
			const edit = page.getByRole("button", { name: "Edit and run npm ci --loglevel verbose" });
			await folder.fill("/srv");
			await field.fill("half typed");
			await edit.click();
			is("its folder", await folder.inputValue(), "/home/user/app");
			const described = await field.evaluate(
				(element) => document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent,
			);
			is(
				"what describes the field",
				described,
				"It may have run with variables, input or a time limit. Look it over, then press Run.",
			);
			await field.press("ControlOrMeta+a");
			// Pressed again while it is down, as a key held down is.
			for (let time = 0; time < 5; time += 1) await page.keyboard.down("Backspace");
			await page.keyboard.up("Backspace");
			is("what was typed", await field.inputValue(), "half typed");
			is("its folder again", await folder.inputValue(), "/srv");
			await field.press("Backspace");
			is("the next press", await field.inputValue(), "half type");
		},
	},
	{
		name: "a line that Up brings back says so where it may have had more to it, and not where it ran from here",
		story: "compute--sandbox-logs--default",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const folder = page.getByRole("textbox", { name: "Folder" });
			const doubt = page.locator(".kt-form-field-hint", { hasText: "It may have run with variables" });
			await field.press("ArrowUp");
			is("the last", await field.inputValue(), "npm run dev");
			is("said of it", await doubt.count(), 1);
			await field.press("End");
			await field.pressSequentially(" --host");
			is("said of it, edited", await doubt.count(), 1);
			await field.fill("");
			is("its folder, emptied", await folder.inputValue(), "/home/user");
			is("said once it is emptied", await doubt.count(), 0);
			await field.fill("make all");
			await field.press("Enter");
			await settles("the field", () => field.inputValue(), "");
			await field.press("ArrowUp");
			// The sample's clock stands still, so the two newest are in no order.
			if ((await field.inputValue()) !== "make all") await field.press("ArrowUp");
			is("the one run from here", await field.inputValue(), "make all");
			is("said of that", await doubt.count(), 0);
			// Nothing is said of that one, and a folder typed before it can be had back all the same.
			await field.fill("");
			await folder.fill("/srv");
			await field.press("ArrowUp");
			if ((await field.inputValue()) !== "make all") await field.press("ArrowUp");
			is("its own folder", await folder.inputValue(), "/home/user");
			await page.getByRole("button", { name: "Put back what I typed" }).click();
			is("the folder typed before", await folder.inputValue(), "/srv");
		},
	},
	{
		name: "Overview's Run a command opens Logs with the Run box ready, and the Logs tab leaves focus alone",
		story: "compute--sandbox-page--overview",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			await page.getByRole("link", { name: "Run a command" }).press("Enter");
			await field.waitFor();
			await settles("focus", () => field.evaluate((element) => element === document.activeElement), true);
			await toTab(page, "Overview");
			await toTab(page, "Logs");
			await field.waitFor();
			is("focus, by the tab", await field.evaluate((element) => element === document.activeElement), false);
		},
	},
	{
		name: "a run that got no answer can be found out about after others, and runs once",
		story: "compute--sandbox-logs--run-unanswered",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const row = (name: string) => page.getByRole("button", { name, exact: true });
			await field.fill("make deploy");
			await field.press("Enter");
			const notice = page.getByText("make deploy may have started");
			await notice.waitFor();
			is("the draft", await field.inputValue(), "make deploy");
			await field.fill("ls");
			await field.press("Enter");
			await row("ls").waitFor();
			is("the notice, after another", await notice.count(), 1);
			await field.fill("make deploy");
			await page.getByRole("button", { name: "Try again" }).click();
			await notice.waitFor({ state: "detached" });
			is("it ran once", await row("make deploy").count(), 1);
			is("the draft, now it has started", await field.inputValue(), "");
			// The same line run again, rather than Try again, is another try at it too.
			await field.fill("make clean");
			await field.press("Enter");
			await page.getByText("make clean may have started").waitFor();
			await field.press("Enter");
			await settles("the field", () => field.inputValue(), "");
			is("it ran once too", await row("make clean").count(), 1);
			// So is its row's Run again, however its folder was typed.
			const folder = page.getByRole("textbox", { name: "Folder" });
			await folder.fill("app/../app/.");
			await field.fill("make dist");
			await field.press("Enter");
			await page.getByText("make dist may have started").waitFor();
			const again = page.getByRole("button", { name: "Run make dist again" });
			await row("make dist").waitFor({ timeout: 12_000 });
			await row("make dist").click();
			await again.click();
			await page.getByText("make dist may have started").waitFor({ state: "detached" });
			is("it ran once as well", await row("make dist").count(), 1);
			// And one after it is answered is one more.
			await field.fill("make clean");
			await field.press("Enter");
			await settles("its rows", () => row("make clean").count(), 2);
		},
	},
	{
		name: "a run too old to ask about stays, and its line isn't sent again until it is dismissed",
		story: "compute--sandbox-page--logs-held",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const press = (name: string) => page.getByRole("button", { name, exact: true }).click();
			const sent = (text: string) => page.getByText(`Runs sent: ${text}`, { exact: true });
			await field.fill("make deploy");
			await field.press("Enter");
			await sent("1, under keys: 1").waitFor();
			await press("Lose the answer");
			await page.getByText("make deploy may have started").waitFor();
			await page.clock.fastForward(24 * 3_600_000);
			await press("Try again");
			const notice = page.getByText("Kantel can't say whether make deploy started");
			await notice.waitFor();
			await settles("focus", () => focused(page), "button Dismiss");
			await field.press("Enter");
			is("Run", await page.getByRole("button", { name: "Run", exact: true }).isDisabled(), true);
			is("sent", await sent("1, under keys: 1").count(), 1);
			is("the notice", await notice.count(), 1);
			is("the line", await field.inputValue(), "make deploy");
			await press("Dismiss");
			await notice.waitFor({ state: "detached" });
			await field.press("Enter");
			await sent("2, under keys: 2").waitFor();
		},
	},
	{
		name: "a run Kantel can't answer for stays, and its line isn't sent again until it is dismissed",
		story: "compute--sandbox-logs--run-unknowable",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const row = page.getByRole("button", { name: "make deploy", exact: true });
			await field.fill("make deploy");
			await field.press("Enter");
			await page.getByText("Kantel can't say whether make deploy started").waitFor();
			await field.press("Enter");
			is("its rows", await row.count(), 0);
			await page.getByRole("button", { name: "Dismiss", exact: true }).click();
			await field.press("Enter");
			await row.waitFor();
		},
	},
	{
		name: "one run from here doesn't hide another's that started just before it",
		story: "compute--sandbox-logs--run-between",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			await field.fill("mine");
			await field.press("Enter");
			await page.getByRole("button", { name: "mine", exact: true }).waitFor();
			await page.getByRole("button", { name: "theirs", exact: true }).waitFor({ timeout: 12_000 });
		},
	},
	{
		name: "a command being typed, or on its way, outlasts its host going away",
		story: "compute--sandbox-logs--run-host-away",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			const button = page.getByRole("button", { name: "Run", exact: true });
			const host = (to: "away" | "back") => page.getByRole("button", { name: `Host ${to}` }).click();
			await host("away");
			await field.waitFor({ state: "detached" });
			await host("back");
			await field.fill("make all");
			await host("away");
			is("the draft while it is away", await field.inputValue(), "make all");
			is("Run while it is away", await button.isDisabled(), true);
			await field.press("Enter");
			await host("back");
			is("the draft", await field.inputValue(), "make all");
			await field.press("Enter");
			await page.getByText("Runs asked for: 1").waitFor();
			await host("away");
			await host("back");
			is("it is on its way still", await button.getAttribute("aria-busy"), "true");
			await field.press("Enter");
			await page.getByText("Runs asked for: 1").waitFor();
		},
	},
	{
		name: "a command on its way isn't run twice",
		story: "compute--sandbox-logs--run-slow",
		run: async (page) => {
			const field = page.getByRole("textbox", { name: "Run a command" });
			await field.fill("make all");
			await field.press("Enter");
			const button = page.getByRole("button", { name: "Run", exact: true });
			await settles("busy", () => button.getAttribute("aria-busy"), "true");
			await field.press("Enter");
			await button.click({ force: true });
			is("the draft", await field.inputValue(), "make all");
		},
	},
	{
		name: "Refresh, and coming back to the tab, read a live folder again and leave the person where they were",
		story: "compute--sandbox-page--files-changing",
		run: async (page) => {
			const row = (name: string) => page.locator(`[data-entry="home/user/${name}"]`);
			const rows = page.locator("[data-entry]");
			const reads = (count: number) => page.getByText(`Reads of the folder: ${count}`).waitFor();
			for (const shown of [40, 60]) {
				await page.getByRole("button", { name: "Show more" }).click();
				await settles(`${shown} rows`, () => rows.count(), shown);
			}
			await row("app.log").getByRole("button").click();
			const preview = page.getByRole("region", { name: "app.log" });
			await preview.getByText("line 50").waitFor();
			const text = preview.locator("pre");
			await text.evaluate((element) => {
				element.scrollTop = 200;
			});
			await page.getByRole("button", { name: "Refresh" }).press("Enter");
			await row("made-2.txt").waitFor();
			is("one gone", await row("run-01.json").count(), 0);
			is("rows after", await rows.count(), 60);
			is("focus", await focused(page), "button Refresh");
			await preview.getByText("line 100").waitFor();
			is("the preview's scroll", await text.evaluate((element) => element.scrollTop), 200);
			await row("run-59.json").scrollIntoViewIfNeeded();
			const top = await row("run-59.json").evaluate((element) => element.getBoundingClientRect().top);
			await show(page, "hidden");
			await page.waitForTimeout(300);
			await reads(2);
			await show(page, "visible");
			await row("made-3.txt").waitFor();
			await reads(3);
			is("the last row's place", await row("run-59.json").evaluate((e) => e.getBoundingClientRect().top), top);
			is("the open file", await preview.count(), 1);
		},
	},
	{
		name: "files chosen or dropped go into the open folder, and one that is there only once Replace is pressed",
		story: "compute--sandbox-page--files",
		run: async (page) => {
			const row = (path: string) => page.locator(`[data-entry="${path}"]`);
			const file = (name: string, text: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
			const upload = async (...files: ReturnType<typeof file>[]) => {
				const chooser = page.waitForEvent("filechooser");
				await page.getByRole("button", { name: "Upload", exact: true }).press("Enter");
				await (await chooser).setFiles(files);
			};
			await row("home/user/notes.md").waitFor();
			await upload(file("new.txt", "new"), file("notes.md", "other words"));
			await row("home/user/new.txt").waitFor();
			await page.getByText("There's already one in /home/user. Replace it?").waitFor();
			await row("home/user/notes.md").getByText("412 B").waitFor();
			await page.getByRole("button", { name: "Replace notes.md" }).press("Enter");
			await row("home/user/notes.md").getByText("11 B").waitFor();
			for (const name of ["new.txt", "notes.md"]) await page.getByRole("button", { name: `Dismiss ${name}` }).click();
			is("the list, once each is dismissed", await page.getByRole("region", { name: "Uploads" }).count(), 0);

			// Dropped on the folder that is open now, which says where they go while they are over it.
			await row("home/user/app").getByRole("button").click();
			await row("home/user/app/package.json").waitFor();
			const dropped = await page.evaluateHandle(() => {
				const data = new DataTransfer();
				data.items.add(new File(["a,b"], "data.csv", { type: "text/csv" }));
				return data;
			});
			const over = row("home/user/app/package.json");
			await over.dispatchEvent("dragenter", { dataTransfer: dropped });
			await over.dispatchEvent("dragover", { dataTransfer: dropped });
			await page.getByText("Drop to upload to /home/user/app").waitFor();
			await over.dispatchEvent("drop", { dataTransfer: dropped });
			await row("home/user/app/data.csv").waitFor();
			is("what said where", await page.getByText("Drop to upload to").count(), 0);
			// Beside it, a drop does nothing: the browser would leave the page to open the file.
			is(
				"a near miss is the page's",
				await page.evaluate(
					(data) =>
						document.body.dispatchEvent(
							new DragEvent("drop", { dataTransfer: data as DataTransfer, bubbles: true, cancelable: true }),
						),
					dropped,
				),
				false,
			);
		},
	},
	{
		name: "an upload goes on while another tab shows, and Cancel lets go of it",
		story: "compute--sandbox-page--files",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page.locator('[data-entry="home/user/notes.md"]').waitFor();
			await held(page, async () => {
				const chooser = page.waitForEvent("filechooser");
				await page.getByRole("button", { name: "Upload", exact: true }).click();
				await (await chooser).setFiles([
					{ name: "one.txt", mimeType: "text/plain", buffer: Buffer.from("1") },
					{ name: "two.txt", mimeType: "text/plain", buffer: Buffer.from("2") },
				]);
				await page.getByRole("button", { name: "Cancel two.txt" }).press("Enter");
				await settles("rows", () => page.locator("[data-upload]").count(), 1);
				await page.getByRole("link", { name: "Overview" }).click();
			});
			await page.getByRole("link", { name: "Files" }).click();
			await page.locator('[data-entry="home/user/one.txt"]').waitFor();
			await page.locator("[data-upload=done]").waitFor();
			is("one let go of", await page.locator('[data-entry="home/user/two.txt"]').count(), 0);
		},
	},
	{
		name: "an upload cancelled on its way says it may be there until its folder has been read again",
		story: "compute--sandbox-page--files",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page.locator('[data-entry="home/user/notes.md"]').waitFor();
			// Neither the upload's end nor the read of its folder comes before what is said has been seen.
			await held(page, async () => {
				const chooser = page.waitForEvent("filechooser");
				await page.getByRole("button", { name: "Upload", exact: true }).click();
				await (await chooser).setFiles([{ name: "one.txt", mimeType: "text/plain", buffer: Buffer.from("1") }]);
				await page.locator("[data-upload=sending]").waitFor();
				await page.getByRole("button", { name: "Cancel one.txt" }).press("Enter");
				await page
					.getByText("It may have arrived before it was cancelled: look in /home/user.", { exact: true })
					.waitFor();
			});
			await page.locator("[data-upload]").waitFor({ state: "detached" });
			is("the file", await page.locator('[data-entry="home/user/one.txt"]').count(), 0);
		},
	},
	{
		name: "a snapshot's files, which don't change, have no Refresh",
		story: "compute--sandbox-page--stopped-files",
		run: async (page) => {
			await page.getByRole("button", { name: "Up", exact: true }).waitFor();
			is("Refresh", await page.getByRole("button", { name: "Refresh" }).count(), 0);
		},
	},
	{
		name: "Logs follows from the start, at the top of the list, and asks for nothing while hidden",
		story: "compute--sandbox-logs--arriving",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const row = page.locator("[data-log=cmd_6]");
			await row.getByText("Running").waitFor();
			is("Follow", await page.getByRole("switch", { name: "Follow" }).isChecked(), true);
			const first = await logTop(page, "cmd_6");
			await page.clock.runFor(16_000);
			await page.locator("[data-log=cmd_new_1]").waitFor();
			// However many a slow machine has had time for, and found and measured at once (a locator does one, then the other),
			// as another may come at any time and push it down.
			const newest = await page.evaluate(() => {
				const row = document.querySelector("[data-log]");
				return { id: row?.getAttribute("data-log"), top: row?.getBoundingClientRect().top ?? 0 };
			});
			is("the newest is a new one", newest.id?.startsWith("cmd_new"), true);
			still("and is where the last was", newest.top, first);
			is(
				"a later failure's output",
				await page.getByRole("button", { name: "echo 1" }).getAttribute("aria-expanded"),
				"false",
			);
			is(
				"the first failure's",
				await page.getByRole("button", { name: "pnpm build", exact: true }).getAttribute("aria-expanded"),
				"true",
			);
			await page.clock.runFor(16_000);
			await row.getByText("Running").waitFor({ state: "detached" });
			const asked = page.getByText("Asked for:");
			await show(page, "hidden");
			await page.clock.runFor(1_000);
			const before = await asked.textContent();
			await page.clock.runFor(180_000);
			is("asked for while hidden", await asked.textContent(), before);
			await show(page, "visible");
			await page.clock.runFor(1_000);
			is("asked again once shown", (await asked.textContent()) === before, false);
		},
	},
	{
		name: "reads that fail, of what is new and then of the whole, take nothing away",
		story: "compute--sandbox-logs--arriving-unread",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page.getByRole("button", { name: "npm run dev", exact: true }).waitFor();
			await page.clock.runFor(16_000);
			await page.locator("[data-log=cmd_new_1]").waitFor();
			// Whether it ever goes, however briefly.
			await page.evaluate(() => {
				new MutationObserver(() => {
					if (document.querySelector("[data-log=cmd_new_1]") === null) document.body.dataset.went = "";
				}).observe(document.body, { childList: true, subtree: true });
			});
			await page.clock.runFor(30_000);
			await page.locator("[data-log=cmd_new_3]").waitFor();
			is("it went", await page.locator("body[data-went]").count(), 0);
		},
	},
	{
		name: "a row opened or scrolled to stays where it is as others arrive",
		story: "compute--sandbox-logs--arriving",
		// Taller than the list, which can't scroll until it has to.
		page: { viewport: { width: 1280, height: 1400 } },
		before: (page) => page.clock.install(),
		run: async (page) => {
			const arrived = page.locator("[data-log^=cmd_new]");
			await page.getByRole("button", { name: "npm test", exact: true }).click();
			await page.getByRole("region", { name: "stdout" }).first().waitFor();
			const opened = await logTop(page, "cmd_5");
			await page.clock.runFor(21_000);
			await arrived.nth(1).waitFor();
			still("the opened row, once two arrived", await logTop(page, "cmd_5"), opened);
			await page.getByRole("button", { name: "npm test", exact: true }).click();
			await page.locator("[data-log=cmd_4]").evaluate((row) => row.scrollIntoView({ block: "start" }));
			const scrolled = await logTop(page, "cmd_4");
			await page.clock.runFor(20_000);
			await arrived.nth(3).waitFor();
			still("the row scrolled to, once two more did", await logTop(page, "cmd_4"), scrolled);
		},
	},
	{
		name: "an output that fills the window stays where it is as others arrive",
		story: "compute--sandbox-logs--arriving",
		page: { viewport: { width: 1280, height: 320 } },
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page.getByRole("button", { name: "npm ci --loglevel verbose" }).click();
			const output = page.getByRole("region", { name: "stdout" }).last();
			await output.evaluate((box) => box.scrollIntoView({ block: "start" }));
			const top = () => output.evaluate((box) => box.getBoundingClientRect().top);
			const before = await top();
			await page.clock.runFor(21_000);
			await page.locator("[data-log=cmd_new_2]").waitFor();
			still("the output, once two arrived", await top(), before);
		},
	},
	{
		name: "and on a phone",
		story: "compute--sandbox-logs--phone-arriving",
		page: phone,
		before: (page) => page.clock.install(),
		run: async (page) => {
			const arrived = page.locator("[data-log^=cmd_new]");
			await page.getByRole("button", { name: "npm test", exact: true }).click();
			await page.getByRole("region", { name: "stdout" }).first().waitFor();
			const opened = await logTop(page, "cmd_5");
			await page.clock.runFor(21_000);
			await arrived.nth(1).waitFor();
			still("the opened row, once two arrived", await logTop(page, "cmd_5"), opened);
			await page.getByRole("button", { name: "npm test", exact: true }).click();
			await page.locator("[data-log=cmd_4]").evaluate((row) => row.scrollIntoView({ block: "start" }));
			const scrolled = await logTop(page, "cmd_4");
			await page.clock.runFor(20_000);
			await arrived.nth(3).waitFor();
			still("the row scrolled to, once two more did", await logTop(page, "cmd_4"), scrolled);
		},
	},
	{
		name: "and in the console, whose page scrolls in a column",
		story: "compute--sandbox-logs--arriving-in-column",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const arrived = page.locator("[data-log^=cmd_new]");
			await page.getByRole("button", { name: "npm test", exact: true }).click();
			await page.getByRole("region", { name: "stdout" }).first().waitFor();
			const opened = await logTop(page, "cmd_5");
			await page.clock.runFor(21_000);
			await arrived.nth(1).waitFor();
			still("the opened row, once two arrived", await logTop(page, "cmd_5"), opened);
			await page.getByRole("button", { name: "npm test", exact: true }).click();
			await page.locator("[data-log=cmd_4]").evaluate((row) => row.scrollIntoView({ block: "start" }));
			const scrolled = await logTop(page, "cmd_4");
			await page.clock.runFor(20_000);
			await arrived.nth(3).waitFor();
			still("the row scrolled to, once two more did", await logTop(page, "cmd_4"), scrolled);
		},
	},
	{
		name: "Stop ends a running command, whose row says so and takes the focus",
		story: "compute--sandbox-logs--default",
		run: async (page) => {
			const row = page.locator("[data-log=cmd_6]");
			await row.getByText("Running").waitFor();
			is("Stops offered", await page.getByRole("button", { name: /^Stop / }).count(), 1);
			await row.getByRole("button", { name: "Stop npm run dev" }).press("Enter");
			await row.getByText("Killed").waitFor();
			is("Stop once it has ended", await row.getByRole("button", { name: /^Stop / }).count(), 0);
			is("focus", await focused(page), "button npm run dev");
			is("it stays closed", await row.getByRole("button").getAttribute("aria-expanded"), "false");
			await page.getByRole("status").filter({ hasText: "npm run dev has ended" }).waitFor();
			// What is read of it later agrees.
			await page.waitForTimeout(5_500);
			is("Running", await row.getByText("Running").count(), 0);
		},
	},
	{
		name: "a command whose host couldn't be told says so, in Logs opened again too, until it is",
		story: "compute--sandbox-logs--stop-undelivered",
		run: async (page) => {
			const stop = page.getByRole("button", { name: "Stop npm run dev" });
			const notice = page.getByRole("status").filter({ hasText: "may still be running" });
			const row = page.locator("[data-log=cmd_6]");
			const again = page.getByRole("button", { name: "Open Logs again" });
			await stop.click();
			await notice.waitFor();
			await row.getByText("Killed").waitFor();
			await again.click();
			await notice.waitFor();
			// It may still run, so it isn't offered to be run beside itself until it is stopped.
			const rerun = page.getByRole("button", { name: "Edit and run npm run dev" });
			await row.getByRole("button", { name: "npm run dev", exact: true }).click();
			await page.getByText("In /home/user/app").first().waitFor();
			is("Run again while it may run", await rerun.count(), 0);
			await stop.click();
			await stop.waitFor({ state: "detached" });
			await rerun.waitFor();
			is("notices once it is told", await notice.count(), 0);
			await again.click();
			await row.getByText("Killed").waitFor();
			is("Stops once Logs is opened again", await stop.count(), 0);
			is("notices once Logs is opened again", await notice.count(), 0);
		},
	},
	{
		name: "a stopped command's last output is read though Follow saw it end first",
		story: "compute--sandbox-logs--stop-seen-first",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const row = page.locator("[data-log=cmd_6]");
			await row.getByRole("button", { name: "Stop npm run dev" }).click();
			await page.clock.runFor(6_000);
			await row.getByText("Killed").waitFor();
			await page.clock.runFor(4_000);
			await page.getByRole("status").filter({ hasText: "npm run dev has ended" }).waitFor();
			await row.getByRole("button", { name: "npm run dev", exact: true }).click();
			await page.getByRole("region", { name: "stdout" }).getByText("its last words").waitFor();
		},
	},
	{
		name: "a command that couldn't be stopped runs on, and says why",
		story: "compute--sandbox-logs--stop-failed",
		run: async (page) => {
			const stop = page.getByRole("button", { name: "Stop npm run dev" });
			await stop.click();
			await page.getByRole("alert").getByText("Kantel can't be reached.").waitFor();
			await page.locator("[data-log=cmd_6]").getByText("Running").waitFor();
			is("focus", await focused(page), "button Stop npm run dev");
		},
	},
	{
		name: "a long output is read a page at a time, back and on again",
		story: "compute--sandbox-logs--long-output",
		run: async (page) => {
			const output = page.getByRole("region", { name: "stdout" });
			await page.getByText("125 KB to 189 KB of 189 KB").waitFor();
			await page.getByRole("button", { name: "Earlier" }).press("Enter");
			await page.getByText("61 KB to 125 KB of 189 KB").waitFor();
			is("one page of it at most", ((await output.textContent()) ?? "").length <= 65_536, true);
			await page.getByRole("button", { name: "Later" }).click();
			await page.getByText("125 KB to 189 KB of 189 KB").waitFor();
		},
	},
	{
		name: "a running command's earlier output is read without being pulled back to its end",
		story: "compute--sandbox-logs--running-long",
		run: async (page) => {
			const output = page.getByRole("region", { name: "stdout" });
			const text = async () => (await output.textContent()) ?? "";
			await page.getByRole("button", { name: "Earlier" }).press("Enter");
			await page.waitForTimeout(500);
			const earlier = await text();
			await page.waitForTimeout(2_500);
			is("it stays while more is printed", (await text()) === earlier, true);
			await page.getByRole("button", { name: "Later" }).click();
			await page.waitForTimeout(500);
			const last = await text();
			is("it moved on", last === earlier, false);
			// A page it filled while it was being read is one more press.
			if (await page.getByRole("button", { name: "Later" }).isEnabled())
				await page.getByRole("button", { name: "Later" }).click();
			await page.waitForTimeout(2_500);
			is("and is followed again", (await text()) === last, false);
		},
	},
	{
		name: "a running command that isn't followed has its earlier output too",
		story: "compute--sandbox-logs--four-running",
		run: async (page) => {
			const last = page.getByRole("region", { name: "stdout" }).nth(3);
			const text = async () => (await last.textContent()) ?? "";
			const earlier = page.getByRole("button", { name: "Earlier" }).nth(3);
			await earlier.waitFor();
			const end = await text();
			await page.waitForTimeout(2_500);
			is("it isn't followed", (await text()) === end, true);
			await earlier.click();
			await page.waitForTimeout(500);
			const before = await text();
			is("it went back", before === end, false);
			// Closing one that is followed gives it that one's place; what is being read stays.
			await page.getByRole("button", { name: "npm run dev", exact: true }).click();
			await page.waitForTimeout(2_000);
			is(
				"it stays where it was",
				(await page.getByRole("region", { name: "stdout" }).nth(2).textContent()) === before,
				true,
			);
		},
	},
	{
		name: "the Egress log shows when the account's settings can't be read",
		story: "compute--egress--account---settings-unread",
		run: async (page) => {
			await page.getByRole("button", { name: "Try again" }).waitFor();
			await page.locator("tbody tr").first().waitFor();
			is("what can't be read", await page.getByRole("button", { name: "Try again" }).count(), 1);
		},
	},
	{
		name: "a sandbox's Egress tab offers its own rule for a host no rule allows",
		story: "compute--egress-page--no-environment",
		run: async (page) => {
			await page.getByRole("button", { name: /example-tracker\.io/ }).click();
			await page.getByRole("button", { name: "Allow example-tracker.io" }).click();
			const dialog = page.getByRole("dialog", { name: "Add rule" });
			is("the domain", await dialog.getByRole("textbox", { name: "Domain" }).inputValue(), "example-tracker.io");
			await dialog.getByRole("button", { name: "Add rule" }).click();
			await dialog.waitFor({ state: "detached" });
			await page.getByRole("button", { name: "Remove the rule for example-tracker.io" }).waitFor();
		},
	},
	{
		name: "a sandbox's Egress tab keeps its log as it was when its variables and rules arrive",
		story: "compute--egress-page--log-first",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const denial = page.getByRole("button", { name: /webhook\.site/ });
			await denial.click();
			is("read with the rest on its way", await page.getByRole("heading", { name: "Rules" }).count(), 0);
			// As long as the story keeps them back.
			await page.clock.fastForward(10_000);
			await page.getByRole("heading", { name: "Rules" }).waitFor();
			is("still open", await denial.getAttribute("aria-expanded"), "true");
		},
	},
	{
		name: "a sandbox's Egress tab reads past its first page, and has Kantel answer a filter",
		story: "compute--egress-page--long",
		run: async (page) => {
			const rows = page.locator("[data-egress]");
			await rows.first().waitFor();
			const first = await rows.count();
			await page.getByRole("button", { name: "Show more" }).click();
			await page.waitForFunction((had) => document.querySelectorAll("[data-egress]").length > had, first);
			await page.getByRole("searchbox", { name: "Search the log" }).fill("no-such-host");
			await page.getByText("Nothing matches so far.").waitFor();
			is("rows left", await rows.count(), 0);
		},
	},
	{
		name: "Logs shows the history it has when the other can't be read",
		story: "compute--sandbox-logs--events-unread",
		run: async (page) => {
			const failure = page.getByRole("alert").filter({ hasText: "Kantel can't be reached" });
			await failure.waitFor();
			await page.getByRole("radio", { name: "Commands" }).click();
			await page.getByRole("button", { name: "npm run dev", exact: true }).waitFor();
			is("failures over the commands", await failure.count(), 0);
			await page.getByRole("radio", { name: "Events" }).click();
			await failure.waitFor();
		},
	},
	{
		name: "and the other way round",
		story: "compute--sandbox-logs--commands-unread",
		run: async (page) => {
			const failure = page.getByRole("alert").filter({ hasText: "Kantel can't be reached" });
			await failure.waitFor();
			await page.getByRole("radio", { name: "Events" }).click();
			await page.locator("[data-log]").first().waitFor();
			is("failures over the events", await failure.count(), 0);
		},
	},
	{
		name: "a command's last output stays when the rest of it can't be read",
		story: "compute--sandbox-logs--end-unread",
		run: async (page) => {
			await page.getByRole("button", { name: "Try again" }).waitFor();
			const output = (await page.getByRole("region", { name: "stdout" }).textContent()) ?? "";
			is("its last line is there", output.includes("the last line"), true);
		},
	},
	{
		name: "each of Logs' filters shows what its own history has, however recent the other's",
		story: "compute--sandbox-logs--histories-apart",
		run: async (page) => {
			const shown = () => page.locator("[data-log]").count();
			const more = page.getByRole("button", { name: "Show more" });
			await more.waitFor();
			is("with both, back to the later", await shown(), 3);
			await page.getByRole("radio", { name: "Commands" }).click();
			await page.getByRole("button", { name: "node --version" }).waitFor();
			is("more commands to read", await more.count(), 0);
			await page.getByRole("radio", { name: "Events" }).click();
			is("events", await shown(), 3);
			await more.click();
			// All six, a memory kill, and its making.
			await page.getByText("Created").waitFor();
			is("events, all read", await shown(), 8);
		},
	},
	{
		name: "a lost sandbox's command shows as killed at once, then as it ended, and is never followed",
		story: "compute--sandbox-logs--lost-since",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page.getByRole("button", { name: "npm run dev", exact: true }).waitFor();
			const row = page.locator("[data-log=cmd_6]");
			await row.getByText("Killed").waitFor();
			await page.getByRole("region", { name: "stdout" }).waitFor();
			await page.clock.runFor(61_000);
			await row.getByText("7", { exact: true }).waitFor();
			await page.getByText("Its last words").waitFor();
			is("running", await page.getByText("Running").count(), 0);
			is("followed", await page.getByText("was followed").count(), 0);
		},
	},
	{
		name: "an event written long after its change still comes to open Logs",
		story: "compute--sandbox-logs--event-late",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page.getByRole("button", { name: "npm run dev", exact: true }).waitFor();
			is("before it is written", await page.getByText("Written late").count(), 0);
			await page.clock.runFor(61_000);
			await page.getByText("Written late").waitFor();
		},
	},
	{
		name: "a command whose last output didn't come with its end keeps what came, and says so",
		story: "compute--sandbox-logs--end-unread",
		run: async (page) => {
			await page.getByRole("alert").getByText("The sandbox is stopped. Resume it first.").waitFor();
			await page.getByText("Killed").first().waitFor();
			is("its output stays", ((await page.getByRole("region", { name: "stdout" }).textContent()) ?? "") !== "", true);
			await page.getByRole("button", { name: "Try again" }).waitFor();
		},
	},
	{
		name: "closing a command lets go of the earlier page it was reading",
		story: "compute--sandbox-logs--earlier-slow",
		run: async (page) => {
			await page.getByRole("button", { name: "Earlier" }).click();
			await page.getByText("Reads let go: 0").waitFor();
			await page.locator("[data-log=cmd_3]").getByRole("button").click();
			await page.getByText("Reads let go: 1").waitFor();
		},
	},
	// In these two the first press is never answered, and a second that got through would be refused with a notice.
	{
		name: "Stop, pressed twice, is asked once and keeps focus",
		story: "compute--sandbox-page--answering-slowly",
		run: async (page) => {
			await page.getByRole("button", { name: "Stop" }).press("Enter");
			await page.getByText("Stopping").waitFor();
			await page.keyboard.press("Enter");
			// Forced: Playwright won't press a busy button either.
			await page.getByRole("button", { name: "Stop" }).click({ force: true });
			is("busy", await page.getByRole("button", { name: "Stop" }).getAttribute("aria-busy"), "true");
			is("notices", await page.getByText("Asked twice").count(), 0);
			is("focus", await focused(page), "button Stop");
		},
	},
	{
		name: "Resume and Stop in the list, pressed twice, are asked once and say so at once",
		story: "compute--sandboxes-page--answering-slowly",
		run: async (page) => {
			const stopped = page.locator("tr[data-sandbox]", { hasText: "render-farm" });
			const resume = stopped.getByRole("button", { name: "Resume render-farm" });
			await resume.press("Enter");
			await stopped.getByText("Starting").waitFor();
			await page.keyboard.press("Enter");
			is("focus", await focused(page), "button Resume render-farm");
			const running = page.locator("tr[data-sandbox]", { hasText: "api-server" });
			await running.getByRole("button", { name: "Actions for api-server" }).click();
			await page.getByRole("menuitem", { name: "Stop", exact: true }).click();
			await running.getByText("Stopping").waitFor();
			await running.getByRole("button", { name: "Actions for api-server" }).click();
			// Named with why it can't be pressed.
			is("Stop again", await page.getByRole("menuitem", { name: /^Stop\s*Stopping$/ }).isDisabled(), true);
			is("notices", await page.getByText("Asked twice").count(), 0);
		},
	},
	{
		name: "a sandbox stopped while the rest of the list comes stays stopped",
		story: "compute--sandboxes-page--coming-in-pages",
		run: async (page) => {
			const running = page.locator("tr[data-sandbox]", { hasText: "Running" }).first();
			const row = page.locator(`tr[data-sandbox="${await running.getAttribute("data-sandbox")}"]`);
			await row.getByRole("button", { name: /^Actions for/ }).click();
			await page.getByRole("menuitem", { name: "Stop", exact: true }).click();
			await row.getByText("Stopped").waitFor();
			await page.locator("tr[data-sandbox]").nth(59).waitFor({ state: "attached" });
			is("still stopped", await row.getByText("Stopped").count(), 1);
		},
	},
	{
		name: "a fork's notice leads to it",
		story: "compute--console--sandboxes",
		run: async (page) => {
			await page.getByRole("link", { name: "api-server", exact: true }).click();
			await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
			const actions = page.getByRole("button", { name: "Actions for api-server" });
			await actions.click();
			await page.getByRole("menuitem", { name: "Fork" }).click();
			await page.getByRole("link", { name: "Open api-server-fork" }).click();
			await until(page, "the fork is open", () => document.title === "api-server-fork – Kantel");
		},
	},
	{
		name: "a private port's new link says it ends the one before, and is made only once that is confirmed",
		story: "compute--sandbox-page--overview",
		run: async (page) => {
			const made = page.getByText("Copy port 3000's link now.");
			const ask = page.getByRole("dialog", { name: "New link?" });
			await page.locator('tr[data-port="3000"]').getByRole("button", { name: "New link" }).click();
			await ask.getByText("Links to port 3000 shared before stop working.").waitFor();
			await ask.getByRole("button", { name: "Cancel" }).click();
			await ask.waitFor({ state: "hidden" });
			is("a link made by Cancel", await made.count(), 0);
			await page.locator('tr[data-port="3000"]').getByRole("button", { name: "New link" }).click();
			await ask.getByRole("button", { name: "New link" }).click();
			await made.waitFor();
			await page.getByRole("button", { name: "Expose" }).click();
			const expose = page.getByRole("dialog", { name: "Expose a port" });
			await expose.getByLabel("Port").fill("3000");
			await expose.getByText("Links to port 3000 shared before stop working.").waitFor();
			await expose.getByLabel("Port").fill("8080");
			is("a public port's", await expose.getByText("stop working").count(), 0);
		},
	},
	{
		name: "a fork from a snapshot in a sandbox's history leads to it",
		story: "compute--console--snapshots",
		run: async (page) => {
			await page.getByText("By sandbox", { exact: true }).click();
			await page
				.getByRole("button", { name: /^Actions for the snapshot/ })
				.last()
				.click();
			await page.getByRole("menuitem", { name: "Fork from this" }).click();
			await page.getByRole("link", { name: /^Open .*-fork$/ }).click();
			await until(page, "the fork is open", () => document.title.endsWith("-fork – Kantel"));
		},
	},
	{
		name: "Fork says so while it runs, and a second waits for it",
		story: "compute--sandbox-page--answering-slowly",
		run: async (page) => {
			const actions = page.getByRole("button", { name: "Actions for api-server" });
			await actions.click();
			await page.getByRole("menuitem", { name: "Fork" }).click();
			await page.getByText("Forking api-server…").waitFor();
			await actions.click();
			is("Fork again", await page.getByRole("menuitem", { name: "Forking" }).isDisabled(), true);
		},
	},
	{
		name: "a retry that works takes the failure before it away, on a sandbox's page",
		story: "compute--sandbox-page--refused-once",
		run: async (page) => {
			const failure = page.getByRole("alert").filter({ hasText: "The host isn't answering" });
			await page.getByRole("button", { name: "Stop" }).click();
			await failure.waitFor();
			await page.getByRole("button", { name: "Stop" }).click();
			await page.getByRole("button", { name: "Resume" }).waitFor();
			is("failures left", await failure.count(), 0);
		},
	},
	{
		name: "a retry that works takes the failure before it away, in the list",
		story: "compute--sandboxes-page--refused-once",
		run: async (page) => {
			const failure = page.getByRole("alert").filter({ hasText: "The host isn't answering" });
			for (const name of ["New", "Resume render-farm"]) {
				const button = page.getByRole("button", { name, exact: true });
				await button.click({ force: true });
				await failure.waitFor();
				await button.click({ force: true });
				await failure.waitFor({ state: "detached" });
			}
		},
	},
	{
		name: "a create refused late brings its form back, but not over one made since",
		story: "compute--sandboxes-page--refused-late",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const dialog = page.getByRole("dialog", { name: "New sandbox" });
			const stops = dialog.getByLabel("Stop after");
			const ask = async (name: string, minutes: string) => {
				await page.keyboard.press("n");
				// What the form offers has loaded.
				await page.clock.runFor(300);
				await dialog.getByLabel("Name").fill(name);
				if (!(await stops.isVisible())) await dialog.getByRole("button", { name: "Options" }).click();
				await stops.selectOption(minutes);
				await dialog.getByRole("button", { name: "Create" }).click();
				await dialog.waitFor({ state: "hidden" });
			};
			// Both asked for before the first is refused, however long that takes here.
			await held(page, async () => {
				await ask("first", "480");
				await ask("second", "1440");
			});
			await page.getByRole("link", { name: "second", exact: true }).waitFor();
			await page.getByRole("alert").filter({ hasText: "The host isn't answering" }).waitFor();
			is("forms open", await dialog.count(), 0);
			await page.keyboard.press("n");
			is("name", await dialog.getByLabel("Name").inputValue(), "");
			is("stop after", await stops.inputValue(), "1440");

			await page.reload();
			await page.getByRole("link", { name: "api-server", exact: true }).waitFor();
			await ask("only", "480");
			await dialog.getByText("The host isn't answering").waitFor();
			is("name again", await dialog.getByLabel("Name").inputValue(), "only");
			is("stop after again", await stops.inputValue(), "480");
		},
	},
	{
		name: "good news goes by itself, but not from under the pointer or the focus",
		story: "compute--sandbox-page--overview",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const news = page.getByRole("status").filter({ hasText: "Saved api-server as base." });
			const save = async () => {
				await page.getByRole("button", { name: "Actions for api-server" }).click();
				await page.getByRole("menuitem", { name: "Save snapshot" }).click();
				await page.getByRole("dialog").getByLabel("Name").fill("base");
				await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
				await page.clock.runFor(1_000);
				await news.waitFor();
			};
			await save();
			await news.hover();
			await page.clock.runFor(30_000);
			is("under the pointer", await news.count(), 1);
			await page.mouse.move(0, 0);
			await news.getByRole("button", { name: "Dismiss" }).focus();
			await page.clock.runFor(30_000);
			is("with focus in it", await news.count(), 1);
			await page.getByRole("button", { name: "Stop" }).focus();
			await page.clock.runFor(9_000);
			is("before its time", await news.count(), 1);
			await page.clock.runFor(2_000);
			await news.waitFor({ state: "detached" });
		},
	},
	{
		name: "a near miss of a phone row's tick box ticks it",
		story: "compute--sandboxes-page--mobile",
		page: phone,
		run: async (page) => {
			const box = page.getByRole("checkbox", { name: "Select api-server" });
			const at = await box.boundingBox();
			if (at === null) throw new Error("no tick box");
			const was = page.url();
			// Between the box and the name, where the row's link would otherwise take it.
			await page.touchscreen.tap(at.x + at.width + 10, at.y + at.height / 2);
			is("ticked", await box.isChecked(), true);
			await page.touchscreen.tap(at.x + at.width / 2, at.y - 12);
			is("ticked after another", await box.isChecked(), false);
			is("the address", page.url(), was);
		},
	},
	{
		name: "a tap on a phone row's chevron opens the sandbox",
		story: "compute--sandboxes-page--mobile",
		page: phone,
		run: async (page) => {
			const row = page.locator("li.kt-sandbox-row", { hasText: "api-server" });
			const href = await row.getByRole("link").first().getAttribute("href");
			const at = await row.boundingBox();
			if (at === null || href === null) throw new Error("no row that is a link");
			// At the row's end, where the chevron is.
			await page.touchscreen.tap(at.x + at.width - 6, at.y + at.height / 2);
			await page.waitForURL((url) => url.href.endsWith(href));
		},
	},
	{
		name: "a chart's readings are read with the keyboard",
		story: "compute--sandboxes-page--metrics",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const chart = page.getByRole("slider", { name: /^api-server's CPU, memory, disk and IO/ });
			const says = async () => (await chart.getAttribute("aria-valuetext")) ?? "";
			const now = async () => Number(await chart.getAttribute("aria-valuenow"));
			const shown = page.locator(".kt-metrics-reading");
			await chart.focus();
			// Time stands still from here, but as it is run on below: a reading come between two keys would move the newest.
			await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
			is("readings shown before a key", await shown.count(), 0);
			await chart.press("ArrowLeft");
			await shown.waitFor();
			const newest = await now();
			if (!/^\d\d:\d\d, CPU (<1|\d+)%, Memory \d+% \(.+ GB\), Disk/.test(await says())) throw new Error(await says());
			await chart.press("ArrowLeft");
			if ((await now()) >= newest) throw new Error("Left didn't go back a reading");
			await chart.press("ArrowRight");
			is("Right, back to the newest", await now(), newest);
			await chart.press("Home");
			if ((await now()) >= newest) throw new Error("Home didn't go to the oldest");
			await chart.press("End");
			is("End", await now(), newest);
			// The chart reads again every 10 seconds: what's picked, and so what's said, stays.
			const [said, edge] = [await says(), await chart.getAttribute("aria-valuemax")];
			await page.clock.runFor(11_000);
			if ((await chart.getAttribute("aria-valuemax")) === edge) throw new Error("the chart didn't read again");
			is("what it says after reading again", await says(), said);
			await chart.press("Escape");
			is("readings shown after Escape", await shown.count(), 0);
			is("the dialog after one Escape", await page.getByRole("dialog").count(), 1);
			await chart.press("Escape");
			await page.getByRole("dialog").waitFor({ state: "hidden" });
		},
	},
	{
		name: "a tap on a chart picks a reading, which stays",
		story: "compute--sandboxes-page--metrics-mobile",
		page: phone,
		run: async (page) => {
			const chart = page.getByRole("slider", { name: /^api-server's CPU/ });
			let was = await chart.getAttribute("aria-valuenow");
			for (const across of [0.1, 0.5, 0.9]) {
				const at = await chart.boundingBox();
				if (at === null) throw new Error("no chart");
				await page.touchscreen.tap(at.x + at.width * across, at.y + at.height / 2);
				await page.locator(`[role=slider]:not([aria-valuenow="${was}"])`).waitFor();
				was = await chart.getAttribute("aria-valuenow");
				// Both at once, in the page: two reads can fall either side of an update.
				const [left, right] = await page.evaluate(() => {
					const reading = document.querySelector(".kt-metrics-reading");
					const [box, plot] = [reading?.getBoundingClientRect(), reading?.parentElement?.getBoundingClientRect()];
					return box === undefined || plot === undefined
						? [-1000, -1000]
						: [box.left - plot.left, plot.right - box.right];
				});
				if (left < -1 || right < -1)
					throw new Error(`tapped ${across} across, its reading is ${left}px and ${right}px inside the chart`);
			}
		},
	},
	{
		name: "a GitHub App whose connecting got no answer is asked after again with the same code",
		story: "compute--runners-page--back-unanswered",
		run: async (page) => {
			await page.getByRole("button", { name: "Try again" }).click();
			await page.getByRole("region", { name: "octo-org" }).waitFor();
			is("failures left", await page.getByRole("button", { name: "Try again" }).count(), 0);
		},
	},
	{
		name: "paused runners are resumed from beside the word that says so",
		story: "compute--runners-page--broken",
		run: async (page) => {
			await page.getByRole("button", { name: "Resume" }).click();
			await page.getByText("Paused", { exact: true }).waitFor({ state: "detached" });
		},
	},
	{
		name: "a snapshot is saved from the Snapshots tab",
		story: "compute--sandbox-page--snapshots",
		run: async (page) => {
			await page.getByRole("button", { name: "Save snapshot" }).click();
			await page.getByRole("dialog", { name: "Save snapshot" }).waitFor();
		},
	},
	{
		name: "the metrics dialog opens at its size, before its code or its readings",
		story: "compute--sandboxes-page--self-hosted",
		page: { viewport: { width: 1280, height: 1200 } },
		run: async (page) => {
			let load = () => {};
			const held = new Promise<void>((resolve) => {
				load = resolve;
			});
			await page.route(/usage-metrics.*\.js/, async (route) => {
				await held;
				await route.continue();
			});
			await page.getByRole("button", { name: /^Metrics of api-server/ }).click();
			const dialog = page.getByRole("dialog", { name: "Metrics of api-server" });
			await dialog.waitFor();
			const size = () => dialog.evaluate((element) => JSON.stringify(element.getBoundingClientRect()));
			const shape = await size();
			is("charts before its code", await page.locator(".kt-metrics-chart").count(), 0);
			load();
			await page.locator(".kt-metrics-chart").waitFor();
			await page.locator(".kt-processes").waitFor();
			is("its place and size", await size(), shape);
		},
	},
	{
		name: "a change that ends once its dialog was closed leaves the one opened since alone",
		story: "compute--environments-page--environment",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const details = page.getByRole("dialog", { name: "Edit environment" });
			const variable = page.getByRole("dialog", { name: "Add variable" });
			const edit = async () => {
				await page.getByRole("button", { name: "Actions for backend-dev" }).click();
				await page.getByRole("menuitem", { name: "Edit name and description" }).click();
			};
			await edit();
			await held(page, async () => {
				await details.getByLabel("Description").fill("The API");
				await details.getByRole("button", { name: "Save" }).click();
				is("saving", await details.getByRole("button", { name: "Save" }).getAttribute("aria-busy"), "true");
				await details.getByRole("button", { name: "Cancel" }).click();
				await page.getByRole("button", { name: "Add variable" }).click();
				await variable.getByLabel("Name").fill("LOG_LEVEL");
			});
			await page.getByText("Saved.", { exact: true }).waitFor();
			is("the name typed since", await variable.getByLabel("Name").inputValue(), "LOG_LEVEL");
			await page.keyboard.press("Escape");
			// The same dialog again: neither busy with the first save nor closed by it.
			await edit();
			await held(page, async () => {
				await details.getByRole("button", { name: "Save" }).click();
				await page.keyboard.press("Escape");
				await edit();
				is("Save", await details.getByRole("button", { name: "Save" }).getAttribute("aria-busy"), null);
				await details.getByLabel("Description").fill("Its workers");
			});
			await page.waitForTimeout(500);
			is("what was typed since", await details.getByLabel("Description").inputValue(), "Its workers");
		},
	},
	{
		name: "a pool being renamed isn't saved under another name, or the one it had, until that ends",
		story: "compute--hosts-page--rename-pool",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const dialog = page.getByRole("dialog", { name: "Rename pool" });
			const rename = dialog.getByRole("button", { name: "Rename" });
			await dialog.waitFor();
			await held(page, async () => {
				await dialog.getByLabel("Name").fill("workers");
				await rename.click();
				await dialog.getByRole("button", { name: "Cancel" }).click();
				await page.getByRole("button", { name: "Actions for pool ci" }).click();
				await page.getByRole("menuitem", { name: "Rename" }).click();
				is("the name it had", await dialog.getByLabel("Name").inputValue(), "ci");
				await rename.click();
				await dialog.getByText("The last one is still on its way. Try again in a moment.").waitFor();
			});
			await page.getByText("Renamed ci to workers.").waitFor();
			is("the dialog opened since", await dialog.count(), 1);
			// What it is called now is saved already, so this has nothing to wait for.
			await rename.click();
			await dialog.waitFor({ state: "detached" });
		},
	},
	{
		name: "a snapshot saved after its dialog was closed leaves the name typed since",
		story: "compute--sandbox-page--overview",
		before: (page) => page.clock.install(),
		run: async (page) => {
			const dialog = page.getByRole("dialog", { name: "Save snapshot" });
			const open = async () => {
				await page.getByRole("button", { name: "Actions for api-server" }).click();
				await page.getByRole("menuitem", { name: "Save snapshot" }).click();
			};
			await open();
			await held(page, async () => {
				await dialog.getByLabel("Name").fill("first");
				await dialog.getByRole("button", { name: "Save" }).click();
				await page.keyboard.press("Escape");
				await open();
				await dialog.getByLabel("Name").fill("second");
			});
			await page.getByText("Saved api-server as first.").waitFor();
			is("the name typed since", await dialog.getByLabel("Name").inputValue(), "second");
		},
	},
	{
		name: "a change that fails once its dialog was closed is said over whichever page is open",
		story: "compute--console--revoke-refused",
		before: (page) => page.clock.install(),
		run: async (page) => {
			await page
				.getByRole("button", { name: /^Actions for/ })
				.first()
				.click();
			await page.getByRole("menuitem", { name: "Revoke" }).click();
			const dialog = page.getByRole("dialog", { name: "Revoke this key?" });
			const key = await dialog.locator("strong").textContent();
			await held(page, async () => {
				await dialog.getByRole("button", { name: "Revoke" }).click();
				await page.keyboard.press("Escape");
				await dialog.waitFor({ state: "hidden" });
				await page.getByRole("link", { name: "Webhooks" }).click();
				await until(page, "another page opens", () => document.title === "Webhooks – Kantel");
			});
			const said = page.getByText(`Kantel couldn't revoke ${key}: Kantel can't be reached right now.`);
			await said.waitFor();
			await page.getByRole("button", { name: "Dismiss" }).click();
			await said.waitFor({ state: "hidden" });
		},
	},
	{
		name: "Show more in a long folder keeps the open file and the place it's at, with the new folders above it",
		story: "compute--snapshots-page--folder-goes-on",
		run: async (page) => {
			const row = (name: string) => page.locator(`[data-entry="home/user/data/${name}"]`);
			const top = async (name: string) => Math.round((await row(name).boundingBox())?.y ?? Number.NaN);
			const more = page.getByRole("button", { name: "Show more" });
			await more.scrollIntoViewIfNeeded();
			const first = await top("00490-reading.json");
			await more.click();
			await page.getByText("The gateway didn't answer.").waitFor();
			is("the row after a failed read", await top("00490-reading.json"), first);
			await more.click();
			await row("00501-reading.json").waitFor();
			is("the row after the next part", await top("00490-reading.json"), first);
			is(
				"a new folder's place",
				await page.locator("tbody tr").nth(20).getAttribute("data-entry"),
				"home/user/data/00500-batch",
			);
			// Opening a file doesn't read the folder again: all that was shown of it stays.
			await row("00990-reading.json").getByRole("button").click();
			await page.getByText('"celsius"').waitFor();
			is("the rows with a file open", await page.locator("tbody tr").count(), 1_000);
			await more.scrollIntoViewIfNeeded();
			const second = await top("00990-reading.json");
			await more.click();
			await more.waitFor({ state: "detached" });
			is("the open file's row after the last part", await top("00990-reading.json"), second);
			is("its state", await row("00990-reading.json").getAttribute("data-row"), "selected");
			is("the rows", await page.locator("tbody tr").count(), 1_200);
		},
	},
	{
		name: "a part of a file that can't be read says why, and Try again reads it",
		story: "compute--snapshots-page--file-more-failed",
		run: async (page) => {
			await page.getByRole("button", { name: "Load more" }).click();
			await page.getByRole("alert").getByText("The gateway didn't answer.").waitFor();
			await page.getByText("First 256 KB of").waitFor({ state: "detached" });
			await page.getByRole("button", { name: "Try again" }).click();
			await page.getByText("First 512 KB of 2.4 MB").waitFor();
			is("failures left", await page.getByRole("alert").count(), 0);
		},
	},
	{
		name: "Download saves the whole of a file read in parts",
		story: "compute--snapshots-page--file-large",
		run: async (page) => {
			const saved = page.waitForEvent("download");
			await page.getByRole("button", { name: "Download syslog" }).click();
			const file = await saved;
			is("its size", (await stat(await file.path())).size, 2_481_662);
		},
	},
	{
		name: "Download follows the deployment's link to a file, however big it is",
		story: "compute--sandbox-page--file-linked",
		run: async (page) => {
			const saved = page.waitForEvent("download");
			await page.getByRole("button", { name: "Download backup.tar.gz" }).click();
			is("what it follows", (await saved).url(), "data:text/plain,var/backup.tar.gz");
		},
	},
	{
		name: "Download gives the CLI's command for a file too big to read in parts, once it's known to have no link",
		story: "compute--sandbox-page--file-unlinked",
		run: async (page) => {
			await page.getByRole("button", { name: "Download backup.tar.gz" }).click();
			await page.getByText("Too big to download here. Copy it with the CLI:").waitFor();
			is("Download is gone", await page.getByRole("button", { name: "Download backup.tar.gz" }).count(), 0);
		},
	},
	{
		name: "a list row keeps its actions while a menu is open from them, wherever the pointer goes",
		story: "primitives--list-rows",
		run: async (page) => {
			for (const [name, trailing, stays] of [
				["api-server", "Running", false],
				["DATABASE_URL", "Yesterday", true],
			] as const) {
				const row = page.locator(".kt-list-row").filter({ hasText: name });
				const actions = row.getByRole("button", { name: `Actions for ${name}` });
				const status = row.getByText(trailing);
				const fill = () => row.evaluate((element) => getComputedStyle(element).backgroundColor);
				await page.mouse.move(0, 0);
				const plain = await fill();
				await settles(`${name}'s actions at rest`, () => actions.isVisible(), stays);
				await row.hover();
				await actions.click();
				await page.getByRole("menuitem", { name: "Rename" }).waitFor();
				await page.mouse.move(0, 0);
				await settles(`${name}'s actions with the menu open`, () => actions.isVisible(), true);
				await settles(`${name}'s trailing slot with the menu open`, () => status.isVisible(), false);
				await settles(`${name} is lit with the menu open`, async () => (await fill()) !== plain, true);
				await page.keyboard.press("Escape");
				await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
				await settles(`${name}'s actions once it is closed`, () => actions.isVisible(), stays);
				await settles(`${name}'s trailing slot once it is closed`, () => status.isVisible(), true);
				await settles(`${name} is lit once it is closed`, async () => (await fill()) !== plain, false);
			}
		},
	},
];

/** Every flow, or those of the chosen stories, `jobs` at once: more pages than that keep each other waiting. */
export async function runFlows(
	browser: Browser,
	url: string,
	jobs: number,
	only?: readonly string[],
): Promise<FlowResult[]> {
	const flows = FLOWS.filter(({ story }) => only === undefined || only.includes(story));
	const results: FlowResult[] = [];
	const left = flows.entries();
	await Promise.all(
		Array.from({ length: jobs }, async () => {
			for (const [at, flow] of left) results[at] = await runFlow(browser, url, flow);
		}),
	);
	return results;
}

async function runFlow(browser: Browser, url: string, flow: Flow): Promise<FlowResult> {
	const { name, story } = flow;
	const page = await browser.newPage({
		viewport: { width: 1280, height: 900 },
		colorScheme: "dark",
		reducedMotion: "reduce",
		...flow.page,
	});
	page.setDefaultTimeout(15_000);
	try {
		await flow.before?.(page);
		await page.goto(`${url}?story=${story}&mode=preview`);
		await page.waitForSelector(".kt-app", { timeout: 60_000 });
		// The story can be there before its styles, and then nothing is the size or in the place it will be.
		await until(
			page,
			"the story's styles load",
			() =>
				[...document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")].every((link) => link.sheet !== null) &&
				getComputedStyle(document.documentElement).getPropertyValue("--kt-canvas") !== "",
		);
		await page.evaluate(() => document.fonts.ready);
		await flow.run(page);
		return { name, story };
	} catch (cause) {
		// The first lines: a time-out's next ones say what it was waiting for.
		const said = cause instanceof Error ? cause.message : String(cause);
		const error = said.split("\n").slice(0, 4).join(" ");
		return { name, story, error };
	} finally {
		await page.close();
	}
}
