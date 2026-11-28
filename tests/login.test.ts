import { describe, expect, it, vi } from "vitest";

import { runTerminalLogin } from "../src/login.js";

describe("terminal login", () => {
  it("returns the login process exit code", async () => {
    await expect(
      runTerminalLogin({
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      }),
    ).resolves.toBe(0);

    await expect(
      runTerminalLogin({
        command: process.execPath,
        args: ["-e", "process.exit(7)"],
      }),
    ).resolves.toBe(7);
  });

  it("treats a signalled login process as a failure", async () => {
    await expect(
      runTerminalLogin({
        command: process.execPath,
        args: ["-e", "process.kill(process.pid, 'SIGTERM')"],
      }),
    ).resolves.toBe(1);
  });

  it("reports a login command that cannot be started", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await expect(
        runTerminalLogin({
          command: "acp-pollinations-login-command-that-does-not-exist",
          args: [],
        }),
      ).resolves.toBe(1);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("could not start"),
      );
    } finally {
      stderr.mockRestore();
    }
  });
});
