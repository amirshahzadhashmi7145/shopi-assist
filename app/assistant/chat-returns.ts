/**
 * The return requests shoppers sent from the chat, as the merchant sees
 * them on the app's Returns page: what a row holds, and the words for it.
 */

import type { Money } from "./types";

/** Where a return request stands, in Shopify's own terms. */
export type ReturnState = "REQUESTED" | "OPEN" | "DECLINED" | "CLOSED" | "CANCELED";

export const RETURN_STATE_LABELS: Record<ReturnState, string> = {
  REQUESTED: "Waiting for your answer",
  OPEN: "Approved",
  DECLINED: "Declined",
  CLOSED: "Completed",
  CANCELED: "Cancelled",
};

/** The reasons Shopify takes for declining a request. */
export const DECLINE_REASONS = ["RETURN_PERIOD_ENDED", "FINAL_SALE", "OTHER"] as const;
export type DeclineReason = (typeof DECLINE_REASONS)[number];

export const DECLINE_REASON_LABELS: Record<DeclineReason, string> = {
  RETURN_PERIOD_ENDED: "The return window has ended",
  FINAL_SALE: "The item was a final sale",
  OTHER: "Another reason",
};

export const isDeclineReason = (value: unknown): value is DeclineReason =>
  typeof value === "string" && (DECLINE_REASONS as readonly string[]).includes(value);

/** The longest message to the customer that goes with a decline. */
export const DECLINE_NOTE_MAX = 500;

/** One thing being returned, as the order has it. */
export interface ReturnItem {
  title: string;
  /** The version's name; empty for a product with one version. */
  variant: string;
  sku: string;
  quantity: number;
  /** A small picture of it from Shopify, when the product has one. */
  image: { url: string; alt: string } | null;
  /** What one cost after its discounts, and what the returned quantity comes to. */
  unitPrice: Money | null;
  total: Money | null;
}

/** The order a return is for, as far as the page shows it. */
export interface ReturnOrder {
  /** When it was placed, as an ISO date. */
  placedAt: string;
  /** Shopify's own words for how it is paid and how far it has been sent ("PAID", "FULFILLED"). */
  payment: string;
  fulfillment: string;
  total: Money | null;
  /** When it reached the customer, where a carrier said so. */
  deliveredAt: string | null;
}

/**
 * Who the order is going to, read from the order when the page is opened and
 * kept nowhere. Null when Shopify does not let the app read it.
 */
export interface ReturnCustomer {
  name: string;
  email: string;
  phone: string;
  /** The delivery address, a line at a time, without the name. */
  address: string[];
}

/** Shopify's words for a payment and for a delivery, as its own order page puts them. */
const PAYMENT_LABELS: Record<string, string> = {
  AUTHORIZED: "Authorized",
  EXPIRED: "Expired",
  PAID: "Paid",
  PARTIALLY_PAID: "Partially paid",
  PARTIALLY_REFUNDED: "Partially refunded",
  PENDING: "Payment pending",
  REFUNDED: "Refunded",
  VOIDED: "Voided",
};
const FULFILLMENT_LABELS: Record<string, string> = {
  FULFILLED: "Fulfilled",
  IN_PROGRESS: "In progress",
  ON_HOLD: "On hold",
  OPEN: "Unfulfilled",
  PARTIALLY_FULFILLED: "Partially fulfilled",
  PENDING_FULFILLMENT: "Unfulfilled",
  REQUEST_DECLINED: "Unfulfilled",
  RESTOCKED: "Restocked",
  SCHEDULED: "Scheduled",
  UNFULFILLED: "Unfulfilled",
};

/** A state Shopify adds later is still said, in plain words: "SOME_STATE" as "Some state". */
const plain = (code: string) => {
  const words = code.toLowerCase().replace(/_/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "";
};
export const paymentLabel = (code: string) => PAYMENT_LABELS[code] ?? plain(code);
export const fulfillmentLabel = (code: string) => FULFILLMENT_LABELS[code] ?? plain(code);

/** A sum of money as the merchant reads it; empty when the currency is not one. */
export function formatMoney(money: Money | null | undefined, locale?: string): string {
  if (!money) return "";
  const amount = Number(money.amount);
  if (!Number.isFinite(amount)) return "";
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: money.currencyCode }).format(amount);
  } catch {
    return "";
  }
}

/**
 * What several sums come to together, in hundredths so that no cent is lost
 * to arithmetic. Null when one is missing or they are in different
 * currencies: a total that leaves something out is not shown.
 */
export function sumMoney(sums: ReadonlyArray<Money | null>): Money | null {
  if (!sums.length) return null;
  let cents = 0;
  let currencyCode = "";
  for (const sum of sums) {
    const amount = Number(sum?.amount);
    if (!sum || !Number.isFinite(amount)) return null;
    if (currencyCode && sum.currencyCode !== currencyCode) return null;
    currencyCode = sum.currencyCode;
    cents += Math.round(amount * 100);
  }
  return { amount: (cents / 100).toFixed(2), currencyCode };
}

export interface ChatReturnRow {
  /** The app's own id for the row: what the page posts back. Never Shopify's. */
  id: string;
  /** "#1010-R1" */
  returnName: string;
  /** "#1010" */
  orderName: string;
  /** The order's number in the Shopify admin's address, for a link to it. */
  orderAdminId: string;
  /** When the shopper sent it, as an ISO date. */
  requestedAt: string;
  /** null: Shopify could not be asked, or no longer has this return. */
  state: ReturnState | null;
  items: ReturnItem[];
  /** What the things being returned come to together, when every price is known. */
  value: Money | null;
  /** Why, as the shopper put it in the chat's form: their own words, else Shopify's category. */
  reason: string;
  /** Shopify's category for the reason, and the shopper's own words where they wrote some. */
  reasonKind: string;
  reasonWords: string;
  /** When the request was approved, or the return was closed, as ISO dates. */
  approvedAt: string | null;
  closedAt: string | null;
  /** null: Shopify could not be asked, or no longer has this return. */
  order: ReturnOrder | null;
  customer: ReturnCustomer | null;
  /** The reason and message given when it was declined. */
  declined: { reason: string; note: string } | null;
  /**
   * The chat the request was sent from: "open" with what a link to it needs,
   * "gone" once it has been deleted (chats are kept only so long), and null
   * for a request noted before chats were.
   */
  conversation: { id: string; startedAt: string; messages: number } | "gone" | null;
}

/** What a return's side panel can show: the order it is for, or the chat it was sent from. */
export const PEEK_KINDS = ["order", "chat"] as const;
export type PeekKind = (typeof PEEK_KINDS)[number];
export const isPeekKind = (value: unknown): value is PeekKind =>
  typeof value === "string" && (PEEK_KINDS as readonly string[]).includes(value);

/** One parcel of an order: what is in it, how far it is, and how to follow it. */
export interface OrderShipment {
  /** Shopify's name for it: "#1010-F1". */
  name: string;
  /** Shopify's own word for where it is ("DELIVERED", "IN_TRANSIT"); empty when it gives none. */
  status: string;
  sentAt: string | null;
  deliveredAt: string | null;
  /** What went in it. A line's sum is given only where the whole line went in this parcel. */
  items: ReturnItem[];
  tracking: Array<{ company: string; number: string; /** Only ever an https address. */ url: string }>;
}

/** Who an order is for, taken from the order itself. */
export interface OrderCustomer extends ReturnCustomer {
  /** Where the bill goes, a line at a time, with the name. Empty when it is the delivery address or not given. */
  billing: string[];
  billingIsDelivery: boolean;
}

/**
 * The order a return is for, as the side panel shows it: everything
 * Shopify's own page of the order says, read from Shopify when the panel is
 * opened and kept nowhere.
 */
export interface OrderPeek {
  /** "#1010" */
  name: string;
  placedAt: string | null;
  cancelledAt: string | null;
  /** Shopify's word for why it was cancelled ("CUSTOMER"); empty when it was not, or none is given. */
  cancelReason: string;
  /** When it was archived. */
  closedAt: string | null;
  /** Where it was placed ("Online Store"); empty when Shopify does not say. */
  channel: string;
  /** A test order: no money moved. */
  test: boolean;
  payment: string;
  fulfillment: string;
  /** Every line of the order, as ordered. */
  items: ReturnItem[];
  /** Whether the order holds more lines than are listed. */
  moreItems: boolean;
  /** How many things it holds now, over all its lines. */
  itemCount: number | null;
  /** What has not been sent yet, each in the quantity still to go. */
  unfulfilled: ReturnItem[];
  shipments: OrderShipment[];
  subtotal: Money | null;
  shipping: Money | null;
  /** The delivery option the customer picked at the checkout. */
  shippingMethod: string;
  discounts: Money | null;
  discountCodes: string[];
  tax: Money | null;
  total: Money | null;
  /** What the customer has paid, and what is still owed. */
  paid: Money | null;
  outstanding: Money | null;
  refunded: Money | null;
  /** How it was paid, in the payment providers' own names. */
  paidWith: string[];
  refunds: Array<{ at: string | null; note: string; sum: Money | null }>;
  /** Every return of the order, by Shopify's name and state. */
  returns: Array<{ name: string; state: string }>;
  /** Shopify's level for the risk of fraud ("LOW", "MEDIUM", "HIGH"); empty when it names none. */
  risk: string;
  /** The note on the order, and what the checkout added to it. */
  note: string;
  details: Array<{ key: string; value: string }>;
  tags: string[];
  /** null: Shopify does not let the app read it, or the order names nobody. */
  customer: OrderCustomer | null;
  /** What happened to the order, newest first, in Shopify's own words. null: could not be read. */
  timeline: Array<{ at: string | null; text: string }> | null;
}

/** The chat a return was sent from, as the side panel shows it. */
export interface ChatPeek {
  startedAt: string;
  updatedAt: string;
  signedIn: boolean;
  rating: "up" | "down" | null;
  messages: Array<{ id: string; role: "user" | "assistant" | "staff"; content: string; at: string }>;
}

/** Shopify's words for where a parcel is. */
const SHIPMENT_LABELS: Record<string, string> = {
  ATTEMPTED_DELIVERY: "Delivery attempted",
  CANCELED: "Cancelled",
  CONFIRMED: "Confirmed",
  DELAYED: "Delayed",
  DELIVERED: "Delivered",
  FAILURE: "Delivery failed",
  FULFILLED: "Sent",
  IN_TRANSIT: "In transit",
  LABEL_PRINTED: "Label printed",
  LABEL_PURCHASED: "Label bought",
  LABEL_VOIDED: "Label voided",
  MARKED_AS_FULFILLED: "Sent",
  NOT_DELIVERED: "Not delivered",
  OUT_FOR_DELIVERY: "Out for delivery",
  PICKED_UP: "Picked up",
  READY_FOR_PICKUP: "Ready for pickup",
  SUBMITTED: "Sent to the carrier",
};
export const shipmentLabel = (code: string) => SHIPMENT_LABELS[code] ?? plain(code);

/** How a return stands, in the words the Returns page uses for it; a state Shopify adds later in plain ones. */
export const returnStateLabel = (code: string) =>
  (RETURN_STATE_LABELS as Record<string, string>)[code] ?? plain(code);

/** Shopify's words for why an order was cancelled. */
const CANCEL_REASON_LABELS: Record<string, string> = {
  CUSTOMER: "The customer changed or cancelled the order",
  DECLINED: "Payment declined",
  FRAUD: "Fraudulent order",
  INVENTORY: "Items unavailable",
  STAFF: "Staff error",
  OTHER: "Other",
};
export const cancelReasonLabel = (code: string) => CANCEL_REASON_LABELS[code] ?? plain(code);

/** Waiting first, then the rest, each newest first. */
export function splitReturns(rows: ChatReturnRow[]): { waiting: ChatReturnRow[]; answered: ChatReturnRow[] } {
  return {
    waiting: rows.filter((row) => row.state === "REQUESTED"),
    answered: rows.filter((row) => row.state !== "REQUESTED"),
  };
}
