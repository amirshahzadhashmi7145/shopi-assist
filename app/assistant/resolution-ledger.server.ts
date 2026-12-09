/**
 * Writes and reads the resolution ledger (see resolution-ledger.ts for what
 * a verdict is and which chats get one).
 *
 * The verdicts are the model's. They are written on a timer, for chats that
 * have gone quiet, so the ledger fills whether or not a merchant is looking;
 * no page, list or reply waits for one or can fail for want of one. Every
 * query filters by the shop: the timer goes through the shops one at a time,
 * and a page reads only the shop of its authenticated admin session. Only a
 * customer chat is judged: never the merchant's own test chats or the store
 * assistant's. Nothing of a chat or of a verdict is logged.
 *
 * A line is added for each verdict and its words are never changed. When a
 * chat goes on and is judged again, the earlier line is marked as replaced
 * and stays in the ledger.
 */
import type { PrismaClient } from "@prisma/client";

import prisma from "../db.server";
import { getLlmProvider, getLlmStatus } from "./llm/index.server";
import type { LlmProvider } from "./llm/provider";
import { chatChanged } from "./live-hub.server";
import { tokenBudget, type DailyBudget } from "./rate-limit";
import {
  JUDGE_INSTRUCTIONS,
  JUDGE_MIN_MESSAGES,
  JUDGE_QUIET_MS,
  JUDGE_WINDOW_MS,
  isOutcome,
  judgeTranscript,
  needsVerdict,
  readVerdict,
  type ChatFacts,
  type Outcome,
  type OutcomeCounts,
} from "./resolution-ledger";
import { readTokenRates, type TokenRates } from "./usage";
import { recordUsage } from "./usage.server";

/** How long the model is given for one verdict. */
const JUDGE_TIMEOUT_MS = 20_000;
/** How often quiet chats are looked for. */
const SWEEP_EVERY_MS = 10 * 60 * 1000;
/** The most chats judged in one round, for one shop and in all: a backlog is worked off over several. */
const PER_SHOP = 20;
const PER_ROUND = 60;
/** How many of a shop's quiet chats are looked through for ones that are due. */
const LOOKED_THROUGH = 400;
/** An answer that is no verdict is asked for this often, for a chat as it stands, and then left. */
const TRIES = 2;

const failed = (what: string, shop: string, error: unknown) =>
  console.error(
    `[shopi-assist] ${what} shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
  );

const rated = (rating: string | null | undefined): "up" | "down" | null =>
  rating === "up" || rating === "down" ? rating : null;

export interface JudgeDeps {
  provider: LlmProvider | null;
  /** The model that judges, noted on each line. */
  model: string;
  tokenRates: TokenRates | null;
  tokenBudget: DailyBudget;
  /** The day's ceiling on tokens, shared with the chat itself. */
  dailyTokenBudget: number;
  now: () => Date;
}

/**
 * Whether verdicts are written at all here: only with a real model. The
 * offline stand-in answers with the customer's own words, which is no verdict.
 */
export const verdictsAvailable = (): boolean => {
  const status = getLlmStatus();
  return status.ready && status.provider !== "mock";
};

function defaultDeps(): JudgeDeps {
  const budget = Number(process.env.LLM_DAILY_TOKEN_BUDGET);
  const status = getLlmStatus();
  return {
    provider: verdictsAvailable() ? getLlmProvider() : null,
    model: status.model ?? "",
    tokenRates: readTokenRates(status.model),
    tokenBudget,
    dailyTokenBudget: Number.isFinite(budget) && budget > 0 ? budget : 2_000_000,
    now: () => new Date(),
  };
}

/**
 * Replies to customers come first. Verdicts are written only while less
 * than half of the day's tokens are used, so that judging chats can never be
 * what leaves a customer without an answer.
 */
const roomToJudge = (deps: JudgeDeps): boolean =>
  Boolean(deps.provider) && deps.tokenBudget.spent(deps.now()) < deps.dailyTokenBudget / 2;

/** Chats whose answer was no verdict, by chat and length: not asked about again as they stand. */
const noVerdict = new Map<string, number>();

/**
 * Judges one chat of the shop if it is due a verdict, and adds the line.
 * True when a line was written. Throws when the model or the database fails:
 * the caller decides what that stops.
 */
export async function judgeChat(db: PrismaClient, shop: string, id: string, deps: JudgeDeps): Promise<boolean> {
  const chat = await db.conversation.findFirst({
    where: { id, shop, audience: "shopper", isPreview: false },
    select: {
      id: true,
      updatedAt: true,
      rating: true,
      _count: { select: { messages: true } },
      resolutions: {
        where: { superseded: false },
        orderBy: { judgedAt: "desc" },
        take: 1,
        select: { messageCount: true, rating: true },
      },
    },
  });
  if (!chat) return false;
  const messageCount = chat._count.messages;
  const now = deps.now();
  if (!needsVerdict({ messageCount, updatedAt: chat.updatedAt, rating: chat.rating }, chat.resolutions[0], now)) {
    return false;
  }
  const tried = `${chat.id}:${messageCount}:${chat.rating ?? ""}`;
  if ((noVerdict.get(tried) ?? 0) >= TRIES) return false;
  if (!deps.provider || !roomToJudge(deps)) return false;

  const [messages, returns] = await Promise.all([
    db.message.findMany({
      where: { conversationId: chat.id, conversation: { shop } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { role: true, content: true },
    }),
    db.chatReturn.count({ where: { shop, conversationId: chat.id } }),
  ]);
  // A chat is a question and an answer: one the assistant never answered has not come out any way.
  if (!messages.some((message) => message.role === "user") || !messages.some((message) => message.role !== "user")) {
    return false;
  }
  const facts: ChatFacts = { rating: rated(chat.rating), returnSent: returns > 0 };

  const response = await deps.provider.complete({
    messages: [
      { role: "system", content: JUDGE_INSTRUCTIONS },
      { role: "user", content: judgeTranscript(messages, facts) },
    ],
    tools: [],
    signal: AbortSignal.timeout(JUDGE_TIMEOUT_MS),
  });
  const judgedAt = deps.now();
  if (response.usage) {
    deps.tokenBudget.add(response.usage.inputTokens + response.usage.outputTokens, judgedAt);
    // Paid for like a reply, and counted as none.
    await recordUsage(db, shop, response.usage, deps.tokenRates, judgedAt, 0).catch((error: unknown) =>
      failed("could not record usage for a verdict", shop, error),
    );
  }
  const verdict = readVerdict(response.content);
  if (!verdict) {
    noVerdict.set(tried, (noVerdict.get(tried) ?? 0) + 1);
    return false;
  }
  noVerdict.delete(tried);
  // The earlier line stays as it was written, marked as replaced, and the new one is added.
  await db.$transaction([
    db.resolutionEntry.updateMany({
      where: { shop, conversationId: chat.id, superseded: false },
      data: { superseded: true },
    }),
    db.resolutionEntry.create({
      data: {
        shop,
        conversationId: chat.id,
        outcome: verdict.outcome,
        reason: verdict.reason,
        messageCount,
        rating: facts.rating,
        returnSent: facts.returnSent,
        model: deps.model.slice(0, 80),
        judgedAt,
      },
    }),
  ]);
  // The Conversations list shows the verdict: a page that is listening reads it now.
  chatChanged(shop, chat.id);
  return true;
}

/** The shop's quiet chats that are due a verdict, the latest first. */
async function dueChats(db: PrismaClient, shop: string, now: Date, most: number): Promise<string[]> {
  const quiet = await db.conversation.findMany({
    where: {
      shop,
      audience: "shopper",
      isPreview: false,
      updatedAt: {
        lte: new Date(now.getTime() - JUDGE_QUIET_MS),
        gte: new Date(now.getTime() - JUDGE_WINDOW_MS),
      },
    },
    orderBy: { updatedAt: "desc" },
    take: LOOKED_THROUGH,
    select: {
      id: true,
      updatedAt: true,
      rating: true,
      _count: { select: { messages: true } },
      resolutions: {
        where: { superseded: false },
        orderBy: { judgedAt: "desc" },
        take: 1,
        select: { messageCount: true, rating: true },
      },
    },
  });
  return quiet
    .filter(
      (chat) =>
        chat._count.messages >= JUDGE_MIN_MESSAGES &&
        needsVerdict(
          { messageCount: chat._count.messages, updatedAt: chat.updatedAt, rating: chat.rating },
          chat.resolutions[0],
          now,
        ) &&
        (noVerdict.get(`${chat.id}:${chat._count.messages}:${chat.rating ?? ""}`) ?? 0) < TRIES,
    )
    .slice(0, most)
    .map((chat) => chat.id);
}

/**
 * One round: judges the chats that have gone quiet, shop by shop, a bounded
 * number of them, and gives how many lines were written. Never throws. A
 * shop whose chats cannot be judged just now (the model out of reach, the
 * table not there yet) is left for the next round.
 */
export async function judgeQuietChats(db: PrismaClient, deps: JudgeDeps = defaultDeps()): Promise<number> {
  let written = 0;
  try {
    if (!roomToJudge(deps)) return 0;
    const shops = await db.conversation.findMany({
      where: { audience: "shopper", isPreview: false },
      distinct: ["shop"],
      select: { shop: true },
    });
    let left = PER_ROUND;
    for (const { shop } of shops) {
      if (left <= 0) break;
      try {
        const due = await dueChats(db, shop, deps.now(), Math.min(PER_SHOP, left));
        for (const id of due) {
          if (!roomToJudge(deps)) return written;
          left -= 1;
          if (await judgeChat(db, shop, id, deps)) written += 1;
        }
      } catch (error) {
        failed("could not judge chats", shop, error);
      }
    }
  } catch (error) {
    failed("could not look for chats to judge", "all", error);
  }
  return written;
}

declare global {
  // eslint-disable-next-line no-var
  var shopiAssistResolutionSweeper: ReturnType<typeof setInterval> | undefined;
  // eslint-disable-next-line no-var
  var shopiAssistResolutionRound: Promise<number> | undefined;
}

/**
 * Starts the job that judges quiet chats every few minutes. On a timer, not
 * when a page is opened, so the ledger is filled for a shop nobody is
 * looking at. One round at a time; safe to call repeatedly.
 */
export function startResolutionSweeper(db: PrismaClient = prisma): void {
  if (globalThis.shopiAssistResolutionSweeper) return;
  const round = () => {
    if (globalThis.shopiAssistResolutionRound) return;
    globalThis.shopiAssistResolutionRound = judgeQuietChats(db).finally(() => {
      globalThis.shopiAssistResolutionRound = undefined;
    });
  };
  globalThis.shopiAssistResolutionSweeper = setInterval(round, SWEEP_EVERY_MS);
  // Do not keep the process alive just for housekeeping.
  globalThis.shopiAssistResolutionSweeper.unref?.();
  round();
}

/** A chat's verdict as a page shows it. */
export interface Verdict {
  outcome: Outcome;
  reason: string;
  /** When it was judged, as an ISO date. */
  judgedAt: string;
}

/** The verdict that stands for each of these chats of the shop. Never throws: a chat without one is simply not there. */
export async function readVerdicts(
  db: PrismaClient,
  shop: string,
  ids: readonly string[],
): Promise<Map<string, Verdict>> {
  const found = new Map<string, Verdict>();
  if (ids.length === 0) return found;
  try {
    const lines = await db.resolutionEntry.findMany({
      where: { shop, conversationId: { in: [...ids] }, superseded: false },
      orderBy: { judgedAt: "asc" },
      select: { conversationId: true, outcome: true, reason: true, judgedAt: true },
    });
    // Latest last, so that it is the one kept.
    for (const line of lines) {
      if (!isOutcome(line.outcome)) continue;
      found.set(line.conversationId, {
        outcome: line.outcome,
        reason: line.reason,
        judgedAt: line.judgedAt.toISOString(),
      });
    }
  } catch (error) {
    failed("could not read verdicts", shop, error);
  }
  return found;
}

/** One line of the ledger, as the open chat shows it. */
export interface LedgerLine extends Verdict {
  /** How long the chat was when it was judged. */
  messageCount: number;
  /** A later line replaced this one. */
  superseded: boolean;
}

/** Every line the ledger holds for one chat of the shop, the latest first. Never throws. */
export async function readLedger(db: PrismaClient, shop: string, conversationId: string): Promise<LedgerLine[]> {
  try {
    const lines = await db.resolutionEntry.findMany({
      where: { shop, conversationId },
      orderBy: { judgedAt: "desc" },
      take: 20,
      select: { outcome: true, reason: true, judgedAt: true, messageCount: true, superseded: true },
    });
    return lines.flatMap((line) =>
      isOutcome(line.outcome)
        ? [
            {
              outcome: line.outcome,
              reason: line.reason,
              judgedAt: line.judgedAt.toISOString(),
              messageCount: line.messageCount,
              superseded: line.superseded,
            },
          ]
        : [],
    );
  } catch (error) {
    failed("could not read the ledger of a chat", shop, error);
    return [];
  }
}

/**
 * How the shop's customer chats started since then came out, by the verdict
 * that stands for each. Null when it cannot be read: the page then shows no
 * figure, never a nought.
 */
export async function outcomeCounts(db: PrismaClient, shop: string, since: Date): Promise<OutcomeCounts | null> {
  try {
    const groups = await db.resolutionEntry.groupBy({
      by: ["outcome"],
      where: {
        shop,
        superseded: false,
        conversation: { shop, audience: "shopper", isPreview: false, createdAt: { gte: since } },
      },
      _count: { _all: true },
    });
    const of = (outcome: Outcome) => groups.find((group) => group.outcome === outcome)?._count._all ?? 0;
    return { resolved: of("resolved"), unresolved: of("unresolved"), none: of("none") };
  } catch (error) {
    failed("could not count verdicts", shop, error);
    return null;
  }
}
