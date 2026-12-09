/**
 * Writes the titles that are due for a few of the shop's customer chats and
 * answers with the titles they have: what the Conversations page asks after
 * it has drawn its list (`askTitles`). Data only, no page.
 *
 * It answers in plain JSON and never with an error of its own: a title that
 * cannot be had is simply not there, and the list keeps the first message.
 */
import type { ActionFunctionArgs } from "react-router";

import { writeTitles } from "../assistant/conversation-titles.server";
import db from "../db.server";
import { authenticate } from "../shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  // The shop comes from the authenticated session: only its own chats are titled,
  // whatever ids are sent.
  const { session } = await authenticate.admin(request);
  let ids: unknown[] = [];
  try {
    const body = (await request.json()) as { ids?: unknown } | null;
    if (Array.isArray(body?.ids)) ids = body.ids;
  } catch {
    // Not readable: nothing is asked for.
  }
  const titles = await writeTitles(db, session.shop, ids);
  return Response.json({ titles }, { headers: { "Cache-Control": "no-store" } });
};
