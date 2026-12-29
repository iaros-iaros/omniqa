// OmniQA's own in-page code: an element described by what a user sees of it, and found again by that description.
// What is kept of an element is its role, its words and where it stands: the heading it is under, the part of the page it is in,
// the words beside it or around it, its place among the ones alike. No css selector, no test id, no id and no class name is read or kept.
// A lookup has no score: each rule finds exactly one element or refuses, and a refusal says why.
// Runs inside the vendored bundle (injected.ts), in a scope of its own: the bundle sees `seen` alone.
/* oxlint-disable unicorn/consistent-function-scoping -- one closure on purpose: the bundle's files share a scope, where a second `visible` or `norm` would stand in for the first */

export const seen = (() => {
  const ROLES = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemradio', 'option', 'gridcell', 'combobox', 'textbox', 'searchbox', 'spinbutton'];
  // What is a control, and what a control is named by, are the rules of the element table an executor reads (the web engine's
  // snapshot script), with one difference: a field is never named by what it holds, which is another text on every run.
  // ponytail: the rules are written here and there; one reader for both once the table's names may change with it.
  const SELECTOR = 'a[href],button,input,textarea,select,summary,[contenteditable="true"],' + ROLES.map((r) => '[role="' + r + '"]').join(',');
  const HEADINGS = 'h1,h2,h3,h4,h5,h6,[role="heading"],legend,caption';
  const LANDMARK = { DIALOG: 'dialog', NAV: 'navigation', MAIN: 'main', ASIDE: 'complementary', FORM: 'form', HEADER: 'banner', FOOTER: 'contentinfo', TABLE: 'table', MENU: 'menu' };
  const LROLES = ['dialog', 'alertdialog', 'navigation', 'main', 'complementary', 'form', 'banner', 'contentinfo', 'search', 'region', 'menu', 'menubar', 'toolbar', 'tablist', 'tabpanel', 'listbox', 'table', 'grid', 'tree'];
  /** The tag a role's control usually is: a description says its kind of control only where it is another. */
  const USUAL = { button: 'button', link: 'a', combobox: 'select', textbox: 'input:text', searchbox: 'input:search', checkbox: 'input:checkbox', radio: 'input:radio', spinbutton: 'input:number', file: 'input:file' };
  /** What a recording keeps where an account's value stood in an element's words (core's GAP). */
  const GAP = '[redacted]';
  const MAX_WORDS = 80;
  /** How a control without words is found where nothing it shows and nothing beside it tells it from the others: by its number among them. */
  const WEAK = 'its place among those without words';

  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  /** Words as they are compared: whatever their capitals (a style sheet prints "Choose action" as "CHOOSE ACTION"). */
  const K = (s) => (s === undefined ? undefined : s.toLowerCase());
  /** Whether what the page says now is what was recorded: the same words whatever their capitals, around the gaps a recording keeps. */
  const sameWords = (was, now) => {
    if (was === undefined || now === undefined) return was === now;
    if (!was.includes(GAP)) return K(was) === K(now);
    return new RegExp('^' + was.split(GAP).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+') + '$', 'is').test(now);
  };
  /** The texts a recording keeps around an element (`between`) where they are in the shape this code writes; undefined for another version's, which a lookup goes without. */
  const aroundOf = (b) => {
    const texts = (list) => Array.isArray(list) && list.every((t) => typeof t === 'string');
    return b && typeof b === 'object' && texts(b.after) && texts(b.before) && b.after.length + b.before.length > 0 ? b : undefined;
  };
  const visible = (e) => !e.closest('[aria-hidden="true"],[inert]') && e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const sized = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const byId = (e, id) => { const root = e.getRootNode(); return typeof root.getElementById === 'function' ? root.getElementById(id) : null; };
  /** The labels of the document's controls, read once a look: `control.labels` walks the document for every control that asks. */
  let labelled = null;
  const labelsOf = (e) => (labelled && e.getRootNode() === document ? labelled.get(e) || [] : [...(e.labels || [])]);
  const nameOf = (e, met = new Set()) => {
    if (!e || met.has(e)) return '';
    met.add(e);
    const referenced = (e.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map((id) => nameOf(byId(e, id), met)).filter(Boolean).join(' ');
    return referenced || e.getAttribute('aria-label') ||
      labelsOf(e).map((l) => nameOf(l, met)).filter(Boolean).join(' ') ||
      (['button', 'submit', 'reset'].includes(e.type) ? e.value : '') || e.getAttribute('alt') ||
      (e.matches('input,textarea,select') || e.isContentEditable ? '' : [...e.childNodes].map((n) => (n.nodeType === 3 ? n.textContent : n.nodeType === 1 && n.getAttribute('aria-hidden') !== 'true' ? nameOf(n, met) : '')).join(' ').trim()) ||
      e.getAttribute('title') || e.getAttribute('placeholder') || e.getAttribute('aria-placeholder') || '';
  };
  const roleOf = (e) => {
    const explicit = e.getAttribute('role');
    if (ROLES.includes(explicit)) return explicit;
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
  /** What kind of control it is to a user: a text field, a password field, a drop-down. The tag, and an input's type. */
  const typeOf = (e) => (e.tagName === 'INPUT' ? 'input:' + e.type : e.tagName.toLowerCase());
  const hand = (e) => getComputedStyle(e).cursor === 'pointer';
  /** What a control shows: words, a picture, or both. A product's picture and its title are two links that read the same (the picture by its alternative text). */
  const showsOf = (e) => { const words = norm(e.innerText) !== ''; const picture = !!e.querySelector('img,svg,canvas,video,picture'); return picture && words ? 'both' : picture ? 'picture' : 'words'; };

  /**
   * Every control of the document in reading order, whatever the window shows of it now: the rows of the element table, and those
   * out of sight. A plain element the page shows the hand cursor on is a row too (`clickable`, by its words). A description and
   * its lookup read the same rows: how many stand between an element and the words beside it is counted in them.
   */
  function rows() {
    const out = [];
    if (!document.body) return out;
    labelled = new Map();
    for (const l of document.querySelectorAll('label')) { const c = l.control; if (c) { const a = labelled.get(c); if (a) a.push(l); else labelled.set(c, [l]); } }
    const visit = (e, control, pointing) => {
      if (e.matches('script,style,noscript,template')) return;
      if (e.matches(SELECTOR)) {
        if (!['password', 'hidden'].includes(e.type) && visible(e) && sized(e)) {
          const r = roleOf(e);
          if (r && !(r === 'gridcell' && e.querySelector('button,[role="button"]'))) out.push({ el: e, role: r, name: norm(nameOf(e)).slice(0, MAX_WORDS).trim() });
        }
        control = true;
      } else if (!control) {
        const inherited = pointing;
        pointing = hand(e);
        if (pointing && !inherited && visible(e) && sized(e) && !(e.tagName === 'LABEL' && e.control && visible(e.control))) {
          const words = norm((e.innerText || '').trim() || nameOf(e)).slice(0, MAX_WORDS).trim();
          if (words) out.push({ el: e, role: 'clickable', name: words });
        }
      }
      if (e.shadowRoot) for (const c of e.shadowRoot.children) visit(c, control, pointing);
      for (const c of e.children) visit(c, control, pointing);
    };
    for (const c of document.body.children) visit(c, false, hand(document.body));
    labelled = null;
    return out;
  }

  /** `b` comes after `a` in reading order (inside of it counts). */
  const follows = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  /** What one look at the page shares between its questions: where each row stands, the headings in reading order, what was asked before. */
  function contextOf(all) {
    const index = new Map();
    all.forEach((r, i) => index.set(r.el, i));
    return { all, index, heads: null, under: new Map(), within: new Map(), icon: new Map(), iconWas: new Map(), holds: new Map(), lists: new Map() };
  }
  /** How many of the rows come before a node in reading order. */
  function before(ctx, node) {
    let lo = 0, hi = ctx.all.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (follows(ctx.all[mid].el, node)) lo = mid + 1; else hi = mid; }
    return lo;
  }
  /** How many of the rows come before the end of a block in reading order: the ones before it and the ones in it. */
  function ended(ctx, node) {
    let lo = 0, hi = ctx.all.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; const r = ctx.all[mid].el; if (follows(r, node) || node.contains(r)) lo = mid + 1; else hi = mid; }
    return lo;
  }
  /** The words of the heading it stands under: the last heading before it in reading order that it is not a part of. */
  function under(el, ctx) {
    if (ctx.under.has(el)) return ctx.under.get(el);
    let u;
    if (el.getRootNode() !== document) {
      // ponytail: inside a shadow root, the headings of that root alone, block by block; the headings of the document around it if a product's components need them.
      for (let a = el.parentElement; a && u === undefined; a = a.parentElement) {
        let last = null;
        for (const h of a.querySelectorAll(HEADINGS)) {
          if (h.contains(el) || el.contains(h)) continue;
          if (!follows(h, el)) break;
          if (visible(h) && norm(h.innerText)) last = h;
        }
        if (last) u = norm(last.innerText).slice(0, MAX_WORDS);
      }
    } else {
      if (!ctx.heads) ctx.heads = [...document.querySelectorAll(HEADINGS)].filter((h) => visible(h) && norm(h.innerText));
      let lo = 0, hi = ctx.heads.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (follows(ctx.heads[mid], el)) lo = mid + 1; else hi = mid; }
      let k = lo - 1;
      while (k >= 0 && ctx.heads[k].contains(el)) k--;
      if (k >= 0) u = norm(ctx.heads[k].innerText).slice(0, MAX_WORDS);
    }
    ctx.under.set(el, u);
    return u;
  }
  /** Two parts of the page are one where they are of one kind and their names agree; a name that one of them lacks is no difference (a redesign drops a navigation's label). */
  const samePart = (was, now) => {
    if (was === now) return true;
    if (was === undefined || now === undefined) return false;
    const [ra, ...la] = was.split(' '), [rb, ...lb] = now.split(' ');
    return ra === rb && (la.length === 0 || lb.length === 0 || sameWords(la.join(' '), lb.join(' ')));
  };
  /** The part of the page it is in, as assistive technology names it: `dialog "Choose media"`, `navigation`. */
  function within(el, ctx) {
    if (ctx.within.has(el)) return ctx.within.get(el);
    let found;
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const explicit = a.getAttribute('role');
      const role = LROLES.includes(explicit) ? explicit : LANDMARK[a.tagName];
      if (!role) continue;
      if ((role === 'banner' || role === 'contentinfo') && a.parentElement.closest('article,section,main,aside,nav')) continue;
      const label = norm(a.getAttribute('aria-label') || (a.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map((id) => (byId(a, id) || {}).innerText || '').join(' '));
      found = label ? role + ' ' + JSON.stringify(label.slice(0, MAX_WORDS)) : role;
      break;
    }
    ctx.within.set(el, found);
    return found;
  }
  /**
   * The card around one of several alike: the largest block that holds it and none of the others. The others are in reading order,
   * so a block that holds any of them holds the one before it or the one after it.
   */
  function cardOf(el, prev, next) {
    let card = el;
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      if ((prev && a.contains(prev)) || (next && a.contains(next))) break;
      card = a;
    }
    return card;
  }
  const cardAt = (list, k) => cardOf(list[k].el, list[k - 1] && list[k - 1].el, list[k + 1] && list[k + 1].el);
  /**
   * The block whose words tell one of several alike from the others: its card, and no more than its own item of the list it stands
   * in. Where another of them has left a list, the card of the one that stayed grows over the rows of the list: its own row does not.
   */
  function boxAt(ctx, list, k, role, roleEls, listed) {
    const card = cardAt(list, k);
    // The list it shares with another of them. Where it shares none now and did when recorded (`listed`: the other one has left),
    // the nearest one it is an item of.
    const li = sharedIn(ctx, list, k, role, roleEls) || (listed ? listIn(ctx, list[k].el, role, roleEls, '', []) : null);
    const item = li && li.items[li.index];
    return item && card !== item && card.contains(item) ? item : card;
  }
  /**
   * What a card says beside the element itself, run by run, each with the node that says it; a picture by its alternative text.
   * With several `alike` in the element's place, what the page says around them, each run with how many of them come before it (`at`).
   */
  function runNodes(card, el, alike) {
    const out = [];
    const w = document.createTreeWalker(card, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = w.nextNode(), inside = el, at = 0; n; n = w.nextNode()) {
      if (alike && alike.has(n)) { at++; if (!inside || !inside.contains(n)) inside = n; }
      if (inside && inside.contains(n)) continue;
      if (n.nodeType === 1) { if (n.tagName === 'IMG' && norm(n.alt) && visible(n)) out.push({ t: norm(n.alt).slice(0, MAX_WORDS), node: n, at }); continue; }
      const t = norm(n.textContent);
      if (t && n.parentElement && !n.parentElement.closest('script,style') && visible(n.parentElement)) out.push({ t: t.slice(0, MAX_WORDS), node: n, at });
    }
    return out;
  }
  const WORDS = /[\p{L}\p{M}\p{N}]+/gu;
  const wordsOf = (s) => K(s).match(WORDS) || [];
  /**
   * Whether a step's words cover a text: more than half of the text's words are words of the step ("Remove the Chair from the
   * cart" covers "Chair", and of "Order 1002" and "Order 1001" the one it says). A word of one character is one of them and
   * covers nothing alone, but where the step writes it as the page does, capitals too: every step has an "a", "the last video" is
   * not "Video 3", and "Choose the M" says the size "M".
   * ponytail: a language written without spaces has one word a sentence here, so a step in it covers nothing and its element goes
   * by its number alone, as before; `Intl.Segmenter` once a product's tests are written in one.
   */
  const namedBy = (step) => {
    const said = new Set(wordsOf(step)), written = new Set(norm(step).match(WORDS) || []);
    return (words) => {
      const all = wordsOf(words), met = all.filter((x) => said.has(x));
      return 2 * met.length > all.length && (met.some((x) => [...x].length > 1) || (norm(words).match(WORDS) || []).some((x) => written.has(x)));
    };
  };
  /** The words around several alike, run by run, those that hold a letter, by the stretch they stand in: before the first of them, then after each. */
  function stretchesOf(els) {
    const out = [[], ...els.map(() => [])];
    for (const r of runNodes(document.body, null, new Set(els))) if (/\p{L}/u.test(r.t)) out[r.at].push(r);
    return out;
  }
  /** The block that holds the one `k` of several alike and those next to it: what the page says outside it is not around that one (a "Cart" in the navigation). */
  function blockOf(els, k) {
    let block = els[k];
    while (![els[k - 1], els[k + 1]].every((x) => !x || block.contains(x))) block = block.parentElement;
    return block;
  }
  /**
   * The texts around the one `at` of several alike that the step's words cover (`named`, of words): those before it (`after`: it
   * stands after them) and those after it (`before`); undefined where the step covers none.
   * Rows that stand side by side with no block around each leave a row's control no card to read its words from: "Lamp $10
   * [Remove] Chair $10 [Remove] Desk $10 [Remove]", where Chair's Remove stands after "Chair". On each side the texts are looked
   * for no further than the next of those alike. A text without a letter is none, and neither is one that also stands past
   * another of those alike. What a step says of the list covers no row's text ("Remove the first item from the cart"): a
   * heading, but where each of them has one of its own, and what stands outside the block that holds it and the next of them
   * (a "Cart" in the navigation). Nothing the step does not cover is kept: what a product writes beside a control (a price, the
   * reply under a question) is another text on a later run.
   * ponytail: the words of the document alone; of several alike, those inside a shadow root are told apart by their number alone,
   * until `runNodes` goes into the shadow roots as `rows` does.
   */
  function wordsAround(els, at, named) {
    const stretches = stretchesOf(els);
    const inHeading = (r) => r.node.parentElement.closest(HEADINGS) !== null;
    const titled = stretches.slice(1, -1).every((runs) => runs.some(inHeading));
    const block = blockOf(els, at);
    const covered = (k) => {
      const others = new Set(stretches.flatMap((runs, j) => (j === k ? [] : runs.map((r) => K(r.t)))));
      return [...new Set(stretches[k].filter((r) => !others.has(K(r.t)) && named(r.t) && block.contains(r.node) && (titled || !inHeading(r))).map((r) => r.t))];
    };
    const kept = { after: covered(at), before: covered(at + 1) };
    return kept.after.length + kept.before.length === 0 ? undefined : kept;
  }
  /**
   * How many rows stand between some words and the element, in reading order: 0 and up where the words come first, -1 and down
   * where the element does. "Ada Lovelace [Edit] [Remove]": one stands between the name and its Remove. Where Ada's Remove is gone,
   * three stand between her name and the next row's.
   */
  function apartOf(ctx, node, el) {
    const i = ctx.index.get(el), lb = before(ctx, node);
    const first = follows(node, el);
    let k = 0;
    if (first) { for (let j = lb; j < i; j++) { const r = ctx.all[j].el; if (!r.contains(el) && !r.contains(node)) k++; } }
    else for (let j = i + 1; j < lb; j++) { const r = ctx.all[j].el; if (!el.contains(r) && !r.contains(node)) k++; }
    return first ? k : -1 - k;
  }
  /** Every block that holds one of some elements, the elements included. */
  function holdsOf(ctx, key, els) {
    let set = ctx.holds.get(key);
    if (!set) {
      set = new Set();
      for (const e of els) for (let a = e; a && !set.has(a); a = a.parentElement) set.add(a);
      ctx.holds.set(key, set);
    }
    return set;
  }
  /**
   * Whether the page itself says that a block is an item of a list: a list's `li`, a row of a table's body, and what a role says is
   * the item of a list or a row of a table or a grid (one of its body: a row of column headers is none).
   */
  const marked = (e) => {
    const role = e.getAttribute('role'), p = e.parentElement;
    if (role === 'listitem') return true;
    if (role === 'row') return !!e.closest('[role="table"],[role="grid"],[role="treegrid"]') && !e.querySelector('[role="columnheader"]');
    return !!p && ((e.tagName === 'LI' && (p.tagName === 'UL' || p.tagName === 'OL')) || (e.tagName === 'TR' && p.tagName === 'TBODY'));
  };
  /**
   * Whether a list shows its items in the other order than the page holds them: each one stands above the one the page holds
   * before it, or in its line and before it. A chat drawn from the bottom up, a row drawn from its end. Items without a box of
   * their own (`display: contents`) say nothing of it, and are counted as the page holds them.
   * ponytail: a whole list the other way round, and nothing else. One drawn from its end in several lines, and one whose items
   * the page orders one by one (`order`), are counted as the page holds them, until the items are sorted by where they stand.
   */
  const turned = (p, items) => {
    if (items.length < 2) return false;
    const boxes = items.map((x) => x.getBoundingClientRect()), rtl = getComputedStyle(p).direction === 'rtl';
    return boxes.every((b) => b.width > 0 && b.height > 0) && boxes.every((b, i) => i === 0 || b.bottom <= boxes[i - 1].top + 1 || (b.top < boxes[i - 1].bottom && b.bottom > boxes[i - 1].top && (rtl ? b.left >= boxes[i - 1].right - 1 : b.right <= boxes[i - 1].left + 1)));
  };
  /**
   * The list it is one of: the nearest block several of whose children hold a row of its role each, and, where others on the page
   * read as it does, one of them in another child. The two buttons of a table's cell are no list of the rows: the next Remove is a
   * row away. What holds a row of the role is marked once a look, and a block's items are counted once.
   * `as`, the kind of list it is: its items are ones the page marks as items (`item`), the controls themselves (`control`) or
   * plain blocks that hold them (`block`).
   * `lone`, for a step that names a place: the nearest list whose items the page itself marks as items of a list (`marked`), and
   * the nearest of any kind where it marks none. A project's name and its owner, two links of one item, are the nearest blocks
   * that hold a link each, and `the first project` is counted among the projects. And an only item is a list of one where the
   * page marks it, the nearest of the two. Its items are in the order a user sees them (`turned`): the first message is the one at
   * the top, whichever of them the page holds first. A second project that comes is then the first or the last of that list, and the one that
   * was there is not found by its words in its place. The blocks around such a list are not asked: a side bar and the content
   * hold a link each, and so do the sections of one project and of one team.
   * ponytail: a lone card built of plain elements is no list of one, and a step by place on it is kept as before: by its words,
   * or by its place among the blocks around it where those hold a control each. What a second card would stand beside (the
   * block around it), if a product's lists of one are built so. And cards that hold a list of one each look as those sections
   * do: the step counts the card's own list, and under a heading of its own that card is found again wherever it stands, not
   * the card that stands first. What tells the two apart is not on the page (which of them the step's words count), so an
   * executor would have to say it, if a product's cards are built so.
   */
  function listIn(ctx, el, role, roleEls, twinKey, twinEls, lone) {
    const holds = holdsOf(ctx, 'role ' + role, roleEls);
    const twins = twinEls.length > 1 ? holdsOf(ctx, 'twin ' + role + ' ' + twinKey, twinEls) : null;
    let plain = null;
    for (let c = el, p = c.parentElement; p; c = p, p = p.parentElement) {
      let per = ctx.lists.get(p);
      if (!per) ctx.lists.set(p, (per = new Map()));
      const key = (lone ? 'place ' : '') + role + ' ' + c.tagName;
      let entry = per.get(key);
      if (!entry) {
        let items = [...p.children].filter((x) => x.tagName === c.tagName && holds.has(x));
        if (lone && turned(p, items)) items = items.toReversed();
        entry = { items, at: new Map(items.map((x, i) => [x, i])) };
        per.set(key, entry);
      }
      const li = { parent: p, items: entry.items, index: entry.at.get(c), as: marked(c) ? 'item' : c === el ? 'control' : 'block' };
      if (entry.items.length >= 2 && (!twins || entry.items.some((x) => x !== c && twins.has(x)))) {
        if (!lone || li.as === 'item') return li;
        plain ??= li;
      } else if (lone && entry.items.length === 1 && marked(c)) return li;
      if (p === document.body) break;
    }
    return plain;
  }
  /**
   * The list one of several alike shares with another of them. They are of one kind of control, and a list is told by all of its
   * role that read the same (`listsOf`): the blocks that hold one of them are marked under their kind too, apart from those (no
   * words of a row hold a tab).
   */
  function sharedIn(ctx, list, k, role, roleEls) {
    return listIn(ctx, list[k].el, role, roleEls, typeOf(list[k].el) + '\t' + K(list[k].name), list.map((t) => t.el));
  }
  /** The elements of the rows that read as one does, by what they read. */
  function twinsBy(same) {
    const by = new Map();
    for (const r of same) if (r.name !== '') { const k = K(r.name); const g = by.get(k); if (g) g.push(r.el); else by.set(k, [r.el]); }
    return by;
  }
  /**
   * The lists the rows of one role stand in, in reading order: each with the heading it is under, the part of the page it is in and
   * the named rows before its first item and after its last. `lone`: the lists of one among them, as a step that names a place
   * counts them.
   */
  function listsOf(ctx, same, role, lone) {
    const roleEls = same.map((r) => r.el);
    const by = twinsBy(same);
    const met = new Map();
    for (const r of same) {
      const li = listIn(ctx, r.el, role, roleEls, K(r.name), r.name === '' ? [] : by.get(K(r.name)), lone);
      if (!li || met.has(li.items)) continue;
      // What stands before the list and after it, as the page reads: its items may be in the order they are drawn in.
      const [one, other] = [li.items[0], li.items[li.items.length - 1]];
      const [top, end] = follows(other, one) ? [other, one] : [one, other];
      let j = before(ctx, top) - 1;
      while (j >= 0 && ctx.all[j].name === '') j--;
      let k = ended(ctx, end);
      while (k < ctx.all.length && ctx.all[k].name === '') k++;
      met.set(li.items, { parent: li.parent, items: li.items, as: li.as, under: under(li.parent, ctx), in: within(li.parent, ctx), after: j >= 0 ? ctx.all[j].role + ' ' + ctx.all[j].name : '', before: k < ctx.all.length ? ctx.all[k].role + ' ' + ctx.all[k].name : '' });
    }
    return [...met.values()];
  }
  const digest = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
  /** A picture's file as a digest keeps it: its name, whatever serves it and whatever number a build asks it by; and all of a picture that is written into the page. */
  const fileOf = (url) => (url.startsWith('data:') ? url : url.split('/').pop().split('?')[0]);
  /**
   * What its picture is, for a control without a word: the drawing of an svg, the glyph of an icon font, a picture's file; and of
   * one that draws nothing itself, the picture files of its background. Never what it is drawn on: a gradient, and any background
   * behind a drawing, is another one under the pointer, where a replay's last click left it.
   * `was`: as 0.45.4 and earlier digested it, the whole background counted, for a recording that keeps that digest (`bare.icon`).
   * ponytail: a digest of what draws the picture stands in for a look at its pixels; a file renamed by a build is another picture
   * to it, and the control is then found by the ones beside it. A picture that the style of a part inside it draws (a span's
   * background, a mask) is none: the files of those too, if a product draws its icons so.
   */
  function iconOf(el, ctx, was) {
    const memo = was ? ctx.iconWas : ctx.icon;
    if (memo.has(el)) return memo.get(el);
    const parts = [];
    const shapes = (s) => [...s.querySelectorAll('path,circle,rect,line,polyline,polygon,ellipse,use')].map((p) => p.tagName + ':' + (p.getAttribute('d') || p.getAttribute('href') || p.getAttribute('xlink:href') || ['cx', 'cy', 'r', 'x', 'y', 'width', 'height', 'points', 'x1', 'y1', 'x2', 'y2'].map((a) => p.getAttribute(a) || '').join(','))).join('|');
    for (const s of el.matches('svg') ? [el] : el.querySelectorAll('svg')) parts.push(shapes(s));
    for (const i of el.matches('img') ? [el] : el.querySelectorAll('img')) { const src = i.currentSrc || i.src || ''; parts.push('img:' + (was ? src.split('/').pop().split('?')[0] : fileOf(src))); }
    for (const c of [el, ...el.querySelectorAll('i,span')]) {
      for (const pseudo of ['::before', '::after']) {
        const g = getComputedStyle(c, pseudo).content;
        if (g && g !== 'none' && g !== 'normal' && g !== '""') parts.push('glyph:' + g);
      }
    }
    const bg = getComputedStyle(el).backgroundImage || '';
    if (was && bg && bg !== 'none') parts.push('bg:' + bg);
    const text = norm(el.textContent);
    if (text) parts.push('text:' + text);
    if (!was && parts.length === 0) for (const file of bg.matchAll(/url\("((?:[^"\\]|\\.)*)"\)/g)) parts.push('bg:' + fileOf(file[1]));
    const icon = parts.length ? digest(parts.join('||')) : '';
    memo.set(el, icon);
    return icon;
  }
  /** The picture a description keeps of a control without words, and whether an earlier version digested it (`icon`, the background counted). */
  const pictureOf = (bare) => (bare && bare.picture === undefined && bare.icon !== undefined ? { digest: bare.icon, was: true } : { digest: bare && bare.picture, was: false });
  /** A row by its neighbours in reading order: the named row before it, which wordless one of its role after that, the named row after, how many wordless ones of its role in between. */
  function anchorsOf(all, i) {
    const me = all[i];
    let j = i - 1, gap = 1;
    for (; j >= 0 && all[j].name === ''; j--) if (all[j].role === me.role) gap++;
    let k = i + 1, tail = 0;
    for (; k < all.length && all[k].name === ''; k++) if (all[k].role === me.role) tail++;
    return { after: j >= 0 ? all[j].role + ' ' + all[j].name : '', gap, before: k < all.length ? all[k].role + ' ' + all[k].name : '', run: gap + tail };
  }

  /**
   * The description of the row `i` of a look: its words, what tells it from others that read the same, and the item of the list
   * it is in, where it is in one. `by`: that item is what a lookup goes by, counted from the start of its list (`place`) or from its
   * end (`end`), and there is no description where it is in no list.
   * `named`: whether the step's words cover a text (`namedBy`), where there is a step.
   */
  function describeAt(ctx, i, by, named) {
    const all = ctx.all;
    const me = all[i], el = me.el;
    const same = all.filter((r) => r.role === me.role);
    const d = { role: me.role };
    const type = typeOf(el);
    if (type !== USUAL[me.role]) d.type = type;
    d.name = me.name;
    const u = under(el, ctx), w = within(el, ctx);
    if (u !== undefined) d.under = u;
    if (w !== undefined) d.in = w;
    const near = anchorsOf(all, i);
    const roleEls = same.map((r) => r.el);
    // Those alike are of its kind of control too, as a lookup takes them: a button and a link that stands in for one, both "Add",
    // are each the only one, and counted as two neither is found again. The list it is in is a list of its role, whatever kinds
    // of control its rows are, as a lookup by its item finds it.
    const kin = same.filter((r) => typeOf(r.el) === type);
    const twins = me.name === '' ? [] : kin.filter((r) => K(r.name) === K(me.name));
    const reading = me.name === '' ? [] : same.filter((r) => K(r.name) === K(me.name)).map((t) => t.el);
    const own = listIn(ctx, el, me.role, roleEls, K(me.name), reading);
    // Where nothing but its number tells it from those alike: the texts around it that the step's words cover, which say on a
    // later run whether the one at its number is still the step's row.
    const around = (alike) => {
      const els = named ? alike.filter((r) => document.contains(r.el)).map((r) => r.el) : [];
      const words = els.includes(el) ? wordsAround(els, els.indexOf(el), named) : undefined;
      if (words) d.between = words;
    };
    if (me.name === '') {
      d.after = near.after;
      d.before = near.before;
      const wordless = kin.filter((r) => r.name === '');
      d.bare = { gap: near.gap, run: near.run, nth: wordless.indexOf(me) + 1, of: wordless.length };
      const icon = iconOf(el, ctx);
      if (icon) { d.bare.picture = icon; d.bare.alike = wordless.filter((r) => iconOf(r.el, ctx) === icon).length; }
      // Others show its picture too, or it shows none. Without a step none of them is looked at: a description then costs what
      // it cost in 0.41.0.
      if (named && d.bare.alike !== 1) around(wordless.filter((r) => iconOf(r.el, ctx) === icon));
    } else if (twins.length === 1) {
      d.after = near.after;
      d.before = near.before;
    } else {
      const ti = twins.indexOf(me);
      const scoped = twins.filter((t) => K(under(t.el, ctx)) === K(u) && samePart(within(t.el, ctx), w));
      const shows = showsOf(el);
      const t = (d.twin = { nth: ti + 1, of: twins.length, near: scoped.indexOf(me) + 1, nearOf: scoped.length, shows, alike: twins.filter((x) => showsOf(x.el) === shows).length });
      // Another of them stands in another item of a list: what a lookup reads beside each is then its own item's (`boxAt`).
      if (sharedIn(ctx, twins, ti, me.role, roleEls)) t.listed = true;
      // The words that tell it from all the others that read the same; else from those under its heading and in its part of the
      // page: two tables of the same people have an "edit" beside "Smith" each.
      const others = new Set(), nearby = new Set();
      const there = new Set(scoped);
      twins.forEach((x, k) => { if (x !== me) for (const run of runNodes(boxAt(ctx, twins, k, me.role, roleEls), x.el)) { others.add(K(run.t)); if (there.has(x)) nearby.add(K(run.t)); } });
      const mine = runNodes(boxAt(ctx, twins, ti, me.role, roleEls), el);
      // Of the words that tell it apart, three at most: the two that stand nearest to it (a link in a text has a card as large as
      // a chapter) and the first of its card (its title; the nearest may be the day's news). Names before numbers: words that hold
      // a letter and no digit where there are such, a bare number ("3.", a row's rank) only where there is nothing else.
      const pick = (set) => {
        const telling = mine.filter((x) => !set.has(K(x.t))).slice(0, 200).map((r, at) => ({ t: r.t, apart: apartOf(ctx, r.node, el), at }));
        const grade = (words) => (!/\p{L}/u.test(words) ? 2 : /\d/.test(words) ? 1 : 0);
        const best = Math.min(...telling.map((r) => grade(r.t)));
        const pool = telling.filter((r) => grade(r.t) === best);
        const far = (r) => (r.apart >= 0 ? r.apart : -1 - r.apart);
        const byNear = pool.toSorted((x, y) => far(x) - far(y) || x.at - y.at);
        const out = [];
        for (const r of [...byNear.slice(0, 2), ...pool.slice(0, 1)]) if (!out.some((q) => K(q.words) === K(r.t))) out.push({ words: r.t, apart: r.apart });
        return out;
      };
      let b = pick(others);
      if (b.length === 0 && scoped.length < twins.length) { b = pick(nearby); if (b.length > 0) t.scoped = true; }
      // Its card says nothing the others' do not, or it has none (the rows stand side by side): its number among those under its
      // heading says which it is, and there is more than one of them.
      if (b.length > 0) t.beside = b;
      else if (scoped.length > 1) around(twins);
    }
    // A place is counted in the lists as a step that names one counts them, an only item among them; what is kept by words is not.
    const its = by ? listIn(ctx, el, me.role, roleEls, K(me.name), reading, true) : own;
    const lists = its ? listsOf(ctx, same, me.role, !!by) : [];
    const mine = its && lists.find((l) => l.items === its.items);
    if (!mine) return by ? null : d;
    const item = its.items[its.index];
    const inside = same.filter((r) => item === r.el || item.contains(r.el));
    d.item = { nth: its.index + 1, of: its.items.length, lists: lists.filter((l) => K(l.under) === K(mine.under) && l.in === mine.in).length, row: inside.findIndex((r) => r.el === el) + 1, after: mine.after, before: mine.before };
    if (mine.under !== undefined) d.item.under = mine.under;
    if (mine.in !== undefined) d.item.in = mine.in;
    if (by) d.by = 'place';
    // A place is counted among items the page marks, among controls or among plain blocks, and it is kept which: where the
    // projects of a list are gone, the two links that an empty page offers in their place are a list too, and no list of projects.
    if (by) d.item.as = mine.as;
    // An executor answers now and then that "the last message" or "the second to last" counts from the start, and an answer that
    // is asked again another end than the first one said. So one end alone is kept only where the other could not be meant: the
    // first item of several counted from the start, and an item counted from the end that is not the first of several, which no
    // executor was seen to say of a step that counts from the start. Every other place keeps both counts, for a lookup to refuse
    // where they point at two items: the item the step is planned on then, on a list of another length, shows which count was
    // meant (`settled`, in core). An only item is its list's first and its last, and "the last message" of one is said to count
    // from the start as the last of several is: it keeps both counts too.
    // ponytail: so "the second message", "the fourth message" of exactly four and "the first project" of an account that has
    // one, or after a tile that makes a new one, are planned again the first time their list is longer or shorter. The step's
    // own words (a number or "first" against "last", "newest", "latest") would tell which count is meant, if that one plan is
    // one too many.
    const several = its.items.length > 1, first = its.index === 0;
    if (by === 'end') d.item.from = several && first ? 'both' : 'end';
    else if (by && !(several && first)) d.item.from = 'both';
    return d;
  }

  /**
   * What is kept of an element when a step is recorded; null for an element that is no control of the page as a user sees it.
   * `o.by`: the step's words name a place, counted from the start of a list (`place`: the first) or from its end (`end`: the last),
   * so the item of its list is what a lookup goes by, whatever stands there reads, and null where it is in none. One end alone is
   * kept of the first item of several counted from the start and of any other item counted from the end; every other place keeps
   * both counts, an only item's that was said to count from the start among them. An only item is a list of one where the page
   * marks it as an item.
   * Left to itself, an element is found by its words, and by the item it is in (`by: "item"`) only where its words do not find it
   * again on the page as it is and its item does: one of many controls without a word that look the same. The item of its list is
   * kept either way: it says where an element stood once its words have changed.
   * `o.around`: an element that is no control itself is the control around it (the words inside a card, which an earlier
   * version's recording kept in the card's place), and there is no description where what would be kept does not find that
   * control on the page as it is.
   * `o.step`: the step's own words. Of one of several alike that nothing beside it tells apart, the texts around it that those
   * words cover are kept (`between`), on top of what is kept of it without a step: a recording that loses them (an account's
   * value in one of them) finds its element as before.
   */
  function describe(el, o = {}) {
    const all = rows();
    const ctx = contextOf(all);
    // Up through slots and out of shadow roots, as a click goes.
    if (o.around) while (el && !ctx.index.has(el)) el = el.assignedSlot || el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null);
    const i = el ? ctx.index.get(el) : undefined;
    if (i === undefined) return null;
    const made = () => {
      if (o.by) return describeAt(ctx, i, o.by);
      const { between, ...d } = describeAt(ctx, i, undefined, o.step ? namedBy(o.step) : undefined);
      const own = find(d);
      // Found by what it shows or by what stands beside it; one that only its number finds is kept by its item where it is in a list.
      const placed = { ...d, by: 'item' };
      const kept = !d.item || (own.el === el && own.how !== WEAK) || find(placed).el !== el ? d : placed;
      return between ? { ...kept, between } : kept;
    };
    const d = made();
    return d && o.around && find(d).el !== el ? null : d;
  }

  /**
   * The one element a description means on the page as it is (`el`, and `how` it was found), or `why` there is none. A
   * description `by: "place"` names the item at its place of the same list, whatever stands there reads: at its number, or as far
   * from the last item as it was (`item.from: "end"`), or both where the two are one item (`both`). One `by: "item"` names the
   * control in that item that reads as it did, or has no words as it had none, while the list has as many items as it had: a
   * picture that has become "Delete" is another control, and its words are what a deny list is asked. Of several alike, the one
   * found is held to the texts its recording keeps around it (`between`).
   */
  function find(d) {
    const all = rows();
    const ctx = contextOf(all);
    const found = lookup(d, all, ctx), kept = found.el && aroundOf(d.between);
    return kept ? standing(d, kept, found, all, ctx) : found;
  }
  /**
   * The element a lookup found, where it is still the one its recording means by the texts kept around it (`kept`, its `between`):
   * at least one of them stands around it, on its side, and none around another of those alike. Else a miss that says where such
   * a text stands now. The texts find nothing themselves: what else is kept of it does, its number among those alike, as
   * without them. They say that the one at its number is another row's now (three rows in another order, another row in its
   * place), and a step planned again then goes by its own words.
   */
  function standing(d, kept, found, all, ctx) {
    const q = JSON.stringify;
    const type = d.type === undefined ? USUAL[d.role] : d.type;
    const kin = all.filter((r) => r.role === d.role && typeOf(r.el) === type && document.contains(r.el));
    // Those alike, as they were when the texts were kept: that read the same, or without words that show the same picture.
    const was = pictureOf(d.bare).was;
    const picture = d.name === '' ? iconOf(found.el, ctx, was) : '';
    const els = kin.filter((r) => (d.name === '' ? r.name === '' && iconOf(r.el, ctx, was) === picture : sameWords(d.name, r.name))).map((r) => r.el);
    const stretches = stretchesOf(els), at = els.indexOf(found.el);
    const texts = [...kept.after.map((words) => ({ words, side: 'after', off: 0 })), ...kept.before.map((words) => ({ words, side: 'before', off: 1 }))];
    // The ones of those alike each text stands around, on its side. The last one left has no other to bound its block: the page is around it.
    const where = texts.map((t) => els.flatMap((_, k) => (stretches[k + t.off].some((run) => sameWords(t.words, run.t) && (els.length === 1 || blockOf(els, k).contains(run.node))) ? [k] : [])));
    const those = d.name === '' ? 'without words' + (picture ? ' that show its picture' : '') : 'that read ' + q(d.name);
    const i = where.findIndex((ks) => ks.some((k) => k !== at));
    if (i === -1) return where.some((ks) => ks.length > 0) ? found : { el: null, why: 'no text around those ' + those + ' reads ' + texts.map((t) => q(t.words)).join(' or ') };
    const said = 'number ' + (where[i].find((k) => k !== at) + 1) + ' of the ' + els.length + ' ' + those + ' stands ' + texts[i].side + ' ' + q(texts[i].words) + (where[i].includes(at) ? ' too' : '');
    return { el: null, why: said + ', and ' + (at === -1 ? 'none of them' : 'number ' + (at + 1)) + ' was found by ' + found.how };
  }
  /** A description found by what is kept of its element beside those texts: its words, what stands beside it, its picture, its number, its item. */
  function lookup(d, all, ctx) {
    const at = (r) => ctx.index.get(r.el);
    const type = d.type === undefined ? USUAL[d.role] : d.type;
    const same = all.filter((r) => r.role === d.role && typeOf(r.el) === type);
    const hit = (r, how) => ({ el: r.el, how });
    const miss = (why) => ({ el: null, why });
    if (d.by === 'place' || d.by === 'item') {
      if (!d.item) return miss('no place was recorded');
      // The kind of control is asked of what stands there, not of the list: a form's fields are a list of several kinds.
      const ofRole = all.filter((r) => r.role === d.role);
      // A place is looked for in the lists it was counted in: an only item that the page marks as one is a list of one to it, and
      // a list of another kind than its own is another list. One kept without a kind (`by: "item"`) is found in a list of any.
      const lists = listsOf(ctx, ofRole, d.role, d.by === 'place').filter((l) => sameWords(d.item.in, l.in) && (d.item.as === undefined || d.item.as === l.as));
      let fit = lists.filter((l) => sameWords(d.item.under, l.under));
      // A heading that says how many its list holds is another text once the list has grown, and the same heading: "Messages (3)"
      // and "Messages (4)", "3 messages" and "4 messages". Where no list stands under the recorded words, a place is looked for
      // under them with the count left out: a number in brackets, and the number that is the list's length.
      const counted = (u, n) => (u === undefined ? u : u.replace(/\(\d+\)/g, '()').replace(/\d+/g, (x) => (Number(x) === n ? '#' : x)));
      if (fit.length === 0 && d.by === 'place') fit = lists.filter((l) => sameWords(counted(d.item.under, d.item.of), counted(l.under, l.items.length)));
      const anchored = fit.filter((l) => sameWords(d.item.after, l.after) && sameWords(d.item.before, l.before));
      // The only list under its heading, as it was when recorded; or the one that stands between the same two named rows. Its number
      // among several is no proof, and one neighbour is none either: sections change places.
      const list = fit.length === 1 && d.item.lists === 1 ? fit[0] : anchored.length === 1 ? anchored[0] : null;
      if (!list) return miss(fit.length + ' lists where its list was, ' + d.item.lists + ' when recorded');
      // ponytail: the list as it is at this look, and one that is still being filled has a first and a last item too. A locator that
      // acts by a place waits for it to stand still (`stood`); an item that comes later than that is not waited for.
      // Of one that nothing tells from the others, its number says which only while the list is as long as it was: with a new first
      // item every item is another. A step that names a place means the item at its place, whatever the list holds; where it may
      // count from either end, that is one item only in a list as long as it was.
      if ((d.by === 'item' || d.item.from === 'both') && list.items.length !== d.item.of) return miss('its list has ' + list.items.length + ' items, ' + d.item.of + ' when recorded');
      const end = d.item.from === 'end', back = d.item.of - d.item.nth;
      const item = list.items[end ? list.items.length - 1 - back : d.item.nth - 1];
      if (!item) return miss('its list has ' + list.items.length + ' items, and it was item ' + (end ? back + 1 + ' from the end' : d.item.nth));
      const inside = ofRole.filter((r) => item === r.el || item.contains(r.el));
      const named = inside.filter((r) => sameWords(d.name, r.name));
      const [r, how] = inside.length === 1 ? [inside[0], 'its place'] : d.name !== '' && named.length === 1 ? [named[0], 'its place, then its words'] : [inside[d.item.row - 1], 'its place, then its place in the item'];
      if (!r) return miss(inside.length + ' of its kind in the item at its place');
      if (d.by === 'place' || sameWords(d.name, r.name)) return hit(r, how);
      return miss('the ' + d.role + ' at its place reads ' + JSON.stringify(r.name) + ', and it ' + (d.name === '' ? 'had no words' : 'read ' + JSON.stringify(d.name)));
    }
    const here = (r) => sameWords(d.under, under(r.el, ctx)) && samePart(d.in, within(r.el, ctx));
    const between = (r, strict) => { const a = anchorsOf(all, at(r)); return sameWords(d.after, a.after) && (!d.bare || a.gap === d.bare.gap) && (!strict || (sameWords(d.before, a.before) && (!d.bare || a.run === d.bare.run))); };
    if (d.name !== '') {
      const T = same.filter((r) => sameWords(d.name, r.name));
      if (T.length === 0) return miss('no ' + d.role + ' reads ' + JSON.stringify(d.name));
      const t = d.twin;
      if (!t) {
        if (T.length === 1) return hit(T[0], 'its words');
        const S = T.filter(here);
        if (S.length === 1) return hit(S[0], 'its words, where it was');
        const A = (S.length > 1 ? S : T).filter((r) => between(r, true));
        return A.length === 1 ? hit(A[0], 'its words, between the same neighbours') : miss(T.length + ' read ' + JSON.stringify(d.name) + ', one when recorded');
      }
      if (T.length === 1) return miss('one reads ' + JSON.stringify(d.name) + ', ' + t.of + ' when recorded');
      // The only one of them that was a picture (or the only one in words), where there is still one such.
      if (t.alike === 1) { const P = T.filter((r) => showsOf(r.el) === t.shows); if (P.length === 1) return hit(P[0], 'its words, and what it shows'); }
      if (t.beside) {
        // The words must stand about as near as they stood: two controls more or fewer between them at most (a new button in its row),
        // and none where fewer read the same than when recorded: one is gone, and the card of another may have grown over its words.
        const fewer = t.scoped ? T.filter(here).length < t.nearOf : T.length < t.of;
        const slack = fewer ? 0 : 2;
        const roleEls = all.filter((r) => r.role === d.role).map((r) => r.el);
        const boxes = T.map((r, k) => (!t.scoped || here(r) ? runNodes(boxAt(ctx, T, k, d.role, roleEls, !!t.listed), r.el) : []));
        // Each of the kept words in turn: the one of them all that has it beside it. Two words that point at two of them are no answer.
        const told = new Set();
        let said = 0;
        for (const w of t.beside) {
          const B = T.filter((r, k) => boxes[k].some((run) => sameWords(w.words, run.t) && Math.abs(apartOf(ctx, run.node, r.el) - w.apart) <= slack));
          if (B.length === 1) told.add(B[0]);
          said += B.length;
        }
        if (told.size === 1) return hit([...told][0], 'the words beside it');
        if (told.size > 1) return miss('the words beside it stand beside ' + told.size + ' that read ' + JSON.stringify(d.name));
        // None of its words stands beside any of them now (the row's own content changed): the only one under its heading and in its
        // part of the page, where it was the only one there when recorded.
        const O = T.filter(here);
        if (said === 0 && t.nearOf === 1 && O.length === 1) return hit(O[0], 'its words, the only one where it was');
        // The words that told it from the others are gone, or stand beside several: its place alone would be a guess.
        return miss(said === 0 ? 'none that reads ' + JSON.stringify(d.name) + ' has ' + JSON.stringify(t.beside[0].words) + ' beside it' : said + ' that read ' + JSON.stringify(d.name) + ' have ' + JSON.stringify(t.beside[0].words) + ' beside them');
      }
      const S = T.filter(here);
      if (t.nearOf > 0 && S.length === t.nearOf) return hit(S[t.near - 1], 'its place among the same');
      // Its number on the whole page only where all of them stood in one place: where they stood in several, one has changed places.
      if (t.nearOf === t.of && T.length === t.of) return hit(T[t.nth - 1], 'its place among the same on the page');
      return miss(T.length + ' read ' + JSON.stringify(d.name) + ', ' + t.of + ' when recorded');
    }
    const b = d.bare || { gap: 1, run: 1, nth: 1, of: 1 };
    const N = same.filter((r) => r.name === '');
    if (N.length === 0) return miss('no ' + d.role + ' without words');
    const kept = pictureOf(b);
    if (kept.digest) {
      const I = N.filter((r) => iconOf(r.el, ctx, kept.was) === kept.digest);
      if (I.length === 1 && b.alike === 1) return hit(I[0], 'its picture');
      if (I.length > 0 && I.length === b.alike) {
        const A = I.filter((r) => between(r, false));
        if (A.length === 1) return hit(A[0], 'its picture and its neighbours');
        // Several of its picture after the same named control: the one that also has the same one after it; else its number among
        // those without words, while they are as many as they were. A description finds its own element on the page it was made on.
        const S = A.filter((r) => between(r, true));
        if (S.length === 1) return hit(S[0], 'its picture, between the same neighbours');
        return N.length === b.of && I.includes(N[b.nth - 1]) ? hit(N[b.nth - 1], WEAK) : miss(I.length + ' without words show its picture');
      }
      if (I.length > 0) {
        // More or fewer of its picture than when recorded: the one that stands exactly where it stood, if one does.
        const A = I.filter((r) => between(r, true));
        return A.length === 1 ? hit(A[0], 'its picture, between the same neighbours') : miss(I.length + ' without words show its picture, ' + b.alike + ' when recorded');
      }
      // Its picture is no longer on the page: the control that stands exactly where it stood (a play button that shows pause now).
      const A = N.filter((r) => between(r, true));
      return A.length === 1 && N.length === b.of ? hit(A[0], 'its neighbours') : miss('no ' + d.role + ' without words shows its picture');
    }
    const A = N.filter((r) => between(r, true));
    if (A.length === 1) return hit(A[0], 'its neighbours');
    if (N.length === b.of) return hit(N[b.nth - 1], WEAK);
    return miss(N.length + ' without words, ' + b.of + ' when recorded');
  }

  /** The frames a document shows, in reading order, through open shadow roots. */
  function frames() {
    const out = [];
    const walk = (root) => { for (const e of root.querySelectorAll('*')) { if (e.tagName === 'IFRAME' && visible(e) && sized(e)) out.push(e); if (e.shadowRoot) walk(e.shadowRoot); } };
    walk(document);
    return out;
  }
  const frameName = (e) => norm(e.getAttribute('aria-label') || e.getAttribute('title')).slice(0, MAX_WORDS);
  /**
   * An iframe as a recording keeps it: what it is named for assistive technology, and which of the document's frames it is.
   * ponytail: a frame without a name of its own is its number among the frames, while they are as many; what it shows (its
   * heading, its first control) if a product's frames move.
   */
  function describeFrame(el) {
    const all = frames();
    const i = all.indexOf(el);
    return i === -1 ? null : { name: frameName(el), nth: i + 1, of: all.length };
  }
  function findFrame(d) {
    const all = frames();
    if (d.name !== '') {
      const N = all.filter((e) => sameWords(d.name, frameName(e)));
      if (N.length === 1) return { el: N[0], how: 'its name' };
      if (N.length === 0) return { el: null, why: 'no frame is named ' + JSON.stringify(d.name) };
    }
    // Several of its name, or it has none: its number among the frames, while they are as many.
    if (all.length !== d.of) return { el: null, why: all.length + ' frames, ' + d.of + ' when recorded' };
    const el = all[d.nth - 1];
    return sameWords(d.name, frameName(el)) ? { el, how: 'its place among the frames' } : { el: null, why: 'the frame at its place is not named ' + JSON.stringify(d.name) };
  }

  // An element kept for a locator of its own (`FrameBase.held`): the document's, and gone with it.
  const kept = new Map();
  let last = 0;
  const hold = (el) => { kept.set(++last, new WeakRef(el)); return last; };
  const held = (id) => { const el = kept.get(id) && kept.get(id).deref(); return el && el.isConnected ? el : null; };

  // Of each locator that waits for a place to stand still: the element its last look found there, when that was, and for how many ms on end it had been that one.
  const places = new Map();
  /**
   * Whether `el`, what a look finds at a place, has stood there for `still.ms` on end, as the looks of the locator `still.id` tell.
   * The time between two looks counts for 100 ms at most: a page that was busy meanwhile had none for the next item of its list.
   */
  function stood(still, el) {
    const was = places.get(still.id), at = performance.now();
    const ms = was && was.el === el ? was.ms + Math.min(at - was.at, 100) : 0;
    places.set(still.id, { el, at, ms });
    return ms >= still.ms;
  }

  return { rows, describe, find, describeFrame, findFrame, hold, held, stood };
})();
