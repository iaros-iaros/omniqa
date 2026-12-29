import { Deadline, expireAt, INPUT_HELD, isRetryable, TimeoutError, callLog } from "./errors.ts";
import type { ElementLike, FrameBase, HandleLike, NavigationBarrier, PageBase, Point, Rect } from "./model.ts";

type Pattern = string | { source: string; flags: string };
/** One step of a locator chain, as injected/query.js resolves it; `frame` steps are resolved here, by entering the iframe's frame. */
export type Step =
  | { kind: "css"; selector: string }
  | { kind: "role"; role: string; name?: Pattern; exact?: boolean }
  | { kind: "label" | "placeholder" | "text"; text: Pattern; exact?: boolean }
  | { kind: "testid"; attribute: string; value: string }
  | { kind: "nth"; index: number }
  | { kind: "seen"; seen: Seen | SeenFrame; frame?: true; still?: { ms: number; id: number } }
  | { kind: "held"; id: number }
  | { kind: "frame"; selector: string }
  | { kind: "frame"; seen: SeenFrame };

/**
 * An element as a user sees it, as injected/seen.js describes one and finds it again: its role, its words, and where it
 * stands (the heading it is under, the part of the page it is in, the words beside it, its place among the ones alike).
 * What a recording keeps of an element, as it is: no css selector, no test id, no id and no class name is in it.
 */
export interface Seen {
  role: string;
  name: string;
  [more: string]: unknown;
}

/** An iframe as a user's assistive technology names it, and which of its document's frames it is. */
export interface SeenFrame {
  name: string;
  nth: number;
  of: number;
}

export type ElementState = "attached" | "detached" | "visible" | "hidden";

const pattern = (value: string | RegExp): Pattern => (typeof value === "string" ? value : { source: value.source, flags: value.flags });
const quote = (value: Pattern): string => (typeof value === "string" ? `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'` : `/${value.source}/${value.flags}`);

/** The chain as Playwright prints it in its errors: `locator('input:visible').first()`. */
export function describeSteps(steps: Step[]): string {
  const options = (s: { name?: Pattern; text?: Pattern; exact?: boolean }): string => {
    const parts = [...(s.name === undefined ? [] : [`name: ${quote(s.name)}`]), ...(s.exact === true ? ["exact: true"] : [])];
    return parts.length === 0 ? "" : `, { ${parts.join(", ")} }`;
  };
  return steps
    .map((s) => {
      switch (s.kind) {
        case "css":
          return `locator(${quote(s.selector)})`;
        case "role":
          return `getByRole(${quote(s.role)}${options(s)})`;
        case "label":
          return `getByLabel(${quote(s.text)}${options(s)})`;
        case "placeholder":
          return `getByPlaceholder(${quote(s.text)}${options(s)})`;
        case "text":
          return `getByText(${quote(s.text)}${options(s)})`;
        case "testid":
          return `getByTestId(${quote(s.value)})`;
        case "nth":
          return s.index === 0 ? "first()" : s.index === -1 ? "last()" : `nth(${s.index})`;
        case "seen":
          return `getBySeen(${s.frame === true ? "frame" : (s.seen as Seen).role} ${quote(s.seen.name)})`;
        case "held":
          return "held()";
        case "frame":
          return `frameLocator(${"seen" in s ? `frame ${quote(s.seen.name)}` : quote(s.selector)})`;
      }
    })
    .join(".");
}

/** The last number given to a locator that waits for a place to stand still: each goes by its own looks. */
let waiting = 0;

/** The query steps shared by pages, frames, frame locators and locators. */
export abstract class QueryRoot {
  abstract readonly frame: FrameBase;
  abstract readonly steps: Step[];

  #with(step: Step): Locator {
    return new Locator(this.frame, [...this.steps, step]);
  }

  locator(selector: string): Locator {
    return this.#with({ kind: "css", selector });
  }

  getByRole(role: string, o: { name?: string | RegExp; exact?: boolean } = {}): Locator {
    return this.#with({ kind: "role", role, ...(o.name === undefined ? {} : { name: pattern(o.name) }), ...(o.exact === undefined ? {} : { exact: o.exact }) });
  }

  getByTestId(testId: string, attribute = this.frame.page.context().options.testIdAttribute ?? "data-testid"): Locator {
    return this.#with({ kind: "testid", attribute, value: testId });
  }

  getByLabel(text: string | RegExp, o: { exact?: boolean } = {}): Locator {
    return this.#with({ kind: "label", text: pattern(text), ...(o.exact === undefined ? {} : { exact: o.exact }) });
  }

  getByPlaceholder(text: string | RegExp, o: { exact?: boolean } = {}): Locator {
    return this.#with({ kind: "placeholder", text: pattern(text), ...(o.exact === undefined ? {} : { exact: o.exact }) });
  }

  getByText(text: string | RegExp, o: { exact?: boolean } = {}): Locator {
    return this.#with({ kind: "text", text: pattern(text), ...(o.exact === undefined ? {} : { exact: o.exact }) });
  }

  /**
   * The one element a description of what a user sees means on the page as it is (injected/seen.js); none where the description
   * fits none or several. `still`: of a description by a place, whatever stands there, and only once this locator has found the
   * same element there for that many ms on end, whether it is asked or acts: a list that is still being filled has a first and a
   * last item at every look.
   */
  getBySeen(seen: Seen, o: { still?: number } = {}): Locator {
    return this.#with({ kind: "seen", seen, ...(o.still === undefined ? {} : { still: { ms: o.still, id: ++waiting } }) });
  }

  /** The iframe a description of a frame means (`Locator.seenFrame`): the element itself, where `frameLocator` is what it shows. */
  getFrameBySeen(frame: SeenFrame): Locator {
    return this.#with({ kind: "seen", seen: frame, frame: true });
  }

  /** The frame of an iframe: by a css selector, or by what a recording keeps of one (`Locator.seenFrame`). */
  frameLocator(frame: string | SeenFrame): FrameLocator {
    return new FrameLocator(this.frame, [...this.steps, typeof frame === "string" ? { kind: "frame", selector: frame } : { kind: "frame", seen: frame }]);
  }
}

/** A frame step as the query that finds its iframe in the document around it. */
const hostStep = (step: Step): Step => (step.kind === "frame" && "seen" in step ? { kind: "seen", seen: step.seen, frame: true } : { kind: "css", selector: (step as { selector: string }).selector });

export class FrameLocator extends QueryRoot {
  readonly frame: FrameBase;
  readonly steps: Step[];

  constructor(frame: FrameBase, steps: Step[]) {
    super();
    this.frame = frame;
    this.steps = steps;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Playwright's retry schedule: before attempt n (n ≥ 1) the loop waits WAITS[min(n - 1, 4)] ms. ponytail: a missing element is polled at this cadence too, where Playwright polls per animation frame. */
const WAITS = [0, 20, 100, 100, 500];
/** Playwright's scroll alignments, cycled per attempt: the driver's scrollIntoViewIfNeeded, then the three anchorings that get an element out from under a sticky header or footer. */
const SCROLLS: (ScrollIntoViewOptions | undefined)[] = [undefined, { block: "end", inline: "end" }, { block: "center", inline: "center" }, { block: "start", inline: "start" }];
/** Playwright's words for the states an action waits for: "visible, enabled and stable". */
const describeStates = (states: string[]): string => (states.length === 1 ? (states[0] as string) : `${states.slice(0, -1).join(", ")} and ${states.at(-1)}`);
/** The events of a click a document was given so far, by its own count (the interceptor's `stop` counts the same in the element's document). */
const CLICK_EVENTS_COUNTED = "['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].reduce((n, type) => n + (performance.eventCounts?.get(type) ?? 0), 0)";

/** What an action does once its element is there and in its states: "done", the call-log line of why it retries, or undefined to retry with nothing to log (the deadline passed under it). */
type Act = (handle: ElementLike, attempt: number, note: (line: string) => void, deadline: Deadline) => Promise<"done" | string | undefined>;
/**
 * What an action is given: its time, and what its caller does right `before` it (a replay counts the page's elements), once the element
 * is there and in the states the action waits for. It is given that element, the very one the action is then done on. An attempt that
 * fails (a covered element, one that left the page) is made again, and so is the call: the last one is the one the action followed.
 */
interface Acting<Time = number> {
  timeout?: Time;
  before?: (element: ElementLike) => Promise<unknown>;
}

/** The states a click waits for. */
const CLICKABLE = ["visible", "enabled", "stable"];
/** What a tick reads of its box: whether it is ticked, whether it is a radio button, and whether it has left the page. */
type BoxState = { checked: boolean; radio: boolean; left: boolean };

/** The elements a query resolves to in the frame it ends in; null when a frameLocator's iframe is not there (or lives beyond the driver's reach). */
interface Resolved {
  frame: FrameBase;
  steps: Step[];
}

/** The one element of a query, or why there is none: Playwright's strict mode in one in-page call. */
const ONE = (fn: string): string => `function (injected, steps, arg) { const els = injected.query(document, steps); if (els.length !== 1) return els.length === 0 ? "__none__" : "__many__:" + els.length + ":" + els.slice(0, 3).map((e) => "<" + e.tagName.toLowerCase() + (e.id ? ' id=\\"' + e.id + '\\"' : "") + ">").join(", "); return (${fn})(els[0], arg, injected); }`;

/**
 * A chain of query steps over a frame, resolved afresh at every call (Playwright's semantics): the elements are found in one in-page
 * call, strict mode applies to anything that acts on or reads one element, and the actions wait for the states Playwright waits for.
 */
export class Locator extends QueryRoot {
  readonly frame: FrameBase;
  readonly steps: Step[];

  constructor(frame: FrameBase, steps: Step[]) {
    super();
    this.frame = frame;
    this.steps = steps;
  }

  toString(): string {
    return describeSteps(this.steps);
  }

  first(): Locator {
    return this.nth(0);
  }

  last(): Locator {
    return this.nth(-1);
  }

  nth(index: number): Locator {
    return new Locator(this.frame, [...this.steps, { kind: "nth", index }]);
  }

  get #timeout(): number {
    return this.frame.page.context().timeout;
  }

  /** The frame the chain ends in after entering every frameLocator, and the steps left for it. */
  async #resolve(frame = this.frame, steps = this.steps): Promise<Resolved | null> {
    const i = steps.findIndex((s) => s.kind === "frame");
    if (i === -1) return { frame, steps };
    const own = [...steps.slice(0, i), hostStep(steps[i] as Step)];
    const found = await frame.callInjected("function (injected, steps) { const els = injected.query(document, steps); return els.length === 1 ? els[0] : els.length; }", [own]);
    const handle = found.asElement();
    if (handle === null) {
      await found.dispose();
      if (typeof found.value === "number" && found.value > 1) throw new Error(`Error: strict mode violation: ${describeSteps(own)} resolved to ${found.value} elements`);
      return null;
    }
    const child = await handle.contentFrame();
    await handle.dispose();
    return child === null ? null : this.#resolve(child, steps.slice(i + 1));
  }

  /**
   * One retry loop at Playwright's cadence: `step` answers `true` when done; a navigation under its feet is retried; one deadline
   * ends it with Playwright's TimeoutError (the step reads it too, so nothing acts after the caller was told the time ran out);
   * other errors carry the api's name.
   */
  async #retry(api: string, timeout: number | Deadline | undefined, log: string[], step: (deadline: Deadline, attempt: number) => Promise<boolean>): Promise<void> {
    const deadline = timeout instanceof Deadline ? timeout : new Deadline(timeout ?? this.#timeout);
    // A place that has to stand still is looked at as often as that is counted: 100 ms between two looks at most (`stood` of seen.js).
    const most = this.steps.some((s) => s.kind === "seen" && s.still !== undefined) ? 100 : Infinity;
    const work = async (): Promise<void> => {
      for (let attempt = 0; ; attempt++) {
        if (attempt > 0) await sleep(Math.min(most, WAITS[Math.min(attempt - 1, WAITS.length - 1)] as number));
        try {
          if (await step(deadline, attempt)) return;
        } catch (err) {
          if (!isRetryable(err)) {
            if (err instanceof Error && !err.message.startsWith(`${api}: `)) err.message = `${api}: ${err.message}`;
            throw err;
          }
        }
        if (deadline.passed) throw new TimeoutError(`${api}: Timeout ${deadline.ms}ms exceeded.${callLog(log)}`);
      }
    };
    await expireAt(work(), deadline, api, () => log);
  }

  /**
   * The matches as `fn(elements, arg)` renders them by value; `fallback` when the frame is not there. A navigation under the
   * query is no answer: the next document is asked, at #retry's cadence, for five seconds at most and less where the locator's
   * timeout is shorter. A replay counts a recorded element's matches while a page redirects, and one count cut off by a
   * redirect ended its wait. The bound is the read's own: a test's context has no default timeout, and a read that was asked
   * again for as long as that allows never came back (a frame that is gone, a page that never stops navigating), so the wait
   * around it could not reach its own timeout.
   */
  async #all<R>(fn: string, arg: unknown, fallback: R): Promise<R> {
    const deadline = new Deadline(this.#timeout <= 0 ? 5_000 : Math.min(this.#timeout, 5_000));
    for (let attempt = 0; ; attempt++) {
      try {
        const resolved = await this.#resolve();
        if (resolved === null) return fallback;
        return (await resolved.frame.evaluateInjected(`function (injected, steps, arg) { return (${fn})(injected.query(document, steps), arg, injected); }`, [resolved.steps, arg])) as R;
      } catch (err) {
        // A frame that is gone has no next document to ask.
        if (!isRetryable(err) || /Frame was detached/.test((err as Error).message) || deadline.passed) throw err;
        await sleep(WAITS[Math.min(attempt, WAITS.length - 1)] as number);
      }
    }
  }

  async count(): Promise<number> {
    return this.#all("(els) => els.length", undefined, 0);
  }

  allInnerTexts(): Promise<string[]> {
    return this.#all("(els) => els.map((e) => e.innerText)", undefined, []);
  }

  allTextContents(): Promise<string[]> {
    return this.#all("(els) => els.map((e) => e.textContent ?? '')", undefined, []);
  }

  /**
   * Exactly one element, waited for up to `timeout` as Playwright waits for a locator to resolve; two or more are a strict mode
   * violation at once. `fn(element, arg, injected)` runs on it by value, or (`asHandle`) returns a handle.
   */
  async #one(api: string, timeout: number | Deadline | undefined, fn: string, arg: unknown, asHandle: boolean): Promise<{ value: unknown; handle: HandleLike | undefined; frame: FrameBase }> {
    let result: { value: unknown; handle: HandleLike | undefined; frame: FrameBase } | undefined;
    await this.#retry(api, timeout, [`waiting for ${describeSteps(this.steps)}`], async () => {
      const resolved = await this.#resolve();
      if (resolved === null) return false;
      const args = [resolved.steps, arg];
      const handle = asHandle ? await resolved.frame.callInjected(ONE(fn), args) : undefined;
      const value = asHandle ? (handle as HandleLike).value : await resolved.frame.evaluateInjected(ONE(fn), args);
      const marker = typeof value === "string" ? value : "";
      if (marker.startsWith("__many__:")) {
        await handle?.dispose();
        const [, n, preview] = marker.split(":", 3);
        throw new Error(`${api}: Error: strict mode violation: ${describeSteps(this.steps)} resolved to ${n} elements: ${preview}`);
      }
      if (marker === "__none__") {
        await handle?.dispose();
        return false;
      }
      result = { value, handle, frame: resolved.frame };
      return true;
    });
    return result as { value: unknown; handle: HandleLike | undefined; frame: FrameBase };
  }

  async evaluate<R>(fn: (element: any, arg: any) => R, arg?: unknown, o: { timeout?: number } = {}): Promise<R> {
    return (await this.#one("locator.evaluate", o.timeout, `(el, arg) => (${fn.toString()})(el, arg)`, arg, false)).value as R;
  }

  async evaluateHandle(fn: (element: any, arg: any) => unknown, arg?: unknown, o: { timeout?: number } = {}): Promise<HandleLike> {
    return (await this.#one("locator.evaluateHandle", o.timeout, `(el, arg) => (${fn.toString()})(el, arg)`, arg, true)).handle as HandleLike;
  }

  /** The one element as a handle for the driver's element commands, in its frame. */
  async elementHandle(o: { timeout?: number } = {}): Promise<ElementLike> {
    return ((await this.#one("locator.elementHandle", o.timeout, "(el) => el", undefined, true)).handle as HandleLike).asElement() as ElementLike;
  }

  async getAttribute(name: string, o: { timeout?: number } = {}): Promise<string | null> {
    return (await this.#one("locator.getAttribute", o.timeout, "(el, name) => el.getAttribute(name)", name, false)).value as string | null;
  }

  async textContent(o: { timeout?: number } = {}): Promise<string | null> {
    return (await this.#one("locator.textContent", o.timeout, "(el) => el.textContent", undefined, false)).value as string | null;
  }

  async innerText(o: { timeout?: number } = {}): Promise<string> {
    return (await this.#one("locator.innerText", o.timeout, "(el) => el.innerText", undefined, false)).value as string;
  }

  async isChecked(o: { timeout?: number } = {}): Promise<boolean> {
    return (await this.#one("locator.isChecked", o.timeout, "(el, _, injected) => injected.elementState(el, 'checked')", undefined, false)).value as boolean;
  }

  /** Whether the one element is visible; false when none matches (no waiting, as in Playwright). */
  async isVisible(): Promise<boolean> {
    const states = await this.#all("(els, _, injected) => els.map((e) => injected.elementState(e, 'visible'))", undefined, [] as boolean[]);
    if (states.length > 1) throw new Error(`locator.isVisible: Error: strict mode violation: ${describeSteps(this.steps)} resolved to ${states.length} elements`);
    return states[0] === true;
  }

  /** The first line of Playwright's aria snapshot of the one element, `- role "name"`: what locators.ts's ariaOf reads. ponytail: the one line, not the tree; the tree comes when something reads it. */
  async ariaSnapshot(o: { timeout?: number } = {}): Promise<string> {
    return (await this.#one("locator.ariaSnapshot", o.timeout, "(el, _, injected) => injected.ariaLine(el)", undefined, false)).value as string;
  }

  /**
   * What a user sees of the one element, to find it again by (`getBySeen`); null for an element that is no control of the page as
   * a user sees it. `by`: the item of its list is what is kept, counted from the list's start (`place`) or from its end (`end`),
   * with both counts where the other end may have been meant, and null where it is in no list. `around`: of an element that is no control itself,
   * the control around it; and null where what would be kept does not find that control on the page as it is (one of several that
   * nothing tells apart): for a caller that replaces what it had by this. `step`: the words of the step that acts on it: of one of
   * several alike that nothing beside it tells apart, the texts around it that those words cover are kept too.
   */
  async seen(o: { by?: "place" | "end"; around?: boolean; step?: string; timeout?: number } = {}): Promise<Seen | null> {
    return (await this.#one("locator.seen", o.timeout, "(el, o, injected) => injected.seen.describe(el, o)", { ...(o.by === undefined ? {} : { by: o.by }), ...(o.step === undefined ? {} : { step: o.step }), around: o.around === true }, false)).value as Seen | null;
  }

  /** What is kept of the one iframe, for `frameLocator`; null for an element that is no frame the page shows. */
  async seenFrame(o: { timeout?: number } = {}): Promise<SeenFrame | null> {
    return (await this.#one("locator.seenFrame", o.timeout, "(el, _, injected) => injected.seen.describeFrame(el)", undefined, false)).value as SeenFrame | null;
  }

  /**
   * Why the chain finds no one element now, in words; null where it finds one. A step by what a user sees says why its
   * description fits none (`3 read "Remove", one when recorded`), a frame on the way that its iframe is not there. Asked
   * once, with no waiting: a page on its way to another document has no answer but that.
   */
  async missing(): Promise<string | null> {
    const why = "function (injected, steps) { const els = injected.query(document, steps); if (els.length === 1) return null; const last = steps[steps.length - 1]; const found = last && last.kind === 'seen' ? (last.frame === true ? injected.seen.findFrame(last.seen) : injected.seen.find(last.seen)) : null; return found === null ? els.length + ' elements' : (found.why || (last.still ? 'its list is still changing: nothing has stood at its place for ' + last.still.ms + ' ms on end' : 'it is outside of what it is looked for in')); }";
    try {
      let frame = this.frame;
      let steps = this.steps;
      for (;;) {
        const i = steps.findIndex((s) => s.kind === "frame");
        if (i === -1) return (await frame.evaluateInjected(why, [steps])) as string | null;
        const own = [...steps.slice(0, i), hostStep(steps[i] as Step)];
        const said = (await frame.evaluateInjected(why, [own])) as string | null;
        if (said !== null) return `its frame: ${said}`;
        const found = await frame.callInjected("function (injected, steps) { const els = injected.query(document, steps); return els.length === 1 ? els[0] : null; }", [own]);
        const child = (await found.asElement()?.contentFrame()) ?? null;
        await found.dispose();
        if (child === null) return "its frame is not on the page";
        frame = child;
        steps = steps.slice(i + 1);
      }
    } catch (err) {
      if (!isRetryable(err)) throw err;
      return "the page is on its way to another document";
    }
  }

  async boundingBox(o: { timeout?: number } = {}): Promise<Rect | null> {
    const handle = await this.elementHandle(o);
    try {
      return await handle.boundingBox();
    } finally {
      await handle.dispose();
    }
  }

  /** Resolves once the element is in `state` (default visible): attached, detached, visible or hidden. */
  async waitFor(o: { state?: ElementState; timeout?: number } = {}): Promise<void> {
    const state = o.state ?? "visible";
    await this.#retry("locator.waitFor", o.timeout, [`waiting for ${describeSteps(this.steps)} to be ${state}`], async () => {
      const result = await this.#all("(els, state, injected) => { if (state === 'attached') return els.length > 0 ? (els.length === 1 ? true : els.length) : false; if (state === 'detached') return els.length === 0; const visible = els.filter((e) => injected.elementState(e, 'visible')); if (state === 'visible') return visible.length === 0 ? false : (els.length === 1 ? true : els.length); return visible.length === 0; }", state, state === "detached" || state === "hidden");
      if (typeof result === "number") throw new Error(`locator.waitFor: Error: strict mode violation: ${describeSteps(this.steps)} resolved to ${result} elements`);
      return result === true;
    });
  }

  /**
   * Playwright's action loop: resolve the one element (strict), check `states` in-page (`checkElementStates`, stability included),
   * call the caller's `before`, run `act`; a miss, a missing state or an outcome line is logged and the attempt retried at
   * Playwright's cadence until the timeout. The log's last such line is why the time ran out: `replay` of the web engine reads there
   * that there was no element to act on.
   */
  async #action(name: string, o: Acting<number | Deadline>, states: string[], act: Act, api = `locator.${name}`): Promise<void> {
    const looking = `waiting for ${describeSteps(this.steps)}`;
    const log = [looking];
    let lastLine = looking;
    const note = (line: string): void => {
      if (line !== lastLine) log.push(line);
      lastLine = line;
    };
    await this.#retry(api, o.timeout, log, async (deadline, attempt) => {
      const resolved = await this.#resolve();
      if (resolved === null) {
        note(looking);
        return false;
      }
      const found = await resolved.frame.callInjected(`function (injected, steps) { const els = injected.query(document, steps); if (els.length !== 1) return els.length === 0 ? "__none__" : "__many__:" + els.length; return els[0]; }`, [resolved.steps]);
      const marker = typeof found.value === "string" ? found.value : "";
      if (marker.startsWith("__many__:")) throw new Error(`${api}: Error: strict mode violation: ${describeSteps(this.steps)} resolved to ${marker.slice(9)} elements`);
      const handle = found.asElement();
      if (marker === "__none__" || handle === null) {
        await found.dispose();
        note(looking);
        return false;
      }
      const attached = () => handle.evaluate((element: Element) => element.isConnected);
      note(attempt === 0 ? `attempting ${name} action` : `retrying ${name} action`);
      try {
        if (states.length > 0) {
          note(`waiting for element to be ${describeStates(states)}`);
          const missing = await this.#checkStates(handle, states);
          if (missing === "error:notconnected") {
            note("element is not attached to the DOM");
            return false;
          }
          if (missing !== undefined) {
            note(`element is not ${missing}`);
            return false;
          }
          note(`element is ${describeStates(states)}`);
        }
        // Nothing acts once the caller was told the time ran out: the one clock both sides read.
        if (deadline.passed) return false;
        // ponytail: a click still scrolls to its element and looks what is at its point after this; what the page does in those
        // milliseconds is after the call. Call it right before the events if that is ever taken for what the click did.
        if (o.before !== undefined) {
          await o.before(handle);
          if (deadline.passed) return false;
          // The page may have put another element in its place meanwhile. A click finds that out by itself; a value would be typed into
          // whatever has the focus, and a choice made where nobody sees it.
          if (!(await attached())) {
            note("element is not attached to the DOM");
            return false;
          }
        }
        const outcome = await act(handle, attempt, note, deadline);
        if (outcome === "done") return true;
        // One that left while it was acted on has no box to click either: that it left is why.
        if (outcome !== undefined) note((await attached()) ? outcome : "element is not attached to the DOM");
        return false;
      } finally {
        await handle.dispose();
      }
    });
  }

  /** The in-page checkElementStates on the element: undefined when every state holds, else the missing state or "error:notconnected". */
  async #checkStates(handle: ElementLike, states: string[]): Promise<string | undefined> {
    return (await handle.evaluateInjected("function (injected, states) { return injected.checkElementStates(this, states).then((r) => (r && r.missingState) || r); }", [states])) as string | undefined;
  }

  /**
   * Playwright's clickable point: the first content quad with an area on the screen, its middle on the screen, and where the screen
   * starts in the page's viewport (`screen`). The two are one but on a phone whose page is wider than its screen: Chrome lays such a
   * page out in a viewport as large as the screen shows of it zoomed out all the way, shows the screen's part of it, and moves
   * the screen when an element is scrolled into view. The browser tells an element's quads on the screen and takes a pointer's
   * place there; a script of the page asks what is at a point of the page's viewport. Asked at the screen's point, the hit test
   * before a click on a bar at the bottom of such a page found the page's content a hundred pixels above the bar, and no click
   * was made.
   */
  async #clickablePoint(handle: ElementLike): Promise<{ point: Point; screen: Point } | "element is not visible" | "element is outside of the viewport"> {
    const [quads, shown] = await Promise.all([handle.contentQuads(), handle.frame.page.mainFrame().evaluate(() => {
      const visual = window.visualViewport;
      return visual === null || visual === undefined ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight } : { left: visual.offsetLeft, top: visual.offsetTop, width: visual.width, height: visual.height };
    })]);
    if (quads === null || quads.length === 0) return "element is not visible";
    const clipped = quads.map((q) => q.map((p) => ({ x: Math.min(Math.max(p.x, 0), shown.width), y: Math.min(Math.max(p.y, 0), shown.height) })));
    const area = (quad: Point[]) => Math.abs(quad.reduce((sum, p, i) => sum + (p.x * (quad[(i + 1) % 4] as Point).y - (quad[(i + 1) % 4] as Point).x * p.y) / 2, 0));
    const quad = clipped.find((q) => area(q) > 0.99);
    if (quad === undefined) return "element is outside of the viewport";
    const centre = { x: quad.reduce((s, p) => s + p.x, 0) / 4, y: quad.reduce((s, p) => s + p.y, 0) / 4 };
    return { point: { x: Math.trunc(centre.x * 100) / 100, y: Math.trunc(centre.y * 100) / 100 }, screen: { x: shown.left, y: shown.top } };
  }

  /** Arms the in-page hit-target interceptor on the element: a handle to stop it, or the log line when the element is gone or something covers `hitPoint`. */
  async #interceptor(handle: ElementLike, events: "mouse" | "hover", hitPoint: Point | undefined): Promise<HandleLike | string> {
    const armed = await handle.callInjected("function (injected, action, hitPoint) { return injected.setupHitTargetInterceptor(this, action, hitPoint); }", [events, hitPoint ?? null]);
    if (typeof armed.value === "string") {
      await armed.dispose();
      return armed.value === "error:notconnected" ? "element is not attached to the DOM" : `${armed.value} intercepts pointer events`;
    }
    return armed;
  }

  /** Stops the interceptor: "done", or the preview of what the first event hit instead. A page the action navigated away from cannot answer; that counts as done, as in Playwright. */
  async #stopInterceptor(interceptor: HandleLike): Promise<string> {
    try {
      const result = await interceptor.evaluate((i: { stop(): string | { hitTargetDescription: string } }) => i.stop());
      return typeof result === "string" ? result : result.hitTargetDescription;
    } catch {
      return "done";
    } finally {
      await interceptor.dispose().catch(() => undefined);
    }
  }

  /**
   * Playwright's pointer action, on an element in the states it needs: the scroll alignment of the attempt, the clickable point, the hit-target
   * check before and during the trusted events, then the navigation wait when `waitAfter`. ponytail: an element in an iframe gets no
   * check at its point before the events (Playwright translates the point into the frame and checks the parent chain); the
   * interceptor checks the events' own points, which the browser delivers in the frame's coordinates.
   */
  #pointer(name: string, o: { waitAfter: boolean; events: "mouse" | "hover" }, perform: (point: Point, handle: ElementLike) => Promise<void>, api = `locator.${name}`): Act {
    return async (handle, attempt, note, deadline) => {
      const page = handle.frame.page;
      note("scrolling into view if needed");
      const scrolled = await handle.scrollIntoViewIfNeeded(SCROLLS[attempt % SCROLLS.length]);
      if (scrolled !== "done") return scrolled;
      note("done scrolling");
      const clickable = await this.#clickablePoint(handle);
      if (typeof clickable === "string") return clickable;
      const { point, screen } = clickable;
      // The point as a script of the page asks for it.
      const inPage = { x: point.x + screen.x, y: point.y + screen.y };
      const covered = await this.#frameOwnerHit(handle.frame, inPage);
      if (covered !== undefined) return covered;
      const interceptor = await this.#interceptor(handle, o.events, handle.frame.parentFrame() === null ? inPage : undefined);
      if (typeof interceptor === "string") return interceptor;
      const barrier = o.waitAfter ? page.navigationBarrier() : undefined;
      let stopped = false;
      try {
        // Nothing is dispatched once the caller was told the time ran out: the scroll, the point and the hit test took theirs.
        if (deadline.passed) return undefined;
        // ponytail: a hover is not told apart this way, its interceptor answers done where no event came; the same count if a hover into a new frame is ever seen to miss.
        const around = o.events === "mouse" ? await this.#countedAround(handle.frame) : undefined;
        note(`performing ${name} action`);
        await perform(point, handle);
        stopped = true;
        const hit = await this.#stopInterceptor(interceptor);
        if (hit === "error:noevents") {
          // The page around the frame was given the events: the frame had only just come, and nothing in it was clicked. Made again.
          if (around !== undefined && ((await this.#countedAround(handle.frame)) ?? 0) > around) return `the frame had not taken the pointer yet: the page around it was given the ${name}`;
          // Reported done, such a click let an agent click until its budget ended and a replay fail at a later assert. It is not made
          // again: the tab's input stays held, and where the verdict were ever wrong a second click would be a second order.
          throw new Error(`${api}: the ${name}'s events did not reach the page: ${INPUT_HELD}`);
        }
        if (hit !== "done") return `${hit} intercepts pointer events`;
        note(`${name} action done`);
        if (barrier !== undefined && !(await this.#settleNavigations(page, barrier, note, deadline))) return undefined;
        return "done";
      } finally {
        // An input that threw (the page closed, a protocol error) must not leave the interceptor armed in the page.
        if (!stopped) await this.#stopInterceptor(interceptor);
        barrier?.dispose();
      }
    };
  }

  /**
   * How many of a click's events the documents around a frame were given so far, by their own count; undefined for an element of
   * the page's own document, or where one of them cannot say. A frame of another site is another process, and the browser sends a
   * pointer there once that process has said where the frame is: until then a click at the frame's place goes to the frame's
   * element in the page around it. Seen on about one first click in thirteen into such a frame in a tab that had just opened, on
   * an idle machine, and reported as an input that is held.
   */
  async #countedAround(frame: FrameBase): Promise<number | undefined> {
    let counted: number | undefined;
    try {
      for (let around = frame.parentFrame(); around !== null; around = around.parentFrame()) counted = (counted ?? 0) + (await around.evaluate<number>(CLICK_EVENTS_COUNTED));
    } catch {
      return undefined;
    }
    return counted;
  }

  /**
   * For an element in a frame of the main frame: what is at `point` in the main document must be the iframe element, or an overlay
   * over the iframe is named. ponytail: one level, where the point needs no translation (the payment-iframe case); deeper frames
   * need Playwright's _checkFrameIsHitTarget translation.
   */
  async #frameOwnerHit(frame: FrameBase, point: Point): Promise<string | undefined> {
    const parent = frame.parentFrame();
    if (parent === null || parent.parentFrame() !== null) return undefined;
    const owner = await frame.ownerElement();
    if (owner === null) return "element is not attached to the DOM";
    try {
      const hit = await owner.evaluateInjected("function (injected, point) { const r = injected.expectHitTarget(point, this); return r === 'done' ? r : r.hitTargetDescription; }", [point]);
      return hit === "done" ? undefined : `${hit} intercepts pointer events`;
    } catch (err) {
      if (isRetryable(err)) return "element is not attached to the DOM";
      throw err;
    } finally {
      await owner.dispose();
    }
  }

  /** After an input that may have requested a navigation: Playwright's input epilogue (one round trip, so the request is known), then the barrier's wait for it to commit or fail; false once the deadline passed instead (the loop reports the timeout). */
  async #settleNavigations(page: PageBase, barrier: NavigationBarrier, note: (line: string) => void, deadline: Deadline): Promise<boolean> {
    note("waiting for scheduled navigations to finish");
    await page.flushInput().catch(() => undefined);
    const settled = await expireAt(barrier.wait().then(() => true), deadline, "barrier").catch(() => false);
    if (settled) note("navigations have finished");
    return settled;
  }

  async click(o: Acting = {}): Promise<void> {
    await this.#action("click", o, CLICKABLE, this.#click(true));
  }

  /** `waitAfter`: wait for a navigation the click requested to commit (Playwright's default for click; check and uncheck click without it by default, under their own name and deadline). */
  #click(waitAfter: boolean, api?: string): Act {
    return this.#pointer("click", { waitAfter, events: "mouse" }, (point, handle) => handle.frame.page.mouse.click(point.x, point.y), api);
  }

  async hover(o: { timeout?: number } = {}): Promise<void> {
    await this.#action("hover", o, ["visible", "stable"], this.#pointer("hover", { waitAfter: false, events: "hover" }, (point, handle) => handle.frame.page.mouse.move(point.x, point.y)));
  }

  async fill(value: string, o: Acting = {}): Promise<void> {
    await this.#action("fill", o, ["visible", "enabled", "editable"], async (handle, _attempt, _note, deadline) => {
      const result = await handle.evaluateInjected("function (injected, value) { return injected.fill(this, value); }", [value]);
      if (result === "needsinput") {
        if (deadline.passed) return undefined;
        if (value === "") await handle.frame.page.keyboard.press("Delete");
        else await handle.frame.page.keyboard.insertText(value);
      }
      return "done";
    });
  }

  clear(o: { timeout?: number } = {}): Promise<void> {
    return this.fill("", o);
  }

  async press(key: string, o: Acting = {}): Promise<void> {
    await this.#action("press", o, [], async (handle, _attempt, note, deadline) => {
      const page = handle.frame.page;
      const barrier = page.navigationBarrier();
      try {
        const focused = await handle.evaluateInjected("function (injected) { return injected.focusNode(this, true); }", []);
        if (focused !== "done") return "element is not attached to the DOM";
        if (deadline.passed) return undefined;
        // Said before the key, as a click says it before its events: the browser may answer the key only once the document it leads to
        // is there, and a caller whose time ran out meanwhile reads here that the press was made.
        note("performing press action");
        await page.keyboard.press(key);
        if (!(await this.#settleNavigations(page, barrier, note, deadline))) return undefined;
        return "done";
      } finally {
        barrier.dispose();
      }
    });
  }

  /**
   * Playwright's _setChecked: the state read, the click (without the navigation wait, unless the caller asks for it), the state read
   * again; one deadline under the api's own name. The click is made and judged on one element: a page may move an item with its tick,
   * and by the time of the click another may stand where the state was read, which a click would turn round. One that left the page
   * with the click is read again only where the locator finds it right there (a list drawn anew): a page that swaps a chosen option
   * for its summary has nothing left to read, and is not waited for.
   */
  async #setChecked(name: string, checked: boolean, o: Acting & { waitAfter?: boolean }): Promise<void> {
    const api = `locator.${name}`;
    const deadline = new Deadline(o.timeout ?? this.#timeout);
    const read = "(el, _, injected) => { const target = injected.retarget(el, 'follow-label'); return { checked: injected.elementState(el, 'checked'), radio: target !== null && target.nodeName === 'INPUT' && target.type === 'radio', left: !el.isConnected }; }";
    const state = async (): Promise<BoxState> => (await this.#one(api, deadline, read, undefined, false)).value as BoxState;
    const before = await state();
    if (before.checked === checked) return;
    if (!checked && before.radio) throw new Error(`${api}: Cannot uncheck radio button. Radio buttons can only be unchecked by selecting another radio button in the same group.`);
    const click = this.#click(o.waitAfter === true, api);
    let after = before;
    await this.#action("click", { ...o, timeout: deadline }, CLICKABLE, async (handle, attempt, note, by) => {
      const own = async (): Promise<BoxState> => (await handle.evaluateInjected(`function (injected) { return (${read})(this, undefined, injected); }`, [])) as BoxState;
      after = await own();
      if (after.checked === checked) return "done";
      const outcome = await click(handle, attempt, note, by);
      // A document that went with the click took its box along. Thrown on, the loop would look for the box in the next one and click again.
      if (outcome === "done") after = await own().catch(() => ({ ...after, left: true }));
      return outcome;
    }, api);
    if (after.left) {
      if ((await this.count()) !== 1) return;
      after = await state();
    }
    if (after.checked !== checked) throw new Error(`${api}: Clicking the checkbox did not change its state`);
  }

  check(o: Acting & { waitAfter?: boolean } = {}): Promise<void> {
    return this.#setChecked("check", true, o);
  }

  uncheck(o: Acting & { waitAfter?: boolean } = {}): Promise<void> {
    return this.#setChecked("uncheck", false, o);
  }

  /** `selectOption("x")` matches a value or a label; `{ label }` and `{ value }` one of them; the selected values come back. */
  async selectOption(values: string | string[] | { label?: string; value?: string } | { label?: string; value?: string }[], o: Acting = {}): Promise<string[]> {
    const wanted = (Array.isArray(values) ? values : [values]).map((v) => (typeof v === "string" ? { valueOrLabel: v } : v));
    let selected: string[] = [];
    await this.#action("selectOption", o, ["visible", "enabled"], async (handle) => {
      const result = await handle.evaluateInjected("function (injected, wanted) { return injected.selectOptions(this, wanted); }", [wanted]);
      if (result === "error:optionsnotfound") return "did not find some options";
      if (result === "error:optionnotenabled") return "option being selected is not enabled";
      selected = result as string[];
      return "done";
    });
    return selected;
  }

  async setInputFiles(files: string | string[], o: Acting = {}): Promise<void> {
    await this.#action("setInputFiles", o, [], async (handle) => {
      await handle.setInputFiles(Array.isArray(files) ? files : [files]);
      return "done";
    });
  }
}
