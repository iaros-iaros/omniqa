import type { FrameLike, FrameLocatorLike, LocatorLike, PageLike } from "./driver.ts";
import { describeTarget, fingerprintHolds, gapPattern, ReplayMiss, type Fingerprint, type Kinds, type Seen, type SeenFrame, type Target } from "@omniqa/core";

/** Anything the driver can build locators on. */
export type LocatorRoot = PageLike | FrameLike | FrameLocatorLike;

declare global {
  interface Window {
    /** Written by the vendored snapshot: stable ids for the elements of this frame. */
    __omniqa?: { ids: WeakMap<Element, number>; nodes: Map<number, Element>; controls: string };
    /** Written by `kindsOf`: of its last looks at the page, by their numbers, the elements that showed something, how often the page said each thing and since which look, and how many elements kept moving. */
    __omniqaLooks?: Map<number, { showed: WeakSet<Element>; said: Map<string, [times: number, since: number]>; moving: number }>;
  }
}

// In-page functions. Each is serialized by the driver's evaluate and must not reference anything outside itself.

/** Tag, own text (label text for fields) and the attributes that identify a control: what an earlier version's recording holds its element to. */
export function fingerprintOf(el: Element): Fingerprint {
  const field = el as HTMLInputElement;
  const isField = ["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName);
  const raw = isField
    ? field.labels?.[0]?.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || ""
    : (el as HTMLElement).innerText ?? el.textContent ?? "";
  const attrs: Record<string, string> = {};
  for (const key of ["type", "name", "placeholder"]) {
    const value = el.getAttribute(key);
    if (value !== null) attrs[key] = value;
  }
  const fingerprint: Fingerprint = { tag: el.tagName.toLowerCase(), text: raw.replace(/\s+/g, " ").trim().slice(0, 80) };
  if (Object.keys(attrs).length > 0) fingerprint.attrs = attrs;
  return fingerprint;
}

/**
 * What is at a point that is not on the element asked for: `there`, as `div "We use cookies…"` ("" when nothing is), and the
 * snapshot's ids of that element and of the ones around it, the innermost first and up to a control (as `idsAround` walks), in
 * the document the iframes `hosts` lead to from the one that was asked (their ids, like a row's `frame`).
 */
export interface Elsewhere {
  there: string;
  hosts: number[];
  around: number[];
}

/**
 * Whether a click at (x, y), in CSS pixels of the top window's viewport, lands on the element `node` of the frame the iframe hosts
 * `frame` lead to (the snapshot's ids): null when the topmost element there is that element, inside it (through shadow hosts and
 * slots) or a <label> whose control it is, unless other interactive content (a link, a button…) of the label is hit first, and
 * when the element takes no pointer events itself and the topmost one is around it (a switch's selected option); otherwise
 * what is there, as `div "We use cookies…"` ("" when nothing is). Same-origin iframes and open shadow roots are followed down; an
 * iframe it cannot enter is what is there, never the element around it, unless it is the one the element's own hosts lead
 * through (a frame of another origin): then the answer is where to go on, `enter` hosts further down the chain at the point
 * (x, y) of that frame's viewport, for the driver to ask this again in that frame (`hitTestThrough` of engine.ts). Never says
 * where the element is. With what is there go the snapshot's ids of it and of the elements around it (`Elsewhere`), by which the
 * driver finds the row of the table the point is on.
 * ponytail: a transformed (scaled or rotated) or zoomed iframe offsets its content by its box only; map the point through the frame's transform and zoom if a product ever needs it.
 */
export function hitTest({ x, y, frame, node }: { x: number; y: number; frame: number[]; node: number }): Elsewhere | null | { enter: number; x: number; y: number } {
  // The iframes the point leads down through, by their snapshot ids: the document what is there is in.
  const hosts: number[] = [];
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { there: "", hosts, around: [] };
  let target: Element | null = null;
  // The host on the element's way whose document is another origin's, and how many hosts lead into it.
  let foreign: Element | null = null;
  let entered = 0;
  try {
    let win: Window | null = window;
    for (const id of frame) {
      const host = win?.__omniqa?.nodes.get(id) as HTMLIFrameElement | undefined;
      win = host?.contentWindow ?? null;
      entered++;
      if (host !== undefined && host.contentDocument === null) {
        foreign = host;
        break;
      }
    }
    target = foreign === null ? (win?.__omniqa?.nodes.get(node) ?? null) : null;
  } catch {
    target = null; // the frame went cross-origin since the snapshot
  }
  let doc: Document = document;
  // The point is one of the screen, and a document is asked in its viewport: that starts elsewhere once a phone's screen has moved
  // over a page wider than itself (the snapshot script's `onScreen`). A frame's viewport is all the frame shows.
  let px = x + (window.visualViewport?.offsetLeft ?? 0);
  let py = y + (window.visualViewport?.offsetTop ?? 0);
  let hit: Element | null = null;
  for (;;) {
    let el: Element | null = doc.elementFromPoint(px, py);
    if (el === null) break; // inside an iframe: its border or padding is there, and `hit` keeps the iframe
    while (el.shadowRoot) {
      // Light-DOM text slotted into the shadow tree hit-tests as its host, or through nested shadow roots as an outer host; elementsFromPoint
      // names the shadow element that renders it. Only an element of the root searched is stepped into, so each step goes deeper and the descent ends.
      const root: ShadowRoot = el.shadowRoot;
      const own = (e: Element | null): Element | null => (e !== null && e.getRootNode() === root ? e : null);
      const inner: Element | null = own(root.elementFromPoint(px, py)) ?? root.elementsFromPoint(px, py).find((e) => e.getRootNode() === root) ?? null;
      if (inner === null) break;
      el = inner;
    }
    hit = el;
    if (el.tagName !== "IFRAME") break;
    let inner: Document | null = null;
    try {
      inner = (el as HTMLIFrameElement).contentDocument;
    } catch {
      inner = null;
    }
    if (inner === null && el !== foreign) break;
    const box = el.getBoundingClientRect();
    const style = (el.ownerDocument.defaultView as Window).getComputedStyle(el);
    px -= box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    py -= box.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop);
    if (inner === null) return { enter: entered, x: px, y: py };
    hosts.push((el.ownerDocument.defaultView as Window).__omniqa?.ids.get(el) ?? -1);
    doc = inner;
  }
  if (hit === null) return { there: "", hosts, around: [] };
  // Up the click's path, through slots and shadow hosts. A click into an iframe stays in it, and one on interactive content inside a <label> does not activate the label's control.
  let interactive = false;
  for (let n: Node | null = target === null || hit.tagName === "IFRAME" ? null : hit; n !== null; n = (n as Element).assignedSlot ?? (n.nodeType === 11 ? (n as ShadowRoot).host : n.parentNode)) {
    if (n === target) return null;
    if (n.nodeType !== 1) continue;
    if ((n as Element).tagName === "LABEL" && !interactive && (n as HTMLLabelElement).control === target) return null;
    if ((n as Element).matches("a[href],button,input,select,textarea,iframe,label")) interactive = true;
  }
  // An element that takes no pointer events itself: the click is the element's around it, and nothing lies over the two where
  // that one is what is hit. The driver's expectHitTarget says the same of the click it then makes.
  if (target !== null && hit.tagName !== "IFRAME" && (target.ownerDocument.defaultView as Window).getComputedStyle(target).pointerEvents === "none") {
    for (let n: Node | null = target; n !== null; n = (n as Element).assignedSlot ?? (n.nodeType === 11 ? (n as ShadowRoot).host : n.parentNode)) if (n === hit) return null;
  }
  // The walk of `idsAround`, written out: this function goes into the page alone.
  const cache = (hit.ownerDocument.defaultView as Window).__omniqa;
  const around: number[] = [];
  if (cache !== undefined) {
    for (let n: Node | null = hit; n !== null; n = (n as Element).assignedSlot ?? (n.nodeType === 11 ? (n as ShadowRoot).host : n.parentNode)) {
      const id = cache.ids.get(n as Element);
      if (id !== undefined) around.push(id);
      if (n.nodeType === 1 && (n as Element).matches(cache.controls)) break;
    }
  }
  const tag = hit.tagName.toLowerCase();
  if (tag === "html" || tag === "body") return { there: tag, hosts, around };
  const text = ((hit as HTMLElement).innerText || hit.getAttribute("aria-label") || hit.getAttribute("placeholder") || hit.getAttribute("title") || "").replace(/\s+/g, " ").trim();
  return { there: text === "" ? tag : `${tag} ${JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}…` : text)}`, hosts, around };
}

/**
 * Every element the page renders, by kind, with how many of each there are; and for a point of the viewport the element there and
 * the ones around it (through slots and shadow hosts), the innermost first. A kind is a block's tag and what a user sees of the
 * block, never what it holds, and no test id and no class name: in this order, with a space between two,
 * - its tag, with an explicit role that holds no digit (`div[role="listitem"]`);
 * - what it shows, with all that is in it: `words` or `picture`, and nothing where it shows neither. A picture is an `img` that
 *   has loaded, a `video` or a `canvas`, 32 px or more each way, or an element of that size with no words of its own whose
 *   background is an image file; never an `svg`, and nothing smaller, which is an icon. A block that shows both is one in words,
 *   and counts as one that shows a picture too;
 * - the side it sits on, where one filled block in it holds all it shows (whatever has a background, and a picture): the side of
 *   its own box that block is on, `left` or `right`, with the free room on the other side larger by 8 px at least, and by 3 % of
 *   its width; else `across` where neither side has that much room, and `centre` where both have. By what is filled and never by
 *   where the words stand, nor by the background of an inline element, which one reply holds and the next does not;
 * - `filled` where it is itself what is filled, which has no side;
 * - `moving` while something in it, itself included, has a running animation that never ends.
 * So a chat's reply is `div words left` as its row and `div words filled` as its bubble, and `div words left moving` while a
 * cursor blinks in it: a state is part of a kind on purpose, one kind that goes and another that comes. A block on a side is
 * counted as one `across` as well, and one `across` as one on either side: a bubble is as wide as its row on a narrow screen
 * and for a long reply. `moving` alone counts the elements that have such an animation, whatever they are: typing dots and a
 * loader show nothing. An element that is only faded out counts: an online dot that pulses would come and go with every beat.
 * One the page gives no box (`display: contents`, a slot) has no kind and shows what is in it.
 *
 * Every look has its number (`look`), and the page keeps what it showed at its last look and at the one that look asked about
 * (`window.__omniqaLooks`). Asked what came since a look (`since`), the function counts by element as well, `came`, and names
 * at the point only what came: an element that shows something, showed nothing at that look or was not there, and shows what
 * the page did not show then (words it said less often, a picture from another address); so a list that is made anew whole has
 * not come. Of blocks in one another that came together and are of one kind, their sides aside, the outermost is counted. A
 * page that knows nothing of that look, being another page since, says so (`fresh`), and everything on it came.
 * At the point each block has the look `from` which it shows what it shows: the oldest of its words, each counted from the look
 * since which the page says it as often as now; 0 where the page said one as often at the look asked about, and where what the
 * block shows cannot be read (a canvas, the label of a control, which says nothing of a result). A picture is read wherever it
 * is, a control included: a thumbnail in a button that opens it is the result, and left unread it was one that came at no look
 * anybody knew of, so no page had waited for it. `changed` is the look at which the last of what the element at the point says came.
 *
 * `earlier` asks for the kinds of an earlier version as well, which told a block by its markup: its tag with the project's test
 * id, else with its role and class names, none that holds a digit.
 * ponytail: the top document and its open shadow roots, where an iframe is one element and what it shows is not counted. Each
 * frame's own elements, under its iframe's kind, if a product shows its results in one.
 * ponytail: an animation is one the browser runs (CSS, the Web Animations API); a loader a script moves, an svg's own `animate`
 * and an animated image stand still here. Two looks at such an element's box and pixels if a product's loader is one of them.
 * ponytail: an image is a picture once it has loaded, so one that was still loading when a step's count began is one that came
 * to that step. A count that begins when the page asks for nothing more, as a replayed step's does, if a gallery loads late.
 * ponytail: a side goes by how far what is filled reaches, so in a reply with no background of its own a filled block as wide
 * as the reply (a block of code, a table's head) takes away the side a mark beside it gives. A proof recorded on the one fails
 * on the other. By how the row places its first box, if a product's replies differ so. Never tried on a phone's layout.
 */
export function kindsOf({ at, look, since, earlier }: { at?: { x: number; y: number }; look: number; since?: number; earlier?: { testIdAttribute: string } }): Kinds {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const told = (name: string): boolean => name !== "" && !/\d/.test(name);
  interface Block {
    el: Element;
    /** The block it is in, as the page shows it: a slot's for what is slotted. */
    in: Block | undefined;
    /** Whether the page gives it a box, and whether text in it is words it shows: not what a video or a canvas falls back to. */
    box: boolean;
    text: boolean;
    tag: string;
    /** Its own words, or the address of the picture it is; a control's are no part of what the page says (`mute`). */
    say: string;
    mute: boolean;
    /** It has words of its own; it shows words, or a picture, with what is in it; it is a picture, or its background is an image file. */
    own: boolean;
    words: boolean;
    picture: boolean;
    media: boolean;
    file: boolean;
    moving: boolean;
    filled: boolean;
    /** How many of its children show words, and a picture, with one of each. */
    wordy: number;
    wordyChild?: Block;
    pictured: number;
    picturedChild?: Block;
    /** The filled block that holds all it shows. */
    holder?: Block;
    from: number;
    size: number;
    rect?: DOMRect;
    /** Its kind, every name it is counted under, each with the same name less its side, and whether it has a side. */
    kind?: string;
    names?: [name: string, sideless: string][];
    sided?: boolean;
    came?: boolean;
  }
  const kept = (window.__omniqaLooks ??= new Map());
  const latest = [...kept.keys()].at(-1);
  const [last, was] = [latest === undefined ? undefined : kept.get(latest), since === undefined ? undefined : kept.get(since)];
  const now = { showed: new WeakSet<Element>(), said: new Map<string, [times: number, since: number]>(), moving: 0 };
  const blocks: Block[] = [];
  const slots = new Map<Element | null, Block>();
  const endless = new Set<Element>();
  const boxOf = (block: Block): DOMRect => (block.rect ??= block.el.getBoundingClientRect());
  const animated = (root: Document | ShadowRoot): void => {
    for (const animation of root.getAnimations()) {
      const effect = animation.effect as KeyframeEffect | null;
      const target = effect?.target ?? null;
      if (target !== null && animation.playState === "running" && effect?.getTiming().iterations === Infinity) endless.add(target);
    }
  };
  /** The blocks of what is in `parent`, in the page's order; `host`: what is in it is shown where the host's shadow tree has a slot for it. */
  const list = (parent: Element | ShadowRoot | Document, into: Block | undefined, host: boolean): void => {
    for (let node = parent.firstChild; node !== null; node = node.nextSibling) {
      if (node.nodeType === 3) {
        const shows = host ? slots.get((node as Text).assignedSlot) : into;
        if (shows?.text === true && /\S/.test((node as Text).data)) {
          shows.own = shows.words = true;
          shows.say += (node as Text).data.trim();
        }
        continue;
      }
      if (node.nodeType !== 1) continue;
      const el = node as Element;
      const local = el.localName;
      const around = (host ? slots.get(el.assignedSlot) : undefined) ?? into;
      const block: Block = { el, in: around, box: el.checkVisibility({ visibilityProperty: true }), text: false, tag: local, say: "", mute: around?.mute === true || /^(?:button|select|textarea|input)$/.test(local) || el.getAttribute("role") === "button", own: false, words: false, picture: false, media: false, file: false, moving: false, filled: false, wordy: 0, pictured: 0, from: Infinity, size: 0 };
      const style = getComputedStyle(el);
      if (!block.box) {
        if (style.display === "none") continue;
        block.text = style.display === "contents";
      } else {
        const role = el.getAttribute("role") ?? "";
        if (told(role)) block.tag += `[role=${JSON.stringify(role)}]`;
        block.text = local !== "video" && local !== "canvas";
        block.moving = endless.has(el);
        const [image, colour] = [style.backgroundImage, style.backgroundColor];
        const media = local === "img" ? (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0 : local === "video" || local === "canvas";
        const filled = image !== "none" || !(colour === "rgba(0, 0, 0, 0)" || /[,/] 0\)$/.test(colour));
        if (media || filled) {
          const box = boxOf(block);
          const large = box.width >= 32 && box.height >= 32;
          block.media = block.picture = media && large;
          block.file = large && image.includes("url(");
          block.filled = filled && style.display !== "inline" && box.width > 0 && box.height > 0;
          // A control's words are its label. A picture it shows is read as one anywhere: a thumbnail in a button that opens it is the result.
          if (block.media && local !== "canvas") [block.say, block.mute] = [`picture ${(el as HTMLImageElement).currentSrc || (el as HTMLImageElement).src}`, false];
        }
      }
      if (local === "slot") slots.set(el, block);
      blocks.push(block);
      const root = el.shadowRoot;
      if (root !== null) {
        animated(root);
        list(root, block, false);
      }
      // What a slot holds itself is shown where nothing is slotted into it.
      if (!(local === "slot" && (el as HTMLSlotElement).assignedNodes().length > 0)) list(el, block, root !== null);
    }
  };
  animated(document);
  list(document, undefined, false);
  for (const block of blocks) {
    if (block.file && !block.own) {
      block.picture = true;
      [block.say, block.mute] = [`picture ${getComputedStyle(block.el).backgroundImage}`, false];
    }
    if (block.say !== "" && !block.mute) (now.said.get(block.say) ?? now.said.set(block.say, [0, look]).get(block.say)!)[0] += 1;
    if (block.box && endless.has(block.el)) now.moving++;
  }
  // Since which look the page has said a thing as often as it does.
  for (const [say, one] of now.said) {
    const then = last?.said.get(say);
    if (then !== undefined && then[0] >= one[0]) one[1] = then[1];
  }
  const counts: Record<string, number> = {};
  const came: Record<string, number> = {};
  let size = 0;
  // The innermost first: a block shows what is in it.
  for (const block of blocks.toReversed()) {
    if (block.say !== "" && !block.mute) {
      const [times, first] = now.said.get(block.say) as [number, number];
      block.from = Math.min(block.from, (was?.said.get(block.say)?.[0] ?? 0) >= times ? 0 : first);
    }
    block.size += block.say.length;
    const shows = block.words || block.picture;
    const child = block.words ? (block.own || block.wordy !== 1 ? undefined : block.wordyChild) : block.pictured === 1 ? block.picturedChild : undefined;
    block.holder = block.filled || (block.media && !block.words) ? block : child?.holder;
    if (block.box) {
      let side = "";
      if (shows && block.holder !== undefined && block.holder !== block) {
        const [box, held] = [boxOf(block), boxOf(block.holder)];
        const [after, ahead] = [Math.max(0, box.right - held.right), Math.max(0, held.left - box.left)];
        const least = Math.max(8, box.width * 0.03);
        side = box.width <= 0 ? "" : after - ahead >= least ? " left" : ahead - after >= least ? " right" : after < least ? " across" : " centre";
      }
      const name = (what: string, where: string): string => `${block.tag}${what}${where}${shows && block.filled ? " filled" : ""}${block.moving ? " moving" : ""}`;
      const ways = shows ? [...(block.words ? [" words"] : []), ...(block.picture ? [" picture"] : [])] : [""];
      const sides = side === " left" || side === " right" ? [side, " across"] : side === " across" ? [" left", " right", " across"] : [side];
      block.kind = name(ways[0] as string, side);
      block.names = ways.flatMap((what) => sides.map((where): [string, string] => [name(what, where), name(what, "")]));
      block.sided = side !== "";
      for (const [one] of block.names) counts[one] = (counts[one] ?? 0) + 1;
      if (shows) now.showed.add(block.el);
      block.came = since !== undefined && shows && was?.showed.has(block.el) !== true && block.from > 0;
    }
    const around = block.in;
    if (around === undefined) {
      size += block.size;
      continue;
    }
    around.size += block.size;
    if (block.words) [around.words, around.wordy, around.wordyChild] = [true, around.wordy + 1, block];
    if (block.picture) [around.picture, around.pictured, around.picturedChild] = [true, around.pictured + 1, block];
    if (block.moving) around.moving = true;
    around.from = Math.min(around.from, block.from);
  }
  // A block and one around it that came with it and is of its kind are one block: the outermost counts.
  for (const block of blocks) {
    if (block.came !== true) continue;
    const above: Block[] = [];
    for (let around = block.in; around !== undefined; around = around.in) if (around.came === true && around.from === block.from) above.push(around);
    for (const [name, sideless] of block.names as [string, string][]) {
      if (!above.some((one) => (block.sided !== true || one.sided === true) && one.names?.some((its) => its[1] === sideless))) came[name] = (came[name] ?? 0) + 1;
    }
  }
  if (now.moving > 0) counts.moving = now.moving;
  if (since !== undefined && now.moving > (was?.moving ?? 0)) came.moving = now.moving - (was?.moving ?? 0);
  for (const one of kept.keys()) if (one !== since && one !== latest) kept.delete(one);
  kept.set(look, now);
  const kinds: Kinds = { counts, look, size, ...(since === undefined ? {} : { came, fresh: was === undefined }) };
  if (earlier !== undefined) {
    const then: Record<string, number> = {};
    for (const { el, box } of blocks) {
      if (!box) continue;
      const [id, role] = [el.getAttribute(earlier.testIdAttribute) ?? "", el.getAttribute("role") ?? ""];
      const kind = told(id) ? `${el.localName}[${earlier.testIdAttribute}=${JSON.stringify(id)}]` : [el.localName, ...(told(role) ? [`[role=${JSON.stringify(role)}]`] : []), ...[...el.classList].filter(told).toSorted().map((name) => `.${CSS.escape(name)}`)].join("");
      then[kind] = (then[kind] ?? 0) + 1;
    }
    kinds.earlier = { counts: then };
  }
  if (at === undefined) return kinds;
  // A point of the screen, asked in the document's viewport (as `hitTest` asks).
  const [px, py] = [at.x + (window.visualViewport?.offsetLeft ?? 0), at.y + (window.visualViewport?.offsetTop ?? 0)];
  let hit = document.elementFromPoint(px, py);
  for (let root = hit?.shadowRoot ?? null; root !== null; root = hit?.shadowRoot ?? null) {
    // Text slotted into a shadow tree hit-tests as a host outside of it: only an element of the root goes deeper.
    const inner = root.elementFromPoint(px, py);
    if (inner === null || inner.getRootNode() !== root) break;
    hit = inner;
  }
  const there = blocks.find((one) => one.el === hit);
  kinds.at = [];
  // A look no number says is none: what cannot be read came at no look that is known.
  for (let block = there; block !== undefined; block = block.in) if (block.kind !== undefined && (since === undefined || block.came === true)) kinds.at.push({ kind: block.kind, from: block.from === Infinity ? 0 : block.from });
  kinds.changed = 0;
  for (const block of blocks) {
    if (block.say === "" || block.mute) continue;
    for (let around: Block | undefined = block; around !== undefined; around = around.in) if (around === there) kinds.changed = Math.max(kinds.changed, (now.said.get(block.say) as [number, number])[1]);
  }
  return kinds;
}

/**
 * The snapshot's ids of the element and of the ones around it (through slots and shadow hosts), the innermost first; one it never
 * listed has none. A control ends the way, by the snapshot's own rule of what one is: it has a row of its own where the page shows
 * it, and where it has none (hidden, out of sight) the card around it is not that control. An element that has left the page is in
 * no row, and says so in the words the driver's loop looks for its element again on. Runs in the page.
 */
export function idsAround(el: Element): number[] {
  if (!el.isConnected) throw new Error("Node is detached from document");
  const ids: number[] = [];
  const cache = window.__omniqa;
  if (cache === undefined) return ids;
  for (let n: Node | null = el; n !== null; n = (n as Element).assignedSlot ?? (n.nodeType === 11 ? (n as ShadowRoot).host : n.parentNode)) {
    const id = cache.ids.get(n as Element);
    if (id !== undefined) ids.push(id);
    if (n.nodeType === 1 && (n as Element).matches(cache.controls)) break;
  }
  return ids;
}

/** A candidate of an earlier version's recording. Words a recording kept with a gap (an account's value stood there) are matched around it: as a pattern over the whole text. */
export function locatorFor(root: LocatorRoot, target: Target, testIdAttribute: string): LocatorLike {
  switch (target.kind) {
    case "testid":
      return root.locator(`[${testIdAttribute}=${JSON.stringify(target.value)}]`);
    case "role":
      return root.getByRole(target.role, { name: gapPattern(target.name) ?? target.name, exact: true });
    case "label":
      return root.getByLabel(gapPattern(target.value) ?? target.value, { exact: true });
    case "placeholder":
      return root.getByPlaceholder(gapPattern(target.value) ?? target.value, { exact: true });
    case "text":
      return root.getByText(gapPattern(target.value) ?? target.value, { exact: true });
    case "css":
      return root.locator(target.value);
  }
}

/** The iframe a recording names on the way to an element: as it is kept now, or by the css path of an earlier version's. */
export const hostLocator = (root: LocatorRoot, host: SeenFrame | string): LocatorLike => (typeof host === "string" ? root.locator(host) : root.getFrameBySeen(host));

/** Descend through the iframes a recording names. */
export function frameRoot(page: PageLike, frame: (SeenFrame | string)[] = []): LocatorRoot {
  return frame.reduce<LocatorRoot>((root, host) => root.frameLocator(host), page);
}

/** How long a read of an element that was just found may take, in ms: the driver waits for one that left to come back, in a test for good. */
const READ = 2_000;

/**
 * What a recording keeps of the element `node` of `frame` (the snapshot's id), and a locator on that very element, which the
 * action is done through whatever the page does meanwhile. What is kept is what a user sees of it: its role, its words and
 * where it stands (`Seen`); no css path, no test id, no class name. `by`: of a step whose words name a place, the item of its
 * list, counted from the list's start (`place`) or from its end (`end`); an element in no list has no such place and is kept by
 * its words. `step`: the words of the step that acts on it.
 */
export async function describeElement(frame: FrameLike, node: number, o: { by?: "place" | "end"; step?: string | undefined } = {}): Promise<{ seen: Seen; locator: LocatorLike }> {
  const locator = await frame.held((id: number) => window.__omniqa?.nodes.get(id) ?? null, node);
  const read = async (how: { by?: "place" | "end"; step?: string | undefined }): Promise<Seen | null> => (locator === null ? null : ((await locator.seen({ ...how, timeout: READ })) as Seen | null));
  const { by, ...words } = o;
  const seen = (by === undefined ? null : await read({ by })) ?? (await read(words));
  if (locator === null || seen === null) throw new Error(`element ${node} is no longer a control of the page`);
  return { seen, locator };
}

/** What a recording keeps of the iframe `node` of `frame` (the snapshot's id). */
export async function describeFrame(frame: FrameLike, node: number): Promise<SeenFrame> {
  const host = await frame.held((id: number) => window.__omniqa?.nodes.get(id) ?? null, node);
  const seen = host === null ? null : await host.seenFrame({ timeout: READ });
  if (seen === null) throw new Error(`iframe ${node} is no longer in the page`);
  return seen;
}

/** In the page: whether the control takes no action now, by the rule that marks its row `disabled` (vendor/snapshot.js). Closure-free for evaluate. */
export const isDisabled = (el: Element): boolean => el.matches(":disabled") || el.closest('[aria-disabled="true"]') !== null;

/**
 * `fn` on the one element a locator was just counted to match, or undefined where it did not stay. The driver waits for an element
 * that left to come back, as long as the context's default timeout says: in a test, for good. A page that swaps a button for the
 * next one while a replay looks for it every tenth of a second is such a case.
 */
export const readNow = <R>(locator: LocatorLike, fn: (el: any) => R): Promise<R | undefined> => locator.evaluate(fn, undefined, { timeout: READ }).catch(() => undefined);

/**
 * How long the same element must have stood at a place, in ms, before it is what a step means that names the place. A list that
 * is still being filled has a last item and a first one at every look, and the next one is on its way.
 * ponytail: a list that adds an item later than that is still taken too early, and so is one that writes a new item's words into
 * the elements it has. That the page waits for no answer any more (`pending` of engine.ts) would tell that a list is complete, if
 * a product needs it.
 */
const STILL = 500;

/**
 * The element a description of what a user sees means on the page as it is. Pages render late, so a miss is declared only after
 * `timeout` ms, in the lookup's own words: `no button reads "Pay now"`, `3 read "Remove", one when recorded`. What stands at a
 * place is taken once it has stood there for STILL ms, and the locator holds to that when it acts.
 */
export async function resolveSeen(root: LocatorRoot, seen: Seen, timeout = 5_000): Promise<LocatorLike> {
  const locator = root.getBySeen(seen, seen.by === "place" ? { still: STILL } : {});
  const deadline = Date.now() + timeout;
  for (;;) {
    const why = await locator.missing();
    if (why === null) return locator;
    if (Date.now() >= deadline) throw new ReplayMiss(why);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Of an earlier version's recording: the first candidate that matches exactly one element whose fingerprint still holds. Pages render late, so a miss is declared only after `timeout` ms. */
export async function resolveTarget(root: LocatorRoot, targets: Target[], fingerprint: Fingerprint | undefined, testIdAttribute: string, timeout = 5_000): Promise<LocatorLike> {
  if (targets.length === 0) throw new ReplayMiss("no candidate matched: no candidates recorded");
  const deadline = Date.now() + timeout;
  for (;;) {
    const tried: string[] = [];
    for (const target of targets) {
      const locator = locatorFor(root, target, testIdAttribute);
      const count = await locator.count();
      if (count !== 1) {
        tried.push(`${describeTarget(target)} matched ${count}`);
        continue;
      }
      // A match the user cannot see (a link behind a phone's menu, a hidden tab) is a miss within missTimeout, not the action's wait for it to show.
      // ponytail: display and visibility only; an opacity: 0, zero-size, off-screen or covered match still waits out the action timeout (checkVisibility's opacityProperty and a rect check when one shows up).
      const shown = await readNow(locator, (el) => (el as HTMLElement).checkVisibility({ visibilityProperty: true }));
      const current = shown === true ? await readNow(locator, fingerprintOf) : undefined;
      if (current === undefined) {
        tried.push(`${describeTarget(target)} matched ${shown === false ? "a hidden element" : "an element that did not stay"}`);
        continue;
      }
      if (fingerprint !== undefined) {
        // A role candidate matched its accessible name exactly; the visible text changes with the viewport (an icon-only sidebar entry, a short label), so only the tag and the recorded attributes must hold.
        const expected = target.kind === "role" ? { ...fingerprint, text: current.text } : fingerprint;
        if (!fingerprintHolds(expected, current)) {
          tried.push(`${describeTarget(target)} matched a ${current.tag} ${JSON.stringify(current.text)}`);
          continue;
        }
      }
      return locator;
    }
    if (Date.now() >= deadline) throw new ReplayMiss(`no candidate matched: ${tried.join("; ")}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
