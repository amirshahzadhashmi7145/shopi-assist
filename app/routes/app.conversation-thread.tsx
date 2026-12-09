/**
 * The open chat on the Conversations page, as it stands now, and the way a
 * person at the store writes in it. Data only, no page.
 *
 * Asked for the chat (`readOpenThread`), it gives the messages of that
 * customer chat of the signed-in shop, so the page shows what the customer
 * wrote since it was drawn. Sent a message (`sendStaffReply`), it keeps it in
 * that chat, from which moment the assistant no longer replies there.
 *
 * It answers in plain JSON and never with an error of its own: the page that
 * asks must not be replaced because a chat could not be read or a message
 * not sent.
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";

import { STAFF_REPLY_ERRORS } from "../assistant/staff-replies";
import { readThread, sendStaffMessage } from "../assistant/staff-replies.server";
import db from "../db.server";
import { authenticate } from "../shopify.server";

const NO_STORE = { "Cache-Control": "no-store" };
const failed = (what: string, shop: string, error: unknown) =>
  console.error(`[shopi-assist] ${what} shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`);

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // The shop comes from the authenticated session: another shop's chat is not found.
  const { session } = await authenticate.admin(request);
  const id = new URL(request.url).searchParams.get("id");
  try {
    return Response.json({ thread: await readThread(db, session.shop, id) }, { headers: NO_STORE });
  } catch (error) {
    failed("could not read the open conversation", session.shop, error);
    return Response.json({ thread: null }, { headers: NO_STORE });
  }
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  let body: { id?: unknown; text?: unknown } | null = null;
  try {
    body = (await request.json()) as { id?: unknown; text?: unknown } | null;
  } catch {
    // Not readable: nothing is sent.
  }
  try {
    return Response.json(await sendStaffMessage(db, session.shop, body?.id, body?.text), { headers: NO_STORE });
  } catch (error) {
    failed("could not send a staff message", session.shop, error);
    return Response.json({ ok: false, error: STAFF_REPLY_ERRORS.failed }, { headers: NO_STORE });
  }
};
