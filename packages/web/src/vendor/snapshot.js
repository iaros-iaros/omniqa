// Ported from snapshot.js in jev-ultrafast, https://github.com/browser-use/jev-ultrafast
//
// MIT License
//
// Copyright (c) 2026 Browser Use
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
//
// OmniQA changes: exported as a function for page.evaluate; one node cache per window (window.__omniqa)
// so elements inside same-origin iframes resolve in their own frame; a recursive walk over open shadow
// roots and same-origin iframes instead of querySelectorAll; rows carry tag, value, checked state and
// option labels for the executor table; file inputs are listed with role "file" so the executor can upload;
// the CDP freshness guards and markers are gone because Playwright checks actionability itself; a visible
// iframe of another origin is reported as a hole, for the driver to fill with that frame's own snapshot; an element that
// is no control by its markup and shows the hand cursor (a div with a click handler) is listed with role "clickable"; a
// disabled control is listed too, with `enabled: false`, where the original left it out; the selector of a control is
// kept beside the node cache (`controls`); a row says where its element is (`at`), and a hole where its frame's own
// viewport starts; what is listed is what the screen shows (the visual viewport), told by its place on the screen; what
// a wheel can move is no longer told here (wheel.ts tells it, of the page and of the pane in the middle of the screen);
// asked for all of the page (`all`), what is scrolled away is listed too, and more of it is held.

/**
 * Numbered table of visible interactive elements plus the visible text of the page. Runs inside the page.
 * `node` is a stable per-window id kept in `window.__omniqa.nodes`; `frame` lists the ids of the iframe
 * hosts from the top document down to the element's document, each in its own parent window.
 * @returns {{ url: string, title: string, text: string,
 *   elements: Array<{ ref: string, node: number, frame: number[], tag: string, role: string, name: string, at: { x: number, y: number },
 *   value?: string, checked?: boolean, options?: string[], enabled?: false }>,
 *   holes: Array<{ frame: number[], host: number, row: number, text: number, at: { x: number, y: number } }> } | null}
 * `at` is the middle of a row's element on the screen of the document this script runs in, in CSS pixels (the screen is the
 * document's viewport, or the part of it a phone shows of a page wider than its screen): of an element inside same-origin
 * iframes by where each of them puts its own viewport (its box, its border and its padding, as the hit test goes down into one).
 * `holes` are the visible iframes of another origin, which this script cannot read: the host as a row's `frame` and
 * `node` name it, and where in `elements` and in `text` what the frame shows belongs (snapshot.ts takes it there).
 * @param {boolean} [all] the whole page and not its screen alone: what is scrolled away is a row and is in the text too.
 */
export function snapshot(all) {
  if (!document.body) return null;
  // The table itself holds 250 rows: which of more it keeps is snapshot.ts's to say. All of a page is more than its screen.
  const MAX_ELEMENTS = all ? 2000 : 1000, MAX_TEXT = all ? 60000 : 6000;
  // `controls` is what makes an element a control below (`selector`), for a question asked of the page after this script has run.
  const cacheOf = (win) => (win.__omniqa ||= { ids: new WeakMap(), nodes: new Map(), next: 1, controls: selector });
  const identity = (e) => {
    const cache = cacheOf(e.ownerDocument.defaultView);
    if (!cache.ids.has(e)) cache.ids.set(e, cache.next++);
    const id = cache.ids.get(e);
    cache.nodes.set(id, e);
    return id;
  };
  const prune = (win) => {
    const cache = cacheOf(win);
    for (const [id, e] of cache.nodes) if (!e.isConnected) cache.nodes.delete(id);
  };
  const safe = (e) => !['password', 'hidden'].includes(e.type);
  const visible = (e) => !e.closest('[aria-hidden="true"],[inert]') && e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  // A user sees a disabled control, and so does the executor in the screenshot: with no row for it, a wizard's button that is
  // disabled while the page works was a control the table did not know, and the step was given up or went to another one.
  const disabled = (e) => e.matches(':disabled') || e.closest('[aria-disabled="true"]') !== null;
  // The screen: what the tab shows of its own viewport. All of it but on a phone whose page is wider than its screen: Chrome lays
  // such a page out in a viewport as large as the screen shows of it zoomed out all the way, and shows the screen's part of it
  // (`visualViewport`). A bar at the bottom of that viewport is below the screen until the screen is moved there, and the
  // screenshot shows the screen. So the table holds what the screen shows and a row says where its element is on it: listed by
  // the viewport, a bar the screenshot lacked was a row no point could be given for. A frame shows all of its own viewport.
  const tab = window === window.top && window.visualViewport ? window.visualViewport : null;
  const onScreen = tab && { left: tab.offsetLeft, top: tab.offsetTop, right: tab.offsetLeft + tab.width, bottom: tab.offsetTop + tab.height };
  const screenOf = (win) => (win === window && onScreen) || { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight };
  const inViewport = (rect, win) => {
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2, on = screenOf(win);
    return rect.width > 0 && rect.height > 0 && (all || (x >= on.left && y >= on.top && x < on.right && y < on.bottom));
  };
  // Where the viewport of the frame being read starts on the screen: where the screen is not, until an iframe is entered.
  let left = onScreen ? -onScreen.left : 0, top = onScreen ? -onScreen.top : 0;
  const middle = (rect) => ({ x: left + rect.x + rect.width / 2, y: top + rect.y + rect.height / 2 });
  // ponytail: an iframe the page scales or turns (a css transform) puts its rows elsewhere than its box says; its matrix if one ever does.
  const inside = (iframe) => {
    const box = iframe.getBoundingClientRect(), style = iframe.ownerDocument.defaultView.getComputedStyle(iframe);
    return { x: left + box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft), y: top + box.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) };
  };
  const byId = (e, id) => {
    const root = e.getRootNode();
    return typeof root.getElementById === 'function' ? root.getElementById(id) : null;
  };
  const name = (e, seen = new Set()) => {
    if (!e || seen.has(e)) return '';
    seen.add(e);
    const referenced = (e.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
      .map((id) => name(byId(e, id), seen)).filter(Boolean).join(' ');
    return referenced || e.getAttribute('aria-label') ||
      [...(e.labels || [])].map((l) => name(l, seen)).filter(Boolean).join(' ') ||
      (['button', 'submit', 'reset'].includes(e.type) ? e.value : '') || e.getAttribute('alt') ||
      (e.tagName === 'INPUT' ? '' : [...e.childNodes].map((n) => n.nodeType === 3 ? n.textContent :
        n.nodeType === 1 && n.getAttribute('aria-hidden') !== 'true' ? name(n, seen) : '').join(' ').trim()) ||
      e.getAttribute('title') || e.getAttribute('placeholder') || '';
  };
  const roles = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemradio',
    'option', 'gridcell', 'combobox', 'textbox', 'searchbox', 'spinbutton'];
  const selector = 'a[href],button,input,textarea,select,summary,[contenteditable="true"],' +
    roles.map((role) => '[role="' + role + '"]').join(',');
  const role = (e) => {
    const explicit = e.getAttribute('role');
    if (roles.includes(explicit)) return explicit;
    if (e.tagName === 'BUTTON' || e.tagName === 'SUMMARY') return 'button';
    if (e.tagName === 'A') return 'link';
    if (e.tagName === 'SELECT') return 'combobox';
    if (e.tagName === 'TEXTAREA' || e.isContentEditable) return 'textbox';
    if (e.tagName === 'INPUT') {
      if (['checkbox', 'radio', 'file'].includes(e.type)) return e.type;
      if (['button', 'submit', 'reset', 'image'].includes(e.type)) return 'button';
      if (e.type === 'search') return 'searchbox';
      if (e.type === 'number') return 'spinbutton';
      if (['text', 'email', 'url', 'tel'].includes(e.type)) return 'textbox';
    }
    return null;
  };

  const elements = [], words = [], holes = [];
  let textLength = 0;
  const consider = (e, frame) => {
    if (elements.length >= MAX_ELEMENTS) return;
    if (!safe(e) || !visible(e)) return;
    const rect = e.getBoundingClientRect();
    if (!inViewport(rect, e.ownerDocument.defaultView)) return;
    const r = role(e);
    if (!r || (r === 'gridcell' && e.querySelector('button,[role="button"]'))) return;
    const row = { ref: '', node: identity(e), frame, tag: e.tagName.toLowerCase(), role: r, name: (name(e) || r).replace(/\s+/g, ' ').trim(), at: middle(rect) };
    if (e.tagName === 'A' && e.href) row.href = e.href;
    const ariaChecked = e.getAttribute('aria-checked');
    if (e.tagName === 'SELECT') {
      row.options = [...e.options].filter((o) => !o.disabled && !o.closest('optgroup[disabled]')).map((o) => o.label);
      row.value = [...e.selectedOptions].map((o) => o.label).join(', ');
    } else if (e.type === 'checkbox' || e.type === 'radio') {
      row.checked = e.checked;
    } else if (ariaChecked !== null) {
      row.checked = ariaChecked === 'true';
    } else if (['textbox', 'searchbox', 'spinbutton', 'combobox'].includes(r)) {
      row.value = 'value' in e ? String(e.value) : e.innerText.trim();
    }
    if (disabled(e)) row.enabled = false;
    elements.push(row);
  };
  // A control that is none by its markup (a div with a click handler) has no row above, and the executor acts on rows alone.
  // A handler is not this script's to see; the hand cursor the page shows over the element is. The outermost element with
  // the hand is the control: what is inside it inherits the cursor, and what puts the arrow back inside it starts anew.
  // ponytail: the hand alone. A control without it (a bare onclick, a tabindex) stays out, and so does everything under an
  // outermost hand that is no row itself (hidden, off screen, without a word): the element's own listeners through the DevTools protocol if a product needs them.
  const hand = (e) => e.ownerDocument.defaultView.getComputedStyle(e).cursor === 'pointer';
  const MAX_NAME = 80;
  const clickable = (e, frame) => {
    if (elements.length >= MAX_ELEMENTS) return;
    if (!visible(e)) return;
    // A label is its control, which has a row; where the page hides the control, the label is what a user clicks.
    if (e.tagName === 'LABEL' && e.control && visible(e.control)) return;
    const rect = e.getBoundingClientRect();
    if (!inViewport(rect, e.ownerDocument.defaultView)) return;
    // Its words are what it shows (a menu it hides and a style sheet inside it are none of them), else what names its
    // picture. A card's words can be a paragraph: the first of them name it. One without a word is no row: nothing would
    // name it to the executor, and nothing but its place in the page would find it again.
    const shown = (e.innerText || '').trim();
    const words = (shown || name(e)).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim();
    if (words) elements.push({ ref: '', node: identity(e), frame, tag: e.tagName.toLowerCase(), role: 'clickable', name: words, at: middle(rect), ...(disabled(e) && { enabled: false }) });
  };
  const considerText = (node) => {
    if (textLength >= MAX_TEXT) return;
    const value = node.textContent.trim(), parent = node.parentElement;
    if (!value || !parent || !visible(parent)) return;
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect(), on = screenOf(node.ownerDocument.defaultView);
    if (r.width > 0 && r.height > 0 && (all || (r.bottom > on.top && r.top < on.bottom && r.right > on.left && r.left < on.right))) {
      words.push(value);
      textLength += value.length;
    }
  };
  const sameOriginDocument = (iframe) => {
    try {
      return iframe.contentDocument;
    } catch {
      return null;
    }
  };
  // `control`: the node is inside a row, where nothing is a clickable. `pointing`: its parent shows the hand, so the hand on the node says nothing new.
  const visit = (node, frame, control, pointing) => {
    if (node.nodeType === 3) return considerText(node);
    if (node.nodeType !== 1) return;
    const e = node;
    if (e.matches('script,style,noscript,template')) return;
    if (e.matches(selector)) {
      consider(e, frame);
      control = true;
    } else if (!control) {
      const inherited = pointing;
      pointing = hand(e);
      if (pointing && !inherited) clickable(e, frame);
    }
    if (e.tagName === 'IFRAME') {
      const doc = sameOriginDocument(e);
      const shown = visible(e) && inViewport(e.getBoundingClientRect(), e.ownerDocument.defaultView);
      if (doc && doc.body && shown) {
        prune(e.contentWindow);
        const outer = [left, top];
        ({ x: left, y: top } = inside(e));
        for (const child of doc.body.childNodes) visit(child, [...frame, identity(e)], false, hand(doc.body));
        [left, top] = outer;
      } else if (!doc && shown) {
        // A document of another origin is not this script's to read: where its rows and its words belong is kept.
        holes.push({ frame, host: identity(e), row: elements.length, word: words.length, at: inside(e) });
      }
      return;
    }
    if (e.shadowRoot) for (const child of e.shadowRoot.childNodes) visit(child, frame, control, pointing);
    for (const child of e.childNodes) visit(child, frame, control, pointing);
  };

  prune(window);
  // A page that shows the hand everywhere (a rule on the body, as some have for touch screens) marks no control by it.
  for (const child of document.body.childNodes) visit(child, [], false, hand(document.body));
  elements.forEach((e, i) => { e.ref = 'e' + (i + 1); });
  return {
    url: location.href,
    title: document.title,
    text: words.join('\n').slice(0, MAX_TEXT),
    elements,
    // `text` is how many characters of the text come before the frame.
    holes: holes.map((h) => ({ frame: h.frame, host: h.host, row: h.row, at: h.at, text: Math.min(MAX_TEXT, words.slice(0, h.word).join('\n').length) })),
  };
}
