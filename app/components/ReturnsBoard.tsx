/**
 * The Returns page's content: the return requests customers sent from the
 * chat in a list, and the one that is picked laid out beside it the way
 * Shopify lays out an order: what is coming back and what it cost, why, the
 * order it is for, who it is going to, and what happened when, with the two
 * answers a merchant can give.
 *
 * It knows nothing of how an answer is sent or of the page's address: the
 * page hands it the rows and is told what was picked and what was pressed.
 * Everything a customer wrote is drawn as text, never as markup.
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";

import {
  DECLINE_NOTE_MAX,
  DECLINE_REASON_LABELS,
  DECLINE_REASONS,
  RETURN_STATE_LABELS,
  formatMoney,
  fulfillmentLabel,
  paymentLabel,
  shipmentLabel,
  splitReturns,
  type ChatPeek,
  type ChatReturnRow,
  type DeclineReason,
  type OrderPeek,
  type PeekKind,
  type ReturnItem,
  type ReturnState,
} from "../assistant/chat-returns";
import { CountDot } from "./CountDot";
import { Css } from "./Css";
import type { ReturnPeek } from "./return-peek";
import { SidePanel } from "./SidePanel";
import { Transcript, TRANSCRIPT_CSS } from "./Transcript";

export interface ReturnsBoardProps {
  /** The shop's domain, for links to its orders in the Shopify admin. */
  shop: string;
  rows: ChatReturnRow[];
  /** False when Shopify could not be asked how the requests stand. */
  live: boolean;
  /** The request that is picked; without one, the first that is waiting. */
  openId?: string | null;
  /** The page's address for a request, so a row is a real link. */
  hrefFor?: (id: string) => string;
  onOpen?: (id: string) => void;
  /** The request an answer is on its way for. */
  busyId: string | null;
  /** Why the last answer was not taken; empty when there is nothing to say. */
  error: string;
  onApprove: (id: string) => void;
  onDecline: (id: string, reason: DeclineReason, note: string) => void;
  /**
   * Reads a request's order or chat for the side panel. With it, the links
   * to the order and to the chat open a panel beside the request and the
   * merchant stays on this page; without it they are plain links, as before.
   * Never throws: null when it could not be had.
   */
  readPeek?: (id: string, show: PeekKind) => Promise<ReturnPeek | null>;
}

/** How long what was read for a panel is shown again without asking: long enough for a second look, no longer. */
const PEEK_FRESH_MS = 30_000;

const TONES: Record<ReturnState, "warning" | "success" | "critical" | "neutral"> = {
  REQUESTED: "warning",
  OPEN: "success",
  DECLINED: "critical",
  CLOSED: "success",
  CANCELED: "neutral",
};

/** Money still owed and parcels still to send are what Shopify's own order page marks. */
const PAYMENT_TONES: Record<string, "warning" | "neutral"> = {
  PENDING: "warning",
  AUTHORIZED: "warning",
  PARTIALLY_PAID: "warning",
};
const FULFILLMENT_TONES: Record<string, "warning" | "neutral"> = {
  UNFULFILLED: "warning",
  OPEN: "warning",
  PENDING_FULFILLMENT: "warning",
  PARTIALLY_FULFILLED: "warning",
  ON_HOLD: "warning",
};

/**
 * Plain CSS: Shopify's components offer neither two panes that scroll on
 * their own, nor a row that is one whole link, nor a line of an order with
 * its picture, its name and its price in columns. The sizes and colours are
 * Shopify's own.
 */
const RETURNS_CSS = `
.shopi-returns {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  color: #303030;
}
.shopi-returns-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid #e3e3e3;
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 1px 0 rgba(26, 26, 26, 0.07);
  overflow: hidden;
}
.shopi-returns-group {
  display: flex;
  align-items: center;
  padding: 10px 16px;
  border-bottom: 1px solid #ebebeb;
  background: #f7f7f7;
  font-size: 13px;
  font-weight: 650;
  line-height: 20px;
}
.shopi-returns-group + .shopi-returns-rows,
.shopi-returns-rows + .shopi-returns-group {
  border-top: 0;
}
.shopi-returns-rows + .shopi-returns-group {
  border-top: 1px solid #ebebeb;
}
.shopi-returns-rows {
  padding: 8px;
}
.shopi-returns-none {
  padding: 12px 16px;
  color: #616161;
  font-size: 13px;
  line-height: 20px;
}
.shopi-return-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 8px;
  border-inline-start: 3px solid transparent;
  color: #303030;
  text-decoration: none;
}
.shopi-return-row + .shopi-return-row {
  margin-top: 2px;
}
.shopi-return-row:hover {
  background: #f7f7f7;
}
.shopi-return-row[aria-current="true"] {
  background: #f1f1f1;
  border-inline-start-color: #303030;
}
.shopi-return-row:focus-visible {
  outline: 2px solid #005bd3;
  outline-offset: -2px;
}
.shopi-return-row-top,
.shopi-return-row-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.shopi-return-row-name {
  font-size: 14px;
  font-weight: 650;
  line-height: 20px;
}
.shopi-return-row-value {
  font-size: 13px;
  line-height: 20px;
  white-space: nowrap;
}
.shopi-return-row-what {
  overflow: hidden;
  color: #616161;
  font-size: 13px;
  line-height: 18px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.shopi-return-row-when {
  color: #616161;
  font-size: 12px;
  line-height: 16px;
  white-space: nowrap;
}
.shopi-return {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  container-type: inline-size;
}
.shopi-return-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 16px;
}
.shopi-return-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.shopi-return-name {
  margin: 0;
  font-size: 20px;
  font-weight: 650;
  line-height: 28px;
  letter-spacing: -0.2px;
}
.shopi-return-sub {
  margin-top: 2px;
  color: #616161;
  font-size: 13px;
  line-height: 20px;
}
.shopi-return-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.shopi-return-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
@container (min-width: 720px) {
  .shopi-return-body {
    grid-template-columns: minmax(0, 1fr) 280px;
  }
}
.shopi-return-column {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}
.shopi-card-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 12px;
  font-size: 14px;
  font-weight: 650;
  line-height: 20px;
}
.shopi-lines {
  border: 1px solid #e3e3e3;
  border-radius: 8px;
}
.shopi-line {
  display: grid;
  grid-template-columns: 40px minmax(0, 1fr) auto auto;
  gap: 4px 12px;
  align-items: start;
  padding: 12px;
  font-size: 13px;
  line-height: 20px;
}
.shopi-line + .shopi-line,
.shopi-lines-total {
  border-top: 1px solid #ebebeb;
}
.shopi-line-name {
  font-weight: 550;
  overflow-wrap: anywhere;
}
.shopi-line-more {
  color: #616161;
  overflow-wrap: anywhere;
}
.shopi-line-each {
  color: #303030;
  text-align: end;
  white-space: nowrap;
}
.shopi-line-sum {
  min-width: 72px;
  text-align: end;
  white-space: nowrap;
}
.shopi-lines-total {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 12px;
  font-size: 13px;
  line-height: 20px;
}
.shopi-lines-total strong {
  font-weight: 650;
}
.shopi-facts {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  margin: 0;
  font-size: 13px;
  line-height: 20px;
}
.shopi-facts dt {
  margin: 0 0 2px;
  color: #616161;
  font-size: 12px;
  font-weight: 550;
  line-height: 16px;
}
.shopi-facts dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.shopi-facts-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}
.shopi-facts-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.shopi-plain,
.shopi-reason-kind {
  font-size: 13px;
  line-height: 20px;
  overflow-wrap: anywhere;
}
.shopi-reason-kind {
  font-weight: 550;
}
.shopi-plain .shopi-reason-kind {
  margin-top: 8px;
}
.shopi-said {
  margin: 8px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: #f7f7f7;
  font-size: 13px;
  line-height: 20px;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.shopi-timeline {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 13px;
  line-height: 20px;
}
.shopi-timeline li {
  position: relative;
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 0 0 12px 20px;
}
.shopi-timeline li:last-child {
  padding-bottom: 0;
}
.shopi-timeline li::before {
  content: "";
  position: absolute;
  top: 6px;
  left: 2px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #8a8a8a;
}
.shopi-timeline li:first-child::before {
  background: #303030;
}
.shopi-timeline li::after {
  content: "";
  position: absolute;
  top: 16px;
  bottom: -4px;
  left: 5.5px;
  width: 1px;
  background: #d4d4d4;
}
.shopi-timeline li:last-child::after {
  display: none;
}
.shopi-timeline time {
  color: #616161;
  white-space: nowrap;
}
@media (min-width: 1040px) and (min-height: 560px) {
  .shopi-returns {
    flex: 1 1 auto;
    min-height: 0;
    grid-template-columns: 320px minmax(0, 1fr);
  }
  .shopi-returns-list,
  .shopi-return {
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
  .shopi-return {
    /* Room for the cards' own edges and shadows, which a scrolling box would cut off. */
    margin: -4px;
    padding: 4px;
  }
}
.shopi-peek-link {
  color: #005bd3;
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}
.shopi-peek-link:hover {
  text-decoration: underline;
}
.shopi-peek-link:focus-visible {
  outline: 2px solid #005bd3;
  outline-offset: 2px;
  border-radius: 2px;
}
.shopi-return-actions .shopi-peek-link,
.shopi-panel-tools .shopi-peek-link {
  font-size: 13px;
  line-height: 20px;
  white-space: nowrap;
}
.shopi-peek-wait {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 24px 4px;
  color: #616161;
  font-size: 13px;
  line-height: 20px;
}
.shopi-sums {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px 0;
  margin: 0;
  font-size: 13px;
  line-height: 20px;
}
.shopi-sums dt {
  color: #303030;
}
.shopi-sums dt small {
  color: #616161;
  font-size: inherit;
}
.shopi-sums dd {
  margin: 0;
  padding-inline-start: 16px;
  text-align: end;
  white-space: nowrap;
}
.shopi-sums .shopi-sums-total {
  padding-top: 8px;
  border-top: 1px solid #ebebeb;
  font-weight: 650;
}
.shopi-sums + .shopi-plain {
  margin-top: 10px;
  color: #616161;
}
.shopi-parcel + .shopi-parcel {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid #ebebeb;
}
.shopi-parcel {
  font-size: 13px;
  line-height: 20px;
}
.shopi-parcel-more {
  color: #616161;
  overflow-wrap: anywhere;
}
.shopi-peek-chat {
  border: 1px solid #e3e3e3;
  border-radius: 12px;
  background: #ffffff;
}
${TRANSCRIPT_CSS}`;

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
const formatDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

const itemCount = (row: ChatReturnRow) => row.items.reduce((sum, item) => sum + item.quantity, 0);
const items = (count: number) => `${count} ${count === 1 ? "item" : "items"}`;

/** A custom element's current value, as Shopify's fields hold it. */
const valueOf = (element: Element | null) => String((element as { value?: unknown } | null)?.value ?? "");

function StateBadge({ state }: { state: ReturnState | null }) {
  return state ? (
    <s-badge tone={TONES[state]}>{RETURN_STATE_LABELS[state]}</s-badge>
  ) : (
    <s-badge tone="neutral">Not known</s-badge>
  );
}

/** One request in the list: a whole link, so it can be opened in a new tab or with the keyboard. */
function ListRow({
  row,
  current,
  href,
  onOpen,
}: {
  row: ChatReturnRow;
  current: boolean;
  href: string;
  onOpen?: (id: string) => void;
}) {
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    // A press that asks for a new tab or window is left to the browser.
    if (!onOpen || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onOpen(row.id);
  };
  const count = itemCount(row);
  const what = [count ? items(count) : "", row.customer?.name ?? ""].filter(Boolean).join(" · ");
  return (
    <a
      className="shopi-return-row"
      href={href}
      onClick={open}
      aria-current={current ? "true" : undefined}
      data-return-row={row.id}
    >
      <span className="shopi-return-row-top">
        <span className="shopi-return-row-name">{row.returnName || `Order ${row.orderName}`}</span>
        <span className="shopi-return-row-value">{formatMoney(row.value)}</span>
      </span>
      {what && <span className="shopi-return-row-what">{what}</span>}
      <span className="shopi-return-row-foot">
        <span className="shopi-return-row-when">{formatWhen(row.requestedAt)}</span>
        {/* Under "Waiting for your answer" every row is waiting: only another state is worth a badge. */}
        {row.state !== "REQUESTED" && <StateBadge state={row.state} />}
      </span>
    </a>
  );
}

/** A line of the order that is coming back: its picture, what it is, and what it cost. */
function Line({ item }: { item: ReturnItem }) {
  const more = [item.variant, item.sku ? `SKU: ${item.sku}` : ""].filter(Boolean).join(" · ");
  const each = formatMoney(item.unitPrice);
  return (
    <div className="shopi-line" data-line>
      {/* Without a picture Shopify's thumbnail draws its own empty frame. */}
      <s-thumbnail size="small" alt={item.image?.alt ?? ""} {...(item.image ? { src: item.image.url } : {})} />
      <div>
        <div className="shopi-line-name">{item.title}</div>
        {more && <div className="shopi-line-more">{more}</div>}
      </div>
      <div className="shopi-line-each">{each ? `${each} × ${item.quantity}` : `× ${item.quantity}`}</div>
      <div className="shopi-line-sum">{formatMoney(item.total)}</div>
    </div>
  );
}

/** What happened to the order and the request, newest first, as far as Shopify dates it. */
function timeline(row: ChatReturnRow): Array<{ what: string; when: string }> {
  const events: Array<{ what: string; when: string | null | undefined }> = [
    { what: "Order placed", when: row.order?.placedAt },
    { what: "Order delivered", when: row.order?.deliveredAt },
    { what: "Return requested in the chat", when: row.requestedAt },
    { what: "You approved the request", when: row.approvedAt },
    { what: "Return completed", when: row.closedAt },
  ];
  return events
    .filter((event): event is { what: string; when: string } => Boolean(event.when))
    .sort((one, other) => Date.parse(other.when) - Date.parse(one.when));
}

/**
 * A link that opens the side panel where the page has one, and is a plain
 * link where it has none. Still a real link either way: a press that asks
 * for a new tab or window is left to the browser.
 */
function PeekLink({
  href,
  top,
  kind,
  onPeek,
  onWarm,
  children,
}: {
  href: string;
  /** The address is outside the app: Shopify's own admin. */
  top?: boolean;
  kind: PeekKind;
  onPeek?: (kind: PeekKind) => void;
  onWarm?: (kind: PeekKind) => void;
  children: ReactNode;
}) {
  if (!onPeek) {
    return (
      <s-link href={href} {...(top ? { target: "_top" as const } : {})}>
        {children}
      </s-link>
    );
  }
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onPeek(kind);
  };
  return (
    <a
      className="shopi-peek-link"
      href={href}
      {...(top ? { target: "_top" } : {})}
      onClick={open}
      // Asked for as the pointer arrives, so the panel is filled by the time it opens.
      onMouseEnter={() => onWarm?.(kind)}
      onFocus={() => onWarm?.(kind)}
      data-peek={kind}
    >
      {children}
    </a>
  );
}

/** The order a return is for, as the side panel shows it. */
function OrderView({ order }: { order: OrderPeek }) {
  const sums: Array<{ label: string; note?: string; sum: string; total?: boolean }> = [
    { label: "Subtotal", sum: formatMoney(order.subtotal) },
    { label: "Shipping", note: order.shippingMethod, sum: formatMoney(order.shipping) },
    { label: "Discounts", sum: order.discounts ? `−${formatMoney(order.discounts)}` : "" },
    { label: "Tax", sum: formatMoney(order.tax) },
    { label: "Total", sum: formatMoney(order.total), total: true },
    { label: "Refunded", sum: formatMoney(order.refunded) },
  ].filter((line) => line.sum);
  return (
    <>
      <s-section accessibilityLabel="How the order stands" data-peek-card="state">
        <div className="shopi-facts-badges">
          {order.cancelledAt && <s-badge tone="critical">Cancelled</s-badge>}
          {order.payment && (
            <s-badge tone={PAYMENT_TONES[order.payment] ?? "neutral"}>{paymentLabel(order.payment)}</s-badge>
          )}
          {order.fulfillment && (
            <s-badge tone={FULFILLMENT_TONES[order.fulfillment] ?? "neutral"}>
              {fulfillmentLabel(order.fulfillment)}
            </s-badge>
          )}
        </div>
        {order.placedAt && <div className="shopi-plain">Placed {formatWhen(order.placedAt)}</div>}
        {order.cancelledAt && <div className="shopi-plain">Cancelled {formatWhen(order.cancelledAt)}</div>}
      </s-section>

      {order.items.length > 0 && (
        <s-section heading="Items" data-peek-card="items">
          <div className="shopi-lines">
            {order.items.map((item, index) => (
              <Line key={index} item={item} />
            ))}
            {order.moreItems && <div className="shopi-lines-total">The order holds more items than are listed here.</div>}
          </div>
        </s-section>
      )}

      {sums.length > 0 && (
        <s-section heading="Payment" data-peek-card="payment">
          <dl className="shopi-sums">
            {sums.map((line) => (
              <div key={line.label} style={{ display: "contents" }}>
                <dt className={line.total ? "shopi-sums-total" : undefined}>
                  {line.label}
                  {line.note && <small> · {line.note}</small>}
                </dt>
                <dd className={line.total ? "shopi-sums-total" : undefined}>{line.sum}</dd>
              </div>
            ))}
          </dl>
          {order.paidWith.length > 0 && <div className="shopi-plain">Paid with {order.paidWith.join(", ")}</div>}
        </s-section>
      )}

      {order.shipments.length > 0 && (
        <s-section heading="Delivery" data-peek-card="delivery">
          {order.shipments.map((parcel, index) => (
            <div key={index} className="shopi-parcel">
              <div>
                {parcel.status ? shipmentLabel(parcel.status) : "Sent"}
                {parcel.deliveredAt
                  ? ` · ${formatWhen(parcel.deliveredAt)}`
                  : parcel.sentAt
                    ? ` · sent ${formatWhen(parcel.sentAt)}`
                    : ""}
              </div>
              {parcel.tracking.length === 0 && <div className="shopi-parcel-more">No tracking number</div>}
              {parcel.tracking.map((track, at) => {
                const words = [track.company, track.number].filter(Boolean).join(" ") || "Track the parcel";
                return (
                  <div key={at} className="shopi-parcel-more">
                    {track.url ? (
                      <a className="shopi-peek-link" href={track.url} target="_blank" rel="noopener noreferrer">
                        {words}
                      </a>
                    ) : (
                      words
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </s-section>
      )}
    </>
  );
}

/** The chat a return was sent from, as the side panel shows it. */
function ChatView({ chat }: { chat: ChatPeek }) {
  const count = chat.messages.length;
  return (
    <>
      <s-section accessibilityLabel="About the chat" data-peek-card="about">
        <div className="shopi-plain">
          Started {formatWhen(chat.startedAt)} · {count} {count === 1 ? "message" : "messages"}
        </div>
        <div className="shopi-facts-badges">
          <s-badge tone={chat.signedIn ? "info" : "neutral"}>{chat.signedIn ? "Signed in" : "Guest"}</s-badge>
          {chat.rating && (
            <s-badge tone={chat.rating === "up" ? "success" : "critical"}>
              {chat.rating === "up" ? "Thumbs up" : "Thumbs down"}
            </s-badge>
          )}
        </div>
      </s-section>
      {/* What a customer wrote is drawn as text, never as markup. */}
      <div className="shopi-peek-chat" data-peek-card="chat">
        <Transcript messages={chat.messages} />
      </div>
    </>
  );
}

function Detail({
  shop,
  row,
  busy,
  locked,
  onApprove,
  onDecline,
  onPeek,
  onWarm,
}: {
  shop: string;
  row: ChatReturnRow;
  busy: boolean;
  /** Another request is being answered, or Shopify cannot be asked. */
  locked: boolean;
  onApprove: ReturnsBoardProps["onApprove"];
  onDecline: ReturnsBoardProps["onDecline"];
  /** Opens the side panel on the order or the chat; without it the links are plain. */
  onPeek?: (kind: PeekKind) => void;
  onWarm?: (kind: PeekKind) => void;
}) {
  const [declining, setDeclining] = useState(false);
  // Approve is asked twice: a press on it only asks, and the answer is sent by the press that confirms.
  const [approving, setApproving] = useState(false);
  const reason = useRef<HTMLElement | null>(null);
  const note = useRef<HTMLElement | null>(null);
  const off = locked ? { disabled: true } : {};
  const waiting = row.state === "REQUESTED";
  const orderUrl = `https://${shop}/admin/orders/${row.orderAdminId}`;
  const count = itemCount(row);
  const value = formatMoney(row.value);
  const happened = timeline(row);

  const decline = () => {
    const picked = valueOf(reason.current) as DeclineReason;
    onDecline(row.id, DECLINE_REASONS.includes(picked) ? picked : "OTHER", valueOf(note.current).trim());
  };

  return (
    <div className="shopi-return" data-return={row.id}>
      <div className="shopi-return-head">
        <div>
          <div className="shopi-return-title">
            <h2 className="shopi-return-name">{row.returnName || `Order ${row.orderName}`}</h2>
            <StateBadge state={row.state} />
            {row.order?.payment && (
              <s-badge tone={PAYMENT_TONES[row.order.payment] ?? "neutral"}>{paymentLabel(row.order.payment)}</s-badge>
            )}
            {row.order?.fulfillment && (
              <s-badge tone={FULFILLMENT_TONES[row.order.fulfillment] ?? "neutral"}>
                {fulfillmentLabel(row.order.fulfillment)}
              </s-badge>
            )}
          </div>
          <div className="shopi-return-sub">
            Requested {formatWhen(row.requestedAt)} in the chat, for order {row.orderName}
          </div>
        </div>
        <div className="shopi-return-actions">
          <PeekLink href={orderUrl} top kind="order" onPeek={onPeek} onWarm={onWarm}>
            {onPeek ? "View order" : "Open order in Shopify"}
          </PeekLink>
          {waiting && !declining && !approving && (
            <>
              <s-button onClick={() => setDeclining(true)} {...(busy || locked ? { disabled: true } : {})}>
                Decline
              </s-button>
              <s-button variant="primary" onClick={() => setApproving(true)} {...(busy || locked ? { disabled: true } : {})}>
                Approve
              </s-button>
            </>
          )}
        </div>
      </div>

      {waiting && approving && (
        <s-section heading="Approve this return?" data-confirm="approve">
          <s-stack direction="block" gap="small-200">
            <s-paragraph>
              {row.returnName || `Order ${row.orderName}`}
              {count > 0 ? `, ${count} ${count === 1 ? "item" : "items"}` : ""}
              {value ? `, ${value}` : ""}. Shopify emails the customer that their return is approved.
            </s-paragraph>
            <s-stack direction="inline" gap="small-200">
              <s-button variant="primary" onClick={() => onApprove(row.id)} {...(busy ? { loading: true } : off)}>
                Yes, approve
              </s-button>
              <s-button variant="tertiary" onClick={() => setApproving(false)} {...(busy ? { disabled: true } : {})}>
                Back
              </s-button>
            </s-stack>
          </s-stack>
        </s-section>
      )}

      {waiting && declining && (
        <s-section heading="Decline this request">
          <s-stack direction="block" gap="small-200">
            <s-grid gridTemplateColumns="repeat(auto-fit, minmax(240px, 1fr))" gap="small-200">
              <s-select
                ref={(element: HTMLElement | null) => {
                  reason.current = element;
                }}
                label="Why it is declined"
                name="declineReason"
                value={DECLINE_REASONS[0]}
              >
                {DECLINE_REASONS.map((value) => (
                  <s-option key={value} value={value}>
                    {DECLINE_REASON_LABELS[value]}
                  </s-option>
                ))}
              </s-select>
              <s-text-field
                ref={(element: HTMLElement | null) => {
                  note.current = element;
                }}
                label="Message to the customer (optional)"
                name="declineNote"
                maxLength={DECLINE_NOTE_MAX}
              />
            </s-grid>
            <s-stack direction="inline" gap="small-200">
              <s-button variant="primary" tone="critical" onClick={decline} {...(busy ? { loading: true } : off)}>
                Decline request
              </s-button>
              <s-button variant="tertiary" onClick={() => setDeclining(false)} {...(busy ? { disabled: true } : {})}>
                Back
              </s-button>
            </s-stack>
          </s-stack>
        </s-section>
      )}

      <div className="shopi-return-body">
        <div className="shopi-return-column">
          {row.items.length > 0 && (
            <s-section accessibilityLabel="Items to return" data-card="items">
              <h3 className="shopi-card-title">
                Items to return
                <s-badge tone="neutral">{String(count)}</s-badge>
              </h3>
              <div className="shopi-lines">
                {row.items.map((item, index) => (
                  <Line key={index} item={item} />
                ))}
                {value && (
                  <div className="shopi-lines-total" data-return-value>
                    <span>Value of what is coming back ({items(count)})</span>
                    <strong>{value}</strong>
                  </div>
                )}
              </div>
            </s-section>
          )}

          {(row.reasonKind || row.reasonWords) && (
            <s-section heading="Reason for the return" data-card="reason">
              {row.reasonKind && <div className="shopi-reason-kind">{row.reasonKind}</div>}
              {row.reasonWords && row.reasonWords !== row.reasonKind && (
                <p className="shopi-said" data-customer-words>
                  {row.reasonWords}
                </p>
              )}
            </s-section>
          )}

          {row.declined && (row.declined.reason || row.declined.note) && (
            <s-section heading="Your answer" data-card="answer">
              <div className="shopi-plain">
                <s-badge tone="critical">Declined</s-badge>
                {row.declined.reason && <div className="shopi-reason-kind">{row.declined.reason}</div>}
                {row.declined.note && (
                  <p className="shopi-said" data-your-words>
                    {row.declined.note}
                  </p>
                )}
              </div>
            </s-section>
          )}

          {happened.length > 0 && (
            <s-section heading="Timeline" data-card="timeline">
              <ol className="shopi-timeline">
                {happened.map((event) => (
                  <li key={event.what}>
                    <span>{event.what}</span>
                    <time dateTime={event.when}>{formatWhen(event.when)}</time>
                  </li>
                ))}
              </ol>
            </s-section>
          )}
        </div>

        <div className="shopi-return-column">
          <s-section heading="Order" data-card="order">
            <dl className="shopi-facts">
              <div className="shopi-facts-row">
                <dd>
                  <PeekLink href={orderUrl} top kind="order" onPeek={onPeek} onWarm={onWarm}>
                    {row.orderName}
                  </PeekLink>
                </dd>
                {row.order?.total && <dd>{formatMoney(row.order.total)}</dd>}
              </div>
              {row.order && (
                <>
                  <div>
                    <dt>Placed</dt>
                    <dd>{formatDay(row.order.placedAt)}</dd>
                  </div>
                  {row.order.deliveredAt && (
                    <div>
                      <dt>Delivered</dt>
                      <dd>{formatDay(row.order.deliveredAt)}</dd>
                    </div>
                  )}
                </>
              )}
            </dl>
          </s-section>

          {row.customer && (
            <s-section heading="Customer" data-card="customer">
              <dl className="shopi-facts">
                {row.customer.name && (
                  <div>
                    <dd>{row.customer.name}</dd>
                  </div>
                )}
                {(row.customer.email || row.customer.phone) && (
                  <div>
                    <dt>Contact information</dt>
                    {row.customer.email && <dd>{row.customer.email}</dd>}
                    {row.customer.phone && <dd>{row.customer.phone}</dd>}
                  </div>
                )}
                {row.customer.address.length > 0 && (
                  <div>
                    <dt>Shipping address</dt>
                    {row.customer.address.map((line, index) => (
                      <dd key={index}>{line}</dd>
                    ))}
                  </div>
                )}
              </dl>
            </s-section>
          )}

          {row.conversation && (
            <s-section heading="Conversation" data-card="conversation">
              <div className="shopi-plain" data-conversation-of={row.id}>
                {row.conversation === "gone" ? (
                  "No longer on record"
                ) : (
                  <PeekLink
                    href={`/app/conversations?id=${row.conversation.id}`}
                    kind="chat"
                    onPeek={onPeek}
                    onWarm={onWarm}
                  >
                    Read the chat ({row.conversation.messages}{" "}
                    {row.conversation.messages === 1 ? "message" : "messages"})
                  </PeekLink>
                )}
              </div>
            </s-section>
          )}
        </div>
      </div>
    </div>
  );
}

export function ReturnsBoard({
  shop,
  rows,
  live,
  openId,
  hrefFor,
  onOpen,
  busyId,
  error,
  onApprove,
  onDecline,
  readPeek,
}: ReturnsBoardProps) {
  const { waiting, answered } = splitReturns(rows);
  // Without an address to keep the pick in (a test, a page that gives none), it is kept here.
  const [picked, setPicked] = useState<string | null>(null);
  const wanted = openId ?? picked;
  const open = rows.find((row) => row.id === wanted) ?? waiting[0] ?? rows[0] ?? null;

  // The request that is picked is brought into view in the list: it may be far down it.
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const current = list.current?.querySelector<HTMLElement>('[aria-current="true"]');
    current?.scrollIntoView?.({ block: "nearest" });
  }, [open?.id]);

  // The side panel: which request it is for and what it shows. `data` is
  // undefined while it is being read and null when it could not be.
  const [peek, setPeek] = useState<{ id: string; kind: PeekKind; data: ReturnPeek | null | undefined } | null>(null);
  const asked = useRef(new Map<string, { at: number; answer: Promise<ReturnPeek | null> }>());
  const ask = useCallback(
    (id: string, kind: PeekKind): Promise<ReturnPeek | null> => {
      if (!readPeek) return Promise.resolve(null);
      const key = `${kind}:${id}`;
      const had = asked.current.get(key);
      if (had && Date.now() - had.at < PEEK_FRESH_MS) return had.answer;
      const answer = readPeek(id, kind).catch(() => null);
      asked.current.set(key, { at: Date.now(), answer });
      // What could not be read is asked for again the next time.
      void answer.then((data) => {
        if (!data && asked.current.get(key)?.answer === answer) asked.current.delete(key);
      });
      return answer;
    },
    [readPeek],
  );
  const showPeek = (id: string, kind: PeekKind) => {
    setPeek({ id, kind, data: undefined });
    void ask(id, kind).then((data) =>
      setPeek((now) => (now && now.id === id && now.kind === kind ? { ...now, data } : now)),
    );
  };
  const closePeek = useCallback(() => setPeek(null), []);
  // A panel belongs to the request beside it: it is not drawn over another.
  const peeked = peek && peek.id === open?.id ? open : null;

  const row = (one: ChatReturnRow) => (
    <ListRow
      key={one.id}
      row={one}
      current={one.id === open?.id}
      href={hrefFor ? hrefFor(one.id) : `?id=${encodeURIComponent(one.id)}`}
      onOpen={(id) => {
        setPicked(id);
        onOpen?.(id);
      }}
    />
  );

  return (
    <>
      <Css rules={RETURNS_CSS} />
      {error && (
        <s-banner tone="critical" heading="That answer wasn't sent">
          {error}
        </s-banner>
      )}
      {!live && (
        <s-banner tone="warning" heading="Shopify couldn't be reached">
          The requests are listed without how they stand, and can&apos;t be answered from here
          right now. Reload the page to try again.
        </s-banner>
      )}

      {rows.length === 0 || !open ? (
        <s-section heading="No return requests yet">
          <s-paragraph>
            When a customer asks for a return in the chat, the request appears here for you to
            approve or decline.
          </s-paragraph>
        </s-section>
      ) : (
        <div className="shopi-returns">
          <div ref={list} className="shopi-returns-list">
            <div className="shopi-returns-group" data-waiting={waiting.length}>
              Waiting for your answer
              <CountDot count={waiting.length} label="return requests waiting for your answer" />
            </div>
            {waiting.length ? (
              <div className="shopi-returns-rows">{waiting.map(row)}</div>
            ) : (
              <div className="shopi-returns-none">Nothing is waiting.</div>
            )}
            <div className="shopi-returns-group" data-answered={answered.length}>
              Answered ({answered.length})
            </div>
            {answered.length ? (
              <div className="shopi-returns-rows">{answered.map(row)}</div>
            ) : (
              <div className="shopi-returns-none">Nothing has been answered yet.</div>
            )}
          </div>
          {/* Drawn afresh for each request, so a half-filled decline or a half-made approval does not follow to the next. */}
          <Detail
            key={open.id}
            shop={shop}
            row={open}
            busy={busyId === open.id}
            locked={!live || (busyId !== null && busyId !== open.id)}
            onApprove={onApprove}
            onDecline={onDecline}
            {...(readPeek
              ? {
                  onPeek: (kind: PeekKind) => showPeek(open.id, kind),
                  onWarm: (kind: PeekKind) => void ask(open.id, kind),
                }
              : {})}
          />
        </div>
      )}

      {peek && peeked && (
        <SidePanel
          title={
            peek.kind === "order"
              ? `Order ${peek.data?.kind === "order" ? peek.data.order.name : peeked.orderName}`
              : `Chat for ${peeked.returnName || `order ${peeked.orderName}`}`
          }
          onClose={closePeek}
          tools={
            // The whole of it is one press away, for what the panel does not do.
            peek.kind === "order" ? (
              <a
                className="shopi-peek-link"
                href={`https://${shop}/admin/orders/${peeked.orderAdminId}`}
                target="_top"
                data-peek-full
              >
                Open in Shopify
              </a>
            ) : peeked.conversation && peeked.conversation !== "gone" ? (
              <s-link href={`/app/conversations?id=${peeked.conversation.id}`} data-peek-full>
                Open in Conversations
              </s-link>
            ) : null
          }
        >
          {peek.data === undefined ? (
            <div className="shopi-peek-wait" data-peek-state="loading">
              <s-spinner size="base" accessibilityLabel="Loading" />
              {peek.kind === "order" ? "Reading the order from Shopify" : "Opening the chat"}
            </div>
          ) : peek.data === null ? (
            <s-section data-peek-state="failed">
              <s-stack direction="block" gap="small-200">
                <s-paragraph>
                  {peek.kind === "order"
                    ? "The order couldn't be read from Shopify just now."
                    : "The chat couldn't be opened. It may have been deleted since."}
                </s-paragraph>
                <s-stack direction="inline">
                  <s-button onClick={() => showPeek(peek.id, peek.kind)}>Try again</s-button>
                </s-stack>
              </s-stack>
            </s-section>
          ) : peek.data.kind === "order" ? (
            <OrderView order={peek.data.order} />
          ) : (
            <ChatView chat={peek.data.chat} />
          )}
        </SidePanel>
      )}
    </>
  );
}
