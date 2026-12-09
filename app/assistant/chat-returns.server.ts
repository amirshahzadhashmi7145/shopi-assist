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
  type ChatPeek,
  type ChatReturnRow,
  type DeclineReason,
  type OrderCustomer,
  type OrderPeek,
  type OrderShipment,
  type ReturnCustomer,
  type ReturnItem,
  type ReturnState,
} from "./chat-returns";
import { readConversation } from "./conversation-list.server";
import type { GraphqlFn, Money } from "./types";
import { chatChanged } from "./live-hub.server";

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

/** How many lines of an order the side panel lists. */
export const ORDER_PEEK_LINES = 50;
/** How many lines of the order's timeline it shows. */
export const ORDER_PEEK_EVENTS = 30;

/**
 * Admin API. The order a return is for, for the side panel on the Returns
 * page: everything Shopify's own page of the order says about the order
 * itself. Who it is for and what happened to it are asked apart, in
 * `RETURN_ORDER_CUSTOMER_QUERY` and `RETURN_ORDER_TIMELINE_QUERY`, so that a
 * shop where Shopify refuses one of those still gets the rest.
 */
export const RETURN_ORDER_QUERY = `#graphql
  query ShopiAssistReturnOrder($id: ID!) {
    order(id: $id) {
      name
      createdAt
      cancelledAt
      cancelReason
      closedAt
      test
      note
      tags
      customAttributes { key value }
      displayFinancialStatus
      displayFulfillmentStatus
      paymentGatewayNames
      discountCodes
      currentSubtotalLineItemsQuantity
      channelInformation { channelDefinition { channelName } }
      risk { assessments { riskLevel } }
      currentSubtotalPriceSet { shopMoney { amount currencyCode } }
      totalShippingPriceSet { shopMoney { amount currencyCode } }
      currentTotalDiscountsSet { shopMoney { amount currencyCode } }
      currentTotalTaxSet { shopMoney { amount currencyCode } }
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      totalReceivedSet { shopMoney { amount currencyCode } }
      totalOutstandingSet { shopMoney { amount currencyCode } }
      totalRefundedSet { shopMoney { amount currencyCode } }
      shippingLine { title }
      lineItems(first: 50) {
        pageInfo { hasNextPage }
        nodes {
          title
          variantTitle
          sku
          quantity
          unfulfilledQuantity
          image { url(transform: { maxWidth: 96, maxHeight: 96 }) altText }
          discountedUnitPriceSet { shopMoney { amount currencyCode } }
          discountedTotalSet { shopMoney { amount currencyCode } }
        }
      }
      fulfillments(first: 10) {
        name
        displayStatus
        createdAt
        deliveredAt
        trackingInfo(first: 5) { company number url }
        fulfillmentLineItems(first: 50) {
          nodes {
            quantity
            lineItem {
              title
              variantTitle
              sku
              quantity
              image { url(transform: { maxWidth: 96, maxHeight: 96 }) altText }
              discountedUnitPriceSet { shopMoney { amount currencyCode } }
              discountedTotalSet { shopMoney { amount currencyCode } }
            }
          }
        }
      }
      refunds(first: 10) {
        createdAt
        note
        totalRefundedSet { shopMoney { amount currencyCode } }
      }
      returns(first: 10) { nodes { name status } }
    }
  }
`;

/**
 * Admin API. Who the order in the side panel is for: contact details and
 * addresses, all from the order (the app has no `read_customers` scope and
 * needs none for this). Apart from the main query, like the Returns page's
 * own Customer card: where Shopify refuses it, the panel is drawn without.
 */
export const RETURN_ORDER_CUSTOMER_QUERY = `#graphql
  query ShopiAssistReturnOrderCustomer($id: ID!) {
    order(id: $id) {
      email
      phone
      billingAddressMatchesShippingAddress
      shippingAddress { name phone formatted }
      billingAddress { formatted(withName: true) }
    }
  }
`;

/** Admin API. What happened to the order in the side panel, newest first, in Shopify's own words. */
export const RETURN_ORDER_TIMELINE_QUERY = `#graphql
  query ShopiAssistReturnOrderTimeline($id: ID!) {
    order(id: $id) {
      events(first: 30, sortKey: CREATED_AT, reverse: true) {
        nodes { createdAt message }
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
  // The chat's row in the Conversations list says a return was requested.
  if (conversationId) chatChanged(made.shop, conversationId);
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

interface OrderLine {
  title?: string | null;
  variantTitle?: string | null;
  sku?: string | null;
  quantity?: number | null;
  unfulfilledQuantity?: number | null;
  image?: { url?: string | null; altText?: string | null } | null;
  discountedUnitPriceSet?: MoneyBag | null;
  discountedTotalSet?: MoneyBag | null;
}

interface OrderNode {
  name?: string | null;
  createdAt?: string | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
  closedAt?: string | null;
  test?: boolean | null;
  note?: string | null;
  tags?: Array<string | null> | null;
  customAttributes?: Array<{ key?: string | null; value?: string | null } | null> | null;
  displayFinancialStatus?: string | null;
  displayFulfillmentStatus?: string | null;
  paymentGatewayNames?: Array<string | null> | null;
  discountCodes?: Array<string | null> | null;
  currentSubtotalLineItemsQuantity?: number | null;
  channelInformation?: { channelDefinition?: { channelName?: string | null } | null } | null;
  risk?: { assessments?: Array<{ riskLevel?: string | null } | null> | null } | null;
  currentSubtotalPriceSet?: MoneyBag | null;
  totalShippingPriceSet?: MoneyBag | null;
  currentTotalDiscountsSet?: MoneyBag | null;
  currentTotalTaxSet?: MoneyBag | null;
  currentTotalPriceSet?: MoneyBag | null;
  totalReceivedSet?: MoneyBag | null;
  totalOutstandingSet?: MoneyBag | null;
  totalRefundedSet?: MoneyBag | null;
  shippingLine?: { title?: string | null } | null;
  lineItems?: {
    pageInfo?: { hasNextPage?: boolean | null } | null;
    nodes?: Array<OrderLine | null> | null;
  } | null;
  fulfillments?: Array<{
    name?: string | null;
    displayStatus?: string | null;
    createdAt?: string | null;
    deliveredAt?: string | null;
    trackingInfo?: Array<{ company?: string | null; number?: string | null; url?: string | null } | null> | null;
    fulfillmentLineItems?: {
      nodes?: Array<{ quantity?: number | null; lineItem?: OrderLine | null } | null> | null;
    } | null;
  } | null> | null;
  refunds?: Array<{ createdAt?: string | null; note?: string | null; totalRefundedSet?: MoneyBag | null } | null> | null;
  returns?: { nodes?: Array<{ name?: string | null; status?: string | null } | null> | null } | null;
}

interface OrderCustomerNode {
  email?: string | null;
  phone?: string | null;
  billingAddressMatchesShippingAddress?: boolean | null;
  shippingAddress?: { name?: string | null; phone?: string | null; formatted?: string[] | null } | null;
  billingAddress?: { formatted?: string[] | null } | null;
}

/** Nought is not worth a line of its own: a sum is shown only when there is one. */
const someMoney = (bag: MoneyBag | null | undefined): Money | null => {
  const sum = money(bag);
  return sum && Number(sum.amount) !== 0 ? sum : null;
};

/** The levels of risk worth saying, the gravest first: of several assessments the gravest is shown. */
const RISK_LEVELS = ["HIGH", "MEDIUM", "LOW"];

const count = (value: number | null | undefined) => (Number.isInteger(value) && (value as number) > 0 ? (value as number) : 0);

/**
 * A line of the order in the quantity given. What it comes to is said only
 * for the whole line, which is the sum Shopify gave: for a part of it the
 * price of one and the quantity say enough, and no sum is worked out here.
 */
function lineOf(line: OrderLine, quantity: number): ReturnItem {
  return {
    title: words(line.title, 255) || "Item",
    variant: line.variantTitle && line.variantTitle !== "Default Title" ? words(line.variantTitle, 255) : "",
    sku: words(line.sku, 80),
    quantity,
    image: picture(line.image),
    unitPrice: money(line.discountedUnitPriceSet),
    total: quantity === line.quantity ? money(line.discountedTotalSet) : null,
  };
}

/** Shopify's text for an event, as plain words: its markup, where it has any, is not kept. */
const eventText = (message: string | null | undefined) =>
  words(
    (message ?? "")
      .replace(/<\/?(?:br|p|div|li)\b[^>]*>/gi, " ")
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&"),
    300,
  );

function orderCustomerOf(order: OrderCustomerNode | null | undefined): OrderCustomer | null {
  const base = customerOf({ id: "", order });
  const billingIsDelivery = order?.billingAddressMatchesShippingAddress === true;
  const billing = billingIsDelivery
    ? []
    : (Array.isArray(order?.billingAddress?.formatted) ? order.billingAddress.formatted : [])
        .map((line) => words(line, 200))
        .filter(Boolean)
        .slice(0, 9);
  if (!base && billing.length === 0) return null;
  return { ...(base ?? { name: "", email: "", phone: "", address: [] }), billing, billingIsDelivery };
}

/**
 * The order a chat return is for, as it stands in Shopify now, for the side
 * panel on the Returns page. Found by the app's own row id among the shop's
 * own returns: the page never names an order itself. Null when the row is
 * not this shop's or Shopify no longer has the order; a failure to ask
 * Shopify for the order is the caller's to catch. Who it is for and its
 * timeline are asked apart, and one that cannot be had is left out without
 * harm to the rest.
 */
export async function peekReturnOrder(
  db: PrismaClient,
  shop: string,
  admin: GraphqlFn,
  id: unknown,
): Promise<OrderPeek | null> {
  const noted = await notedReturn(db, shop, id);
  if (!noted) return null;
  // Which shop and what kind of failure: never the order or anything in it.
  const without = (what: string) => (error: unknown) => {
    console.error(
      `[shopi-assist] could not read an order's ${what} shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
    );
    return null;
  };
  const [data, who, happened] = await Promise.all([
    admin<{ order: OrderNode | null }>(RETURN_ORDER_QUERY, { id: noted.orderId }),
    admin<{ order: OrderCustomerNode | null }>(RETURN_ORDER_CUSTOMER_QUERY, { id: noted.orderId }).catch(
      without("customer"),
    ),
    admin<{ order: { events?: { nodes?: Array<{ createdAt?: string | null; message?: string | null } | null> | null } | null } | null }>(
      RETURN_ORDER_TIMELINE_QUERY,
      { id: noted.orderId },
    ).catch(without("timeline")),
  ]);
  const order = data?.order;
  if (!order) return null;
  const lines = (order.lineItems?.nodes ?? []).flatMap((line) => (line ? [line] : [])).slice(0, ORDER_PEEK_LINES);
  const shipments = (order.fulfillments ?? []).flatMap((parcel): OrderShipment[] =>
    parcel
      ? [
          {
            name: words(parcel.name, 40),
            status: words(parcel.displayStatus, 40),
            sentAt: isoDate(parcel.createdAt),
            deliveredAt: isoDate(parcel.deliveredAt),
            items: (parcel.fulfillmentLineItems?.nodes ?? []).flatMap((sent) =>
              sent?.lineItem && count(sent.quantity) > 0 ? [lineOf(sent.lineItem, count(sent.quantity))] : [],
            ),
            tracking: (parcel.trackingInfo ?? []).flatMap((info) => {
              const number = words(info?.number, 80);
              const company = words(info?.company, 80);
              // A link is drawn only for an https address.
              const url = info?.url && /^https:\/\//i.test(info.url) ? info.url.slice(0, 500) : "";
              return number || company || url ? [{ company, number, url }] : [];
            }),
          },
        ]
      : [],
  );
  const events = happened?.order?.events?.nodes;
  return {
    name: words(order.name, 40) || noted.orderName,
    placedAt: isoDate(order.createdAt),
    cancelledAt: isoDate(order.cancelledAt),
    cancelReason: order.cancelledAt ? words(order.cancelReason, 40) : "",
    closedAt: isoDate(order.closedAt),
    channel: words(order.channelInformation?.channelDefinition?.channelName, 80),
    test: order.test === true,
    payment: order.displayFinancialStatus ?? "",
    fulfillment: order.displayFulfillmentStatus ?? "",
    items: lines.map((line) => lineOf(line, count(line.quantity))),
    moreItems: Boolean(order.lineItems?.pageInfo?.hasNextPage),
    itemCount: Number.isInteger(order.currentSubtotalLineItemsQuantity)
      ? (order.currentSubtotalLineItemsQuantity as number)
      : null,
    unfulfilled: lines.flatMap((line) =>
      count(line.unfulfilledQuantity) > 0 ? [lineOf(line, count(line.unfulfilledQuantity))] : [],
    ),
    shipments,
    subtotal: money(order.currentSubtotalPriceSet),
    shipping: money(order.totalShippingPriceSet),
    shippingMethod: words(order.shippingLine?.title, 120),
    discounts: someMoney(order.currentTotalDiscountsSet),
    discountCodes: (order.discountCodes ?? []).map((code) => words(code, 60)).filter(Boolean).slice(0, 5),
    tax: someMoney(order.currentTotalTaxSet),
    total: money(order.currentTotalPriceSet),
    paid: money(order.totalReceivedSet),
    outstanding: someMoney(order.totalOutstandingSet),
    refunded: someMoney(order.totalRefundedSet),
    paidWith: (order.paymentGatewayNames ?? []).map((name) => words(name, 60)).filter(Boolean).slice(0, 5),
    refunds: (order.refunds ?? []).flatMap((refund) =>
      refund
        ? [{ at: isoDate(refund.createdAt), note: words(refund.note, 300), sum: money(refund.totalRefundedSet) }]
        : [],
    ),
    returns: (order.returns?.nodes ?? []).flatMap((one) =>
      one && words(one.name, 40) ? [{ name: words(one.name, 40), state: words(one.status, 40) }] : [],
    ),
    risk: RISK_LEVELS.find((level) => (order.risk?.assessments ?? []).some((one) => one?.riskLevel === level)) ?? "",
    note: (order.note ?? "").trim().slice(0, 2000),
    details: (order.customAttributes ?? [])
      .flatMap((pair) => (pair && words(pair.key, 80) ? [{ key: words(pair.key, 80), value: words(pair.value, 300) }] : []))
      .slice(0, 10),
    tags: (order.tags ?? []).map((tag) => words(tag, 60)).filter(Boolean).slice(0, 30),
    customer: orderCustomerOf(who?.order),
    timeline: Array.isArray(events)
      ? events
          .flatMap((event) => (event && eventText(event.message) ? [{ at: isoDate(event.createdAt), text: eventText(event.message) }] : []))
          .slice(0, ORDER_PEEK_EVENTS)
      : null,
  };
}

/**
 * The chat a return was sent from, for the side panel on the Returns page:
 * found by the app's own row id among the shop's own returns, and read only
 * while it is still that shop's own customer chat on record. Null otherwise.
 */
export async function peekReturnChat(db: PrismaClient, shop: string, id: unknown): Promise<ChatPeek | null> {
  const noted = await notedReturn(db, shop, id);
  if (!noted?.conversationId) return null;
  const chat = await readConversation(db, shop, noted.conversationId);
  if (!chat) return null;
  return {
    startedAt: chat.startedAt,
    updatedAt: chat.updatedAt,
    signedIn: chat.signedIn,
    rating: chat.rating,
    messages: chat.messages,
  };
}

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
