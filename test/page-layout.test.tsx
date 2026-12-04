/**
 * Every page of the app uses the whole width and height of the admin, so
 * the page itself does not scroll, and puts what goes beside its content in
 * a column of its own.
 *
 * Shopify's page draws its own side column (`slot="aside"`) only at its
 * default width, the one with empty space left and right of the content. On
 * a full-width page whatever is given that slot is simply not drawn, with no
 * error, so a section left there would vanish from the page.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CardColumn, Cards, PAGE_WIDTH, PageColumns } from "../app/components/PageColumns";
import { SectionNav } from "../app/components/settings/SettingsFields";

const ROUTES = join(process.cwd(), "app", "routes");
const pages = readdirSync(ROUTES)
  .filter((file) => /^app\..+\.tsx$/.test(file))
  .map((file) => ({ file, source: readFileSync(join(ROUTES, file), "utf8") }))
  .filter((page) => page.source.includes("<s-page"));

describe("the app's pages", () => {
  it("are all as wide as the admin lets them be", () => {
    expect(PAGE_WIDTH).toBe("large");
    // Home, the setup tour, Settings, Conversations, Returns and the store assistant.
    expect(pages.map((page) => page.file).sort()).toEqual([
      "app._index.tsx",
      "app.assistant.tsx",
      "app.conversations.tsx",
      "app.returns.tsx",
      "app.settings.tsx",
      "app.setup.tsx",
    ]);
    for (const { file, source } of pages) {
      const opened = source.match(/<s-page\b[^>]*>/g) ?? [];
      expect(opened.length, file).toBeGreaterThan(0);
      for (const tag of opened) expect(tag, file).toContain("inlineSize={PAGE_WIDTH}");
    }
  });

  it("leave nothing in the slot a full-width page does not draw", () => {
    for (const { file, source } of pages) {
      expect(source, file).not.toMatch(/slot=["']aside["']/);
    }
  });
});

describe("the frame a page is laid out in", () => {
  const markup = renderToStaticMarkup(
    <PageColumns aside={<p>beside</p>} top={<p>above</p>} bottom={<p>below</p>}>
      <p>content</p>
    </PageColumns>,
  );
  const css = markup.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
  /** The rules that apply only where the frame holds: a wide and tall enough window. */
  const held = css.slice(css.indexOf("@media"));

  it("puts the content first and what goes with it in a side column", () => {
    expect(markup.indexOf("content")).toBeLessThan(markup.indexOf("beside"));
    // Announced as a side column, as Shopify's own is.
    expect(markup).toMatch(/<aside class="shopi-frame-aside"><p>beside<\/p><\/aside>/);
    expect(markup).toContain('data-columns="2"');
  });

  it("is as tall as the window, so the page itself does not scroll", () => {
    // Measured once drawn; until then, the height left under a usual page heading.
    expect(held).toMatch(/\.shopi-frame \{\s*height: var\(--shopi-frame-height, calc\(100vh - 72px\)\);/);
    // What is too long scrolls inside its own column instead.
    expect(held).toMatch(/\.shopi-frame-body,\s*\.shopi-frame-aside \{[^}]*overflow-y: auto;/);
    expect(held).toMatch(/\.shopi-frame-main \{\s*min-height: 0;/);
  });

  it("keeps what a page pins above and below its content out of the part that scrolls", () => {
    expect(markup).toMatch(
      /<div class="shopi-frame-main"><div class="shopi-frame-edge"><p>above<\/p><\/div><div class="shopi-frame-body"><p>content<\/p><\/div><div class="shopi-frame-edge"><p>below<\/p><\/div><\/div>/,
    );
    expect(held).toMatch(/\.shopi-frame-edge \{\s*flex: none;/);
  });

  it("goes side by side only where there is room, and lets the page scroll elsewhere", () => {
    // Outside the wide-and-tall rule there is one column and no height: an ordinary page.
    const always = css.slice(0, css.indexOf("@media"));
    expect(always).toMatch(/grid-template-columns: minmax\(0, 1fr\);/);
    expect(always).not.toMatch(/height|overflow/);
    expect(css).toMatch(/@media \(min-width: 1040px\) and \(min-height: 560px\)/);
    expect(held).toMatch(/\.shopi-frame\[data-columns="2"\] \{\s*grid-template-columns: minmax\(0, 1fr\) 380px;/);
  });

  it("gives the content the whole width when nothing goes beside it", () => {
    const alone = renderToStaticMarkup(
      <PageColumns>
        <p>content</p>
      </PageColumns>,
    );
    expect(alone).toContain('data-columns="1"');
    expect(alone).not.toContain("<aside");
    expect(alone).not.toContain('class="shopi-frame-edge"');
  });

  it("writes its rules so a page drawn on the server can read them", () => {
    // As text, React would write each quotation mark as an entity, which a
    // browser does not read back inside a style element: the rule for two
    // columns would match nothing until the page was drawn again.
    expect(css).toContain('[data-columns="2"]');
    expect(markup).not.toMatch(/<style>[^<]*&quot;/);
    const bar = renderToStaticMarkup(<SectionNav active="orders" errors={{}} onChange={() => {}} />);
    expect(bar).toContain('.shopi-nav-item[aria-pressed="true"]');
    expect(bar).not.toMatch(/<style>[^<]*&(quot|#x27|gt|lt|amp);/);
  });

  it("sets a page's sections side by side where there is room, so the page fits on one screen", () => {
    const cards = renderToStaticMarkup(
      <Cards>
        <CardColumn>
          <p>one</p>
          <p>two</p>
        </CardColumn>
        <CardColumn>
          <p>three</p>
        </CardColumn>
      </Cards>,
    );
    expect(cards).toMatch(
      /<div class="shopi-cards-column"><p>one<\/p><p>two<\/p><\/div><div class="shopi-cards-column"><p>three<\/p><\/div>/,
    );
    // As many columns as fit at a width a section can still be read at; one under the other below that.
    expect(cards).toContain("grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));");
    // Every part of Settings and the last setup step use it.
    const settings = readFileSync(join(process.cwd(), "app/components/settings/SettingsFields.tsx"), "utf8");
    expect((settings.match(/<Cards>/g) ?? []).length).toBe(4);
    expect(readFileSync(join(ROUTES, "app.setup.tsx"), "utf8")).toContain("<Cards>");
  });

  it("is what every page puts its content in", () => {
    for (const { file, source } of pages) {
      const opened = (source.match(/<s-page\b/g) ?? []).length;
      const framed = (source.match(/<PageColumns\b/g) ?? []).length;
      expect(framed, file).toBe(opened);
    }
  });
});
