import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useEffect, useState } from "react";
import { Outlet, useLoaderData, useLocation, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { readWaitingReturns, returnsMenuLabel } from "../components/waiting-returns";
import { authenticate, POLARIS_URL } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  // eslint-disable-next-line no-undef
  return { apiKey: process.env.SHOPIFY_API_KEY || "", polarisUrl: POLARIS_URL };
};

/** What every page of the app is handed by the frame around it. */
export interface AppFrameContext {
  /** Return requests from the chat waiting for an answer; null while not known. */
  waitingReturns: number | null;
}

/** How often the count of waiting return requests is asked for again. */
const COUNT_EVERY_MS = 60_000;

export default function App() {
  const { apiKey, polarisUrl } = useLoaderData<typeof loader>();
  const { pathname } = useLocation();
  // Asked apart from the pages, so no page waits for it: when the app opens,
  // on each move to another page (an answer may just have been given), and
  // once a minute while the app is in view. A count that could not be read
  // changes nothing: what was known stays, and the app carries on.
  const [waitingReturns, setWaitingReturns] = useState<number | null>(null);
  useEffect(() => {
    let current = true;
    let asked = 0;
    const ask = () => {
      asked += 1;
      const mine = asked;
      void readWaitingReturns().then((waiting) => {
        // Only a number, and only the answer to the latest question: a
        // slow earlier answer does not put an old count back, and a count
        // Shopify could not give leaves the last one standing.
        if (current && mine === asked && typeof waiting === "number") setWaitingReturns(waiting);
      });
    };
    ask();
    const again = setInterval(() => {
      if (document.visibilityState === "visible") ask();
    }, COUNT_EVERY_MS);
    return () => {
      current = false;
      clearInterval(again);
    };
  }, [pathname]);

  return (
    <AppProvider apiKey={apiKey} polarisUrl={polarisUrl}>
      <s-app-nav>
        <s-link href="/app">Home</s-link>
        <s-link href="/app/assistant">Store assistant</s-link>
        <s-link href="/app/conversations">Conversations</s-link>
        {/* Shopify's menu takes words only: the count, and its red, go into the label.
            A new label is a new item, so Shopify's menu is told of every change. */}
        <s-link key={returnsMenuLabel(waitingReturns)} href="/app/returns">
          {returnsMenuLabel(waitingReturns)}
        </s-link>
        <s-link href="/app/settings">Settings</s-link>
        <s-link href="/app/setup">Setup tour</s-link>
      </s-app-nav>
      <Outlet context={{ waitingReturns } satisfies AppFrameContext} />
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
