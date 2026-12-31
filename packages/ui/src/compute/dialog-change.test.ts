// A dialog's change belongs to the opening it was made from. The hook runs in React itself, in dialogs that draw
// nothing, so the page React is given needs no more than somewhere to listen for events.
import { act, createElement, Fragment, type ReactNode, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDialogChange } from "./dialog-change.ts";
import { forgetMissed, MissedChanges, NamedFailure, sayMissed, useMissedFor } from "./missed-changes.tsx";

type Change = ReturnType<typeof useDialogChange>;

/** A change under way, to be ended either way. */
function underWay() {
	let done = () => {};
	let refuse = (_: unknown) => {};
	const answer = new Promise<void>((resolve, reject) => {
		done = resolve;
		refuse = reject;
	});
	return {
		make: () => answer,
		done: () => act(async () => done()),
		refuse: (why: unknown) => act(async () => refuse(why)),
	};
}

let root: Root;
/** The dialog that's open, as its page keeps it, and what the hook gives each. */
let opened: string | undefined;
let dialogs: Record<string, Change>;
/** What "one" is called now, which a rename changes under the dialog. */
let called: string | undefined;
/** What each says its change is. */
let what: Record<string, string>;

function Dialog({ name, open, onClose }: { name: string; open?: boolean; onClose: () => void }) {
	const mine = `save ${(name === "one" ? called : undefined) ?? name}`;
	what[name] = mine;
	dialogs[name] = useDialogChange({
		...(open === undefined ? {} : { open }),
		onClose,
		what: mine,
		of: called === undefined ? undefined : `id of ${name}`,
	});
	return null;
}

const close = () => show(undefined);
/** Mounted only while it's open, or all the time with `open`. */
const kinds = {
	"that goes when it closes": () =>
		opened !== undefined && createElement(Dialog, { key: opened, name: opened, onClose: close }),
	"that stays mounted": () =>
		["one", "two"].map((name) => createElement(Dialog, { key: name, name, open: opened === name, onClose: close })),
};
let page: () => ReactNode;

function show(name: string | undefined) {
	opened = name;
	root.render(createElement(StrictMode, null, page()));
}
const open = (name: string | undefined) => act(async () => show(name));
const the = (name: string) => dialogs[name] as Change;
const make = (name: string, change: () => Promise<unknown> | undefined) => act(async () => the(name).make(change));
/** What the console says of the changes that failed once their dialogs had closed. */
const console = () => renderToStaticMarkup(createElement(MissedChanges)).replaceAll("&#x27;", "'");
const said = (name: string) => ({ busy: the(name).busy, failure: the(name).failure });

beforeEach(() => {
	const listens = { addEventListener: () => {}, removeEventListener: () => {} };
	const document = { ...listens, nodeType: 9, activeElement: null };
	vi.stubGlobal("window", { ...listens, document, HTMLIFrameElement: class {} });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: document } as unknown as Element);
	dialogs = {};
	called = undefined;
	what = {};
});
afterEach(async () => {
	await act(async () => root.unmount());
	vi.unstubAllGlobals();
});

describe.each(Object.entries(kinds))("a dialog %s", (_kind, drawn) => {
	beforeEach(() => {
		page = drawn;
	});

	it("closes once its change is made, and otherwise stays with why, until it's tried again", async () => {
		await open("one");
		const [first, second] = [underWay(), underWay()];
		await make("one", first.make);
		expect(said("one")).toEqual({ busy: true, failure: undefined });
		await first.refuse(Object.assign(new Error("Taken."), { code: "conflict" }));
		expect(opened).toBe("one");
		expect(the("one")).toMatchObject({ busy: false, failure: "Taken.", refusal: "conflict" });
		await make("one", second.make);
		expect(said("one")).toEqual({ busy: true, failure: undefined });
		await second.done();
		expect(opened).toBeUndefined();
	});

	it("makes one change at a time, and none where there is none to make", async () => {
		await open("one");
		await make("one", () => undefined);
		expect(said("one").busy).toBe(false);
		await make("one", () => {
			throw new Error("Not a port.");
		});
		expect(said("one")).toEqual({ busy: false, failure: "Not a port." });
		const again = vi.fn(async () => {});
		const saving = underWay();
		await act(async () => {
			the("one").make(saving.make);
			the("one").make(again);
		});
		expect(again).not.toHaveBeenCalled();
		await saving.done();
	});

	it.each([
		["its own close", () => act(async () => the("one").close())],
		["its page", () => open(undefined)],
	])("closed by %s while it saves, leaves the one opened next alone", async (_by, closed) => {
		for (const next of ["two", "one"]) {
			for (const end of ["done", "refuse"] as const) {
				await open("one");
				const saving = underWay();
				await make("one", saving.make);
				await closed();
				await open(next);
				expect(said(next)).toEqual({ busy: false, failure: undefined });
				await saving[end](new Error("No."));
				expect(opened).toBe(next);
				expect(said(next)).toEqual({ busy: false, failure: undefined });
				await open(undefined);
			}
		}
	});

	it.each([
		["with its reason", new Error("Its host is away."), "Kantel couldn't save one: Its host is away."],
		["without one", undefined, "Kantel couldn't save one. Try again."],
		["in its own words", new NamedFailure("Kantel couldn't save a and b."), "Kantel couldn't save a and b."],
	])("whose change fails once it has closed has that said by the console, %s", async (_how, why, text) => {
		await open("one");
		const saving = underWay();
		await make("one", saving.make);
		await open(undefined);
		const before = console();
		await saving.refuse(why);
		expect(before).not.toContain(text);
		expect(console()).toContain(text);
		await act(async () => forgetMissed(text));
	});

	it.each(["done", "refuse"] as const)(
		"reopened while it saves, makes no other until the first ends (%s), so the first never lands after it",
		async (end) => {
			await open("one");
			const [first, second] = [underWay(), underWay()];
			const next = vi.fn(second.make);
			await make("one", first.make);
			await open(undefined);
			await open("one");
			await make("one", next);
			expect(next).not.toHaveBeenCalled();
			expect(said("one").busy).toBe(false);
			expect(said("one").failure).toContain("still on its way");
			// Another thing's goes on as it likes.
			const other = underWay();
			await open("two");
			await make("two", other.make);
			expect(said("two").busy).toBe(true);
			await other.done();

			await open("one");
			await first[end](new NamedFailure("Kantel is busy."));
			await act(async () => forgetMissed("Kantel is busy."));
			expect(opened).toBe("one");
			await make("one", next);
			expect(said("one").busy).toBe(true);
			await second.done();
			expect(opened).toBeUndefined();
		},
	);

	it("knows a thing whose name the change has changed by its ID, before the change has answered", async () => {
		called = "ci";
		await open("one");
		const [first, second] = [underWay(), underWay()];
		const next = vi.fn(second.make);
		await make("one", first.make);
		await open(undefined);
		// The page has read it again since.
		called = "workers";
		await open("one");
		await make("one", next);
		expect(next).not.toHaveBeenCalled();
		await first.done();
		await make("one", next);
		expect(next).toHaveBeenCalledOnce();
		await second.done();
		expect(opened).toBeUndefined();
	});

	it("tells two of one name apart by their IDs", async () => {
		called = "two";
		await open("one");
		const [first, second] = [underWay(), underWay()];
		await make("one", first.make);
		await open("two");
		await make("two", second.make);
		expect(what).toEqual({ one: "save two", two: "save two" });
		expect(said("two").busy).toBe(true);
		await first.done();
		await second.done();
		expect(opened).toBeUndefined();
	});

	it("says nothing of an earlier failure when it's opened again", async () => {
		await open("one");
		const saving = underWay();
		await make("one", saving.make);
		await saving.refuse("no reason");
		expect(said("one").failure).toBe("Kantel couldn't save one. Try again.");
		await open(undefined);
		await open("one");
		expect(said("one").failure).toBeUndefined();
	});
});

function Session({ of }: { of: string | undefined }) {
	useMissedFor(of);
	return null;
}

it("forgets what it said once the session it was of is over, not as it begins or the page is drawn again", async () => {
	const session = (of: string | undefined) => act(async () => root.render(createElement(Session, { of })));
	await session(undefined);
	sayMissed("Kantel couldn't revoke ci-runner.");
	await session("someone's");
	await session("someone's");
	expect(console()).toContain("Kantel couldn't revoke ci-runner.");
	await session("someone else's");
	expect(console()).toBe("");
});

it("says nothing of a change that fails after the session it was made in, whoever has signed in by then", async () => {
	for (const next of [undefined, "someone else's"]) {
		page = () =>
			createElement(
				Fragment,
				null,
				createElement(Session, { of: who }),
				opened !== undefined && createElement(Dialog, { key: opened, name: opened, onClose: close }),
			);
		let who: string | undefined = "someone's";
		await open("one");
		const [before, after] = [underWay(), underWay()];
		await make("one", before.make);
		who = next;
		await open(undefined);
		await before.refuse(new Error("Its host is away."));
		expect(console()).toBe("");
		// And in the new one, its own are.
		await open("two");
		await make("two", after.make);
		await open(undefined);
		await after.refuse(new Error("Taken."));
		expect(console()).toContain("Kantel couldn't save two: Taken.");
		await act(async () => forgetMissed("Kantel couldn't save two: Taken."));
	}
});
