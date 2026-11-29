import { describe, expect, it, vi } from "vitest";

import {
  fetchAccountReport,
  fetchConnections,
  fetchQuestReport,
  formatAccountReport,
  formatConnections,
  formatQuestReport,
} from "../src/account.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function options(fetchImpl: typeof fetch) {
  return { baseUrl: "https://gen.test/", apiKey: "sk_test", fetchImpl };
}

describe("account report", () => {
  it("reads account-wide balance and usage", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("/account/balance")) {
        return jsonResponse({
          balance: 1.25,
          accountBalance: { total: 4.5, paid: 3, quest: 1.5, tier: "flower" },
        });
      }
      if (url.endsWith("/account/usage/daily?days=1")) {
        return jsonResponse({
          usage: [
            { date: "2026-01-01", requests: 1, cost_usd: 0.1 },
            { date: "2026-01-01", requests: 1, cost_usd: 0.2 },
          ],
        });
      }
      return jsonResponse({
        data: [
          { cost: 0.1 },
          { amount: "0.2" },
          { pollen: 0.05 },
          "ignored",
          { unrelated: true },
        ],
      });
    }) as typeof fetch;

    const report = await fetchAccountReport(options(fetchImpl));
    expect(report.balance).toEqual({ balance: 1.25, total: 4.5, paid: 3, quest: 1.5, tier: "flower" });
    expect(report.usage).toEqual({ requests: 5, cost: 0.35 });
    expect(report.usageSource).toBe("account");
    expect(report.errors).toEqual([]);
    expect(report.daily).toEqual({ date: "2026-01-01", requests: 2, cost: 0.3 });
    expect(seen).toEqual([
      "https://gen.test/account/balance",
      "https://gen.test/account/usage",
      "https://gen.test/account/usage/daily?days=1",
    ]);

    expect(formatAccountReport(report)).toBe(
      "Balance: $1.25\n" +
        "Account: $4.50 · tier flower · paid $3.00 · quest $1.50\n" +
        "Account usage: 5 requests · $0.3500\n" +
        "Today (2026-01-01): 2 requests · $0.3000",
    );
  });

  it("uses key usage for a budgeted key", async () => {
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/account/key/usage")) {
        return jsonResponse({ usage: [{ cost: 0.01 }] });
      }
      return jsonResponse({ balance: 0.5, accountBalance: { paid: 0.25 } });
    }) as typeof fetch;

    const report = await fetchAccountReport(options(fetchImpl));
    expect(report.usageSource).toBe("key");
    expect(report.balance).toEqual({ balance: 0.5, paid: 0.25 });
    expect(formatAccountReport(report)).toContain("Key usage: 1 request · $0.0100");
  });

  it("falls back to key usage when account usage is refused", async () => {
    let calls = 0;
    const fetchImpl = (async (input: string | URL) => {
      calls += 1;
      const url = String(input);
      if (url.endsWith("/account/balance")) {
        return jsonResponse({ balance: 2, accountBalance: { total: 2 } });
      }
      if (url.endsWith("/account/usage")) {
        return jsonResponse({ error: { code: "FORBIDDEN", message: "no usage scope" } }, 403);
      }
      return jsonResponse({ requests: 3, totalCost: 0.3 });
    }) as typeof fetch;

    const report = await fetchAccountReport(options(fetchImpl));
    expect(report.usage).toEqual({ requests: 3, cost: 0.3 });
    expect(report.usageSource).toBe("key");
    expect(calls).toBe(4);
  });

  it("keeps balance when both usage endpoints fail", async () => {
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) {
        return jsonResponse({ balance: 2, accountBalance: { total: 2 } });
      }
      return jsonResponse({}, 500);
    }) as typeof fetch;

    const report = await fetchAccountReport(options(fetchImpl));
    expect(report.usage).toBeNull();
    expect(report.errors.some((error) => error.includes("500"))).toBe(true);
    expect(formatAccountReport(report)).toContain("Balance: $2.00");
  });

  it("reports a missing key and scope problems", async () => {
    const unauthorized = (async () => jsonResponse({ error: "nope" }, 401)) as typeof fetch;
    expect((await fetchAccountReport(options(unauthorized))).errors[0]).toContain("invalid or expired");

    const forbidden = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) {
        return jsonResponse({ error: { code: "FORBIDDEN" } }, 403);
      }
      return jsonResponse({ error: { code: "FORBIDDEN" } }, 403);
    }) as typeof fetch;
    const report = await fetchAccountReport(options(forbidden));
    expect(report.errors[0]).toContain("usage scope");
    expect(report.errors[0]).toContain("FORBIDDEN");
  });

  it("reports network failures and unrecognised shapes", async () => {
    const offline = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    const offlineReport = await fetchAccountReport(options(offline));
    expect(offlineReport.errors[0]).toContain("Could not reach");
    expect(formatAccountReport(offlineReport)).toContain("Note: Could not reach");

    const malformed = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) {
        return new Response("not json", { status: 200 });
      }
      return new Response("not json", { status: 200 });
    }) as typeof fetch;
    const malformedReport = await fetchAccountReport(options(malformed));
    expect(malformedReport.errors.join("\n")).toContain("did not contain a numeric balance");
  });

  it("reports a non-numeric balance and an unrecognised usage payload", async () => {
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) return jsonResponse({ balance: "?" });
      return jsonResponse({ nothing: true });
    }) as typeof fetch;

    const report = await fetchAccountReport(options(fetchImpl));
    expect(report.balance).toBeNull();
    expect(report.usage).toBeNull();
    expect(report.errors).toHaveLength(2);
    expect(formatAccountReport(report)).toContain("did not contain a numeric balance");
  });

  it("tolerates malformed daily rows", async () => {
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/account/balance")) {
        return jsonResponse({ balance: 1, accountBalance: { total: 1 } });
      }
      if (url.includes("/account/usage/daily")) {
        return jsonResponse({
          usage: [
            null,
            { date: "2026-01-02", cost_usd: 0.2 },
            { date: "2026-01-01", requests: 1, cost_usd: 0.1 },
            { date: "", requests: 1 },
          ],
        });
      }
      return jsonResponse({ requests: 1, cost: 0.1 });
    }) as typeof fetch;
    const report = await fetchAccountReport(options(fetchImpl));
    expect(report.daily).toEqual({ date: "2026-01-01", requests: 2, cost: 0.3 });

    const noDate = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/account/balance")) {
        return jsonResponse({ balance: 1, accountBalance: { total: 1 } });
      }
      if (url.includes("/account/usage/daily")) {
        return jsonResponse({ usage: [{ requests: 1 }] });
      }
      return jsonResponse({ requests: 1 });
    }) as typeof fetch;
    expect((await fetchAccountReport(options(noDate))).daily).toBeNull();
  });

  it("recognises an aggregate usage object and empty histories", async () => {
    const aggregate = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) return jsonResponse({ balance: 1 });
      return jsonResponse({ requests: "2", amount: 0.5 });
    }) as typeof fetch;
    expect((await fetchAccountReport(options(aggregate))).usage).toEqual({ requests: 2, cost: 0.5 });

    const empty = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) return jsonResponse({ balance: 1 });
      return jsonResponse({ data: [] });
    }) as typeof fetch;
    expect((await fetchAccountReport(options(empty))).usage).toEqual({ requests: 0, cost: null });
  });

  it("formats an empty report and a singular request", async () => {
    expect(
      formatAccountReport({
        balance: null,
        usage: null,
        usageSource: null,
        daily: null,
        errors: [],
      }),
    ).toBe(
      "No balance or usage could be read.",
    );
    expect(
      formatAccountReport({
        balance: null,
        usage: { requests: 1, cost: null },
        usageSource: null,
        daily: null,
        errors: [],
      }),
    ).toBe("Key usage: 1 request");
  });

  it("uses the global fetch when no implementation is injected", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("global offline");
    };
    try {
      const report = await fetchAccountReport({ baseUrl: "https://gen.test", apiKey: "sk" });
      expect(report.errors[0]).toContain("global offline");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("degrades through every fallback when responses are unusable", async () => {
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/account/balance")) {
        return jsonResponse({ balance: 1, accountBalance: { total: 1, paid: 1 } });
      }
      if (url.endsWith("/account/usage")) return jsonResponse({});
      return new Response("not json", { status: 200 });
    }) as typeof fetch;

    const report = await fetchAccountReport(options(fetchImpl));
    expect(report.balance).toEqual({ balance: 1, total: 1, paid: 1 });
    expect(report.usage).toBeNull();
    expect(report.usageSource).toBeNull();
    expect(report.errors.join("\n")).toContain("recognisable history");
  });

  it("reads array and null payloads as no data", async () => {
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) return jsonResponse([1, 2, 3]);
      return jsonResponse([4, 5, 6]);
    }) as typeof fetch;

    const report = await fetchAccountReport(options(fetchImpl));
    expect(report.balance).toBeNull();
    expect(report.usage).toBeNull();
    expect(report.errors).toHaveLength(2);
  });

  it("reports a general status with and without a code", async () => {
    const withCode = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) {
        return jsonResponse({ error: { code: "INTERNAL", message: "boom" } }, 500);
      }
      return jsonResponse({ error: { code: "INTERNAL" } }, 500);
    }) as typeof fetch;
    expect((await fetchAccountReport(options(withCode))).errors[0]).toContain("INTERNAL");

    const withoutCode = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) {
        return jsonResponse({ error: { message: "no code" } }, 403);
      }
      return jsonResponse({}, 500);
    }) as typeof fetch;
    const report = await fetchAccountReport(options(withoutCode));
    expect(report.errors[0]).toContain("usage scope");
    expect(report.errors[1]).not.toContain("INTERNAL");
  });

  it("passes the bearer token and timeout", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ balance: 0 }),
    ) as unknown as typeof fetch;
    await fetchAccountReport({ ...options(fetchImpl), timeoutMs: 5 });
    const init = (fetchImpl as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0]?.[1];
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer sk_test");
  });
});

describe("quest report", () => {
  it("lists open quests and unclaimed rewards", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("/account/quests")) {
        return jsonResponse({
          quests: [
            {
              id: "profile",
              title: "Set up profile",
              state: "available",
              rewardAmount: 100,
              url: "https://pollinations.ai/quests/profile",
            },
            { id: "share", title: "Share", status: "available" },
            { id: "first", title: "First request", state: "completed", rewardAmount: 50 },
            { id: "soon", title: "Soon", state: "coming_soon", rewardAmount: 25 },
            { id: "plain", title: "Third", rewardAmount: "10" },
            { id: "no-title" },
            { title: "No id" },
            "ignored",
          ],
        });
      }
      return jsonResponse({
        rewards: [
          {
            title: "Welcome",
            pollenAmount: 10,
            claimedAt: "2026-01-01",
            url: "https://pollinations.ai/rewards/welcome",
          },
          {
            title: "First quest",
            pollenAmount: 5,
            claimedAt: null,
            url: "https://pollinations.ai/rewards/first",
          },
          { title: "Bonus", claimedAt: null },
          { pollenAmount: 99 },
        ],
      });
    }) as typeof fetch;

    const report = await fetchQuestReport(options(fetchImpl));
    expect(seen).toEqual([
      "https://gen.test/account/quests",
      "https://gen.test/account/quests/rewards",
    ]);
    expect(report.errors).toEqual([]);
    expect(report.quests).toHaveLength(5);
    expect(report.rewards).toHaveLength(3);
    expect(formatQuestReport(report)).toBe(
      "Quests: 3 available · 1 completed · 1 coming soon\n" +
        "- Set up profile: 100 pollen · https://pollinations.ai/quests/profile\n" +
        "- Share: 0 pollen\n" +
        "- Third: 10 pollen\n" +
        "Unclaimed rewards: 2 · 5 pollen\n" +
        "- First quest: 5 pollen · https://pollinations.ai/rewards/first\n" +
        "- Bonus: 0 pollen",
    );
  });

  it("truncates a long open list and stays quiet without unclaimed rewards", async () => {
    const quests = Array.from({ length: 11 }, (_, index) => ({
      id: `q${index}`,
      title: `Quest ${index}`,
      state: "available",
      rewardAmount: 1,
    }));
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      return url.endsWith("/account/quests")
        ? jsonResponse({ quests })
        : jsonResponse({
            rewards: [
              { title: "Done", pollenAmount: 1, claimedAt: "2026-01-01" },
            ],
          });
    }) as typeof fetch;

    const text = formatQuestReport(await fetchQuestReport(options(fetchImpl)));
    expect(text).toContain("Quests: 11 available · 0 completed");
    expect(text).toContain("… and 1 more");
    expect(text).not.toContain("Unclaimed rewards");
  });

  it("keeps endpoint failures as notes", async () => {
    const fetchImpl = (async () =>
      jsonResponse({ error: { code: "FORBIDDEN", message: "missing scope" } }, 403)) as typeof fetch;
    const report = await fetchQuestReport(options(fetchImpl));
    expect(report.quests).toEqual([]);
    expect(report.rewards).toEqual([]);
    expect(report.errors).toHaveLength(2);
    const text = formatQuestReport(report);
    expect(text).toContain("Quests: 0 available · 0 completed");
    expect(text).toContain("cannot read account usage");
  });
});

describe("connections report", () => {
  it("lists connected apps and a searched toolkit catalogue", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("/account/integrations")) {
        return jsonResponse({
          data: [
            { id: "1", toolkit: "gmail", name: "Work", alias: null, status: "connected" },
            { id: "2", toolkit: "slack", name: null, alias: "team", status: "" },
            { id: "3" },
            "ignored",
          ],
        });
      }
      return jsonResponse({
        data: [
          { slug: "gmail", name: "Gmail", description: "Mail" },
          { slug: "slack", name: "Slack", description: "" },
          { slug: "broken" },
        ],
      });
    }) as typeof fetch;

    const report = await fetchConnections({ ...options(fetchImpl), search: " mail " });
    expect(seen[1]).toBe("https://gen.test/account/integrations/toolkits?search=mail");
    expect(report.connected).toEqual([
      { id: "1", toolkit: "gmail", name: "Work", status: "connected" },
      { id: "2", toolkit: "slack", alias: "team", status: "unknown" },
    ]);
    expect(report.toolkits).toEqual([
      { slug: "gmail", name: "Gmail", description: "Mail" },
      { slug: "slack", name: "Slack", description: "" },
    ]);
    expect(formatConnections(report)).toBe(
      "Connected apps (2):\n" +
        "- gmail: Work (connected)\n" +
        "- slack: team (unknown)\n" +
        "Connectable toolkits (2):\n" +
        "- gmail: Gmail — Mail\n" +
        "- slack: Slack",
    );
  });

  it("falls back to the toolkit name and explains an empty account", async () => {
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/account/integrations")) {
        return jsonResponse({ data: [{ id: "1", toolkit: "gmail", status: "connected" }] });
      }
      return jsonResponse({ data: [] });
    }) as typeof fetch;
    const report = await fetchConnections(options(fetchImpl));
    expect(formatConnections(report)).toContain("- gmail: gmail (connected)");

    expect(formatConnections({ connected: [], toolkits: [], errors: [] })).toBe(
      "No accounts are connected yet.",
    );
  });

  it("keeps notes when the integration endpoints fail", async () => {
    const cases = [401, 403, 0, 500];
    for (const status of cases) {
      const fetchImpl = (async () => {
        if (status === 0) throw new Error("offline");
        return jsonResponse({ error: { code: "NOPE" } }, status);
      }) as typeof fetch;
      const text = formatConnections(await fetchConnections(options(fetchImpl)));
      expect(text).toContain("Note:");
      expect(text).toContain(
        status === 401
          ? "invalid or expired"
          : status === 403
            ? "integrations scope"
            : status === 0
              ? "Could not reach"
              : "failed (500)",
      );
    }
  });

  it("returns empty lists for malformed payloads", async () => {
    const fetchImpl = (async () => jsonResponse(["not", "an", "object"])) as unknown as typeof fetch;
    const report = await fetchConnections(options(fetchImpl));
    expect(report.connected).toEqual([]);
    expect(report.toolkits).toEqual([]);
  });
});
