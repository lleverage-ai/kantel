// What the Egress page reads of an account's egress settings, and what it changes, one change at a time. A change goes
// into the page's snapshot as its write answers, and nothing is read again for it; a read that was under way meanwhile
// doesn't undo it. Grants are written with the API's `expected`, the grants as read: if someone changed them since
// (another page, the CLI), Kantel refuses with `conflict` and the change is made again on a fresh read, as the CLI does.
// The account's lists are changed the same way, with the proxy settings as read as the change's `expected`. So a change
// may be made from what an earlier visit read, before this one's read is in.

import type {
	ComputeSource,
	EgressGrant,
	EgressPolicy,
	Environment,
	ProxySettings,
	ProxySettingsChange,
	SandboxEgress,
} from "../compute-model.ts";
import type { EgressOverview, EgressRule, RuleScope } from "./egress-overview.ts";

export type EgressSettingsSources = Pick<ComputeSource, "proxy" | "environments" | "sandboxes" | "egress">;

/** A rule from Add rule. */
export interface NewRule {
	readonly action: EgressGrant["action"];
	readonly host: string;
	readonly methods: EgressGrant["methods"];
	readonly paths: readonly string[];
	readonly scope: RuleScope;
}

/** What a change came to. */
export type ChangeResult =
	/** Written, and in the snapshot as Kantel answered it. */
	| { readonly status: "saved" }
	/** Another change hasn't finished. Nothing was written. */
	| { readonly status: "busy" };

export interface EgressEditorOptions {
	readonly source: EgressSettingsSources;
	readonly accountId: string;
	/** What an earlier visit read, if any. */
	readonly initial?: EgressOverview | undefined;
	/** The newest snapshot, after each write and each read. */
	readonly publish: (overview: EgressOverview) => void;
	/** Which change is running, or undefined when none is. */
	readonly onBusy?: (what: string | undefined) => void;
}

export const BUSY_TEXT = "Another change is still being saved. Try again when it finishes.";

/** How many times a change is made on a fresh read when Kantel says what it changes changed since: the CLI's too. */
const ATTEMPTS = 3;

const isConflict = (error: unknown): boolean =>
	typeof error === "object" && error !== null && (error as { readonly code?: unknown }).code === "conflict";

/** Writes from `grants`, the grants as read; on `conflict`, reads them again and writes again, up to ATTEMPTS. */
async function asRead<T>(
	grants: readonly EgressGrant[],
	reread: () => Promise<readonly EgressGrant[]>,
	write: (grants: readonly EgressGrant[]) => Promise<T>,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await write(grants);
		} catch (error) {
			if (attempt >= ATTEMPTS || !isConflict(error)) throw error;
		}
		grants = await reread();
	}
}

export class EgressEditor {
	#current: EgressOverview;
	#running: string | undefined;
	#grants = 0;
	/** How many writes have been answered, and which of them last wrote each thing: the proxy, or by its ID. */
	#writes = 0;
	readonly #written = new Map<string, number>();
	#proxyRead = false;
	readonly #options: EgressEditorOptions;

	constructor(options: EgressEditorOptions) {
		this.#options = options;
		this.#current = options.initial ?? {};
	}

	/** The newest snapshot. */
	get current(): EgressOverview {
		return this.#current;
	}

	/** Whether the proxy settings have been read here, and aren't only what an earlier visit read. */
	get proxyRead(): boolean {
		return this.#proxyRead;
	}

	/** The change running, if any. */
	get running(): string | undefined {
		return this.#running;
	}

	/**
	 * Reads the account's settings, each part published as it comes; throws once all have been tried if one couldn't be.
	 * Anything written meanwhile stays as written.
	 */
	async read(): Promise<void> {
		const { source, accountId } = this.#options;
		const began = this.#writes;
		const stands = (id: string) => (this.#written.get(id) ?? 0) > began;
		const kept = <T extends { readonly id: string }>(read: readonly T[], shown: readonly T[] = []): readonly T[] =>
			read.map((each) => (stands(each.id) ? (shown.find(({ id }) => id === each.id) ?? each) : each));
		const parts = await Promise.allSettled([
			source.proxy.get(accountId).then((proxy) => {
				this.#proxyRead = true;
				if (!stands(PROXY)) this.#publish({ ...this.#current, proxy });
			}),
			source.environments.list(accountId).then((read) => {
				this.#publish({ ...this.#current, environments: kept(read, this.#current.environments) });
			}),
			source.sandboxes.list(accountId).then((read) => {
				this.#publish({ ...this.#current, sandboxes: kept(read, this.#current.sandboxes) });
			}),
		]);
		for (const part of parts) if (part.status === "rejected") throw part.reason;
	}

	/** Changes the account's proxy settings. */
	updateProxy(what: string, change: ProxySettingsChange): Promise<ChangeResult> {
		return this.#run(what, () => this.#options.source.proxy.update(this.#options.accountId, change), withProxy);
	}

	/**
	 * Chooses what sandboxes may reach. Allowed domains needs a host for every sandbox: with none, Kantel's API reads it
	 * back as Nothing, so `firstHost` is sent with it in one write, and nothing is open in between.
	 */
	choosePolicy(policy: EgressPolicy, firstHost?: string): Promise<ChangeResult> {
		if (policy !== "allowlist" || firstHost === undefined) return this.updateProxy("policy", { policy });
		return this.#editProxy("policy", (proxy) =>
			proxy.allow.includes(firstHost) ? { policy } : { policy, allow: [...proxy.allow, firstHost] },
		);
	}

	/** Adds a rule where it applies. One for every sandbox while sandboxes may reach nothing makes it Allowed domains. */
	addRule(rule: NewRule): Promise<ChangeResult> {
		const { scope } = rule;
		if (scope.kind === "account") {
			return this.#editProxy("add", (proxy) => {
				if (rule.action === "allow" && proxy.policy === "closed") return { policy: "allowlist", allow: [rule.host] };
				const list = rule.action === "allow" ? proxy.allow : proxy.deny;
				if (list.includes(rule.host)) return undefined;
				return rule.action === "allow" ? { allow: [...list, rule.host] } : { deny: [...list, rule.host] };
			});
		}
		return this.#replaceGrants("add", scope, (grants) => {
			this.#grants += 1;
			return [
				...grants,
				{
					// The API gives a grant its own ID; this one only has to be unique until it does.
					id: `grt_new_${Date.now()}_${this.#grants}`,
					action: rule.action,
					host: rule.host,
					methods: rule.methods,
					paths: rule.paths,
				},
			];
		});
	}

	/** Removes a rule from where it applies. */
	removeRule(rule: EgressRule): Promise<ChangeResult> {
		const { scope } = rule;
		if (scope.kind === "account") {
			return this.#editProxy(rule.key, (proxy) =>
				rule.action === "allow"
					? { allow: proxy.allow.filter((host) => host !== rule.host) }
					: { deny: proxy.deny.filter((host) => host !== rule.host) },
			);
		}
		return this.#replaceGrants(rule.key, scope, (grants) => grants.filter((grant) => grant.id !== rule.grant?.id));
	}

	/**
	 * Changes the account's lists with `edit` of the settings as last read, sent with them as `expected`. On `conflict`
	 * someone changed them since: `edit` is made again on a fresh read. `undefined` writes nothing, once a fresh read says
	 * so too.
	 */
	#editProxy(what: string, edit: (proxy: ProxySettings) => ProxySettingsChange | undefined): Promise<ChangeResult> {
		const { source, accountId } = this.#options;
		return this.#run(
			what,
			async () => {
				let proxy = this.#current.proxy;
				for (let attempt = 1; ; attempt++) {
					if (proxy !== undefined) {
						const change = edit(proxy);
						if (change === undefined && attempt > 1) return proxy;
						try {
							if (change !== undefined) return await source.proxy.update(accountId, { ...change, expected: proxy });
						} catch (error) {
							if (attempt >= ATTEMPTS || !isConflict(error)) throw error;
						}
					}
					proxy = await source.proxy.get(accountId);
				}
			},
			withProxy,
		);
	}

	/**
	 * Replaces an environment's or a sandbox's grants with `next` of the newest ones, sent with those as `expected`. On
	 * `conflict` someone changed them since: `next` is made again on a fresh read of them.
	 */
	#replaceGrants(
		what: string,
		scope: Exclude<RuleScope, { kind: "account" }>,
		next: (grants: readonly EgressGrant[]) => readonly EgressGrant[],
	): Promise<ChangeResult> {
		const { source } = this.#options;
		if (scope.kind === "environment") {
			return this.#run(
				what,
				() =>
					asRead(
						this.#current.environments?.find((env) => env.id === scope.id)?.grants ?? [],
						async () => (await source.environments.get(scope.id)).grants,
						(grants) => source.environments.setGrants(scope.id, next(grants), grants),
					),
				withEnvironment,
			);
		}
		return this.#run(
			what,
			() =>
				asRead(
					this.#current.sandboxes?.find((box) => box.id === scope.id)?.grants ?? [],
					async () => (await source.egress.get(scope.id)).grants,
					(grants) => source.egress.setGrants(scope.id, next(grants), grants),
				),
			withSandbox,
		);
	}

	async #run<T>(what: string, write: () => Promise<T>, apply: Apply<T>): Promise<ChangeResult> {
		if (this.#running !== undefined) return { status: "busy" };
		this.#running = what;
		this.#options.onBusy?.(what);
		try {
			// A failed write throws to the caller, with the snapshot as it was.
			const written = await write();
			// Put in what is known now: another part may have been read while it was written.
			const [id, next] = apply(this.#current, written);
			this.#written.set(id, ++this.#writes);
			this.#publish(next);
			return { status: "saved" };
		} finally {
			this.#running = undefined;
			this.#options.onBusy?.(undefined);
		}
	}

	#publish(overview: EgressOverview): void {
		this.#current = overview;
		this.#options.publish(overview);
	}
}

/** Puts what a write answered in a snapshot, and says what was written: the proxy, or its ID. */
type Apply<T> = (overview: EgressOverview, written: T) => readonly [id: string, next: EgressOverview];

const PROXY = "proxy";
const withProxy: Apply<ProxySettings> = (overview, proxy) => [PROXY, { ...overview, proxy }];

const withEnvironment: Apply<Environment> = (overview, env) => [
	env.id,
	{ ...overview, environments: overview.environments?.map((each) => (each.id === env.id ? env : each)) ?? [env] },
];

/** A sandbox's own grants, as the write answered them. */
const withSandbox: Apply<SandboxEgress> = (overview, { sandboxId, grants }) => [
	sandboxId,
	{
		...overview,
		...(overview.sandboxes === undefined
			? {}
			: { sandboxes: overview.sandboxes.map((box) => (box.id === sandboxId ? { ...box, grants } : box)) }),
	},
];
