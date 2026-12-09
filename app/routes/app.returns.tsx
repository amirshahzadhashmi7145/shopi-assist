/**
 * Returns: the return requests customers sent from the chat, in one place.
 * A list of them, and the one that is picked laid out beside it the way
 * Shopify lays out an order, with an Approve and a Decline button.
 *
 * In Shopify's own orders list a return request is hard to pick out. This
 * page lists the ones the chat sent (the app notes each as it sends it) and
 * reads how each stands from Shopify every time it is opened. Which request
 * is picked is kept in the page's address (`?id=`, the app's own row id), so
 * a reload or the Back button shows the same one.
 */
import { useEffect } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData, useOutletContext, useSearchParams } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import {
  approveChatReturn,
  declineChatReturn,
  listChatReturns,
  type ReturnAnswer,
} from "../assistant/chat-returns.server";
import { toGraphqlFn } from "../assistant/shopify-clients.server";
import { appPageInAdmin } from "../components/app-links";
import { readOpenThread, sendStaffReply } from "../components/conversation-thread";
import { live as nudges } from "../components/live";
import { PAGE_WIDTH, PageColumns } from "../components/PageColumns";
import { readReturnPeek } from "../components/return-peek";
import { ReturnsBoard } from "../components/ReturnsBoard";
import db from "../db.server";
import { authenticate } from "../shopify.server";
import type { AppFrameContext } from "./app";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const { rows, live } = await listChatReturns(db, session.shop, toGraphqlFn(admin, "Admin"));
  // The app's public key, for the address of the app's own pages in the admin (a link in a new tab).
  return { shop: session.shop, apiKey: process.env.SHOPIFY_API_KEY || "", rows, live };
};

interface ActionResult {
  ok: boolean;
  done?: "approved" | "declined";
  error?: string;
}

function refusal(answer: Exclude<ReturnAnswer, { ok: true }>): string {
  if (answer.why === "not_found") return "That request is no longer on this list. Reload the page.";
  return answer.detail
    ? `Shopify did not accept it: ${answer.detail}`
    : "Shopify did not accept it. Open the order in Shopify to see how the request stands.";
}

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  // The shop comes from the authenticated session, never from the form, and
  // the request named must be one of that shop's own.
  const { session, admin } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent !== "approve" && intent !== "decline") return { ok: false, error: "Nothing was changed." };

  const client = toGraphqlFn(admin, "Admin");
  try {
    const answer =
      intent === "approve"
        ? await approveChatReturn(db, session.shop, client, form.get("id"))
        : await declineChatReturn(db, session.shop, client, form.get("id"), {
            reason: form.get("reason"),
            note: form.get("note"),
          });
    if (!answer.ok) return { ok: false, error: refusal(answer) };
    return { ok: true, done: intent === "approve" ? "approved" : "declined" };
  } catch (error) {
    console.error(
      `[shopi-assist] could not answer a return shop=${session.shop} intent=${intent} error=${error instanceof Error ? error.name : "unknown"}`,
    );
    return { ok: false, error: "Shopify couldn't be reached. Nothing was changed. Try again." };
  }
};

/**
 * Picking another request changes only the address's `id`: everything the
 * page shows was read already, so Shopify is not asked again for it. An
 * answer given (a form post) and any other move still read afresh.
 */
export function shouldRevalidate({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs): boolean {
  if (formMethod && formMethod !== "GET") return defaultShouldRevalidate;
  const without = (url: URL) => {
    const params = new URLSearchParams(url.search);
    params.delete("id");
    return `${url.pathname}?${params}`;
  };
  if (currentUrl.search !== nextUrl.search && without(currentUrl) === without(nextUrl)) return false;
  return defaultShouldRevalidate;
}

/** The page's address with this request picked, keeping whatever else the address holds. */
export function returnHref(search: string, id: string): string {
  const params = new URLSearchParams(search);
  params.set("id", id);
  return `?${params}`;
}

export default function Returns() {
  const { shop, apiKey, rows, live } = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const answer = useFetcher<typeof action>({ key: "return-answer" });
  const shopify = useAppBridge();

  const busy = answer.state !== "idle";
  const busyId = busy ? String(answer.formData?.get("id") ?? "") || null : null;

  // The frame's own function, the same one on every draw: the counter in the
  // menu and on the pages is asked for again as soon as an answer is given,
  // not a minute later.
  const refreshWaitingReturns = useOutletContext<AppFrameContext | undefined>()?.refreshWaitingReturns;

  useEffect(() => {
    if (answer.state === "idle" && answer.data?.done) {
      shopify.toast.show(answer.data.done === "approved" ? "Return approved" : "Return declined");
      refreshWaitingReturns?.();
    }
  }, [answer.state, answer.data, shopify, refreshWaitingReturns]);

  return (
    <s-page heading="Returns" inlineSize={PAGE_WIDTH}>
      <PageColumns>
        <ReturnsBoard
          shop={shop}
          rows={rows}
          live={live}
          openId={params.get("id")}
          hrefFor={(id) => returnHref(params.toString(), id)}
          onOpen={(id) => {
            const next = new URLSearchParams(params);
            next.set("id", id);
            setParams(next, { replace: true, preventScrollReset: true });
          }}
          busyId={busyId}
          error={!busy && answer.data?.ok === false ? (answer.data.error ?? "") : ""}
          onApprove={(id) => {
            if (!busy) answer.submit({ intent: "approve", id }, { method: "POST" });
          }}
          onDecline={(id, reason, note) => {
            if (!busy) answer.submit({ intent: "decline", id, reason, note }, { method: "POST" });
          }}
          // The order and the chat open in a panel beside the request: the merchant stays here.
          readPeek={readReturnPeek}
          // The chat in that panel is kept as it stands and can be written in, as on Conversations.
          readThread={readOpenThread}
          nudges={nudges}
          sendReply={sendStaffReply}
          // "Open in Conversations" opens in a new tab, which has to be the app inside the admin.
          newTabHref={(path) => appPageInAdmin(shop, apiKey, path)}
        />
      </PageColumns>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
