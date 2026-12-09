/** A list of products in a reply, and the cards under it that say the same. */
import { describe, expect, it } from "vitest";

import { dropListedCards } from "../app/assistant/card-list";
import type { ProductCard } from "../app/assistant/types";

const card = (title: string, amount = "10.0"): ProductCard => ({
  id: `gid://shopify/Product/${title.length}${amount}`,
  title,
  handle: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  url: null,
  imageUrl: null,
  imageAlt: null,
  price: { amount, currencyCode: "USD" },
  compareAtPrice: null,
  available: true,
  variantId: null,
});

const CASIO = card("CASIO Youth Digital Women Red Digital Watch I117 DW-291H-1BVDF", "38.99");
const KREDO = card("KREDO Men FORTE Silver Automatic Skeleton Analogue Watch-KW039", "70.99");
const GUESS = card("GUESS Women White Patterned Dial & White Straps Analogue Watch GW0359L2", "57.99");
const WAX = card("Selling Plans Ski Wax", "9.95");
const HYDROGEN = card("The Collection Snowboard: Hydrogen", "600.0");
const MUG = card("Trail Mug", "12.0");
const MUG_XL = card("Trail Mug XL", "16.0");

const lines = (...text: string[]) => text.join("\n");
const titles = (cards: ProductCard[]) => cards.map((one) => one.title);

describe("a list of products the cards already show", () => {
  it("is taken off the reply, and the sentence that announced it stays", () => {
    // As the model wrote it on the development store.
    const reply = lines(
      "Here are a few watches currently listed in the catalog:",
      "",
      "- CASIO Youth Digital Women Red Digital Watch I117 DW-291H-1BVDF — $38.99",
      "- KREDO Men FORTE Silver Automatic Skeleton Analogue Watch-KW039 — $70.99",
      "- GUESS Women White Patterned Dial & White Straps Analogue Watch GW0359L2 — $57.99",
    );
    expect(dropListedCards(reply, [CASIO, KREDO, GUESS])).toEqual({
      text: "Here are a few watches currently listed in the catalog:",
      cards: [CASIO, KREDO, GUESS],
    });
  });

  it("is known in each way the model writes it: bold, numbered, a hyphen, 'from', a link, the old price", () => {
    for (const list of [
      ["- **Selling Plans Ski Wax** - from $9.95", "- **The Collection Snowboard: Hydrogen** - $600.00"],
      ["1. Selling Plans Ski Wax — from $9.95", "2. The Collection Snowboard: Hydrogen — $600.00"],
      ["* Selling Plans Ski Wax: $9.95", "* The Collection Snowboard: Hydrogen: $600.00 (was $785.95)"],
      ["• selling plans ski wax ($9.95 USD)", "• THE COLLECTION SNOWBOARD: HYDROGEN (USD 600.00)"],
      ["- [Selling Plans Ski Wax](https://shop.example/products/wax) — €9,95", "- The Collection Snowboard: Hydrogen — 600.00 EUR."],
      ["Selling Plans Ski Wax — $9.95", "", "The Collection Snowboard: Hydrogen — $600.00"],
      ["- Selling Plans Ski Wax", "- The Collection Snowboard: Hydrogen"],
    ]) {
      const reply = lines("Our best sellers include:", "", ...list, "", "Would you like to know more about either?");
      expect(dropListedCards(reply, [WAX, HYDROGEN]).text, list[0]).toBe(
        "Our best sellers include:\n\nWould you like to know more about either?",
      );
    }
  });

  it("puts the cards in the order the reply named them, which is the order the model remembers", () => {
    const reply = lines("Here you go:", "", "- Trail Mug XL — $16.00", "- Selling Plans Ski Wax — $9.95", "- Trail Mug — $12.00");
    const shown = dropListedCards(reply, [MUG, WAX, MUG_XL, HYDROGEN]);
    expect(shown.text).toBe("Here you go:");
    // A product with a card but no line of its own keeps its card, after the listed ones.
    expect(titles(shown.cards)).toEqual(["Trail Mug XL", "Selling Plans Ski Wax", "Trail Mug", "The Collection Snowboard: Hydrogen"]);
  });

  it("stays when a line says anything the card does not", () => {
    for (const more of [
      "- Trail Mug — $12.00, sold out",
      "- Trail Mug — $12.00: holds 350 ml",
      "- Trail Mug — $12.00 (3 left)",
      "- Trail Mug in green — $12.00",
      "- Trail Mug — a good pick for camping",
      "- Trail Mug — 350 ml",
    ]) {
      const reply = lines("Here are two:", "", "- Selling Plans Ski Wax — $9.95", more);
      expect(dropListedCards(reply, [WAX, MUG]), more).toEqual({ text: reply, cards: [WAX, MUG] });
    }
  });

  it("stays whole when one of its lines has no card to stand for it", () => {
    // Seven were named and six cards are shown, or a product was named that no tool gave.
    const reply = lines("Here are three:", "", "- Selling Plans Ski Wax — $9.95", "- Trail Mug — $12.00", "- Camp Blanket — $40.50");
    expect(dropListedCards(reply, [WAX, MUG])).toEqual({ text: reply, cards: [WAX, MUG] });
    // The same with the odd one first, and with a line under a product.
    const led = lines("Here are three:", "", "- Camp Blanket — $40.50", "- Selling Plans Ski Wax — $9.95", "- Trail Mug — $12.00");
    expect(dropListedCards(led, [WAX, MUG]).text).toBe(led);
    const nested = lines("Here are two:", "", "- Selling Plans Ski Wax — $9.95", "  - Sizes: small, large", "- Trail Mug — $12.00");
    expect(dropListedCards(nested, [WAX, MUG]).text).toBe(nested);
  });

  it("stays when the titles head a paragraph each: what is said under a name needs the name", () => {
    const reply = lines(
      "Two that would suit you:",
      "",
      "**Selling Plans Ski Wax** — $9.95",
      "Keeps a board fast all season.",
      "",
      "**Trail Mug** — $12.00",
      "Holds 350 ml and keeps tea warm.",
    );
    expect(dropListedCards(reply, [WAX, MUG])).toEqual({ text: reply, cards: [WAX, MUG] });
    // And when a price stands on a line of its own under each title.
    const split = lines("Two for you:", "", "Selling Plans Ski Wax", "$9.95", "", "Trail Mug", "$12.00");
    expect(dropListedCards(split, [WAX, MUG]).text).toBe(split);
  });

  it("is not seen in a sentence that names a product, or in a list of one", () => {
    const prose = "The Trail Mug is $12.00 and the Selling Plans Ski Wax is $9.95. Shall I add either?";
    expect(dropListedCards(prose, [WAX, MUG]).text).toBe(prose);
    const one = lines("Here it is:", "", "- Trail Mug — $12.00", "", "It holds 350 ml.");
    expect(dropListedCards(one, [MUG]).text).toBe(one);
    expect(dropListedCards(one, [MUG, WAX]).text).toBe(one);
    const twice = lines("Here it is:", "", "- Trail Mug — $12.00", "- Trail Mug — $12.00");
    expect(dropListedCards(twice, [MUG, WAX]).text).toBe(twice);
    expect(dropListedCards("Hello! How can I help?", [])).toEqual({ text: "Hello! How can I help?", cards: [] });
  });

  it("never leaves a reply with nothing said", () => {
    const bare = lines("- Selling Plans Ski Wax — $9.95", "- Trail Mug — $12.00");
    expect(dropListedCards(bare, [WAX, MUG])).toEqual({ text: bare, cards: [WAX, MUG] });
  });

  it("does not take 'Trail Mug XL' for the Trail Mug with something said about it", () => {
    const reply = lines("Two mugs:", "", "- Trail Mug — $12.00", "- Trail Mug XL — $16.00");
    const shown = dropListedCards(reply, [MUG, MUG_XL]);
    expect(shown.text).toBe("Two mugs:");
    expect(titles(shown.cards)).toEqual(["Trail Mug", "Trail Mug XL"]);
    // With no card for the larger one, its line is no line of the smaller one's.
    expect(dropListedCards(reply, [MUG, WAX]).text).toBe(reply);
  });

  it("keeps what is said after the list", () => {
    const reply = lines(
      "Here are some of our best-selling products:",
      "",
      "- **Selling Plans Ski Wax** - from $9.95",
      "- **The Collection Snowboard: Hydrogen** - $600.00",
      "",
      "If you would like more information on any of these items, just let me know!",
    );
    expect(dropListedCards(reply, [HYDROGEN, WAX])).toEqual({
      text: "Here are some of our best-selling products:\n\nIf you would like more information on any of these items, just let me know!",
      cards: [WAX, HYDROGEN],
    });
  });
});
