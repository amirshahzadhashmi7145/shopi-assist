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
  /** The orders that came up and were proved to be the customer's: "#1005". */
  orders: string[];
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
    ...(filters.q ? { messages: { some: { content: { contains: filters.q } } } } : {}),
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

  return {
    rows: found.map((row) => ({
      id: row.id,
      startedAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      signedIn: Boolean(row.customerId),
      rating: rated(row.rating),
      messageCount: row._count.messages,
      firstMessage: row.messages[0]?.content ?? "",
      orders: row.orders.map((order) => order.orderName),
    })),
    matching,
    total,
  };
}

export interface ConversationDetail {
  id: string;
  startedAt: string;
  updatedAt: string;
  signedIn: boolean;
  rating: "up" | "down" | null;
  /** Each order that came up, with its number in the Shopify admin's address. */
  orders: Array<{ name: string; adminId: string }>;
  messages: Array<{ id: string; role: "user" | "assistant"; content: string; at: string }>;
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
    id: found.id,
    startedAt: found.createdAt.toISOString(),
    updatedAt: found.updatedAt.toISOString(),
    signedIn: Boolean(found.customerId),
    rating: rated(found.rating),
    orders: found.orders.map((order) => ({ name: order.orderName, adminId: lastPart(order.orderId) })),
    messages: found.messages.map((message) => ({
      id: message.id,
      role: message.role === "user" ? "user" : "assistant",
      content: message.content,
      at: message.createdAt.toISOString(),
    })),
  };
}
