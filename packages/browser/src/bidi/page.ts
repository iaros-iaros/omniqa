import { ProtocolError } from "../connection.ts";
import { closedError, withTimeout } from "../errors.ts";
import { injectedSource } from "../injected.ts";
import { describeKey, splitKeyChord, type Button, type Modifier } from "../input.ts";
import { ContextBase, FrameBase, PageBase, filterCookies, isFor, type Capture, type ContextOptions, type Cookie, type CookieParam, type ElementLike, type HandleLike, type KeyboardLike, type LoadState, type MouseLike, type Point, type Rect } from "../model.ts";
import type { Response } from "../network.ts";
import { getBidiKeyValue } from "../vendor/bidiKeyboard.ts";
import type { BidiConnection } from "./connection.ts";
import { startFirefox, type FirefoxLaunchOptions, type LaunchedFirefox } from "./launch.ts";
import { NetworkManager, type BeforeRequestSent, type FetchError, type ResponseStarted } from "./network.ts";
import { deserialize, exceptionToError, serialize, type EvaluateResult, type RemoteValue } from "./values.ts";

// The Firefox driver: the page model over WebDriver BiDi, a port of Playwright 1.64.1's bidiBrowser.ts, bidiPage.ts,
// bidiExecutionContext.ts and bidiInput.ts (packages/playwright-core/src/server/bidi, Apache-2.0, Copyright (c) Microsoft
// Corporation; see NOTICE) onto model.ts: a user context per BrowserContext, a browsing context per page and per iframe, realms
// for evaluation with the vendored bundle cached per realm, input.performActions for the keyboard and the mouse.

const EVALUATE_FAILED = "Execution context was destroyed, most likely because of a navigation.";

/** What a script command could not do, in the words the retry loops read (errors.ts): a realm or a node gone with its navigation. */
function rewrite(err: unknown): never {
  if (err instanceof ProtocolError) {
    if (/no such frame|no such realm|Realm with id|no such handle|no such script/.test(err.message)) throw new Error(EVALUATE_FAILED);
    if (/no such node|unknown node|stale element|not attached/.test(err.message)) throw new Error("Node is detached from document");
    if (/too much recursion|stack limit exceeded/.test(err.message)) throw new Error("Cannot serialize result: object reference chain is too long.");
  }
  throw err;
}

/**
 * A data: address Firefox lets no page send its own tab to: every type but an image (SVG is none), a PDF and JSON.
 * ponytail: Firefox's rule (AllowTopLevelNavigationToDataURI), kept here by hand and held by a test on the pinned Firefox; the
 * upgrade is a navigationFailed event for the navigation it refused, which 159 does not send.
 */
function refusedDataUrl(url: string): boolean {
  const type = /^data:([^;,]*)/i.exec(url)?.[1]?.trim().toLowerCase();
  return type !== undefined && !(type.startsWith("image/") && type !== "image/svg+xml") && !["application/pdf", "application/json", "text/json"].includes(type);
}

/** Firefox's reason behind a refused navigate command: `browsingContext.navigate: unknown error: Error: NS_ERROR_CONNECTION_REFUSED` becomes `NS_ERROR_CONNECTION_REFUSED`. */
const reason = (err: Error): string => err.message.replace(/^browsingContext\.\w+: /, "").replace(/^unknown error: /, "").replace(/^Error: /, "");

/** Playwright's rendering of a console argument (bidiExecutionContext.ts renderPreview): strings bare, objects and arrays from their entries, the rest by kind. */
function preview(remote: RemoteValue, nested = false): string {
  switch (remote.type) {
    case "undefined":
    case "null":
      return remote.type;
    case "number":
    case "boolean":
    case "string":
      return String(remote.value);
    case "bigint":
      return `${remote.value}n`;
    case "date":
      return String(new Date(remote.value as string));
    case "regexp": {
      const { pattern, flags } = remote.value as { pattern: string; flags?: string };
      return String(new RegExp(pattern, flags));
    }
    case "node":
      return (remote.value as { localName?: string } | undefined)?.localName ?? "Node";
    case "object": {
      if (nested) return "Object";
      const entries = (remote.value as [string | RemoteValue, RemoteValue][] | undefined) ?? [];
      return `{${entries.filter(([name]) => typeof name === "string").map(([name, value]) => `${name as string}: ${preview(value, true)}`).join(", ")}}`;
    }
    case "array":
    case "htmlcollection":
    case "nodelist": {
      const items = remote.value as RemoteValue[] | undefined;
      if (nested || items === undefined) return items === undefined ? "Array" : `Array(${items.length})`;
      return `[${items.map((v) => preview(v, true)).join(", ")}]`;
    }
    case "map":
    case "set":
      return remote.value === undefined ? (remote.type === "map" ? "Map" : "Set") : `${remote.type === "map" ? "Map" : "Set"}(${(remote.value as unknown[]).length})`;
    case "function":
      return "Function";
    case "window":
      return "Window";
    default:
      return remote.type.charAt(0).toUpperCase() + remote.type.slice(1);
  }
}

/** The target of a script command: a realm (a handle lives in one) or a browsing context (its current realm; a node's sharedId is good in any realm of its document). */
type Target = { realm: string } | { context: string };

/** A JavaScript value kept in the page: a non-node object by its handle in its realm, a node by its sharedId in its frame. */
export class JSHandle implements HandleLike {
  readonly frame: Frame;
  readonly remote: RemoteValue;
  readonly realm: string;
  #disposed = false;

  constructor(frame: Frame, remote: RemoteValue, realm: string) {
    this.frame = frame;
    this.remote = remote;
    this.realm = realm;
  }

  get value(): unknown {
    return deserialize(this.remote);
  }

  asElement(): ElementHandle | null {
    return null;
  }

  async evaluate<R>(fn: (value: any, arg: any) => R, arg?: unknown): Promise<R> {
    return deserialize((await this.frame.page.callFunction(this.frame, `function (arg) { return (${fn.toString()})(this, arg); }`, [serialize(arg)], this.reference(), this.target(), false)).result) as R;
  }

  async evaluateHandle(fn: (value: any, arg: any) => unknown, arg?: unknown): Promise<JSHandle> {
    const { result, realm } = await this.frame.page.callFunction(this.frame, `function (arg) { return (${fn.toString()})(this, arg); }`, [serialize(arg)], this.reference(), this.target(), true);
    return createHandle(this.frame, result, realm);
  }

  async dispose(): Promise<void> {
    if (this.#disposed || this.remote.handle === undefined) return;
    this.#disposed = true;
    await this.frame.page.session.send("script.disown", { target: { realm: this.realm }, handles: [this.remote.handle] }).catch(() => undefined);
  }

  /** How the page refers to this value in a call: a node by sharedId, anything else by handle. */
  reference(): { sharedId: string } | { handle: string } {
    if (this.#disposed) throw new Error("JSHandle is disposed");
    if (this.remote.sharedId !== undefined) return { sharedId: this.remote.sharedId };
    if (this.remote.handle === undefined) throw new Error("JSHandle is a primitive value");
    return { handle: this.remote.handle };
  }

  target(): Target {
    return this.remote.sharedId !== undefined ? { context: this.frame.id } : { realm: this.realm };
  }
}

export class ElementHandle extends JSHandle implements ElementLike {
  override asElement(): ElementHandle {
    return this;
  }

  async evaluateInjected(declaration: string, args: unknown[]): Promise<unknown> {
    return this.frame.injectedCall(declaration, args, this.reference(), false).then(({ result }) => deserialize(result));
  }

  async callInjected(declaration: string, args: unknown[]): Promise<JSHandle> {
    const { result, realm } = await this.frame.injectedCall(declaration, args, this.reference(), true);
    return createHandle(this.frame, result, realm);
  }

  /**
   * The border box from getBoundingClientRect, moved into the main frame's viewport by the frame's offset.
   * ponytail: the viewport is the screen here, since nothing moves a screen over a page on a desktop Firefox (no phone is emulated on
   * it); take visualViewport's offsetLeft and offsetTop off this and off `contentQuads` if one ever is.
   */
  async boundingBox(): Promise<Rect | null> {
    const box = await this.evaluate((el: Element) => {
      if (!(el instanceof Element) || el.getClientRects().length === 0) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    if (box === null) return null;
    const offset = await this.frame.offset();
    return offset === null ? null : { ...box, x: box.x + offset.x, y: box.y + offset.y };
  }

  /** The frame an iframe element hosts: its contentWindow's browsing context, which every iframe has on BiDi. */
  async contentFrame(): Promise<Frame | null> {
    const { result } = await this.frame.page.callFunction(this.frame, "function () { return this.contentWindow; }", [], this.reference(), this.target(), false);
    return result.type === "window" ? (this.frame.page.frame((result.value as { context: string }).context) ?? null) : null;
  }

  /** In the page: an element not in the viewport is centred (what DOM.scrollIntoViewIfNeeded does on Chrome), an alignment given is applied as is. */
  async scrollIntoViewIfNeeded(options?: ScrollIntoViewOptions): Promise<"done" | string> {
    try {
      const result = await this.evaluate((el: Element, o: ScrollIntoViewOptions | null) => {
        if (!el.isConnected) return "error:notconnected";
        if (el.getClientRects().length === 0) return "error:notvisible";
        if (o !== null) el.scrollIntoView({ ...o, behavior: "instant" });
        else {
          const r = el.getBoundingClientRect();
          if (r.top < 0 || r.left < 0 || r.bottom > window.innerHeight || r.right > window.innerWidth) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        }
        return "done";
      }, options ?? null);
      return result === "error:notconnected" ? "element is not attached to the DOM" : result === "error:notvisible" ? "element is not visible" : "done";
    } catch (err) {
      if ((err as Error).message === "Node is detached from document") return "element is not attached to the DOM";
      throw err;
    }
  }

  async contentQuads(): Promise<Point[][] | null> {
    const quads = await this.evaluate((el: Element) => (el.isConnected ? [...el.getClientRects()].map((r) => [{ x: r.left, y: r.top }, { x: r.right, y: r.top }, { x: r.right, y: r.bottom }, { x: r.left, y: r.bottom }]) : null));
    if (quads === null) return null;
    const offset = await this.frame.offset();
    return offset === null ? null : quads.map((q) => q.map((p) => ({ x: p.x + offset.x, y: p.y + offset.y })));
  }

  async setInputFiles(files: string[]): Promise<void> {
    await this.frame.page.session.send("input.setFiles", { context: this.frame.id, element: this.reference(), files });
  }
}

export function createHandle(frame: Frame, remote: RemoteValue, realm: string): JSHandle {
  return remote.type === "node" ? new ElementHandle(frame, remote, realm) : new JSHandle(frame, remote, realm);
}

/** One browsing context of the page (the tab, or an iframe): what evaluates in its current realm. */
export class Frame extends FrameBase {
  declare readonly page: Page;
  /** The vendored bundle in the frame's current realm, evaluated once per realm. */
  #injected: Promise<{ realm: string; handle: string }> | undefined;
  #injectedRealm: string | undefined;
  /** The script calls in flight in this frame's document, each by how it is told that the document left. */
  readonly #calls = new Set<(err: Error) => void>();

  /**
   * `call`, a script command of this frame, or the retry loops' words once the frame's document left under it. Firefox answers no
   * call whose realm a navigation took (a promise of the page's that the call awaits stays pending for good), where Chrome
   * answers each: a locator's wait on a page that moved on stood until its timeout, and an evaluation without one for good.
   */
  untilNavigation<T>(call: Promise<T>): Promise<T> {
    let leave!: (err: Error) => void;
    const left = new Promise<never>((_, reject) => (leave = reject));
    this.#calls.add(leave);
    return Promise.race([call, left]).finally(() => this.#calls.delete(leave));
  }

  /** A new document committed in this frame: the calls in flight in the one before are over. */
  documentLeft(): void {
    for (const leave of this.#calls) leave(new Error(EVALUATE_FAILED));
  }

  /** A closed page or a detached frame answers nothing more, even where Firefox still holds the context for a moment. */
  #attached(): void {
    if (this.page.isClosed()) throw closedError("page.evaluate");
    if (this.detached) throw new Error("Frame was detached");
  }

  async evaluate<R>(fn: ((arg: any) => R) | string, arg?: unknown): Promise<R> {
    this.#attached();
    if (typeof fn === "string") {
      const r = await this.untilNavigation(this.page.send<EvaluateResult>("page.evaluate", "script.evaluate", { expression: fn, target: { context: this.id }, awaitPromise: true, userActivation: true, serializationOptions: { maxObjectDepth: 50 } }));
      if (r.type === "exception") throw exceptionToError(r.exceptionDetails);
      return deserialize(r.result) as R;
    }
    return deserialize((await this.page.callFunction(this, `function (arg) { return (${fn.toString()})(arg); }`, [serialize(arg)], undefined, { context: this.id }, false)).result) as R;
  }

  async evaluateHandle(fn: (arg: any) => unknown, arg?: unknown): Promise<JSHandle> {
    this.#attached();
    const { result, realm } = await this.page.callFunction(this, `function (arg) { return (${fn.toString()})(arg); }`, [serialize(arg)], undefined, { context: this.id }, true);
    return createHandle(this, result, realm);
  }

  async evaluateInjected(declaration: string, args: unknown[]): Promise<unknown> {
    return deserialize((await this.injectedCall(declaration, args, undefined, false)).result);
  }

  async callInjected(declaration: string, args: unknown[]): Promise<JSHandle> {
    const { result, realm } = await this.injectedCall(declaration, args, undefined, true);
    return createHandle(this, result, realm);
  }

  /** `declaration` with the bundle first and `args` after, on `thisValue` when given, in the realm the bundle lives in. */
  async injectedCall(declaration: string, args: unknown[], thisValue: { sharedId: string } | { handle: string } | undefined, asHandle: boolean): Promise<{ result: RemoteValue; realm: string }> {
    const { realm, handle } = await this.injected();
    try {
      return await this.page.callFunction(this, declaration, [{ handle }, ...args.map(serialize)], thisValue, { realm }, asHandle);
    } catch (err) {
      // The bundle's realm is gone and nothing dropped its handle: the realm's end was heard while the bundle was still being
      // evaluated in it, before the realm had a name here (a page that navigates as it loads). Kept, every later call on
      // this document would ask the dead realm until its timeout. The next call evaluates the bundle in the realm of now.
      if (err instanceof Error && err.message === EVALUATE_FAILED && this.#injectedRealm === realm) {
        this.#injected = undefined;
        this.#injectedRealm = undefined;
      }
      throw err;
    }
  }

  /** The bundle's handle in the frame's current realm; a new realm (a navigation) gets it evaluated again. ponytail: the main world, as on Chrome; a sandbox (`target.sandbox`) if a product's scripts ever clash with it. */
  injected(): Promise<{ realm: string; handle: string }> {
    if (this.page.isClosed()) return Promise.reject(new Error("page.evaluate: Target page, context or browser has been closed"));
    if (this.detached) return Promise.reject(new Error("Frame was detached"));
    if (this.#injected === undefined) {
      this.#injected = this.page
        .send<EvaluateResult>("page.evaluate", "script.evaluate", { expression: injectedSource(), target: { context: this.id }, awaitPromise: true, resultOwnership: "root", serializationOptions: { maxObjectDepth: 0 } })
        .then((r) => {
          if (r.type === "exception") throw exceptionToError(r.exceptionDetails);
          this.#injectedRealm = r.realm;
          return { realm: r.realm, handle: r.result.handle as string };
        });
      this.#injected.catch(() => {
        this.#injected = undefined;
      });
    }
    return this.#injected;
  }

  realmDestroyed(realm: string): void {
    if (this.#injectedRealm !== realm) return;
    this.#injected = undefined;
    this.#injectedRealm = undefined;
  }

  /** The iframe element hosting this frame, located in the parent context by this context's id. */
  async ownerElement(): Promise<ElementHandle | null> {
    const parent = this.parentFrame() as Frame | null;
    if (parent === null) return null;
    try {
      const { nodes } = await this.page.session.send<{ nodes: RemoteValue[] }>("browsingContext.locateNodes", { context: parent.id, locator: { type: "context", value: { context: this.id } } });
      const node = nodes[0];
      return node === undefined ? null : new ElementHandle(parent, node, "");
    } catch (err) {
      if (err instanceof ProtocolError) return null;
      throw err;
    }
  }

  /** The frame's position in the main frame's viewport, in CSS pixels: the owner's content box in the parent, up the chain; null once a frame on the way is gone. */
  async offset(): Promise<Point | null> {
    const parent = this.parentFrame() as Frame | null;
    if (parent === null) return { x: 0, y: 0 };
    const owner = await this.ownerElement();
    if (owner === null) return null;
    let box: { x: number; y: number };
    try {
      // The content box: the border (clientLeft/Top) and the padding, as Playwright's describeIFrameStyle adds them.
      box = await owner.evaluate((el: HTMLIFrameElement) => {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return { x: r.x + el.clientLeft + parseFloat(style.paddingLeft), y: r.y + el.clientTop + parseFloat(style.paddingTop) };
      });
    } finally {
      await owner.dispose();
    }
    const above = await parent.offset();
    return above === null ? null : { x: box.x + above.x, y: box.y + above.y };
  }

  protected override detachHook(): void {
    this.#injected = undefined;
    this.#injectedRealm = undefined;
  }
}

const MODIFIERS: Modifier[] = ["Alt", "Control", "Meta", "Shift"];

/**
 * Whether the page holds a frame with a document of another origin (one with an address of the web: about:blank and srcdoc
 * are their parent's). Such a frame may live in another process, and actions sent to the top context reach every frame of
 * the page's own process and none of another: there they go to the frame's own context, in its own viewport's points
 * (measured on Firefox 159, 2026-11-19). A page without one is sent its input as it always was.
 */
function holdsForeignFrame(page: Page): boolean {
  const main = page.mainFrame();
  const origin = URL.parse(main.url())?.origin;
  return page.frames().some((f) => {
    const url = f === main ? null : URL.parse(f.url());
    return url !== null && url.protocol.startsWith("http") && url.origin !== origin;
  });
}

/** Where input for a point of the top viewport goes: the browsing context it is in, and how far that context's viewport is from the top one's. */
interface Reach {
  context: string;
  dx: number;
  dy: number;
}

/** The frame a point of the top viewport lies in, through the iframes there, to any depth. */
async function reachOf(page: Page, x: number, y: number): Promise<Reach> {
  let reach: Reach = { context: page.id, dx: 0, dy: 0 };
  if (!holdsForeignFrame(page)) return reach;
  let frame = page.mainFrame() as Frame;
  for (;;) {
    const host = (
      await frame.evaluateHandle(({ x: px, y: py }) => {
        const el = document.elementFromPoint(px, py);
        return el instanceof HTMLIFrameElement || el instanceof HTMLFrameElement ? el : null;
      }, { x: x - reach.dx, y: y - reach.dy })
    ).asElement() as ElementHandle | null;
    if (host === null) return reach;
    const inner = await host.contentFrame().finally(() => host.dispose());
    const offset = (await inner?.offset()) ?? null;
    if (inner === null || offset === null) return reach;
    frame = inner;
    reach = { context: inner.id, dx: offset.x, dy: offset.y };
  }
}

/** The keyboard as input.performActions key actions on the page's context; modifiers held across calls by the source id. */
export class Keyboard implements KeyboardLike {
  readonly #page: Page;
  readonly #pressedModifiers = new Set<Modifier>();

  constructor(page: Page) {
    this.#page = page;
  }

  modifiers(): Set<Modifier> {
    return this.#pressedModifiers;
  }

  async down(key: string): Promise<void> {
    const d = describeKey(key, this.#pressedModifiers.has("Shift"));
    if ((MODIFIERS as string[]).includes(d.key)) this.#pressedModifiers.add(d.key as Modifier);
    await this.#actions([{ type: "keyDown", value: getBidiKeyValue(d.key) }]);
  }

  async up(key: string): Promise<void> {
    const d = describeKey(key, this.#pressedModifiers.has("Shift"));
    if ((MODIFIERS as string[]).includes(d.key)) this.#pressedModifiers.delete(d.key as Modifier);
    await this.#actions([{ type: "keyUp", value: getBidiKeyValue(d.key) }]);
  }

  /**
   * Text as typed: a key down and up per code point, each with its own beforeinput and input event (Firefox has no insertText
   * command; its execCommand fires no beforeinput, which a controlled input may listen to). A line break is the exception:
   * typed, it is Enter, which submits a one-line input where Chrome's insertText submits nothing. The focused document inserts
   * it instead (an input event and no beforeinput for that one character).
   */
  async insertText(text: string): Promise<void> {
    // A carriage return with its line feed is one line break (typed into an editable element it was a space and a break).
    for (const part of text.replace(/\r\n?/g, "\n").split(/(\n+)/)) {
      if (part === "") continue;
      if (!part.includes("\n")) {
        await this.#actions([...part].flatMap((ch) => [{ type: "keyDown", value: getBidiKeyValue(ch) }, { type: "keyUp", value: getBidiKeyValue(ch) }]));
        continue;
      }
      await (await this.#focused()).evaluate((breaks) => document.execCommand("insertText", false, breaks), part);
    }
  }

  /** The frame whose document has the focus: through the iframes that hold it. */
  async #focused(): Promise<FrameBase> {
    let frame: FrameBase = this.#page.mainFrame();
    for (;;) {
      const active = await frame.evaluateHandle(() => document.activeElement);
      const inner = (await active.asElement()?.contentFrame()) ?? null;
      await active.dispose();
      if (inner === null) return frame;
      frame = inner;
    }
  }

  async type(text: string, o: { delay?: number } = {}): Promise<void> {
    await this.#actions([...text].flatMap((ch) => [{ type: "keyDown", value: getBidiKeyValue(ch) }, ...(o.delay === undefined ? [] : [{ type: "pause", duration: o.delay }]), { type: "keyUp", value: getBidiKeyValue(ch) }]));
  }

  /** `Shift+a`, `ControlOrMeta+a`, `Enter`: the modifiers held around the key, in one command. ponytail: with Shift held, WebDriver shifts a single character itself, so `Shift+a` types `A` here where the DevTools keyboard types `a`. */
  async press(key: string, o: { delay?: number } = {}): Promise<void> {
    const chord = splitKeyChord(key);
    const modifiers = chord.modifiers.map((m) => describeKey(m, false).key);
    const shift = this.#pressedModifiers.has("Shift") || modifiers.includes("Shift");
    const last = getBidiKeyValue(describeKey(chord.key, shift).key);
    const held = modifiers.map((m) => getBidiKeyValue(m));
    await this.#actions([...held.map((value) => ({ type: "keyDown", value })), { type: "keyDown", value: last }, ...(o.delay === undefined ? [] : [{ type: "pause", duration: o.delay }]), { type: "keyUp", value: last }, ...held.toReversed().map((value) => ({ type: "keyUp", value }))]);
  }

  /** In the top context, which every frame of the page's own process hears; where the page holds a frame of another origin (`holdsForeignFrame`), in the context of the frame that has the focus. */
  async #actions(actions: object[]): Promise<void> {
    if (actions.length === 0) return;
    const context = holdsForeignFrame(this.#page) ? (await this.#focused()).id : this.#page.id;
    await this.#page.session.send("input.performActions", { context, actions: [{ type: "key", id: "keyboard", actions }] });
  }
}

const BUTTONS: Record<Button, number> = { left: 0, middle: 1, right: 2 };

/** The mouse as pointer and wheel actions on the page's context, in viewport CSS pixels (integers, as the protocol wants them). */
export class Mouse implements MouseLike {
  readonly #page: Page;
  x = 0;
  y = 0;

  constructor(page: Page) {
    this.#page = page;
  }

  /** In `steps` moves along the line from where the mouse is, as Chrome's: what follows a drag sees the way, not only its end. */
  async move(x: number, y: number, o: { steps?: number } = {}): Promise<void> {
    const steps = Math.max(1, Math.round(o.steps ?? 1) || 1);
    const [fromX, fromY] = [this.x, this.y];
    this.x = x;
    this.y = y;
    await this.#pointer(Array.from({ length: steps }, (_, i) => ({ type: "pointerMove", x: Math.round(fromX + ((x - fromX) * (i + 1)) / steps), y: Math.round(fromY + ((y - fromY) * (i + 1)) / steps) })));
  }

  async down(o: { button?: Button; clickCount?: number } = {}): Promise<void> {
    await this.#pointer([{ type: "pointerDown", button: BUTTONS[o.button ?? "left"] }]);
  }

  async up(o: { button?: Button; clickCount?: number } = {}): Promise<void> {
    await this.#pointer([{ type: "pointerUp", button: BUTTONS[o.button ?? "left"] }]);
  }

  /** The move, the press and the release in one command. */
  async click(x: number, y: number, o: { button?: Button; clickCount?: number; delay?: number } = {}): Promise<void> {
    this.x = x;
    this.y = y;
    const button = BUTTONS[o.button ?? "left"];
    await this.#pointer([{ type: "pointerMove", x: Math.round(x), y: Math.round(y) }, { type: "pointerDown", button }, ...(o.delay === undefined ? [] : [{ type: "pause", duration: o.delay }]), { type: "pointerUp", button }]);
  }

  async wheel(deltaX: number, deltaY: number): Promise<void> {
    const reach = await reachOf(this.#page, this.x, this.y);
    await this.#page.session.send("input.performActions", { context: reach.context, actions: [{ type: "wheel", id: "wheel", actions: [{ type: "scroll", x: Math.floor(this.x - reach.dx), y: Math.floor(this.y - reach.dy), deltaX, deltaY }] }] });
  }

  /** The context the pointer's place was last given in: a press or a release sent elsewhere is told the place first. */
  #placed: string | undefined;

  /**
   * In the context of the frame the pointer ends in, its points in that frame's viewport (`reachOf`). ponytail: a move in
   * steps that ends in a frame of another context is sent as its last step (the way there lies outside the frame's viewport,
   * which the protocol refuses); a drag from the page into such a frame is not one gesture.
   */
  async #pointer(actions: { type: string; x?: number; y?: number; [key: string]: unknown }[]): Promise<void> {
    const reach = await reachOf(this.#page, this.x, this.y);
    const last = actions.findLast((a) => a.type === "pointerMove");
    const sent = (reach.context === this.#page.id ? actions : actions.filter((a) => a.type !== "pointerMove" || a === last)).map((a) => (a.type === "pointerMove" ? { ...a, x: Math.round((a.x as number) - reach.dx), y: Math.round((a.y as number) - reach.dy) } : a));
    // A press with no move before it uses the place the pointer was last given, which another context gave in its own points.
    if (sent[0]?.type !== "pointerMove" && (this.#placed ?? this.#page.id) !== reach.context) sent.unshift({ type: "pointerMove", x: Math.round(this.x - reach.dx), y: Math.round(this.y - reach.dy) });
    this.#placed = reach.context;
    const frame = this.#page.mainFrame();
    const [document, pending] = [frame.documentId, frame.pendingDocumentId];
    await this.#page.session.send("input.performActions", { context: reach.context, actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: sent }] }).catch((err: Error) => {
      // A press that sends the page on leaves Firefox no document to release the button in, and now and then it fails the whole
      // command for that (NS_ERROR_FAILURE), after it said that the navigation began: the input was made.
      if (err instanceof ProtocolError && err.message.includes("NS_ERROR_FAILURE") && (frame.documentId !== document || frame.pendingDocumentId !== pending)) return;
      throw err;
    });
  }
}

interface NavigationInfo {
  context: string;
  navigation: string | null;
  url: string;
}

/** One tab: its browsing contexts as frames, the session's events as the browser routes them here, navigation, screenshots, input. */
export class Page extends PageBase {
  /** The top-level browsing context. */
  readonly id: string;
  readonly session: BidiConnection;
  readonly network: NetworkManager;
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  /** The last navigation that turned out same-document, and the last that became a download: their events arrive before the navigate answer that names the navigation. */
  #lastFragment: string | null = null;
  #lastDownload: string | null = null;
  /** Settles once the navigation of the last navigate command began (or the command ended without one): the next one is sent after it. */
  #navigationBegun: Promise<void> = Promise.resolve();
  #begun: (() => void) | undefined;

  constructor(context: BrowserContext, id: string, url: string) {
    super(context);
    this.id = id;
    this.session = context.browser.session;
    this.network = new NetworkManager(this, this.session);
    this.keyboard = new Keyboard(this);
    this.mouse = new Mouse(this);
    const main = new Frame(this, id, null);
    this.addFrame(main);
    // A new tab's about:blank is complete before anyone looks (Playwright marks it the same).
    main.committed(url, "", "");
    main.lifecycleEvent("", "domcontentloaded");
    main.lifecycleEvent("", "load");
    const viewport = this.viewportSize();
    if (viewport !== null) {
      this.mouse.x = viewport.width / 2;
      this.mouse.y = viewport.height / 2;
    }
  }

  override frame(id: string): Frame | undefined {
    return super.frame(id) as Frame | undefined;
  }

  override mainFrame(): Frame {
    return super.mainFrame() as Frame;
  }

  /** A command on the session, refused as the closed error once the page is gone. */
  send<R>(api: string, method: string, params: Record<string, unknown>): Promise<R> {
    this.assertOpen(api);
    return this.session.send<R>(method, params).catch((err: Error) => {
      throw this.closedOr(api, err);
    });
  }

  /** `script.callFunction` in `frame`, with the user's function compiled into the declaration; `asHandle` keeps the result in the page. */
  async callFunction(frame: Frame, functionDeclaration: string, args: unknown[], thisValue: object | undefined, target: Target, asHandle: boolean): Promise<{ result: RemoteValue; realm: string }> {
    const r = await frame.untilNavigation(this.send<EvaluateResult>("page.evaluate", "script.callFunction", { functionDeclaration, arguments: args, ...(thisValue === undefined ? {} : { this: thisValue }), target, awaitPromise: true, userActivation: true, resultOwnership: asHandle ? "root" : "none", serializationOptions: asHandle ? { maxObjectDepth: 0 } : { maxObjectDepth: 50 } })).catch(rewrite);
    if (r.type === "exception") throw exceptionToError(r.exceptionDetails);
    return { result: r.result, realm: r.realm };
  }

  // The browser routes the session's events of this page's contexts here.
  onContextCreated(p: { context: string; parent: string; url: string }): void {
    const parent = this.frame(p.parent);
    if (parent === undefined || this.frame(p.context) !== undefined) return;
    const frame = new Frame(this, p.context, parent);
    this.addFrame(frame);
    frame.committed(p.url, "", "");
  }

  #closing = false;

  /** The driver is about to close this page (or its context): its destroyed event is not to settle it, close() does once the command answered. */
  closing(): void {
    this.#closing = true;
  }

  /** The tab or an iframe is gone; a tab this driver is closing settles in close()'s own turn once the command answered. */
  onContextDestroyed(p: { context: string }): void {
    const frame = this.frame(p.context);
    if (frame === undefined) return;
    if (frame !== this.mainFrame()) this.removeFrame(frame);
    else if (!this.#closing) this.didClose();
  }

  onNavigationStarted(p: NavigationInfo): void {
    const frame = this.frame(p.context);
    if (frame === undefined) return;
    if (p.navigation !== null) frame.pendingDocumentId = p.navigation;
    if (frame === this.mainFrame()) this.#begun?.();
    // Firefox starts a navigation it will not make and says nothing after: the input that asked for it has nothing to wait
    // for. (A goto to such an address is the driver's own navigation, which Firefox makes, and waits by its id.)
    if (frame === this.mainFrame() && refusedDataUrl(p.url)) return;
    this.navigationRequested(frame);
  }

  onNavigationCommitted(p: NavigationInfo): void {
    const frame = this.frame(p.context);
    if (frame === undefined) return;
    for (const child of Array.from(frame.children)) this.removeFrame(child);
    frame.documentLeft();
    frame.committed(p.url, frame.name(), p.navigation ?? "");
    // The in-flight counter is keyed by request id: the document's own request is the one that stays.
    if (frame === this.mainFrame()) this.documentCommitted(this.network.document(p.navigation ?? "")?.id ?? p.navigation ?? "");
  }

  onLifecycle(p: NavigationInfo, state: "domcontentloaded" | "load"): void {
    this.frame(p.context)?.lifecycleEvent(p.navigation ?? "", state);
  }

  onFragmentNavigated(p: NavigationInfo): void {
    if (p.navigation !== null && p.context === this.id) this.#lastFragment = p.navigation;
    this.frame(p.context)?.navigatedWithinDocument(p.url);
  }

  onHistoryUpdated(p: { context: string; url: string }): void {
    this.frame(p.context)?.navigatedWithinDocument(p.url);
  }

  /** A navigation Firefox gave up on (superseded by the next, or its request failed, which the network side already reported with the reason): only a waiter that knows this navigation fails, the next goto's does not. */
  onNavigationFailed(p: NavigationInfo): void {
    const why = p.navigation === null ? undefined : this.network.failures.get(p.navigation);
    this.abortNavigation(p.context, why === undefined ? "Navigation failed" : `${why} at ${p.url}`, p.navigation ?? undefined, true);
  }

  onNavigationAborted(p: NavigationInfo): void {
    this.abortNavigation(p.context, "Navigation aborted", p.navigation ?? undefined, true);
  }

  onDownloadWillBegin(p: NavigationInfo): void {
    if (p.navigation !== null && p.context === this.id) this.#lastDownload = p.navigation;
    this.downloadBegan(p.context);
  }

  /** Playwright's defaults: beforeunload accepted, the others dismissed. */
  onUserPromptOpened(p: { context: string; type: string }): void {
    void this.session.send("browsingContext.handleUserPrompt", { context: p.context, accept: p.type === "beforeunload" }).catch(() => undefined);
  }

  onRealmDestroyed(realm: string): void {
    for (const f of this.frames()) (f as Frame).realmDestroyed(realm);
  }

  /** A console call becomes a console message rendered as Chrome's would be; an uncaught error (it has a stack) a pageerror; a javascript entry without one (a CORS or a mixed-content line) a console error and a javascript warning (a deprecation, a CSP report) a console warning, as Chrome logs those. */
  onLogEntry(p: { type: string; level: string; method?: string; text: string | null; args?: RemoteValue[]; stackTrace?: { callFrames: { functionName: string; url: string; lineNumber: number; columnNumber: number }[] } }): void {
    if (p.type === "javascript") {
      if (p.level === "warn") this.emit("console", { type: () => "warning", text: () => p.text ?? "" });
      else if (p.level !== "error") return;
      else if (p.stackTrace === undefined || p.stackTrace.callFrames.length === 0) this.emit("console", { type: () => "error", text: () => p.text ?? "" });
      else this.emit("pageerror", exceptionToError({ text: p.text ?? "", stackTrace: p.stackTrace }));
      return;
    }
    if (p.type !== "console") return;
    const method = p.method ?? p.level;
    const text = p.args === undefined || p.args.length === 0 ? (p.text ?? "") : p.args.map((a) => preview(a)).join(" ");
    this.emit("console", { type: () => (method === "warn" ? "warning" : method), text: () => text });
  }

  protected async navigate(api: string, url: string, waitUntil: LoadState): Promise<Response | null> {
    this.assertOpen(api);
    const frame = this.mainFrame();
    // A navigate command sent before the navigation of the one before it began takes that navigation's end for its own: Firefox
    // answered it with the other's abort (NS_BINDING_ABORTED) though its own navigation went on, and two gotos started together
    // both rejected. Each is sent once the last one's navigation began; that one then gives way, as on Chrome.
    const before = this.#navigationBegun;
    let begun!: () => void;
    this.#navigationBegun = new Promise((resolve) => (begun = resolve));
    await before;
    this.#begun = begun;
    const sameDocument = this.expectNavigation(frame, { sameDocument: true });
    const committed = this.expectNavigation(frame, {});
    let navigation: string | null;
    try {
      ({ navigation } = await this.send<{ navigation: string | null; url: string }>(api, "browsingContext.navigate", { context: frame.id, url, wait: "none" }));
    } catch (err) {
      this.cancelNavigation(frame, sameDocument);
      this.cancelNavigation(frame, committed);
      if (err instanceof ProtocolError) throw new Error(`${api}: ${reason(err)} at ${url}`, { cause: err });
      throw err;
    } finally {
      begun();
    }
    if (navigation === null || navigation === this.#lastFragment) {
      this.cancelNavigation(frame, sameDocument);
      this.cancelNavigation(frame, committed);
      return null;
    }
    if (navigation === this.#lastDownload) {
      this.cancelNavigation(frame, sameDocument);
      this.cancelNavigation(frame, committed);
      throw new Error(`${api}: Download is starting`);
    }
    // The navigation's own document request ended before the command was answered. Where two navigations begin within a moment
    // Firefox may show the first one's document under the second one's id: this goto's page is not there, whatever committed.
    const ended = this.network.failures.get(navigation);
    if (ended !== undefined) {
      this.cancelNavigation(frame, sameDocument);
      this.cancelNavigation(frame, committed);
      throw new Error(`${api}: ${ended} at ${url}`);
    }
    committed.waiter.documentId = navigation;
    let same: boolean;
    try {
      same = await Promise.race([committed.promise.then(() => false), sameDocument.promise.then(() => true)]);
    } catch (err) {
      throw new Error(`${api}: ${(err as Error).message}`, { cause: err });
    } finally {
      this.cancelNavigation(frame, sameDocument);
      this.cancelNavigation(frame, committed);
    }
    if (same) return null;
    await frame.waitForLoadState(waitUntil);
    return this.documentResponse(navigation);
  }

  /** Firefox reports the written document's lifecycle under a navigation id of its own, so the page itself says when it loaded; the frame's lifecycle is marked here for whoever waits on it next. */
  override async setContent(html: string, o: { waitUntil?: LoadState; timeout?: number } = {}): Promise<void> {
    this.assertOpen("page.setContent");
    const waitUntil = o.waitUntil ?? "load";
    const frame = this.mainFrame();
    const work = async (): Promise<void> => {
      frame.clearLifecycle();
      const loaded = await frame.evaluate((o: { content: string; untilLoad: boolean }) => {
        document.open();
        document.write(o.content);
        document.close();
        return new Promise<boolean>((resolve) => {
          if (document.readyState === "complete") resolve(true);
          else if (!o.untilLoad && document.readyState === "interactive") resolve(false);
          else if (!o.untilLoad) document.addEventListener("DOMContentLoaded", () => resolve(false), { once: true });
          else window.addEventListener("load", () => resolve(true), { once: true });
        });
      }, { content: html, untilLoad: waitUntil === "load" || waitUntil === "networkidle" });
      frame.lifecycleEvent(frame.documentId, "domcontentloaded");
      if (loaded) frame.lifecycleEvent(frame.documentId, "load");
      if (waitUntil === "networkidle") await frame.waitForLoadState("networkidle");
    };
    await withTimeout(work(), o.timeout ?? this.context().navigationTimeout, "page.setContent", () => [`setting frame content, waiting until "${waitUntil}"`]);
  }

  /** Firefox's reason behind a refused reload is said as a goto's: `page.reload: NS_ERROR_CONNECTION_REFUSED`. */
  protected async requestReload(): Promise<void> {
    await this.session.send("browsingContext.reload", { context: this.id, wait: "none" }).catch((err: Error) => {
      throw err instanceof ProtocolError ? new Error(`page.reload: ${reason(err)}`, { cause: err }) : err;
    });
  }

  /**
   * ponytail: Firefox answers device pixels; `scale: "css"` on a HiDPI viewport is not honoured (the image is larger, and the
   * web engine reads its pixels per CSS pixel off its width). The upgrade is a scale in `browsingContext.captureScreenshot`, which
   * WebDriver BiDi has not.
   */
  protected async capture(c: Capture): Promise<Buffer> {
    const { data } = await this.send<{ data: string }>("page.screenshot", "browsingContext.captureScreenshot", { context: this.id, origin: c.fullPage ? "document" : "viewport", format: { type: `image/${c.format}`, ...(c.quality === undefined ? {} : { quality: c.quality / 100 }) }, clip: { type: "box", x: c.rect.x, y: c.rect.y, width: c.rect.width, height: c.rect.height } });
    return Buffer.from(data, "base64");
  }

  /** One round trip through the page's realm: a navigation the input's handler requested has started by the time it answers. */
  async flushInput(): Promise<void> {
    await this.session.send("script.evaluate", { expression: "0", target: { context: this.id }, awaitPromise: false }).catch(() => undefined);
  }

  protected async closeTarget(): Promise<void> {
    this.closing();
    await this.session.send("browsingContext.close", { context: this.id }).catch(() => undefined);
  }

  protected get disconnected(): boolean {
    return this.session.closed;
  }
}

/**
 * What a context cannot be given on Firefox: Playwright's rules for `viewport: null`, and what WebDriver BiDi has no command for.
 * ponytail: touch and mobile emulation (`emulation.setTouchOverride` is an unknown command on 159), permissions on every origin, a
 * colour scheme and reduced motion per context are refused rather than faked; the upgrade is the emulation and permissions modules
 * gaining them in a later Firefox, which turns each refusal into a command here.
 */
export function checkFirefoxOptions(o: ContextOptions): void {
  if (o.viewport === null) {
    for (const name of ["deviceScaleFactor", "isMobile", "screen"] as const) if (o[name] !== undefined) throw new Error(`"${name}" option is not supported with null "viewport"`);
  }
  const unsupported = [o.isMobile === true ? "isMobile" : "", o.hasTouch === true ? "hasTouch" : "", o.permissions !== undefined && o.permissions.length > 0 ? "permissions" : "", o.colorScheme === "dark" ? 'colorScheme: "dark"' : "", o.reducedMotion === "reduce" ? 'reducedMotion: "reduce"' : ""].filter((s) => s !== "");
  if (unsupported.length > 0) throw new Error(`${unsupported.join(", ")} ${unsupported.length === 1 ? "is" : "are"} not supported on Firefox: a mobile descriptor runs on the emulation tier (Chrome); permissions, a dark colour scheme and reduced motion have no WebDriver BiDi command`);
}

const SAME_SITE: Record<string, Cookie["sameSite"]> = { strict: "Strict", lax: "Lax", none: "None" };

/** A user context: its own cookies and storage, tabs, preload scripts and the emulation Firefox has. */
export class BrowserContext extends ContextBase {
  /** The user context id. */
  readonly id: string;
  readonly browser: Browser;

  constructor(browser: Browser, id: string, options: ContextOptions) {
    super(options);
    this.browser = browser;
    this.id = id;
  }

  async newPage(): Promise<Page> {
    if (this.closed) throw new Error("browserContext.newPage: Target page, context or browser has been closed");
    // A window per page, as Playwright makes them: a background tab's input and timers are throttled, a window's are not.
    const { context } = await this.browser.session.send<{ context: string }>("browsingContext.create", { type: "window", userContext: this.id });
    // The contextCreated event precedes the answer, so the page is there already; a late event finds it made here.
    const page = this.browser.pageFor(context, this);
    const viewport = page.viewportSize();
    if (viewport !== null) {
      await this.browser.session.send("browsingContext.setViewport", { context, viewport, devicePixelRatio: this.options.deviceScaleFactor ?? 1 });
      // window.screen is the descriptor's screen, else the viewport, as on Chrome; left alone, it is the machine's.
      await this.browser.session.send("emulation.setScreenSettingsOverride", { screenArea: this.options.screen ?? viewport, contexts: [context] });
    }
    this.pageOpened(page);
    return page;
  }

  override pages(): Page[] {
    return super.pages() as Page[];
  }

  /** A preload script of the user context: every new document of its tabs runs it first. */
  async addInitScript(script: string | { content?: string } | ((arg: any) => unknown), arg?: unknown): Promise<void> {
    await this.browser.session.send("script.addPreloadScript", { functionDeclaration: `() => { ${ContextBase.initScriptSource(script, arg)} }`, userContexts: [this.id] });
  }

  async addCookies(cookies: CookieParam[]): Promise<void> {
    for (const c of cookies) {
      const url = c.url === undefined ? undefined : new URL(c.url);
      const domain = c.domain ?? url?.hostname;
      if (domain === undefined) throw new Error(`browserContext.addCookies: Cookie should have a url or a domain: ${c.name}`);
      // The default path of a cookie given by url is the url's directory, as the browsers set it.
      const path = c.path ?? (url === undefined ? "/" : url.pathname.replace(/[^/]*$/, "") || "/");
      await this.browser.session.send("storage.setCookie", {
        cookie: { name: c.name, value: { type: "string", value: c.value }, domain, path, httpOnly: c.httpOnly ?? false, secure: c.secure ?? url?.protocol === "https:", ...(c.sameSite === undefined ? {} : { sameSite: c.sameSite.toLowerCase() }), ...(c.expires === undefined || c.expires < 0 ? {} : { expiry: Math.round(c.expires) }) },
        partition: { type: "storageKey", userContext: this.id },
      });
    }
  }

  async cookies(urls?: string | string[]): Promise<Cookie[]> {
    const { cookies } = await this.browser.session.send<{ cookies: { name: string; value: { type: "string" | "base64"; value: string }; domain: string; path: string; expiry?: number; httpOnly: boolean; secure: boolean; sameSite?: string }[] }>("storage.getCookies", { partition: { type: "storageKey", userContext: this.id } });
    return filterCookies(cookies.map((c) => ({ name: c.name, value: c.value.type === "base64" ? Buffer.from(c.value.value, "base64").toString("latin1") : c.value.value, domain: c.domain, path: c.path, expires: c.expiry ?? -1, httpOnly: c.httpOnly, secure: c.secure, sameSite: SAME_SITE[c.sameSite ?? ""] ?? "Lax" })), urls);
  }

  /** The pages settle after the command answered, in this turn (their destroyed events arrive before it and must not do it). */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.pages()) page.closing();
    await this.browser.session.send("browser.removeUserContext", { userContext: this.id }).catch(() => undefined);
    for (const page of this.pages()) page.didClose();
    this.browser.contextClosed(this);
  }
}

/** Firefox over one BiDi session: user contexts and their tabs; the session's events routed to the page of their browsing context. */
export class Browser {
  readonly session: BidiConnection;
  readonly version: string;
  readonly userAgent: string;
  readonly #launched: LaunchedFirefox;
  readonly #contexts = new Map<string, BrowserContext>();
  /** Pages by browsing context id: the tab's and every iframe's. */
  readonly #pages = new Map<string, Page>();

  constructor(launched: LaunchedFirefox) {
    this.#launched = launched;
    this.session = launched.connection;
    this.version = launched.version;
    this.userAgent = launched.userAgent;
    const route = (method: string, handle: (page: Page, params: any) => void): void => void this.session.on(method, (params: { context?: string | null; source?: { context?: string | null } }) => {
      const page = this.#pageOf(params.context ?? params.source?.context);
      if (page !== undefined) handle(page, params);
    });
    this.session.on("browsingContext.contextCreated", (p: { context: string; parent: string | null; url: string; userContext: string; originalOpener: string | null }) => this.#onContextCreated(p));
    route("browsingContext.contextDestroyed", (page, p) => {
      page.onContextDestroyed(p);
      this.#pages.delete(p.context);
    });
    route("browsingContext.navigationStarted", (page, p) => page.onNavigationStarted(p));
    route("browsingContext.navigationCommitted", (page, p) => page.onNavigationCommitted(p));
    route("browsingContext.domContentLoaded", (page, p) => page.onLifecycle(p, "domcontentloaded"));
    route("browsingContext.load", (page, p) => page.onLifecycle(p, "load"));
    route("browsingContext.fragmentNavigated", (page, p) => page.onFragmentNavigated(p));
    route("browsingContext.historyUpdated", (page, p) => page.onHistoryUpdated(p));
    route("browsingContext.navigationFailed", (page, p) => page.onNavigationFailed(p));
    route("browsingContext.navigationAborted", (page, p) => page.onNavigationAborted(p));
    route("browsingContext.downloadWillBegin", (page, p) => page.onDownloadWillBegin(p));
    route("browsingContext.userPromptOpened", (page, p) => page.onUserPromptOpened(p));
    route("log.entryAdded", (page, p) => page.onLogEntry(p));
    route("network.beforeRequestSent", (page, p: BeforeRequestSent) => page.network.onBeforeRequestSent(p, p.context === null ? undefined : page.frame(p.context)));
    route("network.responseStarted", (page, p: ResponseStarted) => page.network.onResponseStarted(p));
    route("network.responseCompleted", (page, p: ResponseStarted) => page.network.onResponseCompleted(p));
    route("network.fetchError", (page, p: FetchError) => page.network.onFetchError(p));
    // A site's HTTP sign-in: answered with the credentials of the context the request is of, for their origin and once a
    // request; cancelled otherwise (no context, another site, a password the site did not take), so the page is the 401 itself.
    const answered = new Set<string>();
    this.session.on("network.authRequired", (p: { context?: string | null; request: { request: string; url: string } }) => {
      const credentials = this.#pageOf(p.context)?.context().options.httpCredentials;
      const provide = credentials !== undefined && !answered.has(p.request.request) && isFor(credentials, p.request.url);
      if (provide) answered.add(p.request.request);
      else answered.delete(p.request.request);
      void this.session.send("network.continueWithAuth", { request: p.request.request, ...(provide ? { action: "provideCredentials", credentials: { type: "password", username: credentials.username, password: credentials.password } } : { action: "cancel" }) }).catch(() => undefined);
    });
    this.session.on("script.realmDestroyed", (p: { realm: string }) => {
      for (const page of new Set(this.#pages.values())) page.onRealmDestroyed(p.realm);
    });
  }

  #pageOf(contextId: string | null | undefined): Page | undefined {
    return contextId === null || contextId === undefined ? undefined : this.#pages.get(contextId);
  }

  #onContextCreated(p: { context: string; parent: string | null; url: string; userContext: string; originalOpener: string | null }): void {
    if (p.parent !== null) {
      const page = this.#pages.get(p.parent);
      if (page === undefined) return;
      this.#pages.set(p.context, page);
      page.onContextCreated({ context: p.context, parent: p.parent, url: p.url });
      return;
    }
    // ponytail: a popup one of our pages opens is closed as it appears, as on Chrome.
    if (p.originalOpener !== null) {
      void this.session.send("browsingContext.close", { context: p.context }).catch(() => undefined);
      return;
    }
    const context = this.#contexts.get(p.userContext);
    if (context !== undefined) this.pageFor(p.context, context, p.url);
  }

  /** The page of a top-level browsing context of `context`, made once whichever of the event and the answer comes first. */
  pageFor(id: string, context: BrowserContext, url = "about:blank"): Page {
    let page = this.#pages.get(id);
    if (page === undefined) {
      page = new Page(context, id, url);
      this.#pages.set(id, page);
    }
    return page;
  }

  async newContext(options: ContextOptions = {}): Promise<BrowserContext> {
    checkFirefoxOptions(options);
    // The certificate of a site nobody vouches for is taken by this user context alone.
    const { userContext } = await this.session.send<{ userContext: string }>("browser.createUserContext", options.ignoreHTTPSErrors === true ? { acceptInsecureCerts: true } : {});
    const userContexts = [userContext];
    // ponytail: downloads are denied as on Chrome; a download folder and a Download object when a product's export needs testing.
    await this.session.send("browser.setDownloadBehavior", { downloadBehavior: { type: "denied" }, userContexts });
    const work: Promise<unknown>[] = [];
    if (options.locale !== undefined) work.push(this.session.send("emulation.setLocaleOverride", { locale: options.locale, userContexts }));
    if (options.timezoneId !== undefined) work.push(this.session.send("emulation.setTimezoneOverride", { timezone: options.timezoneId, userContexts }));
    if (options.userAgent !== undefined) work.push(this.session.send("emulation.setUserAgentOverride", { userAgent: options.userAgent, userContexts }));
    if (options.geolocation !== undefined) {
      work.push(this.session.send("emulation.setGeolocationOverride", { coordinates: { latitude: options.geolocation.latitude, longitude: options.geolocation.longitude, accuracy: options.geolocation.accuracy ?? 0 }, userContexts }));
      // ponytail: Firefox grants a permission per origin, so the override is readable on the base url's origin (Chrome's driver grants every origin); the rest prompt.
      if (options.baseURL !== undefined) work.push(this.session.send("permissions.setPermission", { descriptor: { name: "geolocation" }, state: "granted", origin: new URL(options.baseURL).origin, userContext }));
    }
    await Promise.all(work);
    const context = new BrowserContext(this, userContext, options);
    this.#contexts.set(userContext, context);
    return context;
  }

  /** A page in a context of its own, closed with the page. */
  async newPage(options: ContextOptions = {}): Promise<Page> {
    const context = await this.newContext(options);
    const page = await context.newPage();
    page.ownedContext = context;
    return page;
  }

  contexts(): BrowserContext[] {
    return [...this.#contexts.values()];
  }

  contextClosed(context: BrowserContext): void {
    this.#contexts.delete(context.id);
    for (const [id, page] of this.#pages) if (page.context() === context) this.#pages.delete(id);
  }

  async close(): Promise<void> {
    for (const page of new Set(this.#pages.values())) page.didClose();
    this.#pages.clear();
    this.#contexts.clear();
    await this.#launched.close();
  }
}

/** Launch the pinned Firefox (or `executablePath`) and wrap it. */
export async function launchFirefox(options: FirefoxLaunchOptions = {}): Promise<Browser> {
  return new Browser(await startFirefox(options));
}
