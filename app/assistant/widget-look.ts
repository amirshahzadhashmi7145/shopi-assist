/**
 * How the chat widget looks on the storefront: its colour and the corner of
 * the page it sits in. The merchant picks the colour in the app's Settings;
 * the widget is told it with the rest of its settings, and the admin's
 * preview draws it. The corner is nobody's pick: it follows the language of
 * the page the shopper is reading, bottom left where that language is written
 * from right to left and bottom right otherwise. The widget works that out
 * itself, from the language Shopify says the page is in, so a shopper who
 * switches language sees it move. The admin's preview has no storefront page:
 * it follows the store's own language.
 *
 * The widget carries the same default colour, the same rule for the text on
 * the colour and the same rule for the corner. Tests keep the copies equal.
 *
 * Nothing here touches Shopify, the database or an LLM.
 */

/** A colour as the widget takes it: "#" and six hex digits, nothing else. */
const HEX = /^#[0-9a-f]{6}$/i;

export const isAccent = (value: unknown): value is string =>
  typeof value === "string" && HEX.test(value);

export const DEFAULT_ACCENT = "#1F3D2F";

export type WidgetPosition = "right" | "left";

/**
 * Languages written from right to left, for a runtime that cannot say which
 * way a language runs. Where it can (`Intl.Locale`), it is asked instead.
 */
const RIGHT_TO_LEFT = ["ar", "ckb", "dv", "fa", "he", "ks", "ps", "sd", "ug", "ur", "yi"];

/**
 * Whether a language is written from right to left: Arabic, Urdu, Hebrew,
 * Persian and so on. Takes a language as Shopify gives it ("AR", "PT_BR") or
 * as a page does ("ar", "pt-BR"). Anything else counts as left to right.
 */
export function isRightToLeft(language: string | undefined): boolean {
  const tag = (language ?? "").trim().replace(/_/g, "-");
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(tag)) return false;
  try {
    const locale = new Intl.Locale(tag) as Intl.Locale & {
      getTextInfo?: () => { direction?: string };
      textInfo?: { direction?: string };
    };
    const direction = (locale.getTextInfo?.() ?? locale.textInfo)?.direction;
    if (direction === "rtl" || direction === "ltr") return direction === "rtl";
  } catch {
    // Not a language the runtime knows: the list below decides.
  }
  return RIGHT_TO_LEFT.includes(tag.split("-")[0].toLowerCase());
}

/**
 * The corner the widget sits in: bottom right, and bottom left for a language
 * that runs from right to left, where a page is laid out the other way round.
 * The widget has the same rule (`positionFor` in shopi-assist.js).
 */
export const positionFor = (language: string | undefined): WidgetPosition =>
  isRightToLeft(language) ? "left" : "right";

/**
 * Black or white, whichever reads better on the colour. The widget works it
 * out the same way (`readableOn` in shopi-assist.js).
 */
export function readableOn(accent: string): "#111111" | "#ffffff" {
  if (!isAccent(accent)) return "#ffffff";
  const value = parseInt(accent.slice(1), 16);
  const [red, green, blue] = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
    const share = channel / 255;
    return share <= 0.03928 ? share / 12.92 : Math.pow((share + 0.055) / 1.055, 2.4);
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return luminance > 0.45 ? "#111111" : "#ffffff";
}
