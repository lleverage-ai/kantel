// Cloudflare Workers provides `node:async_hooks` under the `nodejs_compat` flag in `wrangler.jsonc`; declaring only
// what `@kantel/compute` uses keeps the Worker tsconfig free of full `@types/node` so Node-only imports still fail.
declare module "node:async_hooks" {
	export class AsyncLocalStorage<T> {
		getStore(): T | undefined;
		run<R>(store: T, callback: () => R): R;
	}
}
