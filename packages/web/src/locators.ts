import type { FrameLike, FrameLocatorLike, LocatorLike, PageLike } from "./driver.ts";
import { describeTarget, fingerprintHolds, gapPattern, ReplayMiss, type Fingerprint, type Kinds, type Target } from "@omniqa/core";

/** Anything the driver can build locators on. */
export type LocatorRoot = PageLike | FrameLike | FrameLocatorLike;

declare global {
  interface Window {
    /** Written by the vendored snapshot: stable ids for the elements of this frame. */
    __omniqa?: { ids: WeakMap<Element, number>; nodes: Map<number, Element>; controls: string };
  }
}

// In-page functions. Each is serialized by the driver's evaluate and must not reference anything outside itself.

/** `body > main:nth-child(2) > button:nth-child(1)`; a shadow boundary becomes a descendant combinator, which the driver's query pierces. */
export function cssPathOf(el: Element): string {
  const segments: string[] = [];
  let node: Element | null = el;
  while (node !== null && node.tagName !== "BODY" && node.tagName !== "HTML") {
    let index = 1;
    for (let s = node.previousElementSibling; s !== null; s = s.previousElementSibling) index++;
    const parent: Node | null = node.parentNode;
    const inShadow: boolean = parent !== null && parent.nodeType === 11;
    segments.unshift(`${inShadow ? " " : " > "}${node.tagName.toLowerCase()}:nth-child(${index})`);
    node = inShadow ? (parent as ShadowRoot).host : (parent as Element | null);
  }
  return `body${segments.join("")}`;
}

/** Tag, own text (label text for fields) and the attributes that identify a control. */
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
 * Whether a click at (x, y), in CSS pixels of the top window's viewport, lands on the element `node` of the frame the iframe hosts
 * `frame` lead to (the snapshot's ids): null when the topmost element there is that element, inside it (through shadow hosts and
 * slots) or a <label> whose control it is, unless other interactive content (a link, a button…) of the label is hit first; otherwise
 * what is there, as `div "We use cookies…"` ("" when nothing is). Same-origin iframes and open shadow roots are followed down; an
 * iframe it cannot enter is what is there, never the element around it, unless it is the one the element's own hosts lead
 * through (a frame of another origin): then the answer is where to go on, `enter` hosts further down the chain at the point
 * (x, y) of that frame's viewport, for the driver to ask this again in that frame (`hitTestThrough` of engine.ts). Never says
 * where the element is.
 * ponytail: a transformed (scaled or rotated) or zoomed iframe offsets its content by its box only; map the point through the frame's transform and zoom if a product ever needs it.
 */
export function hitTest({ x, y, frame, node }: { x: number; y: number; frame: number[]; node: number }): string | null | { enter: number; x: number; y: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return "";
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
    doc = inner;
  }
  if (hit === null) return "";
  // Up the click's path, through slots and shadow hosts. A click into an iframe stays in it, and one on interactive content inside a <label> does not activate the label's control.
  let interactive = false;
  for (let n: Node | null = target === null || hit.tagName === "IFRAME" ? null : hit; n !== null; n = (n as Element).assignedSlot ?? (n.nodeType === 11 ? (n as ShadowRoot).host : n.parentNode)) {
    if (n === target) return null;
    if (n.nodeType !== 1) continue;
    if ((n as Element).tagName === "LABEL" && !interactive && (n as HTMLLabelElement).control === target) return null;
    if ((n as Element).matches("a[href],button,input,select,textarea,iframe,label")) interactive = true;
  }
  const tag = hit.tagName.toLowerCase();
  if (tag === "html" || tag === "body") return tag;
  const text = ((hit as HTMLElement).innerText || hit.getAttribute("aria-label") || hit.getAttribute("placeholder") || hit.getAttribute("title") || "").replace(/\s+/g, " ").trim();
  return text === "" ? tag : `${tag} ${JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}…` : text)}`;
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
 * it, and where it has none (hidden, out of sight) the card around it is not that control. Runs in the page.
 */
export function idsAround(el: Element): number[] {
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

/** Attribute and label hints for candidate locators. Runs in the page. */
function hintsOf(el: Element, testIdAttribute: string): { testid: string | null; label: string; placeholder: string | null; isField: boolean } {
  const field = el as HTMLInputElement;
  return {
    testid: el.getAttribute(testIdAttribute),
    label: (field.labels?.[0]?.innerText ?? el.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim(),
    placeholder: el.getAttribute("placeholder"),
    isField: ["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName),
  };
}

/** Words a recording kept with a gap (an account's value stood there) are matched around it: as a pattern over the whole text. */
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

/** Descend through recorded iframe host selectors. */
export function frameRoot(page: PageLike, frame: string[] = []): LocatorRoot {
  return frame.reduce<LocatorRoot>((root, css) => root.frameLocator(css), page);
}

/** Role and accessible name as Playwright computes them for getByRole; the snapshot's own name can differ (svg text, hidden nodes). */
async function ariaOf(locator: LocatorLike): Promise<{ role: string; name: string } | undefined> {
  const line = (await locator.ariaSnapshot().catch(() => "")).split("\n")[0] ?? "";
  const m = /^- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?(?::|$)/.exec(line);
  if (m === null || m[1] === "text") return undefined;
  return { role: m[1] as string, name: (m[2] ?? "").replace(/\\(.)/g, "$1") };
}

/** Ranked candidates for the element `node` of `frame`, keeping only those that resolve uniquely to it right now, plus the fingerprint. */
export async function describeElement(frame: FrameLike, node: number, role: string, name: string, testIdAttribute: string): Promise<{ targets: Target[]; fingerprint: Fingerprint }> {
  const handle = (await frame.evaluateHandle((id) => window.__omniqa?.nodes.get(id) ?? null, node)).asElement();
  if (handle === null) throw new Error(`element ${node} is no longer in the page`);
  const [css, fingerprint, hints] = await Promise.all([handle.evaluate(cssPathOf), handle.evaluate(fingerprintOf), handle.evaluate(hintsOf, testIdAttribute)]);
  await handle.dispose();
  const aria = (await ariaOf(frame.locator(css))) ?? { role, name };
  const all: Target[] = [];
  if (hints.testid) all.push({ kind: "testid", value: hints.testid });
  // "clickable" is the snapshot's word for a control that has no role: nothing finds one by it.
  if (aria.role !== "clickable") all.push({ kind: "role", ...aria });
  if (hints.isField && hints.label) all.push({ kind: "label", value: hints.label });
  if (hints.placeholder) all.push({ kind: "placeholder", value: hints.placeholder });
  if (!hints.isField && fingerprint.text) all.push({ kind: "text", value: fingerprint.text });
  all.push({ kind: "css", value: css });
  const targets: Target[] = [];
  for (const target of all) {
    const locator = locatorFor(frame, target, testIdAttribute);
    if ((await locator.count()) !== 1) continue;
    if (!(await locator.evaluate((el, id) => el === window.__omniqa?.nodes.get(id), node))) continue;
    targets.push(target);
  }
  // A clickable that only its place in the page finds (its words are an element's inside it, and words find the innermost
  // element that shows them): where one element alone shows them, the action is that element's. A click on it is a click
  // on the control, and its words find it wherever the control moves.
  // ponytail: a clickable whose words another element shows too keeps its place alone, and a replay misses once the page moves it; a test id on the control is what holds then.
  if (role === "clickable" && fingerprint.text !== "" && targets.every((target) => target.kind === "css")) {
    const words = frame.getByText(fingerprint.text, { exact: true });
    if ((await words.count()) === 1 && (await words.evaluate((el, id) => window.__omniqa?.nodes.get(id)?.contains(el) === true, node))) {
      return { targets: [{ kind: "text", value: fingerprint.text }, { kind: "css", value: await words.evaluate(cssPathOf) }], fingerprint: await words.evaluate(fingerprintOf) };
    }
  }
  return { targets, fingerprint };
}

/** In the page: whether the control takes no action now, by the rule that marks its row `disabled` (vendor/snapshot.js). Closure-free for evaluate. */
export const isDisabled = (el: Element): boolean => el.matches(":disabled") || el.closest('[aria-disabled="true"]') !== null;

/**
 * `fn` on the one element a locator was just counted to match, or undefined where it did not stay. The driver waits for an element
 * that left to come back, as long as the context's default timeout says: in a test, for good. A page that swaps a button for the
 * next one while a replay looks for it every tenth of a second is such a case.
 */
export const readNow = <R>(locator: LocatorLike, fn: (el: any) => R): Promise<R | undefined> => locator.evaluate(fn, undefined, { timeout: 2_000 }).catch(() => undefined);

/** The first candidate that matches exactly one element whose fingerprint still holds. Pages render late, so a miss is declared only after `timeout` ms. */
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
