import { isDeepStrictEqual } from "node:util";
import type { Memory, MemoryKind } from "./memory.ts";
import { UnusableAnswer, type ModelRequest, type Models } from "./model.ts";
import { DEFAULT_MAX_IMAGE_EDGE, type DevicePlatform, type Role } from "./config.ts";
import type { Hit, Search } from "./search.ts";
import type { JsonSchema } from "./schema.ts";
import { productForModels } from "./product.ts";
import { appearedText, callWords, convertedAt, describeAction, describeEvidence, describeSeen, describeTarget, endShown, fingerprintHolds, gapped, kindOf, normalizeText, onElement, readAppeared, samePlace, sameSeen, sameTarget, settled, showsOf, stepKey, targetName, VERBS, whichItem, type Action, type Appeared, type Entry, type Reaction, type RecordingStore, type Seen, type SeenFrame, type StepsEntry, type Verb } from "./recording.ts";

/** One row of the numbered element table the executor sees. */
export interface SnapshotElement {
  ref: string;
  role: string;
  name: string;
  value?: string;
  checked?: boolean;
  options?: string[];
  /** Links only: the absolute url the element points at. */
  href?: string;
  /** False when the control is disabled: it is on the page and takes no action. A row that is not disabled leaves it unset. */
  enabled?: boolean;
  /** Where the element is on screen: the middle of it, in page units as `perform` receives a point. The executor's table says it of the rows that read the same as another (`pageSection`); a row its engine cannot place leaves it unset. */
  at?: { x: number; y: number };
}

export interface Snapshot {
  url: string;
  title: string;
  text: string;
  elements: SnapshotElement[];
  canScrollDown: boolean;
  canScrollUp: boolean;
}

/** What the executor model answers. `ref` and `value` are empty strings when unused so every provider can require all keys. */
export interface Decision {
  verb: Verb | "done" | "blocked" | "search";
  ref: string;
  value: string;
  /** Where the model sees its element: the centre, in the screenshot's pixels as it answers; -1 when the verb takes no element. The agent divides x and y by the screenshot's scale before `perform`, so an engine receives page units. */
  x: number;
  y: number;
  /**
   * How a later run finds the element again: by what it reads, or, for a step whose words name where it stands, by its place in its
   * list, whatever stands there then: `place` counts from the list's start (the first result), `end` from its end (the last
   * message). The agent passes an engine one of these two only where the step's words do not say what the element reads
   * (`namesByPlace`).
   */
  by: "name" | "place" | "end";
  reason: string;
}

export const DECISION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    verb: { type: "string", enum: [...VERBS, "done", "blocked", "search"] },
    ref: { type: "string", description: "A ref from the element table, or an empty string" },
    value: { type: "string", description: "Text to fill, option label, key, url, scroll direction, file path or search keywords; empty when unused" },
    x: { type: "integer", description: "The centre of the element in the screenshot: pixels from its left edge; -1 when the action takes no element" },
    y: { type: "integer", description: "The centre of the element in the screenshot: pixels from its top edge; -1 when the action takes no element" },
    by: { type: "string", enum: ["name", "place", "end"], description: 'How the step\'s words name the element: "place" by where it stands in a list, counted from the list\'s start (the first, the third, the newest where the newest stand first), "end" by the same counted from the list\'s end (the last, the second to last, the newest where the newest stand last), "name" by anything else; "name" when the action takes no element' },
    reason: { type: "string", description: "One short sentence" },
  },
  required: ["verb", "ref", "value", "x", "y", "by", "reason"],
  additionalProperties: false,
};

export interface Verdict {
  verdict: "test-rot" | "behavior-changed" | "unsure";
  reasoning: string;
}

export const VERDICT_SCHEMA: JsonSchema = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["test-rot", "behavior-changed", "unsure"] }, reasoning: { type: "string" } },
  required: ["verdict", "reasoning"],
  additionalProperties: false,
};

export interface Verification {
  holds: boolean;
  /** The page shows that it is still working on what the claim is about: an assert with a timeout goes on waiting for it. */
  pending: boolean;
  evidence: string;
  reasoning: string;
  /** Where the verifier sees the result, in the screenshot's pixels; -1 where that is no one place. An assert that counts what came asks for it (`POINTED_SCHEMA`), any other does not. */
  x?: number;
  y?: number;
  /** Of how many results of one kind the claim is, where it counts them (four pictures): asked for with the point. */
  count?: number;
}

export const VERIFICATION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    holds: { type: "boolean" },
    pending: { type: "boolean", description: "True while the page shows that it is still working on what the claim is about; false when the page is at rest" },
    evidence: { type: "string", description: "An exact quote of visible page text that proves the claim; empty when it does not hold" },
    reasoning: { type: "string" },
  },
  required: ["holds", "pending", "evidence", "reasoning"],
  additionalProperties: false,
};

/** What the verifier answers to an assert that counts what came: where it sees the result, too. */
const POINTED_SCHEMA: JsonSchema = {
  ...VERIFICATION_SCHEMA,
  properties: {
    ...VERIFICATION_SCHEMA.properties,
    evidence: { type: "string", description: "An exact quote of visible page text that proves the claim; while pending, the page's own words for still working on it; empty when it has neither" },
    x: { type: "integer", description: "The centre of the result in the screenshot: pixels from its left edge; -1 when it is in no one place" },
    y: { type: "integer", description: "The centre of the result in the screenshot: pixels from its top edge; -1 when it is in no one place" },
    count: { type: "integer", description: "How many results of one kind the claim says came: 4 for four pictures; 1 for one result" },
  },
  required: ["holds", "pending", "evidence", "reasoning", "x", "y", "count"],
};

/** What the `chat` model role answers to `ask()`. */
export interface Answer {
  answer: string;
  /** The "file › heading" labels of the hits the answer rests on. */
  sources: string[];
}

export const ANSWER_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    answer: { type: "string", description: "A short paragraph or numbered steps; say what the hits do not cover" },
    sources: { type: "array", items: { type: "string" }, description: "The file › heading labels of the hits used" },
  },
  required: ["answer", "sources"],
  additionalProperties: false,
};

/** Thrown by an engine's replay when no recorded candidate resolves to a matching element. */
export class ReplayMiss extends Error {}

/** Thrown by an engine's `perform` when a click at the model's point would not land on the element: nothing ran, and the message is the one line the executor reads next. */
export class PointRefused extends Error {}

/** `point (812, 440) is not on e3 "Add to cart": <why>`. The point is the model's own, in the screenshot's pixels (page units times the screenshot's scale); `why` says what is there, never where the element is. */
export function refusePoint(point: { x: number; y: number }, element: SnapshotElement, why: string): PointRefused {
  return new PointRefused(`point (${Math.round(point.x)}, ${Math.round(point.y)}) is not on ${element.ref} ${JSON.stringify(element.name)}: ${why}`);
}

/** What the executor and the verifier see of the screen. */
export interface Screenshot {
  /** A base64 PNG. */
  png: string;
  /** Image pixels per page unit: CSS pixels on the web, the snapshot viewport's units on a native app. */
  scale: number;
}

/**
 * The most base64 a screenshot may carry, measured on the string: Anthropic's vision docs allow an image 10 MB of base64 on the Claude
 * API but 5 MB on Amazon Bedrock, which OpenRouter can route anthropic/* models to. A screenshot over it is asked for again with a
 * shorter long edge.
 */
export const MAX_SCREENSHOT_BYTES = 5_000_000;

/** The size of a base64 PNG, read off its IHDR chunk (bytes 16 to 23) without decoding the image. */
export function pngSize(png: string): { width: number; height: number } {
  const head = Buffer.from(png.slice(0, 32), "base64");
  if (head.length < 24 || head.toString("latin1", 1, 4) !== "PNG" || head.toString("latin1", 12, 16) !== "IHDR") throw new Error("the screenshot is not a PNG");
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/** A frame's picture: its bytes in base64, what they are, and its pixels per page unit. */
export interface Picture {
  data: string;
  type: "image/jpeg" | "image/png";
  scale: number;
}

/**
 * What an engine is about to do, handed over right before it does it, and an attempt it refuses: the frame a failure
 * report shows for the action. The picture is the screen at that moment; the point is where the action lands, in the
 * picture's pixels.
 */
export interface Act {
  verb: Verb;
  /** Text to fill, option label, key, url, scroll direction or upload path, as the action has it. */
  value?: string;
  /** The element's name, where the action has an element and the element a name. */
  name?: string;
  point?: { x: number; y: number };
  /** Why the engine refused the attempt: nothing ran. */
  refused?: string;
  /** Absent when the screen could not be read (a page that crashed or is on its way elsewhere): the action is filmed without a picture. */
  picture?: Picture;
}

/** An engine's option to film what it does: a frame before each action and for each attempt it refuses. The engine waits for `frame`. */
export interface Film {
  frame(act: Act): void | Promise<void>;
}

/**
 * A page's elements by kind: a block's tag and what a user sees of the block (whether it shows words or a picture, the side it sits
 * on, whether it is filled, whether something in it keeps moving: `div words left filled moving`), never what it holds, and no
 * class name and no test id. `moving` counts what keeps moving on the page, whatever it is.
 */
export interface Kinds {
  /** How many of each kind the page renders. */
  counts: Record<string, number>;
  /** The number of this look at the page: a later one is asked what came since it. */
  look?: number;
  /** How much the page says, in characters: a page that says as much in as many blocks of every kind stands still. */
  size?: number;
  /**
   * Asked what came since a look: how many elements of each kind did. One came that shows something (words, a picture), did not
   * at that look or was not there, and shows what the page did not show then; and of `moving`, as much as moves more than then.
   */
  came?: Record<string, number>;
  /** The page knows nothing of the look it was asked about, being another page since: every block it shows came. */
  fresh?: boolean;
  /** Where asked for: the page's elements by the kinds of an earlier version, which told a block by its markup (its tag with a test id, else with its role and class names). */
  earlier?: { counts: Record<string, number> };
  /**
   * For a point: the element there and the ones around it, the innermost first, each by its kind and the look since which it shows
   * what it shows; asked what came since a look, those of them that did.
   */
  at?: { kind: string; from: number }[];
  /** For a point: the look at which the last of what the element there says came. */
  changed?: number;
}

/** Which row of a snapshot an element is: its `ref`, undefined where it is none of them. */
type RowIn = (snapshot: Snapshot) => Promise<string | undefined>;

/** What a browser or a native engine must provide. */
export interface Engine {
  snapshot(): Promise<Snapshot>;
  /** The screen as the user sees it, scaled down so that its long edge is at most `maxEdge` pixels. The agent asks again with a shorter edge while the image's base64 is over MAX_SCREENSHOT_BYTES, so each call sizes the image, and its scale, to the edge it is given. */
  screenshot(maxEdge: number): Promise<Screenshot>;
  /** Execute a decision against the element it names and return the action to record, with what a user sees of that element (`Action.seen`). Its x and y arrive in page units (the agent has divided the model's point by the screenshot's scale); a point that does not land on the element throws PointRefused before anything runs, the point given back at the last screenshot's scale, so perform must follow the screenshot the decision was planned on. `step` is the words of the step it is done for: of what stands around the element, an engine may keep what those words say. */
  perform(decision: Decision, snapshot: Snapshot, step?: string): Promise<Action>;
  /**
   * Re-execute a recorded action. Throws ReplayMiss when it cannot find the element, and when each one it found at a place had left the
   * page before the action was done. `before` is called when the action lands: once its element is there and takes it, right before
   * anything is done to it, and again where the action is tried again. An assert counts from the page as it is then: what came while
   * the engine waited for the element is none of the action's doing. With an engine that does not call it, an assert counts from the
   * page the step began on. `rowIn` says which row the very element is that the action is about to be done on, and throws where that
   * one has left the page: let through, the engine looks for its element again. A deny list judges an action by place by that row, so
   * an engine that finds an element by its place calls `before`, and what else it throws ends the replay with nothing done. An action
   * of an earlier version's recording, found by its locator candidates, is answered as this version keeps it (`converted`): the
   * agent writes it in the old one's place.
   * `step` is the words of its step, as in `perform`.
   */
  replay(action: Action, before?: (rowIn?: RowIn) => Promise<unknown>, step?: string): Promise<Action | void>;
  /**
   * Waits until the element of a recorded action is there and enabled, `ms` at most: asked before the replay of an action on an
   * element, with the time an element has to come, and with a working page's time where the recording waited for the page or the
   * element is there and disabled. Throws ReplayMiss when the element has not come by then; one that is still disabled is answered
   * with false and left to `replay`, which says so. An engine without it is not asked, and finds the element in the time it gives
   * any other.
   */
  ready?(action: Action, ms: number): Promise<boolean | void>;
  /**
   * For each recorded action, in order, the `ref` of the row of `snapshot` its element is on the page as it is, as a replay would
   * find it: undefined for an action without an element, where the lookup finds none, and where that element is no row of this
   * snapshot. Asked before each decision of a step that has a recording: an executor shown the recording alone could only guess
   * which row a line means, and an action on that row is the recorded one, which no comparison of two descriptions can say of
   * one among several alike. A hint: an engine that cannot say fails no step. One without it is not asked, and the executor is shown the
   * recording alone.
   */
  finds?(actions: Action[], snapshot: Snapshot): Promise<(string | undefined)[]>;
  /** Whether a request the page made since the last action has no answer yet: the page is still working on it. An engine without it (a native app's requests are not seen) is not asked. */
  pending?(): Promise<boolean>;
  /**
   * What a press of Enter on the element `ref` names (the focused one when it is empty) would send its form by: the words of
   * the form's submit button and the form's address; none when the element is in no form. The deny list reads a form sent by
   * Enter as it reads a click on its button. An engine without it (a native app has no form) is not asked.
   */
  submits?(ref: string, snapshot: Snapshot): Promise<string[]>;
  /**
   * The page's elements by kind, with how many of each it renders, and what is at a point in page units: how an assert with a
   * timeout tells that a result has come, whatever the result holds. An engine without it (a native app) is not asked, and such an
   * assert goes by the words on the screen. `since` asks what came since an earlier look, by that look's number, and `earlier`
   * for an earlier version's kinds as well, by which a proof that version recorded is waited for.
   */
  kinds?(at?: { x: number; y: number }, ask?: { since?: number; earlier?: boolean }): Promise<Kinds>;
  /**
   * The page as `snapshot` reads it, with what its screen does not show: the rows and the words that are scrolled away too. An
   * assert with a timeout asks it of the page its step acts on and of the pages it looks at, on a test's first run: what stood
   * anywhere on the page before the step is no result of it. An engine without it (a native app, whose screen is all that is
   * read) is not asked, and such an assert goes by the screen.
   */
  whole?(): Promise<Snapshot>;
}

export interface AgentOptions {
  engine: Engine;
  models: Models;
  store: RecordingStore;
  /** Test title; the top-level key in the recording. */
  title: string;
  /** Environment name, for messages. */
  environment: string;
  /** The environment's tier: on production, every step the model explored or healed is reported once more (`omniqa: explored on production (<env>): step N "<intent>"`) so a run's summary, status and pull request show it. */
  tier?: "prod" | "dev";
  /** First runs and heals allowed. From product.yaml, or --allow-explore. */
  explore: boolean;
  /** false: every do() plans through the executor and every assert() verifies through the verifier on every run, the recordings staying the reference (a step without one is still recorded, an assert's evidence is never written again); needs explore. Default true: replay the recordings. From product.yaml `replay` and `noReplay`, or --replay / --no-replay. */
  replay?: boolean;
  /** Re-plan on a miss even when explore is off (--heal). */
  heal?: boolean;
  /**
   * This is the test's first run on the project (the writer's run of a new test on each device of its case). With a recording made
   * on another project, a step the project has recorded nothing of its own for is its to record where the default project's actions
   * do not fit, and no reviewer is asked whether the product changed. Not to be guessed from a missing layer: on an ordinary run
   * that is a project the default's actions fitted. And what an assert that waits has recorded as appeared is looked at once by
   * the verifier when it has come, where a model may look: the walk that recorded it was slower than a replay, and may have seen
   * no page on which it had come before the result.
   */
  firstRun?: boolean;
  /**
   * The steps of this test a person has named to be recorded anew, as a failure says them (`omniqa test --rerecord`): a number for
   * a step of the test itself, `finishWizard:2` for the second step of a steps function the test calls.
   * Such a step is planned from its words as on the test's first run, with nothing of its recording tried or shown, and what it did
   * is its recording; an assert so named is verified as on the first run, and its evidence takes the old one's place. No reviewer
   * is asked whether the product changed, and `explore` is not needed: the person who named the step has judged that, which is what
   * a reviewer's "unsure" asks for. Every other step runs as on any run.
   */
  rerecord?: (number | string)[];
  /**
   * The recording of a steps function, by the function's name (`agent.steps.<name>()` in a test, `within` here): what the
   * function's steps record is kept there under its name, and every test that calls the function replays it. Undefined for a
   * name no steps file has.
   */
  steps?: (name: string) => RecordingStore | undefined;
  /** Max model-planned actions per do(). Default 25. */
  stepBudget?: number;
  /** How long a replayed assert waits for its recorded evidence to appear, and a replayed action for a page that has just opened to come up, in ms. Default 5 s. */
  missTimeout?: number;
  /** How long the screenshot a model is shown is taken again for until two in a row are the same picture, in ms. Default 1.5 s on the web; a native app's is taken once. */
  settleTimeout?: number;
  /** How long one `wait` of the executor's stays for the page to change and come to rest, in ms. Default a minute. */
  waitTimeout?: number;
  /** How long a page that is still working is waited for, in ms: by the `wait`s of a step together, by a replay for the element that comes after one (`missTimeout` where the recording is another device's), and by an action whose request has no answer yet. Default WORK_WAIT. */
  workTimeout?: number;
  /** How long a page must have stood still for a result on it to be finished, in ms; it is looked at every quarter of that. A page that has just opened has come up after half of it with nothing new on its screen. Default a second. */
  stillTime?: number;
  /** Runs a wait for a page that is still working, `ms` at most: a test lifts its deadline around it. */
  waiting?: <T>(ms: number, work: () => Promise<T>) => Promise<T>;
  report?: (message: string) => void;
  /** The knowledge index. Without it the executor has no search verb and ask() fails. */
  search?: Search;
  /** Where heals, flaky runs and answered questions are written down. */
  memory?: Memory;
  /** The raw text of .omniqa/product.yaml, appended to every system prompt. */
  product?: string;
  /** .omniqa/instructions.md (comments stripped), appended to every system prompt after the product. */
  instructions?: string;
  /** The environment's deny list: urls and visible texts the executor must never act on (product.yaml `deny`). */
  deny?: string[];
  /** product.yaml `mutations`: false makes the environment read-only (navigate, scroll, wait, search and link clicks only). Default true. */
  mutations?: boolean;
  /** The project (omniqa.config.ts) this agent runs on, named in reports and errors. */
  project?: string;
  /** Set on device projects: the executor and the verifier are told the screen is a native app, not a web page. */
  platform?: DevicePlatform;
  /** A device project on a browser app: its name (Safari, Chrome); the executor is told what a web page looks like in the native tree. */
  browser?: string;
  /** Verbs the engine cannot perform, with the reason (a device engine's capabilities()); named in the prompt so the executor does not try them. */
  unsupported?: Partial<Record<Verb, string>>;
  /** Applied to the evidence an assert records, to every line reported and to the message of the error a failed step throws: account values and secrets become [redacted], which a replay reads as a gap. */
  redact?: (text: string) => string;
  /** The long edge, in pixels, of the screenshots the executor and the verifier see: the executor model's `maxImageEdge`. Default DEFAULT_MAX_IMAGE_EDGE. */
  maxImageEdge?: number;
}

/** What an assert may be given beside its claim. */
export interface AssertOptions {
  /**
   * How long the claim may take to come true, in ms: a result the product is still making (a generated image, an export). The
   * page is looked at again until the claim holds, the time is up or nothing on the page is still being made. In a browser what is
   * recorded is that the result came, not what it says, and a replay waits that long for one to come again. Without it the page is
   * looked at once, for words that stay the same.
   */
  timeout?: number;
}

export interface Agent {
  do(intent: string): Promise<void>;
  assert(claim: string, options?: AssertOptions): Promise<void>;
  /** Answer a ticket-style question from the knowledge index. The hits and the answer appear in the trace. */
  ask(question: string): Promise<string>;
}

export const DEFAULT_STEP_BUDGET = 25;

/** How long a page that is still working (a result it is making, an answer it has not got) is waited for, in ms. The wait is not the test's time. */
export const WORK_WAIT = 180_000;

/** Appended to a click an overlay intercepted, in the executor's prompt and in the step's failure: a notice is the test's own step, and only what comes and goes is a seed's to turn off. */
export const OVERLAY_HINT = " (an overlay is in the way: a notice a visitor answers first is a step of its own before this one, and a modal that only shows now and then is turned off through cookies: or localStorage: of the environment in product.yaml)";

export const EXECUTOR_SYSTEM = `You operate a web page through a test runner to complete one step of an end-to-end test.
You see a screenshot of the page as it is on screen, a numbered table of its interactive elements and its visible text. Reply with exactly one JSON action.
Verbs: click (ref) | fill (ref, value = text to type, replacing the field) | select (ref, value = option label) | check (ref; value "off" to uncheck) | press (value = key such as Enter; ref optional) | upload (ref, value = file path) | navigate (value = url) | scroll (value = "down" or "up", a screen at a time; "bottom" or "top", straight to that end of the page) | wait (the page is still working: you are asked again once it has changed and come to rest, a minute at most) | done (the step is fully completed) | blocked (reason = why it cannot be completed on this page).
Points: the screenshot shows where things are. Rows that read the same (the same words, or none: a control without words is a row that says its kind twice, \`button | button\`) are different controls: each of them also says where its element is (\`at x, y\`: its centre in the screenshot's pixels), so that you can tell which row is the control you see. An action on an element (click, fill, select, check, upload, and press with a ref) also answers x and y, the centre of that element as you see it in the screenshot, in the screenshot's pixels from its top-left corner: it runs only when a click there lands on that element. Every other action answers x = -1 and y = -1. An element you cannot see in the screenshot calls for a scroll or for blocked, never for a guessed point.
By: an action on an element also answers by, how the step's words name that element. "place": they single it out by where it stands in a list, counted from the list's start, and not by what it reads (the first result, the second card, the top one, the newest or the latest where the newest stand first), so a later run of this step acts on whatever stands there then. "end": the same, counted from the list's end (the last message, the second to last, the newest or the latest where the newest stand last). "name": anything else (they say what it reads, what it is for or what stands beside it), and every action without an element.
Rules: use refs from the table only. One action per reply. Take the most direct route. Prefer click on a link or button the table shows over navigate to its address; navigate only when no element on the page leads there. Say done as soon as the step's intent is satisfied, not before. A step that names one control is done once that control was used and the page has answered: never go on to what the answer brings (a button of the dialog that opened, a control of the next page), however close its name is to this step's words. That is the next step's. Say blocked instead of guessing when nothing on the page serves the intent. Do not repeat an action from the taken list unless the page changed. Where you are shown how the step was done when it was recorded, do it that way: the same actions on the same elements, in that order and to the last one, as long as the page still offers them. Act otherwise only where it does not, and what you did in place of a recorded action stands for it. The step's words say which element is meant, the recording only how it was reached: where the words describe another element of this page than a recorded line does (the step says the first item of a list and the recorded one is not the first today; the step names an item and the recorded place holds another), act on the one the words describe. Scroll and wait as this page needs it, not as the recording did: scroll for what is out of sight, wait only while the page is still working. When the control a step names changed nothing on the page, do not reach the step's goal another way (another control, a scroll to where it would have led, a navigate to its address): answer blocked. A row marked disabled cannot be acted on. While the page is still working (it says loading, generating or sending, it shows a spinner, or the control you need is disabled because of what you just did), answer wait, again if it still is, never blocked and never another control. Where the control is disabled because the page needs something first (a field to fill, a box to tick), do that.`;

/** Added to the executor's verb list when a knowledge index is available. */
export const SEARCH_VERB = `search (value = keywords): look up the product knowledge base (repo maps, crawled pages, memories of earlier runs); the hits appear in your next prompt. Use it when the page does not show how to reach the intent. Do not search twice for the same words.`;

export const REVIEWER_SYSTEM = `You review a self-healing end-to-end test. A recorded step no longer fits the current page: either its replay stopped because an element changed and the executor re-planned the step, or the executor, planning the step afresh on this run, acted differently from the recording. Decide:
"test-rot": the product still offers the same behavior; only labels, structure or locators changed, and the new actions achieve the step's intent. The new recording replaces the old one.
"behavior-changed": the intended behavior is gone or works differently; the test must fail so a human looks at the product.
"unsure": the evidence does not settle it; the test fails and asks for a human.
Each action names its element as a user sees it: its role and its words, what tells it from others that read the same (the words beside it, its place among them, its place in a list), the heading it stands under and the part of the page it is in. A recording of an earlier version names it by the locators that found it. A line under the re-planned actions says whether an element the re-plan acted on is the one a recorded action names, as a lookup on the page found it, or stands where that one stood under other words.
An element the re-plan acted on is the recorded one only where the evidence shows it: that line, or knowledge that says so. A control that only resembles the recorded one, under other words in another place of the page, is another control: where the control the step names is gone and the re-plan reached the step's goal through another, the product lost a control, which is "behavior-changed" however alike the two are. Say what the evidence shows, and never that an element was renamed, moved or removed unless it shows that.
Be conservative: a step that no longer completes, or completes something different, is not test rot. Answer as JSON with the verdict and a two-sentence reasoning.`;

export const VERIFIER_SYSTEM = `You verify a claim about the current web page for an end-to-end test. You see a screenshot of the page as it is on screen, the page's url and title, its interactive elements and its visible text; the url and title count as visible evidence, so a claim about the page's address or about which page is shown is proven by them. The element table counts as visible evidence too: a textbox's value, a checkbox's state, a link's target and an element's label are what the page shows, not hidden metadata. The screenshot decides for quotes of the page's text: one whose words the screenshot does not show (behind a dialog, covered, cut off) does not prove a claim, while the url, the title and the table's own attributes (a field's value, a checkbox's state, a link's target, a label) still count.
Answer as JSON: holds (true only when the page proves the claim), pending, evidence (an exact quote of the visible text, a table row, the url or the title that proves it; empty when it does not hold) and reasoning.
Quote the fewest words that prove the claim, and leave out what stands beside them and is another on every run (a clock time, a date, a counter, a name the product made up): the evidence is looked for on the page again on the next run, and one word of it that is gone costs that run a look of yours.
pending is true while the page shows that it is still working on what the claim is about: a loader, a spinner, typing dots, a progress bar, a text that says so ("generating", "uploading", "a minute left"), a control disabled while it works. It is false when the page is at rest: go by what the page shows, never by what the claim expects to come.
A claim about something being absent cannot be proven from text alone: answer holds=false unless the page explicitly confirms it.`;

/** Added to the verifier's text for an assert that counts what came: the point leads to the block, whose kind is recorded in place of its words. */
const VERIFIER_POINT = "Answer x and y too: the centre of the result itself as you see it in the screenshot (the reply, not the message it answers; the picture, not its heading), in the screenshot's pixels from its top-left corner. Where the claim is about several results of one kind (four pictures), point at one of them and answer in count how many the claim says; count is 1 otherwise. Answer x = -1 and y = -1 when the claim does not hold or the result is in no one place.";

/**
 * Added with it: what a page says of its work is gone once the result is there, and the same on every run. Where no count of blocks
 * tells the page with the result from the one that waited (it showed a card for each picture to come), those words do (`proofOf`).
 */
const VERIFIER_WORKING = 'While the claim does not hold and pending is true, evidence is instead what the page says of still working on it, where it says so in words: those words exactly as the page shows them, without the numbers beside them ("Rendering video" of "Rendering video... 14%"). Leave it empty where only a spinner, dots or a bar show it.';

export const ASK_SYSTEM = `You answer a question about a product for a QA engineer, from the knowledge hits provided (repository maps, crawled page inventories, memories of earlier test runs) and the product description.
Answer concretely: name routes, pages, elements, files and accounts the hits mention. Say plainly what the hits do not cover instead of guessing.
Answer as JSON: answer (a short paragraph or numbered steps) and sources (the file › heading labels of the hits you used).`;

/** A chunk too long to show whole is reduced to the lines that mention a query word (prefix match, so "widget" finds "widgets"), else cut. */
function excerpt(body: string, bodyChars: number, query: string): string {
  if (body.length <= bodyChars) return body;
  const words = (query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((w) => w.length >= 2);
  const lines = body.split("\n");
  const matching = words.length === 0 ? [] : lines.filter((l) => words.some((w) => l.toLowerCase().includes(w)));
  if (matching.length === 0) return `${body.slice(0, bodyChars)}…`;
  const kept: string[] = [];
  let size = 0;
  for (const line of matching) {
    if (size + line.length > bodyChars && kept.length > 0) break;
    kept.push(line);
    size += line.length + 1;
  }
  const rest = lines.length - kept.length;
  return [...kept, ...(rest > 0 ? [`… ${rest} more lines without the query words`] : [])].join("\n");
}

/** One block per hit: `### file › heading` then the chunk, excerpted around `query` when longer than `bodyChars`. */
export function renderHits(hits: Hit[], bodyChars = 1500, query = ""): string[] {
  if (hits.length === 0) return ["no hits"];
  return hits.flatMap((h) => [`### ${h.file} › ${h.heading}`, excerpt(h.body, bodyChars, query)]);
}

/** What a read-only environment (product.yaml `mutations: false`) still allows; `click` only on a link. */
export const READ_ONLY_VERBS: ReadonlySet<Decision["verb"]> = new Set<Decision["verb"]>(["navigate", "scroll", "wait", "search", "done", "blocked", "click"]);

/** Appended to the executor's system prompt on a read-only environment. */
export const READ_ONLY_SYSTEM = `This environment is read-only: you may navigate, scroll, wait, search and click links, nothing else. Answer blocked instead of filling, selecting, checking, pressing keys, uploading or clicking anything that is not a link.`;

/** Appended to the executor's and the verifier's system prompts on a device project, so the web vocabulary reads right on a native app. */
export function deviceNote(platform: string, unsupported: Partial<Record<Verb, string>> = {}, browser?: string): string {
  const missing = Object.entries(unsupported).map(([verb, why]) => `${verb} (${why})`);
  const screen = browser === undefined
    ? `The page is the current screen of a native ${platform} app, not a web page: its url names the app and the screen, its title the screen.`
    : `The page is the current screen of ${browser} on ${platform} showing the product's web page: the page's headings, links, buttons, fields and text are the rows the native accessibility tree reports (no DOM, network or console behind them); the text field "Address" and the toolbar's Back, Forward, Share, Bookmarks and Tabs belong to the browser, not the page, so leave them alone unless the step names them.`;
  const navigate = browser === undefined ? "navigate reopens the app (empty value) or opens a deep link" : "navigate opens a path of the site (empty value: its start page again)";
  return `${screen} click taps the element; fill types into a field, replacing its text; select and check tap the element; press "Enter" confirms the keyboard, press "Escape" dismisses it, press "Back" goes back a screen; ${navigate}; scroll swipes the screen once, "bottom" and "top" too.${missing.length === 0 ? "" : ` Not available here: ${missing.join(", ")}.`}`;
}

/** True when the decision would change a read-only environment: any verb outside READ_ONLY_VERBS, or a click on anything but a link. */
export function mutates(decision: Decision, element: SnapshotElement | undefined): boolean {
  if (!READ_ONLY_VERBS.has(decision.verb)) return true;
  return decision.verb === "click" && element?.role !== "link";
}

/** A press that sends the form its field is in: Enter, alone or with a modifier. */
const ENTER = /(^|\+)(Numpad)?Enter$/i;

/** A text as its words alone, between spaces: capitals and what stands between words aside. */
const plain = (text: string): string => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/**
 * Whether a step's words leave its element to its place, and which end of its list that counts from: the executor says so, and the
 * words do not say what the element reads, or others on the page read the same. A step that names a control by its words finds it
 * by them on every later run, wherever a list moves it: an executor that answers "place" for `click "Sign in"` is not followed,
 * since a link put before that one would be clicked in its place with nothing said.
 */
export function namesByPlace(decision: Decision, element: SnapshotElement | undefined, intent: string, snapshot: Snapshot): "place" | "end" | undefined {
  if (decision.by === "name" || element === undefined) return undefined;
  // ponytail: a step says what an element reads only where it says all of it: "open the first project, Apollo" does not say a link
  // that reads "Apollo 12 open tasks", and a "place" answered there is followed. Compare a part of the name if an executor answers so.
  const said = plain(element.name).trim() !== "" && plain(intent).includes(plain(element.name));
  return !said || snapshot.elements.filter((e) => e.role === element.role && e.name === element.name).length > 1 ? decision.by : undefined;
}

/** The same question for a recorded action: a click stays allowed when a role target names a link or the element was an `a`. */
export function actionMutates(action: Action): boolean {
  if (!READ_ONLY_VERBS.has(action.verb)) return true;
  if (action.verb !== "click") return false;
  return !(action.seen?.role === "link" || action.seen?.type === "a" || action.targets?.some((t) => t.kind === "role" && t.role === "link") || action.fingerprint?.tag === "a");
}

/** Percent escapes resolved, each run on its own: one that is no UTF-8 is read byte by byte, a `%` that starts none stays, and the older `%u0061` is read as some servers still read it. */
const unescaped = (text: string): string =>
  text
    .replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      }
    })
    .replace(/%u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** A text as servers put a path together: a tab or a line break left out (a browser drops them from a url), a backslash as a slash, a segment's `;parameters` dropped, slashes merged. */
/** The escapes of a JSON string (`\u0064`, `\/`) and the numeric character references of markup (`&#100;`, `&#x64;`) as the characters they stand for, wherever in the text they are. */
const unquoted = (text: string): string =>
  text
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replaceAll("\\/", "/")
    .replace(/&#(x[0-9a-f]{1,6}|\d{1,7});/gi, (whole, code: string) => {
      const point = /^x/i.test(code) ? parseInt(code.slice(1), 16) : Number(code);
      return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    });
const asPath = (text: string): string => text.replace(/[\t\n\r]/g, "").replaceAll("\\", "/").replace(/;[^/?#]*/g, "").replace(/\/{2,}/g, "/");

/**
 * A text as it is written and as a server reads it: a JSON body with its escapes resolved, percent escapes resolved (again
 * where the text was encoded twice, for a server behind another that decodes), a form's `+` as the space it stands for, and
 * each of these as a path is put together (`asPath`). The escapes of JSON and the character references of markup are
 * resolved as text too, wherever they stand: a body with a byte-order mark, a key written twice or a second document is
 * no document to JSON.parse, and JSON a form field holds is JSON only once the field is decoded.
 * ponytail: base64 and a named entity are undone by an endpoint's own code, if at all, and are not read here. A `+` is
 * read as a space in a path too, where it is none: the list then refuses more than it must, never less.
 */
function readings(text: string): string[] {
  const written = [text];
  try {
    written.push(JSON.stringify(JSON.parse(text)));
  } catch {
    // Not JSON: read as it is.
  }
  const out = new Set(written);
  for (let now of written) {
    for (let round = 0; round < 3; round++) {
      out.add(now.replaceAll("+", " "));
      out.add(unquoted(now));
      const next = unescaped(now);
      if (next === now) break;
      out.add((now = next));
    }
  }
  // A set hands out what is added while it is read, and the path of a path is that path: the loop ends.
  for (const reading of out) out.add(asPath(reading));
  return [...out];
}

/**
 * The first deny pattern found inside any of the texts, case-insensitively; blank patterns are ignored. A text is matched
 * as it is written and as a server reads it, so an encoded spelling of a denied path or word is denied too.
 */
export function deniedBy(deny: string[], texts: (string | undefined)[]): string | undefined {
  const patterns = deny.map((raw) => raw.trim()).filter((pattern) => pattern !== "");
  if (patterns.length === 0) return undefined;
  const read = texts.flatMap((t) => (t === undefined ? [] : readings(t))).map((t) => t.toLowerCase());
  return patterns.find((pattern) => read.some((t) => t.includes(pattern.toLowerCase())));
}

/** What a recorded action touches: the url it navigates to, its element's words (every target's text or name and the fingerprint text of an earlier version's recording), and what a key it presses sends. */
export function actionTexts(action: Action): string[] {
  const texts: string[] = [];
  if (action.verb === "navigate" && action.value !== undefined) texts.push(action.value);
  if (action.seen !== undefined) texts.push(action.seen.name);
  for (const target of action.targets ?? []) texts.push(target.kind === "role" ? target.name : target.value);
  if (action.fingerprint !== undefined) texts.push(action.fingerprint.text);
  texts.push(...(action.sends ?? []));
  return texts;
}

/** One row of the element table: `e2 | textbox | Email | value=""`. With `pageUrl`, a link also shows its target, as a path when it stays on that origin. */
export function elementLine(e: SnapshotElement, pageUrl?: string): string {
  let line = `${e.ref} | ${e.role} | ${e.name}`;
  if (e.value !== undefined) line += ` | value=${JSON.stringify(e.value)}`;
  if (e.checked !== undefined) line += ` | checked=${e.checked}`;
  if (e.enabled === false) line += " | disabled";
  if (e.options !== undefined) line += ` | options: ${e.options.join(", ")}`;
  if (e.href !== undefined && pageUrl !== undefined) line += ` | href=${shortHref(e.href, pageUrl)}`;
  return line;
}

function shortHref(href: string, pageUrl: string): string {
  try {
    const target = new URL(href);
    if (target.origin === new URL(pageUrl).origin) return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    // not an absolute url: shown as is
  }
  return href;
}

/** What a row reads as, refs and states aside: its kind and its words. Every button without words reads `button | button`. */
const readingOf = (e: SnapshotElement): string => `${e.role} | ${e.name}`;

/**
 * The page as a model reads it. `scale` is the executor's alone, the image pixels per page unit of the screenshot it reads the
 * table beside: with it, each row that reads the same as another (`readingOf`) says where its element is, in that screenshot's pixels. Nothing else in the table tells such rows apart: an
 * executor that saw the icon a step means worked out which of nine such rows it was from their order, until its answer was cut
 * off at the output limit. A row that reads like no other says no place: its words find it.
 */
function pageSection(snapshot: Snapshot, scale?: number): string[] {
  const scroll = [snapshot.canScrollDown ? "can scroll down" : "", snapshot.canScrollUp ? "can scroll up" : ""].filter(Boolean).join(", ") || "nothing more to scroll";
  const once = new Set<string>();
  const alike = new Set<string>();
  for (const e of snapshot.elements) (once.has(readingOf(e)) ? alike : once).add(readingOf(e));
  const place = (e: SnapshotElement): string => (scale === undefined || e.at === undefined || !alike.has(readingOf(e)) ? "" : ` | at ${Math.round(e.at.x * scale)}, ${Math.round(e.at.y * scale)}`);
  return [`Page: ${snapshot.url} — ${snapshot.title}`, "Elements:", ...snapshot.elements.map((e) => `${elementLine(e, snapshot.url)}${place(e)}`), `Scroll: ${scroll}`, "Visible text:", snapshot.text];
}

/** What is on screen as the executor reads it, refs and link targets aside: a ref is renumbered when a row comes in before it, and where a link leads is not shown. */
const screenOf = (snapshot: Snapshot): string => [snapshot.title, ...snapshot.elements.map((e) => elementLine({ ...e, ref: "" })), snapshot.text].join("\n");

/**
 * What a page did in answer to an action, from its snapshot before and after: another url (a fragment counts), else another screen
 * (the title, a row of the element table, the visible text), else nothing. A snapshot is what the viewport shows, so a scroll the
 * action caused is a change of the screen.
 * ponytail: any change counts, so a page that changes by itself (a carousel, a countdown) answers for a dead control, and a reaction
 * the viewport does not show is none; keep which rows came on screen and send a different reaction to the heal reviewer if that bites.
 */
export function reactionOf(before: Snapshot, after: Snapshot): Reaction {
  if (after.url !== before.url) return "address";
  return screenOf(after) === screenOf(before) ? "none" : "screen";
}

/** A page as a look with no model in it found it: its elements by kind, and what is on screen. */
interface Look {
  seen: Kinds;
  snapshot: Snapshot;
}

/** Whether two pages have as many elements of every kind. Which of them came is not asked: a feed that swaps a row for a new one all the time is at rest with other elements at every look. */
const sameKinds = (a: Kinds, b: Kinds): boolean => isDeepStrictEqual([a.counts, a.earlier?.counts], [b.counts, b.earlier?.counts]);

/** A page's address and what is on its screen, its digits aside, since a clock or the countdown of an offer never stands still. */
const standing = (snapshot: Snapshot): string => `${snapshot.url}\n${screenOf(snapshot).replace(/\d+/g, "0")}`;

/** Whether two looks found the same page: as many elements of every kind and the same screen, its digits aside. */
function samePage(a: Look, b: Look): boolean {
  return sameKinds(a.seen, b.seen) && standing(a.snapshot) === standing(b.snapshot);
}

/** What keeps moving on a page, whatever it is, as a kind of its own: typing dots, a loader, the cursor of a reply that is being written. */
const MOVING = "moving";

/** How many more of a kind a page has than it had. */
const risen = (kind: string, counts: Kinds["counts"] = {}, base: Kinds["counts"] = {}): number => (counts[kind] ?? 0) - (base[kind] ?? 0);

/**
 * How many blocks of a kind came since the look a page was counted from (`base`). On a page that knows nothing of that look, every
 * block came, the ones that stood there before the step too: no more of a kind count than there are more of it than there were.
 */
const cameOf = (kind: string, now: Kinds, base: Kinds): number => Math.max(0, now.fresh === true ? Math.min(risen(kind, now.counts, base.counts), now.came?.[kind] ?? 0) : (now.came?.[kind] ?? 0));

/** Whether a proof was made by an earlier version, whose kinds are a block's markup (`div.left.message`): no kind of now that proves anything reads as one. */
const madeEarlier = ({ kind }: Appeared): boolean => showsOf(kind) === undefined;

/** All a page says, in one line: its address and title, its rows and its visible text. A quote of the page is looked for in it. */
const saidOn = (page: Snapshot): string => normalizeText(pageSection(page).join("\n"));

/**
 * Whether a page says what an assert's evidence quotes of one. The page is taken as the verifier saw it, so whatever line it quoted
 * (url — title, a table row, visible text) is found. A quoted table row is matched by its role and name only: refs drift when
 * elements are added before them (seen on the mobile dogfood, e13 became e15) and hrefs carry per-visit ids (seen in the dogfood: a
 * userId query on a header link); the verifier joins several rows with "; ", so every part must be there. A redacted account value
 * or secret is a gap: the text around it must be there, and an evidence that is nothing but redaction is on no page. So is an
 * ellipsis, by which a verifier marks words it left out (`a … b`, `a [...] b`): such a quote was on no page, a replay found its
 * recording stale and a first run asked the verifier again. Dots a page writes itself are a gap too, with its words on both sides.
 */
function quoted(evidence: string): (said: string) => boolean {
  const needles = evidence.split(/\n|; |\[redacted\]|\[?(?:…|\.{3,})\]?/).map((part) => normalizeText(part).replace(/^e\d+ \| /, "").replace(/ \| href=\S+/, "").trim()).filter((part) => part !== "");
  return (said) => needles.length > 0 && needles.every(within(said));
}

/**
 * Whether what a page says (`said`) holds some words: as they stand, or with other white space. A page's text has a space
 * wherever two pieces of its markup meet, also inside what a user reads as one word: a price written as `$399` and `.99` is
 * `$399 .99` there and `$399.99` in the screenshot, which is how a verifier quoted it, and nothing was recorded of a claim that
 * held. Another device's page may write the same words in one piece, so it holds either way round.
 * ponytail: all white space, so `no table` is found in `notable`; a page's text that joins what the screen shows as one word
 * (the snapshot's, by where its text nodes meet) if two quotes are ever told apart by a space alone.
 */
function within(said: string): (words: string) => boolean {
  let tight: string | undefined;
  return (words) => said.includes(words) || (tight ??= said.replace(/\s/g, "")).includes(words.replace(/\s/g, ""));
}

/**
 * A verifier's quote as a replay finds it. One it put together from several places of the page (a dialog's heading, its buttons
 * and its note: joined by a dash or by nothing at all, a part in quote marks) is on no page as it stands: nothing was recorded
 * of such an assert, its writer was told to word the claim for what the page says, which it did, and every run asked the model.
 * It is kept as its parts, one a line, each found as a quote is. A part ends where the quote marks it, and elsewhere after two
 * words at least, so that words which stand apart on the page are no quote of it. A quote the page says as it stands stays as it
 * is, and so does one with a part the page does not say, which is then on no page.
 */
function parted(evidence: string, said: string): string {
  const says = (quote: string): boolean => quoted(quote)(said);
  if (says(evidence)) return evidence;
  const parts: string[] = [];
  for (const line of evidence.split(/\n|; /).filter((one) => one.trim() !== "")) {
    if (says(line)) parts.push(line.trim());
    else {
      for (const part of line.split(/ [—–-] |\[?(?:…|\.{3,})\]?/).map((one) => normalizeText(one).replace(/^["“”]+|["“”]+$/g, "")).filter((one) => one !== "")) {
        const found = says(part) ? [part] : runs(part, said);
        if (found === undefined) return evidence;
        parts.push(...found);
      }
    }
  }
  return parts.join("\n");
}

/** `quote` cut into runs of two words at least that `said` holds, the last of them as long as it can be; none where it cannot be cut so. */
function runs(quote: string, said: string): string[] | undefined {
  const words = quote.split(" ");
  const says = within(said);
  // Where a run can end, with where the longest run that ends there starts.
  const from = new Map([[0, 0]]);
  for (let i = 0; i < words.length; i++) {
    if (!from.has(i)) continue;
    // A run the page does not say is not said with a word more either.
    for (let j = i + 2; j <= words.length && says(words.slice(i, j).join(" ")); j++) if (!from.has(j)) from.set(j, i);
  }
  if (!from.has(words.length)) return undefined;
  const cut: string[] = [];
  for (let end = words.length; end > 0; end = from.get(end) as number) cut.unshift(words.slice(from.get(end) as number, end).join(" "));
  return cut;
}

/**
 * The words in what a verifier quoted of a page that is still working: its lines without their numbers (a percentage, the seconds
 * left: another at every look) and without the dots around them, and none of fewer than four letters, which any page says somewhere.
 */
const workingWords = (quote: string): string[] => quote.split(/\n|\d+/).map((part) => normalizeText(part).replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")).filter((part) => (part.match(/\p{L}/gu) ?? []).length >= 4);

/** The first of a proof's words that a page says still, as what the page lacks of the proof; undefined where they are gone. */
function stillSays({ words = [] }: Appeared, said: string): string | undefined {
  const left = words.find((one) => said.includes(one));
  return left === undefined ? undefined : `${JSON.stringify(left)} did not go`;
}

/** What a page lacks of what appeared when the assert was recorded, in words; undefined where the blocks have come and what came with them is gone. What the page says is another question (`stillSays`). */
function lacking(proof: Appeared, now: Kinds, base: Kinds): string | undefined {
  const { count, kind, gone } = proof;
  // A proof an earlier version made is counted as that version counted: as many came as there are more of its kind.
  const more = madeEarlier(proof) ? (one: string) => Math.max(risen(one, now.earlier?.counts, base.earlier?.counts), 0) : (one: string) => cameOf(one, now, base);
  const came = more(kind);
  if (came < count) return count === 1 ? `no new ${kind} came` : `${came} of ${count} new ${kind} came`;
  const left = gone.find((one) => more(one) > 0);
  return left === undefined ? undefined : `${left} did not go`;
}

/** What `a` has more of than `b`, each as often as it has more: two of three alike where `b` has one. */
function moreOf<T>(a: T[], b: T[], read: (one: T) => string): T[] {
  const left = b.map(read);
  return a.filter((one) => {
    const at = left.indexOf(read(one));
    if (at !== -1) left.splice(at, 1);
    return at === -1;
  });
}

/** A row in a sentence, by its kind and its words as a recording keeps them: `button "Close"`, and `button without words` of a row that says its kind twice or no word. */
const rowRead = (e: { role: string; name: string }): string => (e.name === "" || e.name === e.role ? `${e.role} without words` : `${e.role} ${JSON.stringify(e.name.slice(0, 80).trim())}`);

/** The first eight of a list, and how many more it has. */
const firstOf = (items: string[]): string => (items.length <= 8 ? items.join(", ") : `${items.slice(0, 8).join(", ")} and ${items.length - 8} more`);

/**
 * What an action took off the screen and put on it, where the address stayed: the rows, each kind once with how many of it, and
 * of the visible text the lines no such row says; and whether the action's own element went. An executor is asked for each
 * action with the page as it is then, and of the page before only this is left. Told "what is on screen changed" alone after
 * its click on the first item of a picker, it no longer knew that a picker had been open: it took a list of the page behind
 * for the picker's and clicked that one's first item too, in twenty steps of twenty, and in one of twenty once it read what
 * went and what came.
 * ponytail: the action's element is told by its kind and its words as its recording keeps them, eighty characters, so a control
 * that reads more is never said to have gone; hand the row over from `plan` if that bites. A row whose state alone changed
 * (a box ticked, a field filled) is in neither list: the table shows it.
 */
function changeOf(previous: Snapshot, now: Snapshot, action: Action): string {
  const lines = (snapshot: Snapshot): string[] => snapshot.text.split("\n").map((line) => line.trim()).filter(Boolean);
  const side = (head: string, from: Snapshot, to: Snapshot): string => {
    const rows = moreOf(from.elements, to.elements, rowRead);
    const kinds = new Map<string, number>();
    for (const row of rows) kinds.set(rowRead(row), (kinds.get(rowRead(row)) ?? 0) + 1);
    const words = [...new Set(moreOf(lines(from), lines(to), (line) => line))].filter((line) => !rows.some((row) => row.name.includes(line)));
    const parts = [
      rows.length === 0 ? "" : firstOf([...kinds].map(([row, n]) => (n === 1 ? row : `${n} × ${row}`))),
      words.length === 0 ? "" : `the words ${firstOf(words.map((line) => JSON.stringify(line.length > 80 ? `${line.slice(0, 80)}…` : line)))}`,
    ].filter(Boolean);
    return parts.length === 0 ? "" : ` ${head}: ${parts.join("; and ")}.`;
  };
  const on = action.seen === undefined ? undefined : rowRead(action.seen);
  const went = on !== undefined && previous.elements.some((e) => rowRead(e) === on) && !now.elements.some((e) => rowRead(e) === on);
  const change = `${side(`Gone from it${went ? ", with the element the action was done on" : ""}`, previous, now)}${side("New on it", now, previous)}`;
  return change === "" ? "" : `.${change}`;
}

/**
 * What the executor is told its last action did, from the page before it and the page now. A scroll moves the screen over the
 * page and a wait is the page's own doing: what a screen shows more or less after one of them is not said.
 */
function lastAction(previous: Snapshot, now: Snapshot, action?: Action): string {
  const reaction = reactionOf(previous, now);
  if (reaction === "address") return `Last action: the page went from ${previous.url} to ${now.url}`;
  if (reaction === "none") return "Last action: nothing on the page changed";
  return `Last action: the address stayed and what is on screen changed${action === undefined || PASSIVE.has(action.verb) ? "" : changeOf(previous, now, action)}`;
}

function numbered(actions: Action[], describe: (action: Action, index: number) => string = describeAction): string[] {
  return actions.length === 0 ? ["none"] : actions.map((a, i) => `${i + 1}. ${describe(a, i)}`);
}

/** An action with all that names its element: where it stands, too (`where`, as `describeSeen` takes it), and of an earlier version's recording every candidate, where `describeAction` names the first alone. */
function withLocators(action: Action, where: true | "on screen" = true): string {
  if (action.seen !== undefined) return `${action.verb} ${describeSeen(action.seen, where)}${action.value === undefined ? "" : ` = ${JSON.stringify(action.value)}`}`;
  const rest = (action.targets ?? []).slice(1);
  return `${describeAction(action)}${rest.length === 0 ? "" : ` (also ${rest.map(describeTarget).join(", ")})`}`;
}

/** Where an element stood, as `samePlace` compares it: the item of its list, else its named neighbours, else its number among those that read alike. */
function stood(seen: Seen): string {
  const kind = `the same kind of control, ${seen.type ?? seen.role}`;
  if (seen.item !== undefined) return `${kind}, in ${whichItem(seen.item)} of the same list`;
  if (`${seen.after ?? ""}${seen.before ?? ""}` !== "") return `${kind}, between the same neighbours`;
  return seen.twin !== undefined ? `${kind}, the same one of ${seen.twin.of} that read alike` : `${kind}, with nothing but its words changed where it stands`;
}

/**
 * What the element acted on reads beside the recorded one that stood there. Of two without words, whether they show the same
 * picture, where a digest of each one's is kept (`bare.picture`): under a chat's reply a speaker and a thumbs-up stand in the same
 * place as far as a recording keeps it, and told only that neither reads anything, a reviewer healed a click on the speaker in
 * six tries of fifteen of a step that names the thumbs-up. An earlier version's digest counts the background (`bare.icon`):
 * beside this version's the same digest is the same drawing, and another one says nothing, the drawing may stand on a background.
 */
function reads(recorded: Seen, now: Seen): string {
  if (recorded.name !== "" || now.name !== "") return `it reads ${JSON.stringify(now.name)}, and the recorded one read ${JSON.stringify(recorded.name)}`;
  const [was, is] = [recorded.bare?.picture ?? recorded.bare?.icon, now.bare?.picture ?? now.bare?.icon];
  const oneVersion = (recorded.bare?.picture === undefined) === (now.bare?.picture === undefined);
  return `neither has words${was === undefined || is === undefined || (was !== is && !oneVersion) ? "" : was === is ? ", and both show the same picture" : ", and the two show different pictures"}`;
}

/**
 * What code knows of each recorded element the re-plan did not act on as recorded: an element the re-plan acted on is the one
 * the recording names, as the lookup on the page found it (`plan` keeps such an element as the recording names it), or it
 * stands where that one stood under other words (`samePlace`; of a place that keeps both counts, by the one count a list of
 * another length leaves it, `endShown`), or neither. Of an earlier version's recording: a recorded
 * candidate still finds an element the re-plan acted on (`sameTarget`, in the same frame), or none does. By names alone a
 * look-alike elsewhere on the page read as the recorded control relabelled: a header's link was removed, the one under the
 * headline was clicked, and the step healed.
 * ponytail: whether the recorded element is still on the page is not looked up (a fresh plan has acted by now, and the page may be
 * another); an engine probe before the first planned action if a reviewer needs to tell a removed control from one the executor passed over.
 */
function ties(recorded: Action[], replanned: Action[]): string[] {
  const acted = [...replanned.entries()].filter(([, p]) => p.seen !== undefined || (p.targets ?? []).length > 0);
  if (acted.length === 0) return [];
  return recorded.flatMap((r, i) => {
    const was = r.targets ?? [];
    if ((r.seen === undefined && was.length === 0) || replanned.some((p) => sameAction(r, p))) return [];
    for (const [j, p] of acted) {
      if (!isDeepStrictEqual(r.frame ?? [], p.frame ?? [])) continue;
      // The plan keeps an element the recorded lookup found as the recording names it (`plan`), so the two descriptions are one.
      if (r.seen !== undefined && p.seen !== undefined && sameSeen(r.seen, p.seen)) return [`The element re-planned action ${j + 1} acted on is the one recorded action ${i + 1} names: ${describeSeen(r.seen, true)}.`];
      const shared = was.filter((t) => (p.targets ?? []).some((n) => sameTarget(t, n)));
      if (shared.length > 0) return [`The element re-planned action ${j + 1} acted on is still found by a locator of recorded action ${i + 1}: ${shared.map(describeTarget).join(", ")}.`];
    }
    for (const [j, p] of acted) {
      if (r.seen === undefined || p.seen === undefined || !isDeepStrictEqual(r.frame ?? [], p.frame ?? [])) continue;
      if (samePlace(r.seen, p.seen)) return [`The element re-planned action ${j + 1} acted on stands where the element of recorded action ${i + 1} stood (${stood(r.seen)}); ${reads(r.seen, p.seen)}.`];
      // A place that keeps both counts, on a list of another length: the count the element acted on shares with it. Told only
      // that it stands at neither place, a reviewer has no evidence that it is the item the step's words name.
      const [end, then, today] = [endShown(r.seen, p.seen), r.seen.item, p.seen.item];
      if (end === undefined || then === undefined || today === undefined) continue;
      const { from: _, ...item } = then;
      return [`The element re-planned action ${j + 1} acted on stands where the element of recorded action ${i + 1} stood, counted from the ${end} of its list, which has ${today.of} items and had ${then.of} when recorded (${stood({ ...r.seen, item: end === "end" ? { ...item, from: "end" } : item })}); ${reads(r.seen, p.seen)}.`];
    }
    return [r.seen === undefined ? `No element the re-plan acted on is found by a locator of recorded action ${i + 1}.` : `No element the re-plan acted on is the one recorded action ${i + 1} names, or stands where it stood.`];
  });
}

/**
 * A step's recorded actions as the executor is shown them, under their heading: each element by every locator, as the reviewer reads
 * it, and by its words where no locator holds any. One of several controls alike is recorded by its test id or its place in the page
 * alone, and the table shows neither. An action the step has done is marked, and one taken marks one recorded. By their number alone
 * the menu a phone opens first would pass for the link behind it, and the step could end before the link was clicked. Done is an
 * action on the element a recorded action names or on the one that stands where it stood, whatever that reads today (`sameAction`
 * by the place alone): a line left open after the click on a list's new first item reads as still to do, on the neighbour that has
 * the old words.
 * An action still to do names the row its locators find now (`rows`, by their refs), and its words are then said to be the recorded
 * ones. On a list that has a new first item the old words are a neighbour's: shown those and a css path alone, an executor took the
 * neighbour in five tries of twelve, and in three it reasoned about which row was meant until its answer was cut off.
 * The heading puts the step's words before a recorded line, as the executor's rules do: told only to do as recorded, an executor
 * opened the project a recording names, the second today, in twelve tries of twelve of a step that says the first.
 */
function recordedLines(recorded: Action[], taken: Action[], snapshot: Snapshot, rows: (string | undefined)[]): string[] {
  const left = taken.filter((a) => !PASSIVE.has(a.verb));
  let told = "";
  const lines = numbered(recorded, (was, i) => {
    const at = left.findIndex((a) => sameAction(was, a, true));
    if (at !== -1) left.splice(at, 1);
    const row = at === -1 ? snapshot.elements.find((e) => e.ref === rows[i]) : undefined;
    if (row !== undefined) told = `; a line's "now" is the row its recording finds on this page`;
    const words = was.seen !== undefined || targetName(was.targets ?? []) !== undefined ? "" : (was.fingerprint?.text ?? "");
    const named = words === "" ? "" : ` (named ${JSON.stringify(words)}${row === undefined ? "" : " when recorded"})`;
    return `${withLocators(was, "on screen")}${named}${at === -1 ? "" : " | done already"}${row === undefined ? "" : ` | now ${row.ref} ${JSON.stringify(row.name)}`}`;
  });
  return [`How this step was done when it was recorded (do the same actions on the same elements where the page still offers them, and act otherwise only where it does not or where the step's words describe another element; wait only while the page is still working${told}):`, ...lines];
}

/**
 * `previous` is the page the last action was performed on: without it the model cannot tell whether that action already did its job. `screenshot` is the size of the screenshot sent along, stated up front: the model answers its points in those pixels, and with its `scale` the rows that read the same say their place in them.
 * `recorded` is how the step was recorded: by the step's words alone, a later run took another control that fits them than the recording has, and the reviewer failed a step that worked. `rows` is the row of `snapshot` each of those actions is on now, by its ref (`Engine.finds`).
 */
export function executorPrompt(intent: string, taken: Action[], snapshot: Snapshot, lastError?: string, previous?: Snapshot, knowledge?: string[], screenshot?: { width: number; height: number; scale?: number }, recorded: Action[] = [], rows: (string | undefined)[] = []): string {
  return [
    `Step: ${intent}`,
    ...(screenshot === undefined ? [] : [`Screenshot: ${screenshot.width} × ${screenshot.height} pixels`]),
    ...(recorded.length === 0 ? [] : recordedLines(recorded, taken, snapshot, rows)),
    "Actions taken so far in this step:",
    ...numbered(taken),
    ...(previous === undefined ? [] : [lastAction(previous, snapshot, taken.at(-1))]),
    ...(lastError === undefined ? [] : [`Last attempt failed: ${lastError}`]),
    ...(knowledge ?? []),
    ...pageSection(snapshot, screenshot?.scale),
  ].join("\n");
}

/** `why` says how the recording stopped fitting: `replay missed action 2: …`, or a fresh plan's divergence. */
export function reviewerPrompt(intent: string, recorded: Action[], why: string, replanned: Action[], outcome: string, pageText: string, knowledge?: string[]): string {
  return [
    `Step: ${intent}`,
    `Recorded actions (${why}):`,
    ...numbered(recorded, (action) => withLocators(action)),
    "Re-planned actions on the current page:",
    ...numbered(replanned, (action) => withLocators(action)),
    ...ties(recorded, replanned),
    `Re-plan outcome: ${outcome}`,
    ...(knowledge === undefined ? [] : ["Relevant knowledge:", ...knowledge]),
    "Page text after the re-plan:",
    pageText.slice(0, 3000),
  ].join("\n");
}

export function askPrompt(question: string, hits: Hit[]): string {
  return [`Question: ${question}`, "Hits:", ...renderHits(hits, 6000, question)].join("\n");
}

/** `screenshot` is the size of the screenshot sent along, stated where the verifier answers a point in its pixels. */
/** `earlier`: the recorded words of a result that is waited for, which the page showed before the step and shows still: the verifier is told that they prove nothing. */
export function verifierPrompt(claim: string, snapshot: Snapshot, screenshot?: { width: number; height: number }, earlier?: string): string {
  const before = earlier === undefined ? [] : [`Before the step: the page already showed ${JSON.stringify(earlier)} before the step that this claim follows was done. Those words were there without the step and prove nothing of the claim: it holds only when something else on the page proves it, which may be the same words a second time.`];
  return [`Claim: ${claim}`, ...before, ...(screenshot === undefined ? [] : [`Screenshot: ${screenshot.width} × ${screenshot.height} pixels`]), ...pageSection(snapshot)].join("\n");
}

const NEEDS_REF = new Set<Decision["verb"]>(["click", "fill", "select", "check", "upload"]);
/** The verbs that act on their element when they name one: these need the point where the model sees it. */
const ON_ELEMENT = new Set<Decision["verb"]>([...NEEDS_REF, "press"]);


/** The controls a click and a check both select: by role, or an input by its type. */
const TOGGLED = new Set(["radio", "checkbox", "switch", "menuitemradio", "menuitemcheckbox"]);
const toggled = (a: Action): boolean => (a.seen !== undefined && (TOGGLED.has(a.seen.role) || /^input:(?:radio|checkbox)$/.test(a.seen.type ?? ""))) || (a.targets ?? []).some((t) => t.kind === "role" && TOGGLED.has(t.role)) || (a.fingerprint?.tag === "input" && TOGGLED.has(a.fingerprint.attrs?.type ?? ""));
/** The same verb, or a click where a check was recorded (and the reverse) on a radio or a checkbox: a model takes either for "select", and both select it. What the page did in answer is still held to the recording. */
const sameVerb = (recorded: Action, planned: Action): boolean => recorded.verb === planned.verb || ([recorded, planned].every((a) => (a.verb === "click" || a.verb === "check") && toggled(a)));

/** An action's value as far as the action reads it: a click reads none (a model sometimes answers the element's words as one), a check only "off". */
const valueRead = (a: Action): string | undefined => (a.verb === "click" ? undefined : a.verb === "check" ? (a.value === "off" ? "off" : undefined) : a.value);

/**
 * True when an action the executor just performed is the recorded one, as replay would have found it: same verb (sameVerb), value
 * (valueRead) and frame, and the same element. A plan keeps an element the recorded lookup finds on the page as the recording names
 * it, so two actions on one element name it alike (`sameSeen`). Of an earlier version's recording: a recorded
 * candidate is among the candidates that resolve to the chosen element now (a role candidate by role and name), its fingerprint
 * holding the way replay checks it (tag and attributes for a role candidate, the text too for any other).
 * `placeAlone` asks only whether the element acted on is where the recorded one was, whatever it reads today (`samePlace`; of an
 * earlier version's recording, a recorded locator finds it): what the step has done of its recording is said by that. What the
 * element reads is the reviewer's question, which a plan held to the whole action (`divergence` of the recording itself) is sent to.
 */
export function sameAction(recorded: Action, planned: Action, placeAlone = false): boolean {
  if (!sameVerb(recorded, planned) || valueRead(recorded) !== valueRead(planned) || !isDeepStrictEqual(recorded.frame ?? [], planned.frame ?? [])) return false;
  if (recorded.seen !== undefined || planned.seen !== undefined) return recorded.seen !== undefined && planned.seen !== undefined && (sameSeen(recorded.seen, planned.seen) || (placeAlone && samePlace(recorded.seen, planned.seen)));
  if (recorded.targets === undefined || planned.targets === undefined) return recorded.targets === planned.targets;
  const now = planned.targets;
  const was = placeAlone ? undefined : recorded.fingerprint;
  const is = planned.fingerprint;
  return recorded.targets.some((t) => now.some((n) => sameTarget(t, n)) && (was === undefined || is === undefined || fingerprintHolds(t.kind === "role" ? { ...was, text: is.text } : was, is)));
}

/** Scrolling and waiting are how the executor got to an element, not what the step did. */
const PASSIVE = new Set<Verb>(["scroll", "wait"]);

const REACTED: Record<Exclude<Reaction, "none">, string> = { address: "changed the page's address", screen: "changed what is on screen" };

/** What is said of an action the page answered when it was recorded, with `was`, and does not answer now. */
const unanswered = (action: Action, was: Exclude<Reaction, "none">): string => `${describeAction(action)} changed nothing on the page; when recorded it ${REACTED[was]}`;

/**
 * The first action a fresh plan does not repeat, as `action 2: <planned> instead of <recorded>` (scroll and wait aside), or undefined when it
 * repeats the recording. One the page did not answer as it did when recorded is no repeat: a plan held to its recording ends at such an
 * action, and only a device's first run, which is held to nothing, brings one here. `placeAlone` as in `sameAction`.
 */
export function divergence(recorded: Action[], planned: Action[], placeAlone = false): string | undefined {
  const was = recorded.filter((a) => !PASSIVE.has(a.verb));
  const now = planned.filter((a) => !PASSIVE.has(a.verb));
  for (let i = 0; i < Math.max(was.length, now.length); i++) {
    const r = was[i];
    const p = now[i];
    if (r !== undefined && p !== undefined && sameAction(r, p, placeAlone)) {
      if (p.reaction !== "none" || r.reaction === undefined || r.reaction === "none") continue;
      return `action ${i + 1}: ${unanswered(p, r.reaction)}`;
    }
    return `action ${i + 1}: ${p === undefined ? "nothing" : describeAction(p)} instead of ${r === undefined ? "nothing" : describeAction(r)}`;
  }
  return undefined;
}

/** `navigate "url"`, `press "Enter"`, `fill "Email"`: the decision as a refusal names it. */
const describeDecision = (decision: Decision, element: SnapshotElement | undefined) => (element !== undefined ? `${decision.verb} ${JSON.stringify(element.name)}` : decision.value === "" ? decision.verb : `${decision.verb} ${JSON.stringify(decision.value)}`);

type Outcome = { status: "done" | "blocked" | "budget"; actions: Action[]; /** The recording the plan was held to, as this version keeps it where the plan acted on its elements (`plan`). */ recorded?: Action[]; reason?: string; /** Set when the block came from the deny list: the reviewer is never asked. */ denied?: string; /** The budget ran out after a failed action: what failed last. */ lastError?: string };

function diff(before: Action[], after: Action[]): string[] {
  const old = before.map(describeAction);
  const next = after.map(describeAction);
  let common = 0;
  while (common < old.length && common < next.length && old[common] === next[common]) common++;
  return [...old.slice(0, common).map((l) => `    ${l}`), ...old.slice(common).map((l) => `  - ${l}`), ...next.slice(common).map((l) => `  + ${l}`)];
}

/** What a step that did not get done ends its words with: the executor's last error, and why the default project's actions did not do it on this device (`misfit`). */
const causes = (lastError: string | undefined, misfit: string | undefined): string => `${lastError === undefined ? "" : `; last error: ${lastError}`}${misfit === undefined ? "" : `; the default project's actions did not fit (${misfit})`}`;

/** The error of a step that did not finish, redacted like the lines the agent reports: a refusal quotes what the page shows (an account's email, say), and the error reaches the runner's output and CI logs. */
function failed(outcome: Outcome, at: string, redact: (text: string) => string, misfit?: string): Error {
  return new Error(redact(`${outcome.status === "blocked" ? "blocked" : outcome.reason} at ${at}${outcome.status === "blocked" ? `: ${outcome.reason}` : ""}${causes(outcome.lastError, misfit)}`));
}

/** A recorded action that no longer gets its reaction: thrown inside a step, and `do` makes it the step's failure. */
class NoReaction extends Error {}

/** `running()` is what a test whose time is up says of the step it was in: which, on which device, its model calls so far, and what its own failure would name as the cause. Undefined between steps. `elsewhere()` is how a fixture that acts on the product says so. `asking()` is what a run that may ask no model says of the step that asked one (the call limit of `omniqa test --max-calls`): which, on which device, and what its replay had missed; it counts no calls, the refused one was never made. */
export function createAgent(o: AgentOptions): Agent & { running(): string | undefined; asking(): string | undefined; elsewhere(): void; within<T>(name: string, fn: () => Promise<T>): Promise<T> } {
  const { engine } = o;
  // The recording the steps are in, and the name they are under: the test's, or while a steps function runs (`within`) that function's.
  let { store, title } = o;
  /** While a steps function runs, where what called it goes on: its recording, its name there, the place of its next step and the steps it has been at. */
  let caller: { store: RecordingStore; title: string; step: number; been: Set<string> } | undefined;
  /** ` of finishWizard` while that steps function runs: its steps are counted in it, the same for every test that calls it. */
  const of = (): string => (caller === undefined ? "" : ` of ${title}`);
  /** A step by its number and its words. */
  const where = (n: number, english: string) => `step ${n}${of()} (${JSON.stringify(english)})${o.project === undefined ? "" : ` on ${o.project}`}`;
  // Model calls are counted per step for the report lines, so a run log shows what each step cost and on which project.
  let calls = 0;
  /** The step that runs; its plan says what failed last. */
  let running: { at: string; lastError?: () => string | undefined; misfit?: string; missed?: string } | undefined;
  const models: Models = {
    /**
     * A model call of a step. An answer that cannot be used (cut off at twice its room too, not JSON, not what the schema asks for)
     * says nothing of the next one, and a test ended on it, a writer's round with the test: seen on a real product, a model that
     * reasoned past its room on one page of a first run. The same request is put once more, a model call like any other; a second
     * such answer is the step's failure.
     * ponytail: the same request, so a model that reasons past its room on this page may do so again; a line in the next prompt (answer with less) if one does.
     */
    async complete<T>(role: Role, request: ModelRequest): Promise<T> {
      const ask = (): Promise<T> => {
        calls++;
        return watched(o.models.complete<T>(role, request));
      };
      return ask().catch((err: unknown) => {
        if (!(err instanceof UnusableAnswer)) throw err;
        return ask();
      });
    },
  };
  const cost = () => `${calls} model call${calls === 1 ? "" : "s"}`;
  const budget = o.stepBudget ?? DEFAULT_STEP_BUDGET;
  const maxImageEdge = o.maxImageEdge ?? DEFAULT_MAX_IMAGE_EDGE;
  const missTimeout = o.missTimeout ?? 5_000;
  // ponytail: a native app's screen is read once. A read is slow there and a clock in the status bar changes the picture; the
  // same wait belongs here once a transition is seen to fool a model on a device.
  const settleTimeout = o.platform === undefined ? (o.settleTimeout ?? 1_500) : 0;
  const waitTimeout = o.waitTimeout ?? 60_000;
  const workTimeout = o.workTimeout ?? WORK_WAIT;
  const stillTime = o.stillTime ?? 1_000;
  const waiting = o.waiting ?? (<T>(_ms: number, work: () => Promise<T>): Promise<T> => work());
  const redact = o.redact ?? ((text: string) => text);
  // Every line the agent reports (annotations, stdout, the heal log a --persist commit quotes) is redacted too: a reasoning may quote what the page showed.
  const say = o.report ?? ((m: string) => console.log(m));
  const report = (m: string) => say(redact(m));
  const healOnMiss = o.explore || o.heal === true;
  /** The steps a person named to be recorded anew (`AgentOptions.rerecord`). */
  const rerecord = new Set((o.rerecord ?? []).map(String));
  /** Whether a person named the step with this number, of the test or of the steps function that runs (`finishWizard:2`). */
  const anew = (n: number): boolean => rerecord.has(caller === undefined ? String(n) : `${title}:${n}`);
  const replayOn = o.replay !== false;
  if (!replayOn && !o.explore) throw new Error(`replay is off and exploration is off for environment ${JSON.stringify(o.environment)}: every step would plan through the model, so nothing could run`);
  let step = 0;
  const onProduction = (n: number, english: string) => {
    if (o.tier === "prod") report(`omniqa: explored on production (${o.environment}): step ${n}${of()} ${JSON.stringify(english)}`);
  };

  const howToExplore = `run with --heal or --allow-explore ${o.environment}`;
  const withProduct = (base: string) => [base, ...(o.product === undefined ? [] : [`Product (.omniqa/product.yaml):\n${productForModels(o.product).trim()}`]), ...(o.instructions === undefined ? [] : [`Project instructions (.omniqa/instructions.md):\n${o.instructions.trim()}`])].join("\n\n");
  const deny = (o.deny ?? []).map((p) => p.trim()).filter((p) => p !== "");
  const denyLine = deny.length === 0 ? "" : `\nDenied in this environment, answer blocked instead of acting: ${deny.map((p) => JSON.stringify(p)).join(", ")}`;
  const readOnly = o.mutations === false;
  const platformLine = o.platform === undefined ? "" : `\n${deviceNote(o.platform, o.unsupported, o.browser)}`;
  const executorSystem = withProduct(`${EXECUTOR_SYSTEM}${o.search === undefined ? "" : `\n${SEARCH_VERB}`}${denyLine}${readOnly ? `\n${READ_ONLY_SYSTEM}` : ""}${platformLine}`);
  const forEnvironment = (pattern: string) => `matches deny pattern ${JSON.stringify(pattern)} for environment ${JSON.stringify(o.environment)}`;
  const readOnlyRefusal = (what: string) => `${what} would change environment ${JSON.stringify(o.environment)}, which is read-only (mutations: false in product.yaml)`;

  /** Why a decision is refused by the deny list, or undefined. Navigation is judged by its url, as the model wrote it and as the browser will open it from `page` (dot segments resolved); anything else by the element's name and href (the page itself was checked before the model was asked). */
  function denial(decision: Decision, element: SnapshotElement | undefined, page: string): string | undefined {
    const texts = decision.verb === "navigate" ? [decision.value, URL.parse(decision.value, page)?.href] : [element?.name, element?.href];
    for (const text of texts) {
      const pattern = deniedBy(deny, [text]);
      if (pattern === undefined) continue;
      const via = text === decision.value || text === element?.name ? "" : ` (${text})`;
      return `${describeDecision(decision, element)}${via} ${forEnvironment(pattern)}`;
    }
    return undefined;
  }

  function lookUp(query: string, limit: number): Hit[] {
    const hits = (o.search as Search)(query, limit);
    report(`omniqa: search ${JSON.stringify(query)} -> ${hits.length} hits${hits.length === 0 ? "" : ` (${hits.map((h) => `${h.file} › ${h.heading}`).join(", ")})`}`);
    return hits;
  }

  /** The engine's screenshot at the model's maxImageEdge, asked for again with a shorter long edge while its base64 is over MAX_SCREENSHOT_BYTES; an engine that does not scale it down fails the step. */
  /**
   * The screenshot a model is shown: taken again until two in a row are the same picture, for `settleTimeout` ms at most. A page in
   * the middle of a transition (a form's step sliding out for the next) is painted as it was while its elements are the new ones
   * already, and a model shown that picture says what it sees, the old page. `moved` says the picture changed while it was
   * waited for: what was read of the page before it is older than the picture.
   */
  async function screenshot(): Promise<Screenshot & { moved: boolean }> {
    // The edge the picture fitted at is kept: the next one is asked for at it.
    let edge = maxImageEdge;
    const take = async (): Promise<Screenshot> => {
      let shot = await engine.screenshot(edge);
      while (shot.png.length > MAX_SCREENSHOT_BYTES) {
        const { width, height } = pngSize(shot.png);
        // The base64 shrinks about with the image's area: the edge by the square root of the excess, with a margin.
        edge = Math.floor(Math.max(width, height) * Math.sqrt(MAX_SCREENSHOT_BYTES / shot.png.length) * 0.9);
        shot = await engine.screenshot(edge);
        // Each round shrinks the long edge by a tenth at least or ends here, so the loop ends.
        const now = pngSize(shot.png);
        if (Math.max(now.width, now.height) > edge) throw new Error(`the screenshot is ${now.width} × ${now.height} pixels, over the ${edge} asked for on its long edge to bring its base64 under ${MAX_SCREENSHOT_BYTES} bytes`);
      }
      return shot;
    };
    const deadline = Date.now() + settleTimeout;
    let shot = await take();
    if (settleTimeout <= 0) return { ...shot, moved: false };
    for (let moved = false; ; moved = true) {
      const again = await take();
      if (again.png === shot.png) return { ...again, moved };
      if (Date.now() >= deadline) return { ...again, moved: true };
      shot = again;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /**
   * A note in the project's memory. A test's first run notes no heal: what the run of a draft met is its writer's to read, in the
   * run's own outcome, and the draft may not be kept. A case that was stopped or needs a human had left the heals of its drafts
   * in the memory, notes of a test that never was, for every later run to be shown.
   */
  async function remember(kind: MemoryKind, heading: string, body: string): Promise<void> {
    if (kind === "heals" && o.firstRun === true) return;
    try {
      await o.memory?.remember(kind, redact(heading), redact(body));
    } catch (err) {
      report(`omniqa: could not write memory: ${(err as Error).message}`);
    }
  }

  /**
   * What the page did in answer to `action`, performed on `before`: the first difference within the miss timeout, and past it for as long as
   * a request the action led to has no answer (`Engine.pending`), and half a second more for the page to show the answer. `was` is the
   * reaction the action is held to, its recorded one: none is not looked for, and one that is missing now ends the step. A recorded word is
   * kept as it is, since whether the product answered is checked, not how.
   * ponytail: a page that works with no request open (it asks every few seconds whether its result is there) and shows nothing meanwhile has the miss timeout; a setting of its own if that bites.
   */
  async function reacted(action: Action, before: Snapshot, was: Reaction | undefined): Promise<Reaction> {
    if (was === "none") return was;
    // The action is done: the page is counted from what it was before it, and watched while its answer is waited for.
    starting = false;
    const started = Date.now();
    let until = started + missTimeout;
    const change = async (most: number): Promise<Reaction> => {
      for (;;) {
        const now = reactionOf(before, await engine.snapshot());
        if (now !== "none") return now;
        if ((await engine.pending?.()) === true) until = Math.max(until, Date.now() + 500);
        if (Date.now() >= Math.min(until, started + most)) return now;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    let now = await watched(change(missTimeout));
    // The miss timeout is the test's time, as it always was: only what goes past it is a wait for the page's work.
    if (now === "none" && Date.now() < until) now = await waiting(workTimeout, () => watched(change(workTimeout)));
    if (now !== "none") return was ?? now;
    if (was !== undefined) throw new NoReaction(unanswered(action, was));
    return "none";
  }

  /**
   * The executor's `wait`, after the engine's own, which is over once the network is idle: a page that worked for a minute took a
   * step's whole budget in seconds. Looks at the page, with no model call, until it differs from `before`, the page the wait was
   * decided on, and then until two looks in a row are the same, `ms` at most. `gap` is the time between two looks.
   * ponytail: a change is what `reactionOf` compares, so a picture that comes without a word is none, and a page that never stands
   * still (a clock, a player) never comes to rest: either costs the whole time. A comparison of the screenshots if that bites.
   */
  async function stay(before: Snapshot, ms: number, gap: number): Promise<void> {
    const until = Date.now() + ms;
    for (let last = before, changed = false; ; ) {
      const now = await engine.snapshot();
      if (changed && reactionOf(last, now) === "none") return;
      changed ||= reactionOf(before, now) !== "none";
      const left = until - Date.now();
      if (left <= 0) return;
      last = now;
      await new Promise((resolve) => setTimeout(resolve, Math.min(gap, left)));
    }
  }

  /**
   * What an assert with a timeout counts from: the look at the page before the last step that acted on it (`base`), every look
   * since, with when it was and what the page was then (`still`: how much it said, in how many blocks of each kind), and whether
   * anything has kept moving since that did not before. While that step has not acted yet (`starting`) each count is the one to
   * count from: what comes until then (a page that is still filling) is none of the step's doing. It may be the doing of the step
   * before, whose tally is `older` until then: a step that ends without having acted (it only waited) hands that one back, with
   * what came and went meanwhile. `page` is what the page showed at that count, where it could be read then: words that stood
   * there prove no result that is waited for. A look knows since when the page is what it found (`from`), and what a page said
   * that had been so for `stillTime` (`said`): a run would pass on such a page, so no proof may hold on one that waited.
   * `all` is what the page said then beyond its screen as well (`allOf`), at that count and at each such look.
   */
  let tally: { base: Kinds; looks: { at: number; still: string; seen: Kinds; from: number; said?: string; all?: string }[]; moved: boolean; page: Snapshot | undefined; all?: string } | undefined;
  let older: typeof tally;
  let starting = false;

  /**
   * Whether the test's recording holds a proof an earlier version made, or that of a steps function it calls does: the engine
   * counts that version's kinds as well then, and such a proof is waited for as it was. Looked for once, in the recordings as
   * the test finds them: the step that starts a result and the proof of it may be on either side of a call.
   */
  let old: boolean | undefined;
  const earlierProofs = (): boolean => {
    const test = caller ?? { store, title };
    // A store that does not say what is recorded where may hold one.
    if (test.store.at === undefined) return true;
    // A test's recorded steps are its first ones: each step that passed has an entry.
    for (const entries of recordedFrom(test.store, test.title, 0, undefined, true)) if (entries.flatMap((entry) => ("evidence" in entry ? (readAppeared(entry.evidence) ?? []) : [])).some(madeEarlier)) return true;
    return false;
  };

  /**
   * All a page says, on its screen (`screen`, as it was just read) and scrolled away: a snapshot is what the screen shows, and a
   * phone's screen ends above a list that a desktop's shows. Undefined where the engine reads no more than its screen, or cannot
   * read the page now: the screen's words are all that is known of it then. Read only on a run in which a model may look: a
   * look of the verifier's is what it is held against (`weighed`), and a replay asks for none.
   */
  const allOf = async (screen: Snapshot): Promise<string | undefined> => {
    const whole = healOnMiss || rerecord.size > 0 ? await engine.whole?.().catch(() => undefined) : undefined;
    return whole === undefined ? undefined : `${saidOn(screen)}\n${saidOn(whole)}`;
  };

  /** The page's elements by kind, kept for the assert to come. Undefined where the engine does not count them or the page cannot be read now. */
  async function count(): Promise<Kinds | undefined> {
    old ??= earlierProofs();
    const since = starting ? older : tally;
    const seen = await engine.kinds?.(undefined, { since: since?.base.look, earlier: old }).catch(() => undefined);
    if (seen === undefined) return undefined;
    if (calm !== undefined && (seen.counts[MOVING] ?? 0) > calm) busy = true;
    if (starting) {
      const page = await engine.snapshot().catch(() => undefined);
      const all = page === undefined ? undefined : await allOf(page);
      tally = { base: seen, looks: [], moved: false, page, ...(all === undefined ? {} : { all }) };
    }
    if (since !== undefined) {
      const still = `${seen.size} ${JSON.stringify(Object.entries(seen.counts).toSorted())}`;
      const last = since.looks.at(-1);
      const [from, known] = last?.still === still ? [last.from, last] : [Date.now(), undefined];
      // Read once for a page that stands: one that is being written (a reply, word by word) is another at every look, and is not read.
      let { said, all } = known ?? {};
      if (said === undefined && Date.now() - from >= stillTime) {
        const page = await engine.snapshot().catch(() => undefined);
        if (page !== undefined) [said, all] = [saidOn(page), await allOf(page)];
      }
      since.looks.push({ at: Date.now(), still, seen, from, ...(said === undefined ? {} : { said }), ...(all === undefined ? {} : { all }) });
      since.moved ||= cameOf(MOVING, seen, since.base) > 0;
    }
    return seen;
  }

  /** `work`, with the page counted until it is over: a loader and typing dots come and go while a model thinks or a step waits, and leave no trace on the page as it is then. */
  async function watched<T>(work: Promise<T>): Promise<T> {
    if (engine.kinds === undefined || (tally === undefined && !starting)) return work;
    const end = work.then(() => true, () => true);
    for (let over = false; !over; ) {
      await count();
      over = await Promise.race([end, new Promise<boolean>((resolve) => setTimeout(resolve, stillTime / 4, false))]);
    }
    return work;
  }

  /**
   * Looks at the page, with no model call, until `there` has held of it for `stillTime` on end with nothing changed: the page as it
   * then stands, or undefined where `until` came first. A page that was so before `until` may stand still for the rest of it after.
   * `there` reads the page (`page`) only where its count is not enough to say.
   */
  async function rest(until: number, there: (now: Kinds, page: () => Promise<Snapshot>) => boolean | Promise<boolean>): Promise<Look | undefined> {
    for (let first: (Look & { at: number }) | undefined; ; ) {
      const seen = await count();
      let read: Promise<Snapshot> | undefined;
      const page = () => (read ??= engine.snapshot());
      const look = seen !== undefined && (await there(seen, page)) ? { seen, snapshot: await page(), at: Date.now() } : undefined;
      if (look === undefined || first === undefined || !samePage(first, look)) first = look;
      else if (look.at - first.at >= stillTime) return look;
      if (Date.now() >= until && (first === undefined || first.at >= until)) return undefined;
      await new Promise((resolve) => setTimeout(resolve, stillTime / 4));
    }
  }

  /**
   * The proofs of the asserts that will count from a recorded step: those the recording has by what appeared before the next step
   * that acts, and none yet where it has nothing for the step right after it and the model may record one there. Undefined where no
   * assert will count from the step.
   */
  function countedFrom(index: number): Appeared[] | undefined {
    if (store.at === undefined) return undefined;
    const proofs: Appeared[] = [];
    let none = true;
    for (const next of after(index)) {
      none = false;
      proofs.push(...next.flatMap((entry) => ("evidence" in entry ? (readAppeared(entry.evidence) ?? []) : [])));
      if (next.every((entry) => "actions" in entry && entry.actions.some((action) => !PASSIVE.has(action.verb)))) break;
    }
    // Further on, no recording is as a rule the end of the test, whose last step has nothing to wait for.
    return proofs.length > 0 || (o.explore && none) ? proofs : undefined;
  }

  /** What is recorded at the places after a step's, in the order a run comes to them (`recordedFrom`). */
  const after = (index: number): Generator<Entry[]> => recordedFrom(store, title, index + 1, caller);

  /**
   * What is recorded from a place on, in the order a run comes to it: at the call of a steps function what the function has
   * recorded, from its first step on, and after a function's last step what is recorded after its call (`back`). A step that
   * starts a result and the assert that waits for it are then found beside each other, whichever of the two a function holds.
   * It ends where nothing more is known: at the test's end, and at a function that has recorded nothing yet, whose steps
   * are still to come; `past` goes on behind such a call, for one who asks what is recorded at all.
   */
  function* recordedFrom(from: RecordingStore, name: string, i: number, back?: { store: RecordingStore; title: string; step: number }, past = false): Generator<Entry[]> {
    while (from.at !== undefined) {
      const entries = from.at(name, i);
      const call = back === undefined ? entries.find((entry): entry is StepsEntry => "steps" in entry) : undefined;
      if (call !== undefined) {
        const own = o.steps?.(call.steps);
        if (own?.at !== undefined && own.at(call.steps, 0).length > 0) [back, from, name, i] = [{ store: from, title: name, step: i + 1 }, own, call.steps, 0];
        else if (past) i++;
        else return;
      } else if (entries.length > 0) {
        yield entries;
        i++;
      } else if (back === undefined) return;
      else [from, name, i, back] = [back.store, back.title, back.step, undefined];
    }
  }

  /**
   * The pages that stood still between the step and the last of the result's words, each as its last look found it, for how long,
   * and what it said where it stood for `stillTime`.
   */
  function waitsOf(here: Kinds, { base, looks }: NonNullable<typeof tally>): { ms: number; seen: Kinds; said?: string }[] {
    const waits: { ms: number; seen: Kinds; said?: string }[] = [];
    let from: (typeof looks)[number] | undefined;
    for (const one of looks) {
      const look = one.seen.look ?? 0;
      if (look <= (base.look ?? 0) || look >= (here.changed ?? 0)) continue;
      if (from?.still !== one.still) {
        from = one;
        waits.push({ ms: 0, seen: one.seen });
      }
      waits[waits.length - 1] = { ms: one.at - from.at, seen: one.seen, ...(one.said === undefined ? {} : { said: one.said }) };
    }
    return waits;
  }

  /**
   * What proves a result in place of its words, from what is `here` where the verifier sees it: a block there that came since the
   * step and shows something, the outermost such, and the innermost where the result is a picture (a reply of three paragraphs is
   * one block, and a picture is the result whatever stands around it); one more of its kind than any page had that stood still
   * before the last of the result came, and where the result has no more than such a page, one more than those of them on which
   * nothing moved that is gone now, with `moving` as gone. A replay passes on a page that holds the proof while it stands still,
   * so a proof is held against the pages that did: a block that showed all it shows on the one that waited longest is none (a
   * turn that came with the sent message), and there is no proof where no page waited (a result that was there at once). Nor is
   * one a proof that had held at a look which found the claim `unproven`.
   * Where a page that waited has as many blocks as the one with the result (a card for each picture to come, a line in the reply's
   * place that says it is being written) and nothing that moved is gone, what that page said of its work tells the two apart: the
   * words the verifier `named` while it waited, which the result's page says no more. The proof then says that they are gone, and
   * is one more block than any page had that stood still and did not say them: a moment with neither the words nor the result.
   * Where the claim counts its results (`several`: four pictures, by the verifier's word, which points at one of them), the proof
   * is that so many of the kind came, and none where fewer did: a proof of one would pass on a batch that lost three.
   * ponytail: the first kind at the point of which so many came; where each result brings two of its kind (a picture and a
   * badge that is one), half the batch is enough for it. The kind of which exactly so many came, if a product shows its results so.
   * ponytail: the verifier's word for it; a page that says of its work what no look of the verifier's saw keeps the count against
   * it, and there is no proof. Reading the words off the pages that waited, if a model leaves them out.
   * ponytail: it says that a block came and not what it holds, so an error shown in a reply's own block passes for the reply, and
   * a list that drops an old block for each new one never has one more. An assert on the words that stay the same covers the first.
   * ponytail: how many there were `before` counts every block of the kind, a list among them that holds nothing but such blocks:
   * a step then waits for one more than the user sees, which the page has by then; counting the outermost only if that bites.
   * ponytail: a walk is slower than a replay, which may see a page the walk never did: a row of the result's kind that says who
   * answers, before the result. A test's first run looks at the proof once (`AgentOptions.firstRun`); one a heal makes on a later
   * run is not looked at again. The pages a step saw on its way, held against the words the verifier quotes, if a product has such a row.
   */
  function proofOf(here: Kinds, counted: NonNullable<typeof tally>, unproven: Look[], named: string[], several = 1): Appeared | undefined {
    const { base, moved } = counted;
    const gone = moved && cameOf(MOVING, here, base) === 0 ? [MOVING] : [];
    const waits = waitsOf(here, counted);
    const longest = waits.reduce<(typeof waits)[number] | undefined>((a, b) => (a === undefined || b.ms >= a.ms ? b : a), undefined);
    if (longest === undefined && unproven.length === 0) return undefined;
    const held = waits.filter((wait) => wait === longest || wait.ms >= stillTime);
    const blocks = (here.at ?? []).filter(({ kind }) => showsOf(kind) !== undefined && cameOf(kind, here, base) > 0 && redact(kind) === kind);
    const picture = showsOf(blocks[0]?.kind ?? "") === "picture";
    const unmoved = held.filter((wait) => gone.every((one) => cameOf(one, wait.seen, base) === 0));
    // Only the words that a page said which nothing else tells from the result: each word more is one more thing a later run waits for.
    const words = named.filter((one) => unmoved.some((wait) => wait.said?.includes(one)));
    const silent = unmoved.filter((wait) => !words.some((one) => wait.said?.includes(one)));
    for (const [against, said] of [[held, []], [unmoved, []], ...(words.length === 0 ? [] : [[silent, words]])] as [typeof held, string[]][]) {
      for (const { kind, from: since } of picture ? blocks : blocks.toReversed()) {
        if (longest !== undefined && since <= (longest.seen.look ?? 0)) continue;
        const now = cameOf(kind, here, base);
        const proof: Appeared = { count: Math.max(several, longest === undefined ? now : Math.max(0, ...against.map((wait) => cameOf(kind, wait.seen, base))) + 1), kind, before: base.counts[kind], gone, ...(said.length === 0 ? {} : { words: said }) };
        if (now >= proof.count && unproven.every((then) => (lacking(proof, then.seen, base) ?? stillSays(proof, saidOn(then.snapshot))) !== undefined)) return proof;
      }
    }
    return undefined;
  }

  /**
   * The page was waited for and no element has been acted on since. A replayed wait is over in seconds, whatever the page does, so
   * the replay of the next action that has an element gives that element its time (`Engine.ready`), and an assert its evidence. Kept
   * from step to step: the executor waits at the end of the step that started the work as often as at the start of the next.
   */
  let patient = false;
  const acted = (action: Action): void => {
    if (!PASSIVE.has(action.verb)) starting = false;
    if (action.verb === "wait") patient = true;
    else if (onElement(action)) patient = false;
  };

  /**
   * The address of the page the last action began on, none once a fixture has acted on the page since (`elsewhere`), and whether
   * the step that is running began by waiting for its page to stand still (`rest`): it has waited for that page already.
   */
  let address: string | undefined;
  let rested = false;

  /**
   * How much moved on the page before the action that its work came with (`MOVING`: typing dots, a loader, the cursor of a reply
   * that is being written), and whether more has moved at a look since. The page has finished that work once no more moves than
   * did then. Of one address: another is another page, and how much moves there says nothing of the one before (`begins`).
   */
  let calm: number | undefined;
  let busy = false;

  /** An action is about to begin on the page at `url`. */
  const begins = (url: string): void => {
    if (url !== address) [calm, busy] = [undefined, false];
    address = url;
  };

  /** How much moves on the page at a look now; nothing where the engine cannot count it. */
  const moves = async (): Promise<number | undefined> => {
    const seen = await count();
    return seen === undefined ? undefined : (seen.counts[MOVING] ?? 0);
  };

  /**
   * Asked right before an action is done: whether the page has finished what it was seen to do since an earlier action on its
   * address, more having moved on it than before that action and no more moving now. A step that is planned notes that of the
   * action (`Action.gone`): a model's seconds gave the page the time, and a replay acts the moment its element is there. A chat
   * took no Enter while a reply was being written: a replay typed the next message and pressed Enter a second after the last,
   * the message stayed in its box, and the step passed on what the reply changed on the page.
   * `at`: the recording notes it of this action, a replayed one, and the page is given the time: until no more has moved than
   * before for half of `stillTime` on end, since a page may show its work a moment after the action that starts it, and the work
   * timeout at most, of which the miss timeout is the test's time, as with a reaction. A page that has not finished by then is
   * acted on all the same and taken as it is from there on, and the run says so, with where it is (`at`).
   * ponytail: what moves is what the engine counts as moving, on one address. A page that works with nothing moving (a loader a
   * script moves, a reply written with no cursor), one whose work takes it to another address (a chat that gets its own with the
   * first message) and one that moves more for good once its work is over (a reply that brings a pulsing button) are not seen to
   * finish: nothing is noted, and a replay acts at once, as it did. `Engine.pending` and a page that still changes if the first
   * bites, the engine's word on whether the document is the same for the second, how far the movement went down for the third.
   */
  async function quiet(at?: string): Promise<boolean> {
    let moving = await moves();
    const level = calm;
    if (at !== undefined && level !== undefined && moving !== undefined) {
      const started = Date.now();
      let since: number | undefined;
      /** Looks until no more has moved than before for half the still time on end; false where `most` ms since the wait began came first. */
      const still = async (most: number): Promise<boolean> => {
        for (; moving !== undefined; moving = await moves()) {
          since = moving > level ? undefined : (since ?? Date.now());
          if (since !== undefined && Date.now() - since >= stillTime / 2) return true;
          if (Date.now() >= started + most) return false;
          await new Promise((resolve) => setTimeout(resolve, stillTime / 4));
        }
        // A page that cannot be counted any more is not waited for.
        return true;
      };
      if (!(await still(missTimeout)) && !(await waiting(workTimeout, () => still(workTimeout)))) {
        report(`omniqa: ${at} waited ${Math.round(workTimeout / 1000)} s for the page to finish what it was doing, and more moves on it still than before: going on`);
        [calm, busy] = [undefined, false];
      }
    }
    if (moving === undefined) {
      [calm, busy] = [undefined, false];
      return false;
    }
    const gone = busy && calm !== undefined && moving <= calm;
    if (calm === undefined || moving <= calm) calm = moving;
    return gone;
  }

  /**
   * Before a replayed action, gives a page that has just opened the time to come up: a page at another address than the last
   * action began on, or one a fixture has acted on since. A replay acts the moment its element is there, and a page shows that
   * before it is done opening. A chat dimmed itself under a hint a second after it opened, which any click closes: the walk that
   * recorded the test clicked its first button with the hint there, as a person does, and a replay had clicked it before, so the
   * hint lay over the next step's button for good. And a sign-up loads the page again at its own address: a chat put another
   * message box in the place of its first a tenth of a second later, at about the moment a replay typed, and a message that went
   * into the first box was gone, its step planned by a model.
   * The page has come up once its first requests are answered and nothing new has come on its screen for half of `stillTime` since,
   * its digits aside, and is waited for the miss timeout at most, as an element is. No element says so in its place: on that chat
   * the next step's button was there a quarter of a second before the hint, and one that only an earlier step brings never comes.
   * ponytail: a page that the product or the test's own code loads again at its own address is not waited for, a layer that comes
   * later than that after the page's last change is met as before, and a page that keeps a request open from the start (a long
   * poll) costs the miss timeout each time it opens. The engine's count of the documents it loaded if the first bites, a click
   * that a layer blocks planned again if the second does, and for the third what `pending` of the web engine names.
   */
  async function comeUp(): Promise<void> {
    // An engine that does not see a page's requests (a native app) has no page that opens, and one that counts nothing either has none whose address is asked for.
    if (engine.pending === undefined && engine.kinds === undefined) return;
    let page = await engine.snapshot();
    const wait = async (): Promise<void> => {
      const until = Date.now() + missTimeout;
      let answered = false;
      for (let since = Date.now(); ; ) {
        if (!answered && (await engine.pending?.()) !== true) [answered, since] = [true, Date.now()];
        if ((answered && Date.now() - since >= stillTime / 2) || Date.now() >= until) return;
        await new Promise((resolve) => setTimeout(resolve, stillTime / 8));
        const now = await engine.snapshot();
        if (standing(now) !== standing(page)) since = Date.now();
        page = now;
      }
    };
    // What comes while the page opens is none of the step's doing: it is counted as while a step waits.
    if (engine.pending !== undefined && page.url !== address && !(rested && starting)) await watched(wait());
    begins(page.url);
  }

  /** Whether this is the test's first run on this project and it has recorded nothing of its own for the step: what the store gives is the default project's, made on another device. */
  const borrows = (key: string): boolean => o.firstRun === true && store.owns?.(title, key) === false;

  /** The keys of the steps this run has been at: what is recorded under one is that step's, and no later step's to take. */
  let been = new Set<string>();
  /** The run has said under the test whose run moves a recording that is not this project's to move (`inPlace`). */
  let told = false;
  /**
   * The step's recording is under its key from here on, where the test has one for its words: a step that finds none at its place
   * takes the one its words have at another, and the recordings after that one come with it (`renumbered`). A step put into a test
   * by hand, taken out of it or moved leaves each step after it at another place than its recording was made at; the run that
   * meets it moves them, once for the test, and says so. No model is asked, and exploring need not be on.
   * What the first project recorded is that project's run to move (`renumbered`). A further project that runs alone finds
   * nothing at the step's place: a look at a changed test on a phone, with no model allowed, stopped at the call limit with no
   * word of why. Such a step is told whose run moves its recording (the answer): the run says it once under the test where a
   * model plans the step, and the step says it where it fails for having no recording and where it is asked about (`asking`).
   */
  async function inPlace(index: number, words: string, kind: "do" | "assert" | "steps"): Promise<string | undefined> {
    const key = stepKey(index, words);
    const entry = store.get(title, key);
    let apart: string | undefined;
    if (entry === undefined || kindOf(entry) !== kind) {
      const found = await store.renumber?.(title, key, kind, been);
      if (found?.by !== undefined) {
        apart = `its words are recorded as step ${found.from + 1} on ${found.by}, whose run moves that recording to this place: where the test was changed by hand, run it on ${found.by} first`;
        if (o.explore && !told) report(`omniqa: nothing recorded at the place of ${where(index + 1, words)}: ${apart}`);
        told = true;
      } else if (found !== undefined) report(`omniqa: moved ${where(index + 1, words)}: it was recorded as step ${found.from + 1}${found.moved === 1 ? "" : `, and the ${found.moved === 2 ? "recording" : `${found.moved - 1} recordings`} after it moved with it`}; no model was asked`);
    }
    been.add(key);
    return apart;
  }

  /**
   * Plans the step on the page as it is, `taken` done already. The executor is shown how the step was recorded, with the row each of
   * its actions is on now, and an action that repeats the recording is held to its reaction; with a `borrowed` one (`borrows`) it keeps
   * the reaction it gets. `previous` is the page the last of `taken` was done on, where the executor needs to know what that did.
   * An action on the row a recorded action's element is on (`Engine.finds`) is on that element: it is kept as the recording names
   * it, so the two read as one action wherever they are compared; and a recorded action of an earlier version takes what the engine
   * sees of the element in place of its locators. The outcome's `recorded` is the recording as the plan leaves it.
   */
  async function plan(intent: string, taken: Action[], reference: Action[] = [], borrowed = false, previous?: Snapshot): Promise<Outcome> {
    const actions = [...taken];
    const recorded = [...reference];
    /** The recorded actions a fresh one is held to, in order, scrolls and waits aside: as a plan is compared with its recording. */
    const held = (): Action[] => recorded.filter((a) => !PASSIVE.has(a.verb));
    const out = (outcome: Outcome): Outcome => ({ ...outcome, recorded });
    let lastError: string | undefined;
    if (running !== undefined) running.lastError = () => lastError;
    let knowledge: string[] | undefined;
    /** The actions of this plan the page answered, as the executor named them, with what the page did; and the ones it was asked about (below). */
    const answered = new Map<string, Exclude<Reaction, "none">>();
    const asked = new Set<string>();
    /**
     * How long the waits of this step have stayed, and how far apart the next one looks at the page: a second at first, and twice as
     * far each time. A page that says every few seconds what it is doing now stands still in between: the waits after the first
     * stay through that, where a fixed second would end each of them, and the step's budget, at the next line it says.
     */
    let waited = 0;
    let gap = waitTimeout / 60;
    for (let i = 0; i < budget; i++) {
      let snapshot = await engine.snapshot();
      // A picture that moved while it was waited for is newer than what was read of the page: the elements are read again.
      const shot = await screenshot();
      if (shot.moved) snapshot = await engine.snapshot();
      const onDeniedPage = deniedBy(deny, [snapshot.url]);
      if (onDeniedPage !== undefined) {
        const reason = `acting on ${snapshot.url} ${forEnvironment(onDeniedPage)}`;
        return out({ status: "blocked", actions, reason, denied: reason });
      }
      const { width, height } = pngSize(shot.png);
      // Asked for each decision, of the table it reads: a ref is another row's once the page has changed.
      const rows = recorded.length === 0 ? undefined : await engine.finds?.(recorded, snapshot).catch(() => undefined);
      const decision = await models.complete<Decision>("executor", { system: executorSystem, prompt: executorPrompt(intent, actions, snapshot, lastError, previous, knowledge, { width, height, scale: shot.scale }, recorded, rows), schema: DECISION_SCHEMA, images: [shot.png] });
      // A click takes no value. One the model wrote anyway (a word of the step, the place it read off the table) is no part of
      // the action: handed on, it was recorded with the click and shown with it from then on.
      if (decision.verb === "click") decision.value = "";
      if (decision.verb === "done") return out({ status: "done", actions });
      if (decision.verb === "blocked") return out({ status: "blocked", actions, reason: decision.reason });
      if (decision.verb === "search") {
        if (o.search === undefined) {
          lastError = "knowledge search is not available: run omniqa ingest or omniqa crawl, then omniqa index";
          continue;
        }
        knowledge = [`Knowledge for ${JSON.stringify(decision.value)}:`, ...renderHits(lookUp(decision.value, 3), 1500, decision.value)];
        lastError = undefined;
        continue;
      }
      previous = undefined;
      const element = snapshot.elements.find((e) => e.ref === decision.ref);
      if ((NEEDS_REF.has(decision.verb) || decision.ref !== "") && element === undefined) {
        lastError = `ref ${JSON.stringify(decision.ref)} is not in the table`;
        continue;
      }
      const refused = readOnly && mutates(decision, element) ? readOnlyRefusal(describeDecision(decision, element)) : denial(decision, element, snapshot.url);
      if (refused !== undefined) return out({ status: "blocked", actions, reason: refused, denied: refused });
      // Enter in a field sends its form as a click on the form's button does: judged by that button and the form's address.
      const sends = deny.length > 0 && decision.verb === "press" && ENTER.test(decision.value) ? ((await engine.submits?.(decision.ref, snapshot)) ?? []) : [];
      const sent = sends.find((text) => deniedBy(deny, [text]) !== undefined);
      if (sent !== undefined) {
        const reason = `${describeDecision(decision, element)} sends its form by ${JSON.stringify(sent)}, which ${forEnvironment(deniedBy(deny, [sent]) as string)}`;
        return out({ status: "blocked", actions, reason, denied: reason });
      }
      // An action the page already answered, answered again, is held back once. On a wizard whose every page has a Next, an
      // executor took the Next of each new page for the step's own until the budget ran out, and the test written from that
      // session clicked once where the session had clicked through. Asked, an executor that means it (the step says "twice")
      // answers the action again and it runs. A recording that holds the repeat is the reference, and nothing is asked.
      const same = `${decision.verb} ${element?.role ?? ""} ${JSON.stringify(element?.name ?? "")} ${valueRead({ verb: decision.verb, value: decision.value }) ?? ""}`;
      const did = answered.get(same);
      if (did !== undefined && !asked.has(same) && held()[actions.filter((a) => !PASSIVE.has(a.verb)).length] === undefined) {
        asked.add(same);
        lastError = `${describeDecision(decision, element)} was held back: this step has done it already, and it ${REACTED[did]}. A control of the same name on the page now belongs to the page that action led to. Answer done if the step is complete; answer the action again only if the step's words ask for it more than once.`;
        continue;
      }
      // An action on an element runs only at the point where the model sees it, which the engine confirms on the live page. The device
      // engine sends a press's key to the app, not to the node, so on a device project a press with a ref needs no point.
      const pointed = element !== undefined && ON_ELEMENT.has(decision.verb) && !(decision.verb === "press" && o.platform !== undefined);
      if (pointed) {
        // A disabled control takes no action: the engine would wait out its own time for it to be enabled, and then say so. Nothing
        // is waited for here either: a Submit that is disabled until a field is filled must not cost the step minutes.
        if (element.enabled === false) {
          lastError = `${describeDecision(decision, element)} was not done: ${element.ref} is disabled. Answer wait while the page is still working, or do first what the page needs before it enables it (a field to fill, a box to tick)`;
          continue;
        }
        if (!(decision.x >= 0 && decision.y >= 0 && decision.x < width && decision.y < height)) {
          lastError = `${decision.x < 0 || decision.y < 0 ? "no point" : `point (${decision.x}, ${decision.y}) is outside the screenshot`} for ${element.ref} ${JSON.stringify(element.name)}: answer x and y, the centre of the element where you see it in the screenshot (${width} × ${height} pixels)`;
          continue;
        }
      }
      if (decision.verb === "wait" && waited >= workTimeout) {
        lastError = "wait was not done: this step has waited for the page as long as it may. Answer blocked, and say what the page is still doing";
        continue;
      }
      const at = pointed ? { x: decision.x / shot.scale, y: decision.y / shot.scale } : { x: -1, y: -1 };
      let action: Action;
      // The page a model has read is no page that has just opened: a replayed action after this one does not wait for it (`comeUp`).
      begins(snapshot.url);
      // A navigation leaves the page, and a wait is one: neither is an action a replay holds back.
      const over = decision.verb !== "navigate" && decision.verb !== "wait" && (await quiet());
      try {
        const work = engine.perform({ ...decision, ...at, by: namesByPlace(decision, element, intent, snapshot) ?? "name" }, snapshot, intent);
        // A wait is watched from its first moment: the engine's own part of it lasts while the network is busy, as it is for as long
        // as a chat asks its server for the reply.
        action = await (decision.verb === "wait" ? watched(work) : work);
      } catch (err) {
        // A refused point is the engine's one line as it stands; any other failure is named after the decision.
        lastError = err instanceof PointRefused ? err.message : `${decision.verb} ${decision.ref} failed: ${(err as Error).message.split("\n")[0]}`;
        // What lies over a web element is a step's to answer or a seed's to turn off; a native app's cover (an alert) is neither.
        if (/intercepts pointer events/.test(lastError) || (o.platform === undefined && /: it is covered by /.test(lastError))) lastError += OVERLAY_HINT;
        continue;
      }
      // The page had finished before the action was done, which is now: an attempt that failed is made again, and is noted then.
      if (over) [action, busy] = [{ ...action, gone: [MOVING] }, false];
      if (sends.length > 0) action = { ...action, sends };
      if (action.seen !== undefined && decision.ref !== "" && rows !== undefined) {
        // The recorded action whose element is the row acted on: the one whose turn it is, else the first.
        const turn = recorded.indexOf(held()[actions.filter((a) => !PASSIVE.has(a.verb)).length] as Action);
        const row = turn !== -1 && rows[turn] === decision.ref ? turn : rows.indexOf(decision.ref);
        const named = recorded[row];
        if (named?.seen !== undefined) action = { ...action, seen: named.seen, ...(named.frame === undefined ? {} : { frame: named.frame }) };
        else if (named !== undefined) recorded[row] = convertedAt(named, action.seen, (action.frame ?? []) as SeenFrame[]);
      }
      if (!PASSIVE.has(action.verb)) {
        const was = held()[actions.filter((a) => !PASSIVE.has(a.verb)).length];
        action = { ...action, reaction: await reacted(action, snapshot, !borrowed && was !== undefined && sameAction(was, action) ? was.reaction : undefined) };
        if (action.reaction !== undefined && action.reaction !== "none") answered.set(same, action.reaction);
      }
      if (action.verb === "wait") {
        const since = Date.now();
        const ms = Math.min(waitTimeout, workTimeout - waited);
        await waiting(ms, () => watched(stay(snapshot, ms, gap)));
        waited += Date.now() - since;
        gap *= 2;
      }
      acted(action);
      actions.push(action);
      // The plan has repeated its recording, each action answered as it was when recorded: the step is done as it was done before,
      // and the executor is not asked for more. Asked, it sometimes went on into the next step or added an action nothing needed,
      // which the comparison then took for a change; and every step cost a call to hear "done". Where the product now needs one
      // more action here, the next step meets the page as that leaves it, and is healed there. A recording that ended in a wait is
      // repeated with that wait: the executor is asked whether the page still works, or an assert that comes next would look at once
      // for a result the recorded run had stayed for. Repeated is said of the places (`sameAction` by the place alone): an element
      // that reads other words today (a list's new first item) is the reviewer's to judge, after the step, and the executor has no
      // more to do on it either.
      // Asked there, it clicked a look-alike behind the dialog its click had closed in two tries of twelve.
      if (held().length > 0 && (action.verb === "wait" || recorded.at(-1)?.verb !== "wait") && divergence(held(), actions, true) === undefined) return out({ status: "done", actions });
      lastError = undefined;
      previous = snapshot;
    }
    return out({ status: "budget", actions, reason: `step budget of ${budget} exhausted`, ...(lastError === undefined ? {} : { lastError }) });
  }

  /** The actions as the recording keeps them: an account value in an element's words is a gap (the file is tracked). */
  const kept = (actions: Action[]): Action[] => actions.map((action) => gapped(action, redact));

  /**
   * Replays the actions, each held to its recorded reaction. `seen` is what replayed, with the reaction this run saw where none was
   * recorded; `miss` is the first action whose element was not found. Of a `borrowed` recording (`borrows`) it is also one that could not
   * be done on its element (a phone's closed menu may lie beside the screen, with its links in the page) and one the page did not
   * answer: that one ran, so `seen` has it, and `before` is the page it ran on. `recorded` is the recording as the replay leaves
   * it: an action of an earlier version's that it found once more, as the engine keeps it now (`Engine.replay`).
   * ponytail: an action that is looked at costs two reads of the screen more; on a device, where a read is slow, the read after one
   * action can serve as the one before the next.
   */
  async function replay(actions: Action[], borrowed: boolean, intent: string, at: string): Promise<{ seen: Action[]; recorded: Action[]; miss?: { missAt: number; message: string; before?: Snapshot } }> {
    const seen: Action[] = [];
    const recorded = [...actions];
    for (let [i, action] of actions.entries()) {
      let before: Snapshot | undefined;
      let refused: Error | undefined;
      let over = false;
      try {
        // Its time comes before the page is read: work that ends meanwhile would pass for the answer to a click that did nothing.
        // A borrowed action's is the miss timeout: a phone's first run stood for three minutes before a link that phone keeps
        // behind its menu. The step is then planned, and the executor waits for a page that is still working as in any step it plans.
        const ms = borrowed ? missTimeout : workTimeout;
        // A navigation opens its page itself, and a wait is one. Any other action waits for a page that has just opened, and then for
        // one that still works where the walk that recorded the action did not act before the page had finished. That wait is the
        // work timeout for a borrowed action too: it is for the page, which works as long on any device, and not for an element.
        if (action.verb !== "navigate" && action.verb !== "wait") {
          await comeUp();
          over = await quiet(action.gone?.includes(MOVING) === true ? at : undefined);
        }
        // After a recorded wait the element has the page's time to come. Any other has the miss timeout, as ever, and the page's
        // time only where it is there and disabled by then: the walk had clicked it enabled, a model's seconds later. A wizard's
        // Create button is disabled until its picture is made, and a replay's click ended on the driver's "element is not enabled".
        if (onElement(action) && engine.ready !== undefined && (patient || (await engine.ready(action, missTimeout)) === false)) await waiting(ms, async () => engine.ready?.(action, ms));
        before = PASSIVE.has(action.verb) || action.reaction === "none" ? undefined : await engine.snapshot();
        const placed = action.seen?.by === "place" && (before !== undefined || deny.length > 0);
        const counted = starting && !PASSIVE.has(action.verb);
        const lands = async (rowIn?: RowIn): Promise<void> => {
          if (placed) {
            const page = await engine.snapshot();
            // The engine took its time until the list stood still: what the list got meanwhile is no answer to the action.
            if (before !== undefined) before = page;
            // An action by place is done on whatever stands there today, which no recording has read: under a deny list the very
            // element it is about to be done on is judged as a planned one is, by what it reads, where it leads and what its Enter
            // sends now. One whose row cannot be told is planned.
            if (deny.length > 0) {
              const ref = await rowIn?.(page);
              const element = page.elements.find((e) => e.ref === ref);
              if (element === undefined) refused = new ReplayMiss("what stands at its place could not be read for the deny list");
              else {
                const sends = action.verb === "press" && ENTER.test(action.value ?? "") ? ((await engine.submits?.(element.ref, page)) ?? []) : [];
                const pattern = deniedBy(deny, [element.name, element.href, ...sends]);
                if (pattern !== undefined) refused = new Error(redact(`denied at ${at}: recorded action ${i + 1} ${describeAction(action)} is ${element.role} ${JSON.stringify(element.name)} today, which ${forEnvironment(pattern)}`));
              }
              if (refused !== undefined) throw new Error("refused");
            }
          }
          // The step's first action that acts has the page counted once more when it lands: a chat said hello while the replay waited
          // for its message field, and the greeting passed for the reply.
          if (counted) await count();
        };
        const work = engine.replay(action, placed || counted ? lands : undefined, intent);
        // A wait is watched as the executor's is. The assert after it may be recorded anew (it was reworded, or its proof came no
        // more), and typing dots that came and went within the wait were missing from what it recorded.
        const named = await (action.verb === "wait" ? watched(work) : work);
        if (named !== undefined) recorded[i] = action = named;
      } catch (thrown) {
        // The engine says what stopped its action in words of its own; what was refused here is said as it was.
        const err = refused ?? thrown;
        if (err instanceof ReplayMiss || borrowed) return { seen, recorded, miss: { missAt: i, message: (err as Error).message.split("\n")[0] as string } };
        // What the driver says of an action it could not do names no step, and a test has twenty.
        if (refused === undefined && thrown instanceof Error) thrown.message = redact(`not done at ${at}: recorded action ${i + 1} ${describeAction(action)}: ${thrown.message}`);
        throw err;
      }
      if (over) busy = false;
      acted(action);
      try {
        seen.push(before === undefined ? action : { ...action, reaction: await reacted(action, before, action.reaction) });
      } catch (err) {
        if (!borrowed || !(err instanceof NoReaction)) throw err;
        seen.push({ ...action, reaction: "none" });
        return { seen, recorded, miss: { missAt: i, message: err.message, ...(before === undefined ? {} : { before }) } };
      }
    }
    return { seen, recorded };
  }

  /** What was done is the step's recording: of a step nobody recorded, or on a device's first run of one the default project's actions do not fit there (`misfit` says why). */
  async function record(n: number, intent: string, key: string, outcome: Outcome, misfit?: string): Promise<void> {
    if (outcome.status !== "done") throw failed(outcome, where(n, intent), redact, misfit);
    await store.set(title, key, { intent, actions: kept(outcome.actions) });
    report(`omniqa: recorded ${where(n, intent)}: ${misfit === undefined ? "" : `its own actions, the default project's did not fit (${misfit}): `}${cost()}`);
    onProduction(n, intent);
  }

  /** The reviewer's verdict on a step whose recording no longer fits (`missed` says how): test rot rewrites the recording, a behaviour change or an unsure verdict fails the step. */
  async function review(n: number, intent: string, key: string, recorded: Action[], outcome: Outcome, missed: string): Promise<void> {
    // Nothing to judge: the recording is another device's. Asked of a phone nobody had walked yet, the reviewer said "unsure" of a product that had not changed.
    if (borrows(key)) return record(n, intent, key, outcome, missed);
    if (outcome.denied !== undefined) throw failed(outcome, where(n, intent), redact);
    const text = (await engine.snapshot()).text;
    const summary = outcome.status === "done" ? "done" : outcome.status === "blocked" ? `blocked: ${outcome.reason}` : (outcome.reason as string);
    const knowledge = o.search === undefined ? undefined : renderHits(lookUp(intent, 3), 800, intent);
    // A place the recording keeps by both counts is kept by the one the plan's item shows, on a list of another length.
    const planned = settled(recorded, outcome.actions);
    const verdict = await models.complete<Verdict>("reviewer", { system: withProduct(REVIEWER_SYSTEM), prompt: reviewerPrompt(intent, recorded, missed, planned, summary, text, knowledge), schema: VERDICT_SCHEMA });
    switch (verdict.verdict) {
      case "test-rot":
        if (outcome.status !== "done") throw failed(outcome, where(n, intent), redact);
        await store.set(title, key, { intent, actions: kept(planned) });
        report([`omniqa: healed ${where(n, intent)} after ${cost()} (test rot: ${verdict.reasoning})`, `  ${missed}`, ...diff(recorded, planned)].join("\n"));
        onProduction(n, intent);
        await remember("heals", `healed step ${n} of ${title}`, [intent, missed, ...diff(recorded, planned), `reviewer: ${verdict.reasoning}`].join("\n"));
        return;
      case "behavior-changed":
        await remember("heals", `behavior-changed at step ${n} of ${title}`, [intent, missed, `reviewer: ${verdict.reasoning}`].join("\n"));
        throw new Error(redact(`behavior changed at ${where(n, intent)}: ${verdict.reasoning}`));
      default:
        await remember("heals", `unsure at step ${n} of ${title}`, [intent, missed, `reviewer: ${verdict.reasoning}`].join("\n"));
        throw new Error(redact(`needs human review at ${where(n, intent)}: ${verdict.reasoning}`));
    }
  }

  /**
   * What a passing run learned of a step's recording, written by the project that owns the step's actions: the reactions it saw
   * where the recording has none yet, and of an earlier version's recording what a user sees of each element, in place of its
   * locators. `seen` is `recorded`, action for action, with those.
   */
  async function fill(n: number, intent: string, key: string, recorded: Action[], seen: Action[]): Promise<void> {
    const named = seen.some((action, i) => action.seen !== recorded[i]?.seen);
    if ((!named && !seen.some((action, i) => action.reaction !== recorded[i]?.reaction)) || store.owns?.(title, key) === false) return;
    await store.set(title, key, { intent, actions: kept(seen) });
    report(named ? `omniqa: converted ${where(n, intent)}: its elements are kept by what a user sees of them` : `omniqa: recorded the reactions of ${where(n, intent)}`);
  }

  /** One `do` step: replay or plan, the reviewer where the recording no longer fits. `apart`: what is known of a recording its words have at another place (`inPlace`). */
  async function act(index: number, n: number, intent: string, apart?: string): Promise<void> {
    const key = stepKey(index, intent);
    const entry = store.get(title, key);
    const recorded = entry !== undefined && "actions" in entry ? entry.actions : undefined;
    const borrowed = borrows(key);
    // A step a person named (`rerecord`): planned from its words alone, under the plan's own deny and read-only gates. A reviewer
    // said "unsure" of a button recorded as the first of two on a page that has one now, and a recording file was all a person who
    // saw that the product was right had to change. The recording is not shown: an executor follows one against the step's words.
    if (anew(n)) {
      const outcome = await plan(intent, []);
      if (recorded === undefined) return record(n, intent, key, outcome);
      if (outcome.status !== "done") throw failed(outcome, where(n, intent), redact);
      await store.set(title, key, { intent, actions: kept(outcome.actions) });
      report([`omniqa: re-recorded ${where(n, intent)} after ${cost()} (--rerecord: no reviewer was asked)`, ...diff(recorded, outcome.actions)].join("\n"));
      return onProduction(n, intent);
    }
    if (recorded !== undefined && replayOn) {
      recorded.forEach((action, i) => {
        const pattern = deniedBy(deny, actionTexts(action));
        if (pattern !== undefined) throw new Error(redact(`denied at ${where(n, intent)}: recorded action ${i + 1} ${describeAction(action)} ${forEnvironment(pattern)}`));
        if (readOnly && actionMutates(action)) throw new Error(redact(`denied at ${where(n, intent)}: recorded action ${i + 1} ${readOnlyRefusal(describeAction(action))}`));
      });
      const { seen, recorded: current, miss } = await replay(recorded, borrowed, intent, where(n, intent));
      if (miss === undefined) return fill(n, intent, key, recorded, seen);
      if (!healOnMiss) {
        throw new Error(redact(`recording stale at ${where(n, intent)}: action ${miss.missAt + 1} ${describeAction(recorded[miss.missAt] as Action)} did not match (${miss.message}); ${howToExplore}`));
      }
      const missed = `replay missed action ${miss.missAt + 1}: ${miss.message}`;
      if (running !== undefined) running.missed = missed;
      if (borrowed && running !== undefined) running.misfit = missed;
      const outcome = await plan(intent, seen, current, borrowed, miss.before);
      return review(n, intent, key, outcome.recorded ?? current, outcome, missed);
    }
    if (!o.explore) throw new Error(`no recording for ${where(n, intent)} and exploration is off for environment ${JSON.stringify(o.environment)}; run with --allow-explore ${o.environment}${apart === undefined ? "" : ` (${apart})`}`);
    // Replay off: the executor plans the step afresh on every run, under the same deny and read-only gates; the recording stays the
    // reference, so a plan that does not repeat it goes to the reviewer exactly as a replay miss does (the hidden-regression guard).
    const outcome = await plan(intent, [], recorded, borrowed);
    if (recorded === undefined) return record(n, intent, key, outcome);
    const current = outcome.recorded ?? recorded;
    const differs = divergence(current, outcome.actions);
    if (outcome.status !== "done" || differs !== undefined) {
      return review(n, intent, key, current, outcome, `this run planned the step afresh and ${differs === undefined ? "repeated the recording without finishing the step" : `differs from the recording at ${differs}`}`);
    }
    // The plan repeats the recording: each recorded action takes the reaction of the planned one in its place, scrolls and waits aside.
    const fresh = outcome.actions.filter((a) => !PASSIVE.has(a.verb));
    let at = 0;
    await fill(n, intent, key, recorded, current.map((action) => {
      if (PASSIVE.has(action.verb)) return action;
      const now = fresh[at++]?.reaction;
      return action.reaction !== undefined || now === undefined ? action : { ...action, reaction: now };
    }));
    report(`omniqa: planned ${where(n, intent)}: ${cost()}`);
    onProduction(n, intent);
  }

  const steps: Agent = {
    async do(intent) {
      const index = step++;
      const n = index + 1;
      const apart = await inPlace(index, intent, "do");
      older = tally;
      tally = undefined;
      starting = true;
      // A replay is on a page before the page has its data: the step before was over once the address changed, and the greeting a
      // chat shows a moment later would count as the reply. So a recorded step that an assert will count from begins once the page
      // has its answers and stands still, and counts again when its first action lands. One that is planned has a model to think
      // first, and is counted until it acts.
      // A page can stand still and be less far than it was when the proof was made. A chat whose message field is open from the start
      // said hello after four seconds, with no request open meanwhile: the message was sent by then, and the greeting passed for the
      // reply. So the step also waits until there are as many blocks of the proof's kind as there were then (of an earlier
      // version's proof, by that version's kinds).
      // ponytail: a page that does not have as many here again (the account's list was emptied, or the step's own scroll loads the
      // rest of it) costs the miss timeout at this step on every run, and a greeting that comes later than that still counts as the
      // result. Holding the proof for unproven on such a run, so that the verifier is asked and the proof recorded anew, is the upgrade.
      // A page that has more by now (a chat that keeps its history) is past the number at once: it is not waited for, and a greeting
      // that is still to come counts as the result there as well.
      const proofs = engine.kinds !== undefined && replayOn && store.get(title, stepKey(index, intent)) !== undefined ? countedFrom(index) : undefined;
      calls = 0;
      running = { at: where(n, intent), ...(apart === undefined ? {} : { missed: apart }) };
      try {
        await (proofs === undefined ? count() : rest(Date.now() + missTimeout, async (now) => proofs.every((proof) => ((madeEarlier(proof) ? now.earlier?.counts : now.counts)?.[proof.kind] ?? 0) >= (proof.before ?? 0)) && (await engine.pending?.()) !== true));
        rested = proofs !== undefined;
        await act(index, n, intent, apart);
      } catch (err) {
        if (!(err instanceof NoReaction)) throw err;
        // The failure the reviewer's "behaviour changed" makes, decided by code: nothing was planned again, and no plan makes a control react.
        await remember("heals", `behavior-changed at step ${n} of ${title}`, [intent, err.message].join("\n"));
        throw new Error(redact(`behavior changed at ${where(n, intent)}: ${err.message}`));
      } finally {
        running = undefined;
        // A step that only scrolled or waited, or found its goal reached, started nothing: what an assert counts from stays.
        if (starting) tally = older;
        older = undefined;
        starting = false;
      }
    },

    async assert(claim, options = {}) {
      // Counted first: a step that fails is a step, whatever it fails on (a session numbers its calls alike).
      const index = step++;
      const wait = options.timeout ?? 0;
      if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) throw new Error(`omniqa: agent.assert takes its timeout in milliseconds, not ${typeof wait === "string" ? JSON.stringify(wait) : String(wait)}`);
      const until = Date.now() + wait;
      const n = index + 1;
      const key = stepKey(index, claim);
      const apart = await inPlace(index, claim, "assert");
      calls = 0;
      running = { at: where(n, claim), ...(apart === undefined ? {} : { missed: apart }) };
      const entry = store.get(title, key);
      let snapshot = await engine.snapshot();
      /** What is recorded of the claim, and the same as this run goes by it: nothing of an assert a person named to be recorded anew (`rerecord`), which is verified as on the test's first run. */
      const prior = entry !== undefined && "evidence" in entry ? entry : undefined;
      const redo = anew(n);
      const recorded = redo ? undefined : prior;
      // An assert that waits is about a result the product makes, and one that is made anew on every run has no words to come back
      // to: a chat's reply was recorded by what it said, so each replay waited the whole time for it and then asked the verifier.
      // Where the engine counts the page's elements, what is recorded and waited for is that one more block has come.
      const counted = wait > 0 ? tally : undefined;
      const appeared = recorded === undefined ? undefined : readAppeared(recorded.evidence);
      /** What of a recorded appearance did not come in its time, or that the recorded words stood there before the step. */
      let late: string | undefined;
      /** The page on which a recorded appearance has come. */
      let arrived: Look | undefined;
      // Replay off: the verifier judges every run; waiting for the recorded evidence first lets a late page settle.
      let shown = false;
      /** The recorded words stood on the page before the step and stand there still. */
      let wasThere = false;
      if (recorded !== undefined) {
        // A replay has the assert's whole time for its evidence, and after a wait the time a page that still works has: the run that
        // recorded it had stayed until the result was there, and a replayed wait is over in seconds. Where the verifier judges anyway,
        // the evidence has the miss timeout as ever: one that comes no more (a result worded anew every run) would take the whole time
        // on every run. So it has on a device's first run, for an assert with a time of its own: the verifier's looks have that time.
        const working = replayOn && patient;
        const deadline = replayOn && !(wait > 0 && borrows(key)) ? Math.max(Date.now() + (working ? workTimeout : missTimeout), until) : Date.now() + missTimeout;
        // An evidence that is nothing but redaction proves nothing, so the verifier looks again.
        const says = quoted(recorded.evidence);
        const shows = (page: Snapshot): boolean => says(saidOn(page));
        const visible = () => shows(snapshot);
        // A result that is waited for comes with its step. Words the page showed before the step acted, and shows still, came with
        // nothing: a chat that keeps what it said passed at once on the reply of the run before, and so did one that never answered.
        // They prove nothing on this run: the verifier looks where a model may be asked, and the run is stale where none may.
        // Words that went with the step (a line that says "Saved" again once the saving is over) come back with its result.
        // ponytail: such a run asks the model or fails, also where the product did answer in the same words once more, and only
        // what was in view counts as shown; how often the whole page says the words, before the step and now, is the upgrade.
        // An engine that counts nothing (a native app) and an assert with no step to count from (none before it, or a fixture in
        // between) go by the words alone, as they did.
        wasThere = appeared === undefined && counted?.page !== undefined && shows(counted.page) && visible();
        const come = async (): Promise<boolean> => {
          // One that cannot be counted here (a native app on the browser's recording, a timeout taken out) is not waited for.
          if (appeared !== undefined) return counted !== undefined && (arrived = await rest(deadline, async (now, page) => lacking(appeared, now, counted.base) === undefined && (appeared.words === undefined || stillSays(appeared, saidOn(await page())) === undefined))) !== undefined;
          if (wasThere) return false;
          while (!visible() && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            snapshot = await engine.snapshot();
          }
          return visible();
        };
        // Recorded words that are waited for are watched: where they come no more and the verifier sees the result, its block is
        // held against the pages that stood still meanwhile (`proofOf`).
        const awaited = appeared === undefined && counted !== undefined ? () => watched(come()) : come;
        shown = await (working ? waiting(deadline - Date.now(), awaited) : awaited());
        // A proof an earlier version made, by its block's markup, stays as it is on a run it comes on: which blocks of now it meant
        // is not the page's to say. The run that verifies the assert again (a heal, the case written anew) records what a user sees.
        // What appeared is looked at once on the test's first run, where a model may look (`first`, below).
        if (shown && replayOn && !(arrived !== undefined && o.firstRun === true && healOnMiss)) return;
        if (!shown && appeared !== undefined && counted !== undefined) {
          snapshot = await engine.snapshot();
          late = `${lacking(appeared, (await count()) ?? { counts: {} }, counted.base) ?? stillSays(appeared, saidOn(snapshot)) ?? "the page did not come to rest"} within ${Math.round((deadline - until + wait) / 1000)} s`;
        }
        if (wasThere) late = `evidence ${JSON.stringify(recorded.evidence)} was on the page before the step, which proves no result`;
        if (!shown && !healOnMiss) throw new Error(redact(`recording stale at ${where(n, claim)}: ${late ?? `evidence ${JSON.stringify(recorded.evidence)} is no longer visible`}; ${howToExplore}`));
      } else if (!o.explore && !redo) {
        throw new Error(`no recording for ${where(n, claim)} and exploration is off for environment ${JSON.stringify(o.environment)}; run with --allow-explore ${o.environment}${apart === undefined ? "" : ` (${apart})`}`);
      }
      /** The words a look of this run quoted for the result, which the page had shown before the step (`weighed`): the looks after it are told so. */
      let wereThere: string | undefined;
      /** One look of the verifier's: what it says, when, of which page and what that page said beyond its screen too (`all`, on a run that weighs its looks), where on that page it sees the result, and whether it was told of words that stood there before the step. */
      const look = async () => {
        // Taken right before the call, once the picture stands still: the evidence polling above reads the text snapshot only.
        const shot = await screenshot();
        if (shot.moved) snapshot = await engine.snapshot();
        const page: Look = { seen: (counted === undefined ? undefined : await count()) ?? { counts: {} }, snapshot };
        const all = counted?.all === undefined ? undefined : await allOf(snapshot);
        const at = Date.now();
        const earlier = wasThere ? recorded?.evidence : wereThere;
        const said = await models.complete<Verification>("executor", {
          system: withProduct(`${VERIFIER_SYSTEM}${counted === undefined ? "" : `\n${VERIFIER_POINT}\n${VERIFIER_WORKING}`}${platformLine}`),
          // Words that stood there before the step are named to the verifier, which sees the page as it is and nothing of what it was:
          // asked whether "the assistant answered the question", a model took the reply of the run before for the answer (in 12 looks
          // of 13 on a made-up chat, and in none of 33 once it was told).
          // A run without such recorded words (a test's first) is told of the ones its own look quoted, from the look after that one.
          prompt: verifierPrompt(claim, snapshot, counted === undefined ? undefined : pngSize(shot.png), earlier),
          schema: counted === undefined ? VERIFICATION_SCHEMA : POINTED_SCHEMA,
          images: [shot.png],
        });
        const { x = -1, y = -1 } = said;
        return { said, at, page, all, told: earlier !== undefined, point: said.holds && x >= 0 && y >= 0 ? { x: x / shot.scale, y: y / shot.scale } : undefined };
      };
      // A claim with a timeout is looked at again until it holds or its time is up: about ten looks whatever the time, close
      // together at first (a result that is nearly there) and a sixth of the time apart at most. A model call each: a replay,
      // which waited for the recorded evidence above, pays none of them.
      // The wait ends before its time once nothing is being made: a claim worded for something the page would never show took all
      // of it, five minutes on a page at rest. A product may need a moment before it shows that it has started, so one such look
      // is not enough: it takes looks in a row, the last of them the miss timeout after the first or later.
      // ponytail: a product that makes its result without a sign of it on the page is at rest to the verifier, and its assert ends
      // early; an option that waits the whole time whatever the page shows if one needs it.
      let v: Verification;
      let seen: Awaited<ReturnType<typeof look>>;
      let restSince: number | undefined;
      let early = "";
      /** The pages that did not prove the claim and then stood as they were until the next look. */
      const unproven: Look[] = [];
      /** The looks that found the claim not to hold: what the verifier said of the page each was of. */
      const denied: Awaited<ReturnType<typeof look>>[] = [];
      /**
       * A look that found the claim to hold by words the page had shown before the step and has shown since, with no block come
       * where the verifier points: it took what stood there for the result. A gallery keeps the clip of the run before, and a
       * test's first run on a phone passed on that clip while its own was 5% made, with its quote of it recorded as the proof.
       * Such a look found nothing: the result is still awaited, and the looks after it are told which words those were
       * (`wereThere`), as a run is that has them recorded. A block that came at the point is the proof itself, and words that a
       * page of this run did not say came back with the step (a line that says "Saved" again once the saving is over): neither
       * is held against the verifier, nor is anything where the page is not counted. One that is told and says so again is taken
       * at its word, as on a later run, and its words are not recorded: a page said them while the result was awaited.
       * What a page showed is all it said, where the engine reads that (`allOf`), and not its screen's part: on that phone the
       * gallery begins below the screen when the step's button is pressed, so its clip was not among the words of the page
       * before the step, and the look passed as it had. The block at the point is what keeps a true result whose words the
       * page says somewhere already (a clip as long as an older one).
       * ponytail: the whole quote must have stood there, as for recorded words: one with a line that came with the step (the
       * message that was sent) passes for the result. How often the page says each line, before the step and now, is the upgrade.
       */
      const weighed = async (one: Awaited<ReturnType<typeof look>>): Promise<Awaited<ReturnType<typeof look>>> => {
        if (!one.said.holds || one.told || counted?.page === undefined) return one;
        const quote = redact(one.said.evidence);
        const says = quoted(quote);
        if (!says(counted.all ?? saidOn(counted.page)) || [...denied.map(({ page, all }) => all ?? saidOn(page.snapshot)), ...counted.looks.flatMap(({ said, all }) => all ?? said ?? [])].some((said) => !says(said))) return one;
        if (one.point !== undefined) {
          const here = await engine.kinds?.(one.point, { since: counted.base.look }).catch(() => undefined);
          // A page that cannot be counted now says nothing against the look.
          if (here === undefined || (here.at ?? []).some(({ kind }) => showsOf(kind) !== undefined && cameOf(kind, here, counted.base) > 0)) return one;
        }
        wereThere = quote;
        return { ...one, point: undefined, said: { ...one.said, holds: false, pending: true, evidence: "", reasoning: `${JSON.stringify(quote)} was on the page before the step, which proves no result` } };
      };
      // A replay is faster than the walk that recorded its proof, and sees a page that walk never saw: a row that says who answers,
      // of the reply's kind, before the reply. So on a test's first run the verifier is asked once whether the page on which the
      // recorded proof came proves the claim. It does: the proof stands, for one model call. It does not: the proof is none, and
      // the assert goes on as when it was recorded, with that page among the unproven ones, so that no proof which held on it is made.
      let first: Awaited<ReturnType<typeof look>> | undefined;
      if (recorded !== undefined && arrived !== undefined && shown && replayOn) {
        snapshot = arrived.snapshot;
        first = await weighed(await look());
        if (first.said.holds) {
          report(`omniqa: verified ${where(n, claim)}: ${describeEvidence(recorded.evidence)} (${cost()})`);
          return onProduction(n, claim);
        }
        unproven.push(arrived);
        shown = false;
      }
      for (let gap = wait / 90; ; gap = Math.min(gap * 2, wait / 6)) {
        seen = first ?? (await weighed(await look()));
        first = undefined;
        v = seen.said;
        if (!v.holds) denied.push(seen);
        const left = until - Date.now();
        if (v.holds || left <= 0) break;
        if (v.pending) restSince = undefined;
        else if (restSince === undefined) restSince = seen.at;
        else if (seen.at - restSince >= missTimeout) {
          early = `nothing on the page was still being made, so the wait ended after ${Math.floor((wait - left) / 1000)} s of its ${wait / 1000} s: `;
          break;
        }
        await watched(new Promise((resolve) => setTimeout(resolve, Math.min(gap, left))));
        snapshot = await engine.snapshot();
        if (counted !== undefined && samePage(seen.page, { seen: (await count()) ?? { counts: {} }, snapshot })) unproven.push(seen.page);
      }
      /** The page the verifier's answer is of: its quote is one of that page, whatever is seen again below. */
      const judged = seen.page.snapshot;
      let proof: Appeared | undefined;
      /** What the pages said that stood still between the step and the result, where the verifier showed where the result is. */
      let meanwhile: string[] = [];
      if (v.holds && counted !== undefined) {
        // With replay off a recorded proof stays what it is: the verifier judges every run.
        if (replayOn || recorded === undefined) {
          const finished = async (): Promise<Look | undefined> => (seen.point === undefined ? undefined : rest(Math.max(until, Date.now() + missTimeout), () => true));
          let now = await finished();
          // The result was still coming when the verifier saw it (a reply is written word by word, and its buttons come after it),
          // and the point is of that page: it is seen again, finished. One that is gone by then (a toast) has been there, and its
          // words stay the evidence.
          for (let more = 0; now !== undefined && !samePage(now, seen.page) && more < 2; more++) {
            snapshot = now.snapshot;
            seen = await look();
            now = await finished();
          }
          const last = now;
          // As many of every kind is enough by then: a page with a carousel is never the same at two looks.
          const here = last !== undefined && sameKinds(last.seen, seen.page.seen) ? await engine.kinds?.(seen.point, { since: counted.base.look }).catch(() => undefined) : undefined;
          if (last !== undefined && here !== undefined) {
            // What the verifier named of the page's work at a look that found the claim pending: words that page said, that the page
            // with the result says no more, and that hold no secret (redacted, they would be on no page again).
            // The words of the proof that is recorded are held against this run's pages like them: a run that verifies again looks
            // when the recorded proof has come or its time is up, and no look of it sees the page at work. Without them a test's
            // first run that saw the claim denied and then proven on one page made no proof, and nothing healed a proof by words.
            // ponytail: three at most, as they were named; a page that says more of its work than that is waited for by the first three.
            const end = [last, seen.page].map(({ snapshot: page }) => saidOn(page));
            const named = [...(appeared?.words ?? []), ...denied.flatMap(({ said, page }) => (said.pending ? workingWords(said.evidence) : []).filter((one) => saidOn(page.snapshot).includes(one)))];
            proof = proofOf(here, counted, unproven.filter((then) => !samePage(then, last)), [...new Set(named)].filter((one) => redact(one) === one && !end.some((said) => said.includes(one))).slice(0, 3), Math.max(1, Math.round(seen.said.count ?? 1)));
            meanwhile = waitsOf(here, counted).flatMap((one) => one.said ?? []);
          }
        }
        if (proof !== undefined) v = { ...v, evidence: appearedText(proof) };
        // The proof came after its time, or the verifier says that the claim holds and shows no block for it: no reason to write the
        // recording again, and never to put the words of a result in a proof's place. Another device's proof (`borrows`) is none to
        // keep where this one has no block for it: every later run here would wait the assert's whole time for that block and then ask
        // the model. What the verifier quoted is this device's own evidence then, and the test's reviewer is shown it. Nor is one
        // kept that came on the test's first run and proved nothing (`arrived`): every later run would pass on it without the result.
        // How many blocks there were before is no part of the comparison: an account's list grows from run to run, and is another
        // one on another device.
        if (appeared !== undefined && (proof === undefined ? arrived === undefined && !borrows(key) : isDeepStrictEqual({ ...proof, before: 0 }, { ...appeared, before: 0 }))) shown = true;
      }
      // The verifier quotes the words that stood there once more: the recording says what it said, and nothing was healed.
      if (v.holds && wasThere && redact(v.evidence) === recorded?.evidence) shown = true;
      // Evidence that is another device's (`borrows`) says nothing of a change: the claim fails here, and the error says what proved it there.
      if (!v.holds && recorded !== undefined && borrows(key)) throw new Error(redact(`assertion failed at ${where(n, claim)}: ${early}${v.reasoning}; the claim held on the device the test was written on (${describeEvidence(recorded.evidence)})`));
      // Nor does a proof that came on the test's first run without the result: the recording is as old as the test, and the product did not change since.
      if (!v.holds && recorded !== undefined && arrived !== undefined && !shown) throw new Error(redact(`assertion failed at ${where(n, claim)}: ${early}${v.reasoning}; what was recorded came without it (${describeEvidence(recorded.evidence)})`));
      // A recorded claim whose evidence is gone and that no longer holds is the assert's "behavior changed": the changelog sync hands it to the fixer.
      // Redacted like a step's failure: the verifier's words quote what the page shows, and the error reaches state.json, a CI annotation and a sync's commit text.
      if (!v.holds && recorded !== undefined && !shown) throw new Error(redact(`behavior changed at ${where(n, claim)}: ${late ?? `evidence ${JSON.stringify(recorded.evidence)} is gone`} and the claim no longer holds: ${early}${v.reasoning}`));
      if (!v.holds) throw new Error(redact(`assertion failed at ${where(n, claim)}: ${early}${v.reasoning}`));
      const evidence = proof === undefined ? parted(redact(v.evidence), saidOn(judged)) : redact(v.evidence);
      // Replay off: the recording keeps what its first walk quoted. A result that is another one on every run was written back on every run, and omniqa test --persist committed it or opened a pull request each time.
      // A proof that stands (`shown`) is not written again either, with replay on or off.
      const writes = recorded === undefined || (replayOn && !shown);
      // A replay passes on a quote the moment the page says it. One that a page said while the result was awaited (a page the
      // verifier found not to prove the claim, or one that stood still before the result came) would pass there, without the
      // result: a heading that came with the click passed 50 ms after it on every later run. It is not recorded, and what is
      // recorded stays: the run says so, and every run asks the verifier until the claim is worded for what the result alone shows.
      // ponytail: a recorded quote that is gone is then waited for on every run before the verifier looks, and a proof that came
      // before the result on a test's first run (`arrived`) stays, for a later run to pass on: the line says which. An entry that
      // says "no proof" and is not waited for, if such an assert is kept as it is.
      const waited = writes && proof === undefined && [...denied.map(({ page }) => saidOn(page.snapshot)), ...meanwhile].some(quoted(evidence));
      // A quote the page the verifier judged says nowhere, in its text or its table, was read off the picture (a field's hint,
      // the words in an image) or misquoted: no replay finds it. A test's first run asked the verifier again, and its reviewer
      // sent the test back for that a round of the writer later. It is not recorded, and the run says so at once.
      const unsaid = writes && !waited && proof === undefined && !quoted(evidence)(saidOn(judged));
      if (writes && !waited && !unsaid) await store.set(title, key, { claim, evidence });
      // Of an assert recorded anew, what was recorded before stays where the new evidence is none to record: a later run goes by that.
      const stays = redo && prior !== undefined;
      if (unsaid) report(redact(`omniqa: nothing recorded for ${where(n, claim)}: the page says ${JSON.stringify(evidence)} neither in its text nor in its table (a picture's words, a field's hint), so no replay finds it${stays ? ", and what was recorded before stays" : " and every run asks the model"}: word the claim for what the page says in words`));
      if (waited) report(redact(`omniqa: nothing recorded for ${where(n, claim)}: the page showed ${JSON.stringify(evidence)} while the result was still awaited, and a replay would pass on those words without it; ${stays ? "what was recorded before stays: word the claim for" : arrived === undefined ? "every run asks the model, until the claim names" : "what is recorded came before the result on this run and stays, so a later run passes on it: word the claim for"} what the page shows only once the result is there`));
      if (stays && !waited && !unsaid) report(`omniqa: re-recorded ${where(n, claim)}: evidence ${JSON.stringify(prior.evidence)} -> ${JSON.stringify(evidence)} (--rerecord: ${v.reasoning}; ${cost()})`);
      else if (recorded !== undefined && replayOn && !shown && !waited && !unsaid) report(`omniqa: re-verified ${where(n, claim)}: evidence ${JSON.stringify(recorded.evidence)} -> ${JSON.stringify(evidence)} (${v.reasoning}; ${cost()})`);
      else report(`omniqa: verified ${where(n, claim)}: ${describeEvidence(evidence)} (${cost()})`);
      onProduction(n, claim);
    },

    async ask(question) {
      if (o.search === undefined) throw new Error("omniqa: knowledge search is not available; run omniqa ingest or omniqa crawl, then omniqa index");
      const hits = lookUp(question, 8);
      const a = await models.complete<Answer>("chat", { system: withProduct(ASK_SYSTEM), prompt: askPrompt(question, hits), schema: ANSWER_SCHEMA });
      report(`omniqa: answer: ${a.answer}`);
      await remember("facts", question, `${a.answer}\n\nSources: ${a.sources.length === 0 ? "none" : a.sources.join("; ")}`);
      return a.answer;
    },
  };
  return {
    ...steps,
    // An assert has many ways out, and is over at each. Awaited: a `finally` on its promise would lose the test's own line from the stack of its error.
    async assert(claim, options) {
      try {
        await steps.assert(claim, options);
      } finally {
        running = undefined;
      }
    },
    running: () => (running === undefined ? undefined : redact(`${running.at}, ${cost()} into it${causes(running.lastError?.(), running.misfit)}`)),
    asking: () => (running === undefined ? undefined : redact(`${running.at}${running.missed === undefined ? "" : `: ${running.missed}`}`)),
    /**
     * Something beside the agent acted on the product or its page (an admin's action, a letter's link, a sign-in). What has come since the
     * last step is then not that step's doing alone, so the next assert with a timeout has nothing to count from and quotes the page:
     * the block a plan is shown in came with the step that opened the profile, and counted, it proved a plan that nobody had given.
     * ponytail: such an assert has words for its proof also where the result is generated, and those are others on every run; a
     * count taken before the fixture acts is the upgrade. What a test does itself between a step and such an assert, through its
     * `page` or its `api`, is not seen here at all.
     * The page it leaves is not the one the last action began on either, whatever its address: a sign-up, a sign-in and an admin's
     * action load it again. So the next action begins as on another page: a replayed one once the page has come up (`comeUp`), and
     * how much moved on the page before says nothing of this one (`begins`).
     */
    elsewhere: () => {
      tally = undefined;
      address = undefined;
    },
    /**
     * Runs a steps function: the steps `fn` does are recorded under the function's name in the recording of its own
     * (`AgentOptions.steps`), counted from the first there, and every test that calls the function replays them, with no model
     * asked. Two tests that each recorded the same steps had two recordings of them, planned apart and healed apart: one test
     * passed where the other did not. The call is one step of what calls it, kept at its place as the call it is (`StepsEntry`),
     * so a function that gains a step moves nothing in the tests that call it, and a call that a hand moved is found again as a
     * step is (`inPlace`). What the page did goes on across the call: an assert after it counts from the function's last action.
     * ponytail: one recording a function, whatever page each test calls it on: two tests that need it recorded differently heal
     * it back and forth. A recording per calling test where that is seen. And a steps function calls no other: the frame is one deep.
     */
    async within(name, fn) {
      if (caller !== undefined) throw new Error(`omniqa: agent.steps.${name} was called inside agent.steps.${title}: a steps function calls no other steps function`);
      const own = o.steps?.(name);
      if (own === undefined) throw new Error(`omniqa: agent.steps.${name}: no steps function of that name`);
      const index = step++;
      const key = stepKey(index, callWords(name));
      // A call that stands at another place in the first project's recording is that project's run to move, with what is recorded after it: no second one is written here.
      const elsewhere = await inPlace(index, callWords(name), "steps");
      if (elsewhere === undefined && store.get(title, key) === undefined) await store.set(title, key, { steps: name });
      caller = { store, title, step, been };
      [store, title, step, been] = [own, name, 0, new Set()];
      try {
        return await fn();
      } finally {
        ({ store, title, step, been } = caller);
        caller = undefined;
      }
    },
  };
}
