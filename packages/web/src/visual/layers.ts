// What still covers a page, and which element sits where two captures of it differ, told in words: chat's tools return text,
// and `omniqa chat` writes the product's hooks and mask selectors from it. `describePage` runs in the page, serialized by the
// driver's evaluate, so it is self-contained.
import type { PageLike } from "../driver.ts";
import type { Box } from "./compare.ts";

/** An element as code finds it. */
export interface Named {
  /** CSS selectors that match it and nothing else on the page now, the steadiest first; the last resort is its path. */
  selectors: string[];
  /** `button` or `link` for a button or a link. */
  role?: string;
  /** Its accessible name, kept when page.getByRole(role, { name, exact: true }) finds it alone. */
  name?: string;
  /** Its text, cut to 200 characters. */
  text: string;
}

/** A layer fixed over the page: an age gate, a consent bar, a guide, a sheet; also a header that stays at the top. */
export interface Layer extends Named {
  /** `the whole screen`, `the top of the screen`, `the bottom of the screen`, `the left side of the screen`, `the right side of the screen` or `the middle of the screen`. */
  where: string;
  /** The share of the screen it covers, 0–1, two decimals. */
  share: number;
  /** Marked as a dialog (role dialog or alertdialog, aria-modal, an open <dialog>). */
  dialog: boolean;
  /** Its buttons and links, eight at most. */
  controls: Named[];
}

/** A changed region of a capture, in CSS px of the page, and the element that holds it. */
export interface Region {
  box: { left: number; top: number; width: number; height: number };
  element?: Named & { tag: string };
}

/** A kind of video player on the page, named once however many there are, with the controls over its video. */
export interface Player {
  /** Its tag and steady class: a selector that may match several. */
  player: string;
  /** How many of the page's videos sit in such a player. */
  count: number;
  /** The controls over its video, each by its tag and steady class, and whether any shows now: a player shows them while its video is paused. */
  controls: { selector: string; shown: boolean }[];
}

/** An element as the page sees it: its role and name not yet tried with the driver's getByRole. */
interface Seen {
  selectors: string[];
  text: string;
  role?: string;
  name?: string;
  tag: string;
}
interface SeenLayer extends Seen {
  where: string;
  share: number;
  dialog: boolean;
  controls: Seen[];
}

/**
 * The layers fixed over the screen now (dialogs first, then the largest; six at most), whether an overlay keeps the page
 * scroll-locked, and for each box (CSS px of the page) the smallest element that holds its centre and covers most of it.
 */
export const describePage = ({ testId, boxes = [] }: { testId: string; boxes?: Region["box"][] }): { layers: SeenLayer[]; locked: boolean; videos: Player[]; regions: { box: Region["box"]; element?: Seen }[] } => {
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const shown = (el: Element): boolean => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
  };
  // The text a visitor sees, word runs of separate elements kept apart: two buttons side by side read "Yes No", not "YesNo".
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const textOf = (el: Element, max: number): string => {
    const words: string[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null && words.join(" ").length < max; n = walker.nextNode()) {
      if (n.parentElement?.checkVisibility() === false || n.parentElement?.closest("script, style, noscript") != null) continue;
      words.push(n.textContent ?? "");
    }
    return words.join(" ").replace(/\s+/g, " ").trim().slice(0, max);
  };
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const alone = (selector: string, el: Element): boolean => {
    try {
      const all = document.querySelectorAll(selector);
      return all.length === 1 && all[0] === el;
    } catch {
      return false;
    }
  };
  // A build's hash in a class name: a short run that mixes letters and digits (x7Hq2, 1q2w3e), or two or three letters of both cases (xQ).
  // ponytail: a hash of letters alone longer than three (bdVaJa) reads as a word, and its class is offered as if steady.
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const hashy = (t: string): boolean => (t.length <= 8 && /\d/.test(t) && /[a-z]/i.test(t)) || (t.length <= 3 && /[a-z]/.test(t) && /[A-Z]/.test(t));
  // A minifier's name: one or two letters, a class alone or the block of xk--open and xk__item; the next build renames it.
  // ponytail: its three-letter names (abc) read as words (nav, btn), and their classes are offered as if steady.
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const minified = (c: string): boolean => /^[a-z]{1,2}(?:$|__|--)/i.test(c);
  // An id or a class with a run of digits, a hash or a minifier's name is the build's, not the product's: offered after the steady ones, or not at all.
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const steady = (v: string): boolean => !/\d{3,}/.test(v) && !minified(v) && !v.split(/[_-]+/).some(hashy);
  // A class without its build's name, matched as part of the class attribute: xQ__accept → __accept, xk__item → __item, Consent_bar__x7Hq2 → Consent_bar__.
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const steadyPart = (c: string): string | undefined => {
    const at = c.indexOf("__");
    const [a, b] = [c.slice(0, at), c.slice(at + 2)];
    if (at <= 0 || b === "") return undefined;
    return hashy(b) && steady(a) ? `${a}__` : (hashy(a) || minified(a)) && steady(b) ? `__${b}` : undefined;
  };
  const selectorsOf = (el: Element): string[] => {
    const out: string[] = [];
    const tag = el.tagName.toLowerCase();
    const add = (s: string): void => {
      if (out.length < 3 && !out.includes(s) && alone(s, el)) out.push(s);
    };
    if (el.id !== "" && steady(el.id)) add(`#${CSS.escape(el.id)}`);
    for (const a of [testId, "data-testid", "data-test", "data-qa", "data-cy", "aria-label", "name", "title", "href"]) {
      const v = el.getAttribute(a);
      if (v !== null && v !== "") add(`${tag}[${a}=${JSON.stringify(v)}]`);
    }
    const classes = Array.from(el.classList).filter(steady);
    for (const c of classes) add(`${tag}.${CSS.escape(c)}`);
    for (const part of Array.from(el.classList, steadyPart)) if (part !== undefined) add(`${tag}[class*=${JSON.stringify(part)}]`);
    if (classes.length > 1) add(`${tag}${classes.map((c) => `.${CSS.escape(c)}`).join("")}`);
    add(tag);
    if (out.length === 0) {
      // Under the nearest ancestor that has a selector of its own.
      for (let a = el.parentElement, depth = 0; a !== null && a !== document.body && depth < 6; a = a.parentElement, depth++) {
        const ancestor = a;
        const parts = Array.from(ancestor.classList, steadyPart).filter((p) => p !== undefined);
        const own = [...(ancestor.id !== "" && steady(ancestor.id) ? [`#${CSS.escape(ancestor.id)}`] : []), ...Array.from(ancestor.classList).filter(steady).map((c) => `.${CSS.escape(c)}`), ...parts.map((p) => `[class*=${JSON.stringify(p)}]`)].find((s) => alone(s, ancestor));
        if (own === undefined) continue;
        for (const c of classes) add(`${own} ${tag}.${CSS.escape(c)}`);
        add(`${own} ${tag}`);
        let k = 1;
        for (let s = el.previousElementSibling; s !== null; s = s.previousElementSibling) if (s.tagName === el.tagName) k++;
        add(`${own} ${tag}:nth-of-type(${k})`);
        break;
      }
    }
    if (el.id !== "" && !steady(el.id)) add(`#${CSS.escape(el.id)}`);
    if (out.length === 0) {
      const steps: string[] = [];
      for (let n: Element | null = el; n !== null && n !== document.body && n !== document.documentElement; n = n.parentElement) {
        let i = 1;
        for (let s = n.previousElementSibling; s !== null; s = s.previousElementSibling) i++;
        steps.unshift(`${n.tagName.toLowerCase()}:nth-child(${i})`);
      }
      out.push(["body", ...steps].join(" > "));
    }
    return out;
  };
  const seen = (el: Element): Seen => {
    const role = el.getAttribute("role") === "button" || el.tagName === "BUTTON" || (el.tagName === "INPUT" && ["button", "submit"].includes((el as HTMLInputElement).type)) ? "button" : el.getAttribute("role") === "link" || (el.tagName === "A" && el.hasAttribute("href")) ? "link" : undefined;
    const name = (el.getAttribute("aria-label") ?? (el.tagName === "INPUT" ? (el as HTMLInputElement).value : textOf(el, 80))).trim();
    return { selectors: selectorsOf(el), text: textOf(el, 200), tag: el.tagName.toLowerCase(), ...(role === undefined ? {} : { role }), ...(role !== undefined && name !== "" ? { name } : {}) };
  };

  // ponytail: open shadow roots are not walked, so a consent tool drawn inside one is not seen; walk el.shadowRoot when one shows up.
  const found: { el: Element; share: number; dialog: boolean; r: DOMRect }[] = [];
  const main = document.querySelector("main, [role=main]");
  for (const el of document.querySelectorAll("body *")) {
    if (found.some((f) => f.el.contains(el)) || el.closest("[data-vt-widget]") !== null) continue;
    const cs = getComputedStyle(el);
    const dialog = ["dialog", "alertdialog"].includes(el.getAttribute("role") ?? "") || el.getAttribute("aria-modal") === "true" || (el.tagName === "DIALOG" && (el as HTMLDialogElement).open);
    // A fixed shell that holds the page's main content is the page, not a layer over it.
    if ((cs.position !== "fixed" && !dialog) || !shown(el) || (main !== null && el.contains(main))) continue;
    const r = el.getBoundingClientRect();
    const share = ((Math.min(r.right, vw) - Math.max(r.left, 0)) * (Math.min(r.bottom, vh) - Math.max(r.top, 0))) / (vw * vh);
    if (share < 0.01 && !dialog) continue;
    // A transparent wrapper with nothing in it covers nothing a visitor sees.
    const painted = !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(cs.backgroundColor) || cs.backgroundImage !== "none";
    if (!painted && textOf(el, 1) === "" && el.querySelector("img, svg, video, canvas, iframe, button") === null) continue;
    found.push({ el, share, dialog, r });
  }
  found.sort((a, b) => Number(b.dialog) - Number(a.dialog) || b.share - a.share);
  const layers = found.slice(0, 6).map(({ el, share, dialog, r }) => ({
    ...seen(el),
    where: share >= 0.6 ? "the whole screen" : r.top <= 1 && r.height < vh / 2 ? "the top of the screen" : r.bottom >= vh - 1 && r.height < vh / 2 ? "the bottom of the screen" : r.height >= vh * 0.9 && r.left <= 1 ? "the left side of the screen" : r.height >= vh * 0.9 && r.right >= vw - 1 ? "the right side of the screen" : "the middle of the screen",
    share: Math.round(share * 100) / 100,
    dialog,
    controls: Array.from(el.querySelectorAll("button, a[href], [role=button], [role=link], input[type=button], input[type=submit]")).filter(shown).slice(0, 8).map(seen),
  }));
  const de = document.documentElement;
  const body = document.body;
  const locked = de.scrollHeight <= vh * 1.05 && body.scrollHeight > vh * 1.5 && (getComputedStyle(body).position === "fixed" || (getComputedStyle(de).overflowY === "hidden" && getComputedStyle(body).overflowY === "hidden"));

  // Each video's player is its parent; what else the parent holds and is a control (a button, a slider, a class with a word
  // that starts control, play, pause, progress, seek or volume) sits over the video, shown while it is paused. A box that
  // only holds a button (a card's text and its call to action) is the card's.
  // ponytail: a player that wraps its video in a box of its own is not seen; climb to the first parent that holds a control when one shows up.
  const kindOf = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const c = Array.from(el.classList).find(steady);
    const part = Array.from(el.classList, steadyPart).find((p) => p !== undefined);
    return c !== undefined ? `${tag}.${CSS.escape(c)}` : part !== undefined ? `${tag}[class*=${JSON.stringify(part)}]` : tag;
  };
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const control = (el: Element): boolean => el.matches("button, input, [role=button], [role=slider]") || (el.getAttribute("class") ?? "").split(/[\s_-]+/).some((w) => /^(control|play|pause|progress|seek|volume)/i.test(w));
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const drawn = (el: Element): boolean => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) >= 0.05 && r.width > 0 && r.height > 0;
  };
  const players = new Map<string, { count: number; controls: Map<string, boolean> }>();
  for (const video of document.querySelectorAll("video")) {
    const holder = video.parentElement;
    if (holder === null || holder === document.body) continue;
    const kind = players.get(kindOf(holder)) ?? { count: 0, controls: new Map<string, boolean>() };
    kind.count++;
    for (const el of Array.from(holder.children).filter((c) => c !== video && control(c))) kind.controls.set(kindOf(el), (kind.controls.get(kindOf(el)) ?? false) || drawn(el));
    players.set(kindOf(holder), kind);
  }
  const videos = Array.from(players, ([player, { count, controls }]) => ({ player, count, controls: Array.from(controls, ([selector, now]) => ({ selector, shown: now })).slice(0, 8) })).filter((v) => v.controls.length > 0).slice(0, 4);

  const boxed = boxes.length === 0 ? [] : Array.from(document.querySelectorAll("body *"), (el) => {
    const r = el.getBoundingClientRect();
    return { el, left: r.left + window.scrollX, top: r.top + window.scrollY, width: r.width, height: r.height };
  });
  const regions = boxes.map((box) => {
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const covers = (e: (typeof boxed)[number]): number => {
      const w = Math.min(e.left + e.width, box.left + box.width) - Math.max(e.left, box.left);
      const h = Math.min(e.top + e.height, box.top + box.height) - Math.max(e.top, box.top);
      return w > 0 && h > 0 ? (w * h) / Math.max(1, box.width * box.height) : 0;
    };
    const holders = boxed.filter((e) => e.width > 0 && e.height > 0 && cx >= e.left && cx <= e.left + e.width && cy >= e.top && cy <= e.top + e.height && covers(e) >= 0.6 && !["MAIN", "BODY", "HTML"].includes(e.el.tagName));
    holders.sort((a, b) => a.width * a.height - b.width * b.height);
    const best = holders[0];
    return best === undefined ? { box } : { box, element: seen(best.el) };
  });
  return { layers, locked, videos, regions };
};

/** A name the driver's getByRole finds alone with the role is kept; another is left out, so no suggestion matches two elements or none. */
async function confirmed(page: PageLike, { name, tag: _tag, ...rest }: Seen): Promise<Named> {
  if (rest.role === undefined || name === undefined) return rest;
  const count = await page.getByRole(rest.role, { name, exact: true }).count().catch(() => 0);
  return count === 1 ? { ...rest, name } : rest;
}

/** What covers the page now, each layer and control with its selectors, whether an overlay keeps the page scroll-locked, and its kinds of video player. */
export async function pageLayers(page: PageLike, testId: string): Promise<{ layers: Layer[]; locked: boolean; videos: Player[] }> {
  const { layers, locked, videos } = await page.evaluate(describePage, { testId });
  const out: Layer[] = [];
  for (const { controls, where, share, dialog, ...el } of layers) out.push({ ...(await confirmed(page, el)), where, share, dialog, controls: await Promise.all(controls.map((c) => confirmed(page, c))) });
  return { layers: out, locked, videos };
}

/** The changed boxes of a capture (changedBoxes' units: thousandths of its width and height) in CSS px of the page, each with the element under it. */
export async function regionsOf(page: PageLike, boxes: Box[], capture: { width: number; height: number }, dpr: number, testId: string): Promise<Region[]> {
  const x = (v: number): number => Math.round((v / 1000) * (capture.width / dpr));
  const y = (v: number): number => Math.round((v / 1000) * (capture.height / dpr));
  const css = boxes.map((b) => ({ left: x(b.left), top: y(b.top), width: x(b.width), height: y(b.height) }));
  const { regions } = await page.evaluate(describePage, { testId, boxes: css });
  return regions.map(({ box, element }) => (element === undefined ? { box } : { box, element: { tag: element.tag, selectors: element.selectors, text: element.text } }));
}
