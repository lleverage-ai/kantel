// As node-async-hooks.d.ts: `node:crypto` under `nodejs_compat`, only what `@kantel/hosts` uses of it (a hash of what is
// never whole in memory).
declare module "node:crypto" {
	export function createHash(algorithm: "sha256"): {
		update(data: Uint8Array): unknown;
		digest(encoding: "hex"): string;
	};
}
