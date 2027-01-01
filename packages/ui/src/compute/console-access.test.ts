import { describe, expect, it } from "vitest";
import type { ComputeAccount, ComputeSource, ComputeViewer, Host, HostsSource } from "./compute-model.ts";
import { COMPUTE_PAGES } from "./compute-paths.ts";
import { consoleAccess, hostStep, hostsToUse, openPage } from "./console-access.ts";
import { areaOf } from "./console-nav.tsx";

const person: ComputeViewer = { id: "usr_1", name: "Ada", email: "ada@example.com", superAdmin: false };
const account = { id: "acc_1", name: "Acme", kind: "organisation", role: "owner" } as ComputeAccount;
const hosts = { publicUrl: {} } as HostsSource;
/** A deployment with everything on, and one with none of what is optional. */
const everything = {
	hosting: "hosted",
	billing: {},
	mounts: {},
	stickyDisks: {},
	runners: {},
	templates: {},
	devices: {},
	images: {},
} as ComputeSource;
const plain = { hosting: "self-hosted" } as ComputeSource;

const opened = (source: ComputeSource, me: ComputeViewer | undefined, of?: ComputeAccount, hosts?: HostsSource) => {
	const access = consoleAccess(source, me, of, hosts);
	return COMPUTE_PAGES.filter((page) => openPage(page, source, me, of, access) === page);
};

describe("which pages open", () => {
	it("opens Admin's pages for a super-admin, in Admin", () => {
		const me = { ...person, superAdmin: true };
		expect(opened(everything, me, account, hosts)).toEqual(COMPUTE_PAGES);
		const access = consoleAccess(everything, me, account, hosts);
		expect(COMPUTE_PAGES.filter((page) => areaOf(page, access) === "admin")).toEqual(["hosts", "install", "images"]);
	});

	it("opens an account's own hosts as one of its settings, and neither Install nor Images", () => {
		const pages = opened(everything, person, account, hosts);
		expect(pages).toContain("hosts");
		expect(pages).not.toContain("install");
		expect(pages).not.toContain("images");
		expect(areaOf("hosts", consoleAccess(everything, person, account, hosts))).toBe("settings");
	});

	it("goes to Sandboxes for what the deployment or the person's role hasn't", () => {
		const optional = ["billing", "device", "disks", "hosts", "images", "install", "mounts", "runners", "templates"];
		const open = opened(plain, person, account);
		expect(COMPUTE_PAGES.filter((page) => !open.includes(page)).sort()).toEqual(optional);
		expect(opened(everything, person, { ...account, role: "member" })).not.toContain("runners");
	});

	it("keeps a page that turns on who they are, or on their account, until that is read", () => {
		const open = opened(everything, undefined);
		for (const page of ["hosts", "install", "images", "runners"]) expect(open).toContain(page);
	});
});

describe("whether there is a host to use", () => {
	const read = (count: number) => ({ status: "ready" as const, value: Array<Host>(count).fill({} as Host) });
	const superAdmin = { superAdmin: true, sharedHosts: true };
	const keptOff = { superAdmin: false, sharedHosts: false };

	it("has none where the only hosts someone may use are those read, and there are none", () => {
		for (const me of [superAdmin, keptOff]) {
			expect(hostsToUse(me, read(0))).toBe("none");
			expect(hostsToUse(me, read(1))).toBe("some");
		}
	});

	it("goes on as before for someone who may use the shared hosts, or whose gateway doesn't say", () => {
		for (const me of [{ superAdmin: false, sharedHosts: true }, { superAdmin: false }, undefined]) {
			expect(hostsToUse(me, read(0))).toBe("some");
			expect(hostsToUse(me, { status: "loading" })).toBe("some");
		}
	});

	it("waits for the account's own hosts where nothing else could run a sandbox, and not past a read that failed", () => {
		expect(hostsToUse(keptOff, { status: "loading" })).toBe("unread");
		expect(hostsToUse(keptOff, { status: "error", error: new Error("away") })).toBe("some");
		// As a super-admin's page has done: they are nearly always there.
		expect(hostsToUse(superAdmin, { status: "loading" })).toBe("some");
	});

	it("has a step of adding one for who adds the hosts their sandboxes run on, done once there is one", () => {
		const member = { ...account, role: "member" } as ComputeAccount;
		for (const [me, of] of [
			[superAdmin, member],
			[keptOff, account],
		] as const) {
			expect(hostStep(me, of, { status: "loading" })).toBe("unread");
			expect(hostStep(me, of, read(0))).toBe("todo");
			expect(hostStep(me, of, read(1))).toBe("done");
			expect(hostStep(me, of, { status: "error", error: new Error("away") })).toBeUndefined();
		}
	});

	it("has no such step for someone who can't add one, or who has shared hosts to use", () => {
		expect(hostStep(keptOff, { ...account, role: "member" }, read(0))).toBeUndefined();
		expect(hostStep({ superAdmin: false, sharedHosts: true }, account, read(0))).toBeUndefined();
		expect(hostStep({ superAdmin: false }, account, read(1))).toBeUndefined();
	});
});
