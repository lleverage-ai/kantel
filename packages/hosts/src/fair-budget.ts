/**
 * A budget several holders (accounts) share, such as the memory for what is on its way through exposed ports, kept so
 * that no one of them can use it up: a holder may take more only while it has less than twice what is still free. Alone
 * it can so have about two thirds of the whole, and however many hold a part there is always some left for the next,
 * with no part set aside for anyone who isn't there.
 */
export interface BudgetShare {
	/** Counts `amount` more as this holder's, if its part and the whole allow it; whether it did. */
	take(amount: number): boolean;
	/** Gives back `amount` of what was taken. */
	give(amount: number): void;
}

export interface FairBudget {
	/** What every holder has now, together. */
	readonly held: number;
	/** `holder`'s part. Every share of one holder's counts as the same part. */
	share(holder: string): BudgetShare;
}

export function createFairBudget(limit: number): FairBudget {
	const parts = new Map<string, number>();
	let held = 0;
	const add = (holder: string, amount: number) => {
		const part = (parts.get(holder) ?? 0) + amount;
		if (part === 0) parts.delete(holder);
		else parts.set(holder, part);
		held += amount;
	};
	return {
		get held() {
			return held;
		},
		share: (holder) => ({
			take(amount) {
				if (held + amount > limit || (parts.get(holder) ?? 0) >= 2 * (limit - held)) return false;
				add(holder, amount);
				return true;
			},
			give: (amount) => add(holder, -amount),
		}),
	};
}
