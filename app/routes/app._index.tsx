import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useOutletContext } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { getLlmStatus } from "../assistant/llm/index.server";
import { outcomeCounts } from "../assistant/resolution-ledger.server";
import { getSettings, getSetupState, setupProgress } from "../assistant/settings.server";
import { syncStoreFactsForPage } from "../assistant/store-facts.server";
import { chatAnalytics } from "../assistant/store.server";
import { readTokenRates } from "../assistant/usage";
import { usageCost } from "../assistant/usage.server";
import { ChatAnalyticsSection } from "../components/ChatAnalytics";
import { CountDot } from "../components/CountDot";
import { PAGE_WIDTH, PageColumns } from "../components/PageColumns";
import { activateWidgetUrl, useEmbedStatus } from "../components/useEmbedStatus";
import db from "../db.server";
import { factClients } from "../facts-clients.server";
import { authenticate } from "../shopify.server";
import type { AppFrameContext } from "./app";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin, redirect } = await authenticate.admin(request);
  const shop = session.shop;

  // First open after install: start with the setup tour.
  const setup = await getSetupState(shop);
  if (!setup.started) throw redirect("/app/setup");

  // Opening the app is a good moment to hear from Shopify again about the
  // store itself. Nothing on this page waits for the answer.
  void factClients(shop, admin)
    .then((clients) => syncStoreFactsForPage(shop, clients, { maxAgeMs: 60 * 1000 }))
    .catch(() => undefined);

  // Which model answers, and how it is connected, is the app operator's
  // business: the merchant is told only whether the assistant can answer,
  // and what its answers have cost.
  const llm = getLlmStatus();
  const [settings, analytics, outcomes, cost] = await Promise.all([
    getSettings(shop),
    chatAnalytics(db, shop),
    // How the chats of the same 30 days came out. Never a reason for the page to fail.
    outcomeCounts(db, shop, new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)),
    // Shown only when the price of an answer is known; the page never fails for it.
    readTokenRates(llm.model)
      ? usageCost(db, shop).catch((error: unknown) => {
          console.error(
            `[shopi-assist] could not read usage shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
          );
          return null;
        })
      : null,
  ]);
  if (!llm.ready) console.warn(`[shopi-assist] assistant not ready: ${llm.problem}`);

  return {
    shop,
    // The app's client id is public; it identifies the app in the deep link.
    // eslint-disable-next-line no-undef
    apiKey: process.env.SHOPIFY_API_KEY || "",
    chatEnabled: settings.enabled,
    setupCompleted: setup.completed,
    progress: setupProgress(settings),
    analytics,
    outcomes,
    cost,
    retentionDays: settings.retentionDays,
    llmReady: llm.ready,
  };
};

const SETUP_ITEMS = [
  { key: "policies", label: "Pick your return and shipping policies" },
  { key: "live", label: "Turn on the chat widget" },
] as const;

export default function Home() {
  const {
    shop,
    apiKey,
    chatEnabled,
    analytics,
    outcomes,
    cost,
    retentionDays,
    llmReady,
    setupCompleted,
    progress,
  } = useLoaderData<typeof loader>();
  const embedStatus = useEmbedStatus();
  // Return requests from the chat that are waiting for an answer: counted by
  // the frame around every page, shown here beside the app's name.
  const { waitingReturns } = useOutletContext<AppFrameContext>() ?? { waitingReturns: null };

  // Opens the theme editor with the widget already toggled on; the merchant
  // only has to press Save. Shopify does not let apps do this step for them.
  const activateUrl = activateWidgetUrl(shop, apiKey);
  const storefrontUrl = `https://${shop}`;

  const widgetLive = embedStatus === "active";

  // Beside the numbers, so the page fits on one screen: what is left to do
  // while the store is still setting up (what customers can ask, after
  // that), then the two steps and the way to the store assistant.
  const aside = (
    <>
      {setupCompleted ? (
        <s-section heading="What customers can ask">
          <s-unordered-list>
            <s-list-item>&quot;What are your best sellers?&quot;</s-list-item>
            <s-list-item>&quot;Do you have this in blue?&quot;</s-list-item>
            <s-list-item>&quot;What&apos;s your return policy?&quot;</s-list-item>
            <s-list-item>&quot;Add the small one to my cart&quot;</s-list-item>
          </s-unordered-list>
        </s-section>
      ) : (
        <s-section heading="Finish setting up your assistant">
          <s-stack direction="block" gap="base">
            <s-unordered-list>
              {SETUP_ITEMS.map((item) => (
                <s-list-item key={item.key}>
                  {item.label}{" "}
                  {(item.key === "live" ? widgetLive : progress[item.key]) ? (
                    <s-badge tone="success">Done</s-badge>
                  ) : (
                    <s-badge tone="neutral">Not yet</s-badge>
                  )}
                </s-list-item>
              ))}
            </s-unordered-list>
            <s-stack direction="inline" gap="small">
              <s-button href="/app/setup" variant="primary">
                Continue setup
              </s-button>
            </s-stack>
          </s-stack>
        </s-section>
      )}

      <s-section heading="Setup">
        <s-stack direction="block" gap="base">
          <s-stack direction="block" gap="small-200">
            <s-stack direction="inline" gap="small" alignItems="center">
              <s-heading>1. Turn on the chat widget</s-heading>
              {embedStatus === "checking" && (
                <s-spinner size="base" accessibilityLabel="Checking widget status" />
              )}
              {embedStatus === "active" && <s-badge tone="success">On</s-badge>}
              {embedStatus === "inactive" && <s-badge tone="warning">Off</s-badge>}
              {embedStatus === "unknown" && <s-badge tone="neutral">Status unavailable</s-badge>}
            </s-stack>
            <s-paragraph>
              The button opens your theme editor with the chat already switched on. Press{" "}
              <s-text type="strong">Save</s-text> there.
            </s-paragraph>
            <s-stack direction="inline" gap="small">
              <s-button
                href={activateUrl}
                target="_top"
                variant={widgetLive ? "secondary" : "primary"}
              >
                {widgetLive ? "Open widget settings in theme editor" : "Turn on chat widget"}
              </s-button>
              <s-button href={storefrontUrl} target="_blank" variant="tertiary">
                View storefront
              </s-button>
            </s-stack>
          </s-stack>

          <s-divider />

          <s-stack direction="block" gap="small-200">
            <s-stack direction="inline" gap="small" alignItems="center">
              <s-heading>2. Tune how it answers</s-heading>
              {chatEnabled ? (
                <s-badge tone="success">Chat enabled</s-badge>
              ) : (
                <s-badge tone="warning">Chat paused</s-badge>
              )}
            </s-stack>
            <s-paragraph>
              Switches and lists: nothing has to be typed.
            </s-paragraph>
            <s-stack direction="inline" gap="small">
              <s-button href="/app/settings">Open settings</s-button>
              <s-button href="/app/setup" variant="tertiary">
                Run the setup tour again
              </s-button>
            </s-stack>
          </s-stack>
        </s-stack>
      </s-section>

      <s-section heading="Ask about your store">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Answers staff questions from live store data: top sellers, sales, recent orders
            and low stock.
          </s-paragraph>
          <s-stack direction="inline" gap="small">
            <s-button href="/app/assistant">Open store assistant</s-button>
          </s-stack>
        </s-stack>
      </s-section>
    </>
  );

  return (
    <s-page heading="Shopi Assist" inlineSize={PAGE_WIDTH}>
      {!widgetLive && (
        <s-button slot="primary-action" variant="primary" href={activateUrl} target="_top">
          Turn on chat widget
        </s-button>
      )}
      {/* Shopify draws the page's own buttons in its title bar, from their words alone. */}
      {waitingReturns ? (
        <s-button slot="secondary-actions" href="/app/returns" tone="critical">
          {`Return requests (${waitingReturns})`}
        </s-button>
      ) : null}

      <PageColumns aside={aside}>
        {!llmReady && (
          <s-banner tone="warning" heading="The assistant can't answer right now">
            This is a problem on our side, not in your store, and nothing needs changing in
            your settings. Until it is fixed, customers who open the chat see a short message
            saying it is not available.
          </s-banner>
        )}

        <ChatAnalyticsSection
          analytics={analytics}
          outcomes={outcomes}
          cost={cost}
          retentionDays={retentionDays}
          notice={
            waitingReturns ? (
              <s-stack direction="inline" alignItems="center" gap="small-200">
                <s-stack direction="inline" alignItems="center">
                  <s-text>Return requests waiting</s-text>
                  <CountDot count={waitingReturns} label="return requests waiting for your answer" />
                </s-stack>
                <s-button href="/app/returns">Review</s-button>
              </s-stack>
            ) : undefined
          }
        />
      </PageColumns>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
