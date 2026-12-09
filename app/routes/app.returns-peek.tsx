/**
 * What the side panel on the Returns page shows for one return request: the
 * order it is for (read from Shopify now), or the chat it was sent from.
 * Data only, no page. The page names the request by the app's own row id and
 * never an order or a chat itself: both are looked up from that row, among
 * the authenticated shop's own. It answers in plain JSON and never with an
 * error of its own: what cannot be had is simply `null`, and the panel says
 * so without the page around it coming to any harm.
 */
import type { LoaderFunctionArgs } from "react-router";

import { isPeekKind } from "../assistant/chat-returns";
import { peekReturnChat, peekReturnOrder } from "../assistant/chat-returns.server";
import { toGraphqlFn } from "../assistant/shopify-clients.server";
import db from "../db.server";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // The shop comes from the authenticated session, never from the address.
  const { session, admin } = await authenticate.admin(request);
  const params = new URL(request.url).searchParams;
  const id = params.get("id");
  const show = params.get("show");
  const headers = { "Cache-Control": "no-store" };
  if (!isPeekKind(show)) return Response.json({ order: null, chat: null }, { headers });
  try {
    if (show === "order") {
      const order = await peekReturnOrder(db, session.shop, toGraphqlFn(admin, "Admin"), id);
      return Response.json({ order, chat: null }, { headers });
    }
    return Response.json({ order: null, chat: await peekReturnChat(db, session.shop, id) }, { headers });
  } catch (error) {
    // Which shop and what kind of failure: never the order, the chat or anything in them.
    console.error(
      `[shopi-assist] could not read a return's ${show} shop=${session.shop} error=${error instanceof Error ? error.name : "unknown"}`,
    );
    return Response.json({ order: null, chat: null }, { headers });
  }
};
