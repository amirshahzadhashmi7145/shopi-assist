import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate, POLARIS_URL } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  // eslint-disable-next-line no-undef
  return { apiKey: process.env.SHOPIFY_API_KEY || "", polarisUrl: POLARIS_URL };
};

export default function App() {
  const { apiKey, polarisUrl } = useLoaderData<typeof loader>();

  return (
    <AppProvider apiKey={apiKey} polarisUrl={polarisUrl}>
      <s-app-nav>
        <s-link href="/app">Home</s-link>
        <s-link href="/app/assistant">Store assistant</s-link>
        <s-link href="/app/conversations">Conversations</s-link>
        <s-link href="/app/returns">Returns</s-link>
        <s-link href="/app/settings">Settings</s-link>
        <s-link href="/app/setup">Setup tour</s-link>
      </s-app-nav>
      <Outlet />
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
