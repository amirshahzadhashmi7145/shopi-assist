/**
 * A connection that is held open and written to as things happen (Server-
 * Sent Events): what the hub's news travels on. One request, answered a
 * line at a time for as long as the listener stays, in place of a request
 * every few seconds.
 *
 * A connection is never kept without end: it is closed after a few minutes
 * and the listener connects again, so one that was left behind (a tab that
 * went away without saying so) does not stay. A beat is written at once
 * and every so often after: nothing between the server and the browser then
 * takes a quiet connection for a dead one, and the listener knows from it
 * that what is written really reaches it. Some tunnels and proxies hold a
 * connection like this back until it ends; a listener that hears no beat
 * goes on asking as it did before, and one that took the open connection
 * alone for proof would wait for news that never comes.
 */

/** How long one connection is kept before the listener is asked to connect again. */
export const LIVE_STREAM_MS = 5 * 60_000;
/** How often a beat is written. */
export const LIVE_BEAT_MS = 20_000;
/** How long a listener waits before it connects again. */
export const LIVE_RETRY_MS = 3000;

export type LiveSend = (event: string, data: string) => void;

const BEAT = "event: beat\ndata: 1\n\n";

const HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  // Not kept anywhere, and not altered on its way: compressed, it would be held back until it was "full".
  "Cache-Control": "no-store, no-transform",
  "X-Accel-Buffering": "no",
};

/**
 * The open connection. `listen` is given the way to write an event and gives
 * back the way to stop listening, which is called once however the
 * connection ends: the browser left, the time was up, or nothing could be
 * written any more.
 */
export function liveStream(
  request: Request,
  listen: (send: LiveSend) => () => void,
  options: { headers?: Record<string, string>; maxMs?: number; beatMs?: number } = {},
): Response {
  const encoder = new TextEncoder();
  let end: () => void = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let done = false;
      let stop: () => void = () => {};
      const write = (text: string) => {
        if (done) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          end();
        }
      };
      const beat = setInterval(() => write(BEAT), options.beatMs ?? LIVE_BEAT_MS);
      const limit = setTimeout(() => end(), options.maxMs ?? LIVE_STREAM_MS);
      end = () => {
        if (done) return;
        done = true;
        clearInterval(beat);
        clearTimeout(limit);
        request.signal.removeEventListener("abort", end);
        try {
          stop();
        } catch {
          // Stopping is best effort.
        }
        try {
          controller.close();
        } catch {
          // Already closed by the other side.
        }
      };
      request.signal.addEventListener("abort", end);
      write(`retry: ${LIVE_RETRY_MS}\n\n${BEAT}`);
      // Only what is safe on one line is written: an event's name and its data are the app's own words and ids.
      const clean = (value: string) => value.replace(/[\r\n]/g, "");
      stop = listen((event, data) => write(`event: ${clean(event)}\ndata: ${clean(data)}\n\n`));
      if (request.signal.aborted) end();
    },
    cancel() {
      end();
    },
  });
  return new Response(body, { headers: { ...HEADERS, ...options.headers } });
}
