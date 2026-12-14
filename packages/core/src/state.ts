import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChangeEvent, ChangeSet } from "./adapters.ts";
import { repoNameOf } from "./changelog.ts";

export const STATE_FILE = join(".omniqa", "state.json");

/** A change `omniqa serve` received that nothing has synced yet (its sync job failed; `omniqa sync` drains it). */
export interface PendingChange extends ChangeEvent {
  eventId: string;
  receivedAt: string;
}

export interface RunFailure {
  /** `<file> › <title>` */
  title: string;
  /** The first line of the first error. */
  error: string;
}

/** One `omniqa test` run as state.json remembers it, from the runner's JSON report. */
export interface RunSummary {
  at: string;
  /** The projects the run covered, from the report. */
  projects: string[];
  environment?: string;
  files: string[];
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  failures: RunFailure[];
  /** The fixture's `omniqa: healed …` and `re-verified …` lines. */
  heals: string[];
  /** The fixture's `omniqa: explored on production …` lines: each step the model explored or healed on a production-tier environment. Absent when none. */
  productionSteps?: string[];
  /** Every attempt of every test, from the fixture's per-test totals (older reports: its report lines); a pure replay is 0. */
  modelCalls?: number;
  /** `<file> › <title>` → its model calls, every attempt and project; tests that made none are left out. Absent when none did. */
  testCalls?: Record<string, number>;
  /** The tests that failed and then passed on a retry. Absent when none. */
  flakyTests?: string[];
  /** omniqa test --max-calls reached its limit: the tests it skipped at their next model call. Absent when it was not reached. */
  callLimit?: { max: number; notRun: string[] };
  durationMs: number;
  exitCode: number;
  /** The JSON report's path relative to the project, while it exists. */
  report?: string;
  /**
   * `<file> › <title>` → how the test ended in this run, every project taken together; `<file> › (load)` for a file that
   * did not load. A test the run filtered out is not in it. `recordRun` moves it into the state's `results`, where each
   * test's last outcome is kept once: a run in `lastRuns` never holds it, and carries `perTest` in its place.
   */
  outcomes?: Record<string, TestOutcome["result"]>;
  /** This run said what each of its tests did (`results` has it): its `files` say nothing about a test it does not name. */
  perTest?: true;
}

/** approved: the reviewer approved the scheme; draft: written, not approved (or a build stopped early); needsHuman: the review rounds ran out. */
export type SchemeState = "approved" | "draft" | "needsHuman";

/** Section sizes of the last knowledge build, for status and the agent's state summary. */
export interface KnowledgeCounts {
  docs?: number;
  pages?: number;
  requests?: number;
  endpoints?: number;
  handlers?: number;
  routes?: number;
  models?: number;
  xref?: number;
  parts?: number;
  connections?: number;
}

/** What ingest, crawl, index and the knowledge build last did. */
export interface KnowledgeState {
  lastIngest?: string;
  lastCrawl?: string;
  lastIndex?: string;
  repos?: string[];
  pages?: number;
  chunks?: number;
  /** The repo commits the knowledge describes, joined: `api f4d650d, web 9d7af12`; every knowledge file carries it in its stamp. */
  commit?: string;
  builtAt?: string;
  scheme?: SchemeState;
  /** Model calls of the last build, review rounds included. */
  modelCalls?: number;
  counts?: KnowledgeCounts;
  /** The names of the accounts the last build had to walk as. Absent after a build an older OmniQA made, until a planner round writes the list the plan was made with. */
  accounts?: string[];
}

/**
 * Where `omniqa init` stands: the next stage to run. `knowledge` builds the knowledge base, `tests` writes the plan's cases,
 * and at `done` nothing is left to run.
 */
export type OnboardingStage = "interview" | "plan" | "review" | "approval" | "keys" | "knowledge" | "tests" | "done";
export const ONBOARDING_STAGES: OnboardingStage[] = ["interview", "plan", "review", "approval", "keys", "knowledge", "tests", "done"];

export interface OnboardingState {
  stage: OnboardingStage;
  /** The interview's answers: names of env vars, never their values. */
  answers?: Record<string, unknown>;
  updatedAt: string;
}

/** What the last planning round left: the reviewer's verdict, and the approval once given. */
export interface PlanState {
  updatedAt: string;
  approvedAt?: string;
  verdict?: "approve" | "revise";
  rounds?: number;
  needsHuman?: boolean;
  feedback?: string;
  evidence?: string;
  modelCalls?: number;
  /** The names of the accounts the plan was made with, written when a planner round ends. Absent in a plan an older OmniQA made: it is taken to be made with the accounts the project has. */
  accounts?: string[];
  /** What the planner left out of the plan although the product has it or the user asked for it, a line each with why and what would allow it (`write_plan`'s leftOut). Absent where it left nothing out, and in a plan an older OmniQA made. */
  leftOut?: string[];
  /** What the last round with feedback did to the plan it revised: the ids of the cases it added and the titles of the ones it dropped, for the page the plan is approved on. Absent once the plan is approved, in a plan no such round made, and in one an older OmniQA made. */
  round?: { added: string[]; dropped: string[] };
}

/** What the test writer did over all its runs: cases written and left to a human, the model calls and the time it took. */
export interface TestsState {
  updatedAt: string;
  written: number;
  needsHuman: number;
  modelCalls: number;
  ms: number;
  /** Every first run of a draft (one per writer round) and the last result per case: the executor's first-run success rate. */
  firstRuns?: { passed: number; failed: number; byCase: Record<string, "passed" | "failed"> };
  /** Where the last writer run stopped early (the budget, a 402): the case is left planned with its draft removed. */
  lastStop?: { case: string; reason: string; at: string };
  /** The writer's last outcome per case id: a failed case's plan row only says planned, so the reason lives here (omniqa status lists them, the chat reads them). */
  cases?: Record<string, WriteOutcome>;
}

/** written: its file; needs a human: its file and the reviewer's feedback; failed: why the writer gave up. */
export interface WriteOutcome {
  status: "written" | "needs-human" | "failed";
  at: string;
  file?: string;
  reason?: string;
}

/** One `omniqa sync` as state.json remembers it: the change set, what it touched, what the knowledge update, the runs and the fixer did, and where it was persisted. */
export interface SyncSummary {
  at: string;
  host: ChangeSet["host"];
  repo: string;
  kind: ChangeSet["kind"];
  /** --suite: the run covered the environment's whole suite, not the impacted cases. */
  suite?: boolean;
  /** With suite: the --env environment the suite ran on. */
  environment?: string;
  before: string;
  after: string;
  title?: string;
  url?: string;
  files: number;
  commits: number;
  impact: { sections: number; routes: number; endpoints: number; cases: number; unmapped: number };
  /** maps: repo maps rewritten; pages: crawl pages re-crawled; scheme: what the analyst did. */
  knowledge: { maps: number; pages: number; scheme: "revised" | "unchanged" | "needsHuman" | "skipped" };
  tests: { ran: number; passed: number; healed: number; fixed: number; regressions: number; needsHuman: number; skipped: number; failed: number };
  /** Cases appended to the plan for the routes and endpoints the change added. */
  planned: number;
  modelCalls: number;
  /** Of modelCalls, the test runs' calls: counted, outside the budget. Absent in older summaries. */
  runCalls?: number;
  budget: number;
  /** The budget message when the sync stopped early. */
  stopped?: string;
  persisted: { kind: "commit" | "pull-request" | "nothing" | "off"; branch?: string; sha?: string; url?: string };
  /** The report's path relative to the project, while it exists. */
  report?: string;
}

/** What the changelog pipeline remembers: the last synced commit per repository, the last sync and poll times, the syncs. */
export interface ChangelogState {
  lastSeen: Record<string, string>;
  /** When each repository's entry of `lastSeen` was noted (ISO), by the same name. Absent in a state an earlier build wrote, and for an entry it noted: the times of the last sync and poll stand in. */
  seenAt?: Record<string, string>;
  lastSyncAt?: string;
  lastPollAt?: string;
  syncs: SyncSummary[];
  /** The pages (paths of the site) a sync could not crawl: the next one crawls them with its own. Absent when none is owed. */
  owedCrawl?: string[];
}

/** `.omniqa/state.json`: what the agent knows about this project between runs. */
export interface State {
  version: 1;
  pendingChanges: PendingChange[];
  lastRuns?: RunSummary[];
  /** `<file> › <title>` → the test's last outcome (`recordRun`). Absent in a state an earlier build wrote. */
  results?: Record<string, TestOutcome>;
  knowledge?: KnowledgeState;
  onboarding?: OnboardingState;
  plan?: PlanState;
  tests?: TestsState;
  changelog?: ChangelogState;
  [section: string]: unknown;
}

export const MAX_RUNS = 20;

/** How a test last ended, when and where: its own outcome, whatever the other tests of its file did in that run. */
export interface TestOutcome {
  result: "passed" | "failed" | "skipped";
  at: string;
  environment?: string;
}

export async function readState(dir: string): Promise<State> {
  let text: string;
  try {
    text = await readFile(join(dir, STATE_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, pendingChanges: [] };
    throw err;
  }
  let state: State;
  try {
    state = JSON.parse(text) as State;
  } catch (err) {
    // JSON's own error names a position and no file; every command reads the state, so every command would end on it.
    throw new Error(`${STATE_FILE} is not JSON (${(err as Error).message.split("\n")[0]}): a write of it was cut short, or it was edited by hand. Take the last good one from git (git checkout -- ${STATE_FILE}), or remove the file: OmniQA then starts from what the project's other files say.`, { cause: err });
  }
  state.pendingChanges ??= [];
  return state;
}

/**
 * Write a file whole: beside it first, then moved over it. Written in place a file is emptied before it is filled, and a
 * run stopped between the two leaves it cut short.
 */
export async function writeWhole(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  try {
    await writeFile(part, text);
    await rename(part, file);
  } catch (err) {
    await rm(part, { force: true });
    throw err;
  }
}

export async function writeState(dir: string, state: State): Promise<void> {
  await writeWhole(join(dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

/** Append a received change; a delivery id already recorded (a failed sync tried twice) is kept once. */
export async function recordPendingChange(dir: string, event: ChangeEvent, eventId: string, now = new Date()): Promise<State> {
  const state = await readState(dir);
  if (!state.pendingChanges.some((c) => c.eventId === eventId)) state.pendingChanges.push({ ...event, eventId, receivedAt: now.toISOString() });
  await writeState(dir, state);
  return state;
}

/** Drop a pending change once a sync handled it. */
export async function removePendingChange(dir: string, eventId: string): Promise<State> {
  const state = await readState(dir);
  state.pendingChanges = state.pendingChanges.filter((c) => c.eventId !== eventId);
  await writeState(dir, state);
  return state;
}

const changelogOf = (state: State): ChangelogState => (state.changelog ??= { lastSeen: {}, syncs: [] });

/** Note the last synced commit of a repository (by its short name: `o/r` → `r`), and when: the marker on the remote is compared with that time, repository by repository. */
function seeCommit(c: ChangelogState, repo: string, sha: string, now: Date): void {
  c.lastSeen[repoNameOf(repo)] = sha;
  (c.seenAt ??= {})[repoNameOf(repo)] = now.toISOString();
}

/** Append a sync (the oldest beyond MAX_RUNS fall off) and move the repository's last seen commit to its `after`; lastSeen is keyed by the repository's short name (`o/r` → `r`). */
export async function recordSync(dir: string, summary: SyncSummary, now = new Date()): Promise<State> {
  const state = await readState(dir);
  const c = changelogOf(state);
  c.syncs = [...c.syncs, summary].slice(-MAX_RUNS);
  // A sync its budget stopped did not reach its end: the next one starts where this one did, as the stop's own advice
  // (run it again with a higher budget) takes for granted.
  if (summary.stopped === undefined) seeCommit(c, summary.repo, summary.after, now);
  c.lastSyncAt = now.toISOString();
  await writeState(dir, state);
  return state;
}

/** Patch the last recorded sync (what the persistence found out after the summary was written). */
export async function updateSync(dir: string, patch: Partial<SyncSummary>): Promise<State> {
  const state = await readState(dir);
  const last = state.changelog?.syncs.at(-1);
  if (last !== undefined) Object.assign(last, patch);
  await writeState(dir, state);
  return state;
}

/** What a poll saw last: the branch head per repository (its short name) and when. */
export async function recordLastSeen(dir: string, repo: string, sha: string, now = new Date()): Promise<State> {
  const state = await readState(dir);
  const c = changelogOf(state);
  seeCommit(c, repo, sha, now);
  c.lastPollAt = now.toISOString();
  await writeState(dir, state);
  return state;
}

/** Note the pages a sync could not crawl, which the next one owes; with none, that nothing is owed any more. */
export async function recordOwedCrawl(dir: string, pages: string[]): Promise<State> {
  const state = await readState(dir);
  if (pages.length > 0) changelogOf(state).owedCrawl = pages;
  else if (state.changelog?.owedCrawl !== undefined) delete state.changelog.owedCrawl;
  else return state;
  await writeState(dir, state);
  return state;
}

/** Append a test run summary; the oldest beyond MAX_RUNS fall off. */
export async function recordRun(dir: string, run: RunSummary): Promise<State> {
  const state = await readState(dir);
  const { outcomes, ...kept } = run;
  state.lastRuns = [...(state.lastRuns ?? []), outcomes === undefined ? kept : { ...kept, perTest: true as const }].slice(-MAX_RUNS);
  if (outcomes !== undefined) {
    const results = { ...state.results };
    const now = (result: TestOutcome["result"]): TestOutcome => ({ result, at: run.at, ...(run.environment === undefined ? {} : { environment: run.environment }) });
    for (const [title, result] of Object.entries(outcomes)) {
      // A file that did not load ran none of its tests: the ones it was known to hold failed with it.
      if (title.endsWith(" › (load)")) for (const known of Object.keys(results)) if (known.startsWith(title.slice(0, -"(load)".length))) results[known] = now("failed");
      // A skip says the test did not run here (another tier's test, a call limit, a fixme): what it did when it last ran stays.
      // ponytail: a test skipped for good (test.skip) after it passed keeps that pass, with its date; drop the entry when a run skips it on the environment it passed on, if that misleads.
      if (!title.endsWith(" › (load)") && (result !== "skipped" || (results[title]?.result ?? "skipped") === "skipped")) results[title] = now(result);
    }
    state.results = results;
  }
  await writeState(dir, state);
  return state;
}

/** Move the onboarding to `stage`; the stored answers stay unless new ones are given. */
export async function recordOnboarding(dir: string, stage: OnboardingStage, answers?: Record<string, unknown>, now = new Date()): Promise<State> {
  const state = await readState(dir);
  const kept = answers ?? state.onboarding?.answers;
  state.onboarding = { stage, ...(kept === undefined ? {} : { answers: kept }), updatedAt: now.toISOString() };
  await writeState(dir, state);
  return state;
}

/** Replace the `plan` section: a new draft drops the approval of the old one. */
export async function recordPlan(dir: string, plan: Omit<PlanState, "updatedAt">, now = new Date()): Promise<State> {
  const state = await readState(dir);
  state.plan = { updatedAt: now.toISOString(), ...plan };
  await writeState(dir, state);
  return state;
}

/** Merge what ingest, crawl and index know into the `knowledge` section. */
export async function recordKnowledge(dir: string, patch: KnowledgeState): Promise<State> {
  const state = await readState(dir);
  state.knowledge = { ...state.knowledge, ...patch };
  await writeState(dir, state);
  return state;
}

const emptyTests = (): TestsState => ({ updatedAt: "", written: 0, needsHuman: 0, modelCalls: 0, ms: 0 });

/** Add a writer run's counts to the `tests` section, and keep a case's last outcome (`case`). */
export async function recordTests(dir: string, delta: Partial<Pick<TestsState, "written" | "needsHuman" | "modelCalls" | "ms">> & { case?: { id: string } & Omit<WriteOutcome, "at"> }, now = new Date()): Promise<State> {
  const state = await readState(dir);
  const t = state.tests ?? emptyTests();
  const { id, ...outcome } = delta.case ?? { id: undefined };
  state.tests = { ...t, updatedAt: now.toISOString(), written: t.written + (delta.written ?? 0), needsHuman: t.needsHuman + (delta.needsHuman ?? 0), modelCalls: t.modelCalls + (delta.modelCalls ?? 0), ms: t.ms + (delta.ms ?? 0), ...(id === undefined ? {} : { cases: { ...t.cases, [id]: { ...(outcome as Omit<WriteOutcome, "at">), at: now.toISOString() } } }) };
  await writeState(dir, state);
  return state;
}

/** Count a draft's first run and keep the case's last result. */
export async function recordFirstRun(dir: string, id: string, passed: boolean, now = new Date()): Promise<State> {
  const state = await readState(dir);
  const t = state.tests ?? emptyTests();
  const firstRuns = t.firstRuns ?? { passed: 0, failed: 0, byCase: {} };
  firstRuns[passed ? "passed" : "failed"]++;
  firstRuns.byCase[id] = passed ? "passed" : "failed";
  state.tests = { ...t, updatedAt: now.toISOString(), firstRuns };
  await writeState(dir, state);
  return state;
}

/** Note where a writer run stopped early and why. */
export async function recordStop(dir: string, id: string, reason: string, now = new Date()): Promise<State> {
  const state = await readState(dir);
  state.tests = { ...(state.tests ?? emptyTests()), updatedAt: now.toISOString(), lastStop: { case: id, reason, at: now.toISOString() } };
  await writeState(dir, state);
  return state;
}
