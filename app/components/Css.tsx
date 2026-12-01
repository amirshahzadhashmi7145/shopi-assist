/**
 * A block of the app's own CSS, for the few things drawn with plain elements
 * instead of Shopify's components.
 *
 * Given as HTML, not as text: drawing a page on the server, React writes the
 * quotation marks in text as entities, and a browser does not read entities
 * back inside a style element. A rule such as `[aria-pressed="true"]` would
 * then match nothing until the page is drawn again in the browser, and the
 * two drawings would not agree. Only constants written in this code are ever
 * passed here: never anything a merchant or a customer typed.
 */
export function Css({ rules }: { rules: string }) {
  return <style dangerouslySetInnerHTML={{ __html: rules }} />;
}
