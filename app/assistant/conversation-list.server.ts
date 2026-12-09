/**
 * The Conversations page's two reads: the shop's customer chats, narrowed by
 * what the merchant picked, and one chat in full.
 *
 * Both filter by the shop, which the caller takes from the authenticated
 * admin session, and leave out the merchant's own test chats. What is looked
 * for is never logged.
 */
import type { Prisma, PrismaClient } from "@prisma/client";

import { WHEN_HOURS, type ConversationFilters } from "./conversation-filters";
import { needsTitle } from "./conversation-titles";
import { readTitles, titlesAvailable } from "./conversation-titles.server";
import type { Outcome } from "./resolution-ledger";
import { STAFF_ROLE, speakerOf, type Speaker, type ThreadMessage } from "./staff-replies";
import { staffJoinedAmong } from "./staff-replies.server";
import { readLedger, readVerdicts, type LedgerLine } from "./resolution-ledger.server";
import { excerpt, searchPattern } from "./text-search";

const HOUR_MS = 3_600_000;
const lastPart = (gid: string) => gid.split("/").pop() ?? "";

export interface ConversationSummary {
  id: string;
  startedAt: string;
  updatedAt: string;
  signedIn: boolean;
  rating: "up" | "down" | null;
  messageCount: number;
  firstMessage: string;
  /**
   * A few words on what the chat was about, written by the model. Empty where
   * it has none: the list then shows the first message.
   */
  title: string;
  /** A title is due: the page asks for it once the list is drawn. */
  titleDue: boolean;
  /** The orders that came up and were proved to be the customer's: "#1005". */
  orders: string[];
  /** The return requests sent from the chat, by Shopify's name for each: "#1005-R1". */
  returns: string[];
  /** How the chat came out, as the model judged it once it had gone quiet. Null: not judged (yet). */
  outcome: Outcome | null;
  /** Why, in a few of the model's words. */
  outcomeReason: string;
  /** A person at the store has written in the chat: the assistant no longer replies in it. */
  staff: boolean;
  /** While searching: the first place the words were said, and by whom. */
  match?: { from: Speaker; text: string };
}

/** The most messages looked through for one search. */
const SEARCH_LIMIT = 5000;

/**
 * The chats in which the phrase was said, each with the first place it was.
 * The database narrows to messages holding every word; the phrase itself is
 * then looked for in each message as it is read on the page, since the
 * assistant's answers are stored with formatting marks nobody searches for.
 */
async function chatsSaying(
  db: PrismaClient,
  base: Prisma.ConversationWhereInput,
  phrase: string,
): Promise<Map<string, NonNullable<ConversationSummary["match"]>>> {
  const found = new Map<string, NonNullable<ConversationSummary["match"]>>();
  const pattern = searchPattern(phrase);
  if (!pattern) return found;
  const said = await db.message.findMany({
    where: {
      conversation: base,
      AND: phrase.split(" ").map((word) => ({ content: { contains: word } })),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: SEARCH_LIMIT,
    select: { conversationId: true, role: true, content: true },
  });
  for (const message of said) {
    if (found.has(message.conversationId)) continue;
    const text = excerpt(message.role, message.content, pattern);
    if (text) found.set(message.conversationId, { from: speakerOf(message.role), text });
  }
  return found;
}

export interface ConversationList {
  rows: ConversationSummary[];
  /** How many chats fit the filters, listed or not. */
  matching: number;
  /** How many customer chats are on record at all. */
  total: number;
}

const rated = (rating: string | null): "up" | "down" | null =>
  rating === "up" || rating === "down" ? rating : null;

export async function findConversations(
  db: PrismaClient,
  shop: string,
  filters: ConversationFilters,
  now: Date = new Date(),
): Promise<ConversationList> {
  const base: Prisma.ConversationWhereInput = { shop, audience: "shopper", isPreview: false };
  const saying = filters.q ? await chatsSaying(db, base, filters.q) : null;
  // A return request names its chat without being tied to it in the database
  // (it outlives the chat), so the chats that sent one are read first.
  const returned = filters.returns === "all" ? null : await chatsWithReturn(db, shop);
  const where: Prisma.ConversationWhereInput = {
    ...base,
    ...(filters.rating === "none" ? { rating: null } : {}),
    ...(filters.rating === "up" || filters.rating === "down" ? { rating: filters.rating } : {}),
    ...(filters.customer === "signed_in" ? { customerId: { not: null } } : {}),
    ...(filters.customer === "guest" ? { customerId: null } : {}),
    ...(filters.when !== "all"
      ? { updatedAt: { gte: new Date(now.getTime() - WHEN_HOURS[filters.when] * HOUR_MS) } }
      : {}),
    ...(filters.order === "with_order" ? { orders: { some: {} } } : {}),
    // By the verdict that stands for the chat: an earlier one that was replaced does not count.
    ...(filters.outcome === "resolved" || filters.outcome === "unresolved" || filters.outcome === "none"
      ? { resolutions: { some: { shop, superseded: false, outcome: filters.outcome } } }
      : {}),
    ...(filters.outcome === "unjudged" ? { resolutions: { none: { shop, superseded: false } } } : {}),
    // A person at the store wrote in the chat, or nobody did.
    ...(filters.staff === "replied" ? { messages: { some: { role: STAFF_ROLE } } } : {}),
    ...(filters.staff === "assistant" ? { messages: { none: { role: STAFF_ROLE } } } : {}),
    // Each of these names chats by id, and a chat has to pass every one of them.
    AND: [
      ...(saying ? [{ id: { in: [...saying.keys()] } }] : []),
      ...(returned && filters.returns === "requested" ? [{ id: { in: returned } }] : []),
      ...(returned && filters.returns === "none" ? [{ id: { notIn: returned } }] : []),
    ],
  };

  const [found, matching, total] = await Promise.all([
    db.conversation.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      take: filters.show,
      select: {
        id: true,
        createdAt: true,
        updatedAt: true,
        customerId: true,
        rating: true,
        _count: { select: { messages: true } },
        messages: {
          where: { role: "user" },
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { content: true },
        },
        orders: { orderBy: { createdAt: "asc" }, select: { orderName: true } },
      },
    }),
    db.conversation.count({ where }),
    db.conversation.count({ where: base }),
  ]);

  // Read apart from the chats, and never a reason to fail the list.
  const titles = await readTitles(
    db,
    shop,
    found.map((row) => row.id),
  );
  const canTitle = titlesAvailable();
  const verdicts = await readVerdicts(
    db,
    shop,
    found.map((row) => row.id),
  );
  const returns = await readReturnsSent(
    db,
    shop,
    found.map((row) => row.id),
  );
  const staff = await staffJoinedAmong(
    db,
    shop,
    found.map((row) => row.id),
  );

  return {
    rows: found.map((row) => ({
      id: row.id,
      startedAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      signedIn: Boolean(row.customerId),
      rating: rated(row.rating),
      messageCount: row._count.messages,
      firstMessage: row.messages[0]?.content ?? "",
      title: titles.get(row.id)?.title ?? "",
      titleDue:
        canTitle &&
        needsTitle({ messageCount: row._count.messages }, titles.get(row.id)),
      orders: row.orders.map((order) => order.orderName),
      returns: (returns.get(row.id) ?? []).map((sent) => sent.name),
      outcome: verdicts.get(row.id)?.outcome ?? null,
      outcomeReason: verdicts.get(row.id)?.reason ?? "",
      staff: staff.has(row.id),
      ...(saying?.has(row.id) ? { match: saying.get(row.id) } : {}),
    })),
    matching,
    total,
  };
}

/**
 * The shop's chats a return request was sent from, for narrowing the list
 * to them or to the rest. One that cannot be read counts as none sent, and
 * says so in the log: the list is not failed for it.
 */
async function chatsWithReturn(db: PrismaClient, shop: string): Promise<string[]> {
  try {
    const rows = await db.chatReturn.findMany({
      where: { shop, conversationId: { not: null } },
      distinct: ["conversationId"],
      select: { conversationId: true },
    });
    return rows.map((row) => row.conversationId).filter((id): id is string => Boolean(id));
  } catch (error) {
    console.error("[conversations] could not read which chats sent a return request", error instanceof Error ? error.name : "");
    return [];
  }
}

/**
 * The return requests the chat sent, by chat. Only that one was sent, which
 * the app noted when Shopify took it: how it stands now is Shopify's to say,
 * on the Returns page, and is not kept here. Never a reason to fail the list.
 */
async function readReturnsSent(
  db: PrismaClient,
  shop: string,
  ids: string[],
): Promise<Map<string, Array<{ id: string; name: string }>>> {
  const sent = new Map<string, Array<{ id: string; name: string }>>();
  if (ids.length === 0) return sent;
  try {
    const rows = await db.chatReturn.findMany({
      where: { shop, conversationId: { in: ids } },
      orderBy: { createdAt: "asc" },
      select: { id: true, returnName: true, conversationId: true },
    });
    for (const row of rows) {
      if (!row.conversationId) continue;
      sent.set(row.conversationId, [...(sent.get(row.conversationId) ?? []), { id: row.id, name: row.returnName }]);
    }
  } catch (error) {
    console.error("[conversations] could not read the return requests sent", error instanceof Error ? error.name : "");
  }
  return sent;
}

export interface ConversationDetail {
  id: string;
  startedAt: string;
  updatedAt: string;
  signedIn: boolean;
  rating: "up" | "down" | null;
  /** Each order that came up, with its number in the Shopify admin's address. */
  orders: Array<{ name: string; adminId: string }>;
  /** Each return request sent from the chat: Shopify's name for it, and the app's own row id, which the Returns page opens it by. */
  returns: Array<{ id: string; name: string }>;
  /** What the resolution ledger holds for the chat, the latest line first. Empty: not judged (yet). */
  verdicts: LedgerLine[];
  messages: ThreadMessage[];
}

/** One customer chat of this shop in full, or null when it has none by that id. */
export async function readConversation(
  db: PrismaClient,
  shop: string,
  id: string,
): Promise<ConversationDetail | null> {
  if (!id || id.length > 64) return null;
  const found = await db.conversation.findFirst({
    where: { id, shop, audience: "shopper", isPreview: false },
    select: {
      id: true,
      createdAt: true,
      updatedAt: true,
      customerId: true,
      rating: true,
      orders: { orderBy: { createdAt: "asc" }, select: { orderName: true, orderId: true } },
      messages: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, role: true, content: true, createdAt: true },
      },
    },
  });
  if (!found) return null;
  return {
    verdicts: await readLedger(db, shop, found.id),
    id: found.id,
    startedAt: found.createdAt.toISOString(),
    updatedAt: found.updatedAt.toISOString(),
    signedIn: Boolean(found.customerId),
    rating: rated(found.rating),
    orders: found.orders.map((order) => ({ name: order.orderName, adminId: lastPart(order.orderId) })),
    returns: (await readReturnsSent(db, shop, [found.id])).get(found.id) ?? [],
    messages: found.messages.map((message) => ({
      id: message.id,
      role: speakerOf(message.role),
      content: message.content,
      at: message.createdAt.toISOString(),
    })),
  };
}
