// OmniQA's own, no Playwright code: what every new document is given before any script of its own runs (the driver adds it as
// an init script on Chrome and as a preload script on Firefox), and part of the in-page bundle too.

/** The schemes a browser opens itself; a link of any other is handed to another application (tel:, mailto:, an app's own). */
const BROWSER_SCHEMES = new Set(['http:', 'https:', 'file:', 'about:', 'blob:', 'data:', 'javascript:', 'filesystem:', 'view-source:', 'chrome:', 'chrome-extension:', 'moz-extension:']);
/**
 * A link to another application is not followed. Chrome asks whether to open it in a prompt of its own, which nobody can
 * answer and which holds the tab's mouse and keyboard from then on; Firefox starts a navigation that never ends. The click
 * keeps its handlers, only its default is taken back (a handler that reads `defaultPrevented` sees it taken). First in line
 * at the window, in every document and frame: a key that follows the link, a bare mouse click and a page that stops the
 * click at its own window listener are all too late to get past it. ponytail: a link in a closed shadow tree, and a script
 * that sends the tab there itself (location = 'tel:…'), are not seen here: the click after one says the input is held.
 */
export const staysInTheBrowser = (event) => {
  if (!event.isTrusted) return;
  const XLINK = 'http://www.w3.org/1999/xlink';
  const link = event.composedPath().find((node) => node instanceof Element && (node.localName === 'a' || node.localName === 'area') && (node.hasAttribute('href') || node.hasAttributeNS(XLINK, 'href')));
  if (link === undefined) return;
  try {
    // An SVG link's href is an animated string (its xlink:href too).
    if (!BROWSER_SCHEMES.has(new URL(typeof link.href === 'string' ? link.href : link.href.baseVal, document.baseURI).protocol)) event.preventDefault();
  } catch {
    // an address that is none: the browser goes nowhere either
  }
};
