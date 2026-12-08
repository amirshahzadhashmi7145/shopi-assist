/**
 * Asks the app for what a return's side panel shows: the order it is for, or
 * the chat it was sent from.
 *
 * With a plain `fetch`, never one of the router's fetchers: a fetcher's
 * failed request is handed to the page's error screen, and a panel that
 * could not be filled would then replace the whole Returns page. Here a
 * failure is `null`, and the panel says it could not be read.
 */
import type { ChatPeek, OrderPeek, PeekKind } from "../assistant/chat-returns";

export const RETURN_PEEK_PATH = "/app/returns-peek";

type Ask = (input: string, init?: RequestInit) => Promise<Response>;

export type ReturnPeek = { kind: "order"; order: OrderPeek } | { kind: "chat"; chat: ChatPeek };

/** What the panel shows, or null when it could not be had. Never throws. */
export async function readReturnPeek(id: string, show: PeekKind, ask: Ask = fetch): Promise<ReturnPeek | null> {
  try {
    const query = new URLSearchParams({ id, show });
    const response = await ask(`${RETURN_PEEK_PATH}?${query}`, { headers: { Accept: "application/json" } });
    if (!response.ok) return null;
    const body = (await response.json()) as { order?: unknown; chat?: unknown } | null;
    if (show === "order") {
      const order = body?.order as OrderPeek | null | undefined;
      return order && typeof order === "object" && Array.isArray(order.items) && Array.isArray(order.shipments)
        ? { kind: "order", order }
        : null;
    }
    const chat = body?.chat as ChatPeek | null | undefined;
    return chat && typeof chat === "object" && Array.isArray(chat.messages) ? { kind: "chat", chat } : null;
  } catch {
    return null;
  }
}
