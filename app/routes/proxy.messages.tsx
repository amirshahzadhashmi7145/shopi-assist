/**
 * Storefront endpoint for what a person at the store has written in the
 * shopper's chat, reached only through Shopify's app proxy:
 *
 *   https://{shop}/apps/shopi-assist/messages  ->  {app}/proxy/messages
 *
 * The widget asks it every few seconds while a chat is under way. The shop
 * comes from Shopify's signature on the request; everything in the body is
 * untrusted, and only the asking visitor's own chat is read.
 */
import type { ActionFunctionArgs } from "react-router";

import { chatErrorResponse } from "../assistant/chat.server";
import {
  clientIp,
  errorJson,
  NO_STORE,
  readJsonBody,
  throughProxy,
} from "../assistant/proxy-request.server";
import { handleStaffPoll } from "../assistant/staff-poll.server";
import { authenticate } from "../shopify.server";

export const loader = async () => errorJson("invalid_request", "Method not allowed.", 405);

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") {
    return errorJson("invalid_request", "Method not allowed.", 405);
  }

  const { session } = await authenticate.public.appProxy(request);
  if (!session) {
    return errorJson("not_installed", "Chat is not available for this store.", 404);
  }

  const body = await readJsonBody(request);
  if (body instanceof Response) return body;

  try {
    const result = await handleStaffPoll({ shop: session.shop, body, ip: clientIp(request) });
    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    return throughProxy(chatErrorResponse(error));
  }
};
