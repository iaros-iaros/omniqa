// A full-page capture: a verified load, the product's own code for what
// cookies and localStorage cannot close (`.omniqa/visual-hooks.ts`), the scroll pass, the guards, the settle steps, the shot with
// the page's scripts paused. A capture that cannot be trusted is no capture: it ends as a Skip that names why.
import type { Page as CdpPage } from "@omniqa/browser";
import type { LocatorLike, PageLike, RequestLike } from "../driver.ts";
import type { Pixels } from "../png.ts";
import { anchorBottomBars, codecs, decodeImages, hideNoscript, hideSignInPrompt, loadImages, lockState, type LockState, markClosers, measure, paintOffscreenVideos, paintSkipped, parkVideos, pinScripting, pinWidgets, scrollPass, settleLive, toTop } from "./settle.ts";

/** What a hook of `.omniqa/visual-hooks.ts` is given beside the page. */
export interface VisualHookContext {
  /** The project's name in omniqa.config.ts. */
  project: string;
  url: string;
  /** The hreflang of a language version. */
  lang?: string;
  /**
   * Waits up to `appearMs` (2,500; 0 for not at all) for the element, then clicks it, up to six times, until it is hidden. The element is a CSS
   * selector (`:visible` too; `:has-text` and `>>` are not CSS) or a locator such as page.getByRole("button", { name: "Accept" }).
   */
  dismiss(target: string | LocatorLike, appearMs?: number): Promise<void>;
  /** Ends this page's capture as a Skip with this reason. */
  skip(reason: string): never;
}

/**
 * `.omniqa/visual-hooks.ts`'s default export. `afterLoad` runs once the page loaded at the project's width (a gate, a consent
 * banner); `beforeShot` after the scroll pass, before the scroll-lock guard and the settle steps (a guide that opens late).
 */
export interface VisualHooks {
  afterLoad?(page: PageLike, ctx: VisualHookContext): Promise<void>;
  beforeShot?(page: PageLike, ctx: VisualHookContext): Promise<void>;
}

export interface CaptureOptions {
  url: string;
  project: string;
  lang?: string;
  /** The layout width the page must have, CSS px. */
  width: number;
  dpr: number;
  /** A phone: its bottom bar moves below the footer. */
  mobile: boolean;
  /** CSS selectors of live values. */
  mask: string[];
  hooks?: VisualHooks;
  /** Called once the hooks ran, before the scroll-lock guard: where `omniqa chat` reads what still covers the page. */
  inspect?: (page: PageLike) => Promise<void>;
}

export type Capture = { png: Buffer } | { skip: string };

class Skip extends Error {}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The work, or an error once `ms` passed. Its timer ends with the race: a pending one would hold the process open after the run. */
async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took over ${ms / 1000} s`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** The work's end or `ms`, whichever comes first; neither its failure nor its time is an error. */
const race = (work: Promise<unknown>, ms: number): Promise<unknown> => within(work, ms, "").catch(() => undefined);

/** No request in flight for `idleMs`, waited for `timeoutMs` at most (puppeteer's waitForNetworkIdle). */
function networkWatch(page: PageLike): (idleMs?: number, timeoutMs?: number) => Promise<void> {
  const live = new Set<RequestLike>();
  let quietSince = Date.now();
  page.on("request", (r) => live.add(r));
  const done = (r: RequestLike): void => {
    if (live.delete(r) && live.size === 0) quietSince = Date.now();
  };
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  return async (idleMs = 1000, timeoutMs = 8000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end && (live.size > 0 || Date.now() - quietSince < idleMs)) await sleep(50);
  };
}

/** Wait for the element, then click until it is hidden, six clicks at most. A selector the driver cannot read is an error, never a click on nothing. */
async function dismiss(page: PageLike, target: string | LocatorLike, click: (el: LocatorLike) => Promise<void>, appearMs = 2500): Promise<void> {
  const el = (typeof target === "string" ? page.locator(target) : target).first();
  const readable = (err: unknown): undefined => {
    if (/is not a valid selector/.test((err as Error | undefined)?.message ?? "")) throw new Error(`dismiss: ${String(target)} is not a CSS selector; pass page.getByRole("button", { name: "…" }) or page.getByText("…") to find an element by its text`);
    return undefined;
  };
  // The driver reads a timeout of 0 as none: 0 here clicks what is there now and waits for nothing.
  if (appearMs > 0) await el.waitFor({ state: "attached", timeout: appearMs }).catch(readable);
  for (let i = 0; i < 6; i++) {
    if ((await el.count().catch((err: unknown) => readable(err) ?? 0)) === 0) return;
    await click(el);
    if (await el.waitFor({ state: "hidden", timeout: 800 }).then(() => true, () => false)) return;
  }
}

const isLocked = (m: LockState | undefined): m is LockState => m !== undefined && m.deH <= m.vh * 1.05 && m.bodyH > m.vh * 1.5 && (m.bodyFixed || m.bothHidden);

/** The capture of one page on a fresh page of a context made at the project's viewport. */
export async function capturePage(page: PageLike, o: CaptureOptions): Promise<Capture> {
  const idle = networkWatch(page);
  const path = (): Promise<string | undefined> => page.evaluate(() => location.pathname).catch(() => undefined);
  // The pointer a click left on the page, taken off it at once: what lies under it would be drawn hovered, and once the
  // scroll pass has carried the page under it, a page may keep what the hover set after the pointer is gone. It leaves
  // through the bottom, below any page the shot stretches the screen to: a pointer that leaves through the top is, to an
  // exit-intent popup, a visitor heading for the tab bar.
  const mouse = (page as unknown as CdpPage).mouse;
  const off = { x: o.width / 2, y: 10_000_000 };
  const pointerOff = (): Promise<void> => mouse.move(off.x, off.y).catch(() => undefined);
  // A click of the capture's own sends the pointer off with its release. What the click takes away, at once or a moment
  // later, uncovers what lay under it, and the page tells that it is hovered at its next frame: sooner, on a busy machine,
  // than a move sent after the click was answered, and always sooner than one sent after a wait for the clicked to go.
  const click = async (el: LocatorLike): Promise<void> => {
    mouse.leaveTo = off;
    await el.click({ timeout: 2000 }).catch(() => undefined);
    mouse.leaveTo = undefined;
  };
  const ctx: VisualHookContext = {
    project: o.project,
    url: o.url,
    ...(o.lang === undefined ? {} : { lang: o.lang }),
    dismiss: (target, appearMs) => dismiss(page, target, click, appearMs),
    skip: (reason) => {
      throw new Skip(reason);
    },
  };
  const hook = async (name: "afterLoad" | "beforeShot"): Promise<void> => {
    try {
      await o.hooks?.[name]?.(page, ctx);
    } catch (err) {
      if (err instanceof Skip) throw err;
      throw new Skip(`visual-hooks.ts ${name}: ${(err as Error).message}`);
    }
    await pointerOff();
  };
  const viewport = async (): Promise<string | undefined> => {
    const m = await page.evaluate(measure).catch(() => undefined);
    return m?.cw === o.width && m.dpr === o.dpr ? undefined : `${m?.cw}@${m?.dpr}x`;
  };
  try {
    // ponytail: one load and a check of the viewport, where a remote browser that re-applies its default viewport needs a ladder of fresh loads and pages; omniqa's context sets it once.
    await page.goto(o.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await sleep(2000);
    const seen = await viewport();
    if (seen !== undefined) return { skip: `viewport ${o.width}@${o.dpr}x never established (tried: ${seen})` };
    await page.evaluate(hideSignInPrompt).catch(() => undefined);
    await hook("afterLoad");
    await idle();
    await page.evaluate(paintSkipped).catch(() => undefined);
    if (await page.evaluate(scrollPass)) await idle();
    await race(page.evaluate(loadImages), 6000);
    await sleep(200);
    await hook("beforeShot");
    await o.inspect?.(page);
    // An overlay that locks the page collapses the document to one screen, and a full-page shot would be that screen alone.
    let lock = await page.evaluate(lockState).catch(() => undefined);
    if (isLocked(lock)) {
      const before = await path();
      for (let i = 0; i < 3 && isLocked(lock); i++) {
        const closers = await page.evaluate(markClosers).catch(() => 0);
        if (closers > 0) await click(page.locator(`[data-vt-closer="${Math.min(i, closers - 1)}"]`));
        else await page.keyboard.press("Escape").catch(() => undefined);
        await sleep(1200);
        lock = await page.evaluate(lockState).catch(() => undefined);
      }
      if (isLocked(lock)) return { skip: `page scroll-locked by an overlay (document ${lock.deH}px vs content ${lock.bodyH}px) -- fullPage would be viewport-only` };
      const after = await path();
      if (before !== undefined && after !== undefined && after !== before) return { skip: `overlay dismissal navigated away: ${before} -> ${after}` };
      await idle();
    }
    await pointerOff();
    // A hook's click scrolls what it clicks into view: the widgets are pinned where they sit on the first screen. A hook
    // that went to another page left the sign-in prompt's rule behind.
    await page.evaluate(hideSignInPrompt).catch(() => undefined);
    await page.evaluate(toTop).catch(() => undefined);
    await page.evaluate(pinWidgets).catch(() => undefined);
    await page.evaluate(paintSkipped).catch(() => undefined);
    if (o.mobile) {
      await page.evaluate(anchorBottomBars).catch(() => undefined);
      await sleep(150);
    }
    const codec = await page.evaluate(codecs).catch(() => undefined);
    if (codec !== undefined && codec.videos > 0 && codec.h264 === "") return { skip: `browser cannot decode H.264 but the page has ${codec.videos} video element(s), so every one of them renders a playback-error state` };
    await race(page.evaluate(parkVideos), 6000);
    await sleep(250);
    await race(page.evaluate(paintOffscreenVideos), 35_000);
    await sleep(300);
    await race(page.evaluate(decodeImages), 5000);
    await page.evaluate(settleLive, o.mask).catch(() => undefined);
    await sleep(200);
    const drifted = await viewport();
    if (drifted !== undefined) return { skip: `viewport drifted before screenshot: ${drifted} != ${o.width}@${o.dpr}x` };
    // Scripts paused for the shot: Chrome resizes the page to take it, and a component that re-measures would react inside that
    // window. The shot is puppeteer's full page (the CSS content size, beyond the viewport): the driver's own
    // screenshot asks the page for its size, which a paused page does not answer.
    const session = (page as unknown as CdpPage).session;
    await page.evaluate(hideNoscript).catch(() => undefined);
    await page.evaluate(pinScripting).catch(() => undefined);
    // What is fixed to the screen is drawn where the screen is: at the top, though a frame that took the focus pulled the page down.
    await page.evaluate(toTop).catch(() => undefined);
    await session.send("Emulation.setScriptExecutionDisabled", { value: true }).catch(() => undefined);
    try {
      const { cssContentSize, cssLayoutViewport } = await session.send("Page.getLayoutMetrics");
      const [x, y] = [Math.round(cssLayoutViewport.pageX), Math.round(cssLayoutViewport.pageY)];
      if (x !== 0 || y !== 0) return { skip: `page not at its top for the screenshot (scrolled to ${x},${y}) -- what is fixed to the screen would be drawn there` };
      const clip = { x: 0, y: 0, width: Math.ceil(cssContentSize.width), height: Math.ceil(cssContentSize.height), scale: 1 };
      const { data } = await within(session.send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true }), 120_000, "the screenshot");
      return { png: Buffer.from(data, "base64") };
    } finally {
      await session.send("Emulation.setScriptExecutionDisabled", { value: false }).catch(() => undefined);
    }
  } catch (err) {
    if (err instanceof Skip) return { skip: err.message };
    return { skip: `capture failed: ${(err as Error).message}` };
  }
}

/** The GPU's texture limit: Chrome paints a taller capture again from its top when its compositing is on (seen on macOS). */
const TEXTURE = 16_384;

/** A capture whose rows at 16,384 px copy its top, where the page is not one colour: a capture to refuse. */
export function repeatsTop(p: Pixels): boolean {
  const rows = Math.min(256, p.height - TEXTURE);
  if (rows <= 0) return false;
  const stride = p.width * p.channels;
  const top = p.data.subarray(0, rows * stride);
  if (top.every((v, i) => v === top[i % p.channels])) return false;
  return Buffer.from(top).equals(Buffer.from(p.data.subarray(TEXTURE * stride, (TEXTURE + rows) * stride)));
}
