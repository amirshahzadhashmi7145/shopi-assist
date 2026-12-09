/**
 * Asks the app for the open chat as it stands now, and sends a message a
 * person at the store wrote in it.
 *
 * Both are plain requests, not the router's own: a failed one of those is
 * handed to the page's error screen, which would replace the whole page, and
 * what was typed with it, because a chat could not be read or a message not
 * sent. A request that fails gives `null`, or the reason in words.
 *
 * In the Shopify admin, App Bridge signs requests made with `fetch` to the
 * app's own address, which is what the route authenticates.
 */
import { STAFF_REPLY_ERRORS, speakerOf, type ThreadMessage } from "../assistant/staff-replies";

export const CONVERSATION_THREAD_PATH = "/app/conversation-thread";

type Ask = (input: string, init?: RequestInit) => Promise<Response>;

function readMessage(value: unknown): ThreadMessage | null {
  const one = value as Partial<ThreadMessage> | null;
  if (!one || typeof one !== "object") return null;
  if (typeof one.id !== "string" || typeof one.content !== "string" || typeof one.at !== "string") return null;
  return { id: one.id, role: speakerOf(String(one.role)), content: one.content, at: one.at };
}

/** The messages of a chat as they stand now, or null when they could not be had. */
export async function readOpenThread(id: string, ask: Ask = fetch): Promise<ThreadMessage[] | null> {
  try {
    const response = await ask(`${CONVERSATION_THREAD_PATH}?${new URLSearchParams({ id })}`, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { thread?: { id?: unknown; messages?: unknown } | null } | null;
    const thread = body?.thread;
    // Only the chat that was asked about.
    if (!thread || thread.id !== id || !Array.isArray(thread.messages)) return null;
    const messages = thread.messages.map(readMessage);
    return messages.every((message): message is ThreadMessage => message !== null) ? messages : null;
  } catch {
    return null;
  }
}

export type SentReply = { ok: true; message: ThreadMessage } | { ok: false; error: string };

/** Sends a message into a chat. Never throws: what went wrong is said in words. */
export async function sendStaffReply(id: string, text: string, ask: Ask = fetch): Promise<SentReply> {
  try {
    const response = await ask(CONVERSATION_THREAD_PATH, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ id, text }),
    });
    if (!response.ok) return { ok: false, error: STAFF_REPLY_ERRORS.failed };
    const body = (await response.json()) as { ok?: unknown; message?: unknown; error?: unknown } | null;
    const message = body?.ok === true ? readMessage(body.message) : null;
    if (message) return { ok: true, message };
    return { ok: false, error: typeof body?.error === "string" && body.error ? body.error : STAFF_REPLY_ERRORS.failed };
  } catch {
    return { ok: false, error: STAFF_REPLY_ERRORS.failed };
  }
}
