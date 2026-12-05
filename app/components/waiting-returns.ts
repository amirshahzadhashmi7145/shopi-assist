/**
 * Asks the app how many return requests are waiting for an answer.
 *
 * This is asked in the background, once a minute, for as long as the app is
 * open, so it must never be able to break the page it is asked from: a
 * request that fails (the network drops, the server restarts, the session
 * has to be renewed) gives `undefined`, and whatever was known is kept. It
 * is a plain request, not one of the router's own: a failed one of those is
 * handed to the page's error screen, which would then replace the whole app
 * (and lose unsaved settings) because a counter could not be read.
 *
 * In the Shopify admin, App Bridge signs requests made with `fetch` to the
 * app's own address, which is what the count's route authenticates.
 */
export const WAITING_RETURNS_PATH = "/app/returns-waiting";

/**
 * The Returns item in Shopify's sidebar. Shopify draws that menu from each
 * item's words and nothing else, so the red of the counter is a character in
 * the words: a red circle, then the number.
 */
export function returnsMenuLabel(waiting: number | null): string {
  return waiting ? `Returns \u{1F534} ${waiting > 99 ? "99+" : waiting}` : "Returns";
}

type Ask = (input: string, init?: RequestInit) => Promise<Response>;

/** The count, null when the app could not ask Shopify, undefined when the app could not be asked. */
export async function readWaitingReturns(ask: Ask = fetch): Promise<number | null | undefined> {
  try {
    const response = await ask(WAITING_RETURNS_PATH, { headers: { Accept: "application/json" } });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { waiting?: unknown } | null;
    const waiting = body?.waiting;
    if (waiting === null) return null;
    return typeof waiting === "number" && Number.isInteger(waiting) && waiting >= 0 ? waiting : undefined;
  } catch {
    return undefined;
  }
}
