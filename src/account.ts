import { stripTrailingSlashes } from "./net.js";

/** What `/usage` needs to read from the Pollinations Account API. */
export type AccountReportOptions = {
  /** API host, without a trailing slash. */
  baseUrl: string;
  /** Secret key (`sk_...`) used for the request. */
  apiKey: string;
  /** Injected for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout. Defaults to 10 seconds. */
  timeoutMs?: number;
};

/** Balance fields returned by `GET /account/balance`. */
export type AccountBalance = {
  /** Key budget when the key is budgeted, otherwise the account total. */
  balance: number;
  /** Account total, present only when the key can read account usage. */
  total?: number;
  /** Paid balance, when the caller can see the split. */
  paid?: number;
  /** Quest balance, when the caller can see the split. */
  quest?: number;
  /** Account tier, when reported. */
  tier?: string;
};

/** Aggregated usage from `/account/usage` or `/account/key/usage`. */
export type UsageSummary = {
  requests: number;
  cost: number | null;
};

/** Everything `/usage` could read, with failures kept as text. */
export type AccountReport = {
  balance: AccountBalance | null;
  usage: UsageSummary | null;
  /** Which usage endpoint answered, for the label shown to the user. */
  usageSource: "account" | "key" | null;
  errors: string[];
};

/**
 * Reads the account balance and the most relevant usage history.
 *
 * A key without `account:usage` can still read its own usage, so the failure of
 * the account-wide endpoint degrades to the key endpoint instead of hiding
 * every number. Any remaining failure is returned for the caller to display.
 */
export async function fetchAccountReport(
  options: AccountReportOptions,
): Promise<AccountReport> {
  const baseUrl = stripTrailingSlashes(options.baseUrl);
  const request = async (path: string): Promise<AccountResponse> =>
    accountRequest(`${baseUrl}${path}`, options);

  const balanceResponse = await request("/account/balance");
  const balance = balanceResponse.payload ? parseBalance(balanceResponse.payload) : null;
  const errors: string[] = [];
  if (!balanceResponse.ok) {
    errors.push(describeAccountError(balanceResponse));
  } else if (!balance) {
    errors.push("The balance response did not contain a numeric balance.");
  }

  const accountWide = balance?.total !== undefined;
  const usagePath = accountWide ? "/account/usage" : "/account/key/usage";
  const usageResponse = await request(usagePath);
  let usage = usageResponse.payload ? parseUsage(usageResponse.payload) : null;
  let usageSource: AccountReport["usageSource"] = usage ? (accountWide ? "account" : "key") : null;
  if (!usageResponse.ok) errors.push(describeAccountError(usageResponse));
  else if (!usage) errors.push("The usage response did not contain a recognisable history.");

  if (accountWide && !usage) {
    const keyResponse = await request("/account/key/usage");
    const keyUsage = keyResponse.payload ? parseUsage(keyResponse.payload) : null;
    if (keyUsage) {
      usage = keyUsage;
      usageSource = "key";
    } else if (!keyResponse.ok) {
      errors.push(describeAccountError(keyResponse));
    }
  }

  return { balance, usage, usageSource, errors };
}

/** Renders the report as the compact text `/usage` returns. */
export function formatAccountReport(report: AccountReport): string {
  const lines: string[] = [];

  if (report.balance) {
    lines.push(`Balance: ${money(report.balance.balance)}`);
    if (report.balance.total !== undefined) {
      const parts = [`Account: ${money(report.balance.total)}`];
      if (report.balance.tier) parts.push(`tier ${report.balance.tier}`);
      if (report.balance.paid !== undefined) parts.push(`paid ${money(report.balance.paid)}`);
      if (report.balance.quest !== undefined) parts.push(`quest ${money(report.balance.quest)}`);
      lines.push(parts.join(" · "));
    }
  }

  if (report.usage) {
    const label = report.usageSource === "account" ? "Account usage" : "Key usage";
    const cost = report.usage.cost === null ? "" : ` · ${money(report.usage.cost, 4)}`;
    lines.push(`${label}: ${report.usage.requests} request${report.usage.requests === 1 ? "" : "s"}${cost}`);
  }

  for (const error of report.errors) lines.push(`Note: ${error}`);
  return lines.length > 0 ? lines.join("\n") : "No balance or usage could be read.";
}

type AccountResponse = {
  ok: boolean;
  status: number;
  payload: Record<string, unknown> | null;
};

async function accountRequest(
  url: string,
  options: AccountReportOptions,
): Promise<AccountResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    return {
      ok: response.ok,
      status: response.status,
      payload: await readJson(response),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      payload: { error: { code: "NETWORK_ERROR", message: (error as Error).message } },
    };
  }
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await response.json();
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseBalance(payload: Record<string, unknown>): AccountBalance | null {
  const balance = numberOf(payload.balance);
  if (balance === null) return null;

  const account = objectOf(payload.accountBalance);
  const result: AccountBalance = { balance };
  if (account) {
    const total = numberOf(account.total);
    const paid = numberOf(account.paid);
    const quest = numberOf(account.quest);
    const tier = textOf(account.tier);
    if (total !== null) result.total = total;
    if (paid !== null) result.paid = paid;
    if (quest !== null) result.quest = quest;
    if (tier) result.tier = tier;
  }
  return result;
}

function parseUsage(payload: Record<string, unknown>): UsageSummary | null {
  const entries =
    arrayOf(payload.data) ?? arrayOf(payload.usage) ??
    arrayOf(payload.requests) ?? arrayOf(payload.items);
  if (entries) {
    let cost = 0;
    let seenCost = false;
    for (const entry of entries) {
      const item = objectOf(entry);
      if (!item) continue;
      const value = firstNumber(item, ["cost", "amount", "totalCost", "total_cost", "pollen"]);
      if (value !== null) {
        cost += value;
        seenCost = true;
      }
    }
    return {
      requests: entries.length,
      cost: seenCost ? Number(cost.toFixed(12)) : null,
    };
  }

  const requests = numberOf(payload.requests) ?? numberOf(payload.count);
  if (requests === null) return null;
  const cost = firstNumber(payload, ["cost", "amount", "totalCost", "total_cost"]);
  return { requests, cost };
}

function describeAccountError(response: AccountResponse): string {
  const code = errorCode(response.payload);
  const message = errorMessage(response.payload);
  const suffix = message ? `: ${message}` : "";

  if (response.status === 401) {
    return "The Pollinations key is invalid or expired. Run the login again.";
  }
  if (response.status === 403) {
    return `The key cannot read account usage${code ? ` (${code})` : ""}. ` +
      "Re-run the Pollinations login and approve the usage scope.";
  }
  if (response.status === 0) {
    return `Could not reach the Pollinations Account API${suffix}.`;
  }
  return `Pollinations Account API failed (${response.status}${code ? ` ${code}` : ""})${suffix}.`;
}

function errorCode(payload: Record<string, unknown> | null): string | null {
  const error = payload?.error;
  if (typeof error === "object" && error !== null) return textOf((error as Record<string, unknown>).code);
  return null;
}

function errorMessage(payload: Record<string, unknown> | null): string | null {
  const error = payload?.error;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    return textOf((error as Record<string, unknown>).message);
  }
  return null;
}

function firstNumber(payload: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = numberOf(payload[key]);
    if (value !== null) return value;
  }
  return null;
}

function numberOf(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function arrayOf(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function money(amount: number, digits = 2): string {
  return `$${amount.toFixed(digits)}`;
}
