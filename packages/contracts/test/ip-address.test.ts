// The one reading of IP addresses and ranges: what the gateways' settings, the sign-in limit and the outbound guard go by.
import { describe, expect, it } from "vitest";
import { formatIpAddress, inIpRange, parseIpAddress, parseIpRange } from "../src/ip-address.ts";

/** An address in the spelling Kantel writes, or undefined where it is none. */
const spelt = (text: string) => {
	const address = parseIpAddress(text);
	return address === undefined ? undefined : formatIpAddress(address);
};

describe("an IP address", () => {
	it.each([
		["192.0.2.1", "192.0.2.1"],
		["::ffff:192.0.2.1", "192.0.2.1"],
		["::FFFF:c000:201", "192.0.2.1"],
		["::", "::"],
		["::1", "::1"],
		["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
		["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
		["64:ff9b::192.0.2.1", "64:ff9b::c000:201"],
	])("%s is %s", (text, as) => {
		expect(spelt(text)).toBe(as);
		expect(parseIpAddress(as)).toEqual(parseIpAddress(text));
	});

	it.each([
		"",
		"localhost",
		"192.0.2",
		"192.0.2.256",
		"192.0.2.01",
		"010.0.0.1",
		"1:2",
		"::1%eth0",
		"[::1]",
		":::",
		"192.0.2.1:80",
	])("%j is none", (text) => {
		expect(parseIpAddress(text)).toBeUndefined();
		expect(parseIpRange(text)).toBeUndefined();
	});
});

describe("a range of them", () => {
	it.each([
		["10.0.0.0/8", ["10.0.0.0", "10.255.255.255"], ["9.255.255.255", "11.0.0.0", "::a00:0"]],
		["192.0.2.128/25", ["192.0.2.128", "192.0.2.255"], ["192.0.2.127"]],
		["192.0.2.1", ["192.0.2.1", "::ffff:192.0.2.1"], ["192.0.2.2"]],
		["::ffff:10.0.0.0/104", ["10.1.2.3"], ["11.1.2.3"]],
		["2001:db8::/33", ["2001:db8:7fff::1"], ["2001:db8:8000::1", "2001:db9::"]],
		["0.0.0.0/0", ["255.1.2.3"], ["::1"]],
	])("%s", (text, inside, outside) => {
		const range = parseIpRange(text);
		const holds = (each: string) => range !== undefined && inIpRange(parseIpAddress(each) ?? [], range);
		expect(inside.filter((each) => !holds(each))).toEqual([]);
		expect(outside.filter(holds)).toEqual([]);
	});

	it.each(["10.0.0.0/33", "10.0.0.0/-1", "10.0.0.0/", "10.0.0.0/8/8", "::/129", "::ffff:10.0.0.0/95", "/8"])(
		"%j is none",
		(text) => expect(parseIpRange(text)).toBeUndefined(),
	);
});
