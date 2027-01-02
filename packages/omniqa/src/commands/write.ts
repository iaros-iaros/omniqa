import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { addUsage, budgeted, BudgetExceeded, CASE_TYPES, caseTier, COVERAGE_FILE, createModels, currentBranch, writeCoverageFile, inCi, loadConfig, loadProduct, openTranscript, PRODUCT_FILE, parseProposals, paymentRequired, planPath, providerStops, PRIORITIES, readPlan, README_FILE, readmeHasBlock, recordingPath, redactor, renderOutcome, RUNS_DIR, SCHEME_IMAGE, SCHEME_PAGE, secretValues, selectEnvironment, TIERS, tierOf, transcriptName, writePlan, ZERO_USAGE, type CaseType, type ModelError, type Priority, type ProposalOutcome, type PlanCase, type Tier, productSecrets, ACCEPTED_FILE, readAccepted, readState, recordOnboarding, recordTests, writeState } from "@omniqa/core";
import { authFile, createWriter, removeTest, ROUND_BUDGET, selectCases, setCaseStatus, suiteFile, unselected, WRITER_ROUNDS, writingEnvironment, type CaseFilter, type Selected, type Writer, type WriteResult } from "../writer.ts";
import { persistChanges, selectGitHost } from "./persist.ts";
import { hasKnowledge, indexProject } from "./reindex.ts";
import { runEnv } from "./test.ts";
import { caseProject } from "../devices.ts";
import { shareSteps } from "../shared-steps.ts";
import { stepsRecording } from "../steps.ts";
import { terminalSinks } from "../progress.ts";

/**
 * The default budget of a run expects the worst: every round of every selected case at its cap (ROUND_BUDGET). A written case costs
 * about 35 calls, so a run usually ends far below it, and no selection of cases is stopped by the default before each had its
 * rounds: --budget is for capping the spend lower, never needed to finish.
 * ponytail: a round's first runs and its reviewer's call come on top of its cap, so a run in which every round is at it could still
 * meet this budget at its very end. Count them in here if one ever does.
 */
export const writeBudget = (cases: number): number => ROUND_BUDGET * WRITER_ROUNDS * cases;

const USAGE = `omniqa write [--suite <slug>] [--case <id>] [--priority P0|P1|P2] [--tier dev|prod] [--type e2e|api] [--env <name>] [--project <name>] [--budget N] [--persist|--no-persist] [--dry-run]
omniqa write --selected [--env <name>] [--project <name>] [--budget N] [--dry-run]

  The test writer: for each planned case of tests/plan.md (a skipped case only when --case names it; by priority,
  dev cases before prod ones), the writer role with skills/write-tests.md reads the knowledge, walks the flow once in a
  browser session on the case's own tier (a prod case on a production environment that explores; the recording is
  kept), writes one test() into tests/<tier>/e2e/<suite>.e2e.ts with the tags of its row (an api case into
  tests/<tier>/api/<suite>.api.ts on the api fixture), runs it once, and the reviewer role with skills/review-tests.md judges
  it; up to three rounds, then the case is marked needs-human and its test wrapped in test.fixme with the feedback. A case
  whose writer ends without a test needs a human too, with no file, and is written again only when --case names it. Each
  written case updates tests/plan.md (status, file) and state.json. One model call budget covers the whole run.

  --suite <slug>, --case <id>[,<id>], --priority, --tier, --type   Which cases (default: every planned case; a case named by id whatever its status)
  --env <name>            The environment for the cases of its tier: the dev ones, or the prod ones where it explores
                          (default: each tier's first exploring environment)
  --project <name>        The omniqa.config.ts project for the session and the first run (default: the first one)
  --budget N              Model calls at most for this run. The default expects the worst, ${writeBudget(1)} calls for every selected case (${WRITER_ROUNDS} rounds,
                          each at its cap of ${ROUND_BUDGET}), so a run is not stopped by it; a lower N caps the spend, and the run stops cleanly
                          when it is reached; a round whose writer and session reach ${ROUND_BUDGET} calls ends its case (needs a human, with its last reviewed draft if it has one) and the run goes on
  --persist, --no-persist Commit the written tests, recordings and plan on the branch under test, or open a PR (default: on in CI)
  --dry-run               List the cases in writing order and stop
  --selected              The tests chosen on a pull request: the cases ticked under "Proposed tests" in the description of the
                          open pull request of the branch under test are written and committed on that branch, the unticked ones
                          are marked skipped, and the section then says what became of each. The job omniqa init writes runs
                          this when the last box is ticked (GitHub) or the manual job is played (GitLab); it needs the git
                          host's token. --env overrides the environment the section names
`;

export interface WriteCasesOptions {
  filter: CaseFilter;
  env?: string;
  project?: string;
  budget?: number;
  dryRun?: boolean;
  out: (line: string) => void;
  log: (line: string) => void;
  /** Progress lines (every kernel step, session line and first-run line); default: log. */
  progress?: (line: string) => void;
  /** The run is omniqa init's own tests stage, which ends that stage itself and says so in its own words. */
  stage?: boolean;
}

export interface WriteSummary {
  /** The output lines, for a commit body. */
  lines: string[];
  results: WriteResult[];
  modelCalls: number;
  by: WriteResult["by"];
  /** The budget message when the run stopped early, and the case it stopped at. */
  stopped?: string;
  stoppedAt?: string;
  /** The test files written or left as fixme, relative to the project. */
  files: string[];
  /** The other files the run wrote, relative to the project: what the steps that tests share changed (`shareSteps`), an older test and its recording, a steps file and its own. */
  also: string[];
  ms: number;
  /** A case was written on a production-tier environment: the run persists through a pull request. */
  production?: boolean;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const secs = (ms: number) => `${Math.round(ms / 100) / 10} s`;
const thousands = (n: number) => n.toLocaleString("en-US");
const unredacted = (line: string): string => line;

/** `the model provider at openrouter.ai answered HTTP 402 (payment required); top up its account, then run again: the finished cases are kept` */
export function paymentStop(err: ModelError): string {
  const url = /^(\S+) answered HTTP 402/.exec(err.message)?.[1];
  let host = "the model provider";
  try {
    if (url !== undefined) host = `the model provider at ${new URL(url).host}`;
  } catch {
    // the message did not start with a url
  }
  return `${host} answered HTTP 402 (payment required); top up its account, then run again: the finished cases are kept`;
}

/** `the model provider at openrouter.ai could not be reached in 3 tries (Connect Timeout Error (…)); check the connection, then run again: the finished cases are kept` */
export function unreachableStop(err: ModelError): string {
  const [, url, tries, reason] = /(\S+) could not be reached in (\d+ tr(?:y|ies)): (.*)$/.exec(err.message.split("\n")[0] as string) ?? [];
  const host = URL.parse(url ?? "")?.host;
  return `the model provider${host === undefined ? "" : ` at ${host}`} could not be reached${tries === undefined ? "" : ` in ${tries} (${reason})`}; check the connection, then run again: the finished cases are kept`;
}

/**
 * A case its owner accepted in tests/accepted-cases.yaml: what it would find is how the product is meant to work. It is
 * taken as it is: no test is written and nothing is asked of the product or of a model. A draft, an earlier test or a
 * `test.fixme` of it goes; its row in the plan is skipped.
 */
async function acceptCase(cwd: string, testDir: string, s: Selected, reason: string, out: (line: string) => void): Promise<WriteResult> {
  const started = Date.now();
  const id = s.case.id;
  const file = suiteFile(testDir, s.suite.slug, s.case.type, caseTier(s.case));
  const source = await readFile(file, "utf8").catch(() => undefined);
  const rest = source === undefined ? undefined : removeTest(source, id);
  const removed = source !== undefined && rest !== source;
  if (removed && rest === undefined) await rm(file, { force: true });
  else if (removed) await writeFile(file, rest as string);
  await setCaseStatus(planPath(testDir), id, "skipped");
  const state = await readState(cwd);
  if (state.tests?.cases?.[id] !== undefined) {
    delete state.tests.cases[id];
    await writeState(cwd, state);
  }
  out(`${id}: accepted as it is (${relative(cwd, join(testDir, ACCEPTED_FILE)).split(sep).join("/")}: ${reason}): no test is written`);
  return { id, status: "skipped", rounds: 0, calls: 0, by: { writer: 0, session: 0, run: 0, reviewer: 0 }, ms: Date.now() - started, ...(removed ? { removed: relative(cwd, file).split(sep).join("/") } : {}) };
}

/** The writer over the selected cases; `BudgetExceeded`, a provider's 402 or a provider that cannot be reached ends the run with `stopped` set, the finished cases kept. */
export async function writeCases(cwd: string, env: NodeJS.ProcessEnv, o: WriteCasesOptions): Promise<WriteSummary> {
  const started = Date.now();
  const lines: string[] = [];
  // The progress lines quote what the models said, and a verifier may quote a form field a failed login left filled: they pass the transcript's redactor.
  let redact = unredacted;
  const out = (line: string) => {
    const shown = redact(line);
    lines.push(shown);
    o.out(shown);
  };
  const log = (line: string) => o.log(redact(line));
  const progress = (line: string) => (o.progress ?? o.log)(redact(line));
  const config = await loadConfig(cwd);
  const product = await loadProduct(cwd, env);
  redact = redactor([...secretValues(config, env), ...productSecrets(product)]);
  const testDir = join(cwd, config.testDir);
  const plan = await readPlan(planPath(testDir));
  if (plan === undefined) throw new Error(`no plan at ${relative(cwd, planPath(testDir))}; run omniqa plan first`);
  const named = o.env === undefined ? undefined : selectEnvironment(product, o.env);
  if (named !== undefined && named.environment.tier === "prod" && !named.environment.explore) throw new Error(`explore is off for ${JSON.stringify(named.name)}: the writer walks and first-runs a case there; take explore: false out of it in ${PRODUCT_FILE}`);
  const configured = config.projects.map((p) => p.name);
  if (o.project !== undefined && !configured.includes(o.project)) throw new Error(`--project ${JSON.stringify(o.project)} is not a configured project (${configured.join(", ")})`);
  // The project a case is walked and first-run on: its own (caseProject), or the one --project names, which it must run on.
  const projectOf = (c: PlanCase): string => {
    const devices = c.devices ?? [];
    if (o.project !== undefined && devices.length > 0 && !devices.includes(o.project)) throw new Error(`${c.id} runs on ${devices.join(", ")}, not on ${o.project}: leave --project out to write it there, or turn ${o.project} on for it on the plan's page (omniqa plan review)`);
    const own = o.project ?? caseProject(config, c);
    if (own === undefined) throw new Error(`no project to write ${c.id} on: it runs on ${devices.join(", ")}, and omniqa.config.ts has ${configured.join(", ")}`);
    return own;
  };
  // A case named and not selected is an error, not a run of nothing that ends "written 0" and exit 0.
  const none = unselected(plan, o.filter);
  if (none !== undefined) throw new Error(none);
  const accepted = await readAccepted(testDir);
  const cases = selectCases(plan, o.filter).map((s) => {
    // A row of a plan from before a case ran on one tier: which of its two a test would be written for is not the writer's to pick.
    if (s.case.tiers.length > 1) throw new Error(`${s.case.id} names two tiers (${s.case.tiers.join(", ")}) and a case runs on one: give it one in ${relative(cwd, planPath(testDir))}, and the other tier a case of its own (omniqa plan add)`);
    const at = writingEnvironment(product, s.case, o.env);
    if (at === undefined) throw new Error(`no environment to write ${s.case.id} on: ${PRODUCT_FILE} has no ${caseTier(s.case)}-tier environment`);
    // A prod case is walked and first-run on prod: its test lives in the prod folder and runs there alone.
    if (at.environment.tier === "prod" && !at.environment.explore) throw new Error(`no environment to write ${s.case.id} on: ${at.name} says explore: false, and a prod case is walked and first-run on prod: take that line out of ${PRODUCT_FILE}`);
    const own = projectOf(s.case);
    // Its test is first-run on each web device its row names, its own first: it is written once it passed on all of them. --project names the one device to write it on.
    const also = o.project !== undefined ? [] : config.projects.filter((p) => p.name !== own && p.platform === undefined && (s.case.devices ?? []).includes(p.name)).map((p) => p.name);
    return { ...s, at, project: own, ...(also.length === 0 ? {} : { also }) };
  });
  const names = [...new Set(cases.map((s) => s.at.name))];
  const projects = [...new Set(cases.flatMap((s) => [s.project, ...(s.also ?? [])]))];
  const project = projects.join(", ") || (o.project ?? (configured[0] as string));
  const limit = o.budget ?? writeBudget(cases.length);
  out(`write: ${plural(cases.length, "case")} on ${names.join(" and ") || (named ?? selectEnvironment(product)).name} (${project}); budget ${limit} model calls`);
  const by = { writer: 0, session: 0, run: 0, reviewer: 0 };
  if (o.dryRun === true) {
    for (const s of cases) out(`  ${s.case.id} ${s.case.priority} ${s.case.tiers.join(", ")} ${s.case.type} → ${relative(cwd, suiteFile(testDir, s.suite.slug, s.case.type, caseTier(s.case)))}: ${s.case.title}${names.length > 1 || projects.length > 1 ? ` (on ${[...(names.length > 1 ? [s.at.name] : []), ...(projects.length > 1 ? [[s.project, ...(s.also ?? [])].join(" then ")] : [])].join(", ")})` : ""}`);
    out("dry run: nothing written");
    return { lines, results: [], modelCalls: 0, by, files: [], also: [], ms: Date.now() - started };
  }
  const budget = budgeted(createModels(config.models, { env }), limit);
  if (hasKnowledge(cwd)) await indexProject(cwd);
  const transcript = await openTranscript(join(cwd, RUNS_DIR), transcriptName("write"), { redact });
  // A writer is made when its first case comes up (the cases that run on dev come first).
  const writers = new Map<string, Writer>();
  let production = false;
  const results: WriteResult[] = [];
  const also: string[] = [];
  let stopped: string | undefined;
  let stoppedAt: string | undefined;
  try {
    for (const s of cases) {
      // The writer the case was given to: none where it was stopped before it had one.
      let writer: Writer | undefined;
      try {
        // What its owner accepted is taken as it is, whatever its kind: nothing is written, asked or reported.
        if (Object.hasOwn(accepted, s.case.id)) {
          results.push(await acceptCase(cwd, testDir, s, accepted[s.case.id] as string, out));
          continue;
        }
        production ||= s.at.environment.tier === "prod";
        // One writer per environment and project: its session is that project's browser.
        const key = `${s.at.name}\n${s.project}`;
        writer = writers.get(key);
        if (writer === undefined) writers.set(key, (writer = await createWriter({ cwd, env, config, product, envName: s.at.name, environment: s.at.environment, project: s.project, budget, transcript, out, log, progress })));
        const r = await writer.writeCase(s);
        results.push(r);
        if (r.status !== "written" || s.case.type !== "e2e") continue;
        // The steps its test shares with an approved one are a steps function from here on, which both call. A failure there is none
        // of the case: its test is approved and stays as it was written.
        const used = budget.used;
        const wrote = await shareSteps({ cwd, env, config, id: s.case.id, envName: s.at.name, environment: s.at.environment, models: budget.models, hide: redact, out, log, progress }).catch((err: Error) => {
          log(`${s.case.id}: the steps it shares with other tests were not looked for: ${err.message.split("\n")[0]}`);
          return [] as string[];
        });
        // The name of a new function is the case's call too.
        if (budget.used > used) {
          r.calls += budget.used - used;
          r.by.writer += budget.used - used;
          await recordTests(cwd, { modelCalls: budget.used - used });
        }
        if (wrote.length === 0) continue;
        also.push(...wrote);
        // A writer knows the project's steps functions as they were when it was made: the next case gets one that knows these.
        for (const made of writers.values()) await made.close();
        writers.clear();
      } catch (err) {
        if (err instanceof BudgetExceeded) stopped = err.message;
        else if (paymentRequired(err)) stopped = paymentStop(err);
        else if (providerStops(err)) stopped = unreachableStop(err);
        else throw err;
        stoppedAt = s.case.id;
        // A stopped case has no result: its writer says what it had spent by then, by who asked.
        const spent = writer?.spent();
        if (spent !== undefined) for (const k of Object.keys(by) as (keyof typeof by)[]) by[k] += spent[k];
        break;
      }
    }
  } finally {
    for (const writer of writers.values()) await writer.close();
  }
  for (const r of results) for (const k of Object.keys(by) as (keyof typeof by)[]) by[k] += r.by[k];
  // A stopped case's calls are in the budget but in no result: the budget's count is the truth.
  const unaccounted = budget.used - (by.writer + by.session + by.run + by.reviewer);
  by.writer += unaccounted;
  const count = (status: WriteResult["status"]) => results.filter((r) => r.status === status).length;
  const ms = Date.now() - started;
  // ponytail: the first runs' calls are made by the runner's test processes, which report their count and not their tokens: the tokens are the writer's, the session's and the reviewer's.
  const metered = Object.values(budget.usage).filter((u) => u !== undefined);
  const tokens = metered.reduce(addUsage, ZERO_USAGE);
  out(`written ${count("written")}, needs a human ${count("needs-human")}, failed ${count("failed")}${count("skipped") === 0 ? "" : `, skipped ${count("skipped")}`}${stoppedAt === undefined ? "" : `, stopped at ${stoppedAt}`}; ${plural(budget.used, "model call")} (writer ${by.writer}, sessions ${by.session}, first runs ${by.run}, reviewer ${by.reviewer}) in ${secs(ms)}${metered.length === 0 ? "" : `; tokens ${thousands(tokens.input)} in (${thousands(tokens.cacheRead)} read from cache), ${thousands(tokens.output)} out`}`);
  // A failed case's plan row only says planned: the reasons are in state.json, which omniqa status lists and the chat reads.
  const open = [count("needs-human") === 0 ? "" : `${count("needs-human")} need${count("needs-human") === 1 ? "s" : ""} a human`, count("failed") === 0 ? "" : `${count("failed")} failed`].filter((part) => part !== "");
  if (open.length > 0) out(`${open.join(", ")}: omniqa chat explains them (the reasons are in omniqa status, the whole run in ${relative(cwd, transcript.file).split(sep).join("/")})`);
  try {
    out(`coverage: ${(await writeCoverageFile(cwd)).line}`);
  } catch (err) {
    log(`coverage: ${(err as Error).message.split("\n")[0]}`);
  }
  // The tests stage of omniqa init is this command's work, and init's own lines name it for the rest (a case that failed, a
  // budget that stopped it). A run that leaves no planned case, with nothing failed and nothing stopped, ends that stage as
  // init's own would: omniqa add takes a finished setup only, and refused a project whose every case was written.
  if (o.stage !== true && stopped === undefined && count("failed") === 0 && (await readState(cwd)).onboarding?.stage === "tests" && selectCases((await readPlan(planPath(testDir))) ?? plan, {}).length === 0) {
    await recordOnboarding(cwd, "done");
    out("setup: finished (omniqa init stood at its tests stage, and no case is left planned)");
  }
  const files = [...new Set(results.map((r) => r.file).filter((f): f is string => f !== undefined))];
  return { lines, results, modelCalls: budget.used, by, ...(stopped === undefined ? {} : { stopped }), ...(stoppedAt === undefined ? {} : { stoppedAt }), files, also: [...new Set(also)], ms, ...(production ? { production } : {}) };
}

/** The subject of what a writer's run persists: the cases it wrote, and the ones their owner accepted and it left out. */
export const persistTitle = (done: string[], left: string[]): string => `test: ${[...(done.length === 0 ? [] : [`write ${plural(done.length, "case")} (${done.join(", ")})`]), ...(left.length === 0 ? [] : [`leave out ${plural(left.length, "accepted case")} (${left.join(", ")})`])].join("; ")}`;

/**
 * What a run of the writer commits: the tests, their recordings, the recordings of the steps files (a session that ran a steps
 * function first is what recorded it, and the test that calls it replays from there), what the steps that tests share changed
 * (`also`), the plan, the coverage, the saved sign-ins and, where the README has the block, the scheme.
 */
const writtenPaths = async (cwd: string, testDir: string, files: string[], also: string[]): Promise<string[]> => [...files, ...files.map((f) => recordingPath(testDir, join(cwd, f))), ...TIERS.map((tier) => dirname(stepsRecording(testDir, tier, "steps.ts"))), ...also, planPath(testDir), join(testDir, COVERAGE_FILE), ...TIERS.map((tier) => authFile(testDir, tier)), ...((await readmeHasBlock(cwd)) ? [join(cwd, README_FILE), join(cwd, SCHEME_IMAGE), join(cwd, SCHEME_PAGE)] : [])];

/**
 * `omniqa write --selected`: the choice made on the pull request of the branch under test. The unticked proposals become skipped
 * cases, the ticked ones that are still planned go to the writer as `omniqa write --case` sends them, everything lands in one
 * commit on that branch (also after a run on production: the branch is a pull request already), and the description's section
 * is replaced by what became of each case. Exit 0 once the description says so; 1 when the budget stopped the writer or a case failed.
 */
export async function writeSelected(cwd: string, env: NodeJS.ProcessEnv, o: Omit<WriteCasesOptions, "filter">): Promise<number> {
  const config = await loadConfig(cwd);
  const host = await selectGitHost(config, cwd, env);
  if (host === undefined) throw new Error("--selected needs a git host: the origin remote is neither GitHub nor GitLab; add gitHosts.github or gitHosts.gitlab to omniqa.config.ts");
  const branch = await currentBranch(cwd, env);
  if (branch === undefined) throw new Error("cannot tell the branch under test: HEAD is detached and no CI variable names it");
  const request = await host.findPullRequest({ repoDir: cwd, branch });
  if (request === undefined) throw new Error(`no open pull request from ${branch}`);
  const choice = parseProposals(request.body);
  if (choice === undefined || choice.done) {
    o.out("nothing to write: this pull request has no open proposals");
    return 0;
  }
  if (choice.submit === false) {
    o.out('nothing to write: tick "Write the selected tests"');
    return 0;
  }
  // A section without a case (its list was edited away): replaced, it would say the choice was made, of nothing.
  if (choice.ticked.length + choice.unticked.length === 0) {
    o.out("nothing to write: the section of this pull request lists no case");
    return 0;
  }
  const testDir = join(cwd, config.testDir);
  const planFile = planPath(testDir);
  const plan = await readPlan(planFile);
  if (plan === undefined) throw new Error(`no plan at ${relative(cwd, planFile)}; run omniqa plan first`);
  const byId = new Map(plan.suites.flatMap((s) => s.cases).map((c) => [c.id, c]));
  const outcomes = new Map<string, ProposalOutcome>();
  // the plan may have moved since the sync proposed: a case that is no planned one any more is reported, never rewritten
  const notPlanned = (id: string): ProposalOutcome => ({ id, outcome: "unchanged", reason: byId.has(id) ? `it is ${byId.get(id)?.status} in ${relative(cwd, planFile)}` : `${relative(cwd, planFile)} has no such case` });
  const declined: string[] = [];
  for (const id of choice.unticked) {
    const c = byId.get(id);
    if (c?.status === "planned") {
      c.status = "skipped";
      declined.push(id);
    }
    outcomes.set(id, c?.status === "skipped" ? { id, outcome: "declined" } : notPlanned(id));
  }
  const chosen = choice.ticked.filter((id) => byId.get(id)?.status === "planned");
  for (const id of choice.ticked) if (!chosen.includes(id)) outcomes.set(id, notPlanned(id));
  const envName = o.env ?? choice.env;
  o.out(`selected on ${request.url}: write ${chosen.join(", ") || "none"}; decline ${declined.join(", ") || "none"}`);
  if (o.dryRun === true) {
    o.out("dry run: nothing written");
    return 0;
  }
  if (declined.length > 0) await writePlan(planFile, plan);
  let summary: WriteSummary | undefined;
  if (chosen.length > 0) summary = await writeCases(cwd, env, { ...o, filter: { case: chosen.join(",") }, ...(envName === undefined ? {} : { env: envName }) });
  else await writeCoverageFile(cwd).catch((err: Error) => o.log(`coverage: ${err.message.split("\n")[0]}`));
  const product = await loadProduct(cwd, env);
  for (const id of chosen) {
    const r = summary?.results.find((x) => x.id === id);
    if (r === undefined) outcomes.set(id, { id, outcome: "not-written", reason: summary?.stopped ?? "the writer did not reach it" });
    else if (r.status === "written" && r.file !== undefined) outcomes.set(id, { id, outcome: "written", file: r.file, environment: writingEnvironment(product, byId.get(id) as { tiers: Tier[] }, envName)?.name ?? "the dev tier" });
    else if (r.status === "needs-human") outcomes.set(id, { id, outcome: "needs-human", reason: r.feedback ?? "" });
    else outcomes.set(id, { id, outcome: "not-written", reason: r.feedback ?? "the writer finished without a test" });
  }
  const written = (summary?.results ?? []).filter((r) => r.file !== undefined).map((r) => r.id);
  const code = await persistChanges({
    cwd,
    paths: await writtenPaths(cwd, testDir, summary?.files ?? [], summary?.also ?? []),
    // a run that wrote and declined nothing may still have refreshed the coverage or the README
    title: () => (written.length > 0 ? `test: write ${plural(written.length, "proposed case")} (${written.join(", ")})` : declined.length > 0 ? `plan: decline ${plural(declined.length, "proposed case")} (${declined.join(", ")})` : `test: ${plural(chosen.length, "proposed case")} not written (${chosen.join(", ")})`),
    body: [...(summary?.lines ?? []), ...(declined.length === 0 ? [] : [`declined on ${request.url}: ${declined.join(", ")}`])].join("\n"),
    // Never a second pull request, whatever the tier: the branch under test is one already
    scheduled: false,
    env,
  });
  if (code !== 0) return code;
  const order = [...byId.keys()];
  const at = (id: string) => (order.includes(id) ? order.indexOf(id) : Infinity);
  await host.updatePullRequest({ url: request.url, body: renderOutcome(request.body, [...outcomes.values()].toSorted((a, b) => at(a.id) - at(b.id))) });
  o.out(`${request.url} says what became of each case`);
  if (summary?.stopped !== undefined) {
    o.out(`stopped: ${summary.stopped}`);
    return 1;
  }
  // The description says which case was not written and why; the run that could not write it is not a green one.
  return summary?.results.some((r) => r.status === "failed") === true ? 1 : 0;
}

const OPTIONS = {
  suite: { type: "string" },
  case: { type: "string" },
  priority: { type: "string" },
  tier: { type: "string" },
  type: { type: "string" },
  env: { type: "string" },
  project: { type: "string" },
  budget: { type: "string" },
  persist: { type: "boolean" },
  "no-persist": { type: "boolean" },
  "dry-run": { type: "boolean" },
  selected: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

/** `omniqa write` */
export async function write(args: string[], cwd: string): Promise<number> {
  let values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];
  try {
    values = parseArgs({ args, strict: true, options: OPTIONS }).values;
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  if (values.selected === true) {
    const clash = (["case", "suite", "priority", "tier", "type", "no-persist"] as const).find((k) => values[k] !== undefined);
    if (clash !== undefined) {
      stderr.write(`omniqa write: --selected takes the cases from the pull request and commits on its branch; drop --${clash}\n`);
      return 1;
    }
  }
  const filter: CaseFilter = {};
  if (values.suite !== undefined) filter.suite = values.suite;
  if (values.case !== undefined) filter.case = values.case;
  if (values.priority !== undefined) {
    if (!PRIORITIES.includes(values.priority as Priority)) {
      stderr.write(`omniqa write: --priority must be one of ${PRIORITIES.join(", ")}\n`);
      return 1;
    }
    filter.priority = values.priority as Priority;
  }
  if (values.tier !== undefined) {
    const tier = tierOf(values.tier);
    if (tier === undefined) {
      stderr.write(`omniqa write: --tier must be ${TIERS.join(" or ")}\n`);
      return 1;
    }
    filter.tier = tier;
  }
  if (values.type !== undefined) {
    if (!CASE_TYPES.includes(values.type as CaseType)) {
      stderr.write(`omniqa write: --type must be ${CASE_TYPES.slice(0, -1).join(", ")} or ${CASE_TYPES.at(-1)}\n`);
      return 1;
    }
    filter.type = values.type as CaseType;
  }
  const budget = values.budget === undefined ? undefined : Number(values.budget);
  if (budget !== undefined && (!Number.isInteger(budget) || budget < 1)) {
    stderr.write("omniqa write: --budget must be a positive integer\n");
    return 1;
  }
  const env = runEnv(cwd, { heal: false });
  const sinks = terminalSinks("omniqa write: ");
  try {
    const options = { ...(values.env === undefined ? {} : { env: values.env }), ...(values.project === undefined ? {} : { project: values.project }), ...(budget === undefined ? {} : { budget }), ...(values["dry-run"] === true ? { dryRun: true } : {}), out: sinks.out, log: sinks.log, progress: sinks.progress };
    if (values.selected === true) return await writeSelected(cwd, env, options);
    const summary = await writeCases(cwd, env, { filter, ...options });
    sinks.done();
    if (summary.stopped !== undefined) {
      stdout.write(`omniqa write: stopped: ${summary.stopped}\n`);
      return 1;
    }
    // A case the writer could not write is a run that did not do its work: what was written is kept (and persisted), and the run ends red.
    const failed = summary.results.some((r) => r.status === "failed") ? 1 : 0;
    const persistOn = values.persist === true || (values["no-persist"] !== true && inCi(env));
    // A case left out (its owner accepted it) changed the plan's row and took its draft or its earlier test out of a file:
    // a run that did nothing else has that to persist, or in CI the row and the test.fixme stay in git as they were.
    const left = summary.results.filter((r) => r.status === "skipped" && r.removed !== undefined);
    const touched = [...new Set([...summary.files, ...left.map((r) => r.removed as string)])];
    if (!persistOn || touched.length === 0) return failed;
    const config = await loadConfig(cwd);
    const testDir = join(cwd, config.testDir);
    const done = summary.results.filter((r) => r.file !== undefined).map((r) => r.id);
    // A case written on a production-tier environment reaches git through a pull request; the dev tier's are a commit on the branch under test (a pull request on a protected branch).
    const persisted = await persistChanges({
      cwd,
      paths: await writtenPaths(cwd, testDir, touched, summary.also),
      title: () => persistTitle(done, left.map((r) => r.id)),
      body: summary.lines.join("\n"),
      scheduled: summary.production === true,
      env,
    });
    return persisted !== 0 ? persisted : failed;
  } catch (err) {
    stderr.write(`omniqa write: ${(err as Error).message.split("\n")[0]}\n`);
    return 1;
  } finally {
    sinks.done();
  }
}
