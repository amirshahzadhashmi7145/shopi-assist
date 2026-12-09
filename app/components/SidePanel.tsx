/**
 * A panel that slides in from the side of the page, over it: for a look at
 * something without leaving the page one is on. Shopify's components offer a
 * modal in the middle of the screen but no panel at its side, so this one is
 * plain elements: a dimmed page behind it, a heading with a close button,
 * and a body that scrolls on its own.
 *
 * It closes with its button, with Escape, and with a press on the dimmed
 * page. While it is open the keyboard stays in it, and when it closes the
 * keyboard goes back to where it was.
 */
import { useEffect, useRef, type ReactNode } from "react";

import { Css } from "./Css";

const PANEL_CSS = `
.shopi-panel-shade {
  position: fixed;
  inset: 0;
  z-index: 400;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  cursor: default;
  background: rgba(0, 0, 0, 0.32);
  animation: shopi-panel-fade 120ms ease-out;
}
.shopi-panel {
  position: fixed;
  inset-block: 0;
  inset-inline-end: 0;
  z-index: 401;
  display: flex;
  flex-direction: column;
  width: min(560px, 100vw);
  background: #f1f1f1;
  box-shadow: -8px 0 24px rgba(0, 0, 0, 0.18);
  color: #303030;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  animation: shopi-panel-in 160ms ease-out;
}
.shopi-panel-wide {
  width: min(960px, 100vw);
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
  padding: 12px 16px;
  border-bottom: 1px solid #e3e3e3;
  background: #ffffff;
}
.shopi-panel-title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
  line-height: 24px;
  overflow-wrap: anywhere;
}
.shopi-panel-tools {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: none;
}
.shopi-panel-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
@keyframes shopi-panel-in {
  from { transform: translateX(24px); opacity: 0; }
  to { transform: none; opacity: 1; }
}
[dir="rtl"] .shopi-panel {
  box-shadow: 8px 0 24px rgba(0, 0, 0, 0.18);
}
@keyframes shopi-panel-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .shopi-panel, .shopi-panel-shade { animation: none; }
}`;

export function SidePanel({
  title,
  tools,
  wide,
  onClose,
  children,
}: {
  title: string;
  /** Room for a whole page of something, two columns of it. */
  wide?: boolean;
  /** Something beside the close button: a link to the full page of what is shown. */
  tools?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);

  // The keyboard moves into the panel, and back to where it was when the panel goes.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    return () => before?.focus?.();
  }, []);

  // The page behind is dimmed and out of reach: the keyboard does not wander into it.
  useEffect(() => {
    const stay = (event: FocusEvent) => {
      const here = panel.current;
      if (here && event.target instanceof Node && !here.contains(event.target)) here.focus();
    };
    document.addEventListener("focusin", stay);
    return () => document.removeEventListener("focusin", stay);
  }, []);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose]);

  return (
    <>
      <Css rules={PANEL_CSS} />
      {/* The dimmed page: a press on it closes the panel. Not a stop for the keyboard, which has Escape and the button. */}
      <button type="button" className="shopi-panel-shade" aria-label="Close" tabIndex={-1} data-panel-shade onClick={onClose} />
      <div ref={panel} className={wide ? "shopi-panel shopi-panel-wide" : "shopi-panel"} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} data-panel>
        <div className="shopi-panel-head">
          <h2 className="shopi-panel-title">{title}</h2>
          <div className="shopi-panel-tools">
            {tools}
            <s-button variant="tertiary" icon="x" accessibilityLabel="Close" onClick={onClose} />
          </div>
        </div>
        <div className="shopi-panel-body">{children}</div>
      </div>
    </>
  );
}
