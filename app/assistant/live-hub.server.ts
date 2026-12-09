/**
 * Says, to whoever is listening, that something was written in a chat: the
 * way the admin's pages and a shopper's widget learn of a new message
 * without asking again and again. (They asked every few seconds; the
 * merchant wanted the asking gone, not a shorter wait.)
 *
 * It carries no message, and nothing of one: only which chat of which shop
 * changed, and whether it was a person at the store who wrote. Whoever hears
 * it then reads the chat the way it always did, through the same
 * authenticated read, so nothing reaches anybody by this road that the read
 * would not give them.
 *
 * It lives in the server's memory, for one server process: like the answers
 * kept for a repeated send (`same-send.ts`), it has to be kept where all of
 * them see it if the app is ever run as several. Until then one process is
 * a requirement, not a preference: a listener on another process is not
 * told, and since its connection is up it does not ask either, so it hears
 * of the write only when its connection is next opened, up to five minutes
 * later. A listener whose connection dropped is no worse off than before:
 * it asks on its own while its connection is not up.
 *
 * Whatever changes what a page shows of a chat says so here, not only a
 * message: a title, a verdict, an order tied to the chat, a return request
 * sent from it. A page that is listening reads on no timer, so a change
 * that is not told would wait for the next one that is.
 *
 * Telling never throws and never waits: a reply is never lost or held up
 * because somebody listening could not be told.
 */

/** Who wrote: a person at the store, or anything else (the customer, the assistant, a rating). */
export type LiveKind = "staff" | "chat";

type ChatListener = (kind: LiveKind) => void;
type ShopListener = (conversationId: string, kind: LiveKind) => void;

interface Hub {
  chats: Map<string, Set<ChatListener>>;
  shops: Map<string, Set<ShopListener>>;
}

declare global {
  // eslint-disable-next-line no-var
  var shopiLiveHub: Hub | undefined;
}

// One hub however often this module is loaded (the dev server loads it anew on every change).
const hub: Hub = (globalThis.shopiLiveHub ??= { chats: new Map(), shops: new Map() });

const chatKey = (shop: string, conversationId: string) => `${shop}\n${conversationId}`;

function listen<T>(map: Map<string, Set<T>>, key: string, listener: T): () => void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(listener);
  return () => {
    const had = map.get(key);
    if (!had) return;
    had.delete(listener);
    if (had.size === 0) map.delete(key);
  };
}

/** Hears of what is written in one chat of a shop. Gives the way to stop listening. */
export function onChat(shop: string, conversationId: string, listener: ChatListener): () => void {
  return listen(hub.chats, chatKey(shop, conversationId), listener);
}

/** Hears of what is written in any chat of a shop. Gives the way to stop listening. */
export function onShop(shop: string, listener: ShopListener): () => void {
  return listen(hub.shops, shop, listener);
}

/** How many are listening to one chat: a chat is not listened to without end. */
export function chatListeners(shop: string, conversationId: string): number {
  return hub.chats.get(chatKey(shop, conversationId))?.size ?? 0;
}

/** Something was written in a chat. Never throws. */
export function chatChanged(shop: string, conversationId: string, kind: LiveKind = "chat"): void {
  for (const listener of [...(hub.chats.get(chatKey(shop, conversationId)) ?? [])]) {
    try {
      listener(kind);
    } catch {
      // One listener that fails is no reason not to tell the next.
    }
  }
  for (const listener of [...(hub.shops.get(shop) ?? [])]) {
    try {
      listener(conversationId, kind);
    } catch {
      // As above.
    }
  }
}
