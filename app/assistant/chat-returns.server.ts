/**
 * The return requests shoppers sent from the chat: remembering which they
 * are, reading how each stands from Shopify, and carrying out the
 * merchant's answer.
 *
 * Shopify has no list of a shop's returns, and in its orders list a request
 * is hard to spot. So the app notes each request it sends (which return, on
 * which order; nothing else), and the Returns page reads the rest from
 * Shopify when it is opened: the state, the items and what they cost, the
 * reason, the order it is for and who that order is going to. Nothing of
 * that is stored here, and none of it is logged.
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
  sumMoney,
  type ChatReturnRow,
  type DeclineReason,
  type ReturnCustomer,
  type ReturnItem,
  type ReturnState,
} from "./chat-returns";
import type { GraphqlFn, Money } from "./types";

/** How many of the latest requests the page shows. */
export const CHAT_RETURNS_SHOWN = 50;

/** Admin API. The returns the app noted, as they stand now, each with the order it is for. */
export const CHAT_RETURNS_QUERY = `#graphql
  query ShopiAssistChatReturns($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Return {
        id
        status
        requestApprovedAt
        closedAt
        decline { reason note }
        order {
          createdAt
          displayFinancialStatus
          displayFulfillmentStatus
          currentTotalPriceSet { shopMoney { amount currencyCode } }
          fulfillments(first: 5) { deliveredAt }
        }
        returnLineItems(first: 20) {
          nodes {
            quantity
            customerNote
            returnReasonDefinition { name }
            ... on ReturnLineItem {
              withCodeDiscountedTotalPriceSet { shopMoney { amount currencyCode } }
              fulfillmentLineItem {
                lineItem {
                  title
                  variantTitle
                  sku
                  image { url(transform: { maxWidth: 96, maxHeight: 96 }) altText }
                  discountedUnitPriceSet { shopMoney { amount currencyCode } }
                }
              }
            }
          }
        }
      }
    }
  }
`;

/**
 * Admin API. Who each of those orders is going to. Asked apart from the
 * rest: an app that Shopify does not let read customers' details is refused
 * this whole query, and the page is then drawn without them, not without
 * everything. Needs no scope beyond the orders themselves.
 */
export const CHAT_RETURN_CUSTOMERS_QUERY = `#graphql
  query ShopiAssistChatReturnCustomers($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Return {
        id
        order {
          email
          phone
          shippingAddress { name phone formatted(withName: false) }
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

interface MoneyBag {
  shopMoney?: { amount?: string | null; currencyCode?: string | null } | null;
}

interface ReturnNode {
  id: string;
  status: ReturnState;
  requestApprovedAt?: string | null;
  closedAt?: string | null;
  decline: { reason: string; note: string | null } | null;
  order?: {
    createdAt?: string | null;
    displayFinancialStatus?: string | null;
    displayFulfillmentStatus?: string | null;
    currentTotalPriceSet?: MoneyBag | null;
    fulfillments?: Array<{ deliveredAt?: string | null } | null> | null;
  } | null;
  returnLineItems: {
    nodes: Array<{
      quantity: number;
      customerNote: string | null;
      returnReasonDefinition: { name: string } | null;
      withCodeDiscountedTotalPriceSet?: MoneyBag | null;
      fulfillmentLineItem?: {
        lineItem: {
          title: string;
          variantTitle: string | null;
          sku?: string | null;
          image?: { url?: string | null; altText?: string | null } | null;
          discountedUnitPriceSet?: MoneyBag | null;
        };
      } | null;
    }>;
  };
}

interface CustomerNode {
  id: string;
  order?: {
    email?: string | null;
    phone?: string | null;
    shippingAddress?: { name?: string | null; phone?: string | null; formatted?: string[] | null } | null;
  } | null;
}

const lastPart = (gid: string) => gid.split("/").pop() ?? "";

const money = (bag: MoneyBag | null | undefined): Money | null => {
  const amount = bag?.shopMoney?.amount;
  const currencyCode = bag?.shopMoney?.currencyCode;
  return amount && currencyCode && Number.isFinite(Number(amount)) ? { amount, currencyCode } : null;
};

/** A date as Shopify gave it, as an ISO date, or null when it is not one. */
const isoDate = (value: string | null | undefined): string | null => {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

const words = (value: string | null | undefined, most: number) =>
  (value ?? "").replace(/\s+/g, " ").trim().slice(0, most);

/** A picture is taken only from an https address: it is drawn in the merchant's admin. */
const picture = (image: { url?: string | null; altText?: string | null } | null | undefined) =>
  image?.url && /^https:\/\//i.test(image.url) ? { url: image.url, alt: words(image.altText, 200) } : null;

function customerOf(node: CustomerNode | null | undefined): ReturnCustomer | null {
  const order = node?.order;
  if (!order) return null;
  const address = order.shippingAddress;
  const customer: ReturnCustomer = {
    name: words(address?.name, 120),
    email: words(order.email, 254),
    phone: words(order.phone || address?.phone, 40),
    address: (Array.isArray(address?.formatted) ? address.formatted : [])
      .map((line) => words(line, 200))
      .filter(Boolean)
      .slice(0, 8),
  };
  return customer.name || customer.email || customer.phone || customer.address.length ? customer : null;
}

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

  const ids = noted.map((row) => row.returnId);
  let nodes: Array<ReturnNode | null> | null = null;
  // Who the orders are going to is an extra: without it the page is the same, less one card.
  let people: Array<CustomerNode | null> = [];
  await Promise.all([
    admin<{ nodes: Array<ReturnNode | null> }>(CHAT_RETURNS_QUERY, { ids }).then(
      (data) => {
        nodes = data.nodes;
      },
      (error: unknown) =>
        console.error(
          `[shopi-assist] could not read returns shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
        ),
    ),
    admin<{ nodes: Array<CustomerNode | null> }>(CHAT_RETURN_CUSTOMERS_QUERY, { ids }).then(
      (data) => {
        people = Array.isArray(data?.nodes) ? data.nodes : [];
      },
      (error: unknown) =>
        console.error(
          `[shopi-assist] could not read the customers of returns shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
        ),
    ),
  ]);
  const found = nodes as Array<ReturnNode | null> | null;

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
    const node = found?.find((candidate) => candidate?.id === row.returnId) ?? null;
    const lines = node?.returnLineItems.nodes ?? [];
    // One reason is given for the whole request in the chat's form.
    const first = lines[0];
    const category = first?.returnReasonDefinition?.name ?? "";
    const said = first?.customerNote?.trim() ?? "";
    const declineReason = node?.decline?.reason;
    const items = lines.map((line): ReturnItem => {
      const item = line.fulfillmentLineItem?.lineItem;
      return {
        title: item?.title || "Item",
        // A product with one version is not given a version's name.
        variant: item?.variantTitle && item.variantTitle !== "Default Title" ? item.variantTitle : "",
        sku: words(item?.sku, 80),
        quantity: line.quantity,
        image: picture(item?.image),
        unitPrice: money(item?.discountedUnitPriceSet),
        total: money(line.withCodeDiscountedTotalPriceSet),
      };
    });
    const delivered = (node?.order?.fulfillments ?? [])
      .map((fulfillment) => isoDate(fulfillment?.deliveredAt))
      .filter((when): when is string => Boolean(when))
      .sort();
    const placedAt = isoDate(node?.order?.createdAt);
    return {
      id: row.id,
      returnName: row.returnName,
      orderName: row.orderName,
      orderAdminId: lastPart(row.orderId),
      requestedAt: row.createdAt.toISOString(),
      state: node?.status ?? null,
      items,
      value: sumMoney(items.map((item) => item.total)),
      // The shopper's own words where they wrote some; Shopify's category otherwise.
      reason: said || category,
      reasonKind: category,
      reasonWords: said,
      approvedAt: isoDate(node?.requestApprovedAt),
      closedAt: isoDate(node?.closedAt),
      order:
        node?.order && placedAt
          ? {
              placedAt,
              payment: node.order.displayFinancialStatus ?? "",
              fulfillment: node.order.displayFulfillmentStatus ?? "",
              total: money(node.order.currentTotalPriceSet),
              // The last parcel to arrive is when the order was all there.
              deliveredAt: delivered.at(-1) ?? null,
            }
          : null,
      // Only for a return Shopify still has, and only this shop's own.
      customer: node ? customerOf(people.find((candidate) => candidate?.id === row.returnId)) : null,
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
  return { rows, live: found !== null };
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
