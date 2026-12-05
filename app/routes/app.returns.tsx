/**
 * Returns: the return requests customers sent from the chat, in one place,
 * each with an Approve and a Decline button.
 *
 * In Shopify's own orders list a return request is hard to pick out. This
 * page lists the ones the chat sent (the app notes each as it sends it) and
 * reads how each stands from Shopify every time it is opened.
 */
import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useOutletContext } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import {
  approveChatReturn,
  declineChatReturn,
  listChatReturns,
  type ReturnAnswer,
} from "../assistant/chat-returns.server";
import { toGraphqlFn } from "../assistant/shopify-clients.server";
import { PAGE_WIDTH, PageColumns } from "../components/PageColumns";
import { ReturnsBoard } from "../components/ReturnsBoard";
import db from "../db.server";
import { authenticate } from "../shopify.server";
import type { AppFrameContext } from "./app";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const { rows, live } = await listChatReturns(db, session.shop, toGraphqlFn(admin, "Admin"));
  return { shop: session.shop, rows, live };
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

export default function Returns() {
  const { shop, rows, live } = useLoaderData<typeof loader>();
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
          busyId={busyId}
          error={!busy && answer.data?.ok === false ? (answer.data.error ?? "") : ""}
          onApprove={(id) => {
            if (!busy) answer.submit({ intent: "approve", id }, { method: "POST" });
          }}
          onDecline={(id, reason, note) => {
            if (!busy) answer.submit({ intent: "decline", id, reason, note }, { method: "POST" });
          }}
        />
      </PageColumns>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
