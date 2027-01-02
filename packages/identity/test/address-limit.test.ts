// What the sign-in limit counts together: one IPv4 address however it is written, and an IPv6 client's whole /64.
import { expect, it } from "vitest";
import { createAddressLimit } from "../src/address-limit.ts";

const limit = () => createAddressLimit({ requests: 2, windowMilliseconds: 60_000, now: () => 0 });

it("counts an IPv6 client by its /64, whichever of its addresses it comes from", () => {
	const { take } = limit();
	expect(take("2001:db8:1:2::1")).toBeUndefined();
	expect(take("2001:DB8:1:2:ffff:ffff:ffff:ffff")).toBeUndefined();
	expect(take("2001:db8:1:2:3::4")).toBe(60);
	// Its neighbours aren't it.
	expect(take("2001:db8:1:3::1")).toBeUndefined();
});

it("counts an IPv4 address by itself, mapped or not", () => {
	const { take } = limit();
	expect(take("192.0.2.1")).toBeUndefined();
	expect(take("::ffff:192.0.2.1")).toBeUndefined();
	expect(take("192.0.2.1")).toBe(60);
	expect(take("192.0.2.2")).toBeUndefined();
	expect(take("::ffff:192.0.2.3")).toBeUndefined();
});

it("counts what is no address as it is written", () => {
	const { take } = limit();
	expect(take("unknown")).toBeUndefined();
	expect(take("unknown")).toBeUndefined();
	expect(take("unknown")).toBe(60);
	expect(take("other")).toBeUndefined();
});
