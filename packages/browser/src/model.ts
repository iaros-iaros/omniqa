import { writeFile } from "node:fs/promises";
import { closedError, withTimeout } from "./errors.ts";
import { FrameLocator, Locator, type Seen, type SeenFrame } from "./locator.ts";
import type { Request, Response } from "./network.ts";

/**
 * The protocol-neutral half of the page model, which both drivers (Chrome over the DevTools protocol in page.ts and context.ts,
 * Firefox over WebDriver BiDi in bidi/page.ts) extend: a frame's navigation and lifecycle state with what waits on it, a page's
 * events, network-idle counter, navigation barriers and the deadlines around goto, reload, setContent and screenshot, a context's
 * options, timeouts and pages; and the handle surface the locator's action loop drives (locator.ts), so that loop exists once.
 */

export type LoadState = "load" | "domcontentloaded" | "networkidle" | "commit";
export type Lifecycle = Exclude<LoadState, "networkidle">;
export type Rect = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };

/**
 * What a device descriptor, the fixtures and `test.use` pass. ponytail: no extraHTTPHeaders, offline, storageState or
 * recordVideo; each is one Emulation or Network command when a product needs it. Safe-area insets
 * wait for a protocol pin that has Emulation.setSafeAreaInsetsOverride.
 */
export interface ContextOptions {
  /** Relative urls of `goto` resolve against it. */
  baseURL?: string;
  /** Default 1280 × 720; null keeps the window's own size. */
  viewport?: { width: number; height: number } | null;
  /** The screen the viewport sits on (a descriptor's); default: the viewport. */
  screen?: { width: number; height: number };
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
  userAgent?: string;
  /** Accept-Language and the Intl locale, e.g. `de-DE`. */
  locale?: string;
  /** An IANA zone, e.g. `Asia/Tokyo`. */
  timezoneId?: string;
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  /** Playwright's names (`geolocation`, `notifications`, `camera`, `microphone`, `clipboard-read`, `clipboard-write`, `midi`, `background-sync`, `storage-access`), granted on every origin. */
  permissions?: string[];
  /** Default light, whatever the host prefers (Playwright's default too). */
  colorScheme?: "light" | "dark";
  reducedMotion?: "reduce" | "no-preference";
  /** The attribute `getByTestId` reads; default `data-testid`. */
  testIdAttribute?: string;
  /**
   * The name and the password a site's HTTP sign-in is answered with, for a request to `origin` alone. Any other challenge,
   * and a second one for the same request (a password the site does not take), is cancelled: the answer is the 401 itself.
   * Without it nothing is answered: Chrome fails the page's own navigation and holds the tab on a challenge of anything
   * else, Firefox shows the 401. On Chrome every request of such a context is paused and let go (one round trip a request).
   */
  httpCredentials?: HttpCredentials;
  /** Take the certificate of a site nobody vouches for (self-signed, an authority this machine does not know), in this context alone. */
  ignoreHTTPSErrors?: boolean;
}

export interface HttpCredentials {
  username: string;
  password: string;
  /** `https://staging.example`: the scheme, host and port the sign-in is for. */
  origin: string;
}

/** Whether a challenge of `url` is the credentials' to answer: the same scheme, host and port. */
export function isFor(credentials: HttpCredentials, url: string): boolean {
  try {
    return new URL(url).origin === new URL(credentials.origin).origin;
  } catch {
    return false;
  }
}

export const DEFAULT_TIMEOUT = 30_000;

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds; -1 for a session cookie. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

export interface CookieParam {
  name: string;
  value: string;
  /** Either `url` or `domain` and `path`. */
  url?: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

/** A value kept in the page by either driver: a primitive by value (`value`), or the object the handle refers to (an element when `asElement()` answers). */
export interface HandleLike {
  readonly frame: FrameBase;
  /** The primitive a call returned by value; undefined for an object. */
  readonly value: unknown;
  asElement(): ElementLike | null;
  /** `fn(value, arg)` in the page, the result by value. */
  evaluate<R>(fn: (value: any, arg: any) => R, arg?: unknown): Promise<R>;
  evaluateHandle(fn: (value: any, arg: any) => unknown, arg?: unknown): Promise<HandleLike>;
  dispose(): Promise<void>;
}

/** An element as the locator's action loop drives it. `declaration` is `function (injected, ...args)`, run with the element as `this` and the vendored bundle first. */
export interface ElementLike extends HandleLike {
  evaluateInjected(declaration: string, args: unknown[]): Promise<unknown>;
  callInjected(declaration: string, args: unknown[]): Promise<HandleLike>;
  /** The border box in CSS pixels on the screen: the main frame's viewport, or the part of it a phone shows of a page wider than its screen. Null when the element has no box. */
  boundingBox(): Promise<Rect | null>;
  /** The frame an iframe element hosts; null for other elements and for a frame the driver cannot reach. */
  contentFrame(): Promise<FrameBase | null>;
  /** "done", or the call-log line when the element is gone or has no box; `options` undefined means "if needed", else the alignment given. */
  scrollIntoViewIfNeeded(options?: ScrollIntoViewOptions): Promise<"done" | string>;
  /** The element's content quads on the screen (as `boundingBox`), CSS pixels; null when it has none or is gone. */
  contentQuads(): Promise<Point[][] | null>;
  setInputFiles(files: string[]): Promise<void>;
}

export interface KeyboardLike {
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
  /** `Shift+a`, `ControlOrMeta+a`, `Enter`: the modifiers held around the key. */
  press(key: string, o?: { delay?: number }): Promise<void>;
  /** Text as an input method would commit it: no key events of its own. */
  insertText(text: string): Promise<void>;
  type(text: string, o?: { delay?: number }): Promise<void>;
}

export interface MouseLike {
  x: number;
  y: number;
  move(x: number, y: number, o?: { steps?: number }): Promise<void>;
  down(o?: { button?: "left" | "right" | "middle"; clickCount?: number }): Promise<void>;
  up(o?: { button?: "left" | "right" | "middle"; clickCount?: number }): Promise<void>;
  click(x: number, y: number, o?: { button?: "left" | "right" | "middle"; clickCount?: number; delay?: number }): Promise<void>;
  /** A wheel event at the mouse's position; scrolling happens afterwards, unawaited, as in Playwright. */
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

/** What the network side of a page offers the model. */
export interface NetworkLike {
  /** The document request of the navigation `documentId`, after its redirects. */
  document(documentId: string): Request | undefined;
  /** A new document committed: only the navigations of frames still there need remembering. */
  prune(documentIds: Set<string>): void;
  /** A frame left: its requests in flight settle with no response. */
  abandonFrame(frameId: string): void;
}

export interface ConsoleMessage {
  type(): string;
  text(): string;
}

export interface PageEvents {
  console: ConsoleMessage;
  pageerror: Error;
  request: Request;
  response: Response;
  requestfinished: Request;
  requestfailed: Request;
  close: PageBase;
  crash: PageBase;
}

type Handler<E extends keyof PageEvents> = (payload: PageEvents[E]) => void;

/** Playwright's SignalBarrier: holds while the main frame has a navigation requested during an input action; `wait()` resolves once each such navigation committed, failed or the page closed. */
export interface NavigationBarrier {
  wait(): Promise<void>;
  dispose(): void;
}

interface NavigationWaiter {
  /** The document expected, when known (DevTools' loaderId, BiDi's navigation id). */
  documentId?: string;
  sameDocument: boolean;
  resolve(): void;
  reject(err: Error): void;
}

/** Playwright's trimClipToSize: the clip within the viewport, which must leave something. */
export function trimClip(clip: Rect, size: { width: number; height: number }): Rect {
  const x1 = Math.max(0, Math.min(clip.x, size.width));
  const y1 = Math.max(0, Math.min(clip.y, size.height));
  const x2 = Math.max(0, Math.min(clip.x + clip.width, size.width));
  const y2 = Math.max(0, Math.min(clip.y + clip.height, size.height));
  if (x2 - x1 <= 0 || y2 - y1 <= 0) throw new Error("Clipped area is either empty or outside the resulting image");
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/** The cookies that would be sent to `urls`. ponytail: the domain and path match; secure-only and the path boundary as Playwright checks them are not here. */
export function filterCookies(all: Cookie[], urls: string | string[] | undefined): Cookie[] {
  if (urls === undefined) return all;
  const parsed = (Array.isArray(urls) ? urls : [urls]).map((u) => new URL(u));
  return all.filter((c) => parsed.some((u) => (c.domain.startsWith(".") ? u.hostname === c.domain.slice(1) || u.hostname.endsWith(c.domain) : u.hostname === c.domain) && u.pathname.startsWith(c.path)));
}

/** One frame of a page: its url and lifecycle, what waits on its navigations, and the six ways the engine finds an element in it. The driver adds evaluation. */
export abstract class FrameBase {
  readonly id: string;
  readonly page: PageBase;
  #parent: FrameBase | null;
  readonly children = new Set<FrameBase>();
  #url = "";
  #name = "";
  /** The current document's id: DevTools' loaderId, BiDi's navigation id. */
  documentId = "";
  /** The document request in flight (Playwright's pendingDocument), set by the network side; a failure of that request aborts the navigation. */
  pendingDocumentId: string | undefined;
  /** The navigations of this frame that failed since its last document committed: an error page may yet commit under one of their ids. */
  readonly #failed = new Set<string>();
  readonly lifecycle = new Set<Lifecycle>();
  detached = false;
  readonly lifecycleWaiters: { state: Lifecycle; resolve(): void; reject(err: Error): void }[] = [];
  readonly navigationWaiters: NavigationWaiter[] = [];
  readonly #navigationListeners = new Set<() => void>();

  constructor(page: PageBase, id: string, parent: FrameBase | null) {
    this.page = page;
    this.id = id;
    this.#parent = parent;
    parent?.children.add(this);
  }

  url(): string {
    return this.#url;
  }

  name(): string {
    return this.#name;
  }

  parentFrame(): FrameBase | null {
    return this.#parent;
  }

  childFrames(): FrameBase[] {
    return [...this.children];
  }

  // The six ways the engine finds an element, as locators over this frame.
  locator(selector: string): Locator {
    return new Locator(this, []).locator(selector);
  }

  getByRole(role: string, o?: { name?: string | RegExp; exact?: boolean }): Locator {
    return new Locator(this, []).getByRole(role, o);
  }

  getByTestId(testId: string, attribute?: string): Locator {
    return new Locator(this, []).getByTestId(testId, attribute);
  }

  getByLabel(text: string | RegExp, o?: { exact?: boolean }): Locator {
    return new Locator(this, []).getByLabel(text, o);
  }

  getByPlaceholder(text: string | RegExp, o?: { exact?: boolean }): Locator {
    return new Locator(this, []).getByPlaceholder(text, o);
  }

  getByText(text: string | RegExp, o?: { exact?: boolean }): Locator {
    return new Locator(this, []).getByText(text, o);
  }

  getBySeen(seen: Seen, o?: { still?: number }): Locator {
    return new Locator(this, []).getBySeen(seen, o);
  }

  getFrameBySeen(frame: SeenFrame): Locator {
    return new Locator(this, []).getFrameBySeen(frame);
  }

  frameLocator(frame: string | SeenFrame): FrameLocator {
    return new Locator(this, []).frameLocator(frame);
  }

  /**
   * A locator on the element `fn(arg)` answers in the frame now: that very element, whatever the page does around it, for as
   * long as its document lasts. Null where `fn` answers none.
   */
  async held(fn: (arg: any) => Element | null | undefined, arg?: unknown): Promise<Locator | null> {
    const id = (await this.evaluateInjected(`function (injected, arg) { const el = (${fn.toString()})(arg); return el ? injected.seen.hold(el) : 0; }`, [arg])) as number;
    return id === 0 ? null : new Locator(this, [{ kind: "held", id }]);
  }

  /** `fn(arg)` in the frame's main world, the result by value; a string is evaluated as an expression. */
  abstract evaluate<R>(fn: ((arg: any) => R) | string, arg?: unknown): Promise<R>;
  abstract evaluateHandle(fn: (arg: any) => unknown, arg?: unknown): Promise<HandleLike>;
  /** `declaration` is `function (injected, ...args)`, run in the frame with the vendored bundle first; the result by value. */
  abstract evaluateInjected(declaration: string, args: unknown[]): Promise<unknown>;
  /** As `evaluateInjected`, the result as a handle (a primitive comes back as a handle carrying its `value`). */
  abstract callInjected(declaration: string, args: unknown[]): Promise<HandleLike>;
  /** The iframe element hosting this frame, in the parent frame; null for the main frame and once the frame is gone. */
  abstract ownerElement(): Promise<ElementLike | null>;

  /** A new document committed: Playwright's frameCommittedNewDocumentNavigation. */
  committed(url: string, name: string, documentId: string): void {
    // Chrome commits an error page under the id of a navigation that failed, after that navigation's goto rejected and often
    // after the next one began. It is no answer to a navigation that waits now: taken for one, a goto begun since returned
    // before its own document was there (its waiter had no document yet), or was told another navigation interrupted it.
    const errorPage = this.#failed.delete(documentId);
    if (!errorPage) this.#failed.clear();
    this.#url = url;
    this.#name = name;
    this.documentId = documentId;
    if (this.pendingDocumentId === documentId) this.pendingDocumentId = undefined;
    this.lifecycle.clear();
    this.lifecycle.add("commit");
    for (const w of this.navigationWaiters.splice(0)) {
      if (w.sameDocument || (errorPage && w.documentId !== documentId)) {
        this.navigationWaiters.push(w);
        continue;
      }
      if (w.documentId === undefined || w.documentId === documentId) w.resolve();
      else w.reject(new Error(`Navigation is interrupted by another navigation to "${url}"`));
    }
    this.#fireLifecycle("commit");
    this.#navigated();
  }

  /** The document is being written again (setContent): its lifecycle starts over, the commit kept. */
  clearLifecycle(): void {
    this.lifecycle.clear();
    this.lifecycle.add("commit");
  }

  navigatedWithinDocument(url: string): void {
    this.#url = url;
    for (const w of this.navigationWaiters.splice(0)) {
      if (w.sameDocument) w.resolve();
      else this.navigationWaiters.push(w);
    }
    this.#navigated();
  }

  /** A lifecycle event of document `documentId`: `init` is a document written over this one (document.open), whose lifecycle starts over, in event order. */
  lifecycleEvent(documentId: string, state: "init" | "domcontentloaded" | "load"): void {
    if (documentId !== this.documentId) return;
    if (state === "init") this.clearLifecycle();
    else this.#fireLifecycle(state);
  }

  #fireLifecycle(state: Lifecycle): void {
    this.lifecycle.add(state);
    for (const w of this.lifecycleWaiters.splice(0)) {
      if (w.state === state) w.resolve();
      else this.lifecycleWaiters.push(w);
    }
    if (state === "load" && this === this.page.mainFrame()) this.page.loadFired();
  }

  /**
   * The pending navigation of this frame failed: the document request errored, a download began, a dialog cancelled it. A waiter
   * whose document is not known yet is rejected too, unless `exact`: a navigation the browser cancelled (one superseded by the next,
   * a mailto link) must not fail a goto still waiting for its navigate answer.
   */
  abortNavigation(error: string, documentId?: string, exact = false): void {
    if (documentId !== undefined) this.#failed.add(documentId);
    if (documentId !== undefined && this.pendingDocumentId === documentId) this.pendingDocumentId = undefined;
    for (const w of this.navigationWaiters.splice(0)) {
      if (!w.sameDocument && (documentId === undefined || w.documentId === documentId || (!exact && w.documentId === undefined))) w.reject(new Error(error));
      else this.navigationWaiters.push(w);
    }
    this.#navigated();
  }

  /** Calls `listener` at the frame's next navigation signal (a commit, a same-document navigation, an aborted navigation, its detach); returns the unsubscribe. */
  onNavigation(listener: () => void): () => void {
    this.#navigationListeners.add(listener);
    return () => this.#navigationListeners.delete(listener);
  }

  #navigated(): void {
    for (const listener of Array.from(this.#navigationListeners)) listener();
  }

  /** Resolves once `state` fired for the current document (`networkidle` is the page's). */
  waitForLoadState(state: LoadState): Promise<void> {
    if (state === "networkidle") return this.page.waitForNetworkIdle();
    if (this.lifecycle.has(state)) return Promise.resolve();
    if (this.detached) return Promise.reject(new Error("Frame was detached"));
    return new Promise((resolve, reject) => this.lifecycleWaiters.push({ state, resolve, reject }));
  }

  /** The driver's own state to drop when the frame goes (an execution context, a cached bundle). */
  protected detachHook(_error: Error): void {}

  /** The frame is gone (removed, swapped out of the process, or its page closed or crashed): everything waiting on it fails with `error`. */
  detach(error = new Error("Frame was detached")): void {
    this.detached = true;
    for (const child of Array.from(this.children)) child.detach(error);
    this.#parent?.children.delete(this);
    this.#parent = null;
    this.detachHook(error);
    for (const w of this.navigationWaiters.splice(0)) w.reject(error);
    for (const w of this.lifecycleWaiters.splice(0)) w.reject(error);
    this.#navigated();
  }
}

/** What `screenshot` asks the driver to capture, the clip already trimmed: `rect` in CSS pixels of the viewport, or of the document when `fullPage`. */
export interface Capture {
  format: "png" | "jpeg";
  quality: number | undefined;
  rect: Rect;
  fullPage: boolean;
  scale: "css" | "device";
  /** The viewport in CSS pixels (the window's when the context keeps its size). */
  viewport: { width: number; height: number };
}

/** One page: its frames, navigation, events, network-idle counter and barriers; the driver adds the protocol. */
export abstract class PageBase {
  readonly #context: ContextBase;
  abstract readonly network: NetworkLike;
  abstract readonly keyboard: KeyboardLike;
  abstract readonly mouse: MouseLike;
  readonly #frames = new Map<string, FrameBase>();
  #main: FrameBase | undefined;
  #closed = false;
  crashed = false;
  /** With `browser.newPage()`: the context that closes with the page. */
  ownedContext: ContextBase | undefined;
  readonly #handlers = new Map<string, Set<(payload: unknown) => void>>();
  readonly #inflight = new Set<string>();
  /** Called with the frame id of a download that began (the driver reports it); `navigate` implementations race it. */
  protected readonly downloadWaiters = new Set<(frameId: string) => void>();
  #idleTimer: NodeJS.Timeout | undefined;
  #networkIdle = false;
  #idleWaiters: { resolve(): void; reject(err: Error): void }[] = [];
  readonly #barriers = new Set<{ retain(): void; release(): void }>();

  constructor(context: ContextBase) {
    this.#context = context;
  }

  /** The emulated viewport in CSS pixels; null when the context keeps the window's size. */
  viewportSize(): { width: number; height: number } | null {
    const viewport = this.#context.options.viewport;
    return viewport === null ? null : { width: viewport?.width ?? 1280, height: viewport?.height ?? 720 };
  }

  context(): ContextBase {
    return this.#context;
  }

  mainFrame(): FrameBase {
    return this.#main as FrameBase;
  }

  frames(): FrameBase[] {
    return [...this.#frames.values()];
  }

  frame(id: string): FrameBase | undefined {
    return this.#frames.get(id);
  }

  /** A frame the driver saw attached; the first one is the main frame. */
  protected addFrame(frame: FrameBase): void {
    this.#frames.set(frame.id, frame);
    if (frame.parentFrame() === null && this.#main === undefined) this.#main = frame;
  }

  /** The frame is gone, with its children: detached, forgotten, its requests abandoned. */
  protected removeFrame(frame: FrameBase): void {
    for (const child of Array.from(frame.children)) this.removeFrame(child);
    frame.detach();
    this.#frames.delete(frame.id);
    this.network.abandonFrame(frame.id);
  }

  url(): string {
    return this.mainFrame().url();
  }

  locator(selector: string): Locator {
    return this.mainFrame().locator(selector);
  }

  getByRole(role: string, o?: { name?: string | RegExp; exact?: boolean }): Locator {
    return this.mainFrame().getByRole(role, o);
  }

  getByTestId(testId: string, attribute?: string): Locator {
    return this.mainFrame().getByTestId(testId, attribute);
  }

  getByLabel(text: string | RegExp, o?: { exact?: boolean }): Locator {
    return this.mainFrame().getByLabel(text, o);
  }

  getByPlaceholder(text: string | RegExp, o?: { exact?: boolean }): Locator {
    return this.mainFrame().getByPlaceholder(text, o);
  }

  getByText(text: string | RegExp, o?: { exact?: boolean }): Locator {
    return this.mainFrame().getByText(text, o);
  }

  getBySeen(seen: Seen, o?: { still?: number }): Locator {
    return this.mainFrame().getBySeen(seen, o);
  }

  getFrameBySeen(frame: SeenFrame): Locator {
    return this.mainFrame().getFrameBySeen(frame);
  }

  frameLocator(frame: string | SeenFrame): FrameLocator {
    return this.mainFrame().frameLocator(frame);
  }

  title(): Promise<string> {
    return this.mainFrame().evaluate(() => document.title);
  }

  evaluate<R>(fn: ((arg: any) => R) | string, arg?: unknown): Promise<R> {
    return this.mainFrame().evaluate(fn, arg);
  }

  evaluateHandle(fn: (arg: any) => unknown, arg?: unknown): Promise<HandleLike> {
    return this.mainFrame().evaluateHandle(fn, arg);
  }

  /** The driver's navigation of the main frame: resolves with the document's response once `waitUntil` is reached. */
  protected abstract navigate(api: string, url: string, waitUntil: LoadState): Promise<Response | null>;
  /** The driver's reload command; the commit and the load state are awaited here. */
  protected abstract requestReload(): Promise<void>;
  /** The driver's screenshot of `capture.rect`. */
  protected abstract capture(capture: Capture): Promise<Buffer>;
  /** One round trip after an input action, so a navigation it requested is known before the barrier is read (Playwright's inputActionEpilogue). */
  abstract flushInput(): Promise<void>;
  /** The driver's close of the page's target. */
  protected abstract closeTarget(): Promise<void>;
  /** Whether the browser connection is gone. */
  protected abstract get disconnected(): boolean;

  async goto(url: string, o: { waitUntil?: LoadState; timeout?: number } = {}): Promise<Response | null> {
    const target = this.#context.options.baseURL === undefined ? url : new URL(url, this.#context.options.baseURL).href;
    const waitUntil = o.waitUntil ?? "load";
    return withTimeout(this.navigate("page.goto", target, waitUntil), o.timeout ?? this.#context.navigationTimeout, "page.goto", () => [`navigating to "${target}", waiting until "${waitUntil}"`]);
  }

  async reload(o: { waitUntil?: LoadState; timeout?: number } = {}): Promise<Response | null> {
    const waitUntil = o.waitUntil ?? "load";
    const frame = this.mainFrame();
    const work = async (): Promise<Response | null> => {
      const committed = this.expectNavigation(frame, {});
      await this.requestReload().catch((err: Error) => {
        this.cancelNavigation(frame, committed);
        throw this.closedOr("page.reload", err);
      });
      await committed.promise.catch((err: Error) => {
        throw new Error(`page.reload: ${err.message}`, { cause: err });
      });
      await frame.waitForLoadState(waitUntil);
      return this.documentResponse(frame.documentId);
    };
    return withTimeout(work(), o.timeout ?? this.#context.navigationTimeout, "page.reload", () => [`waiting for navigation until "${waitUntil}"`]);
  }

  /** The response of the document request of navigation `documentId`, after its redirects; null for a document without one (about:blank, data:). */
  documentResponse(documentId: string): Promise<Response | null> {
    const request = this.network.document(documentId);
    return request === undefined ? Promise.resolve(null) : request.response();
  }

  protected expectNavigation(frame: FrameBase, o: { sameDocument?: boolean }): { waiter: NavigationWaiter; promise: Promise<void> } {
    const waiter = { sameDocument: o.sameDocument === true } as NavigationWaiter;
    const promise = new Promise<void>((resolve, reject) => {
      waiter.resolve = resolve;
      waiter.reject = reject;
    });
    promise.catch(() => undefined);
    frame.navigationWaiters.push(waiter);
    return { waiter, promise };
  }

  protected cancelNavigation(frame: FrameBase, nav: { waiter: NavigationWaiter }): void {
    const i = frame.navigationWaiters.indexOf(nav.waiter);
    if (i >= 0) frame.navigationWaiters.splice(i, 1);
  }

  /** A document request failed before it committed or became a download: the navigation waiting on it fails. */
  abortNavigation(frameId: string, error: string, documentId?: string, exact = false): void {
    this.#frames.get(frameId)?.abortNavigation(error, documentId, exact);
  }

  /** A download began in a frame of this page: whoever waits for one hears, the frame's navigation fails. */
  downloadBegan(frameId: string): void {
    for (const w of this.downloadWaiters) w(frameId);
    this.abortNavigation(frameId, "Download is starting");
  }

  /**
   * document.open/write/close, then the lifecycle event of the written document: both browsers run the lifecycle again for the
   * same document (`init` resets the frame's lifecycle in event order on Chrome; the clear here covers the moment before it
   * arrives), and its load waits for the frames and images the content brought (document.readyState does not: a written srcdoc
   * iframe is still loading when it says complete).
   */
  async setContent(html: string, o: { waitUntil?: LoadState; timeout?: number } = {}): Promise<void> {
    this.assertOpen("page.setContent");
    const waitUntil = o.waitUntil ?? "load";
    const frame = this.mainFrame();
    const work = async (): Promise<void> => {
      frame.clearLifecycle();
      await frame.evaluate((content: string) => {
        document.open();
        document.write(content);
        document.close();
      }, html);
      await frame.waitForLoadState(waitUntil);
    };
    await withTimeout(work(), o.timeout ?? this.#context.navigationTimeout, "page.setContent", () => [`setting frame content, waiting until "${waitUntil}"`]);
  }

  waitForLoadState(state: LoadState = "load", o: { timeout?: number } = {}): Promise<void> {
    this.assertOpen("page.waitForLoadState");
    return withTimeout(this.mainFrame().waitForLoadState(state), o.timeout ?? this.#context.navigationTimeout, "page.waitForLoadState", () => [`waiting for "${state}"`]);
  }

  waitForTimeout(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * A PNG (or JPEG) of the viewport, after the page's fonts; `fullPage` captures the document beyond the viewport; `clip` cuts a
   * rectangle of the viewport; `scale: "css"` asks for one image pixel per CSS pixel. The carets are left alone (Playwright's
   * hiding wrote styles into the page).
   */
  async screenshot(o: { fullPage?: boolean; type?: "png" | "jpeg"; quality?: number; scale?: "css" | "device"; caret?: "hide" | "initial"; timeout?: number; clip?: Rect; path?: string } = {}): Promise<Buffer> {
    this.assertOpen("page.screenshot");
    const work = async (): Promise<Buffer> => {
      const frame = this.mainFrame();
      await frame.evaluate(() => document.fonts.ready.then(() => undefined)).catch(() => undefined);
      const viewport = this.viewportSize() ?? (await frame.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })));
      const format = o.type ?? "png";
      let rect: Rect;
      const fullPage = o.fullPage === true;
      if (fullPage) {
        const size = await frame.evaluate(() => ({ width: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth, document.body.offsetWidth, document.documentElement.offsetWidth, document.body.clientWidth, document.documentElement.clientWidth), height: Math.max(document.body.scrollHeight, document.documentElement.scrollHeight, document.body.offsetHeight, document.documentElement.offsetHeight, document.body.clientHeight, document.documentElement.clientHeight) }));
        rect = { x: 0, y: 0, ...size };
      } else rect = o.clip === undefined ? { x: 0, y: 0, ...viewport } : trimClip(o.clip, viewport);
      const buffer = await this.capture({ format, quality: format === "jpeg" ? (o.quality ?? 80) : undefined, rect, fullPage, scale: o.scale ?? "device", viewport });
      if (o.path !== undefined) await writeFile(o.path, buffer);
      return buffer;
    };
    return withTimeout(work(), o.timeout ?? this.#context.timeout, "page.screenshot", () => ["taking page screenshot", "waiting for fonts to load..."]);
  }

  // The in-flight counter behind networkidle: 500 ms with nothing in flight, once the main document loaded; a new request arms it again. Playwright's networkidle is a once-per-document flag its timer may set before load; this one is re-earned after every quiet period, by design (the wait verb).
  requestStarted(id: string): void {
    this.#inflight.add(id);
    this.#networkIdle = false;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  requestFinished(id: string): void {
    if (!this.#inflight.delete(id)) return;
    if (this.#inflight.size === 0) this.#armIdle();
  }

  /** A new main document: only its own request stays in flight, and only live navigations are remembered: each frame's document, and the one a frame is on its way to. */
  documentCommitted(documentId: string): void {
    for (const id of this.#inflight) if (id !== documentId) this.#inflight.delete(id);
    this.network.prune(new Set([...this.#frames.values()].flatMap((f) => (f.pendingDocumentId === undefined ? [f.documentId] : [f.documentId, f.pendingDocumentId]))));
    this.#networkIdle = false;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    if (this.#inflight.size === 0) this.#armIdle();
  }

  loadFired(): void {
    if (this.#inflight.size === 0) this.#armIdle();
  }

  #armIdle(): void {
    if (this.#idleTimer !== undefined || !this.mainFrame().lifecycle.has("load")) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      this.#networkIdle = true;
      for (const w of this.#idleWaiters.splice(0)) w.resolve();
    }, 500);
    this.#idleTimer.unref();
  }

  waitForNetworkIdle(): Promise<void> {
    if (this.#networkIdle && this.mainFrame().lifecycle.has("load")) return Promise.resolve();
    if (this.#closed) return Promise.reject(closedError("page.waitForLoadState"));
    if (this.crashed) return Promise.reject(new Error("page.waitForLoadState: Target crashed"));
    return new Promise((resolve, reject) => this.#idleWaiters.push({ resolve, reject }));
  }

  on<E extends keyof PageEvents>(event: E, handler: Handler<E>): this {
    let set = this.#handlers.get(event);
    if (set === undefined) {
      set = new Set();
      this.#handlers.set(event, set);
    }
    set.add(handler as (payload: unknown) => void);
    return this;
  }

  off<E extends keyof PageEvents>(event: E, handler: Handler<E>): this {
    this.#handlers.get(event)?.delete(handler as (payload: unknown) => void);
    return this;
  }

  once<E extends keyof PageEvents>(event: E, handler: Handler<E>): this {
    const wrapped: Handler<E> = (payload) => {
      this.off(event, wrapped);
      handler(payload);
    };
    return this.on(event, wrapped);
  }

  emit<E extends keyof PageEvents>(event: E, payload: PageEvents[E]): void {
    for (const handler of Array.from(this.#handlers.get(event) ?? [])) {
      try {
        handler(payload);
      } catch (err) {
        // A listener's error is the caller's, not the protocol's: thrown on its own turn, as Node does for an I/O callback.
        setTimeout(() => {
          throw err;
        });
      }
    }
  }

  /** The main frame requested a navigation in this tab: every open barrier holds until the frame's next navigation signal. */
  protected navigationRequested(frame: FrameBase): void {
    if (frame !== this.mainFrame()) return;
    for (const barrier of this.#barriers) {
      barrier.retain();
      const off = frame.onNavigation(() => {
        off();
        barrier.release();
      });
    }
  }

  /** A barrier over the navigations the main frame requests from now until `wait()`; one per input action (Playwright's waitForSignalsCreatedBy). */
  navigationBarrier(): NavigationBarrier {
    let count = 1;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    const barrier = {
      retain: () => void count++,
      release: () => {
        if (--count === 0) resolve();
      },
    };
    this.#barriers.add(barrier);
    return {
      wait: () => {
        barrier.release();
        return promise;
      },
      dispose: () => void this.#barriers.delete(barrier),
    };
  }

  isClosed(): boolean {
    return this.#closed;
  }

  /** The target closed, then everything waiting on the page settled in the caller's own turn (a driver's close event must not do it first: a rejection across the command's round trip would sit unhandled). */
  async close(): Promise<void> {
    if (this.#closed) return;
    await this.closeTarget();
    this.didClose();
    if (this.ownedContext !== undefined) await this.ownedContext.close();
  }

  /** The target is gone: by `close()`, by the page itself (window.close) or with its context. Everything waiting on the page fails with the closed error. */
  didClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.settle(closedError("page"));
    this.#context.pageClosed(this);
    this.emit("close", this);
  }

  /** Nothing of the page answers any more: its waiters, its frames and its requests in flight end with `error`. */
  protected settle(error: Error): void {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    for (const w of this.#idleWaiters.splice(0)) w.reject(error);
    for (const f of this.#frames.values()) {
      f.detach(error);
      this.network.abandonFrame(f.id);
    }
  }

  protected assertOpen(api: string): void {
    if (this.#closed) throw closedError(api);
    if (this.crashed) throw new Error(`${api}: Target crashed`);
  }

  protected closedOr(api: string, err: Error): Error {
    return this.#closed || this.crashed || this.disconnected ? (this.crashed ? new Error(`${api}: Target crashed`) : closedError(api)) : err;
  }
}

/** A browser context: its options, timeouts and pages; the driver adds cookies, init scripts and the pages themselves. */
export abstract class ContextBase {
  readonly options: ContextOptions;
  timeout = DEFAULT_TIMEOUT;
  navigationTimeout = DEFAULT_TIMEOUT;
  protected readonly openPages: PageBase[] = [];
  protected closed = false;
  readonly #pageHandlers = new Set<(page: PageBase) => void>();

  constructor(options: ContextOptions) {
    this.options = options;
  }

  abstract newPage(): Promise<PageBase>;
  /** A script every new document of every page runs before its own: a function with a JSON argument, source text, or `{ content }`. */
  abstract addInitScript(script: string | { content?: string } | ((arg: any) => unknown), arg?: unknown): Promise<void>;
  abstract addCookies(cookies: CookieParam[]): Promise<void>;
  /** The context's cookies, those that would be sent to `urls` when given. */
  abstract cookies(urls?: string | string[]): Promise<Cookie[]>;
  abstract close(): Promise<void>;

  /** The source an init script turns into. */
  protected static initScriptSource(script: string | { content?: string } | ((arg: any) => unknown), arg?: unknown): string {
    return typeof script === "function" ? `(${script.toString()})(${JSON.stringify(arg)})` : typeof script === "string" ? script : (script.content ?? "");
  }

  pages(): PageBase[] {
    return [...this.openPages];
  }

  /** A page the driver made: listed and announced. */
  protected pageOpened(page: PageBase): void {
    this.openPages.push(page);
    for (const handler of this.#pageHandlers) handler(page);
  }

  pageClosed(page: PageBase): void {
    const i = this.openPages.indexOf(page);
    if (i >= 0) this.openPages.splice(i, 1);
  }

  on(event: "page", handler: (page: PageBase) => void): this {
    if (event === "page") this.#pageHandlers.add(handler);
    return this;
  }

  off(event: "page", handler: (page: PageBase) => void): this {
    if (event === "page") this.#pageHandlers.delete(handler);
    return this;
  }

  /** The cookies and the localStorage of the open pages' origins. ponytail: Playwright visits every origin it saw; here only the pages still open answer. */
  async storageState(): Promise<{ cookies: Cookie[]; origins: { origin: string; localStorage: { name: string; value: string }[] }[] }> {
    const cookies = await this.cookies();
    const origins = new Map<string, { name: string; value: string }[]>();
    for (const page of this.openPages) {
      if (!/^https?:/.test(page.url())) continue;
      const origin = new URL(page.url()).origin;
      if (origins.has(origin)) continue;
      const items = await page.evaluate(() => Object.entries(localStorage).map(([name, value]) => ({ name, value }))).catch((): { name: string; value: string }[] => []);
      if (items.length > 0) origins.set(origin, items);
    }
    return { cookies, origins: [...origins].map(([origin, localStorage]) => ({ origin, localStorage })) };
  }

  setDefaultTimeout(ms: number): void {
    this.timeout = ms;
  }

  setDefaultNavigationTimeout(ms: number): void {
    this.navigationTimeout = ms;
  }
}
