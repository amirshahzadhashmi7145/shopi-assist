/**
 * Listens, for the admin's pages, to the app saying that something was
 * written in one of the shop's chats (`app.live.tsx`), over one connection
 * that stays open: in place of asking every few seconds whether there is
 * anything new, which the merchant wanted gone.
 *
 * It only says which chat; the page then reads what it shows the way it
 * always did. One connection serves every part of a page that listens, is
 * opened when the first of them starts and closed when the last one stops,
 * and is put down while nobody is looking at the page. Each time it comes
 * up, every listener is told once with no chat named: anything may have
 * been written while it was down.
 *
 * It is a plain `fetch` whose answer is read as it comes, never one of the
 * router's own requests (a failed one of those replaces the page) and never
 * a reason for a page to fail: while the connection is not up, `up()` says
 * so and the page asks on its own as before. In the Shopify admin, App
 * Bridge signs requests made with `fetch` to the app's own address.
 *
 * The connection counts as up only once something was heard on it, and
 * only while the app's beats keep coming: some tunnels and proxies hold
 * such a connection back until it ends, and a page that took the open
 * connection alone for proof would stop asking and never be told.
 */
export const LIVE_PATH = "/app/live";

/** Told which chat was written in; null when the connection has just come up. */
export type Nudge = (conversationId: string | null) => void;

/** How a page listens: given to whatever keeps a list or a chat up to date. */
export interface Live {
  /** Starts listening. Gives the way to stop. */
  watch: (onNudge: Nudge) => () => void;
  /** Whether the connection is up: while it is not, the page asks on its own. */
  up: () => boolean;
}

type Ask = (input: string, init?: RequestInit) => Promise<Response>;

/** The longest wait before connecting again after a failure. */
const RETRY_MAX_MS = 2 * 60_000;
/** After a connection that had been up ends (the app closes each after a few minutes). */
const AGAIN_MS = 1000;
/** A connection on which nothing is heard this soon is put down: the app writes a beat at once. */
export const LIVE_FIRST_MS = 15_000;
/** And one that goes quiet for this long, the app writing a beat every twenty seconds. */
export const LIVE_QUIET_MS = 50_000;

/** Reads an open connection, giving each event's name and what it says. Ends when the connection does. */
export async function readEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let kept = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    kept += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = kept.indexOf("\n\n")) !== -1) {
      const lines = kept.slice(0, cut).split("\n");
      kept = kept.slice(cut + 2);
      const event = lines.find((line) => line.startsWith("event: "))?.slice(7).trim();
      const data = lines.find((line) => line.startsWith("data: "))?.slice(6).trim();
      if (event) onEvent(event, data ?? "");
    }
    // A connection that never ends a line is not kept in memory.
    if (kept.length > 4096) kept = "";
  }
}

/** A read that has not answered by now is no longer waited for. */
export const TOLD_READ_MS = 20_000;

/**
 * Reads when told, one read at a time: told again while reading (a busy
 * shop is told many times a second), it reads once more after, and no
 * sooner than `gapMs` after the read before. A read that never answers is
 * waited for only so long: the next telling must not be lost to it.
 * `stop` ends it.
 */
export function readWhenTold(read: () => Promise<unknown>, gapMs = 0): { told: () => void; stop: () => void } {
  let busy = false;
  let again = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const told = () => {
    if (stopped) return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    let given: ReturnType<typeof setTimeout> | undefined;
    const patience = new Promise<void>((resolve) => {
      given = setTimeout(resolve, TOLD_READ_MS);
    });
    let reading: Promise<unknown>;
    try {
      reading = Promise.resolve(read());
    } catch {
      reading = Promise.resolve();
    }
    void Promise.race([reading.catch(() => {}), patience])
      .then(() => {
        clearTimeout(given);
        timer = setTimeout(() => {
          busy = false;
          if (again && !stopped) {
            again = false;
            told();
          }
        }, gapMs);
      });
  };
  return {
    told,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** One connection for one page, shared by all of it that listens. */
export function createLive(ask: Ask = (input, init) => fetch(input, init), path: string = LIVE_PATH): Live {
  const listeners = new Set<Nudge>();
  let up = false;
  let running = false;
  let failures = 0;
  let current: AbortController | null = null;
  let wake: (() => void) | null = null;

  const tell = (conversationId: string | null) => {
    for (const listener of [...listeners]) {
      try {
        listener(conversationId);
      } catch {
        // One part of the page failing is no reason not to tell the next.
      }
    }
  };
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  /** Waits, unless woken first (the page is looked at again, or nobody listens any more). */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wake = null;
        resolve();
      }
      wake = done;
    });
  const seen = () => {
    // A page nobody is looking at holds no connection; looked at again, it connects at once.
    if (hidden()) current?.abort();
    else wake?.();
  };

  const run = async () => {
    if (running) return;
    running = true;
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", seen);
    while (listeners.size > 0) {
      if (hidden()) {
        await pause(RETRY_MAX_MS);
        continue;
      }
      let was = false;
      current = new AbortController();
      try {
        const response = await ask(path, { headers: { Accept: "text/event-stream" }, signal: current.signal });
        const type = response.headers.get("Content-Type") ?? "";
        if (response.ok && response.body && type.includes("text/event-stream")) {
          const line = current;
          let quiet = setTimeout(() => line.abort(), LIVE_FIRST_MS);
          try {
            await readEvents(response.body, (event, data) => {
              clearTimeout(quiet);
              quiet = setTimeout(() => line.abort(), LIVE_QUIET_MS);
              if (!up) {
                // Heard: what the app writes does reach this page.
                up = true;
                was = true;
                failures = 0;
                tell(null);
              }
              if (event === "chat" && data) tell(data);
            });
          } finally {
            clearTimeout(quiet);
          }
        }
      } catch {
        // Not reachable, or put down: tried again below.
      }
      up = false;
      current = null;
      if (listeners.size === 0) break;
      failures = was ? 0 : failures + 1;
      await pause(was ? AGAIN_MS : Math.min(RETRY_MAX_MS, 1000 * 2 ** Math.min(failures, 7)));
    }
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", seen);
    running = false;
  };

  return {
    watch(onNudge) {
      listeners.add(onNudge);
      void run();
      return () => {
        listeners.delete(onNudge);
        if (listeners.size === 0) {
          current?.abort();
          wake?.();
        }
      };
    },
    up: () => up,
  };
}

/** The admin's own connection: one for the page, whoever on it listens. */
export const live: Live = createLive();
