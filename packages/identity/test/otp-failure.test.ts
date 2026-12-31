import { OTP_START_PATH } from "@kantel/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { EmailOtp } from "../src/otp.ts";
import { createOtpHandler } from "../src/otp-http.ts";

afterEach(() => vi.restoreAllMocks());

it("logs a failure nobody expected under the reference its caller is given, and nothing of what it was", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const fails = async () => {
		throw new TypeError("no mail to someone@example.com");
	};
	const handler = createOtpHandler({ otp: { start: fails } as unknown as EmailOtp });
	const answer = await handler(
		new Request(`https://kantel.test${OTP_START_PATH}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ email: "someone@example.com" }),
		}),
	);
	expect(answer.status).toBe(500);
	const { error } = (await answer.json()) as { error: { code: string; message: string } };
	expect(error.code).toBe("internal");
	const reference = /^Internal error \((err_[0-9a-f]{10})\)$/.exec(error.message)?.[1];
	expect(log).toHaveBeenCalledOnce();
	const line = String(log.mock.calls[0]?.[0]);
	expect(line).toMatch(new RegExp(`^kantel: sign-in failed, ${reference}: TypeError at .*otp-failure\\.test\\.ts:`));
	expect(line).not.toContain("example.com");
});
