// The hosted plans, and an account's bill.

import type { Plan } from "../compute-model.ts";

export const PLANS: readonly Plan[] = [
	{
		id: "plan_hobby",
		name: "Hobby",
		priceCents: 0,
		concurrent: 2,
		startsPerMinute: 5,
		includedCents: 500,
		savedSnapshots: 2,
		sizes: ["small", "medium"],
	},
	{
		id: "plan_starter",
		name: "Starter",
		priceCents: 2_000,
		concurrent: 50,
		startsPerMinute: 20,
		includedCents: 2_000,
		savedSnapshots: 10,
		sizes: ["small", "medium", "large"],
	},
	{
		id: "plan_team",
		name: "Team",
		priceCents: 10_000,
		concurrent: 250,
		startsPerMinute: 60,
		includedCents: 10_000,
		savedSnapshots: 50,
		sizes: ["small", "medium", "large", "xlarge"],
	},
	{
		id: "plan_scale",
		name: "Scale",
		priceCents: 50_000,
		concurrent: 1_000,
		startsPerMinute: 200,
		includedCents: 50_000,
		savedSnapshots: 250,
		sizes: ["small", "medium", "large", "xlarge"],
	},
];
