/**
 * A chat as it is read in the admin: the customer's messages on one side and
 * the assistant's on the other, each with who said it and when. Used by the
 * Conversations page and by the side panel on the Returns page, so a chat
 * reads the same in both.
 *
 * What a customer wrote is drawn as a text node and the assistant's links as
 * plain text: never markup built from a message. What a person at the store
 * wrote from the Conversations page is drawn the way the assistant's is.
 */
import type { Ref } from "react";

import { splitByMatches } from "../assistant/text-search";
import { RichText } from "./RichText";

/** Plain CSS, to be given to `Css` by whatever draws a transcript. The colours are Shopify's. */
export const TRANSCRIPT_CSS = `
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
.shopi-turn[data-from="assistant"],
.shopi-turn[data-from="staff"] {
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
}
/* A person at the store, told apart from the assistant at a glance. */
.shopi-turn[data-from="staff"] .shopi-bubble {
  background: #dff3e4;
  border-end-end-radius: 4px;
}
.shopi-turn[data-from="staff"] .shopi-turn-who {
  color: #0c5132;
  font-weight: 550;
}`;

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A text with what is being searched for marked in it. Always text, never markup. */
export function Highlighted({ text, pattern }: { text: string; pattern: RegExp | null }) {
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

export interface TranscriptMessage {
  id: string;
  /** "staff": a person at the store, writing from the Conversations page. */
  role: "user" | "assistant" | "staff";
  content: string;
  /** When it was said, as an ISO date. */
  at: string;
}

const WHO = { user: "Customer", assistant: "Assistant", staff: "Staff" } as const;

export function Transcript({
  messages,
  pattern = null,
  threadRef,
}: {
  messages: TranscriptMessage[];
  /** What is being searched for, to mark it where it shows. */
  pattern?: RegExp | null;
  threadRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div className="shopi-thread" ref={threadRef}>
      {messages.map((message) => (
        <div key={message.id} className="shopi-turn" data-from={message.role}>
          <span className="shopi-turn-who">
            {WHO[message.role] ?? "Assistant"} · {formatWhen(message.at)}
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
  );
}
