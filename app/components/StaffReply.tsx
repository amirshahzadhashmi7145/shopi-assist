/**
 * A customer chat that is open in the admin, kept as it stands, and the
 * field a person at the store writes to the customer from. Used wherever a
 * chat is open: the Conversations page, and the chat's side panel on the
 * Returns page (the merchant asked to answer from there as well), so both
 * behave the same.
 *
 * The chat is read again every few seconds with a plain request (the caller
 * gives `readThread`, which never throws), so what the customer writes
 * shows without a reload; a read that lacks a message already shown is
 * dropped, never drawn over a newer one. A message that could not be sent
 * stays in the field with the reason under it.
 */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";

import { STAFF_MESSAGE_MAX, type ThreadMessage } from "../assistant/staff-replies";
import type { SentReply } from "./conversation-thread";
import { readWhenTold, type Live } from "./live";

/** How often an open chat is read again. */
export const THREAD_REFRESH_MS = 4000;

/** Plain CSS, to be given to `Css` by whatever draws the field. */
export const REPLY_CSS = `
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
}`;

/** Whether what was just read holds everything already shown: an older read is not put over a newer one. */
const holdsAll = (read: ThreadMessage[], shown: ThreadMessage[]) => {
  const ids = new Set(read.map((message) => message.id));
  return shown.every((message) => ids.has(message.id));
};

/**
 * The chat as it stands now: as it was drawn (`opened`), then as the app
 * says since (the customer's messages, and the ones sent from here).
 * `thread` is the element the messages are drawn in: what is said while the
 * chat is open is brought into view there.
 */
export function useLiveThread({
  id,
  opened,
  thread,
  readThread,
  sendReply,
  atOnce = false,
  live: nudges,
}: {
  id: string;
  opened: ThreadMessage[];
  thread: RefObject<HTMLElement | null>;
  readThread?: (id: string) => Promise<ThreadMessage[] | null>;
  sendReply?: (id: string, text: string) => Promise<SentReply>;
  /** Read once as the chat is opened too: for a chat drawn from a read that may be a little old. */
  atOnce?: boolean;
  /**
   * The app saying that something was written (`live.ts`). With it the chat is
   * read when the app names it, and on its own only while that connection is
   * not up; without it, every few seconds as before.
   */
  live?: Live;
}): { shown: ThreadMessage[]; joined: boolean; send: (text: string) => Promise<SentReply> } {
  const [live, setLive] = useState<ThreadMessage[] | null>(null);
  const shown = live && holdsAll(live, opened) ? live : opened;
  const latest = useRef(shown);
  useEffect(() => {
    latest.current = shown;
  });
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
    if (atOnce) void look();
    // Told by the app that this chat was written in, or that it can tell again: read now.
    const whenTold = readWhenTold(look);
    const unwatch = nudges?.watch((changed) => {
      if (changed === null || changed === id) whenTold.told();
    });
    // Asked on its own only while the app cannot say.
    const timer = setInterval(() => {
      if (!nudges?.up()) void look();
    }, THREAD_REFRESH_MS);
    return () => {
      gone = true;
      unwatch?.();
      whenTold.stop();
      clearInterval(timer);
    };
  }, [id, readThread, atOnce, nudges]);
  // What is said while the chat is open is brought into view.
  const count = shown.length;
  const drawn = useRef(count);
  useEffect(() => {
    if (count > drawn.current) thread.current?.lastElementChild?.scrollIntoView?.({ block: "end" });
    drawn.current = count;
  }, [count, thread]);
  const joined = shown.some((message) => message.role === "staff");
  const send = async (text: string): Promise<SentReply> => {
    const sent = await sendReply!(id, text);
    if (sent.ok) setLive([...latest.current.filter((message) => message.id !== sent.message.id), sent.message]);
    return sent;
  };
  return { shown, joined, send };
}

export function Reply({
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
