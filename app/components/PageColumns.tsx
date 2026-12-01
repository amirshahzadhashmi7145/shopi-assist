/**
 * The frame every admin page is laid out in: as wide and as tall as the
 * admin gives the app, so the page itself never scrolls. The page's own
 * content is the main column; a narrower column beside it holds what goes
 * with that content (a preview, a short list). Each column scrolls on its
 * own when it holds more than fits, and a page can pin something above and
 * below its main column (a bar to move about with, the way on to the next
 * part), which then stay put while the content between them scrolls.
 *
 * Shopify's page can lay out a side column itself (`slot="aside"`), but only
 * at its default width: a fixed column in the middle of the screen, with
 * empty space left and right of it. These pages use the whole width instead
 * (`inlineSize={PAGE_WIDTH}` on `s-page`), where that slot is not drawn, so
 * they place the side column themselves.
 *
 * Where there is no room for two columns, or the window is very short, the
 * frame lets go: the side column goes under the main one and the page
 * scrolls as any page does.
 */
import { useEffect, useRef, type ReactNode } from "react";

import { Css } from "./Css";

/** Every page of the app is as wide as the admin lets it be. */
export const PAGE_WIDTH = "large";

/** The space Shopify's page leaves under its content, which the frame stops short of. */
const PAGE_GUTTER = 16;
/** Below this the frame would be too short to be of use, and the page scrolls instead. */
const SHORTEST_FRAME = 360;

/**
 * Plain CSS, not Shopify's grid: the frame needs a height and columns that
 * scroll, which its layout components do not offer. The widths and the gap
 * are Shopify's own. Until the frame has been measured it takes the height
 * left under a page heading of the usual size, so it does not jump.
 */
const FRAME_CSS = `
.shopi-frame {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}
.shopi-frame-main,
.shopi-frame-aside,
.shopi-frame-body,
.shopi-frame-edge {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}
@media (min-width: 1040px) and (min-height: 560px) {
  .shopi-frame {
    height: var(--shopi-frame-height, calc(100vh - 72px));
  }
  .shopi-frame[data-columns="2"] {
    grid-template-columns: minmax(0, 1fr) 380px;
  }
  .shopi-frame-main {
    min-height: 0;
  }
  .shopi-frame-edge {
    flex: none;
  }
  .shopi-frame-body,
  .shopi-frame-aside {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    /* Room for the cards' own edges and shadows, which a scrolling box would cut off. */
    margin: -4px;
    padding: 4px;
  }
}`;

interface PageColumnsProps {
  /** The page's own content: scrolls on its own when there is more than fits. */
  children: ReactNode;
  /** What goes beside the content. Left out, the content has the whole width. */
  aside?: ReactNode;
  /** Kept in view above the content while it scrolls. */
  top?: ReactNode;
  /** Kept in view below the content while it scrolls. */
  bottom?: ReactNode;
  /** When this changes the content is shown from its top again (a new part of the page). */
  startAgainOn?: unknown;
}

export function PageColumns({ children, aside, top, bottom, startAgainOn }: PageColumnsProps) {
  const frame = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);

  // As tall as what is left of the window under the page's heading, whatever
  // that heading holds, so the page ends exactly at the bottom of the window.
  useEffect(() => {
    const box = frame.current;
    if (!box) return undefined;
    const fit = () => {
      const top = box.getBoundingClientRect().top + window.scrollY;
      const height = Math.floor(window.innerHeight - top - PAGE_GUTTER);
      if (height >= SHORTEST_FRAME) box.style.setProperty("--shopi-frame-height", `${height}px`);
      else box.style.removeProperty("--shopi-frame-height");
    };
    fit();
    window.addEventListener("resize", fit);
    // The heading above can change height: a button that appears, a title that wraps.
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(fit) : null;
    watch?.observe(document.body);
    return () => {
      window.removeEventListener("resize", fit);
      watch?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [startAgainOn]);

  return (
    <div ref={frame} className="shopi-frame" data-columns={aside ? 2 : 1}>
      <Css rules={FRAME_CSS} />
      <div className="shopi-frame-main">
        {top ? <div className="shopi-frame-edge">{top}</div> : null}
        <div ref={body} className="shopi-frame-body">
          {children}
        </div>
        {bottom ? <div className="shopi-frame-edge">{bottom}</div> : null}
      </div>
      {aside ? <aside className="shopi-frame-aside">{aside}</aside> : null}
    </div>
  );
}

/**
 * How a page's sections are set out within its content: side by side in two
 * columns where there is room, so the page fits on one screen without
 * scrolling, and one under the other where there is not.
 */
const CARDS_CSS = `
.shopi-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 16px;
  align-items: start;
}
.shopi-cards-column {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}`;

/** A page's sections, in the columns they are given in. */
export function Cards({ children }: { children: ReactNode }) {
  return (
    <div className="shopi-cards">
      <Css rules={CARDS_CSS} />
      {children}
    </div>
  );
}

/** The sections that stand one under the other in one of those columns. */
export function CardColumn({ children }: { children: ReactNode }) {
  return <div className="shopi-cards-column">{children}</div>;
}
