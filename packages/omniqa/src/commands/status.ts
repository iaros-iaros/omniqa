import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { collectCoverage, describeProject, INDEX_FILE, KNOWLEDGE_DIR, loadConfig, loadProduct, openIndex, planPath, readPlan, readState, RECORDINGS_DIR, SPEC_FILE, recordingPath, renderCoverageCounts, replayWords, renderPlanSummary, summarizePlan, TIERS, type CoverageCounts, type Environment, type KnowledgeState, type PendingChange, type Plan, type PlanState, type PlanSummary, type Recording, type RunSummary, type SyncSummary, type TestsState, type Tier } from "@omniqa/core";
import { accountsOwed, addedLine } from "../accounts.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa status [--json]

  The project at a glance: environments with their tiers, projects, every test file with its titles and recorded steps,
  the knowledge base and its index, the last test runs and the product changes received but not yet synced.
`;

export interface TestFileStatus {
  /** Relative to the project. */
  file: string;
  titles: string[];
  /** Step entries in the file's recording sidecar, across its tests. */
  recordedSteps: number;
}

export interface TierProgress {
  /** Cases with the tier, skipped ones aside. */
  cases: number;
  written: number;
}

/** What the writer did on one suite: written, skipped and needs-human cases, and the written ones per tier. */
export interface SuiteProgress {
  slug: string;
  cases: number;
  written: number;
  skipped: number;
  needsHuman: number;
  byTier: Record<Tier, TierProgress>;
}

const zeroTiers = (): Record<Tier, TierProgress> => Object.fromEntries(TIERS.map((t) => [t, { cases: 0, written: 0 }])) as Record<Tier, TierProgress>;

/** The writer's progress per suite and per tier, for the status lines and the JSON. */
export function planProgress(plan: Plan): { suites: SuiteProgress[]; tiers: Record<Tier, TierProgress> } {
  const tiers = zeroTiers();
  const suites = plan.suites.map((s) => {
    const p: SuiteProgress = { slug: s.slug, cases: s.cases.length, written: 0, skipped: 0, needsHuman: 0, byTier: zeroTiers() };
    for (const c of s.cases) {
      if (c.status === "skipped") {
        p.skipped++;
        continue;
      }
      if (c.status === "needs-human") p.needsHuman++;
      const written = c.status === "written";
      if (written) p.written++;
      for (const t of c.tiers) {
        p.byTier[t].cases++;
        tiers[t].cases++;
        if (written) {
          p.byTier[t].written++;
          tiers[t].written++;
        }
      }
    }
    return p;
  });
  return { suites, tiers };
}

export interface StatusReport {
  product?: { name: string; environments: { name: string; url: string; tier: string; explore: boolean; replay: Environment["replay"]; noReplay: string[]; mutations: boolean }[] };
  /** Why product.yaml did not load, when it did not. */
  productError?: string;
  /** The accounts added since the plan was made, by name: omniqa init plans and walks for them. Absent when there is none. */
  addedAccounts?: string[];
  projects: string[];
  testDir: string;
  /** Test files grouped by their directory under testDir ("." for the root). */
  suites: { dir: string; files: TestFileStatus[] }[];
  knowledge: { present: boolean; repos: string[]; pages: number; memories: string[]; indexed: boolean; chunks?: number; state: KnowledgeState };
  /** tests/plan.md when it exists: its counts, the writer's progress per suite and tier, and what state.json knows about its review and approval. */
  plan?: { file: string; summary: PlanSummary; line: string; suites: SuiteProgress[]; tiers: Record<Tier, TierProgress>; state?: PlanState };
  /** Why the plan did not parse, when it did not. */
  planError?: string;
  lastRuns: RunSummary[];
  /** The last `omniqa sync`, when one ran. */
  lastSync?: SyncSummary;
  /** The coverage line (tests on disk against the plan cases, the last results, the uncovered items) and its counts; the line names the error when the collection failed. */
  coverage?: { line: string; counts?: CoverageCounts };
  pendingChanges: PendingChange[];
  /** What the writer did over its runs, with the first-run success rate (passed over every first run) when there was one. */
  tests?: TestsState & { firstRunRate?: number };
}

/** `test("…")`, `test.only('…')`, `test.skip(\`…\`)`; `test.describe(` is not a title. */
export const TITLE = /\btest(?:\.(?:only|skip|fixme|fail))?\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;

const names = async (dir: string, ext = ".md"): Promise<string[]> => (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.name.endsWith(ext) || e.isDirectory()).map((e) => (e.isDirectory() ? e.name : e.name.slice(0, -ext.length))).toSorted();

export async function collectStatus(cwd: string, env: NodeJS.ProcessEnv): Promise<StatusReport> {
  const config = await loadConfig(cwd);
  let product: StatusReport["product"];
  let productError: string | undefined;
  try {
    const p = await loadProduct(cwd, env);
    product = { name: p.name, environments: Object.entries(p.environments).map(([name, e]) => ({ name, url: e.url, tier: e.tier, explore: e.explore, replay: e.replay, noReplay: e.noReplay, mutations: e.mutations })) };
  } catch (err) {
    productError = (err as Error).message;
  }
  const testDir = join(cwd, config.testDir);
  const entries = await readdir(testDir, { recursive: true, withFileTypes: true }).catch(() => []);
  const files = entries.filter((e) => e.isFile() && SPEC_FILE.test(e.name) && !e.parentPath.split("/").some((d) => d === RECORDINGS_DIR || d === "node_modules")).map((e) => join(e.parentPath, e.name)).toSorted();
  const byDir = new Map<string, TestFileStatus[]>();
  for (const file of files) {
    const titles = [...(await readFile(file, "utf8")).matchAll(TITLE)].map((m) => m[2] as string);
    const recording = JSON.parse(await readFile(recordingPath(testDir, file), "utf8").catch(() => "{}")) as Recording;
    const recordedSteps = Object.values(recording).reduce((n, steps) => n + Object.keys(steps).length, 0);
    const dir = relative(testDir, dirname(file)) || ".";
    byDir.set(dir, [...(byDir.get(dir) ?? []), { file: relative(cwd, file), titles, recordedSteps }]);
  }
  const knowledgeDir = join(cwd, KNOWLEDGE_DIR);
  const pages = (await readdir(join(knowledgeDir, "crawl")).catch(() => [])).filter((f) => f.endsWith(".md") && f !== "index.md" && f !== "changed-pages.md").length;
  const indexFile = join(cwd, INDEX_FILE);
  let chunks: number | undefined;
  if (existsSync(indexFile)) {
    const index = openIndex(indexFile);
    try {
      chunks = index.count();
    } finally {
      index.close();
    }
  }
  const state = await readState(cwd);
  const planFile = planPath(testDir);
  let plan: StatusReport["plan"];
  let planError: string | undefined;
  let parsed: Plan | undefined;
  try {
    parsed = await readPlan(planFile);
    if (parsed !== undefined) plan = { file: relative(cwd, planFile), summary: summarizePlan(parsed), line: `${renderPlanSummary(parsed)}; ${planStateText(state.plan)}`, ...planProgress(parsed), ...(state.plan === undefined ? {} : { state: state.plan }) };
  } catch (err) {
    planError = (err as Error).message;
  }
  let coverage: StatusReport["coverage"];
  try {
    const c = await collectCoverage({ cwd, testDir, knowledgeDir, ...(parsed === undefined ? {} : { plan: parsed }), state });
    coverage = { line: renderCoverageCounts(c), counts: c.counts };
  } catch (err) {
    coverage = { line: `not available: ${(err as Error).message.split("\n")[0]}` };
  }
  const addedAccounts = accountsOwed(cwd, state).plan;
  return {
    coverage,
    ...(addedAccounts.length === 0 ? {} : { addedAccounts }),
    ...(product === undefined ? {} : { product }),
    ...(productError === undefined ? {} : { productError }),
    ...(plan === undefined ? {} : { plan }),
    ...(planError === undefined ? {} : { planError }),
    projects: config.projects.map(describeProject),
    testDir: config.testDir,
    suites: [...byDir].map(([dir, list]) => ({ dir, files: list })),
    knowledge: { present: existsSync(knowledgeDir), repos: await names(join(knowledgeDir, "repos")), pages, memories: await names(join(knowledgeDir, "memory")), indexed: chunks !== undefined, ...(chunks === undefined ? {} : { chunks }), state: state.knowledge ?? {} },
    lastRuns: state.lastRuns ?? [],
    ...(state.changelog?.syncs.at(-1) === undefined ? {} : { lastSync: state.changelog.syncs.at(-1) }),
    pendingChanges: state.pendingChanges,
    ...(state.tests === undefined ? {} : { tests: withFirstRunRate(state.tests) }),
  };
}

function withFirstRunRate(t: TestsState): StatusReport["tests"] {
  const n = t.firstRuns === undefined ? 0 : t.firstRuns.passed + t.firstRuns.failed;
  return { ...t, ...(n === 0 ? {} : { firstRunRate: (t.firstRuns as NonNullable<TestsState["firstRuns"]>).passed / n }) };
}

export const NO_WRITER = "none yet (run omniqa write)";

/**
 * `2 written, 1 needs a human; first runs 2 of 3 passed (67%); 80 model calls; last stop: home-3 (model call budget of 3 reached …)`, then one
 * indented line per case that needs a human or failed, with its reason: what the chat reads to explain them.
 */
export function writerLine(t: StatusReport["tests"]): string {
  if (t === undefined) return NO_WRITER;
  const f = t.firstRuns;
  const n = f === undefined ? 0 : f.passed + f.failed;
  const counts = [
    `${t.written} written, ${t.needsHuman} need${t.needsHuman === 1 ? "s" : ""} a human`,
    n === 0 ? "no first run yet" : `first runs ${(f as NonNullable<typeof f>).passed} of ${n} passed (${Math.round(((f as NonNullable<typeof f>).passed / n) * 100)}%)`,
    plural(t.modelCalls, "model call"),
    ...(t.lastStop === undefined ? [] : [`last stop: ${t.lastStop.case} (${t.lastStop.reason})`]),
  ].join("; ");
  const cases = Object.entries(t.cases ?? {}).filter(([, c]) => c.status !== "written");
  return [counts, ...cases.map(([id, c]) => `  ${c.status === "failed" ? "failed" : "needs a human"}: ${id}: ${c.reason ?? ""}${c.file === undefined ? "" : ` (${c.file})`}`)].join("\n");
}

/** `2026-10-22T12:00:00.000Z manual on web (abc1234..def5678): impact 1 section, …; knowledge 1 map, 0 pages, scheme unchanged; tests ran 1: …; skipped 0, planned 0; 2 model calls of 150; committed abc1234 on main` */
export function persistedText(p: SyncSummary["persisted"]): string {
  return p.kind === "commit" ? `committed ${(p.sha ?? "").slice(0, 7)} on ${p.branch ?? "?"}` : p.kind === "pull-request" ? `pull request ${p.url ?? "?"} from ${p.branch ?? "?"}` : p.kind === "nothing" ? "nothing to persist" : "not persisted";
}

export function syncLine(s: SyncSummary, withPersisted = true): string {
  const t = s.tests;
  const persisted = persistedText(s.persisted);
  return [
    `${s.at} ${s.kind} on ${s.repo} (${s.before.slice(0, 7)}..${s.after.slice(0, 7)}): ${s.suite === true ? `suite on ${s.environment ?? "?"}; ` : ""}impact ${plural(s.impact.sections, "section")}, ${plural(s.impact.routes, "route")}, ${plural(s.impact.endpoints, "endpoint")}, ${plural(s.impact.cases, "case")}, ${s.impact.unmapped} unmapped`,
    `knowledge ${plural(s.knowledge.maps, "map")}, ${plural(s.knowledge.pages, "page")}, scheme ${s.knowledge.scheme}`,
    `tests ran ${t.ran}: passed ${t.passed}, healed ${t.healed}, fixed ${t.fixed}, regressions ${t.regressions}, needs a human ${t.needsHuman}, failed ${t.failed}; skipped ${t.skipped}, planned ${s.planned}`,
    `${plural(s.modelCalls - (s.runCalls ?? 0), "model call")} of ${s.budget}${s.runCalls === undefined ? "" : `, ${plural(s.runCalls, "model call")} in the test runs`}`,
    ...(s.stopped === undefined ? [] : [`stopped: ${s.stopped}`]),
    ...(withPersisted ? [persisted] : []),
  ].join("; ");
}

export const NO_SYNC = "none yet (run omniqa sync)";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

const SCHEME_WORDS: Record<string, string> = { approved: "approved", draft: "draft", needsHuman: "needs a human" };

/** `approved (knowledge commit shop-web abc1234, built 2026-10-17T18:00:00.000Z)`: the scheme's state line for the QA agent and the MCP tool. */
export function schemeStateText(k: KnowledgeState): string {
  return `${SCHEME_WORDS[k.scheme ?? "draft"] ?? k.scheme} (knowledge commit ${k.commit ?? "none"}, built ${k.builtAt ?? "never"})`;
}

/** The knowledge version for the status line: the commit, the scheme state with its sizes, the section counts, the model calls. */
export function knowledgeVersionText(k: KnowledgeState): string {
  if (k.commit === undefined && k.scheme === undefined) return "no scheme yet (run omniqa knowledge build)";
  const c = k.counts ?? {};
  const sizes = [...(c.parts === undefined ? [] : [plural(c.parts, "part")]), ...(c.connections === undefined ? [] : [plural(c.connections, "connection")])];
  const sections = [...(c.endpoints === undefined ? [] : [plural(c.endpoints, "endpoint")]), ...(c.xref === undefined ? [] : [`${c.xref} xref rows`]), ...(c.docs === undefined ? [] : [`${c.docs} docs files`])];
  return [
    `knowledge commit ${k.commit ?? "none"} built ${k.builtAt ?? "never"}`,
    `scheme ${SCHEME_WORDS[k.scheme ?? "draft"] ?? k.scheme}${sizes.length === 0 ? "" : ` (${sizes.join(", ")})`}`,
    ...(sections.length === 0 ? [] : [sections.join(", ")]),
    ...(k.modelCalls === undefined ? [] : [plural(k.modelCalls, "model call")]),
  ].join("; ");
}

/** `approved 2026-10-17T12:00:00.000Z`, `draft (reviewer approved after 2 rounds)`, `draft (needs a human: …)`, `draft (unreviewed)`. */
export function planStateText(ps: PlanState | undefined): string {
  if (ps?.approvedAt !== undefined) return `approved ${ps.approvedAt}`;
  if (ps?.verdict === undefined) return "draft (unreviewed)";
  return ps.needsHuman ? `draft (needs a human: ${ps.feedback || "not approved"})` : `draft (reviewer approved after ${plural(ps.rounds ?? 0, "round")})`;
}

/** The status line for a plan: `Plan: <summary>; <state>`. */
export const NO_PLAN = "none yet (run omniqa plan)";

/** One run as a paragraph: the summary line, then its failures, heals and the steps it explored on production indented. */
export function renderRun(run: RunSummary): string {
  const calls = run.modelCalls === undefined ? "" : `; ${plural(run.modelCalls, "model call")}`;
  return [
    `${run.at} ${run.projects.join(", ") || "all projects"} on ${run.environment ?? "the default environment"}: ${run.passed} passed, ${run.failed} failed, ${run.flaky > 0 ? `${run.flaky} flaky, ` : ""}${run.skipped} skipped in ${seconds(run.durationMs)} (${run.files.join(", ") || "no files"})${calls}; exit ${run.exitCode}`,
    ...run.failures.map((f) => `  failed: ${f.title}: ${f.error}`),
    ...(run.flakyTests ?? []).map((t) => `  flaky (passed on retry): ${t}`),
    ...(run.callLimit?.notRun ?? []).map((t) => `  not run to the end (model call limit of ${run.callLimit?.max}): ${t}`),
    ...run.heals.map((h) => `  heal: ${h}`),
    ...(run.productionSteps ?? []).map((p) => `  ${p}`),
  ].join("\n");
}

export function renderStatus(s: StatusReport): string {
  const added = s.addedAccounts === undefined ? [] : [`${addedLine(s.addedAccounts)}: run omniqa init`];
  const envs = s.product?.environments.map((e) => `${e.name} ${e.url} (${e.tier}${e.mutations ? "" : ", read-only"}, explore ${e.explore ? "on" : "off"}, replay ${replayWords(e)})`).join("; ");
  const fileCount = s.suites.reduce((n, d) => n + d.files.length, 0);
  const titleCount = s.suites.reduce((n, d) => n + d.files.reduce((m, f) => m + f.titles.length, 0), 0);
  const stepCount = s.suites.reduce((n, d) => n + d.files.reduce((m, f) => m + f.recordedSteps, 0), 0);
  const k = s.knowledge;
  const built = k.state.lastIndex === undefined ? "" : ` (built ${k.state.lastIndex})`;
  const index = k.indexed ? `index: ${plural(k.chunks ?? 0, "chunk")}${built}` : "no index";
  const stamps = [k.state.lastIngest === undefined ? "" : `last ingest ${k.state.lastIngest}`, k.state.lastCrawl === undefined ? "" : `last crawl ${k.state.lastCrawl}`].filter(Boolean);
  const runs = s.lastRuns.slice(-5);
  return [
    ...added,
    s.product === undefined ? `No product: ${s.productError ?? "no .omniqa/product.yaml"}` : `${s.product.name} — environments: ${envs}`,
    `Projects: ${s.projects.join(", ")}`,
    `Tests (${s.testDir}/, ${plural(fileCount, "file")}, ${plural(titleCount, "test")}, ${plural(stepCount, "recorded step")}):`,
    ...s.suites.flatMap((d) => [`  ${d.dir === "." ? s.testDir : `${s.testDir}/${d.dir}`}/`, ...d.files.flatMap((f) => [`    ${f.file.split("/").pop()}: ${plural(f.titles.length, "test")}, ${plural(f.recordedSteps, "recorded step")}`, ...f.titles.map((t) => `      - ${t}`)])]),
    `Knowledge: ${k.present ? `${k.repos.length === 0 ? "no repos" : `${plural(k.repos.length, "repo")} (${k.repos.join(", ")})`}, ${plural(k.pages, "crawled page")}, ${k.memories.length === 0 ? "no memories" : `memories: ${k.memories.join(", ")}`}` : "none yet (run omniqa ingest or omniqa crawl)"}; ${index}${stamps.length === 0 ? "" : `; ${stamps.join(", ")}`}; ${knowledgeVersionText(k.state)}`,
    `Plan: ${s.plan?.line ?? (s.planError === undefined ? NO_PLAN : s.planError)}`,
    ...(s.plan === undefined ? [] : [
      ...s.plan.suites.map((p) => `  ${p.slug}: ${plural(p.cases, "case")}; written ${p.written} (${TIERS.map((t) => `${t} ${p.byTier[t].written}`).join(", ")}), skipped ${p.skipped}, needs a human ${p.needsHuman}`),
      `  tiers: ${TIERS.map((t) => `${t} ${s.plan!.tiers[t].written} of ${s.plan!.tiers[t].cases} written`).join(", ")}`,
    ]),
    `Coverage: ${s.coverage?.line ?? "none"}`,
    `Last runs (${runs.length} of 20):`,
    ...(runs.length === 0 ? ["  none"] : runs.map((r) => `  ${renderRun(r).replace(/\n/g, "\n  ")}`)),
    `Last sync: ${s.lastSync === undefined ? NO_SYNC : syncLine(s.lastSync)}`,
    `Pending changes: ${s.pendingChanges.length === 0 ? "none" : `${s.pendingChanges.length} (${s.pendingChanges.map((c) => `${c.kind} ${c.title === undefined ? "" : `${JSON.stringify(c.title)} `}on ${c.repo}`).join("; ")})`}`,
    `Writer: ${writerLine(s.tests)}`,
  ].join("\n");
}

export async function status(args: string[], cwd: string): Promise<number> {
  let values: { json?: boolean; help?: boolean };
  try {
    values = parseArgs({ args, strict: true, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } }).values;
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  try {
    const report = await collectStatus(cwd, runEnv(cwd, { heal: false }));
    stdout.write(values.json === true ? `${JSON.stringify(report, null, 2)}\n` : `${renderStatus(report)}\n`);
    return 0;
  } catch (err) {
    stderr.write(`omniqa status: ${(err as Error).message}\n`);
    return 1;
  }
}
