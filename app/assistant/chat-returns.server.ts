/**
 * The return requests shoppers sent from the chat: remembering which they
 * are, reading how each stands from Shopify, and carrying out the
 * merchant's answer.
 *
 * Shopify has no list of a shop's returns, and in its orders list a request
 * is hard to spot. So the app notes each request it sends (which return, on
 * which order; nothing else), and the Returns page reads the rest from
 * Shopify when it is opened: the state, the items, the reason. Nothing
 * about a return's state is stored here.
 *
 * Every query filters by the shop, which the caller takes from the
 * authenticated admin session. Approving and declining act only on a return
 * this table holds for that shop, with the merchant's own admin session.
 */
import type { PrismaClient } from "@prisma/client";

import {
  DECLINE_NOTE_MAX,
  DECLINE_REASON_LABELS,
  isDeclineReason,
  type ChatReturnRow,
  type DeclineReason,
  type ReturnState,
} from "./chat-returns";
import type { GraphqlFn } from "./types";

/** How many of the latest requests the page shows. */
export const CHAT_RETURNS_SHOWN = 50;

/** Admin API. The returns the app noted, as they stand now. */
export const CHAT_RETURNS_QUERY = `#graphql
  query ShopiAssistChatReturns($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Return {
        id
        status
        decline { reason note }
        returnLineItems(first: 20) {
          nodes {
            quantity
            customerNote
            returnReasonDefinition { name }
            ... on ReturnLineItem {
              fulfillmentLineItem { lineItem { title variantTitle } }
            }
          }
        }
      }
    }
  }
`;

/** Admin API. Only how each noted return stands, for the count of those still waiting. */
export const CHAT_RETURN_STATES_QUERY = `#graphql
  query ShopiAssistChatReturnStates($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Return {
        id
        status
      }
    }
  }
`;

/** Admin API. Approves a return request, and tells the customer. */
export const APPROVE_RETURN_MUTATION = `#graphql
  mutation ShopiAssistApproveReturn($input: ReturnApproveRequestInput!) {
    returnApproveRequest(input: $input) {
      return { id status }
      userErrors { field message }
    }
  }
`;

/** Admin API. Declines a return request, and tells the customer why. */
export const DECLINE_RETURN_MUTATION = `#graphql
  mutation ShopiAssistDeclineReturn($input: ReturnDeclineRequestInput!) {
    returnDeclineRequest(input: $input) {
      return { id status }
      userErrors { field message }
    }
  }
`;

/**
 * Notes a return request the chat has just sent. Called only by the server,
 * and only once Shopify has taken the request.
 */
export async function rememberChatReturn(
  db: PrismaClient,
  made: {
    shop: string;
    returnId: string;
    returnName: string;
    orderId: string;
    orderName: string;
    /** The chat it was sent from, when the server knows it. */
    conversationId?: string | null;
  },
  now: Date = new Date(),
): Promise<void> {
  const { conversationId, ...which } = made;
  await db.chatReturn.upsert({
    where: { shop_returnId: { shop: made.shop, returnId: made.returnId } },
    create: { ...which, conversationId: conversationId || null, createdAt: now },
    update: {},
  });
}

interface ReturnNode {
  id: string;
  status: ReturnState;
  decline: { reason: string; note: string | null } | null;
  returnLineItems: {
    nodes: Array<{
      quantity: number;
      customerNote: string | null;
      returnReasonDefinition: { name: string } | null;
      fulfillmentLineItem?: { lineItem: { title: string; variantTitle: string | null } } | null;
    }>;
  };
}

const lastPart = (gid: string) => gid.split("/").pop() ?? "";

/**
 * The shop's latest chat returns, each as Shopify has it now. `live` is
 * false when Shopify could not be asked: the rows are then shown without a
 * state, and nothing can be approved or declined.
 */
export async function listChatReturns(
  db: PrismaClient,
  shop: string,
  admin: GraphqlFn,
): Promise<{ rows: ChatReturnRow[]; live: boolean }> {
  const noted = await db.chatReturn.findMany({
    where: { shop },
    orderBy: { createdAt: "desc" },
    take: CHAT_RETURNS_SHOWN,
  });
  if (!noted.length) return { rows: [], live: true };

  let nodes: Array<ReturnNode | null> | null = null;
  try {
    const data = await admin<{ nodes: Array<ReturnNode | null> }>(CHAT_RETURNS_QUERY, {
      ids: noted.map((row) => row.returnId),
    });
    nodes = data.nodes;
  } catch (error) {
    console.error(
      `[shopi-assist] could not read returns shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
    );
  }

  // The chats the requests were sent from, as far as they are still on
  // record: this shop's own customer chats and no others.
  const chatIds = [...new Set(noted.flatMap((row) => (row.conversationId ? [row.conversationId] : [])))];
  const chats = chatIds.length
    ? await db.conversation.findMany({
        where: { shop, id: { in: chatIds }, audience: "shopper", isPreview: false },
        select: { id: true, createdAt: true, _count: { select: { messages: true } } },
      })
    : [];

  const rows = noted.map((row): ChatReturnRow => {
    const chat = chats.find((candidate) => candidate.id === row.conversationId);
    const node = nodes?.find((candidate) => candidate?.id === row.returnId) ?? null;
    const lines = node?.returnLineItems.nodes ?? [];
    // One reason is given for the whole request in the chat's form.
    const first = lines[0];
    const category = first?.returnReasonDefinition?.name ?? "";
    const words = first?.customerNote?.trim() ?? "";
    const declineReason = node?.decline?.reason;
    return {
      id: row.id,
      returnName: row.returnName,
      orderName: row.orderName,
      orderAdminId: lastPart(row.orderId),
      requestedAt: row.createdAt.toISOString(),
      state: node?.status ?? null,
      items: lines.map((line) => {
        const item = line.fulfillmentLineItem?.lineItem;
        const variant = item?.variantTitle && item.variantTitle !== "Default Title" ? ` (${item.variantTitle})` : "";
        return { title: item ? `${item.title}${variant}` : "Item", quantity: line.quantity };
      }),
      // The shopper's own words where they wrote some; Shopify's category otherwise.
      reason: words || category,
      declined: node?.decline
        ? {
            reason: isDeclineReason(declineReason) ? DECLINE_REASON_LABELS[declineReason] : "",
            note: node.decline.note?.trim() ?? "",
          }
        : null,
      conversation: chat
        ? { id: chat.id, startedAt: chat.createdAt.toISOString(), messages: chat._count.messages }
        : row.conversationId
          ? "gone"
          : null,
    };
  });
  return { rows, live: nodes !== null };
}

/**
 * How many of the shop's chat returns are waiting for the merchant's answer
 * right now, as Shopify has them. null when Shopify could not be asked: the
 * counter is then left off, not shown as nought.
 */
export async function countWaitingReturns(
  db: PrismaClient,
  shop: string,
  admin: GraphqlFn,
): Promise<number | null> {
  try {
    const noted = await db.chatReturn.findMany({
      where: { shop },
      orderBy: { createdAt: "desc" },
      take: CHAT_RETURNS_SHOWN,
      select: { returnId: true },
    });
    if (!noted.length) return 0;
    const data = await admin<{ nodes: Array<{ id: string; status: string } | null> }>(
      CHAT_RETURN_STATES_QUERY,
      { ids: noted.map((row) => row.returnId) },
    );
    return data.nodes.filter((node) => node?.status === "REQUESTED").length;
  } catch (error) {
    console.error(
      `[shopi-assist] could not count waiting returns shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
    );
    return null;
  }
}

export type ReturnAnswer =
  | { ok: true }
  /** The request is not one of this shop's chat returns. */
  | { ok: false; why: "not_found" }
  /** Shopify did not take the answer; `detail` is its own first reason, if it gave one. */
  | { ok: false; why: "refused"; detail?: string };

/** The shop's own note of the return the page named, or null. */
async function notedReturn(db: PrismaClient, shop: string, id: unknown) {
  if (typeof id !== "string" || !id || id.length > 64) return null;
  return db.chatReturn.findFirst({ where: { id, shop } });
}

interface Answered {
  return: { id: string; status: string } | null;
  userErrors: Array<{ message: string }>;
}

const outcome = (answered: Answered | null | undefined): ReturnAnswer =>
  answered?.return ? { ok: true } : { ok: false, why: "refused", detail: answered?.userErrors[0]?.message };

/** Approves a chat return for the merchant, and has Shopify tell the customer. */
export async function approveChatReturn(
  db: PrismaClient,
  shop: string,
  admin: GraphqlFn,
  id: unknown,
): Promise<ReturnAnswer> {
  const noted = await notedReturn(db, shop, id);
  if (!noted) return { ok: false, why: "not_found" };
  const data = await admin<{ returnApproveRequest: Answered | null }>(APPROVE_RETURN_MUTATION, {
    input: { id: noted.returnId, notifyCustomer: true },
  });
  return outcome(data.returnApproveRequest);
}

/** Declines a chat return for the merchant, and has Shopify tell the customer why. */
export async function declineChatReturn(
  db: PrismaClient,
  shop: string,
  admin: GraphqlFn,
  id: unknown,
  given: { reason: unknown; note: unknown },
): Promise<ReturnAnswer> {
  const noted = await notedReturn(db, shop, id);
  if (!noted) return { ok: false, why: "not_found" };
  const reason: DeclineReason = isDeclineReason(given.reason) ? given.reason : "OTHER";
  const note = typeof given.note === "string" ? given.note.replace(/\s+/g, " ").trim().slice(0, DECLINE_NOTE_MAX) : "";
  const data = await admin<{ returnDeclineRequest: Answered | null }>(DECLINE_RETURN_MUTATION, {
    input: { id: noted.returnId, declineReason: reason, notifyCustomer: true, ...(note ? { declineNote: note } : {}) },
  });
  return outcome(data.returnDeclineRequest);
}
