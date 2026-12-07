/**
 * The Conversations page's content: a bar to narrow the list by, the list of
 * customer chats, and the chat that is open, side by side.
 *
 * It knows nothing of addresses or of the database: the page hands it what
 * was found and is told what was picked. Everything a customer or the
 * assistant wrote is drawn as text, never as markup.
 */
import { useEffect, useRef, type FormEvent, type MouseEvent } from "react";

import {
  CUSTOMER_FILTER_LABELS,
  CUSTOMER_FILTERS,
  isFiltered,
  LIST_MAX,
  ORDER_FILTER_LABELS,
  ORDER_FILTERS,
  OUTCOME_FILTER_LABELS,
  OUTCOME_FILTERS,
  RATING_FILTER_LABELS,
  RATING_FILTERS,
  SEARCH_MAX,
  WHEN_FILTER_LABELS,
  WHEN_FILTERS,
  type ConversationFilters,
} from "../assistant/conversation-filters";
import type { ConversationDetail, ConversationSummary } from "../assistant/conversation-list.server";
import { OUTCOME_LABELS, type Outcome } from "../assistant/resolution-ledger";
import { countMatches, searchPattern, splitByMatches } from "../assistant/text-search";
import { Css } from "./Css";
import { RichText } from "./RichText";

/** The names of the filters a control can change. */
export type FilterName = "q" | "rating" | "customer" | "when" | "order" | "outcome";
const FILTER_NAMES: readonly string[] = ["q", "rating", "customer", "when", "order", "outcome"];

export interface ConversationsInboxProps {
  /** The shop's domain, for links to its orders in the Shopify admin. */
  shop: string;
  filters: ConversationFilters;
  rows: ConversationSummary[];
  matching: number;
  total: number;
  /** The chat that is open, if one is. */
  open: ConversationDetail | null;
  /** A chat was asked for by id and is not on record (any more). */
  missing: boolean;
  ratings: { up: number; down: number };
  ratingsOn: boolean;
  retentionDays: number;
  /** A new list is on its way. */
  busy: boolean;
  /** Changes when the filters are cleared, so the boxes start empty again. */
  resetKey: number;
  /** The page's address for a chat, so a row is a real link. */
  hrefFor: (id: string) => string;
  onFilter: (name: FilterName, value: string) => void;
  onOpen: (id: string) => void;
  /** Puts the open chat away: the right-hand side goes back to the overview. */
  onClose: () => void;
  onClear: () => void;
  onMore: () => void;
}

/**
 * Plain CSS: Shopify's components offer neither two panes that scroll on
 * their own nor a row that is one whole link. The colours are Shopify's.
 */
const INBOX_CSS = `
.shopi-inbox {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}
.shopi-inbox-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid #e3e3e3;
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 1px 0 rgba(26, 26, 26, 0.07);
  overflow: hidden;
}
.shopi-inbox-head {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid #ebebeb;
  background: #f7f7f7;
}
.shopi-inbox-scroll {
  padding: 8px;
}
.shopi-inbox-scroll[data-busy="true"] {
  opacity: 0.55;
}
.shopi-inbox-note {
  padding: 24px 16px;
}
@media (min-width: 1040px) and (min-height: 560px) {
  .shopi-inbox {
    flex: 1 1 auto;
    min-height: 0;
    grid-template-columns: minmax(300px, 360px) minmax(0, 1fr);
  }
  .shopi-inbox-pane {
    min-height: 0;
  }
  .shopi-inbox-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
}
.shopi-chat-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  border-inline-start: 3px solid transparent;
  color: #303030;
  text-decoration: none;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
}
.shopi-chat-row + .shopi-chat-row {
  margin-top: 2px;
}
.shopi-chat-row:hover {
  background: #f7f7f7;
}
.shopi-chat-row[aria-current="true"] {
  background: #f1f1f1;
  border-inline-start-color: #303030;
}
.shopi-chat-row:focus-visible {
  outline: 2px solid #005bd3;
  outline-offset: -2px;
}
.shopi-chat-row-text {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
  overflow-wrap: anywhere;
}
.shopi-chat-row-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  color: #616161;
  font-size: 12px;
  line-height: 16px;
}
/* A line of its own: the tags sit under it, so a row reads the same however many it has. */
.shopi-chat-row-when {
  flex: 0 0 100%;
}
.shopi-chat-row-match {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  color: #616161;
  font-size: 13px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.shopi-verdict {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  color: #616161;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  font-size: 12px;
  line-height: 16px;
  overflow-wrap: anywhere;
}
.shopi-mark {
  padding: 0 1px;
  border-radius: 3px;
  background: #ffe58a;
  color: inherit;
  font: inherit;
}
.shopi-thread {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 8px;
}
.shopi-turn {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-width: 80%;
}
.shopi-turn[data-from="user"] {
  align-self: flex-start;
  align-items: flex-start;
}
.shopi-turn[data-from="assistant"] {
  align-self: flex-end;
  align-items: flex-end;
}
.shopi-turn-who {
  color: #616161;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  font-size: 12px;
  line-height: 16px;
}
.shopi-bubble {
  padding: 10px 14px;
  border-radius: 14px;
  color: #303030;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  font-size: 14px;
  line-height: 20px;
  overflow-wrap: anywhere;
}
.shopi-turn[data-from="user"] .shopi-bubble {
  background: #f1f1f1;
  border-end-start-radius: 4px;
  white-space: pre-wrap;
}
.shopi-turn[data-from="assistant"] .shopi-bubble {
  background: #eaf4ff;
  border-end-end-radius: 4px;
}`;

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

const messages = (count: number) => `${count} ${count === 1 ? "message" : "messages"}`;

/** A text with what is being searched for marked in it. Always text, never markup. */
function Highlighted({ text, pattern }: { text: string; pattern: RegExp | null }) {
  return (
    <>
      {splitByMatches(text, pattern).map((part, index) =>
        part.hit ? (
          <mark key={index} className="shopi-mark">
            {part.text}
          </mark>
        ) : (
          part.text
        ),
      )}
    </>
  );
}

function RatingBadge({ rating }: { rating: "up" | "down" | null }) {
  if (rating === "up") return <s-badge tone="success">Thumbs up</s-badge>;
  if (rating === "down") return <s-badge tone="critical">Thumbs down</s-badge>;
  return null;
}

const OUTCOME_TONES: Record<Outcome, "success" | "critical" | "neutral"> = {
  resolved: "success",
  unresolved: "critical",
  none: "neutral",
};

/** How the chat came out, as the model judged it. Nothing while it has not been judged. */
function OutcomeBadge({ outcome }: { outcome: Outcome | null }) {
  if (!outcome) return null;
  return (
    <s-badge tone={OUTCOME_TONES[outcome]} data-outcome={outcome}>
      {OUTCOME_LABELS[outcome]}
    </s-badge>
  );
}

/** One list to pick from, named for what it narrows. */
function FilterPick<T extends string>({
  name,
  label,
  value,
  options,
  labels,
}: {
  name: FilterName;
  label: string;
  value: T;
  options: readonly T[];
  labels: Record<T, string>;
}) {
  return (
    // Drawn again when its value is changed from outside (the filters cleared).
    <s-select key={value} name={name} label={label} labelAccessibilityVisibility="exclusive" value={value}>
      {options.map((option) => (
        <s-option key={option} value={option}>
          {labels[option]}
        </s-option>
      ))}
    </s-select>
  );
}

/** The bar above the list: words to look for, and four lists to pick from. */
export function ConversationFiltersBar({
  filters,
  resetKey,
  onFilter,
  onClear,
}: Pick<ConversationsInboxProps, "filters" | "resetKey" | "onFilter" | "onClear">) {
  // Shopify's fields report a change as an input event, whatever they are.
  const changed = (event: FormEvent<HTMLElement>) => {
    const control = event.target as Element & { name?: unknown; value?: unknown };
    // The field's name as it holds it, or as it was written on it.
    const name = typeof control.name === "string" ? control.name : control.getAttribute?.("name");
    if (!name || !FILTER_NAMES.includes(name)) return;
    onFilter(name as FilterName, String(control.value ?? ""));
  };

  return (
    <s-section accessibilityLabel="Narrow the conversations">
      <div onInput={changed} data-filters>
        <s-grid
          gridTemplateColumns="repeat(auto-fit, minmax(140px, 1fr))"
          gap="small-200"
          alignItems="end"
        >
          <s-grid-item gridColumn="span 2">
            <s-search-field
              key={resetKey}
              name="q"
              label="Search what was said"
              labelAccessibilityVisibility="exclusive"
              placeholder="Search what was said"
              maxLength={SEARCH_MAX}
              defaultValue={filters.q}
            />
          </s-grid-item>
          <FilterPick name="when" label="When" value={filters.when} options={WHEN_FILTERS} labels={WHEN_FILTER_LABELS} />
          <FilterPick name="rating" label="Rating" value={filters.rating} options={RATING_FILTERS} labels={RATING_FILTER_LABELS} />
          <FilterPick name="customer" label="Customer" value={filters.customer} options={CUSTOMER_FILTERS} labels={CUSTOMER_FILTER_LABELS} />
          <FilterPick name="order" label="Topic" value={filters.order} options={ORDER_FILTERS} labels={ORDER_FILTER_LABELS} />
          <FilterPick name="outcome" label="Outcome" value={filters.outcome} options={OUTCOME_FILTERS} labels={OUTCOME_FILTER_LABELS} />
          {isFiltered(filters) && (
            <s-stack direction="inline">
              <s-button variant="tertiary" onClick={onClear}>
                Clear filters
              </s-button>
            </s-stack>
          )}
        </s-grid>
      </div>
    </s-section>
  );
}

function Row({
  row,
  current,
  href,
  pattern,
  onOpen,
}: {
  row: ConversationSummary;
  current: boolean;
  href: string;
  /** What is being searched for, to mark it where it shows. */
  pattern: RegExp | null;
  /** Opens the chat; pressed again on the one that is open, puts it away. */
  onOpen: (id: string) => void;
}) {
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    // A press with a modifier key is the browser's own: a new tab, a new window.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onOpen(row.id);
  };
  const title = row.title.trim();
  const heading = title || row.firstMessage.trim();
  return (
    <a
      className="shopi-chat-row"
      href={href}
      onClick={open}
      data-conversation={row.id}
      {...(current ? { "aria-current": "true" as const } : {})}
    >
      {/* What the chat was about, in a few words; the customer's first message where it has no title. */}
      <span className="shopi-chat-row-text" {...(title ? { "data-title": "" } : {})}>
        {heading ? <Highlighted text={heading} pattern={pattern} /> : "(no message)"}
      </span>
      {/* Where the words were said, when that is not the line above itself. */}
      {row.match &&
        !(!title && row.match.from === "user" && row.firstMessage.includes(row.match.text.replace(/…/g, ""))) && (
        <span className="shopi-chat-row-match" data-match>
          {row.match.from === "user" ? "Customer: " : "Assistant: "}
          <Highlighted text={row.match.text} pattern={pattern} />
        </span>
      )}
      <span className="shopi-chat-row-meta">
        <span className="shopi-chat-row-when">
          {formatWhen(row.updatedAt)} · {messages(row.messageCount)}
        </span>
        <OutcomeBadge outcome={row.outcome} />
        {row.returns.length > 0 && (
          <s-badge tone="warning" data-return>
            Return requested
          </s-badge>
        )}
        <RatingBadge rating={row.rating} />
        {row.signedIn && <s-badge tone="info">Signed in</s-badge>}
        {row.orders.map((order) => (
          <s-badge key={order}>Order {order}</s-badge>
        ))}
      </span>
    </a>
  );
}

/** What stands in the right-hand pane while no chat is open. */
function Overview({
  missing,
  ratings,
  ratingsOn,
  retentionDays,
}: Pick<ConversationsInboxProps, "missing" | "ratings" | "ratingsOn" | "retentionDays">) {
  const rated = ratings.up + ratings.down;
  const kept = `${retentionDays} ${retentionDays === 1 ? "day" : "days"}`;
  return (
    <div className="shopi-inbox-note">
      <s-stack direction="block" gap="base">
        <s-stack direction="block" gap="small-200">
          <s-heading>{missing ? "That conversation is no longer on record" : "Pick a conversation to read it"}</s-heading>
          <s-paragraph color="subdued">
            {missing
              ? `Conversations are deleted after ${kept} without activity.`
              : "Each one opens here, with what the customer asked and what the assistant answered."}
          </s-paragraph>
        </s-stack>
        <s-divider />
        <s-stack direction="block" gap="small-200">
          <s-heading>Ratings</s-heading>
          <s-paragraph>
            {rated === 0
              ? ratingsOn
                ? "No customer has rated a chat yet."
                : "Ratings are switched off, so customers are not asked."
              : `${Math.round((ratings.up / rated) * 100)}% thumbs up: ${ratings.up} up and ${ratings.down} down, from the ${rated} ${rated === 1 ? "chat" : "chats"} customers rated.`}
          </s-paragraph>
          <s-link href="/app/settings">{ratingsOn ? "Change this" : "Switch ratings on"}</s-link>
        </s-stack>
        <s-divider />
        <s-stack direction="block" gap="small-200">
          <s-heading>Kept for {kept}</s-heading>
          <s-paragraph>Conversations are deleted after {kept} without activity.</s-paragraph>
          <s-link href="/app/settings">Change how long</s-link>
        </s-stack>
      </s-stack>
    </div>
  );
}

function Thread({
  shop,
  open,
  pattern,
  onClose,
}: {
  shop: string;
  open: ConversationDetail;
  pattern: RegExp | null;
  onClose: () => void;
}) {
  const thread = useRef<HTMLDivElement>(null);
  const hits = pattern
    ? open.messages.reduce((total, message) => total + countMatches(message.role, message.content, pattern), 0)
    : 0;
  // Opened from a search, a chat is shown where the words first are.
  const source = pattern?.source;
  useEffect(() => {
    if (!source) return;
    thread.current?.querySelector(".shopi-mark")?.scrollIntoView?.({ block: "center" });
  }, [open.id, source]);

  // The verdict that stands for the chat, and how it was judged before it went on.
  const verdict = open.verdicts.find((line) => !line.superseded) ?? null;
  const earlier = open.verdicts.filter((line) => line !== verdict);

  return (
    <>
      <div className="shopi-inbox-head" data-open={open.id}>
        <s-stack direction="block" gap="small-300">
          <s-heading>Started {formatWhen(open.startedAt)}</s-heading>
          <s-text color="subdued">
            Last activity {formatWhen(open.updatedAt)} · {messages(open.messages.length)}
          </s-text>
          {verdict && (
            <div className="shopi-verdict" data-verdict={verdict.outcome}>
              <OutcomeBadge outcome={verdict.outcome} />
              {/* The model's words, drawn as text. */}
              <span>
                {verdict.reason ? `${verdict.reason}. ` : ""}
                Judged by AI, {formatWhen(verdict.judgedAt)}
                {earlier.length > 0 &&
                  `. Before the chat went on: ${earlier
                    .map((line) => OUTCOME_LABELS[line.outcome].toLowerCase())
                    .join(", then ")}`}
              </span>
            </div>
          )}
        </s-stack>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone={open.signedIn ? "info" : "neutral"}>{open.signedIn ? "Signed in" : "Guest"}</s-badge>
          {open.rating ? <RatingBadge rating={open.rating} /> : <s-badge>Not rated</s-badge>}
          {pattern && (
            <s-badge tone={hits ? "warning" : "neutral"} data-hits>
              {hits === 1 ? "1 match" : `${hits} matches`}
            </s-badge>
          )}
          {open.orders.map((order) => (
            <s-link key={order.name} href={`https://${shop}/admin/orders/${order.adminId}`} target="_top">
              Order {order.name}
            </s-link>
          ))}
          {/* Each return request sent from this chat, opened on the Returns page, where it is answered. */}
          {open.returns.map((sent) => (
            <s-link key={sent.id} href={`/app/returns?id=${encodeURIComponent(sent.id)}`} data-return={sent.id}>
              Return {sent.name}
            </s-link>
          ))}
          <s-button variant="tertiary" icon="x" accessibilityLabel="Close conversation" onClick={onClose} />
        </s-stack>
      </div>
      <div className="shopi-inbox-scroll">
        <div className="shopi-thread" ref={thread}>
          {open.messages.map((message) => (
            <div key={message.id} className="shopi-turn" data-from={message.role}>
              <span className="shopi-turn-who">
                {message.role === "user" ? "Customer" : "Assistant"} · {formatWhen(message.at)}
              </span>
              <div className="shopi-bubble">
                {message.role === "user" ? (
                  <Highlighted text={message.content} pattern={pattern} />
                ) : (
                  <RichText text={message.content} links="plain" highlight={pattern} />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

export function ConversationsInbox(props: ConversationsInboxProps) {
  const { filters, rows, matching, total, open, busy, hrefFor, onOpen, onClose, onClear, onMore } = props;
  const filtered = isFiltered(filters);
  const pattern = searchPattern(filters.q);
  const more = rows.length < matching && rows.length < LIST_MAX;

  return (
    <div className="shopi-inbox">
      <Css rules={INBOX_CSS} />
      <section className="shopi-inbox-pane" aria-label="Conversations">
        <div className="shopi-inbox-head">
          <s-heading>
            {filtered
              ? `${matching} of ${total} ${total === 1 ? "conversation" : "conversations"}`
              : `${total} ${total === 1 ? "conversation" : "conversations"}`}
          </s-heading>
          <s-text color="subdued">Latest first</s-text>
        </div>
        <div className="shopi-inbox-scroll" data-busy={busy ? "true" : "false"}>
          {rows.length === 0 ? (
            <div className="shopi-inbox-note">
              <s-stack direction="block" gap="small-200">
                <s-heading>No conversation fits</s-heading>
                <s-paragraph color="subdued">Try other words, or take a filter off.</s-paragraph>
                <s-stack direction="inline">
                  <s-button onClick={onClear}>Clear filters</s-button>
                </s-stack>
              </s-stack>
            </div>
          ) : (
            <>
              {rows.map((row) => (
                <Row
                  key={row.id}
                  row={row}
                  current={open?.id === row.id}
                  href={hrefFor(row.id)}
                  pattern={pattern}
                  onOpen={(id) => (open?.id === id ? onClose() : onOpen(id))}
                />
              ))}
              {more && (
                <s-box padding="small-200">
                  <s-button variant="tertiary" onClick={onMore}>
                    Show more
                  </s-button>
                </s-box>
              )}
            </>
          )}
        </div>
      </section>

      <section className="shopi-inbox-pane" aria-label="The open conversation">
        {open ? (
          <Thread shop={props.shop} open={open} pattern={pattern} onClose={onClose} />
        ) : (
          <div className="shopi-inbox-scroll">
            <Overview
              missing={props.missing}
              ratings={props.ratings}
              ratingsOn={props.ratingsOn}
              retentionDays={props.retentionDays}
            />
          </div>
        )}
      </section>
    </div>
  );
}
