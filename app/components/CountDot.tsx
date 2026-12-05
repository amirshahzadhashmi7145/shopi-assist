/**
 * The red counter: a small filled circle with a number in it, for things
 * waiting on the merchant. Drawn only while there is something to count.
 */
import { Css } from "./Css";

const DOT_CSS = `
.shopi-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  min-width: 20px;
  height: 20px;
  margin-inline-start: 6px;
  padding: 0 6px;
  border-radius: 10px;
  background: #e51c00;
  color: #ffffff;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  font-size: 12px;
  font-weight: 650;
  line-height: 20px;
  vertical-align: middle;
}`;

/** "99+" from a hundred up, so the circle stays a circle. */
export const countText = (count: number) => (count > 99 ? "99+" : String(count));

export function CountDot({ count, label }: { count: number | null | undefined; label: string }) {
  if (!count || count < 1) return null;
  return (
    <>
      {/* Beside the circle, not inside it: its text must be the number and nothing else. */}
      <Css rules={DOT_CSS} />
      <span className="shopi-count" role="status" aria-label={`${count} ${label}`} data-count={count}>
        {countText(count)}
      </span>
    </>
  );
}
