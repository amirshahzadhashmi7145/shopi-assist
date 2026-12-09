/**
 * Asks the app to write the titles that are due for a few chats in the
 * Conversations list, and gives the titles it answers with, by chat.
 *
 * Asked in the background once the list is drawn, so it must never be able
 * to break the page: a request that fails gives `undefined`, and the list
 * keeps what it shows. It is a plain request, not one of the router's own: a
 * failed one of those is handed to the page's error screen, which would
 * replace the whole list because a title could not be had.
 *
 * In the Shopify admin, App Bridge signs requests made with `fetch` to the
 * app's own address, which is what the route authenticates.
 */
export const CONVERSATION_TITLES_PATH = "/app/conversation-titles";

type Ask = (input: string, init?: RequestInit) => Promise<Response>;

export async function askTitles(
  ids: readonly string[],
  ask: Ask = fetch,
): Promise<Record<string, string> | undefined> {
  try {
    const response = await ask(CONVERSATION_TITLES_PATH, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { titles?: unknown } | null;
    const sent = body?.titles;
    if (!sent || typeof sent !== "object" || Array.isArray(sent)) return undefined;
    const titles: Record<string, string> = {};
    for (const [id, title] of Object.entries(sent)) {
      // Only for chats that were asked about, and only words.
      if (ids.includes(id) && typeof title === "string" && title.trim()) titles[id] = title.trim();
    }
    return titles;
  } catch {
    return undefined;
  }
}
