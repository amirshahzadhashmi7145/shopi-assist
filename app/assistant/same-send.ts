/**
 * One answer for one send.
 *
 * A message can reach the app twice: the request is sent again on its way
 * (by whatever carries it between the shopper's browser and the app) while
 * the first is still being answered, or its answer is lost on the way back
 * and the shopper presses "Try again". Answered twice, the first message of
 * a chat made two chats of one: the merchant saw the same conversation
 * listed twice, the first of them never continued. It was also paid for
 * twice.
 *
 * So a send is answered once. A second request for the same send waits for
 * the answer being made and is given that same answer; one that comes a
 * moment after the answer was given is given it again. "The same send" is
 * the same shop, audience, visitor, signed-in customer, conversation and
 * message, and the same id of the send where the widget gave one. A widget
 * too old to give one is still spared the two requests at once: it sends
 * nothing while it waits for an answer, so the same message twice at once is
 * never the shopper's doing. Only a send that named itself is remembered
 * once answered, since "yes" twice in a row is two messages unless the
 * widget says it is one.
 *
 * Kept in memory, for the same process and a couple of minutes: this is the
 * same turn answered once, not an answer kept for another turn. Nothing here
 * is stored, and a turn that failed is not remembered, so trying again asks
 * again.
 */
import { createHash } from "node:crypto";

/** How long the answer to a send that named itself is given again. */
export const SEND_KEPT_MS = 2 * 60_000;

/** The most answers kept at once: beyond that the oldest go first. */
const SENDS_KEPT = 2000;

/** The id a widget gives a send: its own random letters and digits. */
const SEND_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** The id of a send as the widget gave it, or null: anything else a browser sends is no id. */
export const readSendId = (value: unknown): string | null =>
  typeof value === "string" && SEND_ID.test(value) ? value : null;

/**
 * What tells one send from another. A hash, so that what was said is not
 * held a second time for as long as the answer is.
 */
export function sendKey(parts: {
  shop: string;
  audience: string;
  preview: boolean;
  visitorId: string;
  customerId: string | null;
  conversationId: string | null;
  sendId: string | null;
  message: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        parts.shop,
        parts.audience,
        parts.preview,
        parts.visitorId,
        parts.customerId ?? "",
        parts.conversationId ?? "",
        parts.sendId ?? "",
        parts.message,
      ]),
    )
    .digest("hex");
}

interface Send<T> {
  answer: Promise<T>;
  /** Until when the answer is given again once made. Being made: no end yet. */
  until: number;
}

export class SameSends<T> {
  private readonly sends = new Map<string, Send<T>>();

  constructor(private readonly clock: () => number = Date.now) {}

  /**
   * The answer to this send: the one being made or just given for the same
   * send (`repeated`), or else the one `work` makes now. `keep` says whether
   * it is given again once made; a failure is never kept.
   */
  async answer(key: string, keep: boolean, work: () => Promise<T>): Promise<{ value: T; repeated: boolean }> {
    const now = this.clock();
    const known = this.sends.get(key);
    if (known && known.until > now) return { value: await known.answer, repeated: true };

    this.forget(now);
    const send: Send<T> = { answer: work(), until: Infinity };
    this.sends.set(key, send);
    try {
      const value = await send.answer;
      if (keep) send.until = this.clock() + SEND_KEPT_MS;
      else if (this.sends.get(key) === send) this.sends.delete(key);
      return { value, repeated: false };
    } catch (error) {
      if (this.sends.get(key) === send) this.sends.delete(key);
      throw error;
    }
  }

  /** Drops what is no longer given again, and the oldest beyond what is kept. */
  private forget(now: number): void {
    for (const [key, send] of this.sends) {
      if (send.until <= now) this.sends.delete(key);
    }
    for (const key of this.sends.keys()) {
      if (this.sends.size < SENDS_KEPT) break;
      this.sends.delete(key);
    }
  }

  /** How many sends are held now: for tests. */
  get size(): number {
    return this.sends.size;
  }
}
