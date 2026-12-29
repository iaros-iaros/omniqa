/**
 * The browser surface @omniqa/web drives, as structural types: what the driver's Page, Frame, Locator, BrowserContext, Browser,
 * Request and Response implement (the proof at the end checks every member exists with the return type, at build time;
 * parameters are bivariant, so it does not pin their types). They were the seam of the Playwright adapter, which is gone, and
 * stay as the engine's contract and the fixtures' public types. What the types cannot say and the engine relies on:
 * click, fill, press, check, uncheck, selectOption and setInputFiles wait for the element to be actionable (count and
 * getAttribute do not); setDefaultTimeout bounds every locator action and navigation of the context; `seen` answers what
 * @omniqa/core's `Seen` says of an element, and `getBySeen` finds exactly one element or none.
 */
import type { Seen, SeenFrame } from "@omniqa/core";
import type { Browser as CdpBrowser, BrowserContext as CdpContext, ConsoleMessage as CdpConsoleMessage, ContextOptions, Cookie, FirefoxBrowser, FirefoxContext, FirefoxFrame, FirefoxJSHandle, FirefoxPage, Frame as CdpFrame, FrameLocator as CdpFrameLocator, JSHandle as CdpJSHandle, Locator as CdpLocator, Page as CdpPage, Request as CdpRequest, Response as CdpResponse, StorageState } from "@omniqa/browser";

export interface JSHandleLike {
  evaluate<R>(fn: (element: any, arg: any) => R, arg?: unknown): Promise<R>;
  asElement(): ElementHandleLike | null;
  dispose(): Promise<void>;
}

export interface ElementHandleLike extends JSHandleLike {
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  contentFrame(): Promise<FrameLike | null>;
}

/**
 * What a page, a frame, a frame locator and a locator all offer. The engine finds an element by what a user sees of it
 * (`getBySeen`, and a frame on the way by `getFrameBySeen` and `frameLocator`); the six other ways are what an earlier version
 * recorded, and what a person writes in a hook or a fixture.
 */
export interface QueryRoot {
  /** `still`: of a description by a place, what stands there only once the locator has found the same element there for that many ms on end. */
  getBySeen(seen: Seen, options?: { still?: number }): LocatorLike;
  getFrameBySeen(frame: SeenFrame): LocatorLike;
  locator(selector: string): LocatorLike;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): LocatorLike;
  getByTestId(testId: string): LocatorLike;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): LocatorLike;
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): LocatorLike;
  getByText(text: string | RegExp, options?: { exact?: boolean }): LocatorLike;
  frameLocator(frame: string | SeenFrame): FrameLocatorLike;
}

/** `before` runs once the element is there and takes the action, right before the action, and again where it is tried again: with the very element the action is then done on. */
interface ActionOptions {
  timeout?: number;
  before?: (element: ElementHandleLike) => Promise<unknown>;
}

export interface LocatorLike extends QueryRoot {
  first(): LocatorLike;
  nth(index: number): LocatorLike;
  count(): Promise<number>;
  /** Whether the one element is visible; false when none matches, no waiting. */
  isVisible(): Promise<boolean>;
  allInnerTexts(): Promise<string[]>;
  /** What is kept of the one element (a `Seen`); null for one that is no control a user sees, and with `by` (its place, counted from its list's start or from its end) for one in no list. `around`: of the control around an element that is none itself, and null where what would be kept does not find it. `step`: the words of the step that acts on it, which say what texts around one of several alike are kept with it. */
  seen(options?: { by?: "place" | "end"; around?: boolean; step?: string | undefined; timeout?: number }): Promise<object | null>;
  /** What is kept of the one iframe; null for one the page does not show. */
  seenFrame(options?: { timeout?: number }): Promise<SeenFrame | null>;
  /** Why the locator finds no one element now, in words; null where it finds one. Not waited for. */
  missing(): Promise<string | null>;
  boundingBox(options?: { timeout?: number }): Promise<{ x: number; y: number; width: number; height: number } | null>;
  waitFor(options?: { state?: "attached" | "detached" | "visible" | "hidden"; timeout?: number }): Promise<void>;
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null>;
  evaluate<R>(fn: (element: any, arg: any) => R, arg?: unknown, options?: { timeout?: number }): Promise<R>;
  evaluateHandle(fn: (element: any, arg: any) => unknown, arg?: unknown): Promise<JSHandleLike>;
  click(options?: ActionOptions): Promise<void>;
  fill(value: string, options?: ActionOptions): Promise<void>;
  clear(options?: { timeout?: number }): Promise<void>;
  press(key: string, options?: ActionOptions): Promise<void>;
  /** `waitAfter`: a page that the tick leads to is waited for, as a click's is. */
  check(options?: ActionOptions & { waitAfter?: boolean }): Promise<void>;
  uncheck(options?: ActionOptions & { waitAfter?: boolean }): Promise<void>;
  isChecked(options?: { timeout?: number }): Promise<boolean>;
  selectOption(values: string | { label?: string; value?: string }, options?: ActionOptions): Promise<string[]>;
  setInputFiles(files: string | string[], options?: ActionOptions): Promise<void>;
}

export type FrameLocatorLike = QueryRoot;

export interface FrameLike extends QueryRoot {
  /** The document the frame shows: another one after every navigation that brought a page. */
  readonly documentId: string;
  evaluate<R>(fn: (arg: any) => R, arg?: unknown): Promise<R>;
  evaluateHandle(fn: (arg: any) => unknown, arg?: unknown): Promise<JSHandleLike>;
  /** A locator on the very element `fn(arg)` answers in the frame now, for as long as its document lasts; null where it answers none. */
  held(fn: (arg: any) => Element | null | undefined, arg?: unknown): Promise<LocatorLike | null>;
  url(): string;
}

export interface RequestLike {
  url(): string;
  method(): string;
  resourceType(): string;
  /** It asks for a document a frame is going to: a link followed, a form the browser sends. */
  isNavigationRequest(): boolean;
  headers(): Record<string, string>;
  allHeaders(): Promise<Record<string, string>>;
  timing(): { startTime: number; responseEnd: number };
  sizes(): Promise<{ requestBodySize: number; responseBodySize: number }>;
  response(): Promise<ResponseLike | null>;
  failure(): { errorText: string } | null;
}

export interface ResponseLike {
  status(): number;
  ok(): boolean;
  url(): string;
  headers(): Record<string, string>;
  allHeaders(): Promise<Record<string, string>>;
  text(): Promise<string>;
  json(): Promise<unknown>;
  request(): RequestLike;
}

export interface ConsoleMessageLike {
  type(): string;
  text(): string;
}

export interface PageEvents {
  console: ConsoleMessageLike;
  pageerror: Error;
  request: RequestLike;
  response: ResponseLike;
  requestfailed: RequestLike;
  requestfinished: RequestLike;
}

type LoadState = "load" | "domcontentloaded" | "networkidle";

export interface PageLike extends QueryRoot {
  goto(url: string, options?: { waitUntil?: LoadState | "commit"; timeout?: number }): Promise<ResponseLike | null>;
  setContent(html: string, options?: { waitUntil?: LoadState | "commit"; timeout?: number }): Promise<void>;
  reload(options?: { waitUntil?: LoadState | "commit"; timeout?: number }): Promise<ResponseLike | null>;
  url(): string;
  title(): Promise<string>;
  evaluate<R>(fn: (arg: any) => R, arg?: unknown): Promise<R>;
  evaluate<R>(expression: string): Promise<R>;
  waitForLoadState(state?: LoadState, options?: { timeout?: number }): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  screenshot(options?: { fullPage?: boolean; type?: "png" | "jpeg"; quality?: number; scale?: "css" | "device"; caret?: "hide" | "initial"; timeout?: number; clip?: { x: number; y: number; width: number; height: number }; path?: string }): Promise<Buffer>;
  mainFrame(): FrameLike;
  /** Every frame of the page: the main one and each iframe's, of the page's own site or of another. */
  frames(): FrameLike[];
  context(): ContextLike;
  close(): Promise<void>;
  mouse: { move(x: number, y: number): Promise<void>; wheel(deltaX: number, deltaY: number): Promise<void> };
  keyboard: { press(key: string): Promise<void> };
  on<E extends keyof PageEvents>(event: E, handler: (payload: PageEvents[E]) => void): unknown;
  off<E extends keyof PageEvents>(event: E, handler: (payload: PageEvents[E]) => void): unknown;
}

export interface ContextLike {
  newPage(): Promise<PageLike>;
  pages(): PageLike[];
  close(): Promise<void>;
  addCookies(cookies: { name: string; value: string; domain?: string; path?: string; url?: string }[]): Promise<void>;
  addInitScript(script: string | { content?: string } | ((arg: any) => unknown), arg?: unknown): Promise<unknown>;
  setDefaultTimeout(ms: number): void;
  setDefaultNavigationTimeout(ms: number): void;
  cookies(urls?: string | string[]): Promise<Cookie[]>;
  storageState(): Promise<StorageState>;
  on(event: "page", handler: (page: PageLike) => void): unknown;
}

export interface BrowserLike {
  newContext(options?: ContextOptions): Promise<ContextLike>;
  newPage(options?: ContextOptions): Promise<PageLike>;
  close(): Promise<void>;
}

export type { ContextOptions };

// Build-time proof that the driver's objects fit: a member the engine uses that a Like type lacks, or whose return type differs, fails here, not in a user's run.
type Fits<Actual extends Expected, Expected> = Actual;
export type CdpFits = [Fits<CdpPage, PageLike>, Fits<CdpFrame, FrameLike>, Fits<CdpLocator, LocatorLike>, Fits<CdpFrameLocator, FrameLocatorLike>, Fits<CdpContext, ContextLike>, Fits<CdpBrowser, BrowserLike>, Fits<CdpRequest, RequestLike>, Fits<CdpResponse, ResponseLike>, Fits<CdpConsoleMessage, ConsoleMessageLike>, Fits<CdpJSHandle, JSHandleLike>];
// The Firefox driver (WebDriver BiDi) fits the same surface; the locator, the requests and the responses are the shared classes.
export type BidiFits = [Fits<FirefoxPage, PageLike>, Fits<FirefoxFrame, FrameLike>, Fits<FirefoxContext, ContextLike>, Fits<FirefoxBrowser, BrowserLike>, Fits<FirefoxJSHandle, JSHandleLike>];
