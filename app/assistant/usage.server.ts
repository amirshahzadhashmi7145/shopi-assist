/**
 * Keeps what each shop's assistant used, by the day, and adds it up for the
 * home page. Counts and money only: nothing of what was said is here.
 *
 * Every query filters by the shop, which the caller takes from the
 * authenticated request.
 */
import type { PrismaClient } from "@prisma/client";

import type { LlmUsage } from "./llm/provider";
import { costMicros, type TokenRates, type UsageCost } from "./usage";

const DAY_MS = 86_400_000;
const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Adds one reply's tokens, and their cost at today's prices, to the shop's
 * day. With no price known, the tokens are counted and the cost is not.
 *
 * Something the model wrote that is no reply to anyone (a title for a chat in
 * the merchant's list) is paid for all the same: its tokens and cost are
 * added, and it is not counted as a reply (`replies: 0`).
 */
export async function recordUsage(
  db: PrismaClient,
  shop: string,
  usage: LlmUsage,
  rates: TokenRates | null,
  now: Date,
  replies: 0 | 1 = 1,
): Promise<void> {
  const added = {
    replies,
    inputTokens: usage.inputTokens,
    cachedInputTokens: Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens),
    outputTokens: usage.outputTokens,
    costMicros: rates ? costMicros(usage, rates) : 0,
  };
  const day = dayOf(now);
  await db.usageDay.upsert({
    where: { shop_day: { shop, day } },
    create: { shop, day, ...added },
    update: {
      replies: { increment: added.replies },
      inputTokens: { increment: added.inputTokens },
      cachedInputTokens: { increment: added.cachedInputTokens },
      outputTokens: { increment: added.outputTokens },
      costMicros: { increment: added.costMicros },
    },
  });
}

/**
 * What this calendar month (UTC) has cost the shop so far, what it comes to
 * at that pace, and what last month came to.
 */
export async function usageCost(db: PrismaClient, shop: string, now: Date = new Date()): Promise<UsageCost> {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const thisMonth = dayOf(new Date(Date.UTC(year, month, 1)));
  const lastMonth = dayOf(new Date(Date.UTC(year, month - 1, 1)));
  const nextMonth = dayOf(new Date(Date.UTC(year, month + 1, 1)));

  // Days are kept as "2026-12-03", which sorts as dates do.
  const days = await db.usageDay.findMany({
    where: { shop, day: { gte: lastMonth, lt: nextMonth } },
    select: { day: true, replies: true, costMicros: true },
  });
  const current = days.filter((entry) => entry.day >= thisMonth);
  const earlier = days.filter((entry) => entry.day < thisMonth);
  const sum = (entries: typeof days) => entries.reduce((total, entry) => total + entry.costMicros, 0);

  const soFarMicros = sum(current);
  const daysInMonth = Math.round((Date.UTC(year, month + 1, 1) - Date.UTC(year, month, 1)) / DAY_MS);
  // Today counts as a day gone by: early in the month the pace is a guess,
  // and counting the day under way keeps it from running high.
  const daysGone = now.getUTCDate();
  return {
    month: new Date(Date.UTC(year, month, 1)).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" }),
    soFarMicros,
    replies: current.reduce((total, entry) => total + entry.replies, 0),
    projectedMicros: Math.round((soFarMicros / daysGone) * daysInMonth),
    lastMonthMicros: earlier.length ? sum(earlier) : null,
  };
}
