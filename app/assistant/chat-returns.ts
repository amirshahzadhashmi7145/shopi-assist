/**
 * The return requests shoppers sent from the chat, as the merchant sees
 * them on the app's Returns page: what a row holds, and the words for it.
 */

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
  items: Array<{ title: string; quantity: number }>;
  /** Why, as the shopper put it in the chat's form. */
  reason: string;
  /** The reason and message given when it was declined. */
  declined: { reason: string; note: string } | null;
  /**
   * The chat the request was sent from: "open" with what a link to it needs,
   * "gone" once it has been deleted (chats are kept only so long), and null
   * for a request noted before chats were.
   */
  conversation: { id: string; startedAt: string; messages: number } | "gone" | null;
}

/** Waiting first, then the rest, each newest first. */
export function splitReturns(rows: ChatReturnRow[]): { waiting: ChatReturnRow[]; answered: ChatReturnRow[] } {
  return {
    waiting: rows.filter((row) => row.state === "REQUESTED"),
    answered: rows.filter((row) => row.state !== "REQUESTED"),
  };
}
