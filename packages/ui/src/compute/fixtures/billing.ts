// The hosted plans, and an account's bill.

import type { BillingSource, BillingSummary, Plan } from "../compute-model.ts";
import type { FixtureState } from "./state.ts";

export const PLANS: readonly Plan[] = [
	{
		id: "plan_hobby",
		name: "Hobby",
		priceCents: 0,
		concurrent: 2,
		startsPerMinute: 5,
		includedCents: 500,
		savedSnapshots: 2,
		sizes: ["small", "default"],
	},
	{
		id: "plan_starter",
		name: "Starter",
		priceCents: 2_000,
		concurrent: 50,
		startsPerMinute: 20,
		includedCents: 2_000,
		savedSnapshots: 10,
		sizes: ["small", "default", "large"],
	},
	{
		id: "plan_team",
		name: "Team",
		priceCents: 10_000,
		concurrent: 250,
		startsPerMinute: 60,
		includedCents: 10_000,
		savedSnapshots: 50,
		sizes: ["small", "default", "large", "xlarge"],
	},
	{
		id: "plan_scale",
		name: "Scale",
		priceCents: 50_000,
		concurrent: 1_000,
		startsPerMinute: 200,
		includedCents: 50_000,
		savedSnapshots: 250,
		sizes: ["small", "default", "large", "xlarge"],
	},
];

export function createBillingFixtures({ planOf, sandboxes, saved, gate, at }: FixtureState): BillingSource {
	function summaryFor(accountId: string): BillingSummary {
		const plan = PLANS.find((entry) => entry.id === planOf.get(accountId)) ?? (PLANS[1] as Plan);
		const boxes = [...sandboxes.values()].filter((box) => box.accountId === accountId);
		const used = boxes.reduce((sum, box) => sum + (box.costCents ?? 0), 0);
		return {
			accountId,
			plan,
			periodStart: at(Date.UTC(2026, 10, 1)),
			periodEnd: at(Date.UTC(2026, 11, 1)),
			usedCents: used,
			running: boxes.filter((box) => box.state === "running").length,
			savedSnapshots: [...saved.values()].filter((entry) => entry.accountId === accountId).length,
			daily: [Math.round(used * 0.35), Math.round(used * 0.45), Math.round(used * 0.2)],
		};
	}
	return {
		plans: () => gate(() => PLANS),
		summary: (accountId) => gate(() => summaryFor(accountId)),
		changePlan: (accountId, planId) =>
			gate(() => {
				planOf.set(accountId, planId);
				return summaryFor(accountId);
			}),
	};
}
