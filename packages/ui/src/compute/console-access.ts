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

/** The hosts this person manages, and how many there are. */
export interface ConsoleHosts {
	/** Absent when there are none to manage. */
	readonly source: HostsSource | undefined;
	/** They are the account's own, not the deployment's. */
	readonly own: boolean;
	/** How many there are, once read. */
	readonly count: number | undefined;
	readonly reload: () => void;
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
	// Whether there's a host yet: with none, Sandboxes leads to adding one. Read again on the way in or out of Hosts, so
	// one added or removed there counts at once.
	const hosts = useLoad(
		() => (hostsSource !== undefined ? hostsSource.list() : Promise.resolve(undefined)),
		[hostsSource],
	);
	useReloadOn(open, hosts.reload);
	return {
		source: hostsSource,
		own: !superAdmin,
		count: hosts.state.status === "ready" ? hosts.state.value?.length : undefined,
		reload: hosts.reload,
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
