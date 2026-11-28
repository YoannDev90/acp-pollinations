import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { runDeviceLogin } from "../src/login.js";
import type { DeviceLoginOptions } from "../src/login.js";
import { createTmpDir } from "./helpers/tmp.js";

const cleanups: Array<() => Promise<void>> = [];

afterAll(async () => {
  await Promise.all(cleanups.map((cleanup) => cleanup()));
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function credentialsPath(): Promise<string> {
  const dir = await createTmpDir("acp-login");
  cleanups.push(dir.cleanup);
  return join(dir.path, "credentials.json");
}

const DEVICE_CODE = {
  device_code: "device-1",
  user_code: "ABCD-EFGH",
  verification_uri_complete: "https://enter.test/device?code=ABCD-EFGH",
  interval: 1,
  expires_in: 60,
};

function options(path: string, overrides: Partial<DeviceLoginOptions> = {}): DeviceLoginOptions {
  return {
    authBaseUrl: "https://enter.test/",
    credentialsFile: path,
    appKey: "pk_test",
    scope: "profile usage",
    sleep: async () => {},
    log: () => {},
    ...overrides,
  };
}

describe("native device login", () => {
  it("polls until authorized and writes the credentials", async () => {
    const path = await credentialsPath();
    await writeFile(path, JSON.stringify({ keep: "yes" }));
    let calls = 0;
    const fetchImpl = (async (input: string | URL) => {
      calls += 1;
      if (String(input).endsWith("/api/device/code")) return jsonResponse(DEVICE_CODE);
      if (calls === 2) return jsonResponse({ error: "authorization_pending" });
      return jsonResponse({
        access_token: "sk_new",
        scope: "profile usage",
        expires_in: 3600,
      });
    }) as typeof fetch;

    await expect(
      runDeviceLogin(
        options(path, {
          fetchImpl,
          now: () => 1_000,
        }),
      ),
    ).resolves.toBe(0);

    const saved = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(saved.keep).toBe("yes");
    expect(saved.apiKey).toBe("sk_new");
    expect(saved.scope).toBe("profile usage");
    expect(saved.authBaseUrl).toBe("https://enter.test");
    expect(saved.expiresAt).toBe(new Date(3_601_000).toISOString());
  });

  it("uses the plain verification URI when no complete URI is given", async () => {
    const path = await credentialsPath();
    const logs: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/api/device/code")) {
        return jsonResponse({
          device_code: "device-2",
          user_code: "1234",
          verification_uri: "https://enter.test/device",
        });
      }
      return jsonResponse({ access_token: "sk_plain" });
    }) as typeof fetch;

    await expect(
      runDeviceLogin(options(path, { fetchImpl, log: (line) => logs.push(line) })),
    ).resolves.toBe(0);
    expect(logs.some((line) => line.includes("https://enter.test/device"))).toBe(true);
  });

  it("waits longer after slow_down", async () => {
    const path = await credentialsPath();
    const sleep = vi.fn(async () => {});
    let calls = 0;
    const fetchImpl = (async (input: string | URL) => {
      calls += 1;
      if (String(input).endsWith("/api/device/code")) return jsonResponse(DEVICE_CODE);
      if (calls === 2) return jsonResponse({ error: "slow_down" });
      return jsonResponse({ access_token: "sk_slow" });
    }) as typeof fetch;

    await expect(runDeviceLogin(options(path, { fetchImpl, sleep }))).resolves.toBe(0);
    expect(sleep).toHaveBeenNthCalledWith(1, 1_000);
    expect(sleep).toHaveBeenNthCalledWith(2, 5_000);
  });

  it("reports every terminal authorization error", async () => {
    for (const error of ["access_denied", "expired_token", "invalid_grant", "invalid_request"]) {
      const path = await credentialsPath();
      const logs: string[] = [];
      const fetchImpl = (async (input: string | URL) => {
        if (String(input).endsWith("/api/device/code")) return jsonResponse(DEVICE_CODE);
        return jsonResponse({ error });
      }) as typeof fetch;

      await expect(
        runDeviceLogin(options(path, { fetchImpl, log: (line) => logs.push(line) })),
      ).resolves.toBe(1);
      expect(logs.length).toBeGreaterThan(0);
    }
  });

  it("reports an unknown token error with its status", async () => {
    const path = await credentialsPath();
    const logs: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/api/device/code")) return jsonResponse(DEVICE_CODE);
      return jsonResponse({ error: { code: "bad", message: "nope" } }, 500);
    }) as typeof fetch;

    await expect(
      runDeviceLogin(options(path, { fetchImpl, log: (line) => logs.push(line) })),
    ).resolves.toBe(1);
    expect(logs.join("\n")).toContain("500");
    expect(logs.join("\n")).toContain("nope");
  });

  it("reports an expired device code before polling", async () => {
    const path = await credentialsPath();
    const logs: string[] = [];
    const fetchImpl = (async () =>
      jsonResponse({ ...DEVICE_CODE, expires_in: 1 })) as typeof fetch;
    const now = vi.fn().mockReturnValueOnce(0).mockReturnValue(2_000);

    await expect(
      runDeviceLogin(options(path, { fetchImpl, now, log: (line) => logs.push(line) })),
    ).resolves.toBe(1);
    expect(logs.join("\n")).toContain("expired");
  });

  it("reports login-service failures without writing credentials", async () => {
    const path = await credentialsPath();
    const logs: string[] = [];

    await expect(
      runDeviceLogin(
        options(path, {
          fetchImpl: async () => {
            throw new Error("offline");
          },
          log: (line) => logs.push(line),
        }),
      ),
    ).resolves.toBe(1);
    expect(logs.join("\n")).toContain("offline");

    await expect(
      runDeviceLogin(
        options(path, {
          fetchImpl: async () => jsonResponse({ error: "invalid_client" }, 400),
          log: (line) => logs.push(line),
        }),
      ),
    ).resolves.toBe(1);
    expect(logs.join("\n")).toContain("400");

    await expect(
      runDeviceLogin(
        options(path, {
          fetchImpl: async () => jsonResponse({ device_code: "only" }),
          log: (line) => logs.push(line),
        }),
      ),
    ).resolves.toBe(1);
    expect(logs.join("\n")).toContain("incomplete");
  });

  it("reports a token poll that cannot reach the service", async () => {
    const path = await credentialsPath();
    const logs: string[] = [];
    let calls = 0;
    const fetchImpl = (async (input: string | URL) => {
      calls += 1;
      if (String(input).endsWith("/api/device/code")) return jsonResponse(DEVICE_CODE);
      if (calls === 2) throw new Error("poll offline");
      return jsonResponse({ access_token: "sk_after" });
    }) as typeof fetch;

    await expect(
      runDeviceLogin(options(path, { fetchImpl, log: (line) => logs.push(line) })),
    ).resolves.toBe(1);
    expect(logs.join("\n")).toContain("poll offline");
  });

  it("reports a credentials file that cannot be written", async () => {
    const parent = await createTmpDir("acp-login-blocked");
    cleanups.push(parent.cleanup);
    const blocker = join(parent.path, "credentials.json");
    await writeFile(blocker, "not a directory");
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/api/device/code")) return jsonResponse(DEVICE_CODE);
      return jsonResponse({ access_token: "sk_no_write" });
    }) as typeof fetch;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      await expect(
        runDeviceLogin(options(join(blocker, "child.json"), { fetchImpl })),
      ).resolves.toBe(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Could not save"));
    } finally {
      stderr.mockRestore();
    }
  });

  it("tolerates non-JSON and array responses", async () => {
    const path = await credentialsPath();
    let calls = 0;
    const fetchImpl = (async (input: string | URL) => {
      calls += 1;
      if (String(input).endsWith("/api/device/code")) {
        return new Response("not json", { status: 200 });
      }
      return jsonResponse([1, 2, 3]);
    }) as typeof fetch;

    await expect(runDeviceLogin(options(path, { fetchImpl }))).resolves.toBe(1);
    expect(calls).toBe(1);
  });

  it("uses the default logger and injectable clock", async () => {
    const path = await credentialsPath();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/api/device/code")) return jsonResponse(DEVICE_CODE);
      return jsonResponse({ error: "access_denied" });
    }) as typeof fetch;

    try {
      await expect(
        runDeviceLogin({
          authBaseUrl: "https://enter.test",
          credentialsFile: path,
          fetchImpl,
        }),
      ).resolves.toBe(1);
      expect(stderr).toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("native device login edge cases", () => {
  it("uses the global fetch and real sleep by default", async () => {
    const path = await credentialsPath();
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      if (String(input).endsWith("/api/device/code")) {
        return jsonResponse({ ...DEVICE_CODE, interval: 0.001 });
      }
      return jsonResponse({ access_token: "sk_default" });
    }) as typeof fetch;

    try {
      await expect(
        runDeviceLogin({ authBaseUrl: "https://enter.test", credentialsFile: path }),
      ).resolves.toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("merges into an array or scalar credentials file", async () => {
    for (const existing of ["[]", '"scalar"']) {
      const path = await credentialsPath();
      await writeFile(path, existing);
      const fetchImpl = (async (input: string | URL) => {
        if (String(input).endsWith("/api/device/code")) return jsonResponse(DEVICE_CODE);
        return jsonResponse({ access_token: "sk_merge" });
      }) as typeof fetch;

      await expect(runDeviceLogin(options(path, { fetchImpl }))).resolves.toBe(0);
      const saved = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      expect(saved.apiKey).toBe("sk_merge");
    }
  });

  it("rejects a device-code payload that is an array", async () => {
    const path = await credentialsPath();
    const logs: string[] = [];
    const fetchImpl = (async () => jsonResponse([])) as typeof fetch;

    await expect(
      runDeviceLogin(options(path, { fetchImpl, log: (line) => logs.push(line) })),
    ).resolves.toBe(1);
    expect(logs.join("\n")).toContain("incomplete");
  });

  it("handles refusal payloads without a usable message", async () => {
    const path = await credentialsPath();
    const logs: string[] = [];
    for (const body of [{}, { error: 42 }]) {
      const fetchImpl = (async () => jsonResponse(body, 400)) as typeof fetch;
      await expect(
        runDeviceLogin(options(path, { fetchImpl, log: (line) => logs.push(line) })),
      ).resolves.toBe(1);
    }
    expect(logs.join("\n")).toContain("400");
  });

  it("handles token errors without a usable message", async () => {
    const path = await credentialsPath();
    const logs: string[] = [];
    for (const body of [{ error: {} }, { error: 42 }]) {
      const fetchImpl = (async (input: string | URL) => {
        if (String(input).endsWith("/api/device/code")) return jsonResponse(DEVICE_CODE);
        return jsonResponse(body, 500);
      }) as typeof fetch;
      await expect(
        runDeviceLogin(options(path, { fetchImpl, log: (line) => logs.push(line) })),
      ).resolves.toBe(1);
    }
    expect(logs.join("\n")).toContain("500");
  });
});
