import type { FrameLike, FrameLocatorLike, LocatorLike, PageLike } from "./driver.ts";
import { describeTarget, fingerprintHolds, gapPattern, ReplayMiss, type Fingerprint, type Kinds, type Seen, type SeenFrame, type Target } from "@omniqa/core";

/** Anything the driver can build locators on. */
export type LocatorRoot = PageLike | FrameLike | FrameLocatorLike;

declare global {
  interface Window {
    /** Written by the vendored snapshot: stable ids for the elements of this frame. */
    __omniqa?: { ids: WeakMap<Element, number>; nodes: Map<number, Element>; controls: string };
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
 * slots) or a <label> whose control it is, unless other interactive content (a link, a button…) of the label is hit first; otherwise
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
  let px = x;
  let py = y;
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
 * Every element the page renders, by kind, with how many of each there are; and for a point of the viewport the kinds of the
 * element there and of the ones around it (through slots and shadow hosts), the innermost first. A kind is what tells a block from
 * another and never what it holds: its tag, and the project's test id where it has one, else its role and its class names. A state
 * is part of it on purpose: a message that is `message streaming` until it is whole is one kind that goes and another that comes.
 * A test id or a class name that holds a digit is numbered or generated (`message-42`, `css-1x2y3`): the next block has another, so
 * it is left out. An element that is only faded out counts: an online dot that pulses would come and go with every beat.
 * ponytail: the top document and its open shadow roots, where an iframe is one element and what it shows is not counted, and names
 * told apart by a digit alone. Each frame's own elements, under its iframe's kind, if a product shows its results in one.
 */
export function kindsOf({ testIdAttribute, at }: { testIdAttribute: string; at?: { x: number; y: number } }): Kinds {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const told = (name: string): boolean => name !== "" && !/\d/.test(name);
  const kindOf = (el: Element): string => {
    const id = el.getAttribute(testIdAttribute) ?? "";
    if (told(id)) return `${el.localName}[${testIdAttribute}=${JSON.stringify(id)}]`;
    const role = el.getAttribute("role") ?? "";
    return [el.localName, ...(told(role) ? [`[role=${JSON.stringify(role)}]`] : []), ...[...el.classList].filter(told).toSorted().map((name) => `.${CSS.escape(name)}`)].join("");
  };
  const counts: Record<string, number> = {};
  const count = (root: Document | ShadowRoot): void => {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot !== null) count(el.shadowRoot);
      if (!el.checkVisibility({ visibilityProperty: true })) continue;
      const kind = kindOf(el);
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
  };
  count(document);
  if (at === undefined) return { counts };
  let hit = document.elementFromPoint(at.x, at.y);
  for (let root = hit?.shadowRoot ?? null; root !== null; root = hit?.shadowRoot ?? null) {
    // Text slotted into a shadow tree hit-tests as a host outside of it: only an element of the root goes deeper.
    const inner = root.elementFromPoint(at.x, at.y);
    if (inner === null || inner.getRootNode() !== root) break;
    hit = inner;
  }
  const around: string[] = [];
  for (let n: Node | null = hit; n !== null; n = (n as Element).assignedSlot ?? (n.nodeType === 11 ? (n as ShadowRoot).host : n.parentNode)) {
    if (n.nodeType === 1) around.push(kindOf(n as Element));
  }
  return { counts, at: around };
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
