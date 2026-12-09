/**
 * A ticket to listen: what lets a shopper's widget hold a connection open
 * to the app itself and be told that a person at the store has written in
 * its chat (`live.chat.tsx`), so it need not ask every few seconds.
 *
 * Everything else the widget does goes through Shopify's app proxy, whose
 * signature says which shop is asking. The proxy answers a request and is
 * done: it cannot hold a connection open. So the widget connects to the app
 * directly for this one thing, and the ticket stands in for the signature:
 * it is handed out only through the proxy, to the visitor whose chat it is
 * (`handleStaffPoll`), and is signed with the app's secret, which neither
 * the browser nor the model has.
 *
 * A ticket opens nothing but that listening. What comes down the connection
 * is only "something was written": no message and nothing of one. The
 * widget then asks for the messages through the proxy as it always did, by
 * shop and visitor. So a ticket in the wrong hands tells when a store wrote
 * in one chat, and nothing else, for a couple of hours.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface LiveTicket {
  shop: string;
  /** The conversation's id. */
  chat: string;
  /** When it stops working, in milliseconds since 1970. */
  exp: number;
}

export const LIVE_TICKET_MS = 2 * 60 * 60 * 1000;

const encode = (value: Buffer | string) => Buffer.from(value).toString("base64url");

// Its own words in the signature: a ticket is never taken for a grant to change an order, nor a grant for a ticket.
const signature = (body: string, secret: string): Buffer =>
  createHmac("sha256", secret).update(`shopi-assist-live.${body}`).digest();

export function signLiveTicket(ticket: LiveTicket, secret: string): string {
  const body = encode(JSON.stringify(ticket));
  return `${body}.${encode(signature(body, secret))}`;
}

/** The ticket inside a token, or null when it is malformed, was not signed by this app, or has run out. */
export function readLiveTicket(token: unknown, expected: { secret: string; now: number }): LiveTicket | null {
  if (typeof token !== "string" || token.length > 1000) return null;
  const [body, mac, ...rest] = token.split(".");
  if (!body || !mac || rest.length) return null;
  const given = Buffer.from(mac, "base64url");
  const wanted = signature(body, expected.secret);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  try {
    const ticket = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as LiveTicket;
    if (typeof ticket.shop !== "string" || !ticket.shop) return null;
    if (typeof ticket.chat !== "string" || !ticket.chat) return null;
    if (typeof ticket.exp !== "number" || ticket.exp <= expected.now) return null;
    return { shop: ticket.shop, chat: ticket.chat, exp: ticket.exp };
  } catch {
    return null;
  }
}

/** Where a widget listens, and the secret tickets are signed with: null where the server has either one missing. */
export function liveSetup(env: NodeJS.ProcessEnv = process.env): { url: string; secret: string } | null {
  const secret = env.SHOPIFY_API_SECRET;
  const app = (env.SHOPIFY_APP_URL ?? "").replace(/\/+$/, "");
  // A page served over https may only connect to https, and the widget takes no other address. The
  // server's own machine is let through for the checks that run the app there (`npm run smoke`).
  if (!secret || !/^(https:\/\/[a-z0-9.-]+|http:\/\/(127\.0\.0\.1|localhost))(:\d+)?$/i.test(app)) return null;
  return { url: `${app}${LIVE_CHAT_PATH}`, secret };
}

export const LIVE_CHAT_PATH = "/live/chat";
