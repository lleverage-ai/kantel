// Plans and usage (hosted), and money in words.

import type { SandboxSize } from "./sandbox-shapes.ts";

export interface Plan {
	readonly id: string;
	readonly name: string;
	/** US cents a month. */
	readonly priceCents: number;
	readonly concurrent: number;
	readonly startsPerMinute: number;
	/** Sandbox time the price includes, in US cents at the sizes' rates. */
	readonly includedCents: number;
	readonly savedSnapshots: number;
	readonly sizes: readonly SandboxSize[];
}

export interface BillingSummary {
	readonly accountId: string;
	readonly plan: Plan;
	readonly periodStart: number;
	readonly periodEnd: number;
	/** Sandbox time used this period, in US cents. */
	readonly usedCents: number;
	readonly running: number;
	readonly savedSnapshots: number;
	/** Daily spend this period, oldest first, in US cents. */
	readonly daily: readonly number[];
}

export interface BillingSource {
	plans(): Promise<readonly Plan[]>;
	summary(accountId: string): Promise<BillingSummary>;
	/** A demo: changes the plan without taking a payment. */
	changePlan(accountId: string, planId: string): Promise<BillingSummary>;
}

/** "$0.42", "$12.08", "<$0.01" for a cost above zero that rounds to nothing. */
export function costText(cents: number): string {
	if (cents > 0 && cents < 1) return "<$0.01";
	return `$${(cents / 100).toFixed(2)}`;
}

/** "$20", "$100": a plan's price, with no pence. */
export const priceText = (cents: number): string => (cents % 100 === 0 ? `$${cents / 100}` : costText(cents));
