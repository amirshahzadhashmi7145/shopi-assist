/**
 * Tells a shopper's widget that a person at the store has written in its
 * chat, over a connection that stays open, so the widget need not ask every
 * few seconds. The one thing the widget does not do through Shopify's app
 * proxy, which cannot hold a connection open: see `live-ticket.server.ts`
 * for what stands in for the proxy's signature.
 *
 * It says only that something was written, never what: the widget then asks
 * for the messages through the proxy, by shop and visitor, as before. It
 * speaks only of the one chat the ticket names. Without a ticket that
 * holds, it answers with nothing (which also tells the browser not to try
 * again), and a widget that cannot listen goes on asking.
 */
import type { LoaderFunctionArgs } from "react-router";

import { chatListeners, onChat } from "../assistant/live-hub.server";
import { LIVE_STREAM_MS, liveStream } from "../assistant/live-stream.server";
import { liveSetup, readLiveTicket } from "../assistant/live-ticket.server";

/** One chat is one shopper, in a few tabs at most: more connections than that are not theirs. */
const LISTENERS_PER_CHAT = 6;

// A storefront page is on the shop's own address, not the app's: the browser asks for this before it
// lets the page listen. Nothing rides on it: no cookie is sent or read, and the ticket is the only key.
const ANYWHERE = { "Access-Control-Allow-Origin": "*" };
const nothing = () => new Response(null, { status: 204, headers: { ...ANYWHERE, "Cache-Control": "no-store" } });

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const setup = liveSetup();
  if (!setup) return nothing();
  const ticket = readLiveTicket(new URL(request.url).searchParams.get("t"), {
    secret: setup.secret,
    now: Date.now(),
  });
  if (!ticket) return nothing();
  if (chatListeners(ticket.shop, ticket.chat) >= LISTENERS_PER_CHAT) return nothing();
  return liveStream(
    request,
    // Only a person's message is news to the widget: it has its own and the assistant's already.
    (send) => onChat(ticket.shop, ticket.chat, (kind) => kind === "staff" && send("staff", "1")),
    // Not held open past what the ticket allows.
    { headers: ANYWHERE, maxMs: Math.min(LIVE_STREAM_MS, Math.max(1, ticket.exp - Date.now())) },
  );
};
