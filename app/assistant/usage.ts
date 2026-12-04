/**
 * What the assistant's answers cost, in US dollars.
 *
 * Every reply is paid for by the token: what was sent to the model, and what
 * it wrote back. The cost of a reply is those counts times the price of each,
 * times the operator's markup. It is worked out when the reply is given and
 * kept by the day (see usage.server.ts), so the home page can show a shop
 * what this month has come to.
 *
 * Money is counted in millionths of a dollar ("micros"), as whole numbers:
 * a price of 2.50 dollars per million tokens is 2.5 micros per token.
 */
import type { LlmUsage } from "./llm/provider";

/** US dollars per million tokens. */
export interface TokenRates {
  input: number;
  /** Input the model had seen moments before, billed at less. */
  cachedInput: number;
  output: number;
  /** What the cost is multiplied by to give what the shop pays. 1: the cost itself. */
  markup: number;
}

/**
 * List prices, per million tokens, of the models this app is run on.
 * From the provider's pricing page; check it when changing model, and set
 * the prices in the environment for a model that is not here.
 */
const LIST_PRICES: Record<string, Omit<TokenRates, "markup">> = {
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-4o": { input: 2.5, cachedInput: 1.25, output: 10 },
};

type Env = Record<string, string | undefined>;

const price = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

/**
 * The prices in force: `LLM_PRICE_INPUT_USD`, `LLM_PRICE_CACHED_INPUT_USD`
 * and `LLM_PRICE_OUTPUT_USD` (each per million tokens) where they are set,
 * the model's list price otherwise, and `LLM_PRICE_MARKUP` on top (1 when
 * not set). Null when the model's price is not known and none is set: the
 * tokens are still counted, and no cost is shown.
 */
export function readTokenRates(model: string, env: Env = process.env): TokenRates | null {
  const listed = LIST_PRICES[model];
  const input = price(env.LLM_PRICE_INPUT_USD) ?? listed?.input;
  const output = price(env.LLM_PRICE_OUTPUT_USD) ?? listed?.output;
  if (input === undefined || output === undefined) return null;
  const cachedInput =
    price(env.LLM_PRICE_CACHED_INPUT_USD) ??
    // A price set for input and none for cached input: no discount is assumed.
    (price(env.LLM_PRICE_INPUT_USD) === undefined ? listed?.cachedInput : undefined) ??
    input;
  const markup = price(env.LLM_PRICE_MARKUP) ?? 1;
  return { input, cachedInput, output, markup };
}

/** What these tokens cost at these prices, in millionths of a dollar. */
export function costMicros(usage: LlmUsage, rates: TokenRates): number {
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const fresh = usage.inputTokens - cached;
  const cost = fresh * rates.input + cached * rates.cachedInput + usage.outputTokens * rates.output;
  return Math.round(cost * rates.markup);
}

/** Adds one count of tokens to another, in place. */
export function addUsage(total: LlmUsage, more: LlmUsage | undefined): void {
  if (!more) return;
  total.inputTokens += more.inputTokens;
  total.outputTokens += more.outputTokens;
  total.cachedInputTokens = (total.cachedInputTokens ?? 0) + (more.cachedInputTokens ?? 0);
}

/** What the home page shows a shop about its cost. */
export interface UsageCost {
  /** "December" */
  month: string;
  /** This calendar month so far (UTC), in millionths of a dollar. */
  soFarMicros: number;
  /** Replies given this month. */
  replies: number;
  /** What the whole month comes to at this month's pace so far. */
  projectedMicros: number;
  /** The month before, whole; null when nothing was recorded in it. */
  lastMonthMicros: number | null;
}

/**
 * Dollars and cents: "$12.40". A cost that is something but less than a
 * cent is not shown as nothing.
 */
export function formatUsd(micros: number): string {
  if (micros > 0 && micros < 10_000) return "under $0.01";
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

/** A small amount per reply, which cents would round to nothing: "$0.004". */
export function formatUsdFine(micros: number): string {
  const dollars = micros / 1_000_000;
  if (dollars >= 0.1) return `$${dollars.toFixed(2)}`;
  if (dollars >= 0.001) return `$${dollars.toFixed(3)}`;
  return dollars > 0 ? "under $0.001" : "$0.00";
}
