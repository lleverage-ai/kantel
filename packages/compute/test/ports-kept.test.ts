/** Each thing that happens to a sandbox does with its exposed ports what the one rule says (`ports-kept.ts`). */
import { expect, it } from "vitest";
import { type LifecycleAction, portsAfter } from "../src/ports-kept.ts";
import { STUB_HOST_ID } from "../src/stub-backend.ts";
import { setup } from "./service-fixture.ts";

type Setup = ReturnType<typeof setup>;

// A move is in packages/hosts/test/move-ports.test.ts, a restart on the latest base in image-patching.test.ts, and one
// made again elsewhere in packages/hosts/test/host-lost-recreate.test.ts.
const DONE: { readonly [action in LifecycleAction]?: (on: Setup, id: string) => Promise<unknown> } = {
	stop: ({ tom }, id) => tom.stopSandbox(id, { wait: true }),
	pause: ({ tom }, id) => tom.stopSandbox(id, { keepMemory: true, wait: true }),
	start: async ({ tom }, id) => {
		await tom.stopSandbox(id, { wait: true });
		await tom.startSandbox(id, { wait: true });
	},
	resume: async ({ tom }, id) => {
		await tom.stopSandbox(id, { keepMemory: true, wait: true });
		await tom.resumeSandbox(id, { wait: true });
	},
	recover: ({ tom }, id) => tom.recoverSandbox(id, { wait: true }),
	exit: ({ api }, id) => api.service.reportExit(STUB_HOST_ID, id, "it crashed"),
	delete: async ({ api, tom }, id) => {
		await tom.deleteSandbox(id);
		await api.service.idle();
	},
};

it.each(Object.keys(DONE) as (keyof typeof DONE)[])("%s", async (action) => {
	const on = setup();
	const { id } = await on.tom.createSandbox({ type: "microvm", wait: true });
	await on.tom.exposePort(id, { port: 3000 });
	const before = (await on.api.store.sandboxes.get(id))?.ports;
	expect(before).toHaveLength(1);
	await DONE[action]?.(on, id);
	expect((await on.api.store.sandboxes.get(id))?.ports).toEqual(portsAfter(action).ports ?? before);
});
