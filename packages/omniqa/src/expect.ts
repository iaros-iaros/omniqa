import { inspect, isDeepStrictEqual } from "node:util";
import type { LocatorLike, PageLike } from "@omniqa/web";

/** Web-first matchers poll this long by default, as Playwright's did. */
const TIMEOUT = 5_000;
const POLL = 100;

/** `expect.arrayContaining(items)`: equal to any array that holds every item. ponytail: at the top level of `toEqual` only, which is where the writer puts it; a walk of objects and arrays if a test nests it. */
class ArrayContaining {
  readonly items: unknown[];
  constructor(items: unknown[]) {
    this.items = items;
  }
  matches(actual: unknown): boolean {
    return Array.isArray(actual) && this.items.every((item) => actual.some((a) => isDeepStrictEqual(a, item)));
  }
  [inspect.custom](): string {
    return `ArrayContaining ${inspect(this.items)}`;
  }
}

const equal = (actual: unknown, expected: unknown): boolean => (expected instanceof ArrayContaining ? expected.matches(actual) : isDeepStrictEqual(actual, expected));

/** Playwright's failure text: the call, then Expected and Received; a custom message comes first. A plain Error, so the first line of its stack reads `Error: expect(received)…`. */
const failure = (call: string, lines: string[], message?: string): Error => new Error(`${message === undefined ? "" : `${message}\n\n`}expect(received).${call}\n\n${lines.join("\n")}`);

export interface Matchers<T> {
  toBe(expected: T): void;
  toEqual(expected: unknown): void;
  toMatch(expected: string | RegExp): void;
  toContain(item: unknown): void;
  toBeTruthy(): void;
  toBeFalsy(): void;
  toBeDefined(): void;
  toBeUndefined(): void;
  toBeNull(): void;
  toHaveLength(length: number): void;
  toBeLessThan(n: number): void;
  toBeLessThanOrEqual(n: number): void;
  toBeGreaterThan(n: number): void;
  toBeGreaterThanOrEqual(n: number): void;
  not: Matchers<T>;
  rejects: { toThrow(expected?: string | RegExp): Promise<void> };
}

/** The generic matchers: a predicate each, with no argument where the name says it all (toBeTruthy). ponytail: the matchers the tests, the writer and the generator use; the rest of Jest's when one is written. */
const GENERIC: Record<string, (actual: any, expected: any) => boolean> = {
  toBe: (a, e) => Object.is(a, e),
  toEqual: equal,
  toMatch: (a, e) => typeof a === "string" && (typeof e === "string" ? a.includes(e) : e.test(a)),
  toContain: (a, e) => (typeof a === "string" ? a.includes(e) : Array.isArray(a) && a.some((x) => Object.is(x, e))),
  toBeTruthy: (a) => Boolean(a),
  toBeFalsy: (a) => !a,
  toBeDefined: (a) => a !== undefined,
  toBeUndefined: (a) => a === undefined,
  toBeNull: (a) => a === null,
  toHaveLength: (a, e) => a?.length === e,
  toBeLessThan: (a, e) => a < e,
  toBeLessThanOrEqual: (a, e) => a <= e,
  toBeGreaterThan: (a, e) => a > e,
  toBeGreaterThanOrEqual: (a, e) => a >= e,
};

function generic<T>(actual: T, message: string | undefined, not: boolean): Matchers<T> {
  const m = {} as Record<string, unknown>;
  for (const [name, holds] of Object.entries(GENERIC)) {
    const takesArgument = holds.length > 1;
    m[name] = (expected?: unknown): void => {
      if (holds(actual, expected) !== not) return;
      const want = takesArgument ? inspect(expected) : name.replace(/^toBe/, "").toLowerCase();
      throw failure(`${not ? "not." : ""}${name}(${takesArgument ? "expected" : ""})`, [`Expected: ${not ? "not " : ""}${want}`, `Received: ${inspect(actual)}`], message);
    };
  }
  Object.defineProperty(m, "not", { get: () => generic(actual, message, !not) });
  m.rejects = {
    async toThrow(expected?: string | RegExp): Promise<void> {
      let outcome: { threw: true; error: unknown } | { threw: false; value: unknown };
      try {
        outcome = { threw: false, value: await actual };
      } catch (error) {
        outcome = { threw: true, error };
      }
      const text = outcome.threw ? (outcome.error instanceof Error ? outcome.error.message : String(outcome.error)) : "";
      const holds = outcome.threw && (expected === undefined || (typeof expected === "string" ? text.includes(expected) : expected.test(text)));
      if (holds !== not) return;
      throw failure(`${not ? "not." : ""}rejects.toThrow(${expected === undefined ? "" : "expected"})`, [`Expected: ${not ? "not " : ""}${expected === undefined ? "a rejection" : inspect(expected)}`, `Received: ${outcome.threw ? inspect(text) : `resolved with ${inspect(outcome.value)}`}`], message);
    },
  };
  return m as unknown as Matchers<T>;
}

/** Poll `read` until `holds` is the wanted answer, within the timeout (0: no limit; the runner's deadline closes the context, which ends the wait); on expiry the failure names what was last read. */
async function poll(call: string, expected: string, read: () => Promise<unknown>, holds: (value: unknown) => boolean, not: boolean, timeout: number, message?: string, show: (value: unknown) => string = inspect): Promise<void> {
  const deadline = timeout === 0 ? Number.POSITIVE_INFINITY : Date.now() + timeout;
  for (;;) {
    let received: string;
    try {
      const value = await read();
      if (holds(value) !== not) return;
      received = show(value);
    } catch (err) {
      // A closed page or context answers nothing more: the wait ends now, as Playwright's does.
      if (/has been closed/.test((err as Error).message)) throw err;
      received = (err as Error).message.split("\n")[0] as string;
    }
    if (Date.now() >= deadline) throw failure(`${not ? "not." : ""}${call}`, [`Expected: ${not ? "not " : ""}${expected}`, `Received: ${received}`, `Timeout: ${timeout}ms`], message);
    await new Promise((resolve) => setTimeout(resolve, POLL));
  }
}

const normalize = (s: string): string => s.replace(/\s+/g, " ").trim();
const textMatches = (text: unknown, expected: string | RegExp, whole: boolean): boolean => typeof text === "string" && (typeof expected === "string" ? (whole ? normalize(text) === normalize(expected) : normalize(text).includes(normalize(expected))) : expected.test(text));

type Options = { timeout?: number };
type UrlExpectation = string | RegExp | ((url: URL) => boolean);

export interface PageMatchers {
  /** A string is the whole url, or the path with its search and hash when it starts with `/`; a regex tests the url; a predicate gets it parsed. */
  toHaveURL(expected: UrlExpectation, options?: Options): Promise<void>;
  toHaveTitle(expected: string | RegExp, options?: Options): Promise<void>;
  not: PageMatchers;
}

function pageMatchers(page: PageLike, message: string | undefined, not: boolean): PageMatchers {
  const urlHolds = (expected: UrlExpectation) => (value: unknown): boolean => {
    const url = value as string;
    if (typeof expected === "function") return expected(new URL(url));
    if (expected instanceof RegExp) return expected.test(url);
    return url === expected || (expected.startsWith("/") && url.replace(/^[a-z]+:\/\/[^/]*/i, "") === expected);
  };
  return {
    toHaveURL: (expected, o = {}) => poll("toHaveURL(expected)", inspect(expected), async () => page.url(), urlHolds(expected), not, o.timeout ?? TIMEOUT, message),
    toHaveTitle: (expected, o = {}) => poll("toHaveTitle(expected)", inspect(expected), () => page.title(), (title) => textMatches(title, expected, true), not, o.timeout ?? TIMEOUT, message),
    get not() {
      return pageMatchers(page, message, !not);
    },
  };
}

export interface LocatorMatchers {
  toBeVisible(options?: Options & { visible?: boolean }): Promise<void>;
  toBeHidden(options?: Options): Promise<void>;
  /** The one element's inner text, whitespace normalized; ponytail: the first element's when several match, where Playwright refuses in strict mode. */
  toHaveText(expected: string | RegExp, options?: Options): Promise<void>;
  toContainText(expected: string | RegExp, options?: Options): Promise<void>;
  toHaveCount(count: number, options?: Options): Promise<void>;
  not: LocatorMatchers;
}

function locatorMatchers(locator: LocatorLike, message: string | undefined, not: boolean): LocatorMatchers {
  const text = async (): Promise<string> => (await locator.allInnerTexts())[0] ?? "";
  const visibility = (visible: boolean, o: Options) => poll(visible ? "toBeVisible()" : "toBeHidden()", visible ? "visible" : "hidden", () => locator.isVisible(), (v) => v === visible, not, o.timeout ?? TIMEOUT, message, (v) => (v === true ? "visible" : "hidden"));
  return {
    toBeVisible: (o = {}) => visibility(o.visible ?? true, o),
    toBeHidden: (o = {}) => visibility(false, o),
    toHaveText: (expected, o = {}) => poll("toHaveText(expected)", inspect(expected), text, (t) => textMatches(t, expected, true), not, o.timeout ?? TIMEOUT, message),
    toContainText: (expected, o = {}) => poll("toContainText(expected)", inspect(expected), text, (t) => textMatches(t, expected, false), not, o.timeout ?? TIMEOUT, message),
    toHaveCount: (count, o = {}) => poll("toHaveCount(expected)", String(count), () => locator.count(), (n) => n === count, not, o.timeout ?? TIMEOUT, message),
    get not() {
      return locatorMatchers(locator, message, !not);
    },
  };
}

const isPage = (x: unknown): x is PageLike => typeof x === "object" && x !== null && typeof (x as PageLike).goto === "function" && typeof (x as PageLike).title === "function";
const isLocator = (x: unknown): x is LocatorLike => typeof x === "object" && x !== null && typeof (x as LocatorLike).count === "function" && typeof (x as LocatorLike).waitFor === "function";

/**
 * OmniQA's `expect`: the web-first matchers on a page or a locator of either driver (polling to a 5 s default) and the generic
 * ones; `message` is printed first on a failure. Not provided: `expect.soft`, `toHaveScreenshot`, `toMatchSnapshot`,
 * `toMatchAriaSnapshot` (`omniqa migrate` lists their uses).
 */
export function expect(actual: PageLike, message?: string): PageMatchers;
export function expect(actual: LocatorLike, message?: string): LocatorMatchers;
export function expect<T>(actual: T, message?: string): Matchers<T>;
export function expect(actual: unknown, message?: string): PageMatchers | LocatorMatchers | Matchers<unknown> {
  if (isPage(actual)) return pageMatchers(actual, message, false);
  if (isLocator(actual)) return locatorMatchers(actual, message, false);
  return generic(actual, message, false);
}
expect.arrayContaining = (items: unknown[]): ArrayContaining => new ArrayContaining(items);
