// Shared base64 and base64url codecs: strict validation matching atob, subarray handling, and round-trips.
import { describe, expect, it } from "vitest";
import { base64ToBytes, base64urlToBytes, bytesToBase64, bytesToBase64url } from "../src/base64.ts";

describe("base64 codec", () => {
	it("round-trips empty, short, all byte values, offset subarrays and 1 MiB payloads", () => {
		for (const sample of [
			new Uint8Array(0),
			new Uint8Array([0]),
			new Uint8Array([0, 1]),
			new Uint8Array([0, 1, 2]),
			new Uint8Array([0, 1, 2, 3]),
			Uint8Array.from({ length: 256 }, (_, i) => i),
		]) {
			const encoded = bytesToBase64(sample);
			expect(encoded).toBe(Buffer.from(sample).toString("base64"));
			expect(base64ToBytes(encoded)).toEqual(sample);
		}
		// Subarray with non-zero byteOffset encodes only its own slice.
		const backing = Uint8Array.from([10, 20, 30, 40, 50]);
		const slice = backing.subarray(1, 4);
		expect(base64ToBytes(bytesToBase64(slice))).toEqual(Uint8Array.from([20, 30, 40]));

		// 1 MiB round-trip.
		const large = new Uint8Array(1024 * 1024);
		for (let i = 0; i < large.length; i++) large[i] = (i * 31) & 0xff;
		const roundTripped = base64ToBytes(bytesToBase64(large));
		expect(roundTripped.byteLength).toBe(large.byteLength);
		expect(Buffer.compare(roundTripped, large)).toBe(0);
	});

	it("accepts ASCII whitespace and omitted trailing padding, matching atob", () => {
		for (const input of ["", "YQ", "YQ==", "YWI", "YWI=", "YWJj", " YW\tJj\r\n\f "]) {
			const expected = Uint8Array.from(atob(input), (char) => char.charCodeAt(0));
			expect(base64ToBytes(input)).toEqual(expected);
		}
	});

	it("refuses invalid characters, base64url symbols, non-ASCII code units and bad padding as invalid", () => {
		const bad = [
			"A",
			"A=",
			"A==",
			"A===",
			"AA=",
			"AAA==",
			"====",
			"==",
			"=",
			"AA=A",
			"AAA=AAAA",
			"AA!A",
			"AA!=",
			"ab-_",
			"ab-c",
			"ab_c",
			"ab!c",
			"ab\vc",
			"ab\u00a0c",
			"\u0141AAA",
			"āAAA",
			"😀",
			"A\u0000AA",
		];
		for (const input of bad) {
			expect(() => base64ToBytes(input), JSON.stringify(input)).toThrowError(/not valid base64/);
			try {
				base64ToBytes(input);
			} catch (error) {
				expect(error).toMatchObject({ code: "invalid" });
			}
		}
	});

	it("round-trips base64url and refuses non-base64url input", () => {
		const sample = Uint8Array.from([0xfb, 0xff, 0xfe, 0x00, 0x01, 0x02]);
		const encoded = bytesToBase64url(sample);
		expect(encoded).not.toMatch(/[+/=]/);
		expect(base64urlToBytes(encoded)).toEqual(sample);
		for (const bad of ["a+b=", "a/b=", "YQ==", "A", "ab c", "ab!c"]) {
			expect(() => base64urlToBytes(bad), JSON.stringify(bad)).toThrowError(/not valid base64/);
		}
	});
});
