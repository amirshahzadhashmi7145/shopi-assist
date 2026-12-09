/**
 * Reads and writes the titles of a shop's customer chats (see
 * conversation-titles.ts for what a title is and which chats get one). A
 * title is written when the chat's first answer has been given (`titleChat`,
 * called by the chat itself and never waited for) and, for a chat that has
 * none by then, when the merchant's list of chats asks for it.
 *
 * Every query filters by the shop, which the caller takes from the
 * authenticated admin session, and only a customer chat of that shop is ever
 * titled: never the merchant's own test chats or the store assistant's.
 *
 * A title is an extra, so nothing here can fail a page: a title that cannot
 * be read or written is simply not there, and the list shows the first
 * message instead. Nothing of a chat or of a title is logged.
 */
import type { PrismaClient } from "@prisma/client";

import {
  NO_TITLE_YET,
  TITLES_PER_REQUEST,
  TITLE_INSTRUCTIONS,
  TITLE_MESSAGES,
  cleanTitle,
  isConversationId,
  needsTitle,
  saysNothingToTitle,
  titleTranscript,
} from "./conversation-titles";
import { getLlmProvider, getLlmStatus } from "./llm/index.server";
import type { LlmProvider } from "./llm/provider";
import { tokenBudget, type DailyBudget } from "./rate-limit";
import { readTokenRates, type TokenRates } from "./usage";
import { recordUsage } from "./usage.server";

/** How long the model is given for one title. */
const TITLE_TIMEOUT_MS = 20_000;

const failed = (what: string, shop: string, error: unknown) =>
  console.error(
    `[shopi-assist] ${what} shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
  );

/**
 * Whether titles are written at all here: only with a real model. The offline
 * stand-in answers with the customer's own words, which is no title.
 */
export const titlesAvailable = (): boolean => {
  const status = getLlmStatus();
  return status.ready && status.provider !== "mock";
};

/** The titles on record for these chats of the shop: for each, its words and the chat's length when written. */
export async function readTitles(
  db: PrismaClient,
  shop: string,
  ids: readonly string[],
): Promise<Map<string, { title: string; messageCount: number }>> {
  const found = new Map<string, { title: string; messageCount: number }>();
  if (ids.length === 0) return found;
  try {
    const rows = await db.conversationTitle.findMany({
      where: { shop, conversationId: { in: [...ids] } },
      select: { conversationId: true, title: true, messageCount: true },
    });
    for (const row of rows) found.set(row.conversationId, { title: row.title, messageCount: row.messageCount });
  } catch (error) {
    failed("could not read conversation titles", shop, error);
  }
  return found;
}

export interface TitleDeps {
  provider: LlmProvider | null;
  tokenRates: TokenRates | null;
  tokenBudget: DailyBudget;
  /** The day's ceiling on tokens, shared with the chat itself. */
  dailyTokenBudget: number;
  now: () => Date;
}

function defaultDeps(): TitleDeps {
  const budget = Number(process.env.LLM_DAILY_TOKEN_BUDGET);
  return {
    provider: titlesAvailable() ? getLlmProvider() : null,
    tokenRates: readTokenRates(getLlmStatus().model),
    tokenBudget,
    dailyTokenBudget: Number.isFinite(budget) && budget > 0 ? budget : 2_000_000,
    now: () => new Date(),
  };
}

/** Titles being written now, by chat, so two looks at the list do not pay for the same one twice. */
const underWay = new Map<string, Promise<string | null>>();

/** Writes one chat's title if it is due one, and gives the title it has afterwards (null: none). */
async function titleOne(db: PrismaClient, shop: string, id: string, deps: TitleDeps): Promise<string | null> {
  const chat = await db.conversation.findFirst({
    where: { id, shop, audience: "shopper", isPreview: false },
    select: {
      id: true,
      _count: { select: { messages: true } },
      title: { select: { title: true, messageCount: true } },
    },
  });
  if (!chat) return null;
  const had = chat.title?.title || null;
  const messageCount = chat._count.messages;
  if (!needsTitle({ messageCount }, chat.title)) return had;
  // Replies to customers come first: with the day's tokens used up, no title is written.
  if (!deps.provider || deps.tokenBudget.spent(deps.now()) >= deps.dailyTokenBudget) return had;

  const messages = await db.message.findMany({
    where: { conversationId: chat.id, conversation: { shop } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    // How the chat starts, and no more of it: that is what it is titled from.
    take: TITLE_MESSAGES,
    select: { role: true, content: true },
  });
  const response = await deps.provider.complete({
    messages: [
      { role: "system", content: TITLE_INSTRUCTIONS },
      { role: "user", content: titleTranscript(messages) },
    ],
    tools: [],
    signal: AbortSignal.timeout(TITLE_TIMEOUT_MS),
  });
  const now = deps.now();
  if (response.usage) {
    deps.tokenBudget.add(response.usage.inputTokens + response.usage.outputTokens, now);
    // Paid for like a reply, and counted as none.
    await recordUsage(db, shop, response.usage, deps.tokenRates, now, 0).catch((error: unknown) =>
      failed("could not record usage for a conversation title", shop, error),
    );
  }
  // Nothing asked in it yet (a greeting): noted, so that the chat is asked about
  // again only once more has been said, and not at every look at the list.
  const nothingYet = saysNothingToTitle(response.content);
  const title = nothingYet ? NO_TITLE_YET : cleanTitle(response.content);
  // An answer that is no title: the chat is asked about again another time.
  if (title === null) return had;
  await db.conversationTitle.upsert({
    where: { conversationId: chat.id },
    create: { conversationId: chat.id, shop, title, messageCount },
    update: { title, messageCount, writtenAt: now },
  });
  return title || null;
}

/**
 * Writes the titles that are due among these chats of the shop, and gives
 * every title they have afterwards, by chat. Ids that are not ids, another
 * shop's chats and chats that need none are passed over; more than a few at
 * once are left for the next request. Never throws.
 */
export async function writeTitles(
  db: PrismaClient,
  shop: string,
  ids: readonly unknown[],
  deps: TitleDeps = defaultDeps(),
): Promise<Record<string, string>> {
  const wanted = [...new Set(ids.filter(isConversationId))].slice(0, TITLES_PER_REQUEST);
  const titles: Record<string, string> = {};
  await Promise.all(
    wanted.map(async (id) => {
      const key = `${shop}\n${id}`;
      let writing = underWay.get(key);
      if (!writing) {
        writing = titleOne(db, shop, id, deps)
          .catch((error: unknown) => {
            failed("could not write a conversation title", shop, error);
            return null;
          })
          .finally(() => underWay.delete(key));
        underWay.set(key, writing);
      }
      const title = await writing;
      if (title) titles[id] = title;
    }),
  );
  return titles;
}

/**
 * Titles a chat that has just been answered, if it is due a title. Called by
 * the chat once the reply is on its way, and never waited for: a reply is
 * never held up or lost for a title. Never throws.
 */
export function titleChat(db: PrismaClient, shop: string, id: string): void {
  try {
    void writeTitles(db, shop, [id]).catch((error: unknown) => failed("could not write a conversation title", shop, error));
  } catch (error) {
    failed("could not write a conversation title", shop, error);
  }
}
