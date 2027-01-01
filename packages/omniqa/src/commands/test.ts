import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import { COVERAGE_FILE, fileTier, git, inCi, onPublicGitHub, loadConfig, loadProduct, planPath, README_FILE, readPlan, readState, recordRun, recordTests, redactor, secretValues, SCHEME_IMAGE, SCHEME_PAGE, selectEnvironment, TIERS, tierOf, UNTAGGED, writeCoverageFile, writePlan, type Environment, type RunSummary, type ScopeConfig, type Tier, productSecrets } from "@omniqa/core";
import { accountsOwed, addedLine } from "../accounts.ts";
import { failedSpecs, type ReportTest, type Suite } from "./generate.ts";
import { persistOutcome } from "./persist.ts";
import { stepNamed, stepSaid } from "../devices.ts";
import { hasKnowledge, indexProject } from "./reindex.ts";
import { healRequest, stepOf, type HealedTest } from "../heals.ts";
import { groupSlug, groupsPipeline, groupsPipelineFile, jobUrl, runRequest } from "../jobs.ts";
import { drawer, jobFolder, pageAddresses, readFilms, removeReport, REPORT_DIR, REPORT_ENTRY, writeReport } from "../report.ts";
import { parseRunFlags, runSuite, SUPPORTED as SUPPORTED_FLAGS, VALUED_FLAGS, type TestGroup } from "../runner.ts";
import { bad, bold, dim, good, key as pathPaint, section, todo, width, wrap } from "../ui.ts";
import { runVisual } from "../visual.ts";

export interface TestFlags {
  env?: string;
  heal: boolean;
  allowExplore?: string;
  /** --persist true, --no-persist false; unset means on in CI only. */
  persist?: boolean;
  /** --scheduled: persist through a pull request. */
  scheduled: boolean;
  /** --replay true (the cached mode), --no-replay false (agentic: every step through the models) for this run, its `noReplay` groups included; unset means product.yaml's `replay` and `noReplay`. */
  replay?: boolean;
  /** --max-calls: the run's model calls stop at this many; the tests that would make more are skipped at their next call and listed. */
  maxCalls?: number;
  /** --rerecord: the steps, by their numbers as a failure says them, that the run's one test plans and records anew with no reviewer asked; a step of a steps function by its function and its number there (`finishWizard:2`). */
  rerecord?: (number | string)[];
  /** `dev` or `prod` as a word, or --tier: the run is on the first environment of that tier unless --env names one of it, and takes that tier's tests (its folder, and the files outside both). */
  tier?: Tier;
  /** The word `visual`: the run takes the visual tests. */
  visual: boolean;
  /** Everything else: the runner's flags and the files. */
  rest: string[];
}

/** Where the fixture writes heal lines during a run that will persist them. */
export const HEAL_LOG = join("test-results", "omniqa-heals.log");
/** Where --max-calls counts the run's model calls across the test processes: the fixture appends a byte per call. */
export const CALLS_FILE = join("test-results", "omniqa-calls.log");
/** The JSON report of the last omniqa test run (Playwright's report shape, kept: state.json's run summary reads it; OMNIQA_JSON_OUTPUT_FILE overrides the path). */
export const RUN_REPORT = join("test-results", "omniqa-run.json");

export interface JsonReport extends Suite {
  stats: { duration: number; expected: number; unexpected: number; flaky: number; skipped: number };
}

/** Why a child command failed, from its stderr: the first thrown-error line (`ProductError: …`, `Error: …`), else the CLI's own last `omniqa …:` line, else the last line. */
export function reason(stderr: string, fallback: string): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  return lines.find((l) => /Error: /.test(l)) ?? lines.findLast((l) => /^omniqa[^:]*: /.test(l)) ?? lines.at(-1) ?? fallback;
}

const CALLS = /(\d+) model calls?/;
/** The skip the fixture gives a test once --max-calls is reached: `omniqa: the model call limit of 50 was reached (--max-calls)`. */
const LIMIT = /^omniqa: the model call limit of (\d+) was reached/;

/** A test's annotations per attempt; a report without them per attempt has the last attempt's on the test. */
function attempts(t: ReportTest): NonNullable<ReportTest["annotations"]>[] {
  const each = (t.results ?? []).flatMap((r) => (r.annotations === undefined ? [] : [r.annotations]));
  return each.length > 0 ? each : [t.annotations ?? []];
}

/** A test's model calls over every attempt: the fixture's `omniqa-calls` total of each (every role, failed steps included), else the calls its report lines name. */
export function testModelCalls(t: ReportTest): number {
  return attempts(t).reduce((n, annotations) => {
    const total = annotations.find((a) => a.type === "omniqa-calls");
    return n + (total !== undefined ? Number(total.description) : annotations.reduce((m, a) => m + Number(CALLS.exec(a.description ?? "")?.[1] ?? 0), 0));
  }, 0);
}

/**
 * The tests of a report that healed, for a person: each with its healed steps (a check verified again among them) by
 * number, the step's words in the test and the reviewer's reason. A step healed in two attempts on a device is the last
 * attempt's.
 */
export function healedTests(report: Suite): HealedTest[] {
  const out: HealedTest[] = [];
  const visit = (suite: Suite) => {
    for (const spec of suite.specs ?? []) {
      const steps = new Map<string, HealedTest["steps"][number]>();
      for (const t of spec.tests ?? []) {
        for (const a of attempts(t).flat()) {
          const line = (a.description ?? "").split("\n")[0] as string;
          const at = /^omniqa: (healed|re-verified) /.test(line) ? stepOf(line) : undefined;
          if (at === undefined) continue;
          // A check verified again says its evidence as it was and as it is, then the reason and what it cost.
          const why = /^evidence "(?:[^"\\]|\\.)*" -> "(?:[^"\\]|\\.)*" \((.*); [^;]*\)$/.exec(at.says)?.[1] ?? at.says;
          steps.set(`${t.projectName ?? ""} ${at.n}`, { n: at.n, words: at.words, why, ...(t.projectName === undefined ? {} : { project: t.projectName }) });
        }
      }
      if (steps.size > 0) out.push({ title: spec.title, steps: [...steps.values()] });
    }
    for (const child of suite.suites ?? []) visit(child);
  };
  visit(report);
  return out;
}

/** The run summary state.json keeps: counts from stats, files and projects from the specs, each failure's first error line, the fixture's heal lines, the steps it explored on production, the model calls per test and in all (every attempt), the flaky tests and what a --max-calls limit left unrun. */
export function summarizeRun(report: JsonReport, extra: { at: string; environment?: string; exitCode: number; report?: string }): RunSummary {
  const files = new Set<string>();
  const projects = new Set<string>();
  const heals: string[] = [];
  const productionSteps: string[] = [];
  const testCalls: Record<string, number> = {};
  const flakyTests = new Set<string>();
  const notRun = new Set<string>();
  // How each test ended, its projects taken together: failed if it failed on one, passed if it passed on one, else skipped.
  const outcomes: Record<string, "passed" | "failed" | "skipped"> = {};
  let limit = 0;
  let modelCalls = 0;
  const visit = (suite: Suite) => {
    for (const spec of suite.specs ?? []) {
      files.add(spec.file);
      // ponytail: a title's projects are summed into one line; key by project too if a run's projects ever need telling apart.
      const title = `${spec.file} › ${spec.title}`;
      for (const t of spec.tests ?? []) {
        if (t.projectName !== undefined) projects.add(t.projectName);
        for (const a of attempts(t).flat()) {
          const d = a.description ?? "";
          if (/^omniqa: (healed|re-verified) /.test(d)) heals.push(d);
          if (d.startsWith("omniqa: explored on production ")) productionSteps.push(d);
          const stopped = a.type === "skip" ? LIMIT.exec(d) : null;
          if (stopped !== null) {
            notRun.add(title);
            limit = Number(stopped[1]);
          }
        }
        const calls = testModelCalls(t);
        modelCalls += calls;
        if (calls > 0) testCalls[title] = (testCalls[title] ?? 0) + calls;
        if (t.status === "flaky") flakyTests.add(title);
        const outcome = t.status === "unexpected" ? "failed" : t.status === "skipped" ? "skipped" : "passed";
        if (outcome === "failed" || outcomes[title] === undefined || (outcome === "passed" && outcomes[title] === "skipped")) outcomes[title] = outcome;
      }
    }
    for (const child of suite.suites ?? []) visit(child);
  };
  visit(report);
  const failures = [...failedSpecs(report)].map(([key, error]) => ({ title: key.replace("\n", " › "), error }));
  // What the run lists as failed is failed, however its report words the test's status (a file that did not load among them).
  for (const f of failures) outcomes[f.title] = "failed";
  const s = report.stats;
  return {
    at: extra.at,
    projects: [...projects],
    ...(extra.environment === undefined ? {} : { environment: extra.environment }),
    files: [...files],
    passed: s.expected,
    failed: s.unexpected,
    flaky: s.flaky,
    skipped: s.skipped,
    failures,
    heals,
    ...(productionSteps.length === 0 ? {} : { productionSteps }),
    modelCalls,
    ...(Object.keys(testCalls).length === 0 ? {} : { testCalls }),
    ...(flakyTests.size === 0 ? {} : { flakyTests: [...flakyTests] }),
    ...(notRun.size === 0 ? {} : { callLimit: { max: limit, notRun: [...notRun] } }),
    outcomes,
    durationMs: Math.round(s.duration),
    // A run the call limit cut short did not test everything it was asked to: it is not a pass.
    exitCode: extra.exitCode === 0 && notRun.size > 0 ? 1 : extra.exitCode,
    ...(extra.report === undefined ? {} : { report: extra.report }),
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const counts = (run: RunSummary): string => `${run.passed} passed, ${run.failed} failed, ${run.flaky} flaky, ${run.skipped} skipped in ${Math.round(run.durationMs / 100) / 10} s`;

/** A run's time in the summary: `0.4 s`, `9 s`, `1 min 47 s`. */
const took = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 100) / 10} s` : `${Math.floor(Math.round(ms / 1000) / 60)} min ${Math.round(ms / 1000) % 60} s`);
/** The summary's label column: as wide as its longest label. */
const LABEL = "Model calls".length;

/**
 * What omniqa test prints after a run, as a block of labelled rows: each failed test with its reason, the flaky tests and
 * the cases the run found a person to have written (`byHand`, `writtenByHand`) and the tests a call limit stopped; then the counts, the time, the model calls in all and the steps the model explored on
 * production. The counts come last, where the eye lands; each test's own model calls are on its line above. `report` is the
 * last row: the entry page of the report a run with a failed test wrote, or why it wrote none.
 */
export function runLines(run: RunSummary, w = width(), report?: { page: string } | { none: string }, byHand: string[] = []): string[] {
  const row = (label: string, text: string, labelPaint = dim, textPaint = (t: string) => t): string[] => wrap(text, w - 2 - LABEL - 2).map((line, i) => `  ${labelPaint((i === 0 ? label : "").padEnd(LABEL))}  ${textPaint(line)}`);
  const lists = [
    ...run.failures.flatMap((f, i) => [...row(i === 0 ? "Failed" : "", f.title, bad), ...wrap(f.error, w - 2 - LABEL - 4).map((line) => `${" ".repeat(2 + LABEL + 4)}${bad(line)}`)]),
    ...(run.flakyTests ?? []).flatMap((title, i) => row(i === 0 ? "Flaky" : "", `${title} (passed on a retry)`, todo)),
    ...byHand.flatMap((id, i) => row(i === 0 ? "Written" : "", `${id}: its test is no test.fixme any more and passed, so the plan says written (it said needs-human)`, good)),
    ...(run.callLimit === undefined ? [] : [...row("Call limit", `the model call limit of ${run.callLimit.max} was reached (--max-calls); not run to the end:`, todo), ...run.callLimit.notRun.flatMap((title) => row("", title))]),
  ];
  const tests = [run.passed === 0 ? dim("0 passed") : bold(good(`${run.passed} passed`)), ...(run.failed === 0 ? [] : [bold(bad(`${run.failed} failed`))]), ...(run.flaky === 0 ? [] : [todo(`${run.flaky} flaky`)]), ...(run.skipped === 0 ? [] : [dim(`${run.skipped} skipped`)])];
  return [
    ...section("Summary", { width: w }),
    ...lists,
    ...(lists.length === 0 ? [] : [""]),
    `  ${dim("Tests".padEnd(LABEL))}  ${tests.join(dim(" · "))}`,
    ...row("Time", took(run.durationMs)),
    ...row("Model calls", String(run.modelCalls ?? 0)),
    ...(run.productionSteps === undefined ? [] : row("Explored", `${plural(run.productionSteps.length, "step")} on ${run.environment === undefined ? "" : `${run.environment}, `}a production-tier environment`)),
    ...(report === undefined ? [] : "page" in report ? row("Report", report.page, dim, pathPaint) : row("Report", report.none)),
  ];
}

/**
 * The cases a run shows a person to have written: a row of the plan that says `needs-human` whose test, titled `<id>: …`, is no
 * `test.fixme` any more and passed on every device it ran on (`outcomes`, the run's tests by `<file> › <title>`). The row says
 * `written` with the file the test is in now, and so does the state's last outcome of the case, which `omniqa status` lists;
 * the writer's own counts stay the writer's. Two cases a person had finished by hand passed on every run while the plan and
 * the status went on saying that they needed a human. Answers the ids it marked.
 * Not in CI: a job's checkout goes with the job, and a run there commits recordings and the coverage alone (the groups' jobs of
 * one run would each push the plan). The run on a person's machine marks the case, and the plan is theirs to commit with the test.
 */
export async function writtenByHand(cwd: string, testDir: string, outcomes: Record<string, "passed" | "failed" | "skipped">, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (inCi(env)) return [];
  const planFile = planPath(resolve(cwd, testDir));
  const plan = await readPlan(planFile);
  const marked: { id: string; file: string }[] = [];
  for (const c of plan?.suites.flatMap((suite) => suite.cases) ?? []) {
    if (c.status !== "needs-human") continue;
    const passed = Object.keys(outcomes).find((test) => outcomes[test] === "passed" && test.split(" › ").slice(1).some((title) => title.startsWith(`${c.id}: `)));
    if (passed === undefined) continue;
    c.status = "written";
    c.file = join(relative(cwd, resolve(cwd, testDir)), passed.split(" › ")[0] as string).split(sep).join("/");
    marked.push({ id: c.id, file: c.file });
  }
  if (plan === undefined || marked.length === 0) return [];
  await writePlan(planFile, plan);
  for (const { id, file } of marked) await recordTests(cwd, { case: { id, status: "written", file } });
  return marked.map(({ id }) => id);
}

// GitHub's workflow commands: the message keeps its newlines as %0A, a property its commas and colons too.
const command = (s: string): string => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const property = (s: string): string => command(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** One GitHub Actions error annotation per failed test, on its file (`fileOf` makes the report's file path repository-relative): the Checks tab and the pull request show them. */
export function annotations(run: RunSummary, fileOf: (file: string) => string): string[] {
  return run.failures.map((f) => {
    const [file, ...title] = f.title.split(" › ");
    return `::error file=${property(fileOf(file as string))},title=${property(title.join(" › "))}::${command(f.error)}`;
  });
}

/**
 * The job summary of a run in GitHub Actions, as Markdown: the counts, each failure with its reason, the flaky tests, a call
 * limit, the heals, what was persisted, and the report: its folder in the job's artifact, and each kind's page in one file,
 * an artifact of its own that opens in the browser.
 */
export function runReport(run: RunSummary, persisted?: string, report?: { page: string; oneFiles: string[] }): string {
  const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  return [
    `### omniqa test: ${counts(run)}`,
    "",
    ...(run.failures.length === 0 ? [] : ["| failed | why |", "|---|---|", ...run.failures.map((f) => `| ${cell(f.title)} | ${cell(f.error)} |`), ""]),
    ...(run.flakyTests === undefined ? [] : [`Flaky (passed on retry): ${run.flakyTests.join("; ")}`, ""]),
    ...(run.callLimit === undefined ? [] : [`The model call limit of ${run.callLimit.max} was reached (--max-calls); not run to the end: ${run.callLimit.notRun.join("; ")}`, ""]),
    ...(run.heals.length === 0 ? [] : ["Heals:", "", ...run.heals.map((h) => `- ${h}`), ""]),
    ...(persisted === undefined ? [] : [`Persisted: ${persisted}`, ""]),
    ...(report === undefined ? [] : [`Report: \`${report.page}\`, in the artifact of this run`, ""]),
    ...(report === undefined || report.oneFiles.length === 0 ? [] : [`Opens in the browser: ${report.oneFiles.map((name) => `\`${name}\``).join(", ")}, among the artifacts of this run`, ""]),
  ].join("\n");
}

const CONVERTED = /^omniqa: converted /;

/**
 * The fixture's heal log as a person reads it, and how many steps it says were converted from an earlier version's recording:
 * those lines, one a step, are said once with their number. A project's first run on this version converts every step it replays.
 */
export function healLines(log: string): { heals: string; converted: number } {
  const lines = log.trim().split("\n");
  const converted = lines.filter((line) => CONVERTED.test(line)).length;
  const said = converted === 0 ? [] : [`omniqa: converted ${plural(converted, "step")} of earlier recordings: each element was found once more by its recorded locators and is kept by what a user sees of it (its role, its words, where it stands), with no css path and no test id. No model was asked.`];
  return { heals: [...lines.filter((line) => !CONVERTED.test(line)), ...said].join("\n").trim(), converted };
}

/** The commit or pull request body of a persisting run: the counts and each failure with its reason first, then the fixture's heal lines; a first run without either says it recorded. */
export function runBody(run: RunSummary | undefined, heals: string): string {
  const lines = run === undefined ? [] : [`omniqa test: ${counts(run)}`, ...run.failures.map((f) => `failed: ${f.title}: ${f.error}`)];
  if (heals !== "") lines.push(...(lines.length === 0 ? [] : [""]), heals);
  return lines.length === 0 ? "first-run recordings" : lines.join("\n");
}

/** Read the JSON report the run left and append its summary to state.json; a missing report is reported, not fatal. */
async function recordRunSummary(cwd: string, env: NodeJS.ProcessEnv, envName: string | undefined, exitCode: number, reportFile: string): Promise<RunSummary | undefined> {
  let report: JsonReport;
  try {
    report = JSON.parse(await readFile(reportFile, "utf8")) as JsonReport;
  } catch (err) {
    process.stderr.write(`omniqa test: no run summary recorded: ${(err as Error).message}\n`);
    return undefined;
  }
  let environment: string | undefined;
  let redact = (text: string): string => text;
  try {
    const product = await loadProduct(cwd, env);
    redact = redactor([...secretValues(await loadConfig(cwd), env), ...productSecrets(product)]);
    environment = selectEnvironment(product, envName).name;
  } catch {
    environment = undefined;
  }
  const rel = relative(cwd, reportFile);
  const summary = summarizeRun(report, { at: new Date().toISOString(), environment, exitCode, report: rel.startsWith("..") ? reportFile : rel });
  // A test's own error (an API test's diff of what answered) quotes what the product sent: no account value or secret in
  // what is kept of it, which is state.json, an annotation, the job summary and a commit's or a pull request's text.
  summary.failures = summary.failures.map((f) => ({ ...f, error: redact(f.error) }));
  await recordRun(cwd, summary);
  return summary;
}

const VALUED: Record<string, "env" | "allowExplore"> = { "--env": "env", "--allow-explore": "allowExplore" };

/** Split omniqa's own flags from the runner's. */
export function parseTestArgs(args: string[]): TestFlags {
  const flags: TestFlags = { heal: false, scheduled: false, visual: false, rest: [] };
  // The tier, as a word (omniqa test prod) or by its flag: one a run.
  const tier = (value: Tier): void => {
    if (flags.tier !== undefined && flags.tier !== value) throw new Error("a run is on one tier: omniqa test dev, then omniqa test prod");
    flags.tier = value;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (flag === "--heal") {
      flags.heal = true;
    } else if (flag === "--persist" || flag === "--no-persist") {
      flags.persist = flag === "--persist";
    } else if (flag === "--replay" || flag === "--no-replay") {
      flags.replay = flag === "--replay";
    } else if (flag === "--scheduled") {
      flags.scheduled = true;
    } else if (flag in VALUED) {
      const value = inline ?? args[++i];
      if (value === undefined) throw new Error(`${flag} needs a value`);
      flags[VALUED[flag] as "env" | "allowExplore"] = value;
    } else if (flag === "--max-calls") {
      const value = inline ?? args[++i];
      if (value === undefined || !/^\d+$/.test(value)) throw new Error("--max-calls needs a whole number of model calls");
      flags.maxCalls = Number(value);
    } else if (flag === "--rerecord") {
      const value = inline ?? args[++i];
      if (value === undefined || !value.split(",").every((one) => stepNamed(one) !== undefined)) throw new Error("--rerecord needs the number of a step as a failure says it, as in --rerecord 15 (several: 15,17; a step of a steps function: finishWizard:2)");
      flags.rerecord = value.split(",").map((one) => stepNamed(one) as number | string);
    } else if (flag === "--tier") {
      const value = tierOf(inline ?? args[++i]);
      if (value === undefined) throw new Error(`--tier must be ${TIERS.join(" or ")}`);
      tier(value);
    } else if (arg === "dev" || arg === "prod") {
      tier(arg);
    } else if (arg === "visual") {
      flags.visual = true;
    } else if (flag === "--project") {
      // --project is passed inline so a file after it is never read as a project name.
      const value = inline ?? args[++i];
      if (value === undefined) throw new Error("--project needs a value");
      flags.rest.push(`--project=${value}`);
    } else {
      flags.rest.push(arg);
      // The value of a runner's flag goes with it: `--grep prod` names no tier.
      if (VALUED_FLAGS.has(flag) && inline === undefined && i + 1 < args.length) flags.rest.push(args[++i] as string);
    }
  }
  return flags;
}

/**
 * What a run takes: the runner's tests unless `visual` is the only kind it names (or, naming nothing, its project has neither
 * e2e nor api tests), and the visual tests where it names them or, naming nothing at all (no kind, file, tag, pattern, shard or
 * --list, --group or --groups), where its project has them. A flag the runner refuses takes the runner alone, which says why.
 */
export function runParts(flags: Pick<TestFlags, "visual" | "rest">, scope: ScopeConfig | undefined): { tests: boolean; visual: boolean } {
  let run: ReturnType<typeof parseRunFlags>;
  try {
    run = parseRunFlags(flags.rest);
  } catch {
    return { tests: true, visual: false };
  }
  const named = run.kinds.length + run.files.length + run.tags.length > 0;
  const plain = !named && !flags.visual && run.grep === undefined && run.grepInvert === undefined && run.shard === undefined && !run.list && run.group === undefined && run.groups !== true;
  return { tests: flags.visual ? named : !(plain && scope !== undefined && !scope.e2e && !scope.api), visual: flags.visual || (plain && scope?.visual === true) };
}

/** `<cwd>/.env`, the file `omniqa init` tells users to create. Empty when there is none. */
export function dotenv(cwd: string): Record<string, string | undefined> {
  try {
    return parseEnv(readFileSync(join(cwd, ".env"), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

/** The process environment for a run: .env, then the real environment, then the OMNIQA_* variables the runner reads. */
export function runEnv(cwd: string, flags: Pick<TestFlags, "env" | "heal" | "allowExplore" | "replay" | "rerecord">): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...dotenv(cwd), ...process.env };
  if (flags.env !== undefined) env.OMNIQA_ENV = flags.env;
  if (flags.heal) env.OMNIQA_HEAL = "1";
  if (flags.allowExplore !== undefined) env.OMNIQA_ALLOW_EXPLORE = flags.allowExplore;
  if (flags.replay !== undefined) env.OMNIQA_REPLAY = flags.replay ? "1" : "0";
  if (flags.rerecord !== undefined) env.OMNIQA_RERECORD = flags.rerecord.join(",");
  return env;
}

/** The selected environment's tier; dev when there is no product.yaml (the config bridge tolerates that too). A production tier persists through pull requests only. */
export async function environmentTier(cwd: string, env: NodeJS.ProcessEnv): Promise<Environment["tier"]> {
  try {
    return selectEnvironment(await loadProduct(cwd, env), env.OMNIQA_ENV).environment.tier;
  } catch {
    return "dev";
  }
}

/** The recordings among the files a persisting run changed (the rest: the refreshed coverage, README, its picture and the scheme page). */
const recordings = (files: string[]): number => files.filter((f) => f.includes("__recordings__/")).length;

/** What a run writes from the tests, their recordings and its results, by its path in the repository: the coverage, the README, its picture and the scheme page. */
const written = (path: string): boolean => path.endsWith(`/${COVERAGE_FILE}`) || path === README_FILE || path.endsWith(SCHEME_IMAGE) || path.endsWith(SCHEME_PAGE);

/**
 * After a persisting run that healed, recorded or converted a step: the changed recordings, and with them the refreshed coverage and README with its picture and the scheme page;
 * the run's outcome and the heal lines as the message, the failures counted in the title. A run that changed no recording commits nothing: the last results in
 * the coverage are the run's, not a change of the tests. The line says what happened, for the job summary.
 * A run of one group (`group`) names the group in its title. In CI each group has a job and the jobs push side by side, each with the
 * coverage as it knows it: one whose push the branch refuses because another's went first has its commit made again on that one, the
 * coverage written again there (`rewrite`), where it keeps the results the other job wrote into it (`shown`, core's coverage).
 * Where the branch takes no push, the groups' jobs of one CI run share a pull request (`runRequest`): the first to heal
 * opens it, and each other adds its commit and its rows.
 * A request's description says what was healed and why, a row a step (`healRequest`, from the run's report); the commit's
 * message keeps the run's own lines.
 */
async function persistHeals(cwd: string, env: NodeJS.ProcessEnv, scheduled: boolean, run?: RunSummary, group?: string, reportFile?: string): Promise<{ code: number; line?: string }> {
  let testDir: string;
  try {
    testDir = (await loadConfig(cwd)).testDir;
  } catch (err) {
    process.stderr.write(`omniqa persist: ${(err as Error).message}\n`);
    return { code: 1, line: (err as Error).message };
  }
  const { heals, converted } = healLines(await readFile(join(cwd, HEAL_LOG), "utf8").catch(() => ""));
  const healed = heals.split("\n").filter((l) => /^omniqa: (healed|re-verified) /.test(l)).length;
  const failed = run !== undefined && run.failed > 0 ? ` (${plural(run.failed, "failed test")})` : "";
  const shared = group === undefined ? undefined : runRequest(env, await environmentTier(cwd, env));
  const healedIn = reportFile === undefined ? [] : await readFile(reportFile, "utf8").then((text) => healedTests(JSON.parse(text) as JsonReport), () => []);
  const job = jobUrl(env);
  // ponytail: the tab's name by the CI the run is in; a run on a person's machine says GitLab's. The git host's own word if that reads wrong.
  const request = healedIn.length === 0 ? undefined : healRequest(healedIn, { ...(group === undefined ? {} : { group }), ...(job === undefined ? {} : { job }), tab: env.GITHUB_ACTIONS === "true" ? "Files changed" : "Changes" });
  const says = runBody(run, heals);
  const r = await persistOutcome({
    cwd,
    paths: [testDir, README_FILE, SCHEME_IMAGE, SCHEME_PAGE],
    only: (p) => p.includes("__recordings__/") || written(p),
    rewrite: { is: written, again: async () => void (await writeCoverageFile(cwd)) },
    needs: (p) => p.includes("__recordings__/"),
    title: (files) => `${healed > 0 ? `test: heal ${healed} step${healed === 1 ? "" : "s"}` : `test: ${converted > 0 ? "convert" : "record"} ${recordings(files)} recording${recordings(files) === 1 ? "" : "s"}`}${group === undefined ? "" : ` of ${group}`}${failed}`,
    body: says,
    ...(request === undefined ? {} : { prBody: request.body }),
    scheduled,
    env,
    // A group that only recorded adds what its run says, under its name as code.
    ...(shared === undefined ? {} : { shared: { ...shared, body: request?.add ?? ((earlier: string) => `${earlier}\n\n\`${group}\`: ${says}`) } }),
  });
  const line = r.result === undefined ? r.error : r.result.kind === "commit" ? `committed ${r.result.sha.slice(0, 7)} on ${r.result.branch}` : r.result.kind === "pull-request" ? `${r.result.added === true ? `added ${r.result.sha.slice(0, 7)} to` : "opened"} ${r.result.url} from ${r.result.branch} into ${r.result.base}` : "nothing to commit";
  return { code: r.code, ...(line === undefined ? {} : { line }) };
}

/**
 * The report of a run in which a test failed or passed only on a retry (report/): its pages from the JSON
 * report and the films the failed attempts wrote, the pictures drawn in the pinned Chrome where it is installed. In GitHub
 * Actions and in a GitLab job each kind's page is also written as one file, `<oneFile>-<kind>-report.html`, which the job
 * keeps (an artifact that opens in the browser on GitHub, a file among its artifacts on GitLab). Never the run's failure: a report that cannot be written is said in the
 * summary's row.
 */
export async function failureReport(cwd: string, env: NodeJS.ProcessEnv, summary: RunSummary, reportFile: string, filmDir: string, oneFile: string, group?: string): Promise<{ page: string; oneFiles: string[] } | { none: string }> {
  let draws: Awaited<ReturnType<typeof drawer>>;
  try {
    const films = await readFilms(filmDir);
    // The browser is started only where there is a picture to draw.
    draws = films.some((film) => film.frames.some((frame) => frame.picture !== undefined)) ? await drawer() : undefined;
    const config = await loadConfig(cwd);
    const name = await loadProduct(cwd, env).then((product) => product.name, () => undefined);
    const { oneFiles } = await writeReport(join(cwd, REPORT_DIR), {
      report: JSON.parse(await readFile(reportFile, "utf8")) as JsonReport,
      films,
      ...(name === undefined ? {} : { name }),
      ...(summary.environment === undefined ? {} : { environment: summary.environment }),
      at: new Date(summary.at),
      ms: summary.durationMs,
      testDir: config.testDir,
      ...(draws === undefined ? {} : { draw: draws.draw }),
      ...(env.GITHUB_ACTIONS === "true" || env.GITLAB_CI === "true" ? { oneFile, ...(group === undefined ? {} : { group: groupSlug(group) }) } : {}),
    });
    return { page: REPORT_ENTRY, oneFiles };
  } catch (err) {
    return { none: `not written: ${(err as Error).message.split("\n")[0]}` };
  } finally {
    await draws?.close().catch(() => undefined);
  }
}

/** A CI job of a public repository: its artifact, which carries the failure page, is anyone's to download, and a frame shows whatever the page showed. */
export const artifactsArePublic = (env: NodeJS.ProcessEnv): boolean => onPublicGitHub(env) || env.CI_PROJECT_VISIBILITY === "public";

/** Run the suite on the runner; the environment flags reach it through OMNIQA_* variables. Heals are persisted when --persist is given or the run is in CI. */
const USAGE = `omniqa test [dev|prod] [e2e|api|visual]... [@tag]... [files or directories] [options]

  The suite on OmniQA's runner, one process per test file, on the first dev-tier environment that explores unless a tier
  word or --env names another. A run takes the tests of its environment's tier (tests/dev or tests/prod) and the files
  outside both; a file named alone runs on its folder's tier. Each test prints under its file when it ends, with its time, its model calls and what changed
  its recording; then a summary: each failure with its reason, the flaky tests, what a call limit left unrun, the counts,
  the time and the model calls in all. A step whose recording no longer holds is planned again where the environment
  explores (a heal); the run refreshes tests/coverage.md and the README block, and persists them with the heals and the
  new recordings where persistence is on. With no kind, file or tag named, a project that has visual tests runs them after
  the others.

  dev, prod               The tier: its tests, on the first environment of that tier unless --env names one
                          (--tier dev|prod says the same)
  e2e, api                Only the tests of these kinds
  visual                  Every page of .omniqa/visual-pages.yaml captured on each web project and compared with its
                          baseline; a changed page fails, its report in .omniqa/visual/ (omniqa visual report opens it
                          with Accept)
  @name                   Only the tests tagged so; several: any of them. A folder called like a word is ./dev
  --group <name>          Only the tests of this group. A test's group is its first tag (untagged where it carries none), so a
                          test is in one group, and the groups' runs together are the suite's, each test once
  --groups                The groups of the run's tests and how many tests each has; nothing runs
  --env <name>            The environment to run on
  --replay, --no-replay   Cached (recordings alone) or agentic (every step through the models) for this run, on every
                          device and in every group; default: the environment's replay and noReplay in product.yaml,
                          cached where they do not say
  --heal                  Plan a step again when its recording no longer holds, also where the environment's explore is off
  --allow-explore <env>   Let the models plan steps on this environment for this run, whatever its explore says
  --rerecord <step>       Plan this step of the run's one test from its words and record what it did, with no reviewer
                          asked and also where explore is off (several: 15,17; a step of a steps function:
                          finishWizard:2). For a step that needs human review and did what its words say: its
                          failure prints the command
  --max-calls <n>         Stop the run's model calls at n: the tests that would make more are skipped and listed
  --persist, --no-persist Commit what the run healed and recorded, or not (default: in CI only)
  --scheduled             Persist through a pull request

  The runner's own: ${SUPPORTED_FLAGS}
  (--reporter list|line|dot|json, --shard i/n). A file or a directory narrows the run. A run in which a file, a
  word or a pattern that was named matched no test exits 1; --pass-with-no-tests lets it pass, as a CI job says
  whose tier may have no test yet.
`;

export async function runTests(args: string[], cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE);
    return 0;
  }
  let flags: TestFlags;
  try {
    flags = parseTestArgs(args);
  } catch (err) {
    process.stderr.write(`omniqa test: ${(err as Error).message}\n`);
    return 1;
  }
  // The run's environment: the one named (--env, else OMNIQA_ENV); else the first of the tier named; else, where every file
  // named sits in one tier's folder, the first of that tier; else the default. Its tier is the folder the run takes.
  const given = { ...dotenv(cwd), ...process.env };
  const product = await loadProduct(cwd, given).catch(() => undefined);
  const asked = flags.env ?? (given.OMNIQA_ENV || undefined);
  if (flags.tier === undefined && asked === undefined) {
    const testDir = resolve(cwd, await loadConfig(cwd).then((c) => c.testDir, () => "tests"));
    const named = ((): (Tier | undefined)[] => {
      try {
        return parseRunFlags(flags.rest).files.map((f) => resolve(cwd, f)).filter((p) => existsSync(p)).map((p) => fileTier(testDir, p));
      } catch {
        // A flag the runner refuses: it says so itself, below.
        return [];
      }
    })();
    if (named.length > 0 && named[0] !== undefined && named.every((t) => t === named[0])) flags.tier = named[0];
  }
  const said = asked === undefined ? undefined : product?.environments[asked]?.tier;
  if (flags.tier !== undefined && said !== undefined && said !== flags.tier) {
    process.stderr.write(`omniqa test: ${asked} is a ${said}-tier environment: omniqa test ${said} --env ${asked}, or omniqa test ${flags.tier}\n`);
    return 1;
  }
  if (flags.tier !== undefined && asked === undefined) {
    // A tier without --env runs on its first environment, under its own explore, mutations and deny switches.
    const found = product === undefined ? undefined : Object.entries(product.environments).find(([, e]) => e.tier === flags.tier)?.[0];
    if (found === undefined) {
      process.stderr.write(`omniqa test: no environment of tier ${flags.tier} in product.yaml\n`);
      return 1;
    }
    flags.env = found;
  }
  const parts = runParts(flags, await loadConfig(cwd).then((c) => c.scope, () => undefined));
  const env = runEnv(cwd, flags);
  const tests = parts.tests ? await runKinds(cwd, flags, env) : 0;
  // The visual tests after the others: their own lines, their own summary and report.
  const visual = parts.visual ? (await runVisual({ cwd, env, projects: parseRunFlags(flags.rest).projects })).code : 0;
  const code = tests !== 0 ? tests : visual;
  // A GitLab job that failed keeps the report among its artifacts: the run's last line is where the page in one file opens.
  if (code !== 0) for (const url of await pageAddresses(cwd, env)) process.stdout.write(`omniqa test: the report in one file: ${url}\n`);
  return code;
}

/**
 * In CI the groups a run listed (--groups) go where the host starts a job for each from: a line of JSON in the file a GitHub
 * step's outputs are read from (the matrix of the tier's e2e job), the pipeline of the groups' jobs in a GitLab job's
 * test-results (the artifact the tier's e2e job starts it from). A run without a test has the one group of the tests
 * without a tag: neither host starts jobs from an empty list, and that job passes with no test.
 */
async function handGroups(cwd: string, env: NodeJS.ProcessEnv, found: string[]): Promise<void> {
  const groups = found.length === 0 ? [UNTAGGED] : found;
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `groups=${JSON.stringify(groups.map((name) => ({ name, slug: groupSlug(name) })))}\n`);
  if (env.GITLAB_CI !== "true") return;
  const tier = await environmentTier(cwd, env);
  const file = join(cwd, groupsPipelineFile(tier));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, groupsPipeline(tier, ((await jobFolder(cwd, env)) ?? []).map((part) => `${part}/`).join(""), groups));
}

/** The runner's part of a run: the e2e and api tests, their summary, report, coverage and persistence. */
async function runKinds(cwd: string, flags: TestFlags, env: NodeJS.ProcessEnv): Promise<number> {
  if (hasKnowledge(cwd)) {
    const { chunks } = await indexProject(cwd);
    process.stderr.write(`omniqa test: indexed ${chunks} chunks of knowledge\n`);
  }
  const added = accountsOwed(cwd, await readState(cwd)).plan;
  if (added.length > 0) process.stderr.write(`omniqa test: ${addedLine(added)}: run omniqa init\n`);
  if (flags.allowExplore !== undefined) process.stderr.write(`omniqa test: exploration enabled on ${JSON.stringify(flags.allowExplore)} for this run (--allow-explore)\n`);
  if (flags.rerecord !== undefined) process.stderr.write(`omniqa test: step ${flags.rerecord.map(stepSaid).join(" and step ")} of the run's test is planned and recorded anew, with no reviewer asked (--rerecord)\n`);
  const persistOn = flags.persist ?? inCi(env);
  if (persistOn) {
    env.OMNIQA_HEAL_LOG = join(cwd, HEAL_LOG);
    await rm(env.OMNIQA_HEAL_LOG, { force: true });
  }
  if (flags.maxCalls !== undefined) {
    env.OMNIQA_MAX_CALLS = String(flags.maxCalls);
    env.OMNIQA_CALLS_FILE = join(cwd, CALLS_FILE);
    await rm(env.OMNIQA_CALLS_FILE, { force: true });
  }
  const reportFile = env.OMNIQA_JSON_OUTPUT_FILE ?? join(cwd, RUN_REPORT);
  env.OMNIQA_JSON_OUTPUT_FILE = reportFile;
  await rm(reportFile, { force: true });
  // The report on disk is always the last run's: an older one goes before the run, and a run in which nothing failed writes none.
  // A report/ that holds something else is the project's own, and stays.
  await removeReport(join(cwd, REPORT_DIR));
  // An attempt that fails writes its film here, and the report is drawn from the films. Not on a public repository's CI: the job's
  // artifact, which carries the report, is anyone's to download there, and a frame shows whatever the page showed.
  const anyones = artifactsArePublic(env);
  const filmDir = join(cwd, "test-results", `.film-${process.pid}`);
  if (!anyones) env.OMNIQA_FILM = filmDir;
  const listed: { groups?: TestGroup[] } = {};
  const ran = await runSuite(flags.rest, cwd, env, undefined, listed);
  // No report: the runner refused before anything ran (a flag, the config, the environment, a device name) and said why, or listed and ran nothing.
  if (!existsSync(reportFile)) {
    if (listed.groups !== undefined) await handGroups(cwd, env, listed.groups.map((g) => g.name));
    return ran;
  }
  // The run took one group's tests (--group): its page in one file and its commit are the group's.
  const { group } = parseRunFlags(flags.rest);
  const summary = await recordRunSummary(cwd, env, flags.env ?? env.OMNIQA_ENV, ran, reportFile);
  const report = summary === undefined || summary.failed + summary.flaky === 0 ? undefined : anyones ? { none: "not written on a public repository's CI, where a job's artifact is anyone's to download" } : await failureReport(cwd, env, summary, reportFile, filmDir, `omniqa-${await environmentTier(cwd, env)}`, group);
  await rm(filmDir, { recursive: true, force: true });
  // A case that needed a human and whose test passes now is written: said in the summary, and in the coverage written below.
  const byHand = summary?.outcomes === undefined ? [] : await loadConfig(cwd).then((c) => writtenByHand(cwd, c.testDir, summary.outcomes ?? {}, env)).catch((err: Error) => (process.stderr.write(`omniqa test: plan: ${err.message.split("\n")[0]}\n`), []));
  if (summary !== undefined) process.stdout.write(`${runLines(summary, undefined, report, byHand).join("\n")}\n`);
  // In GitHub Actions a failure is also an annotation on its test file, so the Checks tab and the pull request show it without the log.
  if (summary !== undefined && env.GITHUB_ACTIONS === "true") {
    const root = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => cwd);
    const testDir = await loadConfig(cwd).then((c) => c.testDir, () => "tests");
    for (const a of annotations(summary, (f) => relative(root, resolve(cwd, testDir, f)).split(sep).join("/"))) process.stdout.write(`${a}\n`);
  }
  // tests/coverage.md and the README block carry the last results and the tests on disk: a run, and a test edited by hand that CI runs, keep them current.
  await writeCoverageFile(cwd).catch((err: Error) => process.stderr.write(`omniqa test: coverage: ${err.message.split("\n")[0]}\n`));
  const code = summary?.exitCode ?? ran;
  const persisted = persistOn ? await persistHeals(cwd, env, flags.scheduled || (await environmentTier(cwd, env)) === "prod", summary, group, reportFile) : undefined;
  // The job summary GitHub Actions shows on the run's page: the outcome without opening the log.
  if (summary !== undefined && env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, runReport(summary, persisted?.line, report !== undefined && "page" in report ? report : undefined)).catch((err: Error) => process.stderr.write(`omniqa test: job summary: ${err.message.split("\n")[0]}\n`));
  return code !== 0 ? code : persisted?.code ?? 0;
}
