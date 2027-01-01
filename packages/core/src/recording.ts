import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";

/** The closed action set. `done` and `blocked` are decisions, never recorded. */
export type Verb = "navigate" | "click" | "fill" | "select" | "check" | "press" | "upload" | "scroll" | "wait";
export const VERBS: Verb[] = ["navigate", "click", "fill", "select", "check", "press", "upload", "scroll", "wait"];

/**
 * An element as a user sees it, which a replay finds it by: its role and its words, and where it stands. No css selector, no test
 * id, no id and no class name is in it: those change with a page's markup, and what a user goes by does not. An engine writes
 * it when a step is recorded and reads it on the page as it is (the web engine's `getBySeen`): every rule of that lookup finds
 * exactly one element or refuses, and a refusal is a replay's miss.
 */
export type Seen = {
  /** What it is to a user: `button`, `link`, `textbox`…, or `clickable` for a plain element the page shows the hand cursor on. */
  role: string;
  /** Its kind of control where its role does not say it: its tag, an input's with its type (`input:email`). */
  type?: string;
  /** Its words: what it shows or is named by. Empty for a control that shows none (an icon). */
  name: string;
  /** The words of the heading it stands under. */
  under?: string;
  /** The part of the page it is in, as assistive technology names it: `dialog "Choose media"`, `navigation`. */
  in?: string;
  /** The named controls before and after it in reading order, each as `role name`: kept of a control that is alone in its words, or has none. Of a native app's row, the nearest rows whose words stand once on the screen, kept of every row. */
  after?: string;
  before?: string;
  /** Where others read the same: what tells it from them. */
  twin?: {
    /** Which of them on the page it is, and how many they are. */
    nth: number;
    of: number;
    /** The same among those under its heading and in its part of the page; of a native app's row, among those between the same two rows. */
    near: number;
    nearOf: number;
    /** Whether it shows words, a picture or both, and how many of them show the same. */
    shows: "words" | "picture" | "both";
    alike: number;
    /** It stands in a list with another of them. */
    listed?: true;
    /** The words beside it tell it from those near it only, not from all of them. */
    scoped?: true;
    /** The words beside it that none of the others has, and how many controls stand between each and it: 0 and up where the words come first, -1 and down where it does. */
    beside?: { words: string; apart: number }[];
  };
  /**
   * A control without words: which of its role after the named one before it and how many stand between the two named ones, which
   * of all without words on the page, and a digest of its picture with how many show the same. `picture`: of what it draws, never
   * of the background it is drawn on, which is another one under the pointer. `icon`: an earlier version's digest (0.45.4 and
   * before), the background counted, which a lookup still finds as that version did.
   */
  bare?: { gap: number; run: number; nth: number; of: number; picture?: string; icon?: string; alike?: number };
  /**
   * Of one that reads as others do, or has no words as others have none, and that nothing beside it tells from them: the texts
   * around it that its step's words cover ("Remove the Chair from the cart": "Chair"), those before it (`after`: it stands after
   * them) and those after it (`before`), each no further away than the next of those alike. Nothing the step does not say is
   * kept: what a product writes beside a control (a price, the reply under a question) is another text on a later run. A lookup
   * finds the element as without them, by its number among those alike, and it stands only where one of these texts stands
   * around it and none around another of them: rows that stand side by side with no block around each change places, and the
   * step is then planned again.
   */
  between?: { after: string[]; before: string[] };
  /**
   * The item of the list it is in: which item of how many, how many lists stood where that one stands, which control of its role in
   * the item, and where the list stands (the heading and the part it is under, the named controls before and after it). `from`:
   * kept by its place, which the step counts from the end of the list (the last message), or may count from either (`both`: the
   * fourth message of four, and any item that was said to count from the start but the first of several), until the step planned
   * on a list of another length shows which (`settled`); its number is counted from the start as ever. `as`, of one kept by its place:
   * the kind of list it was counted in, whose items are ones the page marks as items of a list (`item`), the controls themselves
   * (`control`) or plain blocks that hold them (`block`); a list of another kind is not that list.
   */
  item?: { nth: number; of: number; from?: "end" | "both"; as?: "item" | "control" | "block"; lists: number; row: number; after: string; before: string; under?: string; in?: string };
  /**
   * What a lookup goes by in place of its words. `item`: the control that reads as it did in its item of its list, while the list
   * has as many items as it had, kept of one of many that nothing they show tells apart. `place`: the one at its place in its
   * list, whatever stands there reads, for a step that names a place: at its number, as far from the list's last item as it was, or
   * both (`item.from`).
   */
  by?: "place" | "item";
};

/** An iframe on the way to an element: what assistive technology names it, and which of its document's frames it is. */
export type SeenFrame = { name: string; nth: number; of: number };

/** How a recording of an earlier version named an element: ranked locator candidates, best first, of which a replay takes the first unique match whose fingerprint holds. Read, never written. */
export type Target =
  | { kind: "testid"; value: string }
  | { kind: "role"; role: string; name: string }
  | { kind: "label"; value: string }
  | { kind: "placeholder"; value: string }
  | { kind: "text"; value: string }
  | { kind: "css"; value: string };

/** What the element acted on looked like: tag, accessible name, and the attributes that identify a control. */
export interface Fingerprint {
  tag: string;
  text: string;
  attrs?: Record<string, string>;
}

/** What a page did in answer to an action: its url changed, what the viewport shows changed, or neither. */
export type Reaction = "address" | "screen" | "none";

export interface Action {
  verb: Verb;
  /** What a user sees of the element the action is on. */
  seen?: Seen;
  /**
   * An earlier version's recording of the element, in place of `seen`: locator candidates and what the element looked like. The
   * run that finds the element by them once more keeps what a user sees of it instead (`converted`).
   */
  targets?: Target[];
  fingerprint?: Fingerprint;
  /** Each iframe from the top document down to the element's frame; an earlier version's recording has the css of each. */
  frame?: (SeenFrame | string)[];
  /** Text to fill, option label, key, url, scroll direction or upload path. */
  value?: string;
  /** A press of Enter in a form's field: what sent the form (its button's words, its address), which the deny list judges a replay by. */
  sends?: string[];
  /** What the page did in answer when the action was recorded. Absent on a scroll or a wait and in a recording written before the check: such an action is held to nothing. */
  reaction?: Reaction;
  /**
   * What had come on the page with an action before this one and was gone again when this one was recorded: `moving`, whatever
   * kept moving while the page worked (typing dots, a loader, the cursor of a reply being written). The page had finished, and a
   * replay, which is faster than the walk that recorded the step, gives it the time to before it does the action. Absent where
   * nothing was seen to come and go, and in a recording written before it was kept: such an action is done at once.
   */
  gone?: string[];
}

export interface DoEntry {
  intent: string;
  actions: Action[];
}

export interface AssertEntry {
  claim: string;
  /**
   * Visible text the model quoted as proof: a replay passes while it is still on the page. An assert that waits for a result has
   * what appeared in its place (`readAppeared`), since the words of a generated result are others on every run.
   */
  evidence: string;
}

/**
 * What came of a result, with nothing of what it says: so many blocks of one kind since the step that started it, and what came
 * meanwhile and is gone again. A kind says what a user sees of a block (`div words left`, `showsOf`), and what is gone is `moving`:
 * whatever kept moving while the result was made (typing dots, a loader, the cursor of a reply being written). In a proof an
 * earlier version made, a kind is a block's markup, and the kinds that are gone are the loader's and the dots' own.
 * Where the page that waited had as many blocks as the one with the result, and something on that one moves still, neither tells
 * the two apart: what does is what the page said while it waited and says no more (`words`: "Making your picture..."). Those are
 * the product's own words for its work, the same on every run, and none of the result's.
 */
export interface Appeared {
  count: number;
  kind: string;
  /** How many of the kind the page had already when that step acted: a replay does the step on a page that is as far. Left out where it had none, and unknown in evidence written before it was kept. */
  before?: number;
  gone: string[];
  /** What the page said while the result was made and says no more once it is there. Left out where nothing of the kind is kept. */
  words?: string[];
}

/**
 * A call of a steps function, at the place the call has in what calls it: the function's own steps are recorded under its name
 * in the recording of its file, which every test that calls the function reads, and counted from the first there. So a
 * function that gains a step moves nothing in the tests that call it.
 */
export interface StepsEntry {
  steps: string;
}

export type Entry = DoEntry | AssertEntry | StepsEntry;

/** What an entry is of: a do's actions, an assert's evidence, or the call of a steps function. */
export const kindOf = (entry: Entry | StoredEntry): "do" | "assert" | "steps" => ("steps" in entry ? "steps" : "intent" in entry ? "do" : "assert");

/** The words a steps call is kept under at its place (`stepKey`): a call that a hand moved in its test is found again by them, as a step is by its own. */
export const callWords = (name: string): string => `agent.steps.${name}`;

/** On disk: the default project's actions or evidence, plus the layers of the projects whose evidence differed. Old sidecars have no `projects`. */
export interface StoredDoEntry {
  intent: string;
  actions?: Action[];
  projects?: Record<string, Action[]>;
}

export interface StoredAssertEntry {
  claim: string;
  evidence?: string;
  projects?: Record<string, string>;
}

export type StoredEntry = StoredDoEntry | StoredAssertEntry | StepsEntry;
/** title -> step key -> stored entry */
export type Recording = Record<string, Record<string, StoredEntry>>;

/** Which project a store serves. The default project (the first configured one) owns the `actions` and `evidence` fields; every other project has a layer under `projects`. */
export interface RecordingProject {
  project: string;
  defaultProject: string;
}

export const RECORDINGS_DIR = "__recordings__";

/** `<index>:<8 hex of sha256(english)>`. The index keeps repeated intents apart. */
export function stepKey(index: number, english: string): string {
  return `${index}:${createHash("sha256").update(english).digest("hex").slice(0, 8)}`;
}

/** A step's place in its test, as its key says it (`stepKey`): the first step is 0. Not a number for a key written by hand that names none. */
export const placeOf = (key: string): number => (/^\d+:/.test(key) ? Number.parseInt(key, 10) : Number.NaN);

/** What a step's key says of its words: the key without the place before them (`stepKey`). */
export const hashOf = (key: string): string => key.slice(key.indexOf(":") + 1);

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** What the redactor leaves where an account value or a secret stood: in the words a recording keeps of an element, a gap. */
export const GAP = "[redacted]";

/** The recorded text as a pattern over a whole text, each gap standing for whatever was there (something, never nothing); undefined for a text without a gap. */
export function gapPattern(recorded: string): RegExp | undefined {
  return recorded.includes(GAP) ? new RegExp(`^${recorded.split(GAP).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`, "s") : undefined;
}

/** Whether `current` is the recorded text: the same, or the same around the gaps a redacted value left in it. */
export function matchesAround(recorded: string, current: string): boolean {
  return gapPattern(recorded)?.test(current) ?? recorded === current;
}

/**
 * An action as a recording keeps it. The words of its element may hold an account's value ("Sign out demo@…"), and a recording
 * is a tracked file: in a role's name, a label, a placeholder, a text and the fingerprint the value becomes a gap, which a
 * replay matches around. A candidate by test id or css path that held one is left out (an attribute is matched whole), and so
 * is one of which nothing but the gap is left: it would name any element. What a step types stays what it types.
 */
export function gapped(action: Action, redact: (text: string) => string): Action {
  const words = (text: string): string | undefined => {
    const kept = redact(text);
    return kept !== text && kept.split(GAP).join("").trim() === "" ? undefined : kept;
  };
  // An iframe's name is words of the page too (a title that greets the account).
  const frame = action.frame?.map((host) => (typeof host === "string" ? host : { ...host, name: redact(host.name) }));
  if (action.seen !== undefined) return { ...action, seen: gappedSeen(action.seen, redact, words), ...(frame === undefined ? {} : { frame }) };
  const targets = action.targets?.flatMap((t): Target[] => {
    if (t.kind === "testid" || t.kind === "css") return redact(t.value) === t.value ? [t] : [];
    const kept = words(t.kind === "role" ? t.name : t.value);
    return kept === undefined ? [] : [t.kind === "role" ? { ...t, name: kept } : { ...t, value: kept }];
  });
  const was = action.fingerprint;
  const fingerprint = was === undefined ? undefined : { ...was, text: redact(was.text), ...(was.attrs === undefined ? {} : { attrs: Object.fromEntries(Object.entries(was.attrs).map(([name, value]) => [name, redact(value)])) }) };
  return { ...action, ...(targets === undefined ? {} : { targets }), ...(fingerprint === undefined ? {} : { fingerprint }) };
}

const texts = (list: unknown): list is string[] => Array.isArray(list) && list.every((text) => typeof text === "string");

/**
 * The texts a recording keeps around an element, where they are in the shape this version writes. Another version's are read
 * as none: an action is said, compared and found by what else is kept of its element, and they stay in the recording as they are.
 */
function aroundOf(seen: Seen): Seen["between"] {
  const kept: unknown = seen.between;
  if (typeof kept !== "object" || kept === null) return undefined;
  const { after, before } = kept as Record<string, unknown>;
  return texts(after) && texts(before) && after.length + before.length > 0 ? (kept as Seen["between"]) : undefined;
}

/**
 * What a user sees of an element as a recording keeps it: every word of it redacted. Its own words stay where nothing but the gap is
 * left (where it stands still tells it apart); words beside it of which nothing is left would stand beside any element, and go.
 * So do the texts kept around it, all of them, where one held a value: around its gap it reads as the next row's does
 * ("[redacted]'s workspace" is every owner's), and would stand around every one of those alike. A lookup goes by what else is
 * kept, its number among them, as 0.41.0 did.
 */
function gappedSeen(seen: Seen, redact: (text: string) => string, words: (text: string) => string | undefined): Seen {
  const kept = <T extends object>(part: T, keys: (keyof T)[]): T => ({ ...part, ...Object.fromEntries(keys.flatMap((key) => (typeof part[key] === "string" ? [[key, redact(part[key])]] : []))) });
  const next = kept(seen, ["name", "under", "in", "after", "before"]);
  if (seen.item !== undefined) next.item = kept(seen.item, ["after", "before", "under", "in"]);
  if (seen.twin?.beside !== undefined) {
    const beside = seen.twin.beside.flatMap((b) => (words(b.words) === undefined ? [] : [{ ...b, words: words(b.words) as string }]));
    const { beside: _, ...twin } = seen.twin;
    next.twin = beside.length === 0 ? twin : { ...twin, beside };
  }
  const around = aroundOf(seen);
  if (around !== undefined && [...around.after, ...around.before].some((text) => redact(text) !== text)) delete next.between;
  return next;
}

/**
 * Whether an element described now is the one a recording describes, as far as the two descriptions say it with no page to ask:
 * they are the same, each is alone in its words and they read the same (the first rule of a lookup), or both are kept by their
 * place and stand at the same one. Any other pair is one element only where a lookup on the page says so (`Engine.finds`).
 */
export function sameSeen(recorded: Seen, now: Seen): boolean {
  if (isDeepStrictEqual(recorded, now)) return true;
  // Two that a step names by their place are one where the place is: what stands there reads other words on another day.
  if (recorded.by === "place" && now.by === "place") return samePlace(recorded, now);
  const alone = (seen: Seen): boolean => seen.name !== "" && seen.twin === undefined && seen.by === undefined;
  return alone(recorded) && alone(now) && recorded.role === now.role && recorded.type === now.type && matchesAround(recorded.name.toLowerCase(), now.name.toLowerCase());
}

/** The same words, capitals aside and around a gap, or none on both sides. */
const sameWords = (a: string | undefined, b: string | undefined): boolean => (a === undefined || b === undefined ? a === b : matchesAround(a.toLowerCase(), b.toLowerCase()));

/** A list's heading with the count of its list left out, as the page's lookup of a place reads it: `Messages (3)` and `Messages (4)` are one heading, and so are `3 messages` and `4 messages`. */
const counted = (under: string | undefined, of: number): string | undefined => under?.replace(/\(\d+\)/g, "()").replace(/\d+/g, (n) => (Number(n) === of ? "#" : n));

/**
 * Whether an element described now stands where a recorded one stood, whatever the two read: nothing but their words differs; or
 * it is the same kind of control under the same heading and in the same part of the page, and the same item of the same list
 * (as far from its end, where the recorded place counts from there, or both), else between the same named neighbours, else the same one
 * of as many that read alike. What the css path of an earlier version's recording said of a control whose words changed, by
 * what a user sees: the step did what the recorded action did, and a reviewer is told that the words alone differ.
 * Of a recorded place (`by: "place"`) the item of its list is all that is asked, in a list of its kind under its heading, with
 * the count of the list left out of that heading: the heading over the element itself is the item's own, or the one before it.
 * Never where the recording keeps the texts its step said around the element (`between`) and one of them is not kept of this
 * one, on its side: the second item of a cart after "Rug" is not where the one after "Chair" stood, whatever its number.
 */
export function samePlace(recorded: Seen, now: Seen): boolean {
  if (isDeepStrictEqual({ ...recorded, name: "" }, { ...now, name: "" })) return true;
  const [row, other] = [aroundOf(recorded), aroundOf(now)];
  if (row !== undefined && (["after", "before"] as const).some((side) => row[side].some((text) => !(other?.[side] ?? []).some((kept) => sameWords(text, kept))))) return false;
  const [a, b] = [recorded.item, now.item];
  // A place is the item of its list, whatever stands in it: the heading over its element is the one of the card before it where
  // each card of a list has a heading, and another text once the list has changed. Its list is read as the page's lookup reads it.
  const placed = recorded.by === "place" && a !== undefined && b !== undefined;
  if (recorded.role !== now.role || recorded.type !== now.type || (!placed && (!sameWords(recorded.under, now.under) || !sameWords(recorded.in, now.in)))) return false;
  // The only list under its heading then and now, or the list between the same two named controls.
  if (a !== undefined && b !== undefined) return (a.from === "end" || a.nth === b.nth) && (a.from === undefined || a.of - a.nth === b.of - b.nth) && a.row === b.row && (sameWords(a.under, b.under) || (placed && sameWords(counted(a.under, a.of), counted(b.under, b.of)))) && (!placed || a.as === undefined || b.as === undefined || a.as === b.as) && sameWords(a.in, b.in) && ((a.lists === 1 && b.lists === 1) || (sameWords(a.after, b.after) && sameWords(a.before, b.before)));
  if (recorded.after !== undefined && now.after !== undefined) return `${recorded.after}${recorded.before ?? ""}` !== "" && sameWords(recorded.after, now.after) && sameWords(recorded.before, now.before);
  const [t, u] = [recorded.twin, now.twin];
  return t !== undefined && u !== undefined && t.nth === u.nth && t.of === u.of && isDeepStrictEqual(t.beside, u.beside);
}

/**
 * The end a recorded place that keeps both counts (`item.from: "both"`) counts from, as an element acted on in its step shows on
 * a list of another length: `start` where that element has the recorded one's number, `end` where it is as far from the list's
 * last item as the recorded one was. Undefined where it is neither, or in another list, and where the list is as long as it was:
 * the two counts are one item there, and show nothing.
 */
export function endShown(recorded: Seen, now: Seen): "start" | "end" | undefined {
  const [was, is] = [recorded.item, now.item];
  if (recorded.by !== "place" || was?.from !== "both" || is === undefined || was.of === is.of) return undefined;
  const { from: _, ...item } = was;
  return samePlace({ ...recorded, item }, now) ? "start" : samePlace({ ...recorded, item: { ...item, from: "end" } }, now) ? "end" : undefined;
}

/**
 * A step's actions as they were planned again, with each place that keeps both counts kept by the one count its recording shows:
 * the recording kept both of that place too, on a list of another length, and the item the plan acts on stands at one of the two
 * (`endShown`). So a step whose words may count from either end is planned again once, the first time its list is longer or
 * shorter, and replays from the end its words mean after that. A place stays as it is where the recorded places show both ends
 * of it or none, and where the plan's own answer named one end alone.
 * ponytail: the end is read off one list of another length, so a list that grew by a tile and not by an item of its kind (a
 * link that makes a new project, put before the projects) settles `the second project` from the end. The step's own words (a
 * number against "last") would settle it without a second list, if a suite's lists change like that.
 */
export function settled(recorded: Action[], planned: Action[]): Action[] {
  return planned.map((action) => {
    const seen = action.seen;
    if (seen?.by !== "place" || seen.item?.from !== "both") return action;
    const ends = new Set(recorded.flatMap((r) => (r.seen === undefined || r.verb !== action.verb || !isDeepStrictEqual(r.frame ?? [], action.frame ?? []) ? [] : [endShown(r.seen, seen)])).filter((end) => end !== undefined));
    if (ends.size !== 1) return action;
    const { from: _, ...item } = seen.item;
    return { ...action, seen: { ...seen, item: ends.has("end") ? { ...item, from: "end" } : item } };
  });
}

/** The words an earlier version's recording kept of its element: each candidate's, and its fingerprint's. */
const wordsOf = (action: Action): string[] => [...(action.targets ?? []).flatMap((t) => (t.kind === "role" ? [t.name] : t.kind === "css" || t.kind === "testid" ? [] : [t.value])), action.fingerprint?.text ?? ""].filter((text) => text !== "");

/**
 * An action of an earlier version's recording as this one keeps it, where a plan acted on the element its locators find
 * (`Engine.finds`, which asks for the place alone): `seen` is what the engine kept of that element. Where it reads none of the
 * words the recording kept of it, it is the recorded place under other words: the recorded action is kept with its own, and the
 * two are the same place and not the same action, which is a reviewer's to judge, as it was by the fingerprint.
 */
export function convertedAt(action: Action, seen: Seen, frame: SeenFrame[]): Action {
  const words = wordsOf(action);
  const reads = words.length === 0 ? seen.name === "" : words.some((text) => matchesAround(normalizeText(text).toLowerCase(), normalizeText(seen.name).toLowerCase()));
  return converted(action, reads ? seen : { ...seen, name: words[0] ?? "" }, frame);
}

/** `2nd`, `3rd`, `11th`. */
const ordinal = (n: number): string => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;

/** A neighbour as a description keeps it (`role name`), with its name quoted. */
const neighbour = (kept: string): string => {
  const at = kept.indexOf(" ");
  return at === -1 ? kept : `${kept.slice(0, at)} ${JSON.stringify(kept.slice(at + 1))}`;
};

/** Which item of its list, in words: `item 2`; of a place counted from the end `the last item`, `item 2 from the end`; of one that may count from either `item 4 and the last`, `item 3 and item 2 from the end`. */
export const whichItem = ({ nth, of, from }: NonNullable<Seen["item"]>): string => {
  const fromEnd = nth === of ? "the last item" : `item ${of - nth + 1} from the end`;
  return from === "end" ? fromEnd : from === "both" ? `item ${nth} and ${nth === of ? "the last" : fromEnd}` : `item ${nth}`;
};

/**
 * An element in a user's words: `button "Pay now"`, `button "Remove" beside "Grace Hopper"`, `button "Remove" after "Chair"`,
 * `the 2nd of 3 buttons "Add"`, `button without words after textbox "Message"`, `link "Apollo", item 1 of its list under
 * "Projects"`. `where` adds the heading it is under, the part of the page it is in and its place in a list, for a reader that
 * has to tell it from a look-alike. `"on screen"`, for the reader that picks the control in a picture of the page, the executor:
 * the same, without the place in a list of a control without words. A list is a block of the page whose children each hold such
 * a control, and nothing on screen shows it: of the speaker and of the thumbs-up under a chat's reply `item 1 of its list` is kept
 * alike (the thumbs-up is the first of the two thumbs, the speaker's block the first of the two blocks), and an executor that
 * read it took the first button it saw, the speaker, in 4 steps of 76 that name the thumbs-up, each time for that reason.
 */
export function describeSeen(seen: Seen, where: boolean | "on screen" = false): string {
  const base = seen.name === "" ? `${seen.role} without words` : `${seen.role} ${JSON.stringify(seen.name)}`;
  const around = aroundOf(seen);
  const listed = seen.item === undefined || (seen.by !== undefined && around === undefined) || (where === "on screen" && seen.name === "") ? "" : `item ${seen.item.nth} of its list`;
  const place = !where ? "" : [listed, seen.under === undefined ? "" : `under ${JSON.stringify(seen.under)}`, seen.in === undefined ? "" : `in ${seen.in}`].filter((part) => part !== "").join(", ");
  const told = (): string => {
    // The texts around it before the item it is kept by without them: they are its step's words for it, and say more.
    if (around !== undefined) return `${base} ${(["after", "before"] as const).flatMap((side) => (around[side].length === 0 ? [] : [`${side} ${around[side].map((text) => JSON.stringify(text)).join(" and ")}`])).join(", ")}`;
    if (seen.by !== undefined && seen.item !== undefined) return `${base}, ${whichItem(seen.item)} of its list${seen.item.under === undefined || where ? "" : ` under ${JSON.stringify(seen.item.under)}`}`;
    if (seen.twin?.beside !== undefined) return `${base} beside ${seen.twin.beside.map((b) => JSON.stringify(b.words)).join(" and ")}`;
    if (seen.twin !== undefined) return `the ${ordinal(seen.twin.nth)} of ${seen.twin.of} ${seen.name === "" ? base : `${seen.role}s ${JSON.stringify(seen.name)}`}`;
    if (seen.bare !== undefined) return `${base}${seen.after !== undefined && seen.after !== "" ? ` after ${neighbour(seen.after)}` : seen.before !== undefined && seen.before !== "" ? ` before ${neighbour(seen.before)}` : ""}`;
    return base;
  };
  return `${told()}${place === "" ? "" : ` (${place})`}`;
}

/** True when the current element still looks like the recorded one: its tag, its text and the recorded attributes, each around the gaps a recording keeps. */
export function fingerprintHolds(recorded: Fingerprint, current: Fingerprint): boolean {
  if (recorded.tag !== current.tag || !matchesAround(normalizeText(recorded.text), normalizeText(current.text))) return false;
  return Object.entries(recorded.attrs ?? {}).every(([k, v]) => current.attrs?.[k] !== undefined && matchesAround(v, current.attrs[k] as string));
}

/** Whether a candidate that resolves to an element now is the recorded one: the same kind (and role), the same words around the recorded one's gaps. */
export function sameTarget(recorded: Target, now: Target): boolean {
  if (recorded.kind === "role") return now.kind === "role" && recorded.role === now.role && matchesAround(recorded.name, now.name);
  return now.kind === recorded.kind && matchesAround(recorded.value, now.value);
}

export function describeTarget(target: Target): string {
  return target.kind === "role" ? `role ${target.role} ${JSON.stringify(target.name)}` : `${target.kind} ${JSON.stringify(target.value)}`;
}

/** A recorded element's name, for a caption: the words of its best candidate that has some. */
export const targetName = (targets: Target[]): string | undefined => targets.map((t) => (t.kind === "role" ? t.name : t.kind === "css" || t.kind === "testid" ? "" : t.value)).find((name) => name !== "");

/** The words of an action's element, for a caption: what a user sees it named by; undefined for an action without an element and for an element without words. */
export const elementName = (action: Action): string | undefined => (action.seen !== undefined ? (action.seen.name === "" ? undefined : action.seen.name) : targetName(action.targets ?? []));

/** Whether the action is on an element: a click, a fill; not a scroll, a wait or a key sent to the page. */
export const onElement = (action: Action): boolean => action.seen !== undefined || action.targets !== undefined;

/**
 * An action of an earlier version's recording as this one keeps it: what a user sees of its element (`seen`, and the frames on the
 * way to it) in place of the locator candidates, the fingerprint and the css of its frames. Whatever else it holds stays.
 */
export function converted(action: Action, seen: Seen, frame: SeenFrame[]): Action {
  const { targets: _targets, fingerprint: _fingerprint, frame: _frame, verb, ...rest } = action;
  return { verb, seen, ...(frame.length === 0 ? {} : { frame }), ...rest };
}

/** One line per action, used in heal diffs and error messages. */
export function describeAction(action: Action): string {
  const target = action.seen !== undefined ? ` ${describeSeen(action.seen)}` : action.targets === undefined ? "" : action.targets.length === 0 ? " (no targets)" : ` ${describeTarget(action.targets[0] as Target)}`;
  const value = action.value === undefined ? "" : ` = ${JSON.stringify(action.value)}`;
  return `${action.verb}${target}${value}`;
}

/**
 * A block's tag as a kind has it, with its role: an attribute's value is quoted as JSON quotes a string, so it does not end the kind
 * early. A kind of an earlier version (0.40.0 to 0.43.1) is nothing but that, with the block's test id or its class names, each
 * escaped as CSS escapes it (`div[data-testid="reply"]`, `div.left.message`): it holds no space outside its quotes.
 */
const TAG = String.raw`(?:"(?:[^"\\]|\\.)*"|\\.|[^\s"\\,;])+`;
/** What a kind says after its tag of a block that shows something: `div words left filled moving`. */
const SEEN = "(?: left| right| across| centre)?(?: filled)?(?: moving)?";
const SHOWS = new RegExp(`^${TAG} (words|picture)${SEEN}$`);
const KIND = `(?:${TAG} (?:words|picture)${SEEN}|${TAG})`;
const APPEARED = new RegExp(`^appeared: ([1-9]\\d*) × (${KIND})(?:, ([1-9]\\d*) before)?(?:; gone: (${KIND}(?:, ${KIND})*))?$`);

/**
 * What a kind says its block shows, where an engine named the block by what a user sees of it. Undefined for the kind of a block
 * that shows nothing, which proves no result, and for a kind of an earlier version, which named a block by its markup: a proof
 * that holds one is told by that, and is waited for as that version counted.
 */
export const showsOf = (kind: string): "words" | "picture" | undefined => SHOWS.exec(kind)?.[1] as "words" | "picture" | undefined;

/**
 * What appeared as an assert's evidence: `appeared: 1 × div words left, 2 before; gone: moving`. The words that are gone stand
 * after the kinds, each quoted as JSON quotes a string (`; gone: moving, "Making your picture..."`): a kind begins with its tag,
 * so what begins with a quote is words.
 */
export const appearedText = ({ count, kind, before = 0, gone, words = [] }: Appeared): string => {
  const left = [...gone, ...words.map((one) => JSON.stringify(one))];
  return `appeared: ${count} × ${kind}${before === 0 ? "" : `, ${before} before`}${left.length === 0 ? "" : `; gone: ${left.join(", ")}`}`;
};

/** The evidence `appearedText` wrote, read back, an earlier version's too; undefined for the words of a page. */
export function readAppeared(evidence: string): Appeared | undefined {
  const [, count, kind, before, gone] = APPEARED.exec(evidence) ?? [];
  if (kind === undefined) return undefined;
  const left = gone?.match(new RegExp(KIND, "g")) ?? [];
  const words: string[] = [];
  for (const one of left.filter((item) => item.startsWith('"'))) {
    // A file written by hand may quote what JSON does not: no evidence of this kind then, and the page's words as any other.
    try {
      words.push(JSON.parse(one) as string);
    } catch {
      return undefined;
    }
  }
  return { count: Number(count), kind, ...(before === undefined ? {} : { before: Number(before) }), gone: left.filter((one) => !one.startsWith('"')), ...(words.length === 0 ? {} : { words }) };
}

/** An assert's evidence as a line prints it: the page's words in quotes, what appeared as it is. */
export const describeEvidence = (evidence: string): string => (readAppeared(evidence) === undefined ? JSON.stringify(evidence) : evidence);

/** What the default project recorded for a step: its actions, or its evidence. */
const firstOf = (stored: StoredEntry): Action[] | string | undefined => ("steps" in stored ? stored.steps : "intent" in stored ? stored.actions : stored.evidence);

/** A recording that moves to a place where one stands: its own, and of the one there what that alone has, a device's own actions among them (it ran the changed test first). A layer that says what the first project's does is not kept, as a write keeps none. */
function onto(there: StoredEntry | undefined, moving: StoredEntry): StoredEntry {
  if (there === undefined || "steps" in there || "steps" in moving || "intent" in there !== "intent" in moving) return moving;
  const { projects: _projects, ...whole } = { ...there, ...moving };
  const first = JSON.stringify(firstOf(whole));
  const projects = Object.fromEntries(Object.entries({ ...moving.projects, ...there.projects }).filter(([, own]) => JSON.stringify(own) !== first));
  return { ...whole, ...(Object.keys(projects).length === 0 ? {} : { projects }) } as StoredEntry;
}

/**
 * A test's recordings with the one of the step at `key` found where it stands at another place, or undefined where the step's
 * words are recorded nowhere else. A key is a step's place in its test and its words, so a step put into a test by hand, taken
 * out of it or moved left every step after it without its recording: with exploring off the test failed there, and with it on
 * a model planned each of them again. The step's is the nearest recording of its words and its kind that no step of this run has
 * taken (`taken`: the keys the run has been at), the earlier of two as near. One further on is the step's only where the test
 * has another recording at the step's own place, that of a step taken out there: a step with nothing recorded at its place is a
 * new one, or an assert whose proof no run may keep, and takes no later step's.
 * The recordings behind it move as far, since they stood behind it when they were made: all of them where the step moved back,
 * and where it moved on those that follow it place by place (what comes after a place none of them stands at was not put off
 * with them: a step moved alone leaves the ones around it where they are). So the steps after it find theirs under their
 * keys, and so does a step that reads what comes next by its place (`RecordingStore.at`). Nothing is deleted: the recording of a
 * step that is gone stays, as that of a reworded one does. The file then reads in the test's order.
 * The first project moves what it recorded, with the other projects' layers; another project (`layer`) moves what it alone
 * recorded, a test that runs on it only: a recording it replays from the first project is that project's run to move, which
 * comes first, and a test whose steps are other ones on that device keeps its two numberings.
 * ponytail: a step goes by its words alone. A step put in before one that reads the same takes that one's recording (the later
 * one is planned in its place), two that read the same may swap theirs, and the step behind one that was taken out while it
 * had no recording is planned once more (the ones after it are found). What a test's steps are before it runs, read from its
 * file, would tell each of these. And a test whose steps are other ones from run to run on one device (a step under an `if`)
 * has its recordings moved at each change, where it kept both numberings before: a mark of the test's file with its
 * recordings would tell a changed test from such a one.
 */
export function renumbered(steps: Record<string, StoredEntry>, key: string, kind: "do" | "assert" | "steps", taken: ReadonlySet<string>, layer?: string): { steps: Record<string, StoredEntry>; from: number; moved: number } | undefined {
  const [to, words] = [placeOf(key), hashOf(key)];
  const free = Object.entries(steps).filter(([k, stored]) => k !== key && !taken.has(k) && !Number.isNaN(placeOf(k)) && (firstOf(stored) === undefined) === (layer !== undefined));
  const gone = Object.keys(steps).some((k) => k !== key && placeOf(k) === to);
  const [from] = free.filter(([k, stored]) => hashOf(k) === words && kindOf(stored) === kind && (layer === undefined || (!("steps" in stored) && stored.projects?.[layer] !== undefined)) && (placeOf(k) < to || gone)).map(([k]) => placeOf(k)).toSorted((a, b) => Math.abs(a - to) - Math.abs(b - to) || a - b);
  if (from === undefined) return undefined;
  const places = new Set(free.map(([k]) => placeOf(k)));
  let last = from > to ? Infinity : from;
  while (places.has(last + 1)) last++;
  const moving = new Map(free.filter(([k]) => placeOf(k) >= from && placeOf(k) <= last));
  const next = Object.fromEntries(Object.entries(steps).filter(([k]) => !moving.has(k)));
  for (const [k, stored] of moving) {
    const at = `${placeOf(k) + to - from}:${hashOf(k)}`;
    next[at] = onto(next[at], stored);
  }
  const place = (k: string): number => (Number.isNaN(placeOf(k)) ? Infinity : placeOf(k));
  return { steps: Object.fromEntries(Object.entries(next).toSorted(([a], [b]) => (place(a) === place(b) ? 0 : place(a) - place(b)))), from, moved: moving.size };
}

/** `tests/auth/login.e2e.ts` -> `tests/__recordings__/auth/login.json`. */
export function recordingPath(testDir: string, testFile: string): string {
  const rel = relative(testDir, testFile).replace(/(\.e2e|\.spec|\.test)?\.[cm]?[jt]sx?$/, "");
  return join(testDir, RECORDINGS_DIR, `${rel}.json`);
}

export interface RecordingStore {
  get(title: string, key: string): Entry | undefined;
  set(title: string, key: string, entry: Entry): Promise<void>;
  /**
   * Whether this project wrote what it reads for a step, a do's actions or an assert's evidence: the default project always, another
   * project only where the step has a layer of its own. A store without it owns every step.
   * ponytail: on an ordinary run a project on the default's actions is held to the reactions recorded there and fills in none, so a
   * reaction one screen shows and another hides fails the step on the other. A test's first run on the project records such a step for
   * it (`AgentOptions.firstRun`); a reaction per project layer if a test that never had that run is bitten.
   */
  owns?(title: string, key: string): boolean;
  /** What is recorded at a step's place in the test, whatever the step's words were: a step that runs is not told the words of the next. A store without it does not say what comes next. */
  at?(title: string, index: number): Entry[];
  /**
   * Moves the recording of the step at `key` there from the place its words are recorded at, with the recordings after it
   * (`renumbered`), where the step has none under its key: the place it stood at and how many moved, or undefined where there
   * was nothing to move. Where the recording is not this project's to move, none moved and `by` names the project whose run
   * moves it, the first one. A store without it leaves a step whose place changed without its recording.
   */
  renumber?(title: string, key: string, kind: "do" | "assert" | "steps", taken: ReadonlySet<string>): Promise<{ from: number; moved: number; by?: string } | undefined>;
}

async function readRecording(file: string): Promise<Recording> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Recording;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

/** The entry as project `layer` (undefined: the default project) sees it: its own layer, else the default's, else nothing recorded. */
function view(stored: StoredEntry | undefined, layer: string | undefined): Entry | undefined {
  if (stored === undefined) return undefined;
  // A steps call is every project's: the function's own recording has the layers.
  if ("steps" in stored) return stored;
  // ponytail: a stale project layer re-plans instead of trying the default's actions first; try both before healing if that costs calls.
  if ("intent" in stored) {
    const actions = (layer === undefined ? undefined : stored.projects?.[layer]) ?? stored.actions;
    return actions === undefined ? undefined : { intent: stored.intent, actions };
  }
  const evidence = (layer === undefined ? undefined : stored.projects?.[layer]) ?? stored.evidence;
  return evidence === undefined ? undefined : { claim: stored.claim, evidence };
}

/** The project layers after a write: untouched by a default write; set, or dropped when equal to the default, by a project write. */
function layers<V>(previous: Record<string, V> | undefined, layer: string | undefined, value: V, fallback: V | undefined): Record<string, V> | undefined {
  const next = { ...previous };
  if (layer !== undefined) {
    if (JSON.stringify(value) === JSON.stringify(fallback)) delete next[layer];
    else next[layer] = value;
  }
  return Object.keys(next).length === 0 ? undefined : next;
}

/** `entry` written by project `layer` on top of what the file holds. A step whose kind changed (do became assert) starts over. */
function merged(previous: StoredEntry | undefined, entry: Entry, layer: string | undefined): StoredEntry {
  if ("steps" in entry) return entry;
  if ("actions" in entry) {
    const old = previous !== undefined && "intent" in previous ? previous : undefined;
    const next: StoredDoEntry = { intent: entry.intent };
    if (layer === undefined) next.actions = entry.actions;
    else if (old?.actions !== undefined) next.actions = old.actions;
    const projects = layers(old?.projects, layer, entry.actions, next.actions);
    if (projects !== undefined) next.projects = projects;
    return next;
  }
  const old = previous !== undefined && "claim" in previous ? previous : undefined;
  const next: StoredAssertEntry = { claim: entry.claim };
  if (layer === undefined) next.evidence = entry.evidence;
  else if (old?.evidence !== undefined) next.evidence = old.evidence;
  const projects = layers(old?.projects, layer, entry.evidence, next.evidence);
  if (projects !== undefined) next.projects = projects;
  return next;
}

/**
 * One recording file as two runs left it, each started from `base`: the other run's file (`theirs`) with every test this run
 * (`ours`) changed, recorded or dropped since. A text that is missing is a file without a test. A test is one run's: the jobs
 * of a pipeline take a group of tests each, and a test is in one group.
 * ponytail: a test as a whole; two runs that change steps of one test at once keep the steps of the later push. By step, if that happens.
 */
export function mergeRecordings(base: string | undefined, theirs: string | undefined, ours: string | undefined): string {
  // Maps: a title is a key like any other, `__proto__` too.
  const [was, tests, mine] = [base, theirs, ours].map((text) => new Map(Object.entries(text === undefined ? {} : (JSON.parse(text) as Recording)))) as [Map<string, Recording[string]>, Map<string, Recording[string]>, Map<string, Recording[string]>];
  for (const title of new Set([...was.keys(), ...mine.keys()])) {
    const steps = mine.get(title);
    if (isDeepStrictEqual(was.get(title), steps)) continue;
    if (steps === undefined) tests.delete(title);
    else tests.set(title, steps);
  }
  return `${JSON.stringify(Object.fromEntries(tests), null, 2)}\n`;
}

/**
 * A sidecar file for one project. Without `project`, or on the default project, the entries' own `actions` and `evidence` are read and
 * written; another project reads its layer (falling back to the default's) and writes only its layer. `set` re-reads the file before
 * writing so parallel workers on the same file, or the same step on two projects, do not drop each other's steps.
 */
export async function openRecording(file: string, project?: RecordingProject): Promise<RecordingStore> {
  const layer = project === undefined || project.project === project.defaultProject ? undefined : project.project;
  let data = await readRecording(file);
  return {
    get: (title, key) => view(data[title]?.[key], layer),
    owns: (title, key) => {
      const stored = data[title]?.[key];
      return layer === undefined || (stored !== undefined && !("steps" in stored) && stored.projects?.[layer] !== undefined);
    },
    at: (title, index) => Object.entries(data[title] ?? {}).flatMap(([key, stored]) => (key.startsWith(`${index}:`) ? (view(stored, layer) ?? []) : [])),
    async set(title, key, entry) {
      // ponytail: read-modify-write without a lock; two writers in the same millisecond can still race, use a lockfile if it bites.
      data = await readRecording(file);
      const steps = (data[title] ??= {});
      steps[key] = merged(steps[key], entry, layer);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
    },
    async renumber(title, key, kind, taken) {
      // The file as it is now: another project's run, or another worker's, may have moved them since this one read it.
      data = await readRecording(file);
      const here = view(data[title]?.[key], layer);
      if (here !== undefined && kindOf(here) === kind) return undefined;
      const found = renumbered(data[title] ?? {}, key, kind, taken, layer);
      if (found === undefined) {
        // What the first project recorded is its own run's to move: a project that runs alone is told where the step's words stand.
        const theirs = layer === undefined || project === undefined ? undefined : renumbered(data[title] ?? {}, key, kind, taken);
        return theirs === undefined || project === undefined ? undefined : { from: theirs.from, moved: 0, by: project.defaultProject };
      }
      data[title] = found.steps;
      await writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
      return { from: found.from, moved: found.moved };
    },
  };
}
