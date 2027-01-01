import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { importFile, openRecording, recordingPath, type Entry, type RecordingProject, type RecordingStore } from "@omniqa/core";

/** The folder of a project's steps files, in its tests folder: `tests/steps/`. */
export const STEPS_DIR = "steps";

/**
 * A steps function: steps that several tests share, written once and called in each of them as `await agent.steps.<name>()`.
 * It is handed what a test is handed, by the names its first parameter destructures, and after that the values of its call:
 * `export async function addToCart({ agent }, count) { … }` for `agent.steps.addToCart(2)`.
 */
export interface StepsFunction {
  name: string;
  /** The steps file it is in. */
  file: string;
  run: (fixtures: Record<string, unknown>, ...values: unknown[]) => unknown;
}

/** A steps file as a message names it: from the folder the run is in. */
const shown = (file: string): string => relative(process.cwd(), file);

/**
 * The steps functions of a project: every function a file of `tests/steps/` exports, by its name. A name is one function's:
 * two files that each export it stop the run, since `agent.steps.<name>()` would be either.
 * ponytail: the files of `tests/steps/` itself; a folder in it is not read, and a default export is no steps function.
 */
export async function loadSteps(testDir: string): Promise<Map<string, StepsFunction>> {
  const dir = join(testDir, STEPS_DIR);
  const files = (await readdir(dir).catch(() => [] as string[])).filter((name) => /\.[cm]?[jt]s$/.test(name)).toSorted();
  const found = new Map<string, StepsFunction>();
  for (const name of files) {
    const file = join(dir, name);
    let own: Record<string, unknown>;
    try {
      own = (await importFile(file, await readFile(file))) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`omniqa: ${shown(file)}: ${(err as Error).message.split("\n")[0]}`, { cause: err });
    }
    for (const [key, value] of Object.entries(own)) {
      if (key === "default" || typeof value !== "function") continue;
      const other = found.get(key);
      if (other !== undefined) throw new Error(`omniqa: two steps functions are named ${key}, in ${shown(other.file)} and in ${shown(file)}: agent.steps.${key}() would be either, so one of them takes another name`);
      found.set(key, { name: key, file, run: value as StepsFunction["run"] });
    }
  }
  return found;
}

/**
 * Where the functions of a steps file are recorded: `tests/steps/cart.ts` on the dev tier in
 * `tests/__recordings__/dev/steps/cart.json`, beside the recordings of that tier's tests, each function under its name. A steps
 * file is of no tier, and a function that tests of both tiers call is recorded for each: the product of one tier is not the other's.
 */
export const stepsRecording = (testDir: string, tier: "dev" | "prod", file: string): string => recordingPath(testDir, join(testDir, tier, STEPS_DIR, basename(file)));

/**
 * A project's steps functions with the recording of each on a tier, as an agent that runs them is given it (`steps` of its options):
 * a function's steps are recorded once, for whoever calls it, a test or a session that walks a flow.
 */
export async function openSteps(testDir: string, tier: "dev" | "prod", project: RecordingProject): Promise<{ functions: Map<string, StepsFunction>; store(name: string): RecordingStore | undefined }> {
  const functions = await loadSteps(testDir);
  const shared = new Map<string, RecordingStore>();
  for (const file of new Set([...functions.values()].map((fn) => fn.file))) shared.set(file, await openRecording(stepsRecording(testDir, tier, file), project));
  return { functions, store: (name) => shared.get(functions.get(name)?.file ?? "") };
}

/** What a steps function has recorded on a tier, as a project's run reads it: its steps in their order, every wording a place has. None for one no run has done there. */
export async function recordedSteps(testDir: string, tier: "dev" | "prod", fn: StepsFunction, project: RecordingProject): Promise<Entry[]> {
  const store = await openRecording(stepsRecording(testDir, tier, fn.file), project);
  const entries: Entry[] = [];
  for (let place = 0; ; place++) {
    const at = store.at?.(fn.name, place) ?? [];
    if (at.length === 0) return entries;
    entries.push(...at);
  }
}

/** The fixture names a test body destructures, read from its source as Playwright read them: the first parameter must be `{ page, agent }`. */
export function fixtureNames(body: (...args: never[]) => unknown): string[] {
  const text = body.toString();
  const params = /^(?:async\s*)?(?:function\b[^(]*)?\(([^)]*)\)/.exec(text)?.[1] ?? /^(?:async\s*)?([\w$]+)\s*=>/.exec(text)?.[1] ?? "";
  const first = params.trim();
  if (first === "") return [];
  if (!first.startsWith("{")) throw new Error(`omniqa: a test's first argument must be an object destructuring pattern, { page, agent }, not ${JSON.stringify(first)}`);
  return first.slice(1, first.lastIndexOf("}")).split(",").map((p) => (p.split(/[:=]/)[0] as string).trim()).filter((n) => n !== "" && !n.startsWith("..."));
}

/**
 * Why a steps function is a person's to call and not the writer's, whose session runs one on its agent alone: it is handed more
 * than the agent, or its call takes values. Undefined for a function of `{ agent }`.
 * ponytail: the agent alone; the session's page and its mail handed over by their names, and values in a `steps` step, once a
 * project's own functions ask for them.
 */
export function notTheWriters(fn: StepsFunction): string | undefined {
  let more: string[];
  try {
    more = fixtureNames(fn.run as (...args: never[]) => unknown).filter((name) => name !== "agent");
  } catch {
    return "its first argument is no { agent }";
  }
  if (more.length > 0) return `it is handed ${new Intl.ListFormat("en").format(more)} besides the agent`;
  return fn.run.length > 1 ? "its call takes values" : undefined;
}

/**
 * The steps functions a writer can call, as it and a test's reviewer are shown them: each by `<file> › <name>` and under that the
 * lines of its body, as its file has them. `only`: the ones of these names (the ones a test calls).
 * ponytail: the lines between the one that opens the function and the first `}` at a line's start after it, a function on one
 * line shown as that line; whole functions while they fit in `max` characters, the first whatever its length, the others named.
 */
export async function shownSteps(cwd: string, functions: ReadonlyMap<string, StepsFunction>, o: { only?: string[]; max?: number } = {}): Promise<string[]> {
  const [lines, more]: [string[], string[]] = [[], []];
  let size = 0;
  for (const fn of functions.values()) {
    if (notTheWriters(fn) !== undefined || o.only?.includes(fn.name) === false) continue;
    const source = (await readFile(fn.file, "utf8").catch(() => "")).split("\n");
    // A name may have a dollar sign, which a pattern reads as the line's end: the head is compared as text.
    const start = source.findIndex((line) => ["export async function ", "export function ", "export const "].some((head) => line.startsWith(head + fn.name) && !/[\w$]/.test(line.charAt(head.length + fn.name.length))));
    const end = source.findIndex((line, i) => i > start && /^\};?$/.test(line));
    const own = [`${relative(cwd, fn.file).split(sep).join("/")} › ${fn.name}`, ...(start < 0 ? [] : /\};?$/.test(source[start] as string) || end < 0 ? [`  ${source[start]}`] : source.slice(start + 1, end))];
    const length = own.join("\n").length;
    if (lines.length > 0 && size + length > (o.max ?? 6000)) more.push(own[0] as string);
    else {
      size += length;
      lines.push(...own);
    }
  }
  return [...lines, ...(more.length === 0 ? [] : ["More steps functions, their steps not shown:", ...more])];
}
