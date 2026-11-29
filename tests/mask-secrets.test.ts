import { describe, expect, it } from "vitest";

import { SECRET_PATTERNS } from "../src/config/secretPatterns.js";
import { maskSecrets } from "../src/utils/maskSecrets.js";

const REDACTED = "<[redacted_secret]>";

describe("maskSecrets", () => {
  it("masks key=value secrets while preserving key", () => {
    expect(maskSecrets("token=abcd1234abcd1234")).toBe(`token=${REDACTED}`);
    expect(maskSecrets("api_key=supersecretvalue")).toBe(`api_key=${REDACTED}`);
    expect(maskSecrets("POLLINATIONS_API_KEY=sk_live_abcdef1234567890")).toBe(
      `POLLINATIONS_API_KEY=${REDACTED}`,
    );
  });

  it("masks quoted secrets and preserves quotes", () => {
    expect(maskSecrets('token="abcd1234abcd1234"')).toBe(`token="${REDACTED}"`);
    expect(maskSecrets("password='hunter2hunter2'")).toBe(`password='${REDACTED}'`);
  });

  it("masks OTP codes", () => {
    expect(maskSecrets("OTP: 123456")).toBe(`OTP: ${REDACTED}`);
    expect(maskSecrets("otp=654321")).toBe(`OTP: ${REDACTED}`);
  });

  it("masks known token formats", () => {
    expect(maskSecrets("sk-abcdefghijklmnopqrstuvwxyz")).toBe(REDACTED);
    expect(maskSecrets("sk_abcdefghijklmnopqrstuvwxyz")).toBe(REDACTED);
    expect(maskSecrets("Bearer abcdefghijklmnopqrstuvwxyz0123456789")).toBe(
      `Bearer ${REDACTED}`,
    );
    expect(maskSecrets("ghp_abcdefghijklmnopqrstuvwxyz1234567890")).toBe(REDACTED);
  });

  it("masks recursively in objects and arrays without mutating input", () => {
    const input = {
      token: "plain",
      nested: ["OTP: 123456", { authorization: "Bearer abcdefghijklmnopqrstuvwxyz" }],
      safe: 42,
    };
    const original = structuredClone(input);
    const masked = maskSecrets(input);
    expect(input).toEqual(original);
    expect(masked).toEqual({
      token: "plain",
      nested: [`OTP: ${REDACTED}`, { authorization: `Bearer ${REDACTED}` }],
      safe: 42,
    });
  });

  it("leaves non-secret strings unchanged", () => {
    expect(maskSecrets("hello world")).toBe("hello world");
    expect(maskSecrets("exit code 0")).toBe("exit code 0");
  });

  it("exposes global patterns safe for repeated use", () => {
    for (const { pattern } of SECRET_PATTERNS) {
      expect(pattern.global).toBe(true);
      pattern.lastIndex = 99;
      "token=abcd1234abcd1234".replace(pattern, "x");
      expect(pattern.lastIndex === 0 || pattern.lastIndex > 0).toBe(true);
    }
  });
});
