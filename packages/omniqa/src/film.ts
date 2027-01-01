import { basename } from "node:path";
import type { Act, Agent, Picture } from "@omniqa/core";

/**
 * The film of one attempt of a test: its steps in the test's own words, a frame for each action and each assert, the
 * last lines of the console and the network, the requests it sent. Kept in memory while the attempt runs; an attempt
 * that fails writes it, and the failure report draws it. A test that passes drops it.
 */

/** A step's number in a line, and the steps function it is a step of where it is one's: `2`, `2 of addToCart`. */
export const PLACE = /\d+(?: of [A-Za-z_$][\w$]*)?/.source;

/** A step as the agent reports it: `omniqa: planned step 2 ("click \"Add\"") on desktop: 2 model calls`. The verb, the number (`2 of addToCart` for a step of a steps function), the step's words. */
export const STEP = new RegExp(`^omniqa: (planned|verified|re-verified|healed|re-recorded|recorded the reactions of|recorded|converted) step (${PLACE}) \\("((?:[^"\\\\]|\\\\.)*)"\\)`);

export interface Frame {
  /** The step the frame is of; none for the page as a test ended outside its steps. */
  step?: number;
  /** The frame's second line: what was done, or why it failed. The first is its step's sentence. */
  caption: string;
  /** Where the action lands, in the picture's pixels. */
  point?: { x: number; y: number };
  /** Absent where the screen could not be read. */
  picture?: Picture;
  /** The attempt that was refused or that failed: drawn in red. */
  failed?: true;
}

export interface FilmStep {
  /** Its place in the film, which a frame names it by. */
  n: number;
  /** Its number as the run says it, where that is not its place in the film: a step of a steps function, by its number in the function, and a step of the test after such a call, the call being one of the test's steps. */
  at?: number;
  /** The steps function it is a step of (`agent.steps.<name>()`). */
  of?: string;
  kind: "do" | "assert";
  sentence: string;
  /** replayed, or what the agent reported of it: planned, recorded, healed, verified, re-verified. Empty for a step that asked the model and reported nothing: one that failed on the way. */
  how: string;
  calls: number;
  ms: number;
  ok: boolean;
  /** Why it failed, without the step it names. */
  reason?: string;
}

export interface Film {
  steps: FilmStep[];
  frames: Frame[];
  console: { type: string; text: string }[];
  network: { method: string; url: string; status?: number; failure?: string }[];
  requests: { method: string; path: string; status: number; label?: string }[];
}

/** A step's number as the run's lines say it: `3`, `2 of addToCart`. */
export const stepNumber = (step: Pick<FilmStep, "n" | "at" | "of">): string => `${step.at ?? step.n}${step.of === undefined ? "" : ` of ${step.of}`}`;

const FRAMES = 40;
const CONSOLE = 50;
const NETWORK = 100;
const REQUESTS = 200;

/** The last `max` of a list: a film is what led to the failure, not the whole run. */
const keep = <T>(list: T[], item: T, max: number): void => {
  list.push(item);
  if (list.length > max) list.shift();
};

const quoted = (text: string): string => JSON.stringify(text);
const sentence = (text: string): string => text.slice(0, 1).toUpperCase() + text.slice(1);

/** An action as a person would say it: `Click "Add to cart"`, `Fill "Coupon" with "WELCOME10"`; a refused attempt with its reason after it. */
export function caption(act: Act): string {
  const on = act.name === undefined || act.name === "" ? "" : ` ${quoted(act.name)}`;
  const value = act.value ?? "";
  const said: Record<Act["verb"], string> = {
    click: `Click${on}`,
    fill: `Fill${on} with ${quoted(value)}`,
    select: `Choose ${quoted(value)}${on === "" ? "" : ` in${on}`}`,
    check: `${value === "off" ? "Uncheck" : "Check"}${on}`,
    upload: `Upload ${quoted(basename(value))}${on === "" ? "" : ` to${on}`}`,
    press: `Press ${value}`,
    navigate: value === "" ? "Open it again" : `Go to ${value}`,
    scroll: `Scroll ${value === "" ? "down" : value}`,
    wait: "Wait for the page",
  };
  return `${said[act.verb]}${act.refused === undefined ? "" : `: ${act.refused}`}`;
}

/**
 * Why a step failed, without the step it names: `assertion failed at step 5 ("the total is 80") on desktop: the cart shows
 * Total: 90` is `the cart shows Total: 90` (the row is the assert that failed already), `blocked at step 1 ("pay"): the
 * button is covered` is `blocked: the button is covered`. Any other error is its first line.
 */
export function reasonOf(error: string): string {
  const first = (error.split("\n")[0] as string).replace(/^\w*Error(?: \[\w+\])?: /, "");
  const at = new RegExp(`^(.*?) at step ${PLACE} \\("(?:[^"\\\\]|\\\\.)*"\\)(?: on [^:;]+?)?(?:[:;] ?|$)([^]*)$`).exec(first);
  if (at === null) return first;
  const [, what = "", why = ""] = at;
  return what === "assertion failed" && why !== "" ? why : why === "" ? what : `${what}: ${why}`;
}

export interface FilmOptions {
  /** The run's redactor: no caption, reason or line keeps a secret's value. */
  redact: (text: string) => string;
  /** The attempt's model calls so far. */
  calls: () => number;
  /** The screen now, for a frame no action brings: an assert's end, the page as a step or the test failed. */
  snap: () => Promise<Picture | undefined>;
  now?: () => number;
}

export function createFilm(o: FilmOptions): {
  /** What an engine's `film` option takes. */
  frame(act: Act): void;
  /** The agent with its steps on film: which one runs, how long it took, what it cost, how it ended. */
  agent(agent: Agent): Agent;
  /** The call of a steps function: one step of the test, and the steps `run` does are the function's, counted from its first. */
  within<T>(name: string, run: () => Promise<T>): Promise<T>;
  /** A line the agent reported: its verb says how the running step was done. */
  noted(message: string): void;
  console(type: string, text: string): void;
  network(method: string, url: string, status?: number, failure?: string): void;
  request(method: string, path: string, status: number, label?: string): void;
  /** The attempt failed: where its film does not end on a red frame already (the test's own code failed, not a step), the page as it was left. */
  ended(error: string): Promise<void>;
  film(): Film;
} {
  const now = o.now ?? Date.now;
  const steps: FilmStep[] = [];
  const frames: Frame[] = [];
  const lines: Film["console"] = [];
  const network: Film["network"] = [];
  const requests: Film["requests"] = [];
  let running: { n: number; how: string } | undefined;
  /** The test's steps so far as the run counts them, a call of a steps function one of them; and the function that runs, with its steps so far. */
  let place = 0;
  let inside: { name: string; n: number } | undefined;
  const snap = (): Promise<Picture | undefined> => o.snap().catch(() => undefined);

  const step = (kind: FilmStep["kind"], run: (words: string) => Promise<void>) => async (words: string): Promise<void> => {
    const n = steps.length + 1;
    const at = inside === undefined ? ++place : ++inside.n;
    const of = inside?.name;
    const [started, before] = [now(), o.calls()];
    running = { n, how: "replayed" };
    let failure: unknown;
    try {
      await run(words);
    } catch (err) {
      failure = err;
    }
    const ok = failure === undefined;
    // The agent got the words as the test wrote them; the film keeps them as a report may show them.
    const said = o.redact(words);
    const reason = ok ? undefined : reasonOf(o.redact(failure instanceof Error ? failure.message : String(failure)));
    // An assert ends on a frame either way; a step that failed ends on the page as it was left.
    if (kind === "assert" || !ok) {
      const picture = await snap();
      keep(frames, { step: n, caption: reason === undefined ? `✓ ${sentence(said)}` : `✗ ${sentence(reason)}`, ...(picture === undefined ? {} : { picture }), ...(ok ? {} : { failed: true as const }) }, FRAMES);
    }
    const calls = o.calls() - before;
    steps.push({ n, ...(at === n && of === undefined ? {} : { at }), ...(of === undefined ? {} : { of }), kind, sentence: said, how: calls > 0 && running.how === "replayed" ? "" : running.how, calls, ms: now() - started, ok, ...(reason === undefined ? {} : { reason }) });
    running = undefined;
    if (!ok) throw failure;
  };

  return {
    frame(act) {
      keep(frames, { ...(running === undefined ? {} : { step: running.n }), caption: o.redact(caption(act)), ...(act.point === undefined ? {} : { point: act.point }), ...(act.picture === undefined ? {} : { picture: act.picture }), ...(act.refused === undefined ? {} : { failed: true as const }) }, FRAMES);
    },
    agent: (agent) => ({ do: step("do", (words) => agent.do(words)), assert: (claim, options) => step("assert", (words) => agent.assert(words, options))(claim), ask: (question) => agent.ask(question) }),
    async within(name, run) {
      place++;
      inside = { name, n: 0 };
      try {
        return await run();
      } finally {
        inside = undefined;
      }
    },
    noted(message) {
      const verb = STEP.exec(message)?.[1];
      // A step whose recording only gained its reactions, or was converted from an earlier version's, was still replayed.
      if (running !== undefined && verb !== undefined && verb !== "recorded the reactions of" && verb !== "converted") running.how = verb;
    },
    console: (type, text) => keep(lines, { type, text: o.redact(text) }, CONSOLE),
    network: (method, url, status, failure) => keep(network, { method, url: o.redact(url), ...(status === undefined ? {} : { status }), ...(failure === undefined ? {} : { failure: o.redact(failure) }) }, NETWORK),
    request: (method, path, status, label) => keep(requests, { method, path: o.redact(path), status, ...(label === undefined ? {} : { label: o.redact(label) }) }, REQUESTS),
    async ended(error) {
      if (frames.at(-1)?.failed === true) return;
      const picture = await snap();
      keep(frames, { caption: `✗ ${reasonOf(o.redact(error))}`, ...(picture === undefined ? {} : { picture }), failed: true }, FRAMES);
    },
    film: () => ({ steps, frames, console: lines, network, requests }),
  };
}
