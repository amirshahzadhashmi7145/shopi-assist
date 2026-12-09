/**
 * The Conversations page's content: a bar to narrow the list by, the list of
 * customer chats, and the chat that is open, side by side.
 *
 * It knows nothing of addresses or of the database: the page hands it what
 * was found and is told what was picked. Everything a customer or the
 * assistant wrote is drawn as text, never as markup.
 */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";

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
  RETURN_FILTER_LABELS,
  RETURN_FILTERS,
  SEARCH_MAX,
  STAFF_FILTER_LABELS,
  STAFF_FILTERS,
  WHEN_FILTER_LABELS,
  WHEN_FILTERS,
  type ConversationFilters,
} from "../assistant/conversation-filters";
import type { ConversationDetail, ConversationSummary } from "../assistant/conversation-list.server";
import { OUTCOME_LABELS, type Outcome } from "../assistant/resolution-ledger";
import { STAFF_MESSAGE_MAX, type ThreadMessage } from "../assistant/staff-replies";
import { countMatches, searchPattern } from "../assistant/text-search";
import type { SentReply } from "./conversation-thread";
import { Css } from "./Css";
import { Highlighted, Transcript, TRANSCRIPT_CSS } from "./Transcript";

/** How often the open chat is read again, to show what the customer wrote meanwhile. */
export const THREAD_REFRESH_MS = 4000;

/** The names of the filters a control can change. */
export type FilterName = "q" | "rating" | "customer" | "when" | "order" | "outcome" | "returns" | "staff";
const FILTER_NAMES: readonly string[] = ["q", "rating", "customer", "when", "order", "outcome", "returns", "staff"];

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
  /**
   * Reads the open chat as it stands now; null when it could not be had.
   * Absent: the chat is shown as it was when the page was drawn.
   */
  readThread?: (id: string) => Promise<ThreadMessage[] | null>;
  /** Sends a message a person at the store wrote into the open chat. Absent: there is no field to write in. */
  sendReply?: (id: string, text: string) => Promise<SentReply>;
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
/* Where a person at the store writes to the customer: under the chat, always in reach. */
.shopi-reply {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px 12px;
  border-top: 1px solid #ebebeb;
  background: #f7f7f7;
}
.shopi-reply-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
  align-items: end;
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
${TRANSCRIPT_CSS}`;

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

const messages = (count: number) => `${count} ${count === 1 ? "message" : "messages"}`;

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
/**
 * The bar is one row: the merchant asked for that once there was a pick for
 * every tag. Each pick is as wide as what it says and the search takes the room
 * that is left. Where there is too little, the search narrows first and then
 * the picks (their text is cut short): nothing goes to a second row. Only below the width at
 * which the page frame lets go does the bar wrap.
 */
const FILTERS_CSS = `
.shopi-filters {
  display: flex;
  flex-wrap: nowrap;
  align-items: flex-end;
  gap: 8px;
}
.shopi-filters-search {
  /* The search gives up its room first: a pick is cut short only once it is at its least. */
  flex: 1 1000 220px;
  min-width: 140px;
}
.shopi-filters-pick {
  flex: 0 1 auto;
  min-width: 0;
}
/* A pixel to spare: while the search is giving way each pick loses a fraction
   of one, which was enough to cut its text short with room still in the bar. */
.shopi-filters-pick > div {
  width: calc(100% + 1px);
}
.shopi-filters-clear {
  flex: 0 0 auto;
}
@media (max-width: 1039px) {
  .shopi-filters {
    flex-wrap: wrap;
  }
  .shopi-filters-pick {
    flex: 1 1 150px;
  }
}
`;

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
    <div className="shopi-filters-pick">
      <div>
        {/* Drawn again when its value is changed from outside (the filters cleared). */}
        <s-select key={value} name={name} label={label} labelAccessibilityVisibility="exclusive" value={value}>
          {options.map((option) => (
            <s-option key={option} value={option}>
              {labels[option]}
            </s-option>
          ))}
        </s-select>
      </div>
    </div>
  );
}

/**
 * The bar above the list: words to look for, and seven lists to pick from,
 * one for every tag a chat's row can carry.
 */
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
      <Css rules={FILTERS_CSS} />
      <div onInput={changed} data-filters className="shopi-filters">
          <div className="shopi-filters-search">
            <s-search-field
              key={resetKey}
              name="q"
              label="Search what was said"
              labelAccessibilityVisibility="exclusive"
              placeholder="Search what was said"
              maxLength={SEARCH_MAX}
              defaultValue={filters.q}
            />
          </div>
          <FilterPick name="when" label="When" value={filters.when} options={WHEN_FILTERS} labels={WHEN_FILTER_LABELS} />
          <FilterPick name="rating" label="Rating" value={filters.rating} options={RATING_FILTERS} labels={RATING_FILTER_LABELS} />
          <FilterPick name="customer" label="Customer" value={filters.customer} options={CUSTOMER_FILTERS} labels={CUSTOMER_FILTER_LABELS} />
          <FilterPick name="order" label="Topic" value={filters.order} options={ORDER_FILTERS} labels={ORDER_FILTER_LABELS} />
          <FilterPick name="outcome" label="Outcome" value={filters.outcome} options={OUTCOME_FILTERS} labels={OUTCOME_FILTER_LABELS} />
          <FilterPick name="returns" label="Return request" value={filters.returns} options={RETURN_FILTERS} labels={RETURN_FILTER_LABELS} />
          <FilterPick name="staff" label="Who replied" value={filters.staff} options={STAFF_FILTERS} labels={STAFF_FILTER_LABELS} />
          {isFiltered(filters) && (
            <div className="shopi-filters-clear">
              <s-button variant="tertiary" onClick={onClear}>
                Clear filters
              </s-button>
            </div>
          )}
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
          {row.match.from === "user" ? "Customer: " : row.match.from === "staff" ? "Staff: " : "Assistant: "}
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
        {row.staff && (
          <s-badge tone="success" data-staff>
            Staff replied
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

/**
 * Where a person at the store writes to the customer. Sending is a message
 * in the chat like any other, and the first one takes the chat over: the
 * assistant no longer replies in it. Enter sends, Shift+Enter starts a line.
 */
function Reply({
  joined,
  onSend,
}: {
  /** A person has already written in this chat. */
  joined: boolean;
  onSend: (text: string) => Promise<SentReply>;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const ready = text.trim().length > 0 && !sending;

  const send = async () => {
    if (!ready) return;
    setSending(true);
    setError("");
    const sent = await onSend(text);
    setSending(false);
    // What was typed stays until it is sent.
    if (sent.ok) setText("");
    else setError(sent.error);
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send();
  };

  return (
    <div className="shopi-reply" data-reply>
      {/* The field tells of what is typed as the filters' fields do: by the event that reaches the row. */}
      <div
        className="shopi-reply-row"
        onKeyDown={onKey}
        onInput={(event: FormEvent<HTMLDivElement>) => setText(String((event.target as HTMLTextAreaElement).value ?? ""))}
        role="presentation"
      >
        <s-text-area
          label="Message to the customer"
          labelAccessibilityVisibility="exclusive"
          placeholder="Write to the customer"
          rows={2}
          maxLength={STAFF_MESSAGE_MAX}
          value={text}
          {...(error ? { error } : {})}
        />
        <s-button
          variant="primary"
          onClick={() => void send()}
          {...(sending ? { loading: true } : {})}
          {...(ready || sending ? {} : { disabled: true })}
        >
          Send
        </s-button>
      </div>
      <s-text color="subdued" data-reply-note>
        {joined
          ? "The assistant has stopped replying in this chat. What the customer writes waits for you."
          : "Sending a message takes over this chat: the assistant stops replying in it."}
      </s-text>
    </div>
  );
}

/** Whether what was just read holds everything already shown: an older read is not put over a newer one. */
const holdsAll = (read: ThreadMessage[], shown: ThreadMessage[]) => {
  const ids = new Set(read.map((message) => message.id));
  return shown.every((message) => ids.has(message.id));
};

function Thread({
  shop,
  open,
  pattern,
  onClose,
  readThread,
  sendReply,
}: {
  shop: string;
  open: ConversationDetail;
  pattern: RegExp | null;
  onClose: () => void;
  readThread?: (id: string) => Promise<ThreadMessage[] | null>;
  sendReply?: (id: string, text: string) => Promise<SentReply>;
}) {
  const thread = useRef<HTMLDivElement>(null);
  // The chat as it stands now: as the page was drawn, then as the app says
  // since (the customer's messages, and the ones sent from here).
  const [live, setLive] = useState<ThreadMessage[] | null>(null);
  const shown = live && holdsAll(live, open.messages) ? live : open.messages;
  const latest = useRef(shown);
  useEffect(() => {
    latest.current = shown;
  });
  const id = open.id;
  useEffect(() => {
    if (!readThread) return undefined;
    let gone = false;
    const look = async () => {
      // A page nobody is looking at asks nothing.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const read = await readThread(id);
      if (gone || !read || !holdsAll(read, latest.current)) return;
      if (read.length !== latest.current.length) setLive(read);
    };
    const timer = setInterval(() => void look(), THREAD_REFRESH_MS);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [id, readThread]);
  // What is said while the chat is open is brought into view.
  const count = shown.length;
  const drawn = useRef(count);
  useEffect(() => {
    if (count > drawn.current) thread.current?.lastElementChild?.scrollIntoView?.({ block: "end" });
    drawn.current = count;
  }, [count]);
  const joined = shown.some((message) => message.role === "staff");
  const send = async (text: string): Promise<SentReply> => {
    const sent = await sendReply!(id, text);
    if (sent.ok) setLive([...latest.current.filter((message) => message.id !== sent.message.id), sent.message]);
    return sent;
  };

  const hits = pattern
    ? shown.reduce((total, message) => total + countMatches(message.role, message.content, pattern), 0)
    : 0;
  // Opened from a search, a chat is shown where the words first are.
  const source = pattern?.source;
  useEffect(() => {
    if (!source) return;
    thread.current?.querySelector(".shopi-mark")?.scrollIntoView?.({ block: "center" });
  }, [open.id, source]);
  // A chat a person has joined is opened where it goes on: at its end.
  const taken = open.messages.some((message) => message.role === "staff");
  useEffect(() => {
    if (taken && !source) thread.current?.lastElementChild?.scrollIntoView?.({ block: "end" });
  }, [id, taken, source]);

  // The verdict that stands for the chat, and how it was judged before it went on.
  const verdict = open.verdicts.find((line) => !line.superseded) ?? null;
  const earlier = open.verdicts.filter((line) => line !== verdict);

  return (
    <>
      <div className="shopi-inbox-head" data-open={open.id}>
        <s-stack direction="block" gap="small-300">
          <s-heading>Started {formatWhen(open.startedAt)}</s-heading>
          <s-text color="subdued">
            Last activity {formatWhen(shown[shown.length - 1]?.at ?? open.updatedAt)} · {messages(shown.length)}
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
          {joined && (
            <s-badge tone="success" data-staff>
              Staff replied
            </s-badge>
          )}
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
        <Transcript messages={shown} pattern={pattern} threadRef={thread} />
      </div>
      {sendReply && <Reply joined={joined} onSend={send} />}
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
          <Thread
            key={open.id}
            shop={props.shop}
            open={open}
            pattern={pattern}
            onClose={onClose}
            readThread={props.readThread}
            sendReply={props.sendReply}
          />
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
