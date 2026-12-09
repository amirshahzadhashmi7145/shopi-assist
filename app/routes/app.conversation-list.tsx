/**
 * The Conversations list as it stands now, for the page that has it open:
 * a chat a customer has just started, or one that has gone on, shows there
 * without the page being loaded again. Data only, no page.
 *
 * It is the page's own list, read the same way: the filters are read from
 * the address against their fixed lists, and only customer chats of the
 * signed-in shop are listed. It answers in plain JSON and never with an
 * error of its own: a list that could not be read leaves the page as it is.
 */
import type { LoaderFunctionArgs } from "react-router";

import { readFilters } from "../assistant/conversation-filters";
import { findConversations } from "../assistant/conversation-list.server";
import db from "../db.server";
import { authenticate } from "../shopify.server";

const NO_STORE = { "Cache-Control": "no-store" };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // The shop comes from the authenticated session: another shop's chats are never listed.
  const { session } = await authenticate.admin(request);
  try {
    const filters = readFilters(new URL(request.url).searchParams);
    const { rows, matching, total } = await findConversations(db, session.shop, filters);
    return Response.json({ list: { rows, matching, total } }, { headers: NO_STORE });
  } catch (error) {
    // What was searched for is not logged.
    console.error(
      `[shopi-assist] could not read the conversations list shop=${session.shop} error=${error instanceof Error ? error.name : "unknown"}`,
    );
    return Response.json({ list: null }, { headers: NO_STORE });
  }
};
