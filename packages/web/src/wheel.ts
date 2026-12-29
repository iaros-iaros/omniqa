/** Whether a wheel has something to move, each way. */
interface Ways {
  down: boolean;
  up: boolean;
}

/**
 * In the page: what a wheel can move. The page itself, unless it holds its own scroll still (an app's shell: `overflow: hidden`
 * on the root, and its panes scroll) or is at its end; and the pane in the middle of the screen, which is where a user puts the
 * pointer to scroll what the screen is about: a chat's messages, a dialog's text, a list of results. `at` is that middle, on the
 * screen. Told by the page's own scroll alone, a page of panes was one with nothing more to scroll, and a wheel turned where the
 * last click had left the pointer moved what was under it: the button below a chat's messages, so nothing.
 */
export function wheelable(): { page: Ways; pane: Ways; at: { x: number; y: number } } {
  const root = document.documentElement;
  // The viewport scrolls as the root says, and as the body says where the root says nothing.
  const said = getComputedStyle(root).overflowY;
  const own = document.body !== null && said === "visible" ? document.body : root;
  const held = /hidden|clip/.test(own === root ? said : getComputedStyle(own).overflowY);
  // A screen smaller than the viewport (a phone's page wider than its screen) moves over it before the page scrolls, and after
  // the page has scrolled back; it moves over a page that is held too.
  const tab = window.visualViewport;
  const screen = tab ? { left: tab.offsetLeft, top: tab.offsetTop, width: tab.width, height: tab.height } : { left: 0, top: 0, width: innerWidth, height: innerHeight };
  const page = held
    ? { down: screen.top + screen.height < root.clientHeight - 2, up: screen.top > 0 }
    : { down: screen.top + scrollY + screen.height < root.scrollHeight - 2, up: screen.top + scrollY > 0 };
  const at = { x: screen.width / 2, y: screen.height / 2 };
  const pane = { down: false, up: false };
  const x = screen.left + at.x;
  const y = screen.top + at.y;
  // ponytail: a frame in the middle of the screen is not looked into (a wheel there moves the frame's own page first); the frame's own answer if a product scrolls inside one.
  let e = document.elementFromPoint(x, y);
  // A document answers the host of a shadow tree: what stands there is inside it.
  for (let inner = e?.shadowRoot?.elementFromPoint(x, y); e && inner && inner !== e; inner = e.shadowRoot?.elementFromPoint(x, y)) e = inner;
  for (; e && e !== root && e !== own; e = e.assignedSlot ?? e.parentElement ?? (e.getRootNode() as Partial<ShadowRoot>).host ?? null) {
    const style = getComputedStyle(e);
    const more = e.scrollHeight - e.clientHeight;
    if (!/auto|scroll|overlay/.test(style.overflowY) || more < 2) continue;
    // A list laid out from its end (a chat that opens at its last message) counts its place from there: 0 at its end, less above.
    const reversed = style.flexDirection === "column-reverse" && style.display.includes("flex");
    pane.up ||= reversed ? e.scrollTop > 1 - more : e.scrollTop > 0;
    pane.down ||= reversed ? e.scrollTop < 0 : e.scrollTop < more - 1;
  }
  return { page, pane, at };
}
