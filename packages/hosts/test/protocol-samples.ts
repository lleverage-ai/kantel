// The samples of the host protocol that both sides are tested against (samples_test.go in apps/host/internal/proto says
// what they hold and how a change to the protocol starts there).
import { afterEach, expect } from "vitest";
import samples from "../../../apps/host/internal/proto/testdata/samples.json" with { type: "json" };
import type { HostMessage } from "../src/protocol.ts";

export { samples };

interface Fields {
	readonly [key: string]: unknown;
}

const isFields = (value: unknown): value is Fields =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A sample with the shapes it names in place. */
function whole(sample: unknown): unknown {
	if (Array.isArray(sample)) return sample.map(whole);
	if (!isFields(sample)) return sample;
	const shapes: Fields = samples.shapes;
	return Object.fromEntries(
		Object.entries(sample).flatMap(([key, value]) =>
			key.startsWith("$") ? Object.entries(whole(shapes[key.slice(1)]) as Fields) : [[key, whole(value)]],
		),
	);
}

/** Where `value` has a field its sample hasn't, or another type of value. A null is no value, as it is to the host. */
function unlike(at: string, value: unknown, sample: unknown): string[] {
	if (value === null || value === undefined) return [];
	if (Array.isArray(value)) {
		return Array.isArray(sample) ? value.flatMap((each) => unlike(at, each, sample[0])) : [at];
	}
	if (!isFields(value)) return typeof value === typeof sample ? [] : [at];
	if (!isFields(sample)) return [at];
	return Object.entries(value).flatMap(([key, each]) => unlike(`${at}.${key}`, each, sample[key] ?? sample["*"]));
}

const messages: Fields = samples.messages;
const methods: { readonly [method: string]: { readonly params: unknown; readonly result: unknown } | undefined } =
	samples.methods;

const found = new Set<string>();

/** Holds a frame Kantel sent a test's host to its sample, a call's params included: the test fails where it differs. */
export function sentToHost({ params, ...frame }: HostMessage): void {
	// What Kantel answers a host's call is of the call's method, which the frame doesn't name.
	const { result: _, ...told } = frame;
	for (const at of unlike(frame.type, told, whole(messages[frame.type]))) found.add(at);
	const method = frame.method ?? "";
	if (method in methods)
		for (const at of unlike(`${method} params`, params, whole(methods[method]?.params))) found.add(at);
}

/** Holds what a test's host answers a call to its sample, so no test passes on an answer kantel-host wouldn't give. */
export function answeredByHost(method: string | undefined, result: unknown): void {
	const sample = methods[method ?? ""];
	if (sample !== undefined) for (const at of unlike(`${method} result`, result, whole(sample.result))) found.add(at);
}

/** Where what was sent or answered since it was last asked differs from the samples: for a test that means it to. */
export function unlikeSamples(): string[] {
	const all = [...found];
	found.clear();
	return all;
}

afterEach(() => {
	expect(unlikeSamples(), "not as in apps/host/internal/proto/testdata/samples.json").toEqual([]);
});
