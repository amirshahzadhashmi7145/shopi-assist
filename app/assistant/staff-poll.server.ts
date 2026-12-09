/**
 * The widget asking whether a person at the store has written in the
 * shopper's chat. Reached through the app proxy, like the chat itself: the
 * shop comes from Shopify's signature on the request, and only the chat that
 * belongs to that shop and to the visitor who asks is ever read. No model is
 * involved, and nothing is written.
 */
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";

import prisma from "../db.server";
import { ChatError } from "./chat.server";
import { LIVE_TICKET_MS, liveSetup, signLiveTicket } from "./live-ticket.server";
import { clientKey, rateLimiter as defaultRateLimiter, type RateLimiter } from "./rate-limit";
import type { StaffMessage } from "./staff-replies";
import { staffNewsFor } from "./staff-replies.server";

const pollSchema = z.object({
  visitorId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  conversationId: z.string().regex(/^[a-z0-9]{8,40}$/),
  /** The moment of the newest of a person's messages the widget already has. */
  after: z.string().max(40).nullish(),
});

const MINUTE_MS = 60_000;
/** A widget asks every few seconds: several tabs of one shopper fit, a flood does not. */
const POLLS_PER_MINUTE = 90;

export interface StaffPollDeps {
  db: PrismaClient;
  rateLimiter: RateLimiter;
  now: () => Date;
  /** Where a widget can listen instead of asking, and what its ticket is signed with; null where the server has neither. */
  live: { url: string; secret: string } | null;
}

/** How a widget listens for a person's messages instead of asking for them again and again. */
export interface StaffLive {
  url: string;
  ticket: string;
}

export async function handleStaffPoll(
  input: { shop: string; body: Record<string, unknown>; ip?: string },
  overrides: Partial<StaffPollDeps> = {},
): Promise<{ ok: true; human: boolean; messages: StaffMessage[]; live?: StaffLive }> {
  const deps: StaffPollDeps = {
    db: overrides.db ?? prisma,
    rateLimiter: overrides.rateLimiter ?? defaultRateLimiter,
    now: overrides.now ?? (() => new Date()),
    live: overrides.live === undefined ? liveSetup() : overrides.live,
  };
  const parsed = pollSchema.safeParse(input.body);
  if (!parsed.success) throw new ChatError("invalid_request", 400, "Something went wrong. Please reload the page.");

  const limit = deps.rateLimiter.hit(
    `staff-poll:ip:${input.shop}:${clientKey(input.ip)}`,
    POLLS_PER_MINUTE,
    MINUTE_MS,
    deps.now().getTime(),
  );
  if (!limit.allowed) {
    throw new ChatError("rate_limited", 429, "Please wait a moment.", Math.ceil(limit.retryAfterMs / 1000));
  }

  // A date the widget made up counts as none: it is then given what there is.
  const at = parsed.data.after ? new Date(parsed.data.after) : null;
  const after = at && !Number.isNaN(at.getTime()) ? at : null;
  const found = await staffNewsFor(
    deps.db,
    { shop: input.shop, visitorId: parsed.data.visitorId },
    parsed.data.conversationId,
    after,
  );
  // A ticket to listen, for the visitor's own chat only: with it the widget is told when a person
  // writes and stops asking. A chat that is not theirs gets none, like it gets no messages.
  const live: StaffLive | undefined =
    found.chat && deps.live
      ? {
          url: deps.live.url,
          ticket: signLiveTicket(
            { shop: input.shop, chat: found.chat, exp: deps.now().getTime() + LIVE_TICKET_MS },
            deps.live.secret,
          ),
        }
      : undefined;
  return { ok: true, human: found.human, messages: found.messages, ...(live ? { live } : {}) };
}
