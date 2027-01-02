import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { caseTier, fileTier, planPath, readPlan, recordingPath, RECORDINGS_DIR, replays, scanTestSource, stepKey, testGroup, type Environment, type JsonSchema, type Models, type OmniqaConfig, type Recording, type StoredEntry } from "@omniqa/core";
import type { Suite } from "./commands/generate.ts";
import { CALLS_FILE } from "./commands/test.ts";
import { parseSteps } from "./fixer.ts";
import { groupSlug } from "./jobs.ts";
import { loadSteps, notTheWriters, STEPS_DIR, stepsRecording } from "./steps.ts";
import { findTest, placed, placedWords, runCase, transpile, type TestStep } from "./writer.ts";

// ---- the rule: steps that two tests share are a steps function, which both call ----

/** A line of a test or of a steps function as its file has it, the step it is, and what that step has recorded. */
export interface Line {
  text: string;
  step: TestStep;
  entry?: StoredEntry;
}

/** A test by the lines of its body: what the rule reads and rewrites of it. */
export interface SharingTest {
  id: string;
  lines: Line[];
  changed?: true;
}

/**
 * A steps function by the lines of its body, every one a do or an assert. `open`: every test that calls it is among the tests, so
 * it can be cut to a part of itself. `ours`: every test that reads its recording is among the tests, so the recording gains what
 * the tests recorded; said where that is more tests than `open` has (a recording is a tier's, a function every tier's).
 */
export interface SharingFunction {
  name: string;
  lines: Line[];
  open: boolean;
  ours?: boolean;
  changed?: true;
  made?: true;
}

/** A run of a test's steps that other tests have too: where it is in the test, the function that has these steps already (whole, or as its part from `from`), and the other tests that share it. */
export interface Shared {
  at: number;
  length: number;
  fn?: { name: string; from: number };
  tests: string[];
}

/** The steps a steps function is made of: the agent's own. */
const own = (s: TestStep): boolean => s.kind === "do" || s.kind === "assert";
/** One step in two tests: its kind, its words and, of an assert that waits, how long. */
const same = (a: TestStep, b: TestStep): boolean => a.kind === b.kind && a.value === b.value && a.timeout === b.timeout;
const calls = (t: SharingTest, name: string): boolean => t.lines.some((l) => l.step.kind === "steps" && l.step.value === name);

/** Whether one rank comes before another: the first number they differ in is the smaller. */
const before = (a: number[], b: number[]): boolean => {
  const i = a.findIndex((n, at) => n !== b[at]);
  return i >= 0 && (a[i] as number) < (b[i] as number);
};

/** Where the lines have the run, none of the places over another. */
function placesOf(lines: Line[], run: TestStep[]): number[] {
  const found: number[] = [];
  for (let i = 0; i + run.length <= lines.length; i++) {
    if (!run.every((s, k) => same(s, (lines[i + k] as Line).step))) continue;
    found.push(i);
    i += run.length - 1;
  }
  return found;
}

/**
 * The run of a new test's steps that the rule takes next, or undefined where it shares none: two or more steps that follow each
 * other, with no other line between them, and that another test has the same way, word for word. The whole of a function that is
 * there comes first: the test calls it, and nothing else that is shared cuts it. Then the run the most tests have, the longest of
 * those, the first in the test. A part of a function is a run too where the function is `open`: it becomes that part (`share`).
 * ponytail: a function is never made longer. A test that has a function's steps and the step after them as another test does
 * calls the function, and that step stays a line of each; grown by the rule once two tests are seen to keep such a line.
 */
export function sharedRun(mine: SharingTest, others: SharingTest[], functions: SharingFunction[]): Shared | undefined {
  let best: { found: Shared; rank: number[] } | undefined;
  for (let at = 0; at < mine.lines.length; at++) {
    for (let length = 2; at + length <= mine.lines.length && own((mine.lines[at + length - 1] as Line).step) && own((mine.lines[at] as Line).step); length++) {
      const run = mine.lines.slice(at, at + length).map((l) => l.step);
      const whole = functions.find((fn) => fn.lines.length === length && placesOf(fn.lines, run).length > 0);
      const has = whole ?? functions.find((fn) => fn.open && placesOf(fn.lines, run).length > 0);
      const tests = others.filter((t) => placesOf(t.lines, run).length > 0 || (has !== undefined && calls(t, has.name))).map((t) => t.id);
      if (whole === undefined && tests.length === 0) continue;
      const rank = whole === undefined ? [1, -tests.length, -length, at] : [0, 0, -length, at];
      if (best !== undefined && !before(rank, best.rank)) continue;
      best = { found: { at, length, ...(has === undefined ? {} : { fn: { name: has.name, from: placesOf(has.lines, run)[0] as number } }), tests }, rank };
    }
  }
  return best?.found;
}

/** What two recordings of one step hold together: the first's, and of the later one what the first has not (the first project's own, a device's layer). A layer that says what the first project's does is not kept, as a write keeps none. */
function both(first: StoredEntry | undefined, later: StoredEntry | undefined): StoredEntry | undefined {
  if (first === undefined || later === undefined) return first ?? later;
  if ("steps" in first || "steps" in later || "intent" in first !== "intent" in later) return first;
  const field = "intent" in first ? "actions" : "evidence";
  const [a, b] = [first, later] as unknown as [Record<string, unknown>, Record<string, unknown>];
  const { projects: _projects, [field]: _own, ...words } = a;
  const firstProject = a[field] ?? b[field];
  const projects = Object.fromEntries(Object.entries({ ...(b.projects as object | undefined), ...(a.projects as object | undefined) }).filter(([, layer]) => JSON.stringify(layer) !== JSON.stringify(firstProject)));
  return { ...words, ...(firstProject === undefined ? {} : { [field]: firstProject }), ...(Object.keys(projects).length === 0 ? {} : { projects }) } as unknown as StoredEntry;
}

/**
 * A shared run made a steps function, in the tests and the functions as they are held here: the function that has the run
 * (`found.fn`), or a new one of this name. Every test that has the run in its lines has the call in its place, wherever it has
 * it. A function the run is a part of becomes that part, and its other steps go back into every test that called it, before the
 * call and after it, as lines of their own with what the function had recorded for them.
 * The function's steps keep what is recorded for them: its own recording where it had one, then the new test's, which is
 * minutes old and whose run has just passed, then the older tests' in their order, each adding what the ones before have not
 * (a device only an older test runs on replays that test's way there). A function whose recording a test reads that is not
 * among these (`ours`) keeps it as it is.
 */
export function share(found: Shared, name: string, mine: SharingTest, others: SharingTest[], functions: SharingFunction[]): SharingFunction {
  const taken = mine.lines.slice(found.at, found.at + found.length);
  const run = taken.map((l) => l.step);
  const all = [mine, ...others];
  let fn = functions.find((one) => one.name === found.fn?.name);
  if (fn === undefined) {
    fn = { name, open: true, made: true, lines: taken.map(({ text, step }) => ({ text, step })) };
    functions.push(fn);
  } else if (fn.lines.length > found.length) {
    const from = found.fn?.from ?? 0;
    const [head, tail] = [fn.lines.slice(0, from), fn.lines.slice(from + found.length)];
    for (const t of all) {
      for (let i = t.lines.length - 1; i >= 0; i--) {
        const line = t.lines[i] as Line;
        if (line.step.kind !== "steps" || line.step.value !== fn.name) continue;
        t.lines.splice(i, 1, ...head.map((l) => ({ ...l })), line, ...tail.map((l) => ({ ...l })));
        t.changed = true;
      }
    }
    fn.lines = fn.lines.slice(from, from + found.length);
    fn.changed = true;
  }
  for (const t of all) {
    const places = placesOf(t.lines, run);
    if (places.length === 0) continue;
    if (fn.ours ?? fn.open) {
      for (const at of places) {
        for (const [k, line] of fn.lines.entries()) {
          const held = both(line.entry, (t.lines[at + k] as Line).entry);
          if (JSON.stringify(held) === JSON.stringify(line.entry)) continue;
          if (held !== undefined) line.entry = held;
          if (fn.made !== true) fn.changed = true;
        }
      }
    }
    for (const at of places.toReversed()) t.lines.splice(at, run.length, { text: `  await agent.steps.${fn.name}();`, step: { kind: "steps", value: fn.name } });
    t.changed = true;
  }
  return fn;
}

/** What a test, or a steps function, has recorded as its lines say it: each step under its place and its words, a call as the one step it is. */
export function recordingOf(lines: Line[]): Record<string, StoredEntry> {
  const steps: Record<string, StoredEntry> = {};
  let place = 0;
  for (const { step, entry } of lines) {
    if (!placed(step)) continue;
    const stored = step.kind === "steps" ? { steps: step.value } : entry;
    if (stored !== undefined) steps[stepKey(place, placedWords(step))] = stored;
    place++;
  }
  return steps;
}

/** A name a test can call a function by, as the writer's own lines are read back (`parseSteps`): letters and digits. `then` is what a promise is asked for, and a word of the language is no function's name. */
const callable = (name: string): boolean => {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name) || name === "then") return false;
  try {
    transpile(`export async function ${name}({ agent }) {}`);
    return true;
  } catch {
    return false;
  }
};

/**
 * The name of a new steps function: the one a model answered, where a test can call it and no function has it. Any other
 * answer, and none, leaves the words of the function's first step, its first five, counted on where that name is taken.
 */
export function stepsName(answer: unknown, steps: TestStep[], taken: ReadonlySet<string>): string {
  const said = typeof answer === "object" && answer !== null ? (answer as { name?: unknown }).name : undefined;
  if (typeof said === "string" && /^[a-z]/.test(said) && said.length <= 40 && callable(said) && !taken.has(said)) return said;
  const words = ((steps[0]?.value ?? "").match(/[A-Za-z][A-Za-z0-9]*/g) ?? []).slice(0, 5);
  const made = words.map((word, i) => (i === 0 ? word.toLowerCase() : `${word.charAt(0).toUpperCase()}${word.slice(1)}`)).join("").slice(0, 40) || "sharedSteps";
  const base = callable(made) ? made : `${made}Steps`;
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}${n}`;
    if (!taken.has(name)) return name;
  }
}

// ---- the rule on a project: the tests of its plan, their recordings, its steps files ----

/** A test to run again: its case, its title and its file in the project. */
export interface Replayed {
  id: string;
  title: string;
  file: string;
}

/** One run of these tests on a device with no model to ask: each test that did not pass, with why. */
export type Replay = (tests: Replayed[], device: string) => Promise<Map<string, string>>;

export interface ShareOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  config: OmniqaConfig;
  /** The case whose test was approved just now. */
  id: string;
  /** The environment the case was written on: the tests the rule changed are replayed there. */
  envName: string;
  environment: Environment;
  /** The run's models: a new function's name is one call of the writer role. */
  models: Models;
  /** What a model is shown, its secrets taken out. */
  hide?: (text: string) => string;
  /** Lines for the user, which a commit's body keeps. */
  out: (line: string) => void;
  log: (line: string) => void;
  progress: (line: string) => void;
  /** The run that proves a rewrite. Default: omniqa test, with a limit of no model call. */
  replay?: Replay;
}

interface Loaded extends SharingTest {
  title: string;
  /** Absolute, and as the project names it. */
  file: string;
  rel: string;
  group: string;
  /** The devices a run proves it on: it runs there, replays there, and every step of it is recorded for it. */
  devices: string[];
}

interface LoadedFunction extends SharingFunction {
  file: string;
}

const HEAD = "// Written by omniqa write and omniqa steps: steps that several tests share, each test calling them as agent.steps.<name>(); edit freely, the recordings live in __recordings__/.\n";
const NAME_SYSTEM =
  "You name a steps function of an end-to-end test suite: steps that several tests share, written once and called in each of those tests as agent.steps.<name>(). Answer one name in camelCase that says what the steps do together, in the words a user of the product would use (addToCart, finishWizard, openSettings): letters and digits, a lower-case letter first, at most 40 characters, and none of the names that are taken.";
const NAME_SCHEMA: JsonSchema = { type: "object", properties: { name: { type: "string", description: "The function's name, in camelCase" } }, required: ["name"], additionalProperties: false };

const posix = (p: string): string => p.split(sep).join("/");
const list = (items: string[]): string => new Intl.ListFormat("en").format(items);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const json = (data: unknown): string => `${JSON.stringify(data, null, 2)}\n`;

/** The lines of a function in its file: the one that opens it and the one that closes it, as `shownSteps` finds them. Undefined for a function on one line, and for one the file does not open at a line's start. */
function functionAt(source: string[], name: string): { start: number; end: number } | undefined {
  const start = source.findIndex((line) => ["export async function ", "export function ", "export const "].some((head) => line.startsWith(head + name) && !/[\w$]/.test(line.charAt(head.length + name.length))));
  const end = source.findIndex((line, i) => i > start && /^\};?$/.test(line));
  return start < 0 || end < 0 || /\};?$/.test(source[start] as string) ? undefined : { start, end };
}

/** Whether a device has a step's recording to replay: its own layer, or the first project's. */
const recordedOn = (entry: StoredEntry | undefined, device: string, first: string): boolean => entry !== undefined && !("steps" in entry) && ((device === first ? undefined : entry.projects?.[device]) ?? ("intent" in entry ? entry.actions : entry.evidence)) !== undefined;

/** What a run at its limit of no model call noted of a test (`countedModels`): the step that asked a model, and what its replay had missed. */
function askedAt(report: Suite | undefined, key: string): string | undefined {
  for (const spec of report?.specs ?? []) {
    if (`${spec.file} › ${spec.title}` !== key) continue;
    for (const note of (spec.tests ?? []).flatMap((t) => [...(t.annotations ?? []), ...(t.results ?? []).flatMap((r) => r.annotations ?? [])])) {
      const at = note.type === "skip" ? /^omniqa: the model call limit of \d+ was reached \(--max-calls\) at ([^\n]+)/.exec(note.description ?? "")?.[1] : undefined;
      if (at !== undefined) return at;
    }
  }
  for (const child of report?.suites ?? []) {
    const at = askedAt(child, key);
    if (at !== undefined) return at;
  }
  return undefined;
}

/** The run of `omniqa test` that proves a rewrite: these tests on one device of the environment, with a limit of no model call, so that a step whose recording does not fit ends its test there. */
const replayed = (o: Omit<ShareOptions, "id"> & { id?: string }): Replay => async (tests, device) => {
  const testDir = join(o.cwd, o.config.testDir);
  const counted = join(o.cwd, CALLS_FILE);
  await rm(counted, { force: true });
  const files = [...new Set(tests.map((t) => t.file))];
  const run = await runCase(o.cwd, { ...o.env, OMNIQA_MAX_CALLS: "0", OMNIQA_CALLS_FILE: counted }, { ids: tests.map((t) => t.id), files, envName: o.envName, project: device, reportName: `omniqa-steps-${o.id ?? "all"}-${device}`, log: o.progress });
  const failed = new Map<string, string>();
  for (const t of tests) {
    const key = `${posix(relative(testDir, join(o.cwd, t.file)))} › ${t.title}`;
    const outcome = run.summary?.outcomes?.[key];
    if (outcome === "passed") continue;
    const failure = run.summary?.failures.find((f) => f.title === key)?.error;
    // The step by its words, and not by its number: that is its number in the rewritten test, which is put back.
    const asked = askedAt(run.report, key);
    const said = asked === undefined ? undefined : /^step \d+(?: of [\w$]+)? \((.*)$/.exec(asked)?.[1];
    const end = said?.indexOf(`) on ${device}`) ?? -1;
    const step = said !== undefined && end >= 0 ? `its step ${said.slice(0, end)} would have asked a model${said.slice(end + `) on ${device}`.length)}` : asked === undefined ? undefined : `a model would have been asked at ${asked}`;
    failed.set(t.id, run.error ?? failure ?? step ?? (run.summary?.callLimit?.notRun.includes(key) === true ? "a step's recording did not fit, and a model would have been asked" : outcome === undefined ? "it did not run" : "it was skipped"));
  }
  return failed;
};

/**
 * The rule, for the test `omniqa write` has just had approved: where it shares two or more steps in a row with an approved test,
 * word for word, those steps become a steps function in `tests/steps/`, which both call (`sharedRun`, `share`). The older test is
 * rewritten with it, its lines and its recording, and so is a function the new test shares a part of, with every test that
 * called it. No model plans a step: what the tests recorded moves with the steps. The one thing asked of a model is a new
 * function's name, one call of the writer role.
 * Then each test the rule changed, and each that calls a function whose recording it changed, is run once on every device it
 * is proved on, with a limit of no model call. Where one of them does not pass, every file is put back as it was: the new test
 * stays as it was approved, and the older ones as they were.
 * A new function goes into the steps file of its group, `tests/steps/<group>.ts`: the group of the oldest test that shares it.
 * The tests the rule reads are the approved e2e tests of the new test's tier whose lines are the writer's own, all of them
 * (`parseSteps`), and that a run can prove: one runs in browsers alone, and on a device where it replays with every step recorded
 * (`devices`, where it is then run).
 * ponytail: a test the model walks on every run (`noReplay`, a device whose `replay` is off), one with a step that has nothing
 * recorded and one that runs on a native app's project are left as they are, since no run without a model proves a rewrite of
 * them; rewritten unproved, or proved by a walk, once someone asks for either. The other tier's tests are not read: a function's
 * recording is a tier's, and the proof would be a run on the other tier's environment. And all of a case's functions are kept
 * or none: each proved by a run of its own if one test's failure is seen to cost another function.
 * Answers the files it wrote, by their paths in the project: tests, steps files and the recordings of both.
 */
export const shareSteps = async (o: ShareOptions): Promise<string[]> => (await rule(o)).files;

export interface ShareAllOptions extends Omit<ShareOptions, "id"> {
  /** Say what would be made and change nothing: no model is asked and no test is run. */
  dry?: boolean;
}

/**
 * What the rule did to a project's tests: the files it wrote, by their paths in the project, the steps functions it made or cut
 * to a part of themselves, the tests it rewrote, and the groups of tests it put back because one of them did not replay. Of a
 * dry run, what it would make and rewrite. A function whose recording alone gained something is not counted: its steps are as
 * they were, and one the other tier's tests are given the call of is the function the first tier's run made.
 */
export interface SharedAll {
  files: string[];
  functions: number;
  tests: number;
  failed: number;
}

/**
 * The rule, for every approved test a project has (`omniqa steps`): each test in the plan's order is looked at as `shareSteps`
 * looks at a new one, so the steps the most tests share are a function first, and every test is looked at again until none
 * shares two steps in a row with another: a function cut to a part of itself puts steps back into the tests that called it,
 * which those tests then share. A new function is named by one call of the writer role.
 * Each changed test is then run once on every device it is proved on, whatever the number of its functions. Tests that share
 * nothing with each other are proved apart: a group is the tests that call one function the rule made or changed, and a group
 * with a test that does not pass is put back whole, the others kept.
 */
export const shareAll = (o: ShareAllOptions): Promise<SharedAll> => rule(o);

/** What the rule did once: the function, the test it was found in, the line that says it, how many steps, the tests that call the function in place of lines of their own since, and all the tests it is said of. */
interface Done {
  fn: string;
  mine: string;
  line: string;
  length: number;
  inline: string[];
  ids: string[];
}

// ponytail: ten looks at every test. What tests still share after them, cuts having put steps back ten times over, the next run takes.
const LOOKS = 10;

async function rule(o: Omit<ShareOptions, "id"> & { id?: string; dry?: boolean }): Promise<SharedAll> {
  const none: SharedAll = { files: [], functions: 0, tests: 0, failed: 0 };
  const testDir = join(o.cwd, o.config.testDir);
  const plan = await readPlan(planPath(testDir));
  const cases = plan?.suites.flatMap((suite) => suite.cases) ?? [];
  const tier = o.environment.tier;
  // A function's recording is a tier's, the one of the environment a run is on: the rule is for a case written on its own tier's.
  const c = cases.find((one) => one.id === o.id);
  if (o.id !== undefined && (c === undefined || c.type !== "e2e" || caseTier(c) !== tier)) return none;
  const first = o.config.projects[0]?.name ?? "";
  const web = new Set(o.config.projects.filter((p) => p.platform === undefined).map((p) => p.name));
  const known = await loadSteps(testDir);

  // What the files hold, each read once: a test file has several tests, a recording several titles.
  const texts = new Map<string, string | undefined>();
  const read = async (file: string): Promise<string | undefined> => {
    if (!texts.has(file)) texts.set(file, await readFile(file, "utf8").catch(() => undefined));
    return texts.get(file);
  };
  const recording = async (file: string): Promise<Recording> => JSON.parse((await read(file)) ?? "{}") as Recording;

  const functions: LoadedFunction[] = [];
  for (const fn of known.values()) {
    if (notTheWriters(fn) !== undefined) continue;
    const source = ((await read(fn.file)) ?? "").split("\n");
    const at = functionAt(source, fn.name);
    const body = at === undefined ? [] : source.slice(at.start + 1, at.end);
    const steps = parseSteps(["test(", ...body, "});"].join("\n"));
    if (steps === undefined || steps.length === 0 || steps.length !== body.length) continue;
    const held = (await recording(stepsRecording(testDir, tier, fn.file)))[fn.name] ?? {};
    functions.push({ name: fn.name, file: fn.file, open: false, lines: steps.map((step, i) => ({ text: body[i] as string, step, ...(held[stepKey(i, step.value)] === undefined ? {} : { entry: held[stepKey(i, step.value)] as StoredEntry }) })) });
  }
  /** How many steps a function had before the rule: one cut to a part of itself has fewer now. */
  const had = new Map(functions.map((fn) => [fn.name, fn.lines.length]));

  const tests: Loaded[] = [];
  for (const one of cases) {
    if (one.type !== "e2e" || one.status !== "written" || one.file === undefined || caseTier(one) !== tier) continue;
    const file = join(o.cwd, one.file);
    const source = await read(file);
    const at = source === undefined ? undefined : findTest(source, one.id);
    if (source === undefined || at === undefined) continue;
    const block = source.split("\n").slice(at.start, at.end + 1);
    const steps = parseSteps(block.join("\n"));
    const scanned = scanTestSource(block.join("\n"), "")[0];
    if (!(block[0] as string).startsWith("test(") || steps === undefined || steps.length !== block.length - 2 || scanned === undefined) continue;
    const held = (await recording(recordingPath(testDir, file)))[scanned.title] ?? {};
    let place = 0;
    const lines = steps.map((step, i): Line => {
      const entry = own(step) ? held[stepKey(place, step.value)] : undefined;
      if (placed(step)) place++;
      return { text: block[i + 1] as string, step, ...(entry === undefined ? {} : { entry }) };
    });
    const group = testGroup(scanned.tags);
    const runsOn = o.config.projects.map((p) => p.name).filter((name) => scanned.devices === undefined || scanned.devices.includes(name));
    const proved = (device: string): boolean =>
      replays(o.environment, device, group) &&
      lines.every((l) => {
        if (own(l.step)) return recordedOn(l.entry, device, first);
        // A call is recorded where its function is: one whose steps are not read here is taken to be.
        const called = l.step.kind === "steps" ? functions.find((fn) => fn.name === l.step.value) : undefined;
        return called === undefined || called.lines.every((inner) => recordedOn(inner.entry, device, first));
      });
    const devices = runsOn.every((name) => web.has(name)) ? runsOn.filter(proved) : [];
    if (devices.length > 0) tests.push({ id: one.id, title: scanned.title, file, rel: posix(one.file), group, devices, lines });
  }
  // The tests the rule is looked for in: the one just approved, or each of them.
  const mines = o.id === undefined ? tests : tests.filter((t) => t.id === o.id);
  if (mines.length === 0) return none;

  // A function is the rule's to cut where a test calls it and every call of it, in any file of the tests, is a line of one of these tests:
  // the steps cut off go back into the tests that called it, and one that no test calls would lose them. Its recording is this tier's,
  // and the rule's to add to where every call in this tier's files is such a line: the other tier's tests read their own.
  const sources: { text: string; here: boolean }[] = [];
  for (const e of await readdir(testDir, { recursive: true, withFileTypes: true }).catch(() => [])) {
    const inside = relative(testDir, e.parentPath).split(sep);
    if (!e.isFile() || !/\.[cm]?[jt]sx?$/.test(e.name) || inside.includes(RECORDINGS_DIR) || inside.includes("node_modules") || inside[0] === STEPS_DIR) continue;
    const file = join(e.parentPath, e.name);
    sources.push({ text: (await read(file)) ?? "", here: (fileTier(testDir, file) ?? tier) === tier });
  }
  for (const fn of functions) {
    const said = new RegExp(`\\bsteps\\s*\\.\\s*${fn.name}\\b`);
    const called = (of: typeof sources): number => of.reduce((n, source) => n + source.text.split("\n").filter((line) => said.test(line)).length, 0);
    const ours = tests.reduce((n, t) => n + t.lines.filter((l) => l.step.kind === "steps" && l.step.value === fn.name).length, 0);
    fn.open = ours > 0 && called(sources) === ours;
    fn.ours = called(sources.filter((source) => source.here)) === ours;
  }

  const hide = o.hide ?? ((text: string) => text);
  const title = (id: string): string => `${id}: ${cases.find((one) => one.id === id)?.title ?? ""}`;
  const inOrder = (ids: Iterable<string>): string[] => tests.map((t) => t.id).filter((id) => [...ids].includes(id));
  // A line of `omniqa write` is under the case it wrote.
  const lead = o.id === undefined ? "" : `${o.id}: `;
  const done: Done[] = [];
  for (let look = 0, more = true; more && look < LOOKS; look++) {
    more = false;
    for (const mine of mines) {
      const others = tests.filter((t) => t !== mine);
      for (let found = sharedRun(mine, others, functions); found !== undefined; found = sharedRun(mine, others, functions)) {
        const run = mine.lines.slice(found.at, found.at + found.length);
        const has = functions.find((fn) => fn.name === found?.fn?.name);
        let name = has?.name ?? "";
        if (has === undefined) {
          const taken = new Set([...known.keys(), ...functions.map((fn) => fn.name)]);
          const prompt = ["Steps:", ...run.map((l) => l.text), "The tests that share them:", ...inOrder([...found.tests, mine.id]).map(title), `Names that are taken: ${[...taken].join(", ") || "none"}`].map(hide).join("\n");
          // A name no model gave is made of the steps' own words: the budget's end and a provider out of reach stop the next case, not this function.
          // A dry run asks none: it says a new function by its steps.
          const answer = o.dry === true ? undefined : await o.models.complete<unknown>("writer", { system: NAME_SYSTEM, prompt, schema: NAME_SCHEMA }).catch((err: Error) => void o.log(`${lead}no name from the model for a steps function (${err.message.split("\n")[0]}); it is named by its first step`));
          name = stepsName(answer, run.map((l) => l.step), taken);
        }
        const inline = inOrder([...others.filter((t) => placesOf(t.lines, run.map((l) => l.step)).length > 0).map((t) => t.id), mine.id]);
        const callers = has === undefined ? [] : inOrder(tests.filter((t) => calls(t, has.name)).map((t) => t.id));
        const rest = (has?.lines.length ?? found.length) - found.length;
        const fn = share(found, name, mine, others, functions) as LoadedFunction;
        if (fn.made === true && fn.file === undefined) {
          // Its group's file: the group of the oldest test that shares it, which the new test of `omniqa write` is not.
          const oldest = tests.find((t) => found?.tests.includes(t.id) || (o.id === undefined && t === mine)) ?? mine;
          fn.file = join(testDir, STEPS_DIR, `${groupSlug(oldest.group)}.ts`);
        }
        const where = `steps function ${fn.name} (${posix(relative(o.cwd, fn.file))})`;
        const line =
          has !== undefined
            ? `${o.id ?? mine.id}: ${where}: ${rest > 0 ? `cut to the ${plural(found.length, "step")} ${mine.id} shares with it, a call there now; ${list(callers)} ${callers.length === 1 ? "has" : "have"} its other ${rest === 1 ? "step as a line" : `${rest} steps as lines`} of ${callers.length === 1 ? "its" : "their"} own` : `${list(inline)} ${inline.length === 1 ? "calls" : "call"} it in place of ${plural(found.length, "step")} of ${inline.length === 1 ? "its" : "their"} own`}`
            : o.id === undefined
              ? `${list(inline)}: ${where}: the ${plural(found.length, "step")} they share, a call in each now`
              : `${lead}${where}: the ${plural(found.length, "step")} ${list(inline)} share, a call in each now`;
        done.push({ fn: fn.name, mine: mine.id, line, length: found.length, inline, ids: [...inline, ...callers, ...found.tests] });
        // Every test is looked at once more after a change: what a cut put back into two of them is theirs to share.
        more = o.id === undefined;
      }
    }
  }
  const touched = functions.filter((fn) => fn.made === true || fn.changed === true);
  const changed = tests.filter((t) => t.changed === true || touched.some((fn) => calls(t, fn.name)));
  if (changed.length === 0) return none;
  const rewritten = (of: Loaded[]): number => of.filter((t) => t.changed === true).length;
  /** The functions whose steps the rule wrote: the new ones, and those cut to a part of themselves. */
  const written = (of: LoadedFunction[]): number => of.filter((fn) => fn.made === true || (had.get(fn.name) ?? fn.lines.length) > fn.lines.length).length;

  if (o.dry === true) {
    for (const fn of functions.filter((one) => done.some((d) => d.fn === one.name))) {
      const home = posix(relative(o.cwd, fn.file));
      const whole = had.get(fn.name) ?? fn.lines.length;
      // A new function and one cut to a part of itself are every caller's news, another one the news of the tests that call it from now on.
      const ids = fn.made === true || whole > fn.lines.length ? tests.filter((t) => calls(t, fn.name)).map((t) => t.id) : inOrder(done.filter((d) => d.fn === fn.name).flatMap((d) => d.inline));
      o.out(`${fn.made === true ? `a new steps function in ${home}` : `steps function ${fn.name} (${home})${whole > fn.lines.length ? `, cut to ${fn.lines.length} of its ${plural(whole, "step")}` : ""}`}, which ${list(ids)} would call:`);
      for (const l of fn.lines) o.out(`  ${placedWords(l.step)}`);
    }
    return { files: [], functions: written(touched), tests: rewritten(changed), failed: 0 };
  }

  // Tests that share nothing with each other are proved apart: a group is the tests that call one function the rule made, changed
  // or gave a caller. Those of `omniqa write` are the one case's: kept together or not at all.
  const linking = functions.filter((fn) => touched.includes(fn) || done.some((d) => d.fn === fn.name));
  const groups: Loaded[][] = o.id === undefined ? [] : [changed];
  const left = new Set(o.id === undefined ? changed : []);
  for (const start of changed) {
    if (!left.delete(start)) continue;
    const group = [start];
    for (const member of group) {
      for (const t of changed) {
        if (left.has(t) && linking.some((fn) => calls(member, fn.name) && calls(t, fn.name)) && left.delete(t)) group.push(t);
      }
    }
    groups.push(changed.filter((t) => group.includes(t)));
  }

  // What the groups before this one wrote and kept: the next one's files are made of that.
  // ponytail: a run a group and a device. One run a device for all of them, and the groups whose tests failed put back after it,
  // once a project has so many groups that the runs' starts are what the command takes its time for.
  const kept = new Map<string, string>();
  const onDisk = async (file: string): Promise<string | undefined> => kept.get(file) ?? (await read(file));
  const did = { functions: 0, tests: 0, failed: 0 };
  for (const group of groups) {
    const fns = touched.filter((fn) => group.some((t) => calls(t, fn.name)));
    const said = done.filter((d) => group.some((t) => t.id === d.mine));
    // Every file the rule writes, as it will read: a test file's block, its title in the recording, a function in its steps file and in that file's recording.
    const writes = new Map<string, string>();
    const now = async (file: string): Promise<string | undefined> => writes.get(file) ?? (await onDisk(file));
    const put = async (file: string, text: string): Promise<void> => void ((await onDisk(file)) === text ? writes.delete(file) : writes.set(file, text));
    for (const t of group.filter((one) => one.changed === true)) {
      const source = ((await now(t.file)) as string).split("\n");
      const at = findTest(source.join("\n"), t.id) as { start: number; end: number };
      source.splice(at.start + 1, at.end - at.start - 1, ...t.lines.map((l) => l.text));
      await put(t.file, source.join("\n"));
      const sidecar = recordingPath(testDir, t.file);
      await put(sidecar, json({ ...(JSON.parse((await now(sidecar)) ?? "{}") as Recording), [t.title]: recordingOf(t.lines) }));
    }
    for (const fn of fns) {
      const was = await now(fn.file);
      const body = fn.lines.map((l) => l.text);
      if (fn.made === true) await put(fn.file, `${was === undefined ? HEAD : was.replace(/\n*$/, "\n")}\nexport async function ${fn.name}({ agent }) {\n${body.join("\n")}\n}\n`);
      else {
        const source = (was ?? "").split("\n");
        const at = functionAt(source, fn.name) as { start: number; end: number };
        source.splice(at.start + 1, at.end - at.start - 1, ...body);
        await put(fn.file, source.join("\n"));
      }
      const sidecar = stepsRecording(testDir, tier, fn.file);
      await put(sidecar, json({ ...(JSON.parse((await now(sidecar)) ?? "{}") as Recording), [fn.name]: recordingOf(fn.lines) }));
    }
    // What the files held before, and the folders made for a new file: a project that had no steps file has no folder of them either.
    const held = new Map<string, string | undefined>();
    for (const file of writes.keys()) held.set(file, await onDisk(file));
    const made: string[] = [];
    const back = (): void => {
      for (const [file, text] of held) {
        if (text === undefined) rmSync(file, { force: true });
        else writeFileSync(file, text);
      }
      for (const folder of made) rmSync(folder, { recursive: true, force: true });
    };
    // A run that is stopped while these tests replay, by Ctrl-C or with its job, leaves no file of them as the rule wrote it: they
    // are not proved. The files are written and put back in one go each, so that no write is under way when the signal is heard.
    const stopped = (code: number) => (): void => {
      back();
      o.out(`${lead}stopped while ${list(group.map((t) => t.id))} replayed: each of them stays as it was`);
      process.exit(code);
    };
    const [interrupted, ended] = [stopped(130), stopped(143)];
    process.once("SIGINT", interrupted);
    process.once("SIGTERM", ended);
    const ran: string[] = [];
    let why: string | undefined;
    try {
      for (const [file, text] of writes) {
        const folder = mkdirSync(dirname(file), { recursive: true });
        if (folder !== undefined) made.push(folder);
        writeFileSync(file, text);
      }
      // The run is the proof of all of it: a file that does not load and a function a test cannot call fail their tests there.
      for (const device of o.config.projects.map((p) => p.name)) {
        const on = group.filter((t) => t.devices.includes(device));
        if (on.length === 0) continue;
        const [id, reason] = [...(await (o.replay ?? replayed(o))(on.map((t) => ({ id: t.id, title: t.title, file: t.rel })), device))][0] ?? [];
        if (id !== undefined) {
          why = `${id} did not replay with no model call on ${device} (${reason})`;
          break;
        }
        ran.push(device);
      }
    } catch (err) {
      why = (err as Error).message.split("\n")[0];
    } finally {
      // Put back while the signals are still heard: one that came between the two would end the run with these files as the rule wrote them.
      if (why !== undefined) back();
      process.off("SIGINT", interrupted);
      process.off("SIGTERM", ended);
    }
    if (why !== undefined) {
      o.out(`${lead}no steps function for the ${said.length === 1 ? plural(said[0]?.length ?? 0, "step") : "steps"} ${list(inOrder(said.flatMap((d) => d.ids)))} share: ${why}; each test stays as it was`);
      did.failed++;
      continue;
    }
    for (const d of said) o.out(d.line);
    o.out(`${lead}${list(group.map((t) => t.id))} replayed with no model call (${ran.join(", ")})`);
    for (const [file, text] of writes) kept.set(file, text);
    did.functions += written(fns);
    did.tests += rewritten(group);
  }
  return { files: [...kept.keys()].map((file) => posix(relative(o.cwd, file))).toSorted(), ...did };
}
