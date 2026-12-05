/**
 * The Returns page's content: the return requests customers sent from the
 * chat, those waiting for an answer beside those already answered, each with
 * what is being returned and why, and the two answers a merchant can give.
 *
 * It knows nothing of how an answer is sent: the page hands it the rows and
 * is told what was pressed.
 */
import { useRef, useState } from "react";

import {
  DECLINE_NOTE_MAX,
  DECLINE_REASON_LABELS,
  DECLINE_REASONS,
  RETURN_STATE_LABELS,
  splitReturns,
  type ChatReturnRow,
  type DeclineReason,
  type ReturnState,
} from "../assistant/chat-returns";
import { CountDot } from "./CountDot";
import { CardColumn, Cards } from "./PageColumns";

export interface ReturnsBoardProps {
  /** The shop's domain, for links to its orders in the Shopify admin. */
  shop: string;
  rows: ChatReturnRow[];
  /** False when Shopify could not be asked how the requests stand. */
  live: boolean;
  /** The request an answer is on its way for. */
  busyId: string | null;
  /** Why the last answer was not taken; empty when there is nothing to say. */
  error: string;
  onApprove: (id: string) => void;
  onDecline: (id: string, reason: DeclineReason, note: string) => void;
}

const TONES: Record<ReturnState, "warning" | "success" | "critical" | "neutral"> = {
  REQUESTED: "warning",
  OPEN: "success",
  DECLINED: "critical",
  CLOSED: "success",
  CANCELED: "neutral",
};

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A custom element's current value, as Shopify's fields hold it. */
const valueOf = (element: Element | null) => String((element as { value?: unknown } | null)?.value ?? "");

function ReturnCard({
  shop,
  row,
  busy,
  locked,
  onApprove,
  onDecline,
}: {
  shop: string;
  row: ChatReturnRow;
  busy: boolean;
  /** Another request is being answered, or Shopify cannot be asked. */
  locked: boolean;
  onApprove: ReturnsBoardProps["onApprove"];
  onDecline: ReturnsBoardProps["onDecline"];
}) {
  const [declining, setDeclining] = useState(false);
  const reason = useRef<HTMLElement | null>(null);
  const note = useRef<HTMLElement | null>(null);
  const off = locked ? { disabled: true } : {};

  const decline = () => {
    const picked = valueOf(reason.current) as DeclineReason;
    onDecline(row.id, DECLINE_REASONS.includes(picked) ? picked : "OTHER", valueOf(note.current).trim());
  };

  return (
    <s-box padding="base" borderWidth="base" borderRadius="base" data-return={row.id}>
      <s-stack direction="block" gap="small-200">
        <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="center">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-heading>Order {row.orderName}</s-heading>
            {row.state ? (
              <s-badge tone={TONES[row.state]}>{RETURN_STATE_LABELS[row.state]}</s-badge>
            ) : (
              <s-badge tone="neutral">Not known</s-badge>
            )}
          </s-stack>
          <s-text color="subdued">{formatWhen(row.requestedAt)}</s-text>
        </s-grid>

        {row.items.length > 0 && (
          <s-unordered-list>
            {row.items.map((item, index) => (
              <s-list-item key={index}>
                {item.quantity} × {item.title}
              </s-list-item>
            ))}
          </s-unordered-list>
        )}
        {row.reason && (
          <s-text>
            <s-text color="subdued">Reason: </s-text>
            {row.reason}
          </s-text>
        )}
        {row.conversation && (
          <s-text data-conversation-of={row.id}>
            <s-text color="subdued">Conversation: </s-text>
            {row.conversation === "gone" ? (
              "no longer on record"
            ) : (
              <s-link href={`/app/conversations?id=${row.conversation.id}`}>
                Read the chat ({row.conversation.messages}{" "}
                {row.conversation.messages === 1 ? "message" : "messages"})
              </s-link>
            )}
          </s-text>
        )}
        {row.declined && (row.declined.reason || row.declined.note) && (
          <s-text>
            <s-text color="subdued">You declined: </s-text>
            {[row.declined.reason, row.declined.note].filter(Boolean).join(". ")}
          </s-text>
        )}

        {declining && row.state === "REQUESTED" ? (
          <s-stack direction="block" gap="small-200">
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
            <s-stack direction="inline" gap="small-200">
              <s-button variant="primary" tone="critical" onClick={decline} {...(busy ? { loading: true } : off)}>
                Decline request
              </s-button>
              <s-button variant="tertiary" onClick={() => setDeclining(false)} {...(busy ? { disabled: true } : {})}>
                Back
              </s-button>
            </s-stack>
          </s-stack>
        ) : (
          <s-stack direction="inline" gap="small-200" alignItems="center">
            {row.state === "REQUESTED" && (
              <>
                <s-button
                  variant="primary"
                  onClick={() => onApprove(row.id)}
                  {...(busy ? { loading: true } : off)}
                >
                  Approve
                </s-button>
                <s-button onClick={() => setDeclining(true)} {...(busy || locked ? { disabled: true } : {})}>
                  Decline
                </s-button>
              </>
            )}
            <s-link href={`https://${shop}/admin/orders/${row.orderAdminId}`} target="_top">
              Open order in Shopify
            </s-link>
          </s-stack>
        )}
      </s-stack>
    </s-box>
  );
}

export function ReturnsBoard({ shop, rows, live, busyId, error, onApprove, onDecline }: ReturnsBoardProps) {
  const { waiting, answered } = splitReturns(rows);
  const card = (row: ChatReturnRow) => (
    <ReturnCard
      key={row.id}
      shop={shop}
      row={row}
      busy={busyId === row.id}
      locked={!live || (busyId !== null && busyId !== row.id)}
      onApprove={onApprove}
      onDecline={onDecline}
    />
  );

  return (
    <s-stack direction="block" gap="base">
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

      {rows.length === 0 ? (
        <s-section heading="No return requests yet">
          <s-paragraph>
            When a customer asks for a return in the chat, the request appears here for you to
            approve or decline.
          </s-paragraph>
        </s-section>
      ) : (
        <Cards>
          <CardColumn>
            <s-section accessibilityLabel={`Waiting for your answer (${waiting.length})`} data-waiting={waiting.length}>
              <s-stack direction="block" gap="base">
                {/* Its own heading line, so the count can stand beside it in red. */}
                <s-stack direction="inline" alignItems="center">
                  <s-heading>Waiting for your answer</s-heading>
                  <CountDot count={waiting.length} label="return requests waiting for your answer" />
                </s-stack>
                {waiting.length ? (
                  waiting.map(card)
                ) : (
                  <s-text color="subdued">Nothing is waiting.</s-text>
                )}
              </s-stack>
            </s-section>
          </CardColumn>
          <CardColumn>
            <s-section heading={`Answered (${answered.length})`}>
              <s-stack direction="block" gap="base">
                {answered.length ? (
                  answered.map(card)
                ) : (
                  <s-text color="subdued">Nothing has been answered yet.</s-text>
                )}
              </s-stack>
            </s-section>
          </CardColumn>
        </Cards>
      )}
    </s-stack>
  );
}
