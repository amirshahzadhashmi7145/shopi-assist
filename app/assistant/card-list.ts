/**
 * Takes a list of products off a reply when the cards under it show the
 * same thing.
 *
 * The assistant names each product by its exact title, which is how the
 * server knows which cards to show. Asked for a few watches it writes "Here
 * are a few:" and then each title with its price on a line of its own, and
 * the cards under the reply say all of that again, with pictures. So a run of
 * lines that each say nothing but a shown product's title and its price is
 * taken off the reply that is sent, and the sentence that announced it stays.
 *
 * It is taken off only when nothing is lost by it: a line that says anything
 * more (a size, "sold out", why it suits the shopper) keeps the whole list,
 * and so does a list with a line the cards do not cover. The transcript that
 * is saved keeps the reply as written, so the model still knows what it
 * named and in which order; the cards are put in that order, so "the second
 * one" is the same product to the shopper and to the model.
 *
 * Every widget draws the cards (they came with the first one), which is why
 * this needs no entry in what a widget says it can draw.
 *
 * Nothing here touches Shopify, the database or an LLM.
 */
import { LIST_ITEM } from "./choices";
import type { ProductCard } from "./types";

/** Lower case, formatting marks gone, a link down to its words, one space between words. */
function unmarked(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|[*`]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const CURRENCY_CODES: ReadonlySet<string> = (() => {
  try {
    return new Set(Intl.supportedValuesOf("currency").map((code) => code.toLowerCase()));
  } catch {
    return new Set(["usd", "eur", "gbp", "cad", "aud", "inr", "pkr", "aed", "sar", "jpy"]);
  }
})();

/** Words that go with a price and say nothing of their own: "from $9.95", "was $42.99". */
const PRICE_WORDS = /\b(?:from|starting|starts|at|was|now|price|priced|for|only|just|each|originally|regularly|usually|sale|on|reduced|down|to|rs)\b/g;

/** True when anything is said besides prices: any word left once the prices are gone. */
function saysMore(text: string): boolean {
  const rest = text
    // "24.95 XYZ" and "PKR 2,500": a currency's code beside a number.
    .replace(/\b([a-z]{3})\s?(?=\d)/g, (all, code: string) => (CURRENCY_CODES.has(code) ? " " : all))
    .replace(/(\d)\s?([a-z]{3})\b/g, (all, digit: string, code: string) => (CURRENCY_CODES.has(code) ? digit : all))
    .replace(/\p{Sc}/gu, " ")
    .replace(/\d[\d.,]*/g, " ")
    .replace(PRICE_WORDS, " ");
  return /[\p{L}\p{N}]/u.test(rest);
}

type Line =
  | { kind: "blank" | "price" | "item" | "text" }
  | { kind: "card"; card: ProductCard };

/**
 * The reply without its list of products, and the cards in the list's order.
 * Both come back as they were given when the list says anything the cards
 * do not, or when there is no such list.
 */
export function dropListedCards(reply: string, cards: ProductCard[]): { text: string; cards: ProductCard[] } {
  const same = { text: reply, cards };
  if (cards.length < 2) return same;
  // The longest title first: "Trail Mug XL" is not the "Trail Mug" with something said about it.
  const titled = cards
    .map((card) => ({ card, title: unmarked(card.title) }))
    .filter((entry) => entry.title)
    .sort((one, other) => other.title.length - one.title.length);

  const raw = reply.split("\n");
  const lines = raw.map((line): Line => {
    if (!line.trim()) return { kind: "blank" };
    const item = LIST_ITEM.exec(line);
    const words = unmarked(item ? item[1] : line);
    const found = titled.find((entry) => words.includes(entry.title));
    if (found) {
      if (!saysMore(words.replace(found.title, " "))) return { kind: "card", card: found.card };
    } else if (/\d/.test(words) && !saysMore(words)) {
      // A price on a line of its own belongs to a line above it, which could not be told here.
      return { kind: "price" };
    }
    return { kind: item ? "item" : "text" };
  });
  if (lines.some((line) => line.kind === "price")) return same;

  // The lines that only name a card have to stand together, as one list.
  const at = lines.flatMap((line, index) => (line.kind === "card" ? [index] : []));
  if (at.length < 2) return same;
  const first = at[0];
  const last = at[at.length - 1];
  const between = lines.slice(first, last + 1);
  if (between.some((line) => line.kind !== "card" && line.kind !== "blank")) return same;
  // A list that goes on with a line of another kind is left whole, not cut in half.
  const next = (from: number, step: 1 | -1): Line["kind"] | null => {
    for (let index = from; index >= 0 && index < lines.length; index += step) {
      if (lines[index].kind !== "blank") return lines[index].kind;
    }
    return null;
  };
  if (next(first - 1, -1) === "item" || next(last + 1, 1) === "item") return same;

  const listed: ProductCard[] = [];
  for (const line of between) {
    if (line.kind === "card" && !listed.some((card) => card.handle === line.card.handle)) listed.push(line.card);
  }
  // One product named twice is no list of products.
  if (listed.length < 2) return same;

  const text = [...raw.slice(0, first), "", ...raw.slice(last + 1)]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // A reply that was nothing but the list stays as written: something has to be said.
  if (!/\p{L}/u.test(text)) return same;
  return { text, cards: [...listed, ...cards.filter((card) => !listed.includes(card))] };
}
