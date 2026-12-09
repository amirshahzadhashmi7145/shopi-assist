/**
 * Tells the admin's pages that something was written in one of the shop's
 * chats, over a connection that stays open (`liveStream`), so that the
 * Conversations page and the chat's panel on the Returns page need not ask
 * every few seconds. Data only, no page.
 *
 * It says which chat, and nothing of what was written: the page then reads
 * the list or the chat as it always did. Only the signed-in shop's chats
 * are spoken of. It never answers with an error of its own: a page that
 * cannot listen goes on asking, as before.
 */
import type { LoaderFunctionArgs } from "react-router";

import { onShop } from "../assistant/live-hub.server";
import { liveStream } from "../assistant/live-stream.server";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // The shop comes from the authenticated session: another shop's chats are never spoken of.
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  return liveStream(request, (send) => onShop(shop, (conversationId) => send("chat", conversationId)));
};
