/**
 * The address of one of the app's own pages inside the Shopify admin, for a
 * link that opens it in a new browser tab.
 *
 * A page of the app only works inside the admin's frame: opened on its own
 * address in a new tab it has no session and lands on the sign-in page. So
 * a new tab is given the admin's address for the app, with the page's path
 * after it, which Shopify opens with the app in its frame on that page. The
 * app's key is public (the admin's pages are given it to start App Bridge).
 *
 * Null when either part is missing or the path is not one of the app's own:
 * the link is then left as an ordinary one, in the same tab.
 */
export function appPageInAdmin(shop: string, apiKey: string, path: string): string | null {
  if (typeof shop !== "string" || typeof apiKey !== "string" || typeof path !== "string") return null;
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(shop)) return null;
  if (!/^[a-z0-9]+$/i.test(apiKey)) return null;
  if (!path.startsWith("/app/") || path.includes("//")) return null;
  return `https://${shop}/admin/apps/${apiKey}${path}`;
}
