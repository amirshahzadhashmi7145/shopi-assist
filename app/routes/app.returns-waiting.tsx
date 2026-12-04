/**
 * How many return requests from the chat are waiting for an answer: the
 * number on the app's counters. Data only, no page. Asked when the app
 * opens, when the merchant moves between its pages and once a minute after.
 */
import type { LoaderFunctionArgs } from "react-router";

import { countWaitingReturns } from "../assistant/chat-returns.server";
import { toGraphqlFn } from "../assistant/shopify-clients.server";
import db from "../db.server";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // The shop comes from the authenticated session: the count is that shop's own.
  const { session, admin } = await authenticate.admin(request);
  return { waiting: await countWaitingReturns(db, session.shop, toGraphqlFn(admin, "Admin")) };
};
