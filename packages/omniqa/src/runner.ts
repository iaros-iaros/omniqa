import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fileKind, fileTier, loadConfig, scanTestSource, SPEC_FILE, UNTAGGED, type CaseType, type OmniqaConfig, type Tier } from "@omniqa/core";
import type { ReportTest } from "./commands/generate.ts";
import type { JsonReport } from "./commands/test.ts";
import { grepPattern, posix, projectOptions, runtimeOptions, type AndroidUse, type DeviceDescriptor, type OmniqaUse, type Viewport } from "./devices.ts";
import { STEP } from "./film.ts";
import { terminalSinks } from "./progress.ts";
import { bad, bold, dim, good, key as pathPaint, section, todo, width, wrap } from "./ui.ts";

/** What a test process reads from the OMNIQA_RUN file: the fixtures' options, the project and the run's switches. Serializable. */
export interface RunOptions {
  omniqa: OmniqaUse;
  project: string;
  /** A web project's device descriptor, spread into the browser context. */
  descriptor?: DeviceDescriptor;
  /** A web project's viewport, over its descriptor's. */
  viewport?: Viewport;
  /** An android project: the real Chrome of the device adb lists; no descriptor. */
  android?: AndroidUse;
  /** Absolute. Recordings, the report's file names and upload paths (as Playwright's rootDir did) resolve against it. */
  testDir: string;
  /** The project directory: test-results/ lives there. */
  rootDir: string;
  /** One pattern, or several that a test must all match: `--tier` is a `--grep @<tier>`, and a `--grep` beside it narrows further. */
  grep?: string | string[];
  grepInvert?: string;
  /** Only the tests that carry one of these tags (omniqa test @cart), their describe blocks' included. */
  tags?: string[];
  repeatEach: number;
  /** --retries. Absent, a test that fails has its own default: one more try in CI where the model walks it (`defaultRetries`). */
  retries?: number;
  /** Per-test deadline in ms; 0 for none. */
  timeout: number;
  headed: boolean;
  /** --list: tests print their titles and register nothing. */
  list: boolean;
  /** --group: only the tests of this group, a test's first tag (`untagged` where it has none). */
  group?: string;
  /** --groups, with `list`: a test tells the runner its group in place of printing its title. */
  groups?: true;
  /** A test.only( is somewhere in the run: only the tests marked so run, in every file. */
  only: boolean;
  screenshot: "off" | "on" | "only-on-failure";
  /** The folder an attempt that fails writes its film into (absolute): what the failure report is drawn from. Absent: nothing is filmed. */
  film?: string;
}

export interface RunFlags {
  projects: string[];
  /** Files, directories or path patterns, relative to the project. */
  files: string[];
  /** One pattern, or several that a test must all match: `--tier` is a `--grep @<tier>`, and a `--grep` beside it narrows further. */
  grep?: string | string[];
  grepInvert?: string;
  /** The kind words (`e2e`, `api`): only the files of these kinds; none: every kind. */
  kinds: CaseType[];
  /** The tag words (`@cart`): only the tests that carry one of them; none: every test. */
  tags: string[];
  /** --group: only the tests whose first tag this is, so each test is in one group's run; `untagged` for the tests without a tag. */
  group?: string;
  /** --groups: the groups of the run's tests are listed, and nothing runs. */
  groups?: true;
  workers?: number;
  retries?: number;
  repeatEach: number;
  timeout?: number;
  reporters: string[];
  headed: boolean;
  debug: boolean;
  list: boolean;
  /** --pass-with-no-tests: a run in which a named file or pattern matched nothing passes (a CI job whose tier may have no test yet; a caller that reads the report). */
  passWithNoTests?: boolean;
  shard?: { index: number; total: number };
  maxFailures?: number;
  screenshot?: RunOptions["screenshot"];
}

/** A group of a run's tests, as --groups lists it: its name (a test's first tag, or `untagged`) and how many tests are in it. */
export interface TestGroup {
  name: string;
  tests: number;
}

/** How a line of a test process's stdout starts when it is a message to the runner and not something a test printed. */
export const MESSAGE = "\x1eomniqa ";
/** What a test process tells the runner: a test that starts, a step it notes, an attempt that ended, `last` where no retry follows it. `test` is the test's place in its file. */
export type Message = { type: "test"; name: string } | { type: "step"; name: string; text: string } | { type: "attempt"; test: number; record: AttemptRecord; last: boolean } | { type: "group"; name: string; test: string };
/** The entry of a test process, beside this module: built where this runs built, the source where it runs from source. */
const SPEC_ENTRY = fileURLToPath(new URL(`./spec${extname(import.meta.url)}`, import.meta.url));

/** One attempt of a test, as the test process reports it. */
export interface AttemptRecord {
  /** The spec file, absolute. */
  file: string;
  title: string;
  titlePath: string[];
  project: string;
  retry: number;
  status: "passed" | "failed" | "timedOut" | "skipped";
  durationMs: number;
  /** `Error: message` and the stack, as Playwright's report carried it. */
  error?: string;
  annotations: { type: string; description?: string }[];
  attachments: { name: string; path: string; contentType: string }[];
}

export interface TestRecord {
  file: string;
  title: string;
  project: string;
  attempts: AttemptRecord[];
}

/** The words of `omniqa test` that name a kind of test: a file is of the kind its suffix says. */
export const KIND_WORDS: Record<string, CaseType> = { e2e: "e2e", api: "api" };
/** The runner's flags that take a value: the word after one is its value, whatever it reads like. */
export const VALUED_FLAGS = new Set(["--project", "--grep", "-g", "--grep-invert", "--workers", "-j", "--retries", "--repeat-each", "--timeout", "--reporter", "--shard", "--max-failures", "--screenshot", "--group"]);
export const SUPPORTED = "--project, --grep, --grep-invert, --workers, --retries, --repeat-each, --timeout, --reporter, --shard, --max-failures, -x, --screenshot, --headed, --debug, --list, --group, --groups, --pass-with-no-tests";
const REFUSED: Record<string, string> = {
  "--ui": "UI mode is Playwright's; author with omniqa chat or the MCP session",
  "--last-failed": "rerun the failures with --grep",
  "--only-changed": "pass the files instead",
  "--config": "omniqa test reads omniqa.config.ts",
  "-c": "omniqa test reads omniqa.config.ts",
  "--update-snapshots": "snapshot matchers are not available",
  "--global-timeout": "not available",
  "--video": "video is not recorded: the failure screenshot, the console and network lines and the recordings are the evidence",
  "--trace": "traces are not recorded: the failure screenshot, the console and network lines and the recordings are the evidence",
};
const REPORTERS = ["list", "line", "dot", "json"];

function oneOf<const T extends string>(flag: string, value: string, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw new Error(`${flag} must be ${allowed.join(", ")}`);
  return value as T;
}

/** The runner's own flags; refused and unknown ones name what to do instead. A word is a kind (`e2e`, `api`), a tag (`@cart`), or else a file. */
export function parseRunFlags(args: string[]): RunFlags {
  const flags: RunFlags = { projects: [], files: [], repeatEach: 1, reporters: [], headed: false, debug: false, list: false, kinds: [], tags: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("-")) {
      const kind = Object.hasOwn(KIND_WORDS, arg) ? KIND_WORDS[arg] : undefined;
      if (kind !== undefined) {
        if (!flags.kinds.includes(kind)) flags.kinds.push(kind);
      } else if (arg.startsWith("@")) flags.tags.push(arg);
      else flags.files.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    if (flag in REFUSED) throw new Error(`${flag} is not supported: ${REFUSED[flag]}`);
    const value = (): string => {
      const v = eq < 0 ? args[++i] : arg.slice(eq + 1);
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    const count = (min = 0): number => {
      const v = value();
      if (!/^\d+$/.test(v) || Number(v) < min) throw new Error(`${flag} needs a whole number${min > 0 ? ` of at least ${min}` : ""}`);
      return Number(v);
    };
    switch (flag) {
      case "--project":
        flags.projects.push(value());
        break;
      case "--grep":
      case "-g":
        // A second one is a second condition: kept alone, it dropped --tier's (`--tier dev --grep checkout` ran every tier's checkout).
        flags.grep = flags.grep === undefined ? value() : [flags.grep, value()].flat();
        break;
      case "--grep-invert":
        flags.grepInvert = value();
        break;
      case "--workers":
      case "-j":
        flags.workers = count(1);
        break;
      case "--retries":
        flags.retries = count();
        break;
      case "--repeat-each":
        flags.repeatEach = count(1);
        break;
      case "--timeout":
        flags.timeout = count();
        break;
      case "--reporter":
        flags.reporters.push(...value().split(",").filter((r) => r !== ""));
        break;
      case "--shard": {
        const m = /^(\d+)\/(\d+)$/.exec(value());
        if (m === null || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) throw new Error("--shard needs <index>/<total>, 1 ≤ index ≤ total");
        flags.shard = { index: Number(m[1]), total: Number(m[2]) };
        break;
      }
      case "--max-failures": {
        // 0 is Playwright's "no limit".
        const n = count();
        if (n > 0) flags.maxFailures = n;
        break;
      }
      case "-x":
        flags.maxFailures = 1;
        break;
      case "--screenshot":
        flags.screenshot = oneOf(flag, value(), ["off", "on", "only-on-failure"]);
        break;
      case "--headed":
        flags.headed = true;
        break;
      case "--debug":
        flags.debug = true;
        break;
      case "--list":
        flags.list = true;
        break;
      case "--group":
        flags.group = value();
        break;
      case "--groups":
        flags.groups = true;
        break;
      case "--pass-with-no-tests":
        flags.passWithNoTests = true;
        break;
      default:
        throw new Error(`unknown flag ${flag}; omniqa test takes ${SUPPORTED}`);
    }
  }
  if (flags.reporters.includes("html")) throw new Error("the html reporter is Playwright's; the JSON report is test-results/omniqa-run.json and omniqa status reads it");
  const unknown = flags.reporters.find((r) => !REPORTERS.includes(r));
  if (unknown !== undefined) throw new Error(`--reporter must be ${REPORTERS.slice(0, -1).join(", ")} or ${REPORTERS.at(-1)}, not ${unknown}`);
  return flags;
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "__recordings__" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (SPEC_FILE.test(entry.name)) out.push(path);
  }
}

/**
 * The spec files of a run: every *.e2e.ts and *.api.ts under testDir that is the run's to take, narrowed by the
 * arguments (a file, a directory, else a regex on the path relative to cwd, as Playwright read them). Sorted, absolute.
 * A run on a tier takes that tier's folder (tests/dev, tests/prod) and the files outside both, which are the user's own and
 * run everywhere; the other tier's folder is not walked, and a path that names something in it is refused. `kinds` keeps the
 * files of those kinds (none: every kind).
 */
export function discoverFiles(testDir: string, cwd: string, args: string[], only: { tier?: Tier; kinds?: CaseType[] } = {}): string[] {
  const found: string[] = [];
  if (existsSync(testDir)) walk(testDir, found);
  found.sort();
  const ofKind = (f: string): boolean => only.kinds === undefined || only.kinds.length === 0 || only.kinds.includes(fileKind(f) as CaseType);
  const ofTier = (f: string): boolean => only.tier === undefined || (fileTier(testDir, f) ?? only.tier) === only.tier;
  const all = found.filter((f) => ofKind(f) && ofTier(f));
  if (args.length === 0) return all;
  const picked = new Set<string>();
  for (const arg of args) {
    const path = resolve(cwd, arg);
    const of = existsSync(path) ? fileTier(testDir, path) : undefined;
    if (only.tier !== undefined && of !== undefined && of !== only.tier) throw new Error(`${arg} is a ${of} test and this run is on the ${only.tier} tier: omniqa test ${of}`);
    if (existsSync(path) && statSync(path).isDirectory()) {
      for (const f of all) if (f.startsWith(path + sep)) picked.add(f);
    } else if (existsSync(path)) {
      if (SPEC_FILE.test(path) && ofKind(path)) picked.add(path);
    } else {
      const re = new RegExp(arg);
      for (const f of all) if (re.test(relative(cwd, f))) picked.add(f);
    }
  }
  return [...picked].toSorted();
}

/** Playwright's JSON report shape, the fields OmniQA reads: stats, one suite, a spec per file and title with a test per project and a result per attempt. */
export function buildReport(records: TestRecord[], testDir: string, durationMs: number): JsonReport {
  const specs = new Map<string, { title: string; file: string; ok: boolean; tests: ReportTest[] }>();
  for (const r of records) {
    const file = posix(relative(testDir, r.file));
    const key = `${file}\n${r.title}`;
    let spec = specs.get(key);
    if (spec === undefined) {
      spec = { title: r.title, file, ok: true, tests: [] };
      specs.set(key, spec);
    }
    const last = r.attempts.at(-1);
    const status = last === undefined || last.status === "skipped" ? "skipped" : last.status === "passed" ? (r.attempts.length > 1 ? "flaky" : "expected") : "unexpected";
    spec.tests.push({
      projectName: r.project,
      status,
      results: r.attempts.map((a) => ({ status: a.status, duration: a.durationMs, retry: a.retry, ...(a.error === undefined ? {} : { error: { message: a.error } }), annotations: a.annotations, attachments: a.attachments })),
      annotations: last?.annotations ?? [],
    });
    if (status === "unexpected") spec.ok = false;
  }
  const all = [...specs.values()].flatMap((s) => s.tests);
  const count = (status: string) => all.filter((t) => t.status === status).length;
  return { stats: { duration: durationMs, expected: count("expected"), unexpected: count("unexpected"), flaky: count("flaky"), skipped: count("skipped") }, suites: [{ specs: [...specs.values()] }] };
}

// ---- the run: a process per spec file, what it says into records, the list output, the report ----

// ---- what a run prints: a heading per project, a file's tests under its name, each test as its lines ----

/**
 * Where a run's lines go. `capture` takes them one by one (the writer's progress). Else the terminal: the lines on stdout, the
 * tests' stderr on stderr and, at a terminal, one line under them that says what is running, drawn again in place.
 * `--reporter=json` alone prints nothing but the tests' stderr.
 */
function printer(reporters: string[], capture?: (line: string) => void): { lines: (lines: string[]) => void; err: (text: string) => void; status: (text: string) => void; done: () => void; quiet: boolean } {
  const quiet = reporters.length > 0 && reporters.every((r) => r === "json");
  const each = (lines: string[]): void => lines.filter((l) => l.trim() !== "").forEach(capture as (line: string) => void);
  if (capture !== undefined) return { lines: each, err: (text) => each(text.split("\n")), status: () => undefined, done: () => undefined, quiet };
  const sinks = terminalSinks("");
  // ponytail: a piece of a test's stderr that ends mid-line gets its line break here; hold the rest back if a test ever prints a progress bar.
  return { lines: (lines) => lines.forEach(sinks.out), err: (text) => sinks.log(text.replace(/\n$/, "")), status: process.stderr.isTTY === true ? sinks.progress : () => undefined, done: sinks.done, quiet };
}

/** What follows a step that was verified again: the evidence it had, the evidence it has, and why the claim still holds. */
const REVERIFIED = /: evidence "(?:[^"\\]|\\.)*" -> "(?:[^"\\]|\\.)*" \(([^]*); \d+ model calls?\)$/;

/** `step 3`, `steps 2 and 3`, `steps 1 to 4`, `steps 1, 2 and 5`. */
const stepsText = (ns: number[]): string =>
  ns.length === 1 ? `step ${ns[0]}` : ns.length > 2 && ns.every((n, i) => i === 0 || n === (ns[i - 1] as number) + 1) ? `steps ${ns[0]} to ${ns.at(-1)}` : `steps ${ns.slice(0, -1).join(", ")} and ${ns.at(-1)}`;

/** The steps of a kind by where they are, the test's own first and then each steps function's: `steps 1 and 3, step 2 of addToCart`. `at` as a step's line says it: `3`, `2 of addToCart`. */
const placed = (at: string[]): string => {
  const by = new Map<string, number[]>([["", []]]);
  for (const one of at) {
    const [n, , of = ""] = one.split(" ");
    by.set(of, [...(by.get(of) ?? []), Number(n)]);
  }
  return [...by].flatMap(([of, ns]) => (ns.length === 0 ? [] : [`${stepsText(ns)}${of === "" ? "" : ` of ${of}`}`])).join(", ");
};

/** A note of a test for the line that says what is running: `planned step 2: click "Add"`; any other note without its `omniqa: `. */
export function stepText(message: string): string {
  const step = STEP.exec(message);
  return step === null ? (message.replace(/^omniqa: /, "").split("\n")[0] as string) : `${step[1]} step ${step[2]}: ${(step[3] as string).replace(/\\(.)/g, "$1")}`;
}

/** A test in that line: its case id where its title starts with one (`shop-1: …`), else its first words. */
const short = (name: string): string => {
  const head = name.split(": ", 1)[0] as string;
  return head.length > 40 ? `${head.slice(0, 39)}…` : head;
};

interface Note {
  tag: string;
  text: string;
  /** Lines kept as they are under the text: a heal's missed action and its diff. */
  more: string[];
}

/**
 * What a test says under its line: the steps that changed its recording (recorded, converted from an earlier version's, healed, verified again) and whatever
 * else was noted (a teardown that failed, a screenshot not taken). A planned or a verified step, a search and a step explored
 * on production are an agentic run's routine: the line of what is running says them as they happen, the report keeps them
 * and the summary counts the last.
 */
function notes(annotations: AttemptRecord["annotations"]): Note[] {
  const recorded: string[] = [];
  const reactions: string[] = [];
  const converted: string[] = [];
  const rest: Note[] = [];
  for (const { type, description = "" } of annotations) {
    if (type !== "omniqa" || /^omniqa: (explored on production|search) /.test(description)) continue;
    const step = STEP.exec(description);
    if (step === null) {
      const [text = "", ...more] = description.replace(/^omniqa: /, "").split("\n");
      rest.push({ tag: "note", text, more });
      continue;
    }
    const [, verb, n] = step as unknown as [string, string, string];
    const after = description.slice(step[0].length);
    const [first = "", ...more] = after.split("\n");
    const why = REVERIFIED.exec(after)?.[1];
    if (verb === "recorded") recorded.push(n);
    else if (verb === "recorded the reactions of") reactions.push(n);
    else if (verb === "converted") converted.push(n);
    else if (verb === "re-verified" && why !== undefined) rest.push({ tag: verb, text: `step ${n}: ${why}`, more: [] });
    else if (verb === "re-verified" || verb === "healed" || verb === "re-recorded") rest.push({ tag: verb, text: `step ${n}${first}`, more });
  }
  return [
    ...(recorded.length === 0 ? [] : [{ tag: "recorded", text: placed(recorded), more: [] }]),
    ...(reactions.length === 0 ? [] : [{ tag: "recorded", text: `the reactions of ${placed(reactions)}`, more: [] }]),
    ...(converted.length === 0 ? [] : [{ tag: "converted", text: `${placed(converted)}: elements kept by what a user sees, no css path or test id`, more: [] }]),
    ...rest,
  ];
}

/** A directory as stack frames name it: a temporary directory's real path is another (macOS's /var is /private/var). */
const realPath = (dir: string): string => {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
};

/** Where a test's title starts: four spaces, its mark, two more. */
const TITLE_AT = 7;
/** The two columns right of a title: the seconds, then the model calls. */
const RIGHT = 2 + 6 + 2 + 9;

/**
 * One attempt of a test as its lines: its mark, its title wrapped under itself, its seconds and its model calls in two
 * columns; under them what the attempt noted, a failed one's error with its stack and where its screenshot is, a skipped
 * one's reason. The project is the heading's to say and the file the group's, so neither is repeated here.
 * ponytail: a title's width is its length, so a wide character (CJK, an emoji) pushes the columns one place; count display columns if a suite is titled so.
 */
export function attemptLines(a: AttemptRecord, cwd: string, w = width()): string[] {
  const skipped = a.status === "skipped";
  const mark = a.status === "passed" ? (a.retry > 0 ? todo : good)("✓") : skipped ? dim("-") : bad("✘");
  const calls = Number(a.annotations.find((n) => n.type === "omniqa-calls")?.description ?? 0);
  const right = skipped ? "" : `${`${(a.durationMs / 1000).toFixed(1)}s`.padStart(6)}  ${calls > 0 ? `${String(calls).padStart(3)} ${calls === 1 ? "call" : "calls"}` : ""}`.trimEnd();
  const titleW = w - TITLE_AT - RIGHT;
  const [first = "", ...rest] = wrap(`${a.titlePath.join(" › ")}${a.retry === 0 ? "" : ` (retry #${a.retry})`}`, titleW);
  const title = skipped ? dim : (text: string) => text;
  const under = " ".repeat(TITLE_AT + 2);
  const room = w - under.length;
  const lines = [`    ${mark}  ${title(right === "" ? first : first.padEnd(titleW))}${right === "" ? "" : `  ${dim(right)}`}`, ...rest.map((l) => `${" ".repeat(TITLE_AT)}${title(l)}`)];
  if (skipped) return [...lines, ...wrap((a.annotations.findLast((n) => n.type === "skip")?.description ?? "").replace(/^omniqa: /, ""), room).map((l) => `${under}${dim(l)}`)];
  const noted = notes(a.annotations);
  const tagW = Math.max(0, ...noted.map((n) => n.tag.length));
  for (const n of noted) {
    lines.push(...wrap(n.text, room - tagW - 2).map((l, i) => `${under}${i === 0 ? todo(n.tag.padEnd(tagW)) : " ".repeat(tagW)}  ${dim(l)}`), ...n.more.map((l) => `${under}${" ".repeat(tagW + 2)}${dim(l)}`));
  }
  if (a.error !== undefined) {
    // The project's files by their path in the project. ponytail: a Windows frame names its file as a url with forward slashes and is left out; compare the urls if stacks are wanted there.
    const roots = [...new Set([cwd, realPath(cwd)])].map((root) => `${root}${sep}`);
    const own = (text: string): string => roots.reduce((t, root) => t.replaceAll(`file://${root}`, "").replaceAll(root, ""), text);
    const all = a.error.split("\n");
    const stackAt = all.findIndex((l) => /^\s+at /.test(l));
    // A line of the message that fits stays as it is (a diff's own columns); a longer one is wrapped.
    for (const l of (stackAt < 0 ? all : all.slice(0, stackAt)).map(own)) lines.push(...(l.length <= room ? [l] : wrap(l, room)).map((part) => (part === "" ? "" : `${under}${bad(part)}`)));
    // Of the stack, the frames in the project's own files: Bun's, OmniQA's and a dependency's say nothing a test's author can act on, and the report keeps them all.
    lines.push(...(stackAt < 0 ? [] : all.slice(stackAt)).filter((l) => roots.some((root) => l.includes(root)) && !l.includes(`${sep}node_modules${sep}`)).map((l) => `${under}${dim(own(l))}`));
  }
  lines.push(...a.attachments.map((f) => `${under}${dim(f.name)}  ${pathPaint(posix(relative(cwd, f.path)))}`));
  return lines;
}

/**
 * A file's tests under its name, though files run side by side: the first file with something to show prints as its tests
 * end and the others' lines wait; when it ends, the files that ended meanwhile print whole and the next one takes its place.
 * What a file says after it ended is printed under its name again, and never takes the place of a file that runs.
 */
export function fileGroups(out: (lines: string[]) => void, name: (file: string) => string): { show(file: string, lines: string[]): void; end(file: string): void; flush(): void } {
  let floor: string | undefined;
  /** The file the last lines were of: its name is not said twice in a row. */
  let last: string | undefined;
  const held = new Map<string, string[]>();
  const ended = new Set<string>();
  const print = (file: string, lines: string[]): void => {
    out([...(last === file ? [] : ["", `  ${bold(name(file))}`]), ...lines]);
    last = file;
  };
  return {
    show(file, lines) {
      if (floor === undefined && !ended.has(file)) floor = file;
      if (floor === file || floor === undefined) print(file, lines);
      else held.set(file, [...(held.get(file) ?? []), ...lines]);
    },
    end(file) {
      ended.add(file);
      if (floor !== file) return;
      floor = undefined;
      for (const [f, lines] of held) {
        if (!ended.has(f)) continue;
        held.delete(f);
        print(f, lines);
      }
      const next = held.entries().next().value;
      if (next === undefined) return;
      held.delete(next[0]);
      print((floor = next[0]), next[1]);
    },
    /** The run is over: what still waits is printed. */
    flush() {
      floor = undefined;
      for (const [f, lines] of held) print(f, lines);
      held.clear();
    },
  };
}

/** Run the suite, or the given files, on every project (or the --project ones), one process per file and as many side by side as there are workers, print each test under its file as it ends, and leave the JSON report where OMNIQA_JSON_OUTPUT_FILE says (default test-results/omniqa-run.json): the counts are the caller's to print from it. Resolves to the exit code. With `capture`, every line of output goes to that function instead of the terminal. */
export async function runSuite(args: string[], cwd: string, env: NodeJS.ProcessEnv, capture?: (line: string) => void, out?: { groups?: TestGroup[] }): Promise<number> {
  const started = Date.now();
  // A refusal goes where the run's output goes: the terminal, or the writer's progress.
  const refuse = (message: string): number => {
    if (capture === undefined) process.stderr.write(`omniqa test: ${message}\n`);
    else capture(`omniqa test: ${message}`);
    return 1;
  };
  let flags: RunFlags;
  let config: OmniqaConfig;
  let shared: OmniqaUse;
  let projects: { name: string; options: ReturnType<typeof projectOptions> }[];
  let testDir: string;
  let files: string[];
  try {
    flags = parseRunFlags(args);
    for (const pattern of [flags.grep, flags.grepInvert].flat()) if (pattern !== undefined) grepPattern(pattern);
    config = await loadConfig(cwd);
    shared = runtimeOptions(config, env, cwd);
    const unknown = flags.projects.filter((name) => !config.projects.some((p) => p.name === name));
    if (unknown.length > 0) throw new Error(`unknown project ${unknown.map((n) => JSON.stringify(n)).join(", ")}; omniqa.config.ts has ${config.projects.map((p) => p.name).join(", ")}`);
    // An unknown device name fails here, before anything runs.
    projects = config.projects.filter((p) => flags.projects.length === 0 || flags.projects.includes(p.name)).map((p) => ({ name: p.name, options: projectOptions(config, p, shared) }));
    testDir = resolve(cwd, config.testDir);
    files = discoverFiles(testDir, cwd, flags.files, { ...(shared.environment === undefined ? {} : { tier: shared.environment.tier }), kinds: flags.kinds });
    // A step recorded anew is judged by nobody: it is one test's, which the person named. A file's process refuses more than one of its own tests (`runDeclared`).
    if (shared.rerecord !== undefined && files.length > 1) throw new Error(`--rerecord records a step of one test, and this run takes ${files.length} files: name the test's file, and the test with --grep where its file has several`);
    // ponytail: the two tags that said where a test ran before its folder did. A file outside both tier folders that still
    // carries one would run on every environment now, a dev-only test on production among them: the run stops. Goes with 1.0.
    const before = files.filter((f) => fileTier(testDir, f) === undefined && scanTestSource(readFileSync(f, "utf8"), f).some((t) => t.tags.includes("@dev") || t.tags.includes("@production")));
    if (before.length > 0) {
      const dir = posix(relative(cwd, testDir));
      throw new Error(`${posix(relative(cwd, before[0] as string))}${before.length === 1 ? " carries" : ` and ${before.length - 1} more file${before.length === 2 ? "" : "s"} carry`} @dev or @production, the tags that said where a test ran in earlier versions of OmniQA. Its folder says it now (${dir}/dev, ${dir}/prod): set the project up again with omniqa init, or move ${before.length === 1 ? "this file" : "these files"} and take those tags out.`);
    }
  } catch (err) {
    return refuse((err as Error).message);
  }
  const print = printer(flags.reporters, capture);
  /** A line that is the run's to say whatever the reporter: where a refusal goes. */
  const say = (line: string): void => (capture === undefined ? void process.stderr.write(`omniqa test: ${line}\n`) : capture(`omniqa test: ${line}`));
  // ponytail: `test.only(` in a file's text, its comments aside, makes the run one of the marked tests alone: one inside a string still does; an AST if that ever bites.
  const marked = files.filter((f) => /\btest(\.describe)?\.only\(/.test(readFileSync(f, "utf8").replace(/\/\*[^]*?\*\/|\/\/.*$/gm, "")));
  const only = marked.length > 0;
  // Every test not marked so is left out, in every file: said, since the run's counts alone do not tell it from a suite that shrank.
  if (only) say(`test.only( is in ${marked.map((f) => posix(relative(testDir, f))).join(", ")}: only the tests marked so run, in every file`);
  // Playwright's default: half the cores. --debug runs one test at a time.
  const workers = flags.debug ? 1 : flags.workers ?? Math.max(1, Math.floor(availableParallelism() / 2));
  const records: TestRecord[] = [];
  let failures = 0;
  let stopped = false;
  let listed = 0;
  // --groups: each group's tests, a test once whatever the projects it runs on; and the files that did not load, whose tests are in none.
  const grouped = new Map<string, Set<string>>();
  let unread = 0;
  for (const project of projects) {
    if (files.length === 0) break;
    const options: RunOptions = {
      ...project.options,
      project: project.name,
      testDir,
      rootDir: cwd,
      ...(flags.grep === undefined ? {} : { grep: flags.grep }),
      ...(flags.grepInvert === undefined ? {} : { grepInvert: flags.grepInvert }),
      ...(flags.tags.length === 0 ? {} : { tags: flags.tags }),
      ...(flags.group === undefined ? {} : { group: flags.group }),
      ...(flags.groups === true ? { groups: true as const } : {}),
      repeatEach: flags.repeatEach,
      ...(flags.retries === undefined ? {} : { retries: flags.retries }),
      // The product's and the browser's time; what a model takes to answer is not in it (countedModels in test.ts). Playwright's 30 s default cut flows short.
      timeout: flags.debug ? 0 : flags.timeout ?? 120_000,
      headed: flags.headed || flags.debug,
      list: flags.list || flags.groups === true,
      only,
      screenshot: flags.screenshot ?? "only-on-failure",
      // omniqa test names the folder (OMNIQA_FILM): the writer's own first runs and omniqa generate film nothing.
      ...(env.OMNIQA_FILM === undefined || flags.list || flags.groups === true ? {} : { film: env.OMNIQA_FILM }),
    };
    // A file, not an environment string: product.yaml and instructions.md ride in the options, and Linux caps one variable at 128 KiB. One per run: another run in the same project (omniqa serve, the MCP server) has its own.
    const optionsFile = join(cwd, "test-results", `.omniqa-run-${process.pid}-${encodeURIComponent(project.name)}.json`);
    await mkdir(dirname(optionsFile), { recursive: true });
    await writeFile(optionsFile, JSON.stringify(options));
    const byKey = new Map<string, TestRecord>();
    // The project and where it runs are said once, over the project's tests, when the first of them has something to show.
    const where = shared.environment === undefined ? "" : ` on ${shared.environment.name}${shared.environment.tier === "prod" ? " (production tier)" : ""}`;
    let headed = false;
    const groups = fileGroups((lines) => {
      print.lines([...(headed ? [] : section("Tests", { note: `${project.name}${where}` })), ...lines]);
      headed = true;
    }, (file) => posix(relative(testDir, file)));
    const show = (file: string, lines: string[]): void => {
      if (!print.quiet) groups.show(file, lines);
    };
    // The line of what is running: the files in flight (a file runs one test at a time) and the last thing a test said.
    const running = new Set<string>();
    let said = "";
    const status = (): void => {
      if (!print.quiet && !flags.list && flags.groups !== true) print.status([`${running.size} running`, said].filter((part) => part !== "").join(" · "));
    };
    // -x / --max-failures: at the limit no file starts and the ones that run are ended; what they were doing neither failed nor ran.
    const children = new Set<ChildProcess>();
    const failed = (): void => {
      if (stopped || flags.maxFailures === undefined || ++failures < flags.maxFailures) return;
      stopped = true;
      for (const child of children) child.kill();
    };
    /** One spec file in a process of its own, in a worker's slot: what its tests print and what it says of them, until it ends. */
    const runFile = (file: string, slot: number): Promise<void> =>
      new Promise((done) => {
        const since = Date.now();
        // The child's whole environment: the run's variables, the options file and its slot; nothing is merged from process.env, and Bun adds nothing from the project's .env files.
        const child = spawn(process.execPath, ["--no-env-file", SPEC_ENTRY, file], { cwd, env: { ...env, OMNIQA_RUN: optionsFile, OMNIQA_WORKER: String(slot) }, stdio: ["ignore", "pipe", "pipe"] });
        children.add(child);
        running.add(file);
        status();
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
          print.err(chunk);
        });
        const printed = (line: string): void => {
          // The list of the groups is the whole output: what a file prints while it loads is none of it.
          if (flags.groups === true) return;
          if (flags.list) {
            // The titles, as the tests print them.
            if (line.startsWith(`[${project.name}] › `)) listed++;
            if (!print.quiet) print.lines([line]);
          } else show(file, [`    ${line}`.trimEnd()]);
        };
        createInterface({ input: child.stdout }).on("line", (line) => {
          if (stopped) return;
          const at = line.indexOf(MESSAGE);
          // ponytail: what a test prints is taken as whole lines; a piece that ends where a message starts gets its line break here.
          if (at !== 0) printed(at < 0 ? line : line.slice(0, at));
          if (at < 0) return;
          let message: Message;
          try {
            message = JSON.parse(line.slice(at + MESSAGE.length)) as Message;
          } catch {
            // The process died while it wrote this: its end says so.
            return;
          }
          if (message.type === "group") {
            const tests = grouped.get(message.name) ?? new Set<string>();
            grouped.set(message.name, tests.add(`${file}\n${message.test}`));
            return;
          }
          if (message.type !== "attempt") {
            // A test starts, or says what it is doing.
            said = message.type === "step" ? `${short(message.name)}: ${stepText(message.text)}` : short(message.name);
            return status();
          }
          const attempt = message.record;
          const key = `${file}\n${message.test}`;
          let record = byKey.get(key);
          if (record === undefined) {
            record = { file: attempt.file, title: attempt.title, project: attempt.project, attempts: [] };
            byKey.set(key, record);
            records.push(record);
          }
          record.attempts.push(attempt);
          show(file, attemptLines(attempt, cwd));
          // The test's last attempt, and it failed.
          if ((attempt.status === "failed" || attempt.status === "timedOut") && message.last) failed();
        });
        let over = false;
        const ended = (code: number | null, signal: NodeJS.Signals | null): void => {
          if (over) return;
          over = true;
          children.delete(child);
          running.delete(file);
          if (running.size === 0) said = "";
          status();
          // The file's own failure, which is no test's: it threw at load, or its process died mid-way. The error line is on its stderr (`Error: …`, `Error [ERR_MODULE_NOT_FOUND]: …`, `TypeError: …`).
          if (!stopped && (code !== 0 || signal !== null)) {
            const error = stderr.split("\n").find((l) => /^\w*Error(?: \[\w+\])?: /.test(l)) ?? (stderr.trim() || `the test process ${signal === null ? `exited with code ${code}` : `was ended by ${signal}`}`);
            if (flags.groups === true) {
              // No list that leaves a file's tests out: a job per group would run every test but these, and be green.
              say(`${posix(relative(testDir, file))} did not load, so its tests are in no group: ${error}`);
              unread++;
              groups.end(file);
              return done();
            }
            const title = records.some((r) => r.file === file && r.project === project.name) ? "(crashed)" : "(load)";
            const attempt: AttemptRecord = { file, title, titlePath: [title], project: project.name, retry: 0, status: "failed", durationMs: Date.now() - since, error, annotations: [], attachments: [] };
            records.push({ file, title, project: project.name, attempts: [attempt] });
            show(file, attemptLines(attempt, cwd));
            failed();
          }
          groups.end(file);
          done();
        };
        // A process that could not start has no stderr of its own.
        child.on("error", (err) => {
          stderr += `${err.name}: ${err.message}\n`;
          ended(1, null);
        });
        child.on("close", ended);
      });
    try {
      // A shard: every total-th file, from the shard's place.
      const { shard } = flags;
      // An API test has no device: its file runs once a run, with the first of the run's projects.
      const queue = files.filter((file, i) => (shard === undefined || i % shard.total === shard.index - 1) && (project === projects[0] || fileKind(file) !== "api"));
      const next = (): string | undefined => (stopped ? undefined : queue.shift());
      // As many files side by side as there are workers: each worker takes the next file into its slot.
      await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, async (_, slot) => {
        for (let file = next(); file !== undefined; file = next()) await runFile(file, slot);
      }));
    } catch (err) {
      groups.flush();
      print.done();
      return refuse((err as Error).message);
    } finally {
      await rm(optionsFile, { force: true });
    }
    // What a file that was cut short (-x) still held is printed, and the line of what is running goes.
    groups.flush();
    print.done();
    // -x / --max-failures: the projects after the one that hit the limit do not run.
    if (stopped) break;
  }
  if (flags.groups === true) {
    if (unread > 0) return 1;
    // By name, the tests without a tag last.
    const names = [...grouped.keys()].toSorted((a, b) => Number(a === UNTAGGED) - Number(b === UNTAGGED) || (a < b ? -1 : a > b ? 1 : 0));
    const column = Math.max(0, ...names.map((name) => name.length)) + 3;
    const of = names.map((name) => ({ name, tests: (grouped.get(name) as Set<string>).size }));
    print.lines(of.map((g) => `${g.name.padEnd(column)}${g.tests} test${g.tests === 1 ? "" : "s"}`));
    if (out !== undefined) out.groups = of;
    return 0;
  }
  if (flags.list) {
    // The titles came through the children's stdout; no report, so omniqa test records no run.
    print.lines([`Total: ${listed} test${listed === 1 ? "" : "s"} in ${files.length} file${files.length === 1 ? "" : "s"}`]);
    return 0;
  }
  const report = buildReport(records, testDir, Date.now() - started);
  const reportFile = resolve(cwd, env.OMNIQA_JSON_OUTPUT_FILE ?? join("test-results", "omniqa-run.json"));
  await mkdir(dirname(reportFile), { recursive: true });
  await writeFile(reportFile, JSON.stringify(report, null, 2));
  // A run in which nothing ran ends "0 passed", and says why. A project without tests is no failure. A file or a pattern
  // somebody named that matched nothing is one (a typo read as a suite that passed), unless the run was told that no test
  // is fine: a CI job whose tier may have no test yet says so.
  const s = report.stats;
  if (s.expected + s.unexpected + s.flaky + s.skipped === 0) {
    const narrowed = [...flags.tags, ...(flags.group === undefined ? [] : [`--group ${flags.group}`]), ...[flags.grep ?? []].flat().map((g) => `--grep ${g}`), ...(flags.grepInvert === undefined ? [] : [`--grep-invert ${flags.grepInvert}`]), ...(only ? ["test.only("] : [])];
    // What was named: the kind words as they were typed, and the files.
    const named = [...Object.keys(KIND_WORDS).filter((word) => flags.kinds.includes(KIND_WORDS[word] as CaseType)), ...flags.files];
    const fails = flags.passWithNoTests !== true && (named.length > 0 || flags.tags.length > 0 || flags.group !== undefined || flags.grep !== undefined || flags.grepInvert !== undefined);
    say(`no test ran: ${files.length > 0 ? `no test of the ${files.length === 1 ? "file" : `${files.length} files`} matches ${narrowed.join(" and ") || "this run's projects"}` : named.length > 0 ? `no test file matches ${named.join(", ")}` : `there is no test file under ${posix(relative(cwd, testDir))}/ yet (omniqa write writes the planned cases)`}${fails ? " (a file or a pattern that was named and matched nothing fails the run; --pass-with-no-tests lets it pass)" : ""}`);
    if (fails) return 1;
  }
  return s.unexpected > 0 ? 1 : 0;
}
