/**
 * Conversations: what customers asked in the storefront chat and what the
 * assistant answered. A bar narrows the list (words that were said, when,
 * the rating, signed in or not, an order that came up); the list is on the
 * left and the conversation that is open on the right.
 *
 * What is picked lives in the page's address, so a view can be kept, shared
 * with a colleague or gone back to.
 */
import { useEffect, useRef, useState } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigation, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import {
  filterQuery,
  LIST_MAX,
  LIST_STEP,
  NO_FILTERS,
  readFilters,
  type ConversationFilters,
} from "../assistant/conversation-filters";
import { findConversations, readConversation } from "../assistant/conversation-list.server";
import { TITLES_PER_REQUEST } from "../assistant/conversation-titles";
import { getSettings } from "../assistant/settings.server";
import { ratingCounts } from "../assistant/store.server";
import {
  ConversationFiltersBar,
  ConversationsInbox,
  type FilterName,
} from "../components/ConversationsInbox";
import { readConversationList, useLiveList } from "../components/conversation-list";
import { readOpenThread, sendStaffReply } from "../components/conversation-thread";
import { askTitles } from "../components/conversation-titles";
import { live } from "../components/live";
import { PAGE_WIDTH, PageColumns } from "../components/PageColumns";
import db from "../db.server";
import { authenticate } from "../shopify.server";

/** How long after the last key a search is run. */
const SEARCH_PAUSE_MS = 350;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // Everything below is scoped to the authenticated shop: another shop's
  // conversation id finds nothing.
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const params = new URL(request.url).searchParams;
  const filters = readFilters(params);
  const id = params.get("id");

  const [list, open, settings, ratings] = await Promise.all([
    findConversations(db, shop, filters),
    id ? readConversation(db, shop, id) : null,
    getSettings(shop),
    ratingCounts(db, shop),
  ]);
  return {
    shop,
    filters,
    ...list,
    open,
    missing: Boolean(id) && !open,
    ratings,
    ratingsOn: settings.chatRatings,
    retentionDays: settings.retentionDays,
  };
};

export default function Conversations() {
  const data = useLoaderData<typeof loader>();
  const { filters, open } = data;
  const [, setParams] = useSearchParams();
  const navigation = useNavigation();
  const [resetKey, setResetKey] = useState(0);
  const pause = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(pause.current), []);

  // The list and the open conversation both follow the page's address.
  const go = (next: ConversationFilters, id: string | null | undefined) =>
    setParams(new URLSearchParams(filterQuery(next, id)), { replace: true, preventScrollReset: true });

  const onFilter = (name: FilterName, value: string) => {
    clearTimeout(pause.current);
    // A new list starts from its first fifty again.
    const next = readFilters(
      new URLSearchParams(filterQuery({ ...filters, [name]: value, show: LIST_STEP }).slice(1)),
    );
    if (name === "q") pause.current = setTimeout(() => go(next, open?.id), SEARCH_PAUSE_MS);
    else go(next, open?.id);
  };

  // The list as it stands now: a chat a customer has just started shows
  // without the page being loaded again.
  const query = filterQuery(filters);
  const list = useLiveList({ rows: data.rows, matching: data.matching, total: data.total }, query, readConversationList, live);
  const total = list.total;

  // Escape puts the open conversation away, as the close button does.
  const openId = open?.id;
  useEffect(() => {
    if (!openId) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setParams(new URLSearchParams(query), { replace: true, preventScrollReset: true });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openId, query, setParams]);

  // Titles that are due are asked for once the list is drawn, a few at a time,
  // and put in as they come. Each chat is asked about once for as long as the
  // page is open; one that could not be had keeps its first message.
  const [titles, setTitles] = useState<Record<string, string>>({});
  const asked = useRef(new Set<string>());
  const due = list.rows
    .filter((row) => row.titleDue)
    .map((row) => row.id)
    .join(",");
  useEffect(() => {
    let left = false;
    void (async () => {
      // A list that changes meanwhile starts its own round: this one stops
      // after the few it is on, and the next asks for what is still not asked.
      while (!left) {
        const ids = due
          .split(",")
          .filter((id) => id && !asked.current.has(id))
          .slice(0, TITLES_PER_REQUEST);
        if (ids.length === 0) return;
        for (const id of ids) asked.current.add(id);
        const found = await askTitles(ids);
        // The app could not be asked: the rest are left as they are.
        if (!found) return;
        if (Object.keys(found).length) setTitles((known) => ({ ...known, ...found }));
      }
    })();
    return () => {
      left = true;
    };
  }, [due]);
  const rows = list.rows.map((row) => (titles[row.id] ? { ...row, title: titles[row.id] } : row));

  const clear = () => {
    clearTimeout(pause.current);
    setResetKey((key) => key + 1);
    go(NO_FILTERS, open?.id);
  };
  // A store with no conversations yet has nothing to narrow.
  const empty = total === 0;

  return (
    <s-page heading="Conversations" inlineSize={PAGE_WIDTH}>
      <PageColumns
        top={
          empty ? undefined : (
            <ConversationFiltersBar filters={filters} resetKey={resetKey} onFilter={onFilter} onClear={clear} />
          )
        }
      >
        {empty ? (
          <s-section heading="No conversations yet">
            <s-stack direction="block" gap="base">
              <s-paragraph>
                Once customers start chatting on your storefront, their conversations appear
                here so you can see what they ask about.
              </s-paragraph>
              <s-stack direction="inline" gap="small">
                <s-button href="/app">Check widget setup</s-button>
              </s-stack>
            </s-stack>
          </s-section>
        ) : (
          <ConversationsInbox
            {...data}
            rows={rows}
            matching={list.matching}
            total={list.total}
            busy={navigation.state === "loading"}
            resetKey={resetKey}
            hrefFor={(id) => `/app/conversations${filterQuery(filters, id)}`}
            onFilter={onFilter}
            onOpen={(id) => go(filters, id)}
            onClose={() => go(filters, null)}
            onClear={clear}
            onMore={() => go({ ...filters, show: Math.min(LIST_MAX, filters.show + LIST_STEP) }, open?.id)}
            readThread={readOpenThread}
            live={live}
            sendReply={sendStaffReply}
          />
        )}
      </PageColumns>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
