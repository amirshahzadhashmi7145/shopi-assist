// @vitest-environment jsdom
import type { PrismaClient } from "@prisma/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { handleChatTurn } from "../app/assistant/chat.server";
import { DailyBudget, RateLimiter } from "../app/assistant/rate-limit";
import { saveSettings } from "../app/assistant/settings.server";
import { deleteShopData } from "../app/assistant/store.server";
import {
  addUsage,
  costMicros,
  formatUsd,
  formatUsdFine,
  readTokenRates,
  type TokenRates,
  type UsageCost,
} from "../app/assistant/usage";
import { recordUsage, usageCost } from "../app/assistant/usage.server";
import { ChatAnalyticsSection } from "../app/components/ChatAnalytics";
import { createTestDb } from "./helpers/db";
import { fakeGraphql, scriptedProvider, text } from "./helpers/fakes";

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";
/** The list price of the model the app runs on, with no markup. */
const RATES: TokenRates = { input: 2.5, cachedInput: 1.25, output: 10, markup: 1 };

describe("what tokens cost", () => {
  it("prices fresh input, cached input and output each at its own rate", () => {
    // A million of each: 2.50 + 10.00 dollars.
    expect(costMicros({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, RATES)).toBe(12_500_000);
    // 4,000 sent, of which 3,000 at the cached price, and 200 written back.
    expect(costMicros({ inputTokens: 4000, cachedInputTokens: 3000, outputTokens: 200 }, RATES)).toBe(
      1000 * 2.5 + 3000 * 1.25 + 200 * 10,
    );
    // Never more cached than was sent.
    expect(costMicros({ inputTokens: 100, cachedInputTokens: 900, outputTokens: 0 }, RATES)).toBe(125);
  });

  it("puts the operator's markup on top", () => {
    const usage = { inputTokens: 4000, cachedInputTokens: 3000, outputTokens: 200 };
    expect(costMicros(usage, { ...RATES, markup: 2 })).toBe(2 * costMicros(usage, RATES));
    expect(costMicros(usage, { ...RATES, markup: 1.5 })).toBe(12_375);
  });

  it("knows the list price of the model it runs on, and takes other prices from the environment", () => {
    expect(readTokenRates("gpt-4o", {})).toEqual(RATES);
    // The model the app runs on unless told otherwise.
    expect(readTokenRates("gpt-6-luna", {})).toEqual({ input: 0.1, cachedInput: 0.01, output: 0.5, markup: 1 });
    // A model with no known price: nothing is made up.
    expect(readTokenRates("some-new-model", {})).toBeNull();
    expect(readTokenRates("mock", {})).toBeNull();
    expect(
      readTokenRates("some-new-model", { LLM_PRICE_INPUT_USD: "1", LLM_PRICE_OUTPUT_USD: "4" }),
    ).toEqual({ input: 1, cachedInput: 1, output: 4, markup: 1 });
    expect(
      readTokenRates("gpt-4o", {
        LLM_PRICE_INPUT_USD: "3",
        LLM_PRICE_CACHED_INPUT_USD: "0.3",
        LLM_PRICE_OUTPUT_USD: "15",
        LLM_PRICE_MARKUP: "1.2",
      }),
    ).toEqual({ input: 3, cachedInput: 0.3, output: 15, markup: 1.2 });
    // Only the markup set: the list price, marked up. Nonsense is ignored.
    expect(readTokenRates("gpt-4o", { LLM_PRICE_MARKUP: "3" })).toEqual({ ...RATES, markup: 3 });
    expect(readTokenRates("gpt-4o", { LLM_PRICE_MARKUP: "lots", LLM_PRICE_INPUT_USD: "-1" })).toEqual(RATES);
  });

  it("adds counts of tokens together", () => {
    const total = { inputTokens: 10, outputTokens: 1 };
    addUsage(total, { inputTokens: 5, outputTokens: 2, cachedInputTokens: 4 });
    addUsage(total, undefined);
    expect(total).toEqual({ inputTokens: 15, outputTokens: 3, cachedInputTokens: 4 });
  });

  it("writes money as dollars and cents, and never shows a real cost as nothing", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(12_400_000)).toBe("$12.40");
    expect(formatUsd(1_234_567_000)).toBe("$1234.57");
    expect(formatUsd(4000)).toBe("under $0.01");
    expect(formatUsdFine(4200)).toBe("$0.004");
    expect(formatUsdFine(250_000)).toBe("$0.25");
    expect(formatUsdFine(12)).toBe("under $0.001");
  });
});

describe("a shop's record of what it used", () => {
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  beforeAll(async () => {
    ({ db, cleanup } = await createTestDb());
  });
  afterAll(async () => {
    await cleanup();
  });
  beforeEach(async () => {
    await db.usageDay.deleteMany();
    await db.conversation.deleteMany();
    await db.shopSettings.deleteMany();
  });

  const at = (day: string) => new Date(`${day}T12:00:00Z`);
  const reply = { inputTokens: 4000, cachedInputTokens: 3000, outputTokens: 200 }; // 8,250 micros

  it("adds each reply to its day, for its own shop only", async () => {
    await recordUsage(db, SHOP_A, reply, RATES, at("2026-12-03"));
    await recordUsage(db, SHOP_A, reply, RATES, at("2026-12-03"));
    await recordUsage(db, SHOP_A, reply, RATES, at("2026-12-04"));
    await recordUsage(db, SHOP_B, reply, RATES, at("2026-12-03"));

    expect(await db.usageDay.findMany({ where: { shop: SHOP_A }, orderBy: { day: "asc" } })).toEqual([
      { shop: SHOP_A, day: "2026-12-03", replies: 2, inputTokens: 8000, cachedInputTokens: 6000, outputTokens: 400, costMicros: 16_500 },
      { shop: SHOP_A, day: "2026-12-04", replies: 1, inputTokens: 4000, cachedInputTokens: 3000, outputTokens: 200, costMicros: 8250 },
    ]);
    expect((await usageCost(db, SHOP_B, at("2026-12-04"))).soFarMicros).toBe(8250);
    expect((await usageCost(db, "new-shop.myshopify.com", at("2026-12-04"))).soFarMicros).toBe(0);
  });

  it("counts the tokens and no cost when the price is not known", async () => {
    await recordUsage(db, SHOP_A, reply, null, at("2026-12-03"));
    expect(await db.usageDay.findMany({ where: { shop: SHOP_A } })).toMatchObject([
      { replies: 1, inputTokens: 4000, costMicros: 0 },
    ]);
  });

  it("gives this month so far, what it comes to at that pace, and last month whole", async () => {
    // November: two days. December: the 1st and the 10th.
    await recordUsage(db, SHOP_A, { inputTokens: 0, outputTokens: 100_000 }, RATES, at("2026-11-02")); // $1
    await recordUsage(db, SHOP_A, { inputTokens: 0, outputTokens: 300_000 }, RATES, at("2026-11-30")); // $3
    await recordUsage(db, SHOP_A, { inputTokens: 0, outputTokens: 200_000 }, RATES, at("2026-12-01")); // $2
    await recordUsage(db, SHOP_A, { inputTokens: 0, outputTokens: 300_000 }, RATES, at("2026-12-10")); // $3
    // Another month altogether is in neither.
    await recordUsage(db, SHOP_A, { inputTokens: 0, outputTokens: 900_000 }, RATES, at("2026-10-31"));

    expect(await usageCost(db, SHOP_A, at("2026-12-10"))).toEqual({
      month: "December",
      soFarMicros: 5_000_000,
      replies: 2,
      // $5 in ten days of a month of thirty-one.
      projectedMicros: 15_500_000,
      lastMonthMicros: 4_000_000,
    });
    // Nothing recorded last month: said as such, not as zero dollars.
    expect((await usageCost(db, SHOP_A, at("2027-02-05"))).lastMonthMicros).toBeNull();
    // January looks back to December across the year's end.
    expect(await usageCost(db, SHOP_A, at("2027-01-01"))).toMatchObject({
      month: "January",
      soFarMicros: 0,
      projectedMicros: 0,
      lastMonthMicros: 5_000_000,
    });
  });

  it("is written by a chat turn, at the price in force, and never holds one up", async () => {
    await saveSettings(SHOP_A, { enabled: true }, db);
    const ask = (deps: Partial<Parameters<typeof handleChatTurn>[1]> = {}) =>
      handleChatTurn(
        { shop: SHOP_A, audience: "shopper", visitorId: "visitor-0001", message: "hello", storefront: fakeGraphql({}) },
        {
          db,
          provider: scriptedProvider([{ ...text("Hi!"), usage: reply }]),
          rateLimiter: new RateLimiter(),
          tokenBudget: new DailyBudget(),
          tokenRates: RATES,
          now: () => at("2026-12-03"),
          ...deps,
        },
      );
    await ask();
    await ask({ tokenRates: { ...RATES, markup: 2 } });
    expect(await db.usageDay.findMany({ where: { shop: SHOP_A } })).toEqual([
      { shop: SHOP_A, day: "2026-12-03", replies: 2, inputTokens: 8000, cachedInputTokens: 6000, outputTokens: 400, costMicros: 8250 + 16_500 },
    ]);

    // Every step of a turn carries the same name for the provider's cache:
    // the shop's, hashed, and the audience. Another shop's is another name.
    const provider = scriptedProvider([{ ...text("Hi!"), usage: reply }]);
    await ask({ provider });
    const key = provider.requests[0].cacheKey!;
    expect(key).toMatch(/^shopi-[0-9a-f]{16}-shopper$/);
    expect(key).not.toContain("shop-a");
    await saveSettings(SHOP_B, { enabled: true }, db);
    const other = scriptedProvider([text("Hi!")]);
    await handleChatTurn(
      { shop: SHOP_B, audience: "shopper", visitorId: "visitor-0002", message: "hello", storefront: fakeGraphql({}) },
      { db, provider: other, rateLimiter: new RateLimiter(), tokenBudget: new DailyBudget(), tokenRates: null },
    );
    expect(other.requests[0].cacheKey).not.toBe(key);

    // A record that cannot be written does not cost the shopper their answer.
    const broken = new Proxy(db, {
      get: (target, key) =>
        key === "usageDay"
          ? { upsert: async () => Promise.reject(new Error("no such table")) }
          : Reflect.get(target, key),
    }) as PrismaClient;
    expect((await ask({ db: broken })).reply).toBe("Hi!");
  });

  it("goes with the rest of the shop's data when the shop's data is deleted", async () => {
    await recordUsage(db, SHOP_A, reply, RATES, at("2026-12-03"));
    await recordUsage(db, SHOP_B, reply, RATES, at("2026-12-03"));
    await deleteShopData(db, SHOP_A);
    expect(await db.usageDay.count({ where: { shop: SHOP_A } })).toBe(0);
    expect(await db.usageDay.count({ where: { shop: SHOP_B } })).toBe(1);
  });
});

describe("the cost on the home page", () => {
  const ANALYTICS = {
    conversations: { last7: 3, last30: 12 },
    shopperMessages: 40,
    signedIn: 2,
    ratings: { up: 1, down: 0 },
    lengths: { one: 4, few: 6, many: 2 },
    perDay: Array.from({ length: 7 }, (_, index) => ({ date: `2026-12-0${index + 1}`, count: index })),
  };
  const draw = (cost?: UsageCost | null, outcomes?: { resolved: number; unresolved: number; none: number } | null) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(<ChatAnalyticsSection analytics={ANALYTICS} cost={cost} outcomes={outcomes} retentionDays={30} />),
    );
    const words = host.textContent ?? "";
    act(() => root.unmount());
    host.remove();
    return words;
  };

  it("shows this month's cost in dollars, what a reply costs and what the month comes to", () => {
    const words = draw({
      month: "December",
      soFarMicros: 5_000_000,
      replies: 400,
      projectedMicros: 15_500_000,
      lastMonthMicros: 4_000_000,
    });
    expect(words).toContain("Cost this month (USD)$5.00400 replies, about $0.013 each");
    expect(words).toContain("Estimated for December (USD)$15.50Last month: $4.00");
  });

  it("says a reply costs under a tenth of a cent in plain words", () => {
    const words = draw({
      month: "December",
      soFarMicros: 21_000,
      replies: 111,
      projectedMicros: 100_000,
      lastMonthMicros: 0,
    });
    expect(words).toContain("111 replies, under $0.001 each");
    expect(words).not.toContain("about under");
  });

  it("says so when there is nothing yet, and when there was no last month", () => {
    const words = draw({ month: "December", soFarMicros: 0, replies: 0, projectedMicros: 0, lastMonthMicros: null });
    expect(words).toContain("Cost this month (USD)$0.00No replies yet this month");
    expect(words).toContain("Estimated for December (USD)$0.00At this month's pace so far");
  });

  it("says how many chats were resolved, of those in which something was asked, and whose verdict that is", () => {
    // 6 of the 8 chats that asked for something; the 2 greetings are left out of the share.
    const words = draw(null, { resolved: 6, unresolved: 2, none: 2 });
    expect(words).toContain("Resolved, last 30 days");
    expect(words).toContain("75%");
    // 12 chats in the 30 days, 10 judged.
    expect(words).toContain("Judged by AI. 2 not judged yet.");
    expect(draw(null, { resolved: 6, unresolved: 4, none: 2 })).toContain("Judged by AI.");
    expect(draw(null, { resolved: 6, unresolved: 4, none: 2 })).not.toContain("not judged yet");
    // Nothing judged yet is said so, not drawn as nought.
    const none = draw(null, { resolved: 0, unresolved: 0, none: 0 });
    expect(none).toContain("No chat has been judged yet.");
    // Where the ledger could not be read, the page has no such ring and is none the worse.
    for (const missing of [null, undefined]) {
      const without = draw(null, missing);
      expect(without).not.toContain("Resolved, last 30 days");
      expect(without).not.toContain("Judged by AI");
      expect(without).toContain("How the chat is doing");
    }
  });

  it("has room at the end of its heading line for what is waiting on the merchant", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(<ChatAnalyticsSection analytics={ANALYTICS} retentionDays={30} notice={<b>Return requests waiting</b>} />),
    );
    const heading = host.querySelector("s-heading")!;
    expect(heading.textContent).toBe("How the chat is doing");
    // On the heading's own line, so it takes no height of its own.
    expect(heading.parentElement!.textContent).toBe("How the chat is doingReturn requests waiting");
    act(() => root.unmount());
    host.remove();
    expect(draw()).toContain("How the chat is doing");
  });

  it("says whose messages the messages-per-chat chart counts", () => {
    // The customer's own, not the assistant's replies: a chart headed "Messages per chat" was read as both.
    expect(draw()).toContain("Customer messages per chat, 30 days");
    expect(draw()).not.toContain("Messages per chat, last 30 days");
  });

  it("shows no cost at all when the price of an answer is not known", () => {
    expect(draw(null)).not.toMatch(/Cost|USD/);
    expect(draw()).not.toMatch(/Cost|USD/);
  });
});
