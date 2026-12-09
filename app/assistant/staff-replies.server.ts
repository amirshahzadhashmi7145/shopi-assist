/**
 * Reads and writes the messages a person at the store sends into a
 * customer's chat (see staff-replies.ts for what that means for the chat).
 *
 * Two sides ask here. The admin, by the authenticated shop: only a customer
 * chat of that shop is written to or read, never the merchant's own test
 * chats or the store assistant's. And the customer's widget, through the app
 * proxy: only the chat that belongs to that shop and that visitor, the same
 * test as for sending a message or rating a chat.
 *
 * Nothing that is said is logged.
 */
import type { PrismaClient } from "@prisma/client";

import { chatChanged } from "./live-hub.server";
import {
  STAFF_MESSAGES_AT_ONCE,
  STAFF_REPLY_ERRORS,
  STAFF_ROLE,
  readStaffMessage,
  speakerOf,
  type StaffMessage,
  type ThreadMessage,
} from "./staff-replies";

/** Whether a person at the store has written in this chat of the shop: the assistant no longer replies in it. */
export async function staffJoined(db: PrismaClient, shop: string, conversationId: string): Promise<boolean> {
  const one = await db.message.findFirst({
    where: { conversationId, role: STAFF_ROLE, conversation: { shop } },
    select: { id: true },
  });
  return Boolean(one);
}

/** Which of these chats of the shop a person has written in. Never throws: a list is not failed for a tag. */
export async function staffJoinedAmong(db: PrismaClient, shop: string, ids: readonly string[]): Promise<Set<string>> {
  const joined = new Set<string>();
  if (ids.length === 0) return joined;
  try {
    const rows = await db.message.findMany({
      where: { role: STAFF_ROLE, conversationId: { in: [...ids] }, conversation: { shop } },
      distinct: ["conversationId"],
      select: { conversationId: true },
    });
    for (const row of rows) joined.add(row.conversationId);
  } catch (error) {
    console.error(
      `[shopi-assist] could not read which chats staff joined shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
    );
  }
  return joined;
}

export type SentStaffMessage = { ok: true; message: ThreadMessage } | { ok: false; error: string };

/**
 * Keeps a message a person at the store wrote in a customer chat of their
 * shop. It is kept as typed: these are the store's own words, and the
 * customer is shown them from here. It counts as activity in the chat.
 */
export async function sendStaffMessage(
  db: PrismaClient,
  shop: string,
  id: unknown,
  text: unknown,
  now: Date = new Date(),
): Promise<SentStaffMessage> {
  const read = readStaffMessage(text);
  if ("error" in read) return { ok: false, error: read.error };
  if (typeof id !== "string" || !id || id.length > 64) return { ok: false, error: STAFF_REPLY_ERRORS.missing };

  const chat = await db.conversation.findFirst({
    where: { id, shop, audience: "shopper", isPreview: false },
    select: { id: true },
  });
  if (!chat) return { ok: false, error: STAFF_REPLY_ERRORS.missing };

  const [message] = await db.$transaction([
    db.message.create({
      data: { conversationId: chat.id, role: STAFF_ROLE, content: read.text, createdAt: now },
      select: { id: true, content: true, createdAt: true },
    }),
    db.conversation.updateMany({ where: { id: chat.id, shop }, data: { updatedAt: now } }),
  ]);
  // Whoever has this chat open, the customer's widget included, is told to read it.
  chatChanged(shop, chat.id, "staff");
  return {
    ok: true,
    message: { id: message.id, role: "staff", content: message.content, at: message.createdAt.toISOString() },
  };
}

/** Keeps what a customer wrote in a chat a person has joined: their message alone, with no reply to go with it. */
export async function appendShopperMessage(
  db: PrismaClient,
  shop: string,
  conversationId: string,
  message: string,
  options: { customerId?: string | null; now?: Date } = {},
): Promise<void> {
  const now = options.now ?? new Date();
  const owned = await db.conversation.findFirst({ where: { id: conversationId, shop }, select: { id: true } });
  if (!owned) throw new Error("Conversation does not belong to this shop");
  await db.$transaction([
    db.message.create({ data: { conversationId, role: "user", content: message, createdAt: now } }),
    db.conversation.updateMany({
      where: { id: conversationId, shop },
      data: { updatedAt: now, ...(options.customerId ? { customerId: options.customerId } : {}) },
    }),
  ]);
  // The person at the store who has this chat open is told to read it.
  chatChanged(shop, conversationId);
}

/** A customer chat of the shop as it stands now, for the page that has it open; null when it has none by that id. */
export async function readThread(
  db: PrismaClient,
  shop: string,
  id: unknown,
): Promise<{ id: string; updatedAt: string; messages: ThreadMessage[] } | null> {
  if (typeof id !== "string" || !id || id.length > 64) return null;
  const chat = await db.conversation.findFirst({
    where: { id, shop, audience: "shopper", isPreview: false },
    select: {
      id: true,
      updatedAt: true,
      messages: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, role: true, content: true, createdAt: true },
      },
    },
  });
  if (!chat) return null;
  return {
    id: chat.id,
    updatedAt: chat.updatedAt.toISOString(),
    messages: chat.messages.map((message) => ({
      id: message.id,
      role: speakerOf(message.role),
      content: message.content,
      at: message.createdAt.toISOString(),
    })),
  };
}

/**
 * What a person at the store has written in a visitor's own chat since a
 * given moment, for their widget. The chat must be that shop's and that
 * visitor's: asked about any other, the answer is that there is nothing.
 */
export async function staffMessagesFor(
  db: PrismaClient,
  key: { shop: string; visitorId: string },
  conversationId: string,
  after: Date | null,
): Promise<{ human: boolean; messages: StaffMessage[] }> {
  const { human, messages } = await staffNewsFor(db, key, conversationId, after);
  return { human, messages };
}

/**
 * The same, and whether the chat asked about is that visitor's own chat on
 * record at all (`chat`: its id, else null): what a ticket to listen to it
 * is given by, and never for any other.
 */
export async function staffNewsFor(
  db: PrismaClient,
  key: { shop: string; visitorId: string },
  conversationId: string,
  after: Date | null,
): Promise<{ chat: string | null; human: boolean; messages: StaffMessage[] }> {
  const chat = await db.conversation.findFirst({
    where: { id: conversationId, shop: key.shop, audience: "shopper", visitorId: key.visitorId, isPreview: false },
    select: { id: true },
  });
  if (!chat) return { chat: null, human: false, messages: [] };
  const [rows, any] = await Promise.all([
    db.message.findMany({
      where: { conversationId: chat.id, role: STAFF_ROLE, ...(after ? { createdAt: { gt: after } } : {}) },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: STAFF_MESSAGES_AT_ONCE,
      select: { id: true, content: true, createdAt: true },
    }),
    after ? db.message.findFirst({ where: { conversationId: chat.id, role: STAFF_ROLE }, select: { id: true } }) : null,
  ]);
  return {
    chat: chat.id,
    human: rows.length > 0 || Boolean(any),
    messages: rows.map((row) => ({ id: row.id, text: row.content, at: row.createdAt.toISOString() })),
  };
}
