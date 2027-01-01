/** What the GitHub runner broker (`github-runners.ts`) asks of sandboxes: the service's own handlers, called as its key. */
import type { computeSchema } from "@kantel/api";
import type { KeyPrincipal } from "../auth.ts";

/** The sandbox calls the broker makes, as its key: the service's own handlers. */
export interface RunnerSandboxes {
	create(
		principal: KeyPrincipal,
		body: computeSchema.CreateSandboxBody,
	): Promise<{ readonly id: string; readonly state: string }>;
	/** Its state and placement reason, or undefined once it is gone; any other failure rejects. */
	get(
		principal: KeyPrincipal,
		sandboxId: string,
	): Promise<{ readonly state: string; readonly placementReason?: string; readonly reason?: string } | undefined>;
	/** Deletes it; one already gone is no error. */
	delete(principal: KeyPrincipal, sandboxId: string): Promise<void>;
	/** Runs `command` and waits for it, at most `timeoutMs`: its exit code. */
	exec(principal: KeyPrincipal, sandboxId: string, command: string, timeoutMs: number): Promise<number>;
	/** Commits the sandbox's copy of a sticky disk (`commitStickyDisk`). */
	commit(principal: KeyPrincipal, sandboxId: string, disk: string): Promise<void>;
	/** Starts `command` detached, with `env`: its command's ID. */
	run(
		principal: KeyPrincipal,
		sandboxId: string,
		command: string,
		env: { readonly [name: string]: string },
	): Promise<string>;
	/** Whether a command still runs; undefined when it can't be told now. */
	commandRunning(principal: KeyPrincipal, sandboxId: string, commandId: string): Promise<boolean | undefined>;
	/**
	 * Sandboxes of the account that `keyId` made (their `createdBy`, which no caller can change) and that carry `labels`,
	 * any state but deleted. A label alone proves nothing: anyone who may write a sandbox may set it.
	 */
	listMadeBy(
		accountId: string,
		keyId: string,
		labels: { readonly [key: string]: string },
	): Promise<readonly { readonly id: string; readonly createdAt: number }[]>;
}
