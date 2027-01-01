// What this person can open here beside the pages everyone has: the hosts they manage, Admin for a super-admin, and the
// settings a deployment or a role adds.

import { useMemo } from "react";
import { useLoad, useReloadOn } from "../primitives/load.ts";
import {
	type ComputeAccount,
	type ComputeSource,
	type ComputeViewer,
	type HostsSource,
	managesAccount,
} from "./compute-model.ts";
import type { ComputePage } from "./compute-paths.ts";

/** One read of the hosts, which the sidebar's count and the Hosts page share. */
export const useHostsRead = (source: HostsSource | undefined) =>
	useLoad(() => (source !== undefined ? source.list() : Promise.resolve(undefined)), [source]);
export type HostsRead = ReturnType<typeof useHostsRead>;

/**
 * Whether there is a host a new sandbox could go on: `none` to begin with, so one has to be added first; `unread` while
 * that turns on the account's own hosts, which are being read; else `some`, or not known to be none.
 */
export type HostsToUse = "some" | "none" | "unread";

/** Whether whoever adds the hosts their sandboxes run on has one yet. */
export type HostStep = "todo" | "done" | "unread";

/** The hosts this person manages, and how many there are. */
export interface ConsoleHosts {
	/** Absent when there are none to manage. */
	readonly source: HostsSource | undefined;
	/** They are the account's own, not the deployment's. */
	readonly own: boolean;
	/** How many there are, once read. */
	readonly count: number | undefined;
	readonly toUse: HostsToUse;
	/** The first run's step of adding one; absent where that isn't theirs to do. */
	readonly step: HostStep | undefined;
	readonly read: HostsRead;
}

/** Whether the only hosts someone may use are those they read: all there are, or their account's own. */
const onlyThese = (me: Pick<ComputeViewer, "superAdmin" | "sharedHosts"> | undefined): boolean =>
	me?.superAdmin === true || me?.sharedHosts === false;

/**
 * A super-admin's hosts are all there are. An account's own aren't, but for someone kept off the shared ones: a gateway
 * that doesn't say whether they are may have some they can use.
 */
export function hostsToUse(
	me: Pick<ComputeViewer, "superAdmin" | "sharedHosts"> | undefined,
	hosts: HostsRead["state"],
): HostsToUse {
	if (hosts.status === "loading") return me?.sharedHosts === false && !me.superAdmin ? "unread" : "some";
	return onlyThese(me) && hosts.status === "ready" && hosts.value?.length === 0 ? "none" : "some";
}

/** Nobody's where there are shared hosts to use already, nor a member's, who can't add one to their organisation. */
export function hostStep(
	me: Pick<ComputeViewer, "superAdmin" | "sharedHosts"> | undefined,
	account: ComputeAccount | undefined,
	hosts: HostsRead["state"],
): HostStep | undefined {
	const adds = me?.superAdmin === true || (account !== undefined && managesAccount(account));
	if (!onlyThese(me) || !adds) return undefined;
	if (hosts.status === "loading") return "unread";
	if (hosts.status === "error" || hosts.value === undefined) return undefined;
	return hosts.value.length === 0 ? "todo" : "done";
}

/** A super-admin manages the deployment's hosts; anyone else, where the deployment allows it, their account's own. */
export function useConsoleHosts(
	source: ComputeSource | undefined,
	me: ComputeViewer | undefined,
	account: ComputeAccount | undefined,
	/** Hosts is open. */
	open: boolean,
): ConsoleHosts {
	const superAdmin = me?.superAdmin === true;
	const accountKey = account?.id;
	const hostsSource = useMemo(
		() =>
			source === undefined
				? undefined
				: superAdmin
					? source.hosts
					: me !== undefined && accountKey !== undefined
						? source.ownHosts?.(accountKey)
						: undefined,
		[source, superAdmin, me, accountKey],
	);
	// Whether there's a host yet: with none, Sandboxes leads to adding one. Read again on the way into Hosts, whose own
	// changes and polls read it from there.
	const read = useHostsRead(hostsSource);
	useReloadOn(open, () => {
		if (open) read.reload();
	});
	return {
		source: hostsSource,
		own: !superAdmin,
		count: read.state.status === "ready" ? read.state.value?.length : undefined,
		toUse: hostsToUse(me, read.state),
		step: hostStep(me, account, read.state),
		read,
	};
}

/** Whether the console offers each page that not everyone has. */
export interface ConsoleAccess {
	readonly hosts: boolean;
	/** The hosts are the account's own, one of its settings, rather than Admin's. */
	readonly ownHosts: boolean;
	/** The deployment's public URL: a super-admin's, where the API can set it. */
	readonly install: boolean;
	/** The deployment's base images and templates: a super-admin's, beside Hosts. */
	readonly images: boolean;
	/**
	 * Admin is the deployment's, not an account's: a super-admin's Hosts, Install and Images, outside the switcher, with
	 * a way back.
	 */
	readonly admin: boolean;
	readonly billing: boolean;
	/** Read-only mounts' bundles and bucket sources, where the deployment has turned mounts on (experimental). */
	readonly mounts: boolean;
	/** Sticky disks, where the deployment has turned them on (experimental). */
	readonly disks: boolean;
	/** GitHub runners, where the deployment offers them, for who may manage the account they'd run in. */
	readonly runners: boolean;
	/** Templates (experimental), where the deployment has them. */
	readonly templates: boolean;
	/** A command line's sign-in. It has no sidebar item: a terminal running `kantel login` opens it. */
	readonly device: boolean;
}

export function consoleAccess(
	source: ComputeSource | undefined,
	me: ComputeViewer | undefined,
	account: ComputeAccount | undefined,
	hostsSource: HostsSource | undefined,
): ConsoleAccess {
	const superAdmin = me?.superAdmin === true;
	const hosts = hostsSource !== undefined;
	const images = superAdmin && source?.images !== undefined;
	return {
		hosts,
		ownHosts: hosts && !superAdmin,
		install: superAdmin && hostsSource?.publicUrl !== undefined,
		images,
		admin: superAdmin && (hosts || images),
		billing: source?.hosting === "hosted" && source.billing !== undefined,
		mounts: source?.mounts !== undefined,
		disks: source?.stickyDisks !== undefined,
		runners: source?.runners !== undefined && account !== undefined && managesAccount(account),
		templates: source?.templates !== undefined,
		device: source?.devices !== undefined,
	};
}

/** Whether the console has `page` here: it always does one that everyone has. */
export const offers = (access: Partial<Record<ComputePage, boolean>>, page: ComputePage): boolean =>
	access[page] !== false;

/**
 * The page `page` opens: itself, or Sandboxes for one this person can't open, rather than showing nothing. A page that
 * turns on who they are, or on their account, is itself until that is read.
 */
export function openPage(
	page: ComputePage,
	source: ComputeSource | undefined,
	me: ComputeViewer | undefined,
	account: ComputeAccount | undefined,
	access: ConsoleAccess,
): ComputePage {
	const unread: Partial<Record<ComputePage, boolean>> = {
		hosts: me === undefined,
		install: me === undefined,
		images: me === undefined,
		runners: account === undefined,
	};
	return source !== undefined && !offers(access, page) && unread[page] !== true ? "sandboxes" : page;
}
