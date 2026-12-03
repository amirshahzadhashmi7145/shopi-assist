import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  dedupeActions,
  EMPTY_REPLY_FALLBACK,
  runAssistantTurn,
  selectCards,
} from "../app/assistant/engine";
import { defineTool, toolsFor } from "../app/assistant/tools/registry";
import type { ProductCard } from "../app/assistant/types";
import { callTool, scriptedProvider, text, toolContext } from "./helpers/fakes";

const card = (title: string, handle: string): ProductCard => ({
  id: `gid://shopify/Product/${handle}`,
  title,
  handle,
  url: `https://shop.example/products/${handle}`,
  imageUrl: null,
  imageAlt: null,
  price: { amount: "10.0", currencyCode: "USD" },
  compareAtPrice: null,
  available: true,
  variantId: "1",
});

const bestSellers = defineTool({
  name: "get_best_sellers",
  description: "test tool",
  audiences: ["shopper"],
  schema: z.object({ limit: z.number().int().min(1).max(10).default(3) }),
  async run({ limit }) {
    return {
      output: { limit, products: [{ title: "Trail Mug" }, { title: "Camp Kettle" }] },
      cards: [card("Trail Mug", "trail-mug"), card("Camp Kettle", "camp-kettle")],
    };
  },
});

const base = () => {
  const context = toolContext();
  return { context, tools: toolsFor([bestSellers], context), systemPrompt: "system" };
};

describe("runAssistantTurn", () => {
  it("returns a plain answer when the model calls no tools", async () => {
    const provider = scriptedProvider([text("Hello there")]);
    const result = await runAssistantTurn({
      ...base(),
      provider,
      history: [{ role: "user", content: "hi" }],
    });

    expect(result.reply).toBe("Hello there");
    expect(result.steps).toBe(1);
    expect(result.toolsUsed).toEqual([]);
    expect(provider.requests[0].messages[0]).toEqual({ role: "system", content: "system" });
  });

  it("runs a requested tool and feeds its result back to the model", async () => {
    const provider = scriptedProvider([
      callTool("get_best_sellers", { limit: 2 }),
      text("Our top pick is the Trail Mug."),
    ]);
    const result = await runAssistantTurn({
      ...base(),
      provider,
      history: [{ role: "user", content: "best sellers?" }],
    });

    expect(result.toolsUsed).toEqual(["get_best_sellers"]);
    expect(result.steps).toBe(2);

    const second = provider.requests[1].messages;
    const toolMessage = second[second.length - 1];
    expect(toolMessage.role).toBe("tool");
    expect(JSON.parse((toolMessage as { content: string }).content)).toMatchObject({
      limit: 2,
      products: [{ title: "Trail Mug" }, { title: "Camp Kettle" }],
    });
  });

  it("only returns cards for products the reply actually names", async () => {
    const provider = scriptedProvider([
      callTool("get_best_sellers"),
      text("Our top pick is the **Trail Mug**."),
    ]);
    const result = await runAssistantTurn({
      ...base(),
      provider,
      history: [{ role: "user", content: "best sellers?" }],
    });

    expect(result.cards.map((c) => c.handle)).toEqual(["trail-mug"]);
  });

  it("reports unknown tools to the model instead of failing the turn", async () => {
    const provider = scriptedProvider([
      callTool("get_top_selling_products"),
      text("I can't access sales data."),
    ]);
    const result = await runAssistantTurn({
      ...base(),
      provider,
      history: [{ role: "user", content: "show me sales" }],
    });

    const toolMessage = provider.requests[1].messages.at(-1) as { content: string };
    expect(JSON.parse(toolMessage.content).error).toMatch(/Unknown tool/);
    expect(result.reply).toBe("I can't access sales data.");
  });

  it("rejects invalid tool arguments with a readable error", async () => {
    const provider = scriptedProvider([
      callTool("get_best_sellers", { limit: 500 }),
      text("Sorry."),
    ]);
    await runAssistantTurn({
      ...base(),
      provider,
      history: [{ role: "user", content: "x" }],
    });

    const toolMessage = provider.requests[1].messages.at(-1) as { content: string };
    expect(JSON.parse(toolMessage.content).error).toMatch(/Invalid arguments.*limit/);
  });

  it("handles tool arguments that are not valid JSON", async () => {
    const provider = scriptedProvider([
      { content: null, toolCalls: [{ id: "c1", name: "get_best_sellers", arguments: "{oops" }] },
      text("Sorry."),
    ]);
    await runAssistantTurn({ ...base(), provider, history: [{ role: "user", content: "x" }] });

    const toolMessage = provider.requests[1].messages.at(-1) as { content: string };
    expect(JSON.parse(toolMessage.content).error).toMatch(/not valid JSON/);
  });

  it("forbids tool calls on the final step so the turn always ends in text", async () => {
    // A model that would loop forever if allowed.
    const provider = scriptedProvider([callTool("get_best_sellers")]);
    const result = await runAssistantTurn({
      ...base(),
      provider,
      maxSteps: 3,
      history: [{ role: "user", content: "x" }],
    });

    expect(provider.requests).toHaveLength(3);
    expect(provider.requests.map((request) => request.toolChoice)).toEqual([
      "auto",
      "auto",
      "none",
    ]);
    // The scripted model still returned no text, so the fallback is used.
    expect(result.reply).toBe(EMPTY_REPLY_FALLBACK);
  });

  it("keeps every tool call in the transcript paired with a result", async () => {
    const manyCalls = {
      content: null,
      toolCalls: Array.from({ length: 6 }, (_, index) => ({
        id: `c${index}`,
        name: "get_best_sellers",
        arguments: "{}",
      })),
    };
    const provider = scriptedProvider([manyCalls, text("Done.")]);
    await runAssistantTurn({ ...base(), provider, history: [{ role: "user", content: "x" }] });

    const messages = provider.requests[1].messages;
    const assistant = messages.find((message) => message.role === "assistant") as {
      toolCalls: Array<{ id: string }>;
    };
    const toolResults = messages.filter((message) => message.role === "tool") as Array<{
      toolCallId: string;
    }>;
    expect(assistant.toolCalls).toHaveLength(4);
    expect(toolResults.map((message) => message.toolCallId)).toEqual(
      assistant.toolCalls.map((call) => call.id),
    );
  });

  it("adds up token usage across steps", async () => {
    const provider = scriptedProvider([
      { ...callTool("get_best_sellers"), usage: { inputTokens: 100, outputTokens: 10 } },
      // The second step sends the first again: the model bills that part at less.
      { ...text("Done."), usage: { inputTokens: 150, outputTokens: 20, cachedInputTokens: 90 } },
    ]);
    const result = await runAssistantTurn({
      ...base(),
      provider,
      history: [{ role: "user", content: "x" }],
    });
    expect(result.usage).toEqual({ inputTokens: 250, outputTokens: 30, cachedInputTokens: 90 });
  });
});

describe("dedupeActions", () => {
  const add = (variantId: string) => ({ type: "add_to_cart" as const, variantId, quantity: 1 });
  const order = (...items: Array<[string, number]>) => ({
    type: "order" as const,
    items: items.map(([variantId, quantity]) => ({ variantId, quantity, title: `Item ${variantId}` })),
  });

  it("merges several orders into one and keeps the larger quantity", () => {
    expect(dedupeActions([order(["1", 1], ["2", 2]), order(["1", 3], ["3", 1])])).toEqual([
      order(["1", 3], ["2", 2], ["3", 1]),
    ]);
  });

  it("drops a separate checkout when an order already shows the summary", () => {
    expect(dedupeActions([{ type: "checkout" }, order(["1", 1]), { type: "checkout" }])).toEqual([
      order(["1", 1]),
    ]);
    expect(dedupeActions([{ type: "checkout" }, { type: "checkout" }])).toEqual([
      { type: "checkout" },
    ]);
  });

  it("runs cart adds first and always keeps room for the summary", () => {
    const actions = dedupeActions([
      order(["9", 1]),
      add("1"),
      add("1"),
      add("2"),
      add("3"),
    ]);
    expect(actions).toEqual([add("1"), add("2"), add("3"), order(["9", 1])]);
    expect(dedupeActions([add("1"), add("2"), add("3"), add("4"), add("5")])).toHaveLength(4);
  });

  it("empties and removes before adding, and folds a clear into the order that follows", () => {
    const remove = (variantId: string) => ({ type: "remove_from_cart" as const, variantId });

    expect(dedupeActions([add("1"), remove("2"), remove("2"), { type: "checkout" }])).toEqual([
      remove("2"),
      add("1"),
      { type: "checkout" },
    ]);

    // "Clear my cart and order the mug" is an order of only the mug.
    expect(dedupeActions([{ type: "clear_cart" }, remove("2"), order(["1", 1])])).toEqual([
      { ...order(["1", 1]), replace: true },
    ]);
    expect(
      dedupeActions([order(["1", 1]), { ...order(["2", 1]), replace: true }]),
    ).toEqual([{ ...order(["1", 1], ["2", 1]), replace: true }]);

    // Emptying the cart leaves nothing to remove.
    expect(dedupeActions([remove("2"), { type: "clear_cart" }, { type: "clear_cart" }])).toEqual([
      { type: "clear_cart" },
    ]);
  });
});

describe("dedupeActions and order cards", () => {
  const card = (order: string, kind: "cancel" | "edit" = "cancel") => ({
    type: "order_action" as const,
    kind,
    order,
    token: `token-${order}-${kind}`,
    title: "t",
    lines: [],
    confirmLabel: "Confirm",
  });

  it("keeps a card for a change to an order, after anything to do with the cart", () => {
    expect(
      dedupeActions([card("#1005"), { type: "checkout" }, { type: "add_to_cart", variantId: "1", quantity: 1 }]),
    ).toEqual([{ type: "add_to_cart", variantId: "1", quantity: 1 }, { type: "checkout" }, card("#1005")]);
  });

  it("shows only the latest card for an order", () => {
    expect(dedupeActions([card("#1005", "cancel"), card("#1005", "edit")])).toEqual([card("#1005", "edit")]);
    expect(dedupeActions([card("#1"), card("#2"), card("#3")])).toHaveLength(2);
  });
});

describe("selectCards", () => {
  it("matches titles case-insensitively, de-duplicates and caps the list", () => {
    const cards = [
      card("Trail Mug", "trail-mug"),
      card("Trail Mug", "trail-mug"),
      card("Camp Kettle", "camp-kettle"),
      ...Array.from({ length: 8 }, (_, index) => card(`Item ${index}`, `item-${index}`)),
    ];
    const reply = `try the TRAIL  MUG, or ${Array.from({ length: 8 }, (_, i) => `Item ${i}`).join(", ")}`;

    const selected = selectCards(reply, cards);
    expect(selected).toHaveLength(6);
    expect(selected[0].handle).toBe("trail-mug");
    expect(selected.filter((c) => c.handle === "trail-mug")).toHaveLength(1);
    expect(selected.some((c) => c.handle === "camp-kettle")).toBe(false);
  });
});
