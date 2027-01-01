import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { importFile, recordingPath } from "@omniqa/core";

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
