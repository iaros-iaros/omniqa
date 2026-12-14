// The in-page steps of a visual capture, each with its reason in short. Each one runs
// in the page through evaluate, so it is self-contained: no import, no closure over this module.

/** The layout width and device pixel ratio the page sees. */
export const measure = (): { cw: number; dpr: number } => ({ cw: document.documentElement.clientWidth, dpr: window.devicePixelRatio });

/** content-visibility:auto blocks are painted as a visitor who scrolled to them sees them (a full-page capture never scrolls). */
export const paintSkipped = (): void => {
  for (const el of document.querySelectorAll<HTMLElement>("*")) {
    if (getComputedStyle(el).contentVisibility === "auto") el.style.setProperty("content-visibility", "visible", "important");
  }
};

/**
 * On a page taller than two screens, scroll down so content added on view mounts: at most 60 steps of 85% of a screen, 25 s,
 * or until the page grew by 40%, then back to the top at once.
 */
export const scrollPass = async (): Promise<boolean> => {
  const de = document.documentElement;
  if (de.scrollHeight <= window.innerHeight * 2) return false;
  const started = Date.now();
  const initial = de.scrollHeight;
  for (let step = 1; step <= 60 && Date.now() - started <= 25_000 && de.scrollHeight <= initial * 1.4; step++) {
    if (window.scrollY + window.innerHeight >= de.scrollHeight - 4 && step > 1) break;
    window.scrollBy(0, Math.round(window.innerHeight * 0.85));
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  return true;
};

/**
 * Google's sign-in prompt (One Tap), which Google draws in the page for a browser that has no sign-in window of its own
 * (Safari, as a phone device's user agent says), a few seconds after the load and at a moment of its own: hidden for good,
 * whenever it comes. It is no part of the product, and moved below the footer as a bottom bar its frame took the focus.
 */
export const hideSignInPrompt = (): void => {
  // ponytail: Google's prompt alone, by Google's own ids; another site's sign-in or chat widget goes into the product's visual-hooks.ts.
  if (document.querySelector("style[data-vt-sign-in]") !== null) return;
  const css = document.createElement("style");
  css.setAttribute("data-vt-sign-in", "1");
  css.textContent = "#credential_picker_container, #credential_picker_iframe { display: none !important; }";
  (document.head ?? document.documentElement).appendChild(css);
};

/**
 * The page at its top, at once: where its CSS makes scrolling smooth, scrollTo(0, 0) would still be on its way when the
 * steps after it measure the screen and the shot is taken, which draws what is fixed to the screen where the screen was.
 */
export const toTop = (): void => {
  if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo({ top: 0, left: 0, behavior: "instant" });
};

/** Lazy images load now, and the capture waits for every image (3 s each at most). */
export const loadImages = async (): Promise<void> => {
  for (const img of document.querySelectorAll<HTMLImageElement>('img[loading="lazy"]')) img.loading = "eager";
  await Promise.all(
    Array.from(document.images).map((img) =>
      img.complete && img.naturalHeight !== 0
        ? null
        : new Promise<void>((resolve) => {
            img.addEventListener("load", () => resolve(), { once: true });
            img.addEventListener("error", () => resolve(), { once: true });
            setTimeout(resolve, 3000);
          }),
    ),
  );
};

export interface LockState {
  deH: number;
  bodyH: number;
  vh: number;
  bodyFixed: boolean;
  bothHidden: boolean;
}

/** What an overlay's scroll lock looks like: the document one screen tall, the body much taller, and the lock's styles. */
export const lockState = (): LockState => {
  const de = document.documentElement;
  const b = document.body;
  const deCs = getComputedStyle(de);
  const bCs = getComputedStyle(b);
  return { deH: de.scrollHeight, bodyH: b.scrollHeight, vh: window.innerHeight, bodyFixed: bCs.position === "fixed", bothHidden: deCs.overflowY === "hidden" && bCs.overflowY === "hidden" };
};

/**
 * The close buttons of overlays that span most of the screen, marked `data-vt-closer` 0, 1, … from the top-most (the z-index of
 * their fixed ancestors); returns how many. A small floating widget's close button never locks the page and is left alone.
 */
export const markClosers = (): number => {
  for (const el of document.querySelectorAll("[data-vt-closer]")) el.removeAttribute("data-vt-closer");
  const ranked: { el: Element; z: number }[] = [];
  for (const e of document.querySelectorAll('button[aria-label*="close" i], button[class*="close" i]')) {
    const r = e.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0) || getComputedStyle(e).visibility === "hidden") continue;
    let top = -1;
    let small = false;
    for (let n: Element | null = e; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.position !== "fixed") continue;
      const nr = n.getBoundingClientRect();
      if (nr.width < document.documentElement.clientWidth * 0.6 && nr.height < window.innerHeight * 0.6) small = true;
      const nz = Number.parseInt(cs.zIndex, 10);
      top = Math.max(top, Number.isFinite(nz) ? nz : 0);
    }
    if (!small) ranked.push({ el: e, z: top });
  }
  ranked.sort((a, b) => b.z - a.z);
  ranked.forEach((c, i) => c.el.setAttribute("data-vt-closer", String(i)));
  return ranked.length;
};

/**
 * A small fixed widget (a badge, a chat button) is drawn where it sits on the first screen, still, as a visitor sees it on load:
 * a copy with its animations off takes its place, the live one is hidden. Bars and sidebars are no widgets.
 */
export const pinWidgets = async (): Promise<void> => {
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const found: { el: HTMLElement; r: DOMRect }[] = [];
  for (const el of document.querySelectorAll<HTMLElement>("body *")) {
    if (getComputedStyle(el).position !== "fixed") continue;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0) || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
    if (r.width >= vw * 0.6 || r.height >= vh * 0.6) continue;
    found.push({ el, r });
  }
  const pending: Promise<unknown>[] = [];
  for (const w of found.filter((x) => !found.some((o) => o !== x && o.el.contains(x.el)))) {
    const copy = w.el.cloneNode(true) as HTMLElement;
    copy.setAttribute("data-vt-widget", "1");
    for (const n of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
      n.style.setProperty("animation", "none", "important");
      n.style.setProperty("transition", "none", "important");
    }
    const set = (k: string, v: string): void => copy.style.setProperty(k, v, "important");
    set("position", "absolute");
    set("right", "auto");
    set("bottom", "auto");
    set("left", `${w.r.left + window.scrollX}px`);
    set("top", `${w.r.top + window.scrollY}px`);
    set("width", `${w.r.width}px`);
    set("height", `${w.r.height}px`);
    for (const k of ["margin", "transform", "translate", "rotate", "scale"]) set(k, k === "margin" ? "0" : "none");
    document.body.appendChild(copy);
    // A positioned body shifts an absolute box: measured and corrected to the exact spot.
    const c = copy.getBoundingClientRect();
    set("left", `${w.r.left + window.scrollX + (w.r.left - c.left)}px`);
    set("top", `${w.r.top + window.scrollY + (w.r.top - c.top)}px`);
    w.el.setAttribute("data-vt-widget-src", "1");
    w.el.style.setProperty("visibility", "hidden", "important");
    w.el.style.setProperty("opacity", "0", "important");
    for (const img of copy.querySelectorAll("img")) pending.push(img.decode().catch(() => undefined));
  }
  await Promise.race([Promise.all(pending), new Promise((resolve) => setTimeout(resolve, 3000))]);
};

/** On a phone, a bar fixed to the bottom of the screen (a tab bar) moves to the bottom of the document, below the footer. */
export const anchorBottomBars = (): void => {
  const vh = window.innerHeight;
  const vw = document.documentElement.clientWidth;
  const bars: { el: HTMLElement; h: number }[] = [];
  for (const el of document.querySelectorAll<HTMLElement>("*")) {
    if (getComputedStyle(el).position !== "fixed") continue;
    const r = el.getBoundingClientRect();
    if (r.height < 20 || r.width < 40 || r.width < vw * 0.9 || r.top >= vh || r.bottom <= 0 || r.top < vh * 0.45) continue;
    bars.push({ el, h: r.height });
  }
  if (bars.length === 0) return;
  const docH = document.documentElement.scrollHeight;
  const spacer = document.createElement("div");
  spacer.setAttribute("data-vt-spacer", "1");
  spacer.style.cssText = `width:100%;height:${Math.ceil(Math.max(...bars.map((b) => b.h)))}px;background:#000;`;
  document.body.appendChild(spacer);
  for (const b of bars) {
    document.body.appendChild(b.el);
    const set = (k: string, v: string): void => b.el.style.setProperty(k, v, "important");
    set("position", "absolute");
    set("top", `${docH}px`);
    set("bottom", "auto");
    set("left", "0");
    set("right", "0");
    set("width", "100%");
    set("margin", "0");
  }
};

/** The videos of the page, and whether this browser decodes H.264. */
export const codecs = (): { h264: string; videos: number } => ({ h264: document.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"'), videos: document.querySelectorAll("video").length });

/** Every video parked on frame 0, play() made a no-op first so a script cannot start it again; each wait bounded. */
export const parkVideos = async (): Promise<void> => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const noop = (): Promise<void> => Promise.resolve();
  try {
    HTMLMediaElement.prototype.play = noop;
  } catch {
    // a page that froze the prototype keeps its play()
  }
  await Promise.all(
    Array.from(document.querySelectorAll("video")).map(
      (v) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2500);
          const settle = (): void => {
            clearTimeout(timer);
            resolve();
          };
          try {
            v.play = noop;
            v.autoplay = false;
            v.loop = false;
            v.pause();
            if (v.currentTime === 0 && v.readyState >= 2) return settle();
            v.addEventListener("seeked", settle, { once: true });
            v.addEventListener("error", settle, { once: true });
            if (v.readyState < 2) {
              v.addEventListener(
                "loadeddata",
                () => {
                  try {
                    v.currentTime = 0;
                  } catch {
                    // not seekable yet
                  }
                },
                { once: true },
              );
            }
            v.currentTime = 0;
          } catch {
            settle();
          }
        }),
    ),
  );
};

/**
 * Chrome paints a parked video into a full-page capture only if it was on screen since: an off-screen one comes out blank. Its
 * first frame, decoded again as a CORS copy, becomes the element's own background the way its object-fit draws it, and the native
 * frame moves out of its box: nothing scrolls, no node is added. A video whose copy cannot be read stays as it was.
 */
export const paintOffscreenVideos = async (): Promise<void> => {
  const vh = window.innerHeight;
  const k = window.devicePixelRatio || 1;
  const deadline = Date.now() + 30_000;
  const todo = Array.from(document.querySelectorAll("video")).filter((v) => {
    const r = v.getBoundingClientRect();
    return v.currentSrc && r.width > 0 && r.height > 0 && (r.top >= vh || r.bottom <= 0) && getComputedStyle(v).transform === "none";
  });
  const paint = (v: HTMLVideoElement): Promise<void> =>
    new Promise((done) => {
      const copy = document.createElement("video");
      let over = false;
      const finish = (): void => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        copy.removeAttribute("src");
        try {
          copy.load();
        } catch {
          // released
        }
        done();
      };
      const draw = async (): Promise<void> => {
        try {
          const cs = getComputedStyle(v);
          const r = v.getBoundingClientRect();
          const px = (p: string): number => Number.parseFloat(cs.getPropertyValue(p)) || 0;
          const cw = r.width - px("padding-left") - px("padding-right") - px("border-left-width") - px("border-right-width");
          const ch = r.height - px("padding-top") - px("padding-bottom") - px("border-top-width") - px("border-bottom-width");
          const iw = copy.videoWidth;
          const ih = copy.videoHeight;
          if (!(cw > 0 && ch > 0 && iw > 0 && ih > 0)) return finish();
          const fit = cs.objectFit;
          let s = 1;
          if (fit === "cover") s = Math.max(cw / iw, ch / ih);
          else if (fit === "contain") s = Math.min(cw / iw, ch / ih);
          else if (fit === "scale-down") s = Math.min(1, cw / iw, ch / ih);
          const dw = fit === "fill" ? cw : iw * s;
          const dh = fit === "fill" ? ch : ih * s;
          const pos = cs.objectPosition.split(" ");
          // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
          const at = (tok: string | undefined, free: number): number => ((tok || "50%").endsWith("%") ? (free * Number.parseFloat(tok || "50%")) / 100 : Number.parseFloat(tok ?? "") || 0);
          const c = document.createElement("canvas");
          c.width = Math.round(cw * k);
          c.height = Math.round(ch * k);
          c.getContext("2d")?.drawImage(copy, at(pos[0], cw - dw) * k, at(pos[1], ch - dh) * k, dw * k, dh * k);
          const url = c.toDataURL("image/png");
          const img = new Image();
          img.src = url;
          await img.decode();
          if (over || Date.now() > deadline) return finish();
          v.style.setProperty("background-image", `url("${url}")`, "important");
          v.style.setProperty("background-size", "100% 100%", "important");
          v.style.setProperty("background-position", "0 0", "important");
          v.style.setProperty("background-repeat", "no-repeat", "important");
          v.style.setProperty("background-origin", "content-box", "important");
          v.style.setProperty("object-position", "-100000px -100000px", "important");
        } catch {
          // left as it was
        }
        finish();
      };
      const timer = setTimeout(finish, 15_000);
      copy.addEventListener("error", finish, { once: true });
      copy.addEventListener("seeked", () => void draw(), { once: true });
      copy.addEventListener(
        "loadedmetadata",
        () => {
          copy.currentTime = 0.001;
        },
        { once: true },
      );
      copy.crossOrigin = "anonymous";
      copy.muted = true;
      copy.preload = "metadata";
      copy.src = v.currentSrc;
    });
  for (let i = 0; i < todo.length && Date.now() < deadline; i += 6) await Promise.all(todo.slice(i, i + 6).map(paint));
};

/** Every loaded image decoded, so an async-decoded one below the first screen does not paint as an empty box. */
export const decodeImages = (): Promise<unknown> => Promise.all(Array.from(document.images, (i) => (i.complete && i.naturalWidth > 0 ? i.decode().catch(() => undefined) : undefined)));

/**
 * The live parts of a page render the same way every time without being hidden: every looping animation keeps running on one
 * pose (its first keyframe), and live values become a fixed placeholder in their own font: the text of each `mask` selector's
 * elements, countdowns (h:mm:ss) and English dates from yesterday on. Native video controls are not drawn. A later change of the
 * page applies it again, until the shot. Everything touched carries data-vt-stable.
 */
export const settleLive = (mask: string[]): void => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const mark = (el: Element | null | undefined, kind: string): void => el?.setAttribute("data-vt-stable", kind);
  const settleAnimations = (): void => {
    for (const a of document.getAnimations()) {
      try {
        const effect = a.effect as KeyframeEffect | null;
        if (effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY) continue;
        const first = effect.getKeyframes()[0];
        if (first) {
          const pose: Record<string, unknown> = {};
          for (const key of Object.keys(first)) if (!["offset", "computedOffset", "easing", "composite"].includes(key)) pose[key] = first[key];
          effect.setKeyframes([pose as Keyframe, pose as Keyframe]);
        }
        mark(effect.target, "loop");
      } catch {
        // an animation the page owns in a way this cannot change
      }
    }
  };
  // The value's text node moves into a hidden span (the page may keep updating it there) and the placeholder takes its place,
  // in the same inherited font, so the line keeps its height.
  const liveText = (node: Text, kind: string, text: string): void => {
    const parent = node.parentNode;
    if (!parent) return;
    const range = document.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    const shown = document.createElement("span");
    shown.textContent = text;
    shown.setAttribute("data-vt-placeholder", "1");
    shown.setAttribute("data-vt-was", [r.left + window.scrollX, r.top + window.scrollY, r.width, r.height].map((v) => Math.round(v)).join(","));
    mark(shown, kind);
    const hidden = document.createElement("span");
    hidden.setAttribute("data-vt-hidden", "1");
    hidden.style.setProperty("display", "none", "important");
    parent.insertBefore(shown, node);
    parent.replaceChild(hidden, node);
    hidden.appendChild(node);
  };
  const today = new Date();
  const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
  const dateRe = /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[.]? ([0-9]{1,2}), ([0-9]{4})/;
  const values = (): void => {
    for (const selector of mask) {
      let els: NodeListOf<Element> | Element[] = [];
      try {
        els = document.querySelectorAll(selector);
      } catch {
        // a selector this browser cannot parse masks nothing
      }
      for (const el of els) {
        if (el.closest("[data-vt-hidden]")) continue;
        for (const n of Array.from(el.childNodes)) if (n.nodeType === 3 && n.textContent?.trim()) liveText(n as Text, "mask", "•••");
      }
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const timers: Text[] = [];
    const dates: { n: Text; at: number; len: number }[] = [];
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const p = n.parentElement;
      if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA)$/.test(p.tagName) || p.closest("[data-vt-hidden], [data-vt-placeholder]")) continue;
      if (/^[0-9]{1,2}:[0-9]{2}:[0-9]{2}$/.test(n.textContent?.trim() ?? "")) timers.push(n);
      const m = dateRe.exec(n.textContent ?? "");
      if (m && Date.UTC(Number(m[3]), months.indexOf(m[1]), Number(m[2])) >= todayUtc - 86_400_000) dates.push({ n, at: m.index, len: m[0].length });
    }
    for (const n of timers) liveText(n, "timer", "00:00:00");
    for (const d of dates) {
      try {
        const part = d.n.splitText(d.at);
        part.splitText(d.len);
        liveText(part, "date", "••• ••, ••••");
      } catch {
        // the node changed under the walk
      }
    }
    for (const v of document.querySelectorAll("video[controls]")) {
      (v as HTMLVideoElement).controls = false;
      mark(v, "controls");
    }
  };
  settleAnimations();
  values();
  new MutationObserver(() => {
    values();
    settleAnimations();
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
};

/**
 * The page's styles for a browser without scripts (`@media (scripting: none)`) never apply, and those for one with scripts
 * always: Chrome counts a page whose scripts are paused for the shot as a browser without scripts, which a visitor's is not.
 */
export const pinScripting = (): void => {
  // ponytail: the document's stylesheets it may read; another origin's sent without CORS, a shadow root's or a frame's keep their rules, rewritable through DevTools' CSS domain if one turns up.
  const todo: (CSSStyleSheet | CSSRule)[] = [...Array.from(document.styleSheets), ...document.adoptedStyleSheets];
  for (let node = todo.pop(); node !== undefined; node = todo.pop()) {
    const media = node instanceof CSSStyleSheet || node instanceof CSSMediaRule || node instanceof CSSImportRule ? node.media : undefined;
    if (media !== undefined && /scripting/i.test(media.mediaText)) media.mediaText = media.mediaText.replace(/\(\s*scripting\s*:\s*(none|initial-only)\s*\)/gi, "(max-width: 0px)").replace(/\(\s*scripting(\s*:\s*enabled)?\s*\)/gi, "(min-width: 0px)");
    const inner = node instanceof CSSImportRule ? node.styleSheet : node;
    try {
      if (inner instanceof CSSStyleSheet || inner instanceof CSSGroupingRule) for (const rule of inner.cssRules) todo.push(rule);
    } catch {
      // Another origin's stylesheet sent without CORS: its rules cannot be read.
    }
  }
};

/** <noscript> is laid out while scripts are paused for the shot, which a visitor never sees: hidden. */
export const hideNoscript = (): void => {
  const css = document.createElement("style");
  css.textContent = "noscript { display: none !important; }";
  document.head.appendChild(css);
};
