// How a story, or the console's sample data, asks for the samples to be: what is there, what fails and what waits.

import type { Host, HostingMode } from "../compute-model.ts";
import type { RunnerScenario } from "../runners/runner-fixtures.ts";

export interface ComputeFixtureOptions {
	readonly hosting?: HostingMode;
	/** The time the source is at; default `FIXTURE_NOW`. Pass `Date.now()` for a live console. */
	readonly now?: number;
	/** Every read waits forever: a loading state. */
	readonly hang?: boolean;
	/** A stop, a resume or a fork is never answered, and a second of one sandbox is refused: a button pressed and still busy. */
	readonly slow?: boolean;
	/** The first stop, resume or fork of each sandbox, and the first create, is refused, `late` after 2 s; the next works. */
	readonly refusesFirst?: boolean | "late";
	/** Every read fails: an error state. */
	readonly fail?: boolean;
	/** No sandboxes, snapshots, keys, webhooks, hosts, images, bundles or bucket sources: the empty states. */
	readonly empty?: boolean;
	/** The deployment hasn't turned mounts on: no Mounts page, and no sandbox mounts anything. */
	readonly noMounts?: boolean;
	/** The deployment hasn't turned sticky disks on: no Disks page. */
	readonly noStickyDisks?: boolean;
	/** The deployment offers GitHub runners (experimental), as they are in this scenario: the Runners page. */
	readonly runners?: RunnerScenario;
	/** How long a sandbox takes to start or stop, in milliseconds. Default 1200. */
	readonly settleMs?: number;
	/** The viewer is not a super-admin. */
	readonly notSuperAdmin?: boolean;
	/** A new install's first run: no hosts, so no sandboxes either, with the rest as usual. */
	readonly noHosts?: boolean;
	/** Changes to sample hosts by ID, for a story of a state the sample doesn't have (one updating). */
	readonly hostOverrides?: Readonly<Record<string, Partial<Host>>>;
	/**
	 * Sample hosts, by ID, that aren't connected: they show offline, and their sandboxes `hostUnreachable`, for a story
	 * of a host that went away under its sandboxes.
	 */
	readonly hostsAway?: readonly string[];
	/**
	 * Sample sandboxes, by ID, moving to another host, at the phase given (a move's `phase`): for a story of a move under
	 * way. Each is moving to the other host of its pool, and stays moving.
	 */
	readonly moving?: Readonly<Record<string, string>>;
	/** Sample sandboxes, by ID, lost with their host. */
	readonly lost?: readonly string[];
	/**
	 * Where hosts reach the control plane, as the deployment set it. Default a default install's loopback address
	 * (`http://127.0.0.1:58090`), or Kantel's own address when hosted.
	 */
	readonly publicUrl?: string;
	/** The deployment has templates turned on (experimental): Templates in the sidebar and a picker in New sandbox. */
	readonly templates?: boolean;
	/**
	 * What a sandbox's host measures: `all` (default) CPU, memory, disk and IO; `cpu-memory` an older host's CPU and
	 * memory alone, with no history beyond the live hour and no process list.
	 */
	readonly metrics?: "all" | "cpu-memory";
	/**
	 * The deployment keeps no protected values (it has no secrets key): the samples have no protected variables or secret
	 * files, the Environments pages offer neither, and setting one is refused as the API refuses it.
	 */
	readonly noProtectedValues?: boolean;
	/**
	 * The account's egress log: `long`, more of it than a page; `busy`, a new request each time it is followed;
	 * `older-kantel`, one that is asked for each sandbox's, can't be followed and couldn't read one of them.
	 */
	readonly egress?: "long" | "busy" | "older-kantel";
	/**
	 * The pools the sample hosts are in: `many` (default) the default pool, `ci` with the Hetzner hosts and an empty
	 * `workflows`; `one` the default alone, with every host in it; `long-names` the three with names as long as a name
	 * may be; `none` a source with no pools, as an older gateway's; `fail` pools that can't be read.
	 */
	readonly pools?: "many" | "one" | "long-names" | "none" | "fail";
}
