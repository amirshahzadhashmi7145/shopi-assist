/**
 * One chat turn, end to end. Both entry points (the storefront app proxy and
 * the admin assistant page) authenticate the request with Shopify first and
 * then call `handleChatTurn` with the shop and audience they established.
 */
import { createHash } from "node:crypto";

import type { PrismaClient } from "@prisma/client";

import prisma from "../db.server";
import { dropListedCards } from "./card-list";
import { SameSends, readSendId, sendKey } from "./same-send";
import { HUMAN, HUMAN_JOINED_REPLY } from "./staff-replies";
import { appendShopperMessage, staffJoined } from "./staff-replies.server";
import { titleChat } from "./conversation-titles.server";
import { rememberChatReturn } from "./chat-returns.server";
import { runAssistantTurn } from "./engine";
import { getLlmProvider, getLlmStatus } from "./llm/index.server";
import type { LlmProvider } from "./llm/provider";
import { buildSystemPrompt } from "./prompts";
import {
  clientKey,
  rateLimiter as defaultRateLimiter,
  tokenBudget as defaultTokenBudget,
  type DailyBudget,
  type RateLimiter,
} from "./rate-limit";
import { describeTopics } from "./setting-options";
import { KNOWLEDGE_FILE_INLINE_CHARS, storeDocument } from "./knowledge-file";
import { getKnowledgeFile } from "./knowledge-file.server";
import { startResolutionSweeper } from "./resolution-ledger.server";
import {
  aboutBusiness,
  DEFAULT_SETTINGS,
  describeQuickPolicies,
  describeShippingPicks,
  shippingPicksText,
  getSettings,
} from "./settings.server";
import type { ShippingRates } from "./shipping";
import { loadShippingRates } from "./shipping.server";
import { NO_FACTS } from "./store-facts";
import { getStoredFacts, refreshStoreFactsIfStale } from "./store-facts.server";
import { GRANT_LIFETIME_MS, grantSecret, signGrant } from "./action-grant.server";
import { getShopName, isDevelopmentStore, ordersOfCustomer } from "./shopify-clients.server";
import {
  appendExchange,
  createConversation,
  findConversation,
  knownOrders,
  purgeAllExpiredConversations,
  recentMessages,
  rememberOrder,
} from "./store.server";
import { allTools } from "./tools";
import {
  asksAboutReturn,
  asksForTypedAnswer,
  choicesNameOrders,
  asksForProof,
  onlyAsksAboutReturn,
  ordersNamed,
  saysWhetherOrderReturns,
  speaksOfReturningAnOrder,
  statesUnknownTracking,
  asksReturnReason,
  asksWhichOrder,
  asksYesOrNo,
  liftChoices,
} from "./choices";
import { toolsFor, type ToolContext, type ToolDefinition } from "./tools/registry";
import { RETURN_FORM } from "./returns.server";
import { checkReturnable, RETURN_REASON_LABELS } from "./tools/shopper";
import type {
  Audience,
  CartLine,
  ClientAction,
  GraphqlFn,
  KnownOrder,
  ProductCard,
} from "./types";
import { addUsage, readTokenRates, type TokenRates } from "./usage";
import { recordUsage } from "./usage.server";

export const MAX_MESSAGE_LENGTH = 2000;
/** How long a turn waits for the store's facts to be read again before going ahead. */
const FACTS_WAIT_MS = 2000;
const HISTORY_MESSAGES = 20;
/** A turn that has not finished by now is abandoned; the widget gives up at 60s. */
const TURN_DEADLINE_MS = 50_000;
/**
 * Sent in place of a reply that twice gave a tracking number or link no tool
 * returned. It claims nothing about the order either way.
 */
/** Sent in place of a reply that twice said whether an order can be returned without checking it. */
export const RETURN_NOT_CHECKED =
  "I couldn't check that order for a return just now. Please give me the order number together with the email address or phone number used on it.";
/**
 * The same, for a shopper whose orders are already known to be theirs
 * (signed in, or proved earlier in the chat): they are never asked for an
 * email address or phone number, and no order is spoken of as "that order"
 * when they may have named none.
 */
export const RETURN_NOT_CHECKED_OWN =
  "I couldn't check your orders for a return just now. Please tell me the number of the order you'd like to return, or ask me again in a moment.";
/** And for a shopper who named no order and has none known: what is needed to start. */
export const RETURN_NOT_CHECKED_NO_ORDER =
  "To look into a return I need the order number, together with the email address or phone number used when the order was placed.";

export const TRACKING_NOT_CONFIRMED =
  "I couldn't confirm the tracking details for that order just now. Please ask me again in a moment, or contact the store.";

export type ChatErrorCode =
  | "invalid_request"
  | "disabled"
  | "rate_limited"
  | "over_capacity"
  | "not_configured"
  | "assistant_failed";

/** An error with a message that is safe to show to the person chatting. */
export class ChatError extends Error {
  constructor(
    public readonly code: ChatErrorCode,
    public readonly status: number,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ChatError";
  }
}

export interface ChatTurnInput {
  /** Shop domain from the authenticated request. Never from the request body. */
  shop: string;
  /** Set by the route that authenticated the request. Never from the request body. */
  audience: Audience;
  visitorId: unknown;
  conversationId?: unknown;
  message: unknown;
  /** Shopify customer id when the shopper is logged in (signed by Shopify). */
  customerId?: string | null;
  ip?: string;
  country?: unknown;
  language?: unknown;
  /** The storefront cart as the widget read it. Untrusted; see `readCart`. */
  cart?: unknown;
  /**
   * The widget's own id for this send, the same when it sends the message
   * again. Untrusted, and only ever used to tell that two requests are one
   * message: see same-send.ts.
   */
  sendId?: unknown;
  /**
   * What the widget says it can draw beyond text and cards, such as
   * "choices". Untrusted, and only ever used to hold things back from a
   * widget that did not ask for them.
   */
  supports?: unknown;
  admin?: GraphqlFn;
  storefront?: GraphqlFn;
  /**
   * True when store staff are trying the shopper assistant from the admin.
   * The turn runs exactly as a shopper's would (same tools, same prompt) but
   * uses the staff rate limit and is kept out of the conversation log.
   * Only the authenticated admin route may set this.
   */
  preview?: boolean;
}

export interface ChatTurnResult {
  conversationId: string;
  reply: string;
  cards: ProductCard[];
  actions: ClientAction[];
  /**
   * A person at the store has joined this chat, so the assistant gave no
   * reply: the message was kept for them. Said only to a widget that can show
   * a person's messages; `reply` is then empty and nothing is to be drawn.
   */
  human?: true;
}

export interface ChatDeps {
  db: PrismaClient;
  /** null means "not configured". */
  provider: LlmProvider | null;
  rateLimiter: RateLimiter;
  tokenBudget: DailyBudget;
  tools: ToolDefinition[];
  /** What tokens cost, for the shop's record of its usage. null: not known. */
  tokenRates: TokenRates | null;
  now: () => Date;
  /** Where a message that arrives twice is answered once. Absent: every request is answered. */
  sends?: SameSends<ChatTurnResult>;
  /** Has a chat that was just answered titled, without being waited for. Absent: no titles are asked for. */
  titleChat?: (db: PrismaClient, shop: string, conversationId: string) => void;
}

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/**
 * Transcripts are kept for the merchant to read, not as a customer record, so
 * email addresses are masked before anything is written to the database. The
 * model still sees the original text for the turn in which it was typed.
 */
export function maskForStorage(text: string): string {
  return text.replace(EMAIL_PATTERN, "[email removed]");
}

const MAX_CART_LINES = 20;


/** The widget's list of what it can draw, kept only if it is a short list of plain names. */
function readSupports(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string" && /^[a-z_]{1,30}$/.test(entry))
    .slice(0, 10);
}

/**
 * The shopper's cart as their browser reported it, or undefined when it was
 * not sent or is not in the expected shape. It comes from the request body,
 * so it is only ever shown to the model as information about the shopper's
 * own cart: nothing is priced, ordered or authorised from it.
 */
export function readCart(value: unknown): CartLine[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const lines: CartLine[] = [];
  for (const entry of value.slice(0, MAX_CART_LINES)) {
    if (!entry || typeof entry !== "object") return undefined;
    const { variantId, title, quantity } = entry as Record<string, unknown>;
    if (typeof variantId !== "string" || !/^\d{1,20}$/.test(variantId)) return undefined;
    if (typeof title !== "string" || typeof quantity !== "number") return undefined;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 9999) return undefined;
    lines.push({ variantId, title: title.slice(0, 120), quantity });
  }
  return lines;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** The sends being answered, or just answered, by this server. */
const sharedSends = new SameSends<ChatTurnResult>();

/**
 * Answers one message of a chat. A message that reaches the app twice (sent
 * again on its way, or tried again after its answer was lost) is answered
 * once: see same-send.ts.
 */
export async function handleChatTurn(
  input: ChatTurnInput,
  overrides: Partial<ChatDeps> = {},
): Promise<ChatTurnResult> {
  // Only where the app's own model answers, unless a test asks for it.
  const sends = "sends" in overrides ? overrides.sends : "provider" in overrides ? undefined : sharedSends;
  // What is not a message from a visitor is refused by the turn itself, each time.
  if (!sends || typeof input.message !== "string" || typeof input.visitorId !== "string") {
    return answerChatTurn(input, overrides);
  }
  const sendId = readSendId(input.sendId);
  const key = sendKey({
    shop: input.shop,
    audience: input.audience,
    preview: Boolean(input.preview),
    visitorId: input.visitorId,
    customerId: input.customerId ?? null,
    conversationId: typeof input.conversationId === "string" ? input.conversationId : null,
    sendId,
    message: input.message.trim(),
  });
  const { value, repeated } = await sends.answer(key, sendId !== null, () => answerChatTurn(input, overrides));
  if (repeated) {
    console.info(
      `[shopi-assist] chat turn repeated shop=${input.shop} audience=${input.audience} named=${sendId !== null}: answered once`,
    );
  }
  return value;
}

async function answerChatTurn(
  input: ChatTurnInput,
  overrides: Partial<ChatDeps>,
): Promise<ChatTurnResult> {
  const deps: ChatDeps = {
    db: overrides.db ?? prisma,
    provider: "provider" in overrides ? overrides.provider! : getLlmProvider(),
    rateLimiter: overrides.rateLimiter ?? defaultRateLimiter,
    tokenBudget: overrides.tokenBudget ?? defaultTokenBudget,
    tools: overrides.tools ?? allTools,
    tokenRates: "tokenRates" in overrides ? overrides.tokenRates! : readTokenRates(getLlmStatus().model),
    now: overrides.now ?? (() => new Date()),
    // Only where the app's own model answers: one handed in (a test's) is asked for no titles.
    titleChat: "titleChat" in overrides ? overrides.titleChat : "provider" in overrides ? undefined : titleChat,
  };
  const now = deps.now();
  const startedAt = Date.now();

  // 1. Validate what the browser sent.
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!message) {
    throw new ChatError("invalid_request", 400, "Type a message first.");
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw new ChatError(
      "invalid_request",
      400,
      `Messages can be up to ${MAX_MESSAGE_LENGTH} characters. Please shorten yours.`,
    );
  }
  if (typeof input.visitorId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(input.visitorId)) {
    throw new ChatError("invalid_request", 400, "Something went wrong. Please reload the page.");
  }
  const visitorId = input.visitorId;
  const conversationId =
    typeof input.conversationId === "string" && /^[a-z0-9]{8,40}$/.test(input.conversationId)
      ? input.conversationId
      : null;
  const country =
    typeof input.country === "string" && /^[A-Za-z]{2}$/.test(input.country)
      ? input.country.toUpperCase()
      : undefined;
  const language =
    typeof input.language === "string" && /^[A-Za-z]{2}$/.test(input.language)
      ? input.language.toUpperCase()
      : undefined;

  // 2. Shop-level switches.
  const settings = await getSettings(input.shop, deps.db);
  // Staff can still try the assistant in the admin while chat is paused.
  if (input.audience === "shopper" && !settings.enabled && !input.preview) {
    throw new ChatError("disabled", 403, "Chat is currently turned off for this store.");
  }
  if (!deps.provider) {
    throw new ChatError(
      "not_configured",
      503,
      "The assistant is not set up yet. Please try again later.",
    );
  }

  // 3. Limits. The storefront endpoint is public and every turn costs LLM
  //    tokens, so there are several independent ceilings. Per-address limits
  //    come first: a blocked address stops here and never eats into the
  //    shop-wide budget that other shoppers depend on.
  const address = clientKey(input.ip);
  const limits =
    input.audience === "shopper" && !input.preview
      ? [
          {
            key: `chat:ip-minute:${input.shop}:${address}`,
            max: envNumber("CHAT_LIMIT_PER_IP_PER_MINUTE", 12),
            windowMs: MINUTE_MS,
          },
          {
            key: `chat:ip-hour:${input.shop}:${address}`,
            max: envNumber("CHAT_LIMIT_PER_IP_PER_HOUR", 60),
            windowMs: HOUR_MS,
          },
          {
            key: `chat:shop-hour:${input.shop}`,
            max: envNumber("CHAT_LIMIT_PER_SHOP_PER_HOUR", 600),
            windowMs: HOUR_MS,
          },
          {
            key: `chat:shop-day:${input.shop}`,
            max: envNumber("CHAT_LIMIT_PER_SHOP_PER_DAY", 3000),
            windowMs: DAY_MS,
          },
        ]
      : [
          {
            key: `chat:merchant:${input.shop}`,
            max: envNumber("CHAT_LIMIT_MERCHANT_PER_MINUTE", 30),
            windowMs: MINUTE_MS,
          },
        ];
  for (const limit of limits) {
    const result = deps.rateLimiter.hit(limit.key, limit.max, limit.windowMs, now.getTime());
    if (!result.allowed) {
      throw new ChatError(
        "rate_limited",
        429,
        "You're sending messages quickly. Please wait a moment and try again.",
        Math.ceil(result.retryAfterMs / 1000),
      );
    }
  }

  // A chat a person at the store has joined is theirs to answer: what the
  // shopper writes is kept for them and the assistant says nothing. Looked
  // at before the day's ceiling on tokens, which such a message does not
  // touch: no model is asked. The chat is found as below, by shop, audience
  // and visitor.
  if (input.audience === "shopper" && !input.preview && conversationId) {
    const joined = await findConversation(
      deps.db,
      { shop: input.shop, audience: input.audience, visitorId, isPreview: false },
      conversationId,
    );
    if (joined && (await staffJoined(deps.db, input.shop, joined.id))) {
      await appendShopperMessage(deps.db, input.shop, joined.id, maskForStorage(message), {
        customerId: input.customerId,
        now,
      });
      console.info(`[shopi-assist] chat turn shop=${input.shop} audience=shopper kept for staff: no reply`);
      // A widget that cannot show a person's messages is told in words, each time.
      const shows = readSupports(input.supports).includes(HUMAN);
      return {
        conversationId: joined.id,
        reply: shows ? "" : HUMAN_JOINED_REPLY,
        cards: [],
        actions: [],
        ...(shows ? { human: true as const } : {}),
      };
    }
  }

  // The last line of defence on spend: a daily token ceiling for the whole
  // process, across every shop.
  const dailyTokenBudget = envNumber("LLM_DAILY_TOKEN_BUDGET", 2_000_000);
  if (deps.tokenBudget.spent(now) >= dailyTokenBudget) {
    console.warn("[shopi-assist] daily LLM token budget reached; refusing chat turns");
    throw new ChatError(
      "over_capacity",
      503,
      "The assistant has reached its limit for today. Please try again tomorrow.",
    );
  }

  // 4. Find the caller's conversation, or start a new one. An unknown or
  //    foreign id silently starts a fresh conversation.
  const key = {
    shop: input.shop,
    audience: input.audience,
    visitorId,
    isPreview: Boolean(input.preview),
  };
  const existing = conversationId
    ? await findConversation(deps.db, key, conversationId)
    : null;
  const conversation =
    existing ?? (await createConversation(deps.db, key, input.customerId));
  const history = existing
    ? await recentMessages(deps.db, input.shop, conversation.id, HISTORY_MESSAGES)
    : [];

  // Orders the server has already tied to this conversation. Remembering them
  // is a convenience: if it fails, the shopper is simply asked for proof again.
  let orders: KnownOrder[] = [];
  if (existing && input.audience === "shopper") {
    try {
      orders = await knownOrders(deps.db, input.shop, conversation.id);
    } catch (error) {
      console.error(
        `[shopi-assist] known orders unavailable shop=${input.shop} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }

  // A shopper signed in to their store account: their own recent orders are
  // known without proof, on every store with order status on. The id is the
  // one Shopify signed onto the request.
  const signedIn =
    input.audience === "shopper" &&
    !input.preview &&
    Boolean(input.customerId) &&
    settings.orderLookupEnabled;
  if (signedIn && input.admin) {
    // The admin client is the signed shop's own, so only its orders can come back.
    const theirs = await ordersOfCustomer(input.customerId!, input.admin);
    for (const order of theirs) {
      const known = orders.find((entry) => entry.id === order.id);
      // Proved in this chat as well: still their latest, if it is.
      if (known) known.latest = order.latest;
      else orders.push(order);
    }
  }
  const secret = grantSecret();

  // What Shopify says about the store itself (its description, its
  // language), as stored. When that is more than a few minutes old it is read
  // again first, briefly: if Shopify is slow the turn goes ahead with what it
  // has and the fresh answer is there for the next one.
  let facts = NO_FACTS;
  if (input.audience === "shopper") {
    facts = await getStoredFacts(input.shop, deps.db);
    const refresh = refreshStoreFactsIfStale(
      input.shop,
      facts,
      { admin: input.admin, storefront: input.storefront },
      { db: deps.db, now },
    );
    if (refresh) {
      await Promise.race([refresh, new Promise((resolve) => setTimeout(resolve, FACTS_WAIT_MS))]);
      facts = await getStoredFacts(input.shop, deps.db);
    }
  }
  // The merchant's own picks about delivery: what the shipping tool falls
  // back on for anything Shopify does not answer.
  const shippingPicks = describeShippingPicks(settings, facts);
  // One read of the store's shipping settings serves the whole turn, however
  // often the assistant asks within it. The next turn reads them again.
  let shippingRead: Promise<ShippingRates> | undefined;

  // The merchant's uploaded document. A short one is given to the model
  // whole, among the owner's notes; a long one is looked things up in, with a
  // tool, since no model reads a book with every reply. A turn never fails
  // for want of it.
  const document =
    input.audience === "shopper" ? await getKnowledgeFile(input.shop, deps.db).catch(() => null) : null;
  const searchedDocument =
    document && document.text.length > KNOWLEDGE_FILE_INLINE_CHARS ? storeDocument(document.text) : undefined;

  // 5. Run the model with the tools this audience is allowed to use.
  const context: ToolContext = {
    shop: input.shop,
    audience: input.audience,
    storefront: input.storefront,
    // Shoppers get no Admin API access at all unless the merchant switched
    // on a feature that needs it (order status, returns or order changes).
    admin:
      input.audience === "merchant" ||
      settings.orderLookupEnabled ||
      settings.allowReturns ||
      settings.allowOrderCancel ||
      settings.allowAddressChange ||
      settings.allowOrderEdit
        ? input.admin
        : undefined,
    settings: {
      orderLookupEnabled: settings.orderLookupEnabled,
      allowReturns: settings.allowReturns,
      allowOrderCancel: settings.allowOrderCancel,
      allowAddressChange: settings.allowAddressChange,
      addressChangeMode: settings.addressChangeMode,
      allowOrderEdit: settings.allowOrderEdit,
    },
    // Shipping rates are asked of Shopify in the turn the assistant needs them.
    shippingRates:
      input.audience === "shopper" && input.admin
        ? () => (shippingRead ??= loadShippingRates(input.admin))
        : undefined,
    shippingPicks,
    shippingNote: settings.shippingInfo.trim().slice(0, 1500) || undefined,
    storeDocument: searchedDocument,
    isTestStore: () => isDevelopmentStore(input.shop, input.admin),
    // A grant names this shop and this chat, and stops working after a while.
    grantOrderAction:
      input.audience === "shopper" && !input.preview && secret
        ? (grant) =>
            signGrant(
              {
                ...grant,
                shop: input.shop,
                conversationId: conversation.id,
                exp: now.getTime() + GRANT_LIFETIME_MS,
              },
              secret,
            )
        : undefined,
    buyer: { country, language, ip: input.ip },
    cart: input.audience === "shopper" ? readCart(input.cart) : undefined,
    clientSupports: readSupports(input.supports),
    knownOrders: orders,
    rememberReturn: (made) =>
      rememberChatReturn(deps.db, { shop: input.shop, conversationId: conversation.id, ...made }, now),
    rememberOrder: async (order) => {
      if (orders.some((known) => known.id === order.id)) return;
      const verified: KnownOrder = { ...order, source: "verified" };
      // Known for the rest of this turn even if it cannot be saved.
      orders.push(verified);
      try {
        await rememberOrder(deps.db, input.shop, conversation.id, verified);
      } catch (error) {
        console.error(
          `[shopi-assist] could not remember a verified order shop=${input.shop} error=${error instanceof Error ? error.name : "unknown"}`,
        );
      }
    },
    rateLimiter: deps.rateLimiter,
    turn: { orderLookups: 0 },
    now: deps.now,
  };
  const tools = toolsFor(deps.tools, context);
  const hasShippingTool = tools.some((tool) => tool.name === "get_shipping_info");
  const shopName = await getShopName(input.shop, input.admin, now.getTime());

  // Only a widget that can draw the return form is given it: an older one
  // still tells the assistant what to return, in words.
  const returnForm =
    Boolean(context.grantOrderAction) && Boolean(context.clientSupports?.includes(RETURN_FORM));
  // A return this shopper makes in that form, where the reason is asked for.
  const returnInForm =
    input.audience === "shopper" && returnForm && tools.some((tool) => tool.name === "request_return");

  const systemPrompt = buildSystemPrompt({
    audience: input.audience,
    shopName,
    assistantName: settings.assistantName,
    abilities: {
      returns: tools.some((tool) => tool.name === "request_return"),
      returnForm,
      cancelOrder: tools.some((tool) => tool.name === "cancel_order"),
      changeAddress: tools.some((tool) => tool.name === "change_delivery_address"),
      addressByReorder: settings.addressChangeMode === "reorder",
      changeItems: tools.some((tool) => tool.name === "change_order_items"),
      shipping: hasShippingTool,
      payment: tools.some((tool) => tool.name === "get_payment_methods"),
    },
    signedIn,
    // With the shipping tool, everything about delivery comes from it: the
    // owner's picks and note are its fallback and stay out of the prompt.
    quickPolicies: [
      describeQuickPolicies(settings),
      hasShippingTool ? "" : shippingPicksText(shippingPicks),
    ]
      .filter(Boolean)
      .join("\n"),
    topicNotes: describeTopics(settings.topics),
    knowledge: {
      businessDescription: aboutBusiness(settings, facts),
      returnPolicy: settings.returnPolicy,
      shippingInfo: hasShippingTool ? "" : settings.shippingInfo,
      faq: settings.faq,
      document: searchedDocument ? undefined : document?.text,
    },
    merchantInstructions: settings.instructions,
    orderLookupEnabled: tools.some((tool) => tool.name === "get_order_status"),
    cart: context.cart,
    knownOrders: orders,
    latestMessage: message,
    today: now,
  });
  // One shop's prompts for one audience begin alike (the rules, the store's
  // notes, its document), and what changes with the turn comes last. Named
  // by a hash of the shop: the name is a label for the provider's cache,
  // not something it needs to read.
  const cacheKey = `shopi-${createHash("sha256").update(input.shop).digest("hex").slice(0, 16)}-${input.audience}`;
  const signal = AbortSignal.timeout(TURN_DEADLINE_MS);
  const provider = deps.provider;
  const run = (correction = "") =>
    runAssistantTurn({
      provider,
      tools,
      context,
      systemPrompt: systemPrompt + correction,
      history: [...history, { role: "user", content: message }],
      signal,
      cacheKey,
    });

  let turn: Awaited<ReturnType<typeof run>>;
  try {
    turn = await run();
    // The orders this chat already knows are the shopper's need no proof, and
    // the tools know it. A model that asks for an email or phone number
    // anyway, without having tried a tool, is told so and answers again.
    const namesUnknownOrder =
      /\d{3,}/.test(message) &&
      !orders.some((order) => message.includes(order.name.replace(/^#/, "")));
    if (
      input.audience === "shopper" &&
      orders.length > 0 &&
      !namesUnknownOrder &&
      turn.toolsUsed.length === 0 &&
      asksForProof(turn.reply)
    ) {
      const first = turn.usage;
      turn = await run(
        `\n\nCorrection: your draft reply asked the shopper for an email address or phone number. Do not ask for either. The orders named above are already known to be theirs${signedIn ? " because they are signed in" : ""}. Use your tool now with the order number of the order this conversation is about, and ask only for what the tool's answer says is missing.`,
      );
      addUsage(turn.usage, first);
    }
    // A widget that draws the return form asks for the reason there, when
    // the shopper sends the request. A model that asks for it in the chat
    // has them say it twice, and has asked before it had an order number at
    // all: it is told so and answers again. Once: a second such draft is
    // sent as it is, without the reasons as buttons.
    // Not when the form is already on its way: answering again would drop it.
    if (
      returnInForm &&
      asksReturnReason(turn.reply) &&
      !turn.actions.some((action) => action.type === "order_action")
    ) {
      const first = turn.usage;
      turn = await run(
        "\n\nCorrection: your draft reply asked the shopper why they are returning something. Do not ask that: they pick the reason in the return form your return tool shows. Ask only for what the return tool needs and you do not have (the order number, when none was given), or call the tool now when you have it.",
      );
      addUsage(turn.usage, first);
    }
    // Whether an order can be returned is known only from asking Shopify
    // about that order, in this turn. A model has said "you can return order
    // #1010" from what the chat said earlier, after a request for the last
    // of it had been sent; has answered "can I return order #1011" from the
    // order's status; and, asked about someone else's order, has said
    // nothing on it could be returned after checking a different order. So
    // a reply that says so for an order no return tool was asked about is
    // not sent: the model is told to ask, and if it still does not, the
    // shopper gets a plain sentence instead of a guess.
    if (input.audience === "shopper" && tools.some((tool) => tool.name === "request_return")) {
      // The orders already known to be the shopper's, as a reply names them.
      const own = orders.map((order) => order.name.trim().replace(/^#/, "").toLowerCase());
      const unasked = () => {
        const claims = saysWhetherOrderReturns(turn.reply);
        const speaks = asksAboutReturn(message) && speaksOfReturningAnOrder(turn.reply);
        if (!claims && !speaks) return [];
        const asked = context.turn.returnsAskedFor ?? [];
        const named = ordersNamed(turn.reply).filter((name) => !asked.includes(name));
        // Asking which of the shopper's own orders they mean is not a claim
        // about them: "which of #1012, #1008 or #1007 would you like to
        // return?" says nothing that needs checking, and held to the rule it
        // was withheld from a signed-in customer who had named no order.
        // Only a reply whose every word on a return is a question is let
        // off: anything it states about one ("can no longer be returned",
        // "are both returnable", "I've sent your return request") still
        // needs the check, however it is worded.
        const onlyAsks = !claims && onlyAsksAboutReturn(turn.reply);
        return onlyAsks ? named.filter((name) => !own.includes(name)) : named;
      };
      const missed = unasked();
      if (missed.length) {
        const first = turn.usage;
        // Their own orders, none of them picked: every one is checked at once.
        const all =
          missed.every((name) => own.includes(name)) &&
          tools.some((tool) => tool.name === "list_returnable_orders") &&
          ordersNamed(message).length === 0;
        const which = missed.map((name) => `#${name}`).join(" and ");
        turn = await run(
          `\n\nCorrection: your draft reply spoke about returning order ${which}, but you did not ask your return tool about ${missed.length === 1 ? "that order" : "those orders"} in this reply. What can be returned is never known from an order's status, from another order, from earlier in this chat or from memory. ${
            all
              ? "Do it now: call list_returnable_orders, which checks the shopper's own recent orders as they stand right now, and answer only from what it says."
              : "Do it now: call the return tool with that order number, and with the email address or phone number the shopper gave earlier in this chat if they gave one. Then answer only from what the tool says about that order. If it says no order matches, the order may have been placed with other contact details: ask for the email address or phone number used on it."
          }`,
        );
        addUsage(turn.usage, first);
        const still = unasked();
        if (still.length) {
          console.warn(`[shopi-assist] reply withheld shop=${input.shop} reason=unchecked_return`);
          // Said to fit what was asked: about an order already known to be
          // theirs nobody is asked for proof, and someone who named no order
          // is not told about "that order". A signed-in customer asking
          // about an order that is not on their account is still asked for
          // what proves it.
          const sentence = still.every((name) => own.includes(name))
            ? RETURN_NOT_CHECKED_OWN
            : ordersNamed(message).length === 0 && !/\d{3,}/.test(message)
              ? RETURN_NOT_CHECKED_NO_ORDER
              : RETURN_NOT_CHECKED;
          turn = { ...turn, reply: sentence, cards: [], actions: [] };
        }
      }
    }
    // A tracking number or link in the reply has to be one a tool returned
    // in this turn. A model has made one up for an order that had none, from
    // another order's seen earlier in the chat. Such a draft is not sent: the
    // model is told and answers again, and if it does it again the shopper
    // gets a plain sentence instead of a made-up number.
    if (input.audience === "shopper") {
      const shopperSaid = [...history.filter((entry) => entry.role === "user"), { content: message }]
        .map((entry) => entry.content)
        .join(" ");
      // What is part of a product the tools returned (a model number in its
      // title, its page's address) is the product's, not a parcel's.
      const unknown = () =>
        statesUnknownTracking(turn.reply, context.turn.tracking ?? [], shopperSaid, turn.products);
      if (unknown()) {
        const first = turn.usage;
        turn = await run(
          "\n\nCorrection: your draft reply gave a tracking number or tracking link that your tools did not return in this reply. That is never allowed. Look the order up again now with your tool, and give a tracking number or link only if the tool's answer for that same order lists it, copied exactly. If the answer lists no tracking, tell the shopper that no tracking number has been added to that order yet.",
        );
        addUsage(turn.usage, first);
        if (unknown()) {
          console.warn(`[shopi-assist] reply withheld shop=${input.shop} reason=unknown_tracking`);
          turn = { ...turn, reply: TRACKING_NOT_CONFIRMED, cards: [], actions: [] };
        }
      }
    }
  } catch (error) {
    // Log the kind of failure only. Provider error messages can echo request
    // content or configuration, so the message itself is not logged.
    const name = error instanceof Error ? error.name : "unknown";
    const status = (error as { status?: unknown } | null)?.status;
    console.error(
      `[shopi-assist] chat turn failed shop=${input.shop} audience=${input.audience} error=${name}${typeof status === "number" ? ` status=${status}` : ""}`,
    );
    throw new ChatError(
      "assistant_failed",
      502,
      "Sorry, I'm having trouble answering right now. Please try again in a moment.",
    );
  }

  deps.tokenBudget.add(turn.usage.inputTokens + turn.usage.outputTokens, now);
  // What the reply cost, kept by the day for the shop's home page. A reply
  // is never lost for want of the record.
  await recordUsage(deps.db, input.shop, turn.usage, deps.tokenRates, now).catch((error: unknown) => {
    console.error(
      `[shopi-assist] could not record usage shop=${input.shop} error=${error instanceof Error ? error.name : "unknown"}`,
    );
  });

  // 6. Persist the exchange only once it has succeeded.
  await appendExchange(
    deps.db,
    input.shop,
    conversation.id,
    maskForStorage(message),
    maskForStorage(turn.reply),
    { customerId: input.customerId, now },
  );

  console.info(
    `[shopi-assist] chat turn shop=${input.shop} audience=${input.audience} steps=${turn.steps} tools=${turn.toolsUsed.join(",") || "-"} tokens=${turn.usage.inputTokens}+${turn.usage.outputTokens} cached=${turn.usage.cachedInputTokens ?? 0} cart=${context.cart ? context.cart.length : "-"} ms=${Date.now() - startedAt}`,
  );

  // A customer chat is titled from its first message, once that message is
  // answered, the way a chat app names a conversation, and not again after.
  // Asked for after the reply is made and never waited for: no reply is held
  // up or lost for it.
  if (input.audience === "shopper" && !input.preview && history.length === 0) {
    try {
      deps.titleChat?.(deps.db, input.shop, conversation.id);
    } catch (error) {
      console.error(
        `[shopi-assist] could not ask for a conversation title shop=${input.shop} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }

  startRetentionSweeper(deps.db);
  // Only where the app's own model answers: one handed in (a test's) is asked for no verdicts.
  if (!("provider" in overrides)) startResolutionSweeper(deps.db);

  // Buttons under a question that has to be answered by typing (an order
  // number, an email address) are taken off, unless they are order numbers
  // to pick from: they answer some other question than the one asked.
  const typed = asksForTypedAnswer(turn.reply);
  if (typed) {
    turn = {
      ...turn,
      actions: turn.actions.filter(
        (action) => action.type !== "choices" || choicesNameOrders(action.options),
      ),
    };
  }

  // A question whose answers the model wrote out as a list reaches the
  // shopper as that question with buttons. The saved transcript keeps the
  // list, so the model still knows what it offered. Not when products are
  // shown (their cards are the things to pick) or buttons were offered already.
  // Only for a widget that said it can draw them: one loaded before this
  // server was deployed would drop the buttons and show a question with its
  // answers missing.
  const mayOffer =
    input.audience === "shopper" &&
    Boolean(context.clientSupports?.includes("choices")) &&
    turn.cards.length === 0 &&
    !turn.actions.some((action) => action.type === "choices");
  const offered = mayOffer ? liftChoices(turn.reply) : null;
  // A list under a question that has to be answered by typing is the same
  // buttons by another road ("What is your order number?" over "I have it"
  // and "I need help finding it"), unless it is order numbers to pick from.
  // Such a list is no set of answers, so it stays in the reply as written.
  const lifted = offered && (!typed || choicesNameOrders(offered.choices)) ? offered : null;
  // Questions with answers the server already knows, in the order they are
  // asked: which of the shopper's own orders (their numbers), why something
  // is being returned (the store's reason categories), and a plain yes or
  // no. Not while a card with its own button is on its way, which is the
  // answer to give.
  const canReturn = tools.some((tool) => tool.name === "request_return");
  const asksOrder = mayOffer && turn.actions.length === 0 && asksWhichOrder(turn.reply);
  // For a return, only the orders that can be returned right now are worth
  // a button: what the turn already found out, or asked of Shopify here.
  let orderChoices = orders.slice(0, 5).map((order) => order.name);
  if (asksOrder && canReturn && context.admin && /\breturn/i.test(turn.reply)) {
    const returnable =
      context.turn.returnableOrders ??
      (await checkReturnable(context.admin, orders))
        .filter((check) => check.items.length > 0)
        .map((check) => check.name);
    orderChoices = orderChoices.filter((name) => returnable.includes(name));
  }
  const quick =
    !mayOffer || turn.actions.length > 0
      ? null
      : asksOrder && orderChoices.length > 1
        ? orderChoices
        : // Only for a widget without the return form, which asks for the reason
          // itself, and not beside a question for an order number.
          asksReturnReason(turn.reply) && canReturn && !returnInForm && !typed
          ? [...RETURN_REASON_LABELS]
          : // "I need the email address used on the order. Would you like
            // to provide it?" is answered by typing it, not by Yes.
            !lifted && !typed && asksYesOrNo(turn.reply)
            ? ["Yes", "No"]
            : null;

  // A list of products that says no more than the cards under the reply
  // (each title and its price) is taken off the reply that is sent: the
  // shopper was shown everything twice. The saved transcript keeps it, so
  // the model still knows what it named, and the cards follow its order.
  const shown =
    input.audience === "shopper"
      ? dropListedCards(turn.reply, turn.cards)
      : { text: turn.reply, cards: turn.cards };

  return {
    conversationId: conversation.id,
    reply: lifted ? lifted.text : shown.text,
    cards: shown.cards,
    // The server's own answers win over ones read out of the reply.
    actions: quick
      ? [{ type: "choices", options: quick, other: true }]
      : lifted
        ? [...turn.actions, { type: "choices", options: lifted.choices, other: true }]
        : turn.actions,
  };
}

declare global {
  // eslint-disable-next-line no-var
  var shopiAssistRetentionSweeper: ReturnType<typeof setInterval> | undefined;
}

/**
 * Starts the hourly job that deletes transcripts past each shop's retention
 * period. It runs on a timer, not only when someone chats, so a quiet shop
 * still has old transcripts removed on schedule. Safe to call repeatedly.
 */
export function startRetentionSweeper(db: PrismaClient = prisma): void {
  if (globalThis.shopiAssistRetentionSweeper) return;

  const sweep = () => {
    purgeAllExpiredConversations(db, DEFAULT_SETTINGS.retentionDays).catch((error) => {
      console.error(
        "[shopi-assist] retention sweep failed:",
        error instanceof Error ? error.name : "unknown error",
      );
    });
  };
  globalThis.shopiAssistRetentionSweeper = setInterval(sweep, HOUR_MS);
  // Do not keep the process alive just for housekeeping.
  globalThis.shopiAssistRetentionSweeper.unref?.();
  sweep();
}

/** Turns any thrown value into a JSON error response for the chat clients. */
export function chatErrorResponse(error: unknown): Response {
  if (error instanceof ChatError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      {
        status: error.status,
        headers: {
          "Cache-Control": "no-store",
          ...(error.retryAfterSeconds
            ? { "Retry-After": String(error.retryAfterSeconds) }
            : {}),
        },
      },
    );
  }
  console.error(
    "[shopi-assist] unexpected chat error:",
    error instanceof Error ? error.name : "unknown error",
  );
  return Response.json(
    {
      error: {
        code: "assistant_failed",
        message: "Something went wrong. Please try again.",
      },
    },
    { status: 500, headers: { "Cache-Control": "no-store" } },
  );
}
