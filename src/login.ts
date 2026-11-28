import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { stripTrailingSlashes } from "./net.js";

/** What {@link runDeviceLogin} needs to authorize and persist a user key. */
export type DeviceLoginOptions = {
  /** `enter.pollinations.ai`, without a trailing slash. */
  authBaseUrl: string;
  /** File {@link resolveApiKey} reads back, usually `credentials.json`. */
  credentialsFile: string;
  /** Publishable App Key sent as `client_id`; omit to send none. */
  appKey?: string;
  /** OAuth scopes requested on the consent screen. */
  scope?: string;
  /** Injected for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injected for tests. Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected for tests. Defaults to `Date.now`. */
  now?: () => number;
  /** User-facing output. Defaults to stderr. */
  log?: (line: string) => void;
};

type DeviceCode = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  intervalMs: number;
  expiresInMs: number;
};

type TokenResult =
  | { kind: "authorized"; accessToken: string; scope: string | null; expiresInMs: number | null }
  | { kind: "pending"; intervalMs: number | null }
  | { kind: "failed"; reason: string };

/**
 * Runs the Pollinations device flow and writes the user-authorized key.
 *
 * No browser is opened here: the editor's terminal shows the verification URL
 * and code, exactly like any other CLI device login. Exit zero is the only
 * signal ACP terminal authentication consumes.
 */
export async function runDeviceLogin(options: DeviceLoginOptions): Promise<number> {
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const authBaseUrl = stripTrailingSlashes(options.authBaseUrl);

  const code = await requestDeviceCode(authBaseUrl, options, fetchImpl, log);
  if (!code) return 1;

  log(`Open ${code.verificationUri} to authorize the Pollinations agent.`);
  log(`Confirmation code: ${code.userCode}`);
  log("Waiting for authorization...");

  const deadline = now() + code.expiresInMs;
  let intervalMs = code.intervalMs;

  for (;;) {
    await sleep(intervalMs);
    if (now() >= deadline) {
      log("The login request expired before it was approved. Run the login again.");
      return 1;
    }

    const result = await pollToken(
      authBaseUrl,
      code.deviceCode,
      fetchImpl,
      options.appKey,
    );
    if (result.kind === "pending") {
      if (result.intervalMs !== null) intervalMs = result.intervalMs;
      continue;
    }
    if (result.kind === "failed") {
      log(result.reason);
      return 1;
    }

    const expiresAt =
      result.expiresInMs === null
        ? undefined
        : new Date(now() + result.expiresInMs).toISOString();
    const saved = await saveCredentials(options.credentialsFile, {
      apiKey: result.accessToken,
      ...(result.scope ? { scope: result.scope } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      authBaseUrl,
    });
    if (!saved) return 1;

    log(`Authorized. Credentials saved to ${options.credentialsFile}.`);
    return 0;
  }
}

async function requestDeviceCode(
  authBaseUrl: string,
  options: DeviceLoginOptions,
  fetchImpl: typeof fetch,
  log: (line: string) => void,
): Promise<DeviceCode | null> {
  const body: Record<string, string> = {};
  if (options.appKey) body.client_id = options.appKey;
  if (options.scope) body.scope = options.scope;

  let response: Response;
  try {
    response = await fetchImpl(`${authBaseUrl}/api/device/code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    log(`Could not reach the Pollinations login service: ${(error as Error).message}`);
    return null;
  }

  const payload = await readJson(response);
  if (!response.ok) {
    log(
      `The Pollinations login service refused the request (${response.status})${errorSuffix(payload)}.`,
    );
    return null;
  }

  const deviceCode = textOf(payload, "device_code");
  const userCode = textOf(payload, "user_code");
  const verificationUri =
    textOf(payload, "verification_uri_complete") ?? textOf(payload, "verification_uri");
  if (!deviceCode || !userCode || !verificationUri) {
    log("The Pollinations login service returned an incomplete device-code response.");
    return null;
  }

  return {
    deviceCode,
    userCode,
    verificationUri,
    intervalMs: Math.max(1, numberOf(payload, "interval", 5) * 1_000),
    expiresInMs: Math.max(1, numberOf(payload, "expires_in", 1_800) * 1_000),
  };
}

async function pollToken(
  authBaseUrl: string,
  deviceCode: string,
  fetchImpl: typeof fetch,
  appKey: string | undefined,
): Promise<TokenResult> {
  let response: Response;
  try {
    const body: Record<string, string> = { device_code: deviceCode };
    if (appKey) body.client_id = appKey;
    response = await fetchImpl(`${authBaseUrl}/api/device/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return { kind: "failed", reason: `Could not reach the Pollinations login service: ${(error as Error).message}` };
  }

  const payload = await readJson(response);
  const accessToken = response.ok ? textOf(payload, "access_token") : null;
  if (accessToken) {
    return {
      kind: "authorized",
      accessToken,
      scope: textOf(payload, "scope"),
      expiresInMs: (positiveNumber(payload, "expires_in") ?? 0) * 1_000 || null,
    };
  }

  const error = textOf(payload, "error");
  if (error === "authorization_pending") {
    return { kind: "pending", intervalMs: null };
  }
  if (error === "slow_down") {
    return { kind: "pending", intervalMs: 5_000 };
  }
  if (error === "access_denied") {
    return { kind: "failed", reason: "Authorization was denied in Pollinations." };
  }
  if (error === "expired_token") {
    return { kind: "failed", reason: "The login request expired before it was approved." };
  }
  if (error === "invalid_grant" || error === "invalid_request") {
    return { kind: "failed", reason: `Pollinations refused the login (${error}).` };
  }

  return {
    kind: "failed",
    reason: `Pollinations login failed (${response.status})${errorSuffix(payload)}.`,
  };
}

async function saveCredentials(
  path: string,
  credentials: Record<string, unknown>,
): Promise<boolean> {
  const existing = await readCredentials(path);
  try {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(
      temporary,
      `${JSON.stringify({ ...existing, ...credentials }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await rename(temporary, path);
    return true;
  } catch (error) {
    process.stderr.write(
      `Could not save Pollinations credentials to ${path}: ${(error as Error).message}\n`,
    );
    return false;
  }
}

async function readCredentials(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await response.json();
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function textOf(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberOf(payload: Record<string, unknown>, key: string, fallback: number): number {
  const value = payload[key];
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveNumber(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key];
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function errorSuffix(payload: Record<string, unknown>): string {
  const error = payload.error;
  if (typeof error === "string") return `: ${error}`;
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message) return `: ${message}`;
  }
  return "";
}
