import type { Protocol } from "devtools-protocol";
import { ProtocolError, type Session } from "./connection.ts";
import type { BrowserContext } from "./context.ts";
import { TOUCH } from "./emulation.ts";
import { closedError, INPUT_HELD } from "./errors.ts";
import { guardSource, injectedSource } from "./injected.ts";
import { Keyboard, Mouse } from "./input.ts";
import { FrameBase, PageBase, type Capture, type ElementLike, type HandleLike, type LoadState, type Point, type Rect } from "./model.ts";
import { NetworkManager, preview, type Response } from "./network.ts";

export type { ConsoleMessage, LoadState, PageEvents } from "./model.ts";

/** Error objects of the page: Playwright's exceptionToError, the message without the stack, the name from the exception's own `name`. */
export function exceptionToError(details: Protocol.Runtime.ExceptionDetails): Error {
  const full = details.exception?.description ?? (details.exception?.value === undefined ? details.text : String(details.exception.value));
  const lines = full.split("\n");
  const at = lines.findIndex((l) => l.startsWith("    at"));
  const head = at === -1 ? full : lines.slice(0, at).join("\n");
  const m = /^([\w$.]+(?:Error)?): ([\s\S]*)$/.exec(head);
  const err = new Error(m === null ? head : m[2]);
  err.name = details.exception?.preview?.properties.find((p) => p.name === "name")?.value ?? (m === null ? "Error" : (m[1] as string));
  if (at !== -1) err.stack = full;
  return err;
}

const EVALUATE_FAILED = "Execution context was destroyed, most likely because of a navigation.";

/** What `Runtime.callFunctionOn` could not do: a context gone with its navigation, a value that cannot travel. */
function rewrite(err: unknown): { result: Protocol.Runtime.RemoteObject; exceptionDetails?: Protocol.Runtime.ExceptionDetails } {
  if (err instanceof ProtocolError) {
    if (err.message.includes("Object couldn't be returned by value")) return { result: { type: "undefined" } };
    // `Inspected target navigated or closed` is Chrome's answer to an evaluation still running when its frame went to the next document's renderer host.
    if (err.message.includes("Cannot find context with specified id") || err.message.includes("Execution context was destroyed") || err.message.includes("Inspected target navigated or closed")) throw new Error(EVALUATE_FAILED);
    if (err.message.includes("Object reference chain is too long") || err.message.includes("CBOR: stack limit exceeded")) throw new Error("Cannot serialize result: object reference chain is too long.");
  }
  throw err;
}

function valueOf(remote: Protocol.Runtime.RemoteObject): unknown {
  if (remote.unserializableValue !== undefined) {
    const u = remote.unserializableValue;
    return u === "NaN" ? Number.NaN : u === "Infinity" ? Number.POSITIVE_INFINITY : u === "-Infinity" ? Number.NEGATIVE_INFINITY : u === "-0" ? -0 : undefined;
  }
  return remote.value;
}

const argument = (arg: unknown): Protocol.Runtime.CallArgument[] => (arg === undefined ? [] : [{ value: arg }]);

/** The call arguments after the bundle: JSON values, the trailing undefined ones left out (an omitted parameter is undefined in the page; a CallArgument without a value is not). */
function callArguments(injected: string, args: unknown[]): Protocol.Runtime.CallArgument[] {
  const given = [...args];
  while (given.length > 0 && given.at(-1) === undefined) given.pop();
  return [{ objectId: injected }, ...given.map((value) => ({ value }))];
}

/** A JavaScript value kept in the page. */
export class JSHandle implements HandleLike {
  readonly frame: Frame;
  readonly objectId: string | undefined;
  readonly remote: Protocol.Runtime.RemoteObject;
  /** The session of the target the value lives in: the frame's own as the handle was made. */
  readonly session: Session;
  #disposed = false;

  constructor(frame: Frame, remote: Protocol.Runtime.RemoteObject) {
    this.frame = frame;
    this.remote = remote;
    this.objectId = remote.objectId;
    this.session = frame.session;
  }

  /** The primitive the call returned by value; undefined for an object. */
  get value(): unknown {
    return valueOf(this.remote);
  }

  asElement(): ElementHandle | null {
    return null;
  }

  /** `fn(value, arg)` in the page, the result by value. */
  async evaluate<R>(fn: (value: any, arg: any) => R, arg?: unknown): Promise<R> {
    return this.frame.page.callFunction(`function (arg) { return (${fn.toString()})(this, arg); }`, argument(arg), true, this.#target(), this.session).then(valueOf) as Promise<R>;
  }

  async evaluateHandle(fn: (value: any, arg: any) => unknown, arg?: unknown): Promise<JSHandle> {
    return createHandle(this.frame, await this.frame.page.callFunction(`function (arg) { return (${fn.toString()})(this, arg); }`, argument(arg), false, this.#target(), this.session));
  }

  async dispose(): Promise<void> {
    if (this.#disposed || this.objectId === undefined) return;
    this.#disposed = true;
    await this.session.send("Runtime.releaseObject", { objectId: this.objectId }).catch(() => undefined);
  }

  #target(): { objectId: string } | { executionContextId: number } {
    if (this.#disposed) throw new Error("JSHandle is disposed");
    if (this.objectId === undefined) throw new Error("JSHandle is a primitive value");
    return { objectId: this.objectId };
  }
}

export class ElementHandle extends JSHandle implements ElementLike {
  override asElement(): ElementHandle {
    return this;
  }

  /** `declaration` is `function (injected, ...args)`, run with this element as `this` and the vendored bundle first; the result by value. */
  async evaluateInjected(declaration: string, args: unknown[]): Promise<unknown> {
    const injected = await this.frame.injected();
    return valueOf(await this.frame.page.callFunction(declaration, callArguments(injected, args), true, { objectId: this.objectId as string }, this.session));
  }

  async callInjected(declaration: string, args: unknown[]): Promise<JSHandle> {
    const injected = await this.frame.injected();
    return createHandle(this.frame, await this.frame.page.callFunction(declaration, callArguments(injected, args), false, { objectId: this.objectId as string }, this.session));
  }

  /**
   * The border box in CSS pixels of the main frame's viewport, null when the element has no box. DevTools reports every frame of
   * one target in that target's viewport: the place of an out-of-process iframe's is added (`Frame.targetOffset`).
   */
  async boundingBox(): Promise<Rect | null> {
    const [result, offset] = await Promise.all([this.session.send("DOM.getBoxModel", { objectId: this.objectId as string }).catch(() => null), this.frame.targetOffset()]);
    if (result === null || offset === null) return null;
    const q = result.model.border;
    const x = Math.min(q[0] as number, q[2] as number, q[4] as number, q[6] as number);
    const y = Math.min(q[1] as number, q[3] as number, q[5] as number, q[7] as number);
    return { x: x + offset.x, y: y + offset.y, width: Math.max(q[0] as number, q[2] as number, q[4] as number, q[6] as number) - x, height: Math.max(q[1] as number, q[3] as number, q[5] as number, q[7] as number) - y };
  }

  /** The corner of the content box in the viewport of the element's own target: where the document of the frame it hosts begins. */
  async contentCorner(): Promise<Point | null> {
    const result = await this.session.send("DOM.getBoxModel", { objectId: this.objectId as string }).catch(() => null);
    if (result === null) return null;
    const q = result.model.content;
    return { x: Math.min(q[0] as number, q[2] as number, q[4] as number, q[6] as number), y: Math.min(q[1] as number, q[3] as number, q[5] as number, q[7] as number) };
  }

  /** The frame an iframe element hosts, in the page's own process or in another; null for other elements. */
  async contentFrame(): Promise<Frame | null> {
    const { node } = await this.session.send("DOM.describeNode", { objectId: this.objectId as string });
    return node.frameId === undefined ? null : (this.frame.page.frame(node.frameId) ?? null);
  }

  /** The protocol's scrollIntoViewIfNeeded (which centres an element that needs it), or the page's own scrollIntoView with the alignment given. */
  async scrollIntoViewIfNeeded(options?: ScrollIntoViewOptions): Promise<"done" | string> {
    try {
      if (options === undefined) await this.session.send("DOM.scrollIntoViewIfNeeded", { objectId: this.objectId as string });
      else await this.evaluate((el: Element, o: ScrollIntoViewOptions) => el.scrollIntoView({ ...o, behavior: "instant" }), options);
      return "done";
    } catch (err) {
      if (err instanceof ProtocolError && err.message.includes("Node does not have a layout object")) return "element is not visible";
      if (err instanceof ProtocolError && err.message.includes("Node is detached from document")) return "element is not attached to the DOM";
      throw err;
    }
  }

  /** The element's content quads in the main frame's viewport (DOM.getContentQuads answers in the viewport of the element's target: `Frame.targetOffset` is added); null when it has none. */
  async contentQuads(): Promise<Point[][] | null> {
    const [result, offset] = await Promise.all([this.session.send("DOM.getContentQuads", { objectId: this.objectId as string }).catch(() => null), this.frame.targetOffset()]);
    if (result === null || offset === null) return null;
    return result.quads.map((q) => [0, 2, 4, 6].map((i) => ({ x: (q[i] as number) + offset.x, y: (q[i + 1] as number) + offset.y })));
  }

  async setInputFiles(files: string[]): Promise<void> {
    await this.session.send("DOM.setFileInputFiles", { objectId: this.objectId as string, files });
  }
}

export function createHandle(frame: Frame, remote: Protocol.Runtime.RemoteObject): JSHandle {
  return remote.subtype === "node" ? new ElementHandle(frame, remote) : new JSHandle(frame, remote);
}

/** One frame of the page over DevTools: its main-world execution context, and what evaluates in it. */
export class Frame extends FrameBase {
  declare readonly page: Page;
  /** The session of the frame's own target, where it has one: an iframe in another process than its parent's is a target of its own, with the frame's id. */
  ownSession: Session | undefined;
  #contextId: number | undefined;
  #contextWaiters: { resolve(id: number): void; reject(err: Error): void }[] = [];
  /** The vendored bundle, evaluated once per execution context. */
  #injected: Promise<string> | undefined;
  #injectedContext: number | undefined;

  /** Where the frame's commands go and its events come from: the session of its own target, or of the nearest frame above that has one (the page's, in the end). */
  get session(): Session {
    return this.ownSession ?? (this.parentFrame() as Frame | null)?.session ?? this.page.session;
  }

  /** `fn(arg)` in the frame's main world, the result by value; a string is evaluated as an expression. */
  async evaluate<R>(fn: ((arg: any) => R) | string, arg?: unknown): Promise<R> {
    if (typeof fn === "string") {
      const contextId = await this.context();
      const { result, exceptionDetails } = await this.session.send("Runtime.evaluate", { expression: fn, contextId, returnByValue: true, awaitPromise: true }).catch(this.page.scriptFailed);
      if (exceptionDetails !== undefined) throw exceptionToError(exceptionDetails);
      return valueOf(result) as R;
    }
    return this.page.callFunction(`function (arg) { return (${fn.toString()})(arg); }`, argument(arg), true, { executionContextId: await this.context() }, this.session).then(valueOf) as Promise<R>;
  }

  async evaluateHandle(fn: (arg: any) => unknown, arg?: unknown): Promise<JSHandle> {
    return createHandle(this, await this.page.callFunction(`function (arg) { return (${fn.toString()})(arg); }`, argument(arg), false, { executionContextId: await this.context() }, this.session));
  }

  async evaluateInjected(declaration: string, args: unknown[]): Promise<unknown> {
    const executionContextId = await this.context();
    const injected = await this.injected(executionContextId);
    return valueOf(await this.page.callFunction(declaration, callArguments(injected, args), true, { executionContextId }, this.session));
  }

  async callInjected(declaration: string, args: unknown[]): Promise<JSHandle> {
    const executionContextId = await this.context();
    const injected = await this.injected(executionContextId);
    return createHandle(this, await this.page.callFunction(declaration, callArguments(injected, args), false, { executionContextId }, this.session));
  }

  /** The iframe element hosting this frame, resolved in the parent frame's context (the owner is the parent's node, so its session is asked); null for the main frame and once either is gone. */
  async ownerElement(): Promise<ElementHandle | null> {
    const parent = this.parentFrame() as Frame | null;
    if (parent === null) return null;
    try {
      const session = parent.session;
      const { backendNodeId } = await session.send("DOM.getFrameOwner", { frameId: this.id });
      const executionContextId = await parent.context();
      const { object } = await session.send("DOM.resolveNode", { backendNodeId, executionContextId });
      return createHandle(parent, object).asElement();
    } catch (err) {
      if (err instanceof ProtocolError) return null;
      throw err;
    }
  }

  /**
   * Where the viewport of the frame's target lies in the page's: nowhere else for a frame of the page's own target, and for one
   * in or under an out-of-process iframe the content box of that iframe's element in its parent, up the chain (measured on
   * Chrome 156: DOM.getContentQuads there answers `[20, 30, …]` for a button 20 px from its frame's left edge). Null once a
   * frame on the way is gone.
   */
  async targetOffset(): Promise<Point | null> {
    const parent = this.parentFrame() as Frame | null;
    if (this.ownSession === undefined) return parent === null ? (this.detached ? null : { x: 0, y: 0 }) : parent.targetOffset();
    const owner = await this.ownerElement();
    if (parent === null || owner === null) return null;
    try {
      const [corner, above] = await Promise.all([owner.contentCorner(), parent.targetOffset()]);
      return corner === null || above === null ? null : { x: corner.x + above.x, y: corner.y + above.y };
    } finally {
      await owner.dispose();
    }
  }

  /** The id of the main-world execution context, once the document has one. */
  context(): Promise<number> {
    if (this.page.isClosed()) return Promise.reject(closedError("page.evaluate"));
    if (this.detached) return Promise.reject(new Error("Frame was detached"));
    if (this.page.crashed) return Promise.reject(new Error("Target crashed"));
    if (this.#contextId !== undefined) return Promise.resolve(this.#contextId);
    return new Promise((resolve, reject) => this.#contextWaiters.push({ resolve, reject }));
  }

  /** The object id of the vendored bundle in execution context `contextId` (the current one by default). ponytail: the bundle lives in the page's main world, as a remote object never put on window; an isolated world (Page.createIsolatedWorld) with DOM.resolveNode bridging the elements if a product's scripts ever clash with it. */
  async injected(contextId?: number): Promise<string> {
    contextId ??= await this.context();
    if (this.#injected === undefined || this.#injectedContext !== contextId) {
      this.#injectedContext = contextId;
      this.#injected = this.session.send("Runtime.evaluate", { expression: injectedSource(), contextId }).catch(this.page.scriptFailed).then(({ result, exceptionDetails }) => {
        if (exceptionDetails !== undefined) throw exceptionToError(exceptionDetails);
        return result.objectId as string;
      });
      this.#injected.catch(() => {
        this.#injected = undefined;
      });
    }
    return this.#injected;
  }

  contextCreated(id: number): void {
    this.#contextId = id;
    const waiters = this.#contextWaiters.splice(0);
    for (const w of waiters) w.resolve(id);
  }

  contextDestroyed(id: number): void {
    if (this.#contextId !== id) return;
    this.#contextId = undefined;
    this.#injected = undefined;
  }

  contextsCleared(): void {
    this.#contextId = undefined;
    this.#injected = undefined;
  }

  protected override detachHook(error: Error): void {
    this.#contextId = undefined;
    this.#injected = undefined;
    for (const w of this.#contextWaiters.splice(0)) w.reject(error);
  }
}

const LIFECYCLE: Record<string, "init" | "domcontentloaded" | "load"> = { init: "init", DOMContentLoaded: "domcontentloaded", load: "load" };

/** Every target under a session is attached to as it appears, flat (a session of its own on the one connection), and waits for the word to start: an out-of-process iframe is given the page's setup before its first document runs. */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

/** What a context gives a session of one of its pages before the first document there, as commands already sent; `main` is false for an out-of-process iframe's session. */
export type SessionSetup = (session: Session, main: boolean) => Promise<unknown>[];

/** One page target over DevTools: the session's events, the frame tree, evaluation, navigation, screenshots, crashes; and a session more for each iframe in another process. */
export class Page extends PageBase {
  readonly session: Session;
  readonly targetId: string;
  /** The out-of-process iframes the page holds, by the id of their session. */
  readonly #children = new Map<string, { session: Session; frameId: string; off: (() => void)[] }>();
  #setup: SessionSetup = () => [];
  readonly #browserContext: BrowserContext;
  readonly network: NetworkManager;
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;

  constructor(context: BrowserContext, session: Session, targetId: string) {
    super(context);
    this.#browserContext = context;
    this.session = session;
    this.targetId = targetId;
    this.#wire(session);
    session.on("Inspector.targetCrashed", () => this.#onCrashed());
    this.network = new NetworkManager(this, session);
    this.keyboard = new Keyboard(session, (press) => this.#arriving(press));
    this.mouse = new Mouse(session, this.keyboard);
    const viewport = this.viewportSize();
    if (viewport !== null) {
      this.mouse.x = viewport.width / 2;
      this.mouse.y = viewport.height / 2;
    }
  }

  /**
   * The events of one session of the page: the page's own, or an out-of-process iframe's (`#onAttachedToTarget`). What names a
   * frame is taken from the session that frame lives in and from no other: the process a frame left still speaks of it for a
   * moment, and two sessions number their execution contexts apart. Returns what ends the listening.
   */
  #wire(session: Session): (() => void)[] {
    const mine = (frameId: string | undefined): Frame | undefined => {
      const frame = frameId === undefined ? undefined : this.frame(frameId);
      return frame?.session === session ? frame : undefined;
    };
    const release = (args: Protocol.Runtime.RemoteObject[] | undefined): void => {
      for (const arg of args ?? []) if (arg.objectId !== undefined) void session.send("Runtime.releaseObject", { objectId: arg.objectId }).catch(() => undefined);
    };
    return [
      session.on("Page.frameAttached", ({ frameId, parentFrameId }) => this.#onFrameAttached(session, frameId, parentFrameId, true)),
      session.on("Page.frameNavigated", ({ frame }) => this.#onFrameNavigated(session, frame)),
      session.on("Page.frameDetached", ({ frameId, reason }) => this.#onFrameDetached(session, frameId, reason)),
      session.on("Page.navigatedWithinDocument", ({ frameId, url }) => mine(frameId)?.navigatedWithinDocument(url)),
      session.on("Page.frameRequestedNavigation", ({ frameId, disposition }) => {
        const frame = mine(frameId);
        if (disposition === "currentTab" && frame !== undefined) this.navigationRequested(frame);
      }),
      session.on("Page.lifecycleEvent", ({ frameId, loaderId, name }) => {
        const state = LIFECYCLE[name];
        if (state !== undefined) mine(frameId)?.lifecycleEvent(loaderId, state);
      }),
      session.on("Runtime.executionContextCreated", ({ context: c }) => {
        const aux = c.auxData as { frameId?: string; isDefault?: boolean } | undefined;
        if (aux?.isDefault === true) mine(aux.frameId)?.contextCreated(c.id);
      }),
      session.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
        for (const f of this.frames()) if ((f as Frame).session === session) (f as Frame).contextDestroyed(executionContextId);
      }),
      session.on("Runtime.executionContextsCleared", () => {
        for (const f of this.frames()) if ((f as Frame).session === session) (f as Frame).contextsCleared();
      }),
      session.on("Page.javascriptDialogOpening", ({ type }) => void session.send("Page.handleJavaScriptDialog", { accept: type === "beforeunload" }).catch(() => undefined)),
      session.on("Runtime.consoleAPICalled", (e) => {
        // Context 0 marks the messages Chrome replays from before Runtime.enable: nobody listened then.
        if (e.executionContextId === 0) return;
        const text = e.args.map(preview).join(" ");
        release(e.args);
        this.emit("console", { type: () => e.type, text: () => text });
      }),
      session.on("Log.entryAdded", ({ entry }) => {
        release(entry.args);
        // Chrome's own favicon fetch (new headless makes it; Playwright's headless shell never did) stays out of the console as its request stays out of the network events.
        // ponytail: the url suffix, as Playwright's _isFavicon and network.ts; Chrome marks its own fetch `type: Other, initiator: other`, the upgrade if a page's own /favicon.ico fetch or a linked icon's 404 ever matters.
        if (entry.source === "network" && entry.url?.endsWith("/favicon.ico") === true) return;
        if (entry.source !== "worker") this.emit("console", { type: () => entry.level, text: () => entry.text });
      }),
      session.on("Runtime.exceptionThrown", ({ exceptionDetails }) => this.emit("pageerror", exceptionToError(exceptionDetails))),
      session.on("Target.attachedToTarget", ({ sessionId, targetInfo }) => this.#onAttachedToTarget(session, sessionId, targetInfo)),
      session.on("Target.detachedFromTarget", ({ sessionId }) => void this.#onDetachedFromTarget(session, sessionId)),
    ];
  }

  /** Every session of the page: its own, and one for each out-of-process iframe it holds now. */
  sessions(): Session[] {
    return [this.session, ...[...this.#children.values()].map((child) => child.session)];
  }

  /**
   * An iframe in another process than its parent's is a target of its own, with the frame's id, attached here with a session of
   * its own (Playwright's FrameSession, crPage.ts). The frame keeps its place in the page and answers through that session from
   * now on; its target waits for the word to start (`#startChild`). Anything else attached this way (a worker), and a frame that
   * went meanwhile, is let go at once, or it would never start.
   */
  #onAttachedToTarget(parent: Session, sessionId: string, target: Protocol.Target.TargetInfo): void {
    const connection = this.#browserContext.browser.connection;
    const session = connection.session(sessionId);
    const frame = target.type === "iframe" ? this.frame(target.targetId) : undefined;
    if (frame === undefined) {
      // Let go only once the word to start was heard: a service worker whose session ends with that word still on its way
      // never starts, and the page that waits for it waits for good (measured on Chrome 156; `navigator.serviceWorker.ready`).
      void session.send("Runtime.runIfWaitingForDebugger").catch(() => undefined).finally(() => parent.send("Target.detachFromTarget", { sessionId }).catch(() => undefined));
      return;
    }
    // The document the frame held in its parent's process is gone with what it asked for; the request of the one on its way ends in the new session.
    for (const child of Array.from(frame.children)) this.removeFrame(child);
    frame.contextsCleared();
    this.network.abandonFrame(frame.id, frame.pendingDocumentId);
    frame.ownSession = session;
    // A process that crashed answers nothing more: what waits on it ends.
    const off = [...this.#wire(session), ...this.network.addSession(session), session.on("Inspector.targetCrashed", () => connection.failSession(sessionId, "Target crashed"))];
    this.#children.set(sessionId, { session, frameId: frame.id, off });
    this.#startChild(session);
  }

  /**
   * What the page's own session was given at its start (`init`), for an out-of-process iframe's: all of it before the word that
   * lets the frame's first document run, so that document already has it. The viewport and the focus are the page's alone.
   * Nothing is waited for: the frame may be gone before it answers.
   */
  #startChild(session: Session): void {
    const sent = [
      session.send("Page.enable"),
      session.send("Log.enable"),
      session.send("Page.setLifecycleEventsEnabled", { enabled: true }),
      session.send("Runtime.enable"),
      this.network.enable(session),
      session.send("Page.addScriptToEvaluateOnNewDocument", { source: guardSource() }),
      session.send("Target.setAutoAttach", AUTO_ATTACH),
      ...this.#setup(session, false),
      session.send("Runtime.runIfWaitingForDebugger"),
    ];
    for (const one of sent) one.catch(() => undefined);
  }

  /**
   * An out-of-process iframe's target is gone: the frame was removed, or it is one of its parent's process again. That second
   * case is said by the parent's session (Page.frameAttached), usually before this and now and then after: one round trip
   * there, and it has come if it was on its way (Playwright's _onDetachedFromTarget).
   */
  async #onDetachedFromTarget(parent: Session, sessionId: string): Promise<void> {
    const child = this.#children.get(sessionId);
    if (child === undefined) return;
    this.#children.delete(sessionId);
    for (const off of child.off) off();
    // In the words the retry loops read: what was asked of the frame's document went with its process.
    this.#browserContext.browser.connection.failSession(sessionId, "Inspected target navigated or closed");
    if (this.frame(child.frameId)?.ownSession !== child.session) return;
    await parent.send("Page.enable").catch(() => undefined);
    const frame = this.frame(child.frameId);
    if (frame?.ownSession === child.session) this.removeFrame(frame);
  }

  override frame(id: string): Frame | undefined {
    return super.frame(id) as Frame | undefined;
  }

  override mainFrame(): Frame {
    return super.mainFrame() as Frame;
  }

  /**
   * Enable the domains and read the frame tree. What the context gives a page (emulation, init scripts, the answer to a
   * sign-in) joins through `setup`, which is asked again for the session of each out-of-process iframe (`#startChild`).
   */
  async init(setup: SessionSetup): Promise<void> {
    this.#setup = setup;
    const extra = setup(this.session, true);
    // Sent already, awaited below: a context closed meanwhile rejects them before anybody waits for them, and a rejection
    // nobody handles ends the process.
    for (const sent of extra) sent.catch(() => undefined);
    await this.session.send("Page.enable");
    // The frame tree first, on its own: the events Runtime.enable and the lifecycle switch bring name frames, and a message in the same pipe chunk as the tree's answer is dispatched before the answer's continuation runs.
    this.#handleFrameTree((await this.session.send("Page.getFrameTree")).frameTree);
    await Promise.all([
      this.session.send("Log.enable"),
      this.session.send("Page.setLifecycleEventsEnabled", { enabled: true }),
      this.session.send("Runtime.enable"),
      this.network.enable(),
      this.session.send("Emulation.setFocusEmulationEnabled", { enabled: true }),
      this.session.send("Page.addScriptToEvaluateOnNewDocument", { source: guardSource() }),
      this.session.send("Target.setAutoAttach", AUTO_ATTACH),
      ...extra,
    ]);
    // The initial document may have finished loading before lifecycle events were enabled (Chrome replays nothing): its state is read instead.
    const main = this.mainFrame();
    if (!main.lifecycle.has("load")) {
      const state = await main.evaluate(() => document.readyState).catch(() => "loading");
      if (state !== "loading") main.lifecycleEvent(main.documentId, "domcontentloaded");
      if (state === "complete") main.lifecycleEvent(main.documentId, "load");
    }
  }

  protected async navigate(api: string, url: string, waitUntil: LoadState): Promise<Response | null> {
    this.assertOpen(api);
    const frame = this.mainFrame();
    const sameDocument = this.expectNavigation(frame, { sameDocument: true });
    const committed = this.expectNavigation(frame, {});
    let loaderId: string | undefined;
    let began: ((frameId: string) => void) | undefined;
    const download = new Promise<boolean>((resolve) => {
      began = (frameId) => resolve(frameId === frame.id);
      this.downloadWaiters.add(began);
    });
    try {
      const r = await this.session.send("Page.navigate", { url, frameId: frame.id, referrerPolicy: "unsafeUrl" }).catch((err: Error) => {
        throw this.closedOr(api, err);
      });
      if (r.isDownload === true) {
        // Chrome says "it begins" a few milliseconds after this answer, and that word ends whichever navigation of the frame
        // waits by then: it is waited for here, so that it is this goto's and never the next one's.
        await this.#within(download, 1_000);
        throw new Error(`${api}: Download is starting`);
      }
      if (r.errorText !== undefined) {
        // A navigation that became a (denied) download answers net::ERR_ABORTED a few milliseconds before Browser.downloadWillBegin
        // arrives, so that event is given 100 ms to name the reason (a timing heuristic; Playwright reports ERR_ABORTED here).
        if (r.errorText === "net::ERR_ABORTED" && (await this.#within(download, 100))) throw new Error(`${api}: Download is starting`);
        throw new Error(`${api}: ${r.errorText} at ${url}`);
      }
      loaderId = r.loaderId;
    } catch (err) {
      this.cancelNavigation(frame, sameDocument);
      this.cancelNavigation(frame, committed);
      throw err;
    } finally {
      if (began !== undefined) this.downloadWaiters.delete(began);
    }
    if (loaderId === undefined) {
      this.cancelNavigation(frame, committed);
      await sameDocument.promise;
      return null;
    }
    this.cancelNavigation(frame, sameDocument);
    committed.waiter.documentId = loaderId;
    try {
      await committed.promise;
    } catch (err) {
      throw new Error(`${api}: ${(err as Error).message}`, { cause: err });
    }
    await frame.waitForLoadState(waitUntil);
    return this.documentResponse(loaderId);
  }

  /** `work`, or false once `ms` passed; the timer is cleared either way. */
  async #within(work: Promise<boolean>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work, new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Chrome refuses a reload while a document is on its way into the tab (`Not attached to an active page`), which the error page of
   * a goto that just failed is: asked again until it is in. ponytail: asked 50 ms apart for two seconds, where the page model
   * could wait for that document's commit; it does not say an error page is coming.
   */
  protected async requestReload(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.session.send("Page.reload");
        return;
      } catch (err) {
        if (attempt === 40 || !(err instanceof ProtocolError) || !err.message.includes("Not attached to an active page")) throw err;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }

  /**
   * The clip at the visual viewport's offset and size over its scale, `scale: "css"` dividing by the device scale factor so one
   * image pixel is one CSS pixel; `captureBeyondViewport` for a document larger than the viewport.
   */
  protected async capture(c: Capture): Promise<Buffer> {
    const { visualViewport, contentSize, cssContentSize } = await this.session.send("Page.getLayoutMetrics");
    const deviceScaleFactor = this.viewportSize() === null ? contentSize.width / cssContentSize.width || 1 : (this.#browserContext.options.deviceScaleFactor ?? 1);
    let clip: Protocol.Page.Viewport;
    let captureBeyondViewport = false;
    if (c.fullPage) {
      clip = { ...c.rect, scale: 1 };
      captureBeyondViewport = c.rect.width > c.viewport.width || c.rect.height > c.viewport.height;
    } else {
      // Playwright's enclosingIntSize: floor(x + 1e-3).
      clip = { x: visualViewport.pageX + c.rect.x, y: visualViewport.pageY + c.rect.y, width: Math.floor(c.rect.width / visualViewport.scale + 1e-3), height: Math.floor(c.rect.height / visualViewport.scale + 1e-3), scale: visualViewport.scale };
    }
    if (c.scale === "css") clip.scale /= deviceScaleFactor;
    const { data } = await this.session.send("Page.captureScreenshot", { format: c.format, ...(c.quality === undefined ? {} : { quality: c.quality }), clip, captureBeyondViewport });
    // Capturing beyond the viewport resets touch emulation in Chromium (crbug 558509412).
    // With the same five touch points the context was given: left out, Chrome gives the phone one.
    if (captureBeyondViewport && this.#browserContext.options.hasTouch === true) await this.session.send("Emulation.setTouchEmulationEnabled", TOUCH);
    return Buffer.from(data, "base64");
  }

  /**
   * The key events of one press, seen to arrive: the document that has the focus counts its keydown events, and a press it did
   * not count reached no page. Chrome holds a tab's input so while a prompt of its own is open (one a script that sends the tab
   * to another application opens): reported done, the press was lost in silence, where a click says that the input is held.
   * No verdict where the count cannot be read: the focus is in a frame the driver does not enter, the document left with the press.
   */
  async #arriving(press: () => Promise<void>): Promise<void> {
    const before = await this.#keydowns().catch(() => undefined);
    await press();
    if (before === undefined) return;
    for (let read = 0; ; read++) {
      if (before.frame.detached || before.frame.documentId !== before.document) return;
      const counted = await before.frame.evaluate(() => performance.eventCounts.get("keydown") ?? 0).catch(() => undefined);
      if (counted === undefined || counted > before.counted) return;
      // Chrome counts an event as it dispatches it; the count is read again for a moment all the same before the verdict.
      if (read === 4) throw new Error(`the key press did not reach the page: ${INPUT_HELD}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** The keydown events the document that has the focus counted so far, through the frames that hold the focus; undefined where it cannot be read. */
  async #keydowns(): Promise<{ frame: Frame; document: string; counted: number } | undefined> {
    let frame = this.mainFrame();
    for (;;) {
      const counted = await frame.evaluate(() => (document.activeElement?.matches("iframe, frame, object, embed") === true ? "in a frame" : (performance.eventCounts?.get("keydown") ?? "not counted")));
      if (counted === "not counted") return undefined;
      if (counted !== "in a frame") return { frame, document: frame.documentId, counted };
      const active = await frame.evaluateHandle(() => document.activeElement);
      const inner = (await active.asElement()?.contentFrame()) ?? null;
      await active.dispose();
      if (inner === null) return undefined;
      frame = inner;
    }
  }

  /** Playwright's input epilogue: one round trip, so a navigation the input requested is known; to each session, since the input may have landed in an out-of-process iframe. */
  async flushInput(): Promise<void> {
    await Promise.all([this.session.send("Page.enable"), ...[...this.#children.values()].map((child) => child.session.send("Page.enable").catch(() => undefined))]);
  }

  protected async closeTarget(): Promise<void> {
    await this.#browserContext.browser.closeTarget(this.targetId);
  }

  protected get disconnected(): boolean {
    return this.#browserContext.browser.connection.closed;
  }

  /** `Runtime.callFunctionOn` with the user's function compiled into the declaration: no serializer, no eval. */
  /** What a script command that failed is to its caller: the closed error once the page is gone (a command in flight when its target went), else what the retry loops read. */
  readonly scriptFailed = (err: unknown): ReturnType<typeof rewrite> => rewrite(err instanceof Error ? this.closedOr("page.evaluate", err) : err);

  /** `session` is the one of the target the object or the context is in: its frame's. */
  async callFunction(functionDeclaration: string, args: Protocol.Runtime.CallArgument[], returnByValue: boolean, target: { objectId: string } | { executionContextId: number }, session: Session): Promise<Protocol.Runtime.RemoteObject> {
    this.assertOpen("page.evaluate");
    const { result, exceptionDetails } = await session.send("Runtime.callFunctionOn", { functionDeclaration, arguments: args, returnByValue, awaitPromise: true, userGesture: true, ...target }).catch(this.scriptFailed);
    if (exceptionDetails !== undefined) throw exceptionToError(exceptionDetails);
    return result;
  }

  #handleFrameTree(tree: Protocol.Page.FrameTree): void {
    this.#onFrameAttached(this.session, tree.frame.id, tree.frame.parentId, false);
    // A frame Page.enable's own events already committed keeps its lifecycle.
    if (this.frame(tree.frame.id)?.documentId !== tree.frame.loaderId) this.#onFrameNavigated(this.session, tree.frame);
    for (const child of tree.childFrames ?? []) this.#handleFrameTree(child);
  }

  /**
   * A frame `session` speaks of for the first time, under a frame that lives in it. `said` is true for the event itself: of a
   * frame that has a target of its own, it is the word of its parent's session that the frame is one of that process again,
   * ahead of the target's end (`#onDetachedFromTarget`).
   */
  #onFrameAttached(session: Session, id: string, parentId: string | undefined, said: boolean): void {
    const known = this.frame(id);
    if (known !== undefined) {
      if (!said || known.ownSession === undefined || known.ownSession === session) return;
      for (const child of Array.from(known.children)) this.removeFrame(child);
      known.contextsCleared();
      known.ownSession = undefined;
      return;
    }
    const parent = parentId === undefined ? null : (this.frame(parentId) ?? null);
    if (parentId !== undefined && parent?.session !== session) return;
    this.addFrame(new Frame(this, id, parent));
  }

  #onFrameNavigated(session: Session, f: Protocol.Page.Frame): void {
    this.#onFrameAttached(session, f.id, f.parentId, false);
    const frame = this.frame(f.id);
    if (frame?.session !== session) return;
    for (const child of Array.from(frame.children)) this.removeFrame(child);
    frame.committed(f.url + (f.urlFragment ?? ""), f.name ?? "", f.loaderId);
    if (frame === this.mainFrame()) this.documentCommitted(f.loaderId);
  }

  /**
   * `swap`: the frame is on its way to a target of its own (`#onAttachedToTarget`, before this or after) and keeps its place.
   * A frame that has such a target goes with it (`#onDetachedFromTarget`): what a session says of it here is about the frame
   * as it was before it moved.
   */
  #onFrameDetached(session: Session, id: string, reason: "remove" | "swap"): void {
    const frame = this.frame(id);
    if (frame === undefined || frame.ownSession !== undefined || frame.session !== session) return;
    if (reason === "swap") for (const child of Array.from(frame.children)) this.removeFrame(child);
    else this.removeFrame(frame);
  }

  #onCrashed(): void {
    this.crashed = true;
    this.#browserContext.browser.connection.failSession(this.session.id, "Target crashed");
    this.settle(new Error("Target crashed"));
    this.emit("crash", this);
  }
}
