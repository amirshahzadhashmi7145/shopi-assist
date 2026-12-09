/**
 * Keeps the Conversations list up to date while the page is open: a chat a
 * customer has just started appears in it, and one that goes on moves up,
 * without the page being loaded again. (The open chat already showed new
 * messages as they came; the list beside it did not, and a new chat was
 * seen only after a reload.)
 *
 * The list is asked for again every few seconds with a plain request, not
 * one of the router's own: a failed one of those is handed to the page's
 * error screen, which would replace the whole page, and a message being
 * typed with it, because a list could not be read. A request that fails
 * gives `null`, and the list stays as it is.
 *
 * In the Shopify admin, App Bridge signs requests made with `fetch` to the
 * app's own address, which is what the route authenticates.
 */
import { useEffect, useRef, useState } from "react";

import type { ConversationSummary } from "../assistant/conversation-list.server";
import { readWhenTold, type Live } from "./live";

export const CONVERSATION_LIST_PATH = "/app/conversation-list";

/** How often the list is read again while the page is being looked at. */
export const LIST_REFRESH_MS = 5000;
/** Told of many messages at once, the list is read no more often than this. */
export const TOLD_GAP_MS = 1000;

export interface ListedConversations {
  rows: ConversationSummary[];
  /** How many chats fit what is picked. */
  matching: number;
  /** How many chats the shop has in all. */
  total: number;
}

type Ask = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The list for what is picked in the page's address (`query`: the filters
 * as `filterQuery` writes them, "" for none), or null when it could not be had.
 */
export async function readConversationList(query: string, ask: Ask = fetch): Promise<ListedConversations | null> {
  try {
    const response = await ask(`${CONVERSATION_LIST_PATH}${query}`, { headers: { Accept: "application/json" } });
    if (!response.ok) return null;
    const body = (await response.json()) as { list?: Partial<ListedConversations> | null } | null;
    const list = body?.list;
    if (!list || !Array.isArray(list.rows)) return null;
    if (typeof list.matching !== "number" || typeof list.total !== "number") return null;
    if (!list.rows.every((row) => row && typeof row === "object" && typeof row.id === "string")) return null;
    return { rows: list.rows, matching: list.matching, total: list.total };
  } catch {
    return null;
  }
}

/**
 * The list to show: as the page was loaded with it, then as the app says
 * it stands. What was read on top of one load is dropped at the next (the
 * filters changed, a chat was opened): a list read for other filters, or
 * before a newer load, is never put over it.
 */
export function useLiveList(
  loaded: ListedConversations,
  query: string,
  read: (query: string) => Promise<ListedConversations | null> = readConversationList,
  /**
   * The app saying that something was written (`live.ts`). With it the list is
   * read when the app says so, and on its own only while that connection is
   * not up; without it, every few seconds as before.
   */
  nudges?: Live,
): ListedConversations {
  const [live, setLive] = useState<{ over: ConversationSummary[]; list: ListedConversations } | null>(null);
  const rows = loaded.rows;
  const current = useRef(rows);
  const shown = live && live.over === rows ? live.list : loaded;
  const drawn = useRef(shown);
  useEffect(() => {
    current.current = rows;
    drawn.current = shown;
  });
  useEffect(() => {
    let gone = false;
    const look = async () => {
      // A page nobody is looking at asks nothing.
      if (document.visibilityState === "hidden") return;
      const over = current.current;
      const list = await read(query);
      if (gone || !list || over !== current.current) return;
      // Nothing new: the page is not drawn again for it.
      if (JSON.stringify(list) === JSON.stringify(drawn.current)) return;
      setLive({ over, list });
    };
    // Told by the app that a chat was written in, or that it can tell again: read now.
    const whenTold = readWhenTold(look, TOLD_GAP_MS);
    const unwatch = nudges?.watch(whenTold.told);
    // Asked on its own only while the app cannot say: the asking is the fallback, not the rule.
    const timer = setInterval(() => {
      if (!nudges?.up()) void look();
    }, LIST_REFRESH_MS);
    // Looked at again after a while away: asked at once.
    const seen = () => {
      if (!nudges?.up()) void look();
    };
    document.addEventListener("visibilitychange", seen);
    return () => {
      gone = true;
      unwatch?.();
      whenTold.stop();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [query, read, nudges]);
  return shown;
}
