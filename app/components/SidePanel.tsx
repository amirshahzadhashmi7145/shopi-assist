/**
 * A panel that takes its place at the side of a page, as one more column of
 * it: for a look at something without leaving the page one is on. It is part
 * of the page's own layout and lies over nothing (it was once drawn over the
 * page, with the page dimmed behind it; the merchant had it put beside the
 * other columns instead), so the page that places it gives it its column and
 * everything else stays in reach while it is open.
 *
 * A heading with a close button, and a body that scrolls on its own. It
 * closes with its button and with Escape. The keyboard moves into it when it
 * opens and goes back to where it was when it closes; where the page has no
 * room for one more column and the panel lands under the rest, it is brought
 * into view.
 */
import { useEffect, useRef, type ReactNode } from "react";

import { Css } from "./Css";

const PANEL_CSS = `
.shopi-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border: 1px solid #e3e3e3;
  border-radius: 12px;
  background: #f7f7f7;
  box-shadow: 0 1px 0 rgba(26, 26, 26, 0.07);
  overflow: hidden;
  color: #303030;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  animation: shopi-panel-in 140ms ease-out;
}
.shopi-panel:focus {
  outline: none;
}
.shopi-panel-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 8px 8px 16px;
  border-bottom: 1px solid #ebebeb;
  background: #ffffff;
}
.shopi-panel-title {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
  line-height: 20px;
  overflow-wrap: anywhere;
}
.shopi-panel-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.shopi-panel-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  /* What is shown lays itself out by the room the panel has, not the window's. */
  container-type: inline-size;
}
@keyframes shopi-panel-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .shopi-panel { animation: none; }
}`;

export function SidePanel({
  title,
  tools,
  onClose,
  children,
}: {
  title: string;
  /** Something beside the close button: a link to the full page of what is shown. */
  tools?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);

  // The keyboard moves into the panel, and back to where it was when the panel goes.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus({ preventScroll: true });
    // Under the rest of the page on a narrow window: brought to where it can be seen.
    const top = panel.current?.getBoundingClientRect().top ?? 0;
    if (top < 0 || top > window.innerHeight / 2) panel.current?.scrollIntoView?.({ block: "start" });
    return () => before?.focus?.({ preventScroll: true });
  }, []);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose]);

  return (
    <>
      <Css rules={PANEL_CSS} />
      <aside ref={panel} className="shopi-panel" aria-label={title} tabIndex={-1} data-panel>
        <div className="shopi-panel-head">
          <h2 className="shopi-panel-title">{title}</h2>
          <div className="shopi-panel-tools">
            {tools}
            <s-button variant="tertiary" icon="x" accessibilityLabel="Close" onClick={onClose} />
          </div>
        </div>
        <div className="shopi-panel-body">{children}</div>
      </aside>
    </>
  );
}
