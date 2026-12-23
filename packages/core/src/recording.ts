import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";

/** The closed action set. `done` and `blocked` are decisions, never recorded. */
export type Verb = "navigate" | "click" | "fill" | "select" | "check" | "press" | "upload" | "scroll" | "wait";
export const VERBS: Verb[] = ["navigate", "click", "fill", "select", "check", "press", "upload", "scroll", "wait"];

/** Ranked locator candidates, best first. Replay accepts the first unique match whose fingerprint holds. */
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
  targets?: Target[];
  fingerprint?: Fingerprint;
  /** CSS of each same-origin iframe host from the top document down to the element's frame. */
  frame?: string[];
  /** Text to fill, option label, key, url, scroll direction or upload path. */
  value?: string;
  /** A press of Enter in a form's field: what sent the form (its button's words, its address), which the deny list judges a replay by. */
  sends?: string[];
  /** What the page did in answer when the action was recorded. Absent on a scroll or a wait and in a recording written before the check: such an action is held to nothing. */
  reaction?: Reaction;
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

/** What came of a result, with nothing of what it says: so many more blocks of one kind than before the step that started it, and the kinds that came meanwhile and are gone again (a loader, typing dots). */
export interface Appeared {
  count: number;
  kind: string;
  /** How many of the kind the page had already when that step acted: a replay does the step on a page that is as far. Left out where it had none, and unknown in evidence written before it was kept. */
  before?: number;
  gone: string[];
}

export type Entry = DoEntry | AssertEntry;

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

export type StoredEntry = StoredDoEntry | StoredAssertEntry;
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
  const targets = action.targets?.flatMap((t): Target[] => {
    if (t.kind === "testid" || t.kind === "css") return redact(t.value) === t.value ? [t] : [];
    const kept = words(t.kind === "role" ? t.name : t.value);
    return kept === undefined ? [] : [t.kind === "role" ? { ...t, name: kept } : { ...t, value: kept }];
  });
  const was = action.fingerprint;
  const fingerprint = was === undefined ? undefined : { ...was, text: redact(was.text), ...(was.attrs === undefined ? {} : { attrs: Object.fromEntries(Object.entries(was.attrs).map(([name, value]) => [name, redact(value)])) }) };
  return { ...action, ...(targets === undefined ? {} : { targets }), ...(fingerprint === undefined ? {} : { fingerprint }) };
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

/** One line per action, used in heal diffs and error messages. */
/** A recorded element's name, for a caption: the words of its best candidate that has some. */
export const targetName = (targets: Target[]): string | undefined => targets.map((t) => (t.kind === "role" ? t.name : t.kind === "css" || t.kind === "testid" ? "" : t.value)).find((name) => name !== "");

export function describeAction(action: Action): string {
  const target = action.targets === undefined ? "" : action.targets.length === 0 ? " (no targets)" : ` ${describeTarget(action.targets[0] as Target)}`;
  const value = action.value === undefined ? "" : ` = ${JSON.stringify(action.value)}`;
  return `${action.verb}${target}${value}`;
}

/** A kind of a page's elements as an engine names it: an attribute's value is quoted as JSON quotes a string and a class name escaped as CSS escapes it, so neither ends its kind early. */
const KIND = String.raw`(?:"(?:[^"\\]|\\.)*"|\\.|[^\s"\\,;])+`;
const APPEARED = new RegExp(`^appeared: ([1-9]\\d*) × (${KIND})(?:, ([1-9]\\d*) before)?(?:; gone: (${KIND}(?:, ${KIND})*))?$`);

/** What appeared as an assert's evidence: `appeared: 1 × div[data-testid="reply"], 2 before; gone: div[data-testid="typing"], span.dots`. */
export const appearedText = ({ count, kind, before = 0, gone }: Appeared): string => `appeared: ${count} × ${kind}${before === 0 ? "" : `, ${before} before`}${gone.length === 0 ? "" : `; gone: ${gone.join(", ")}`}`;

/** The evidence `appearedText` wrote, read back; undefined for the words of a page. */
export function readAppeared(evidence: string): Appeared | undefined {
  const [, count, kind, before, gone] = APPEARED.exec(evidence) ?? [];
  return kind === undefined ? undefined : { count: Number(count), kind, ...(before === undefined ? {} : { before: Number(before) }), gone: gone?.match(new RegExp(KIND, "g")) ?? [] };
}

/** An assert's evidence as a line prints it: the page's words in quotes, what appeared as it is. */
export const describeEvidence = (evidence: string): string => (readAppeared(evidence) === undefined ? JSON.stringify(evidence) : evidence);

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
    owns: (title, key) => layer === undefined || data[title]?.[key]?.projects?.[layer] !== undefined,
    at: (title, index) => Object.entries(data[title] ?? {}).flatMap(([key, stored]) => (key.startsWith(`${index}:`) ? (view(stored, layer) ?? []) : [])),
    async set(title, key, entry) {
      // ponytail: read-modify-write without a lock; two writers in the same millisecond can still race, use a lockfile if it bites.
      data = await readRecording(file);
      const steps = (data[title] ??= {});
      steps[key] = merged(steps[key], entry, layer);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
    },
  };
}
