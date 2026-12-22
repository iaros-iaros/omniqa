import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { loadConfig } from "./config.ts";
import { parseSchemeOutline } from "./dissect/scheme.ts";
import { matchPath, parseEndpoints, type Endpoint } from "./dissect/xref.ts";
import { readCrawl, type CrawlPage } from "./generate.ts";
import { caseTier, fileKind, fileTier, markedDevices, PRIORITIES, planPath, readPlan, SPEC_FILE, suiteFile, TIERS, type CaseStatus, type CaseType, type Plan, type Priority, type Tier } from "./plan.ts";
import { RECORDINGS_DIR, recordingPath, type Recording, type StoredEntry } from "./recording.ts";
import { KNOWLEDGE_DIR } from "./search.ts";
import { readState, type RunSummary, type State } from "./state.ts";

/** A plan status, or `unplanned` for a hand-written test without a plan row. */
export type CoverageStatus = CaseStatus | "unplanned";
/** In the order the counts read best: what exists first, what is missing last. */
export const COVERAGE_STATUSES: CoverageStatus[] = ["written", "planned", "skipped", "needs-human", "unplanned"];
export type RunResult = "passed" | "failed" | "skipped";

/** A `test()` found in a test file. */
export interface ScannedTest {
  /** Relative to the project, posix. */
  file: string;
  line: number;
  title: string;
  /** test.fixme or test.skip: the runner skips it. */
  fixme: boolean;
  /** Why a fixme needs a human: what the `// needs a human: …` lines directly above it say, as one text; absent where it has none. */
  reason?: string;
  tags: string[];
  /** The devices its marks name (`*desktop`: desktop), by the names of the config's projects; absent where it carries no mark: it runs on every device. */
  devices?: string[];
  /** The plan id the title starts with (`home-1: …`), when any. */
  id?: string;
}

export interface CoverageTest {
  id?: string;
  /** The case title (without the id), or the whole test title of an unplanned test. */
  title: string;
  status: CoverageStatus;
  type: CaseType;
  priority?: Priority;
  tiers: Tier[];
  /** From the test file, or the tags the case would get. */
  tags: string[];
  /** Relative to the project; undefined for a plan case without a test. */
  file?: string;
  line?: number;
  fixme: boolean;
  /** Why a needs-human case needs one, whole, as its test file says (`ScannedTest.reason`); absent for a case without a test and for a fixme without the comment. */
  reason?: string;
  /** A test on disk whose plan row still says `planned`: a draft the writer left unapproved. */
  draft: boolean;
  recordedSteps: number;
  knowledge: string[];
  routes: string[];
  preconditions: string;
  lastRun?: { result: RunResult; at: string; environment?: string };
  /** A written e2e test that does not read as a user flow: why (a page.goto after the first step, a url pattern, a recorded navigation). */
  flow?: string[];
}

/** One test file of a feature. */
export interface CoverageSuite {
  file: string;
  tests: CoverageTest[];
}

export interface CoverageFeature {
  slug: string;
  title: string;
  /** The scheme part every route of the feature belongs to, when the match is exact. */
  part?: string;
  /** A test file whose tests have no plan row; not in the plan. */
  unplanned: boolean;
  routes: string[];
  suites: CoverageSuite[];
}

export interface Uncovered {
  parts: { name: string; kind: string; reason: string }[];
  routes: { route: string; title: string; reason: string }[];
  endpoints: { endpoint: string; pages: string[]; reason: string }[];
}

export interface CoverageCounts {
  /** Tests on disk. */
  tests: number;
  /** Plan cases, with or without a test. */
  cases: number;
  /** Tests with at least one recorded step. */
  recorded: number;
  byStatus: Record<CoverageStatus, number>;
  byTier: Record<Tier, number>;
  byPriority: Record<Priority, number>;
  lastRun: Record<RunResult | "none", number>;
}

export interface Coverage {
  product: string;
  /** The scheme's parts in order (empty without a scheme). */
  parts: { name: string; kind: string }[];
  /** Plan suites in plan order, then unplanned test files by name. */
  features: CoverageFeature[];
  uncovered: Uncovered;
  counts: CoverageCounts;
}

export interface CoverageOptions {
  cwd: string;
  /** Absolute. */
  testDir: string;
  plan?: Plan;
  state?: State;
  /** Absolute; a missing directory means no scheme, crawl or endpoints. */
  knowledgeDir: string;
  /** Default: the plan's product, else the directory name. */
  product?: string;
  /**
   * The coverage file as it is on disk (`renderCoverageMarkdown` wrote it): a result it shows for a test that is newer than
   * the state's, or that the state has none for, stays. The state of a checkout is not every run's: in CI each group of
   * tests has a job, each knows its own tests' results, and they write the one file one after another.
   */
  shown?: string;
}

/** `test("title", { tag: [...] }, …)`, `test.fixme('…')`, `test.skip(\`…\`)`; `test.describe(` is not a test. */
export const TEST_CALL = /\btest(?:\.(only|skip|fixme|fail))?\(\s*(["'`])((?:\\.|(?!\2)[^\\])*)\2(?:\s*,\s*\{[^}]*?\btag:\s*(\[[^\]]*\]|["'`][^"'`]*["'`]))?/g;
const PLAN_ID = /^([a-z0-9][a-z0-9-]*-\d+): /;
/** What opens each line of the reason the writer and the fixer leave above a test.fixme (writer.ts's `fixmeLines`). */
const NEEDS_HUMAN = /^\s*\/\/ needs a human: /;
const unescape = (s: string): string => s.replace(/\\(.)/g, "$1");
const posix = (p: string): string => p.split(sep).join("/");

export function scanTestSource(source: string, file: string): ScannedTest[] {
  const out: ScannedTest[] = [];
  for (const m of source.matchAll(TEST_CALL)) {
    const title = unescape(m[3] as string);
    // What its tag list says: its tags, and a mark for each device it runs on (`*desktop`), which is no tag.
    const said = m[4] === undefined ? [] : [...m[4].matchAll(/["'`]([^"'`]+)["'`]/g)].map((t) => t[1] as string);
    const devices = markedDevices(said);
    const id = PLAN_ID.exec(title)?.[1];
    const fixme = m[1] === "fixme" || m[1] === "skip";
    const above = source.slice(0, m.index).split("\n").slice(0, -1);
    // A test a person made run again needs no human, whatever line is left above it.
    const reason = fixme ? above.slice(above.findLastIndex((l) => !NEEDS_HUMAN.test(l)) + 1).map((l) => l.replace(NEEDS_HUMAN, "").trim()).join(" ") : "";
    out.push({ file, line: above.length + 1, title, fixme, ...(reason === "" ? {} : { reason }), tags: said.filter((t) => !t.startsWith("*")), ...(devices === undefined ? {} : { devices }), ...(id === undefined ? {} : { id }) });
  }
  return out;
}

export interface ScannedFile {
  /** Relative to the project, posix. */
  file: string;
  source: string;
  tests: ScannedTest[];
  /** Recorded step entries per test title, from the sidecar. */
  recorded: Record<string, number>;
  /** The sidecar itself. */
  recording: Recording;
}

/** Every `*.e2e.ts` and `*.api.ts` under the test directory (the recordings and node_modules aside), with its tests and its recording's step counts. */
export async function scanTests(cwd: string, testDir: string): Promise<ScannedFile[]> {
  const entries = await readdir(testDir, { recursive: true, withFileTypes: true }).catch(() => []);
  const files = entries.filter((e) => e.isFile() && SPEC_FILE.test(e.name) && !e.parentPath.split(sep).some((d) => d === RECORDINGS_DIR || d === "node_modules")).map((e) => join(e.parentPath, e.name)).toSorted();
  const out: ScannedFile[] = [];
  for (const abs of files) {
    const file = posix(relative(cwd, abs));
    const source = await readFile(abs, "utf8");
    const recording = JSON.parse(await readFile(recordingPath(testDir, abs), "utf8").catch(() => "{}")) as Recording;
    out.push({ file, source, tests: scanTestSource(source, file), recorded: Object.fromEntries(Object.entries(recording).map(([title, steps]) => [title, Object.keys(steps).length])), recording });
  }
  return out;
}

/** The plan ids the tests on disk carry (`home-1: …`), whatever the plan says of them now: a number one of them holds is not free. */
export async function testIds(cwd: string, testDir: string): Promise<string[]> {
  return [...new Set((await scanTests(cwd, testDir)).flatMap((file) => file.tests.flatMap((t) => (t.id === undefined ? [] : [t.id]))))];
}

/** A url regex the writer renders from a path: `/\/categories\/widgets/`, escaped characters and plain ones only. */
const PATH_REGEX = /^\/\\\/(?:\\[.*+?^${}()|[\]\\/]|[^.*+?^${}()|[\]\\/])*\/$/;
const CLICK_INSTEAD = "a user clicks the link or button that leads there";

/**
 * Why an e2e test block does not read as a user flow: a page.goto after its first step, a url checked by a pattern instead of a
 * path, a do whose recording navigates to an address (any project's layer); empty when it reads as one.
 */
export function flowProblems(block: string, recording: Record<string, StoredEntry> = {}): string[] {
  const steps = block.split("\n").slice(1).map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("//") && !/^\}\);$/.test(l));
  const problems: string[] = [];
  for (const [i, line] of steps.entries()) {
    const goto = /\bpage\.goto\(\s*(["'`])(.*?)\1/.exec(line);
    if (goto !== null && i > 0) problems.push(`step ${i + 1} opens ${goto[2]} with page.goto: ${CLICK_INSTEAD}`);
    const pattern = /\btoHaveURL\((\/.*\/)[dgimsuvy]*\)/.exec(line)?.[1];
    if (pattern !== undefined && !PATH_REGEX.test(pattern)) problems.push(`step ${i + 1} checks the url with the pattern ${pattern}: expectUrl takes a path`);
  }
  for (const e of Object.values(recording)) {
    if (!("intent" in e)) continue;
    const to = [...(e.actions ?? []), ...Object.values(e.projects ?? {}).flat()].find((a) => a.verb === "navigate" && (a.value ?? "") !== "")?.value;
    if (to !== undefined) problems.push(`do ${JSON.stringify(e.intent)} was recorded as navigate to ${to}: ${CLICK_INSTEAD}`);
  }
  return problems;
}

/** The block of the test() starting at `line` (1-based): to the first `});` at column 0, the way the writer's blocks end. */
function blockAt(source: string, line: number): string {
  const lines = source.split("\n").slice(line - 1);
  const end = lines.findIndex((l) => /^\}\);\s*$/.test(l));
  return lines.slice(0, end < 0 ? undefined : end + 1).join("\n");
}

const zero = <K extends string>(keys: K[]): Record<K, number> => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

/**
 * How the test last ended: its own outcome, as the runs recorded it per test (`state.results`). A test a run filtered out,
 * cut short or never loaded has none from that run: counted by its file, it read as passed because another test ran.
 * A run of an earlier build named only its failures: for a test no later run did, such a run still answers by its file
 * (failed when it names the test among its failures, skipped for a fixme, else passed), until newer runs replace it.
 */
function lastResult(state: State | undefined, testDir: string, cwd: string, file: string, title: string, fixme: boolean): CoverageTest["lastRun"] {
  const rel = posix(relative(testDir, join(cwd, file)));
  const own = state?.results?.[`${rel} › ${title}`];
  if (own !== undefined) return { result: own.result, at: own.at, ...(own.environment === undefined ? {} : { environment: own.environment }) };
  const runs = state?.lastRuns ?? [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i] as RunSummary;
    if (run.perTest === true || !run.files.includes(rel)) continue;
    const result: RunResult = run.failures.some((f) => f.title === `${rel} › ${title}`) ? "failed" : fixme ? "skipped" : "passed";
    return { result, at: run.at, ...(run.environment === undefined ? {} : { environment: run.environment }) };
  }
  return undefined;
}

/** `tests/dev/e2e/cart.e2e.ts` → `cart`, `tests/prod/api/orders.api.ts` → `orders`, `tests/smoke/a.e2e.ts` → `smoke/a`: the suite slug a test file stands for, whatever tier's folder and kind's folder it sits in (a file of the user's own in `tests/api/` too). */
function slugOf(testDir: string, cwd: string, file: string): string {
  const rel = posix(relative(testDir, join(cwd, file)));
  const kind = fileKind(rel) ?? "e2e";
  const slug = rel.replace(SPEC_FILE, "").replace(new RegExp(`^(?:${TIERS.join("|")})/`), "");
  return slug.replace(new RegExp(`^${kind}/`), "");
}

const endpointKey = (e: Endpoint): string => `${e.method} ${e.pattern}`;
const METHOD_PATH = /\b(GET|POST|PUT|PATCH|DELETE|HEAD)\s+(\/[^\s"'`,)]*)/g;
const API_CALL = /\bapi\.(get|post|put|patch|delete|head|fetch)\(\s*["'`]([^"'`]+)["'`]/g;

/** The `METHOD /path` pairs an api case names in its title or its test requests. */
function requests(title: string, source: string | undefined): { method: string; path: string }[] {
  const out = [...title.matchAll(METHOD_PATH)].map((m) => ({ method: m[1] as string, path: m[2] as string }));
  for (const m of (source ?? "").matchAll(API_CALL)) out.push({ method: m[1] === "fetch" ? "GET" : (m[1] as string).toUpperCase(), path: m[2] as string });
  return out;
}

export async function collectCoverage(o: CoverageOptions): Promise<Coverage> {
  const plan = o.plan;
  const files = await scanTests(o.cwd, o.testDir);
  const byId = new Map<string, { file: ScannedFile; test: ScannedTest }>();
  for (const f of files) for (const t of f.tests) if (t.id !== undefined && !byId.has(t.id)) byId.set(t.id, { file: f, test: t });
  const claimed = new Set<ScannedTest>();
  const features: CoverageFeature[] = [];
  const suiteOf = (feature: CoverageFeature, file: string): CoverageSuite => {
    let suite = feature.suites.find((s) => s.file === file);
    if (suite === undefined) {
      suite = { file, tests: [] };
      feature.suites.push(suite);
    }
    return suite;
  };

  // 1. The plan's suites, each case joined with its test when one exists.
  for (const s of plan?.suites ?? []) {
    const feature: CoverageFeature = { slug: s.slug, title: s.title, unplanned: false, routes: [...new Set(s.cases.filter((c) => c.status !== "skipped").flatMap((c) => c.routes))], suites: [] };
    for (const c of s.cases) {
      const found = byId.get(c.id);
      if (found !== undefined) claimed.add(found.test);
      const file = found?.file.file ?? posix(relative(o.cwd, suiteFile(o.testDir, s.slug, c.type, caseTier(c))));
      const test: CoverageTest = {
        id: c.id,
        title: c.title,
        status: c.status,
        type: c.type,
        priority: c.priority,
        tiers: [...c.tiers],
        tags: found?.test.tags ?? c.tags ?? [],
        ...(found === undefined ? {} : { file, line: found.test.line }),
        fixme: found?.test.fixme ?? false,
        ...(c.status === "needs-human" && found?.test.reason !== undefined ? { reason: found.test.reason } : {}),
        draft: found !== undefined && c.status === "planned",
        recordedSteps: found?.file.recorded[found.test.title] ?? 0,
        knowledge: [...c.knowledge],
        routes: [...c.routes],
        preconditions: c.preconditions,
      };
      if (found !== undefined) {
        const last = lastResult(o.state, o.testDir, o.cwd, file, found.test.title, test.fixme);
        if (last !== undefined) test.lastRun = last;
      }
      // ponytail: the written e2e tests the suite runs; a draft or a fixme is the writer's next round, a hand-written test the user's own.
      if (found !== undefined && c.type === "e2e" && c.status === "written" && !test.fixme) {
        const flow = flowProblems(blockAt(found.file.source, found.test.line), found.file.recording[found.test.title]);
        if (flow.length > 0) test.flow = flow;
      }
      suiteOf(feature, file).tests.push(test);
    }
    features.push(feature);
  }

  // 2. Tests without a plan row: under their file's feature (the plan suite of that slug, or an unplanned feature).
  for (const f of files) {
    for (const t of f.tests) {
      if (claimed.has(t)) continue;
      const slug = slugOf(o.testDir, o.cwd, f.file);
      let feature = features.find((x) => x.slug === slug);
      if (feature === undefined) {
        feature = { slug, title: "hand-written, not in the plan", unplanned: true, routes: [], suites: [] };
        features.push(feature);
      }
      const test: CoverageTest = {
        title: t.title,
        status: "unplanned",
        type: fileKind(f.file) ?? "e2e",
        // A test without a plan row is of the tier whose folder it sits in; outside both it runs on every environment and names none.
        tiers: ((tier) => (tier === undefined ? [] : [tier]))(fileTier(o.testDir, join(o.cwd, f.file))),
        tags: t.tags,
        file: f.file,
        line: t.line,
        fixme: t.fixme,
        draft: false,
        recordedSteps: f.recorded[t.title] ?? 0,
        knowledge: [],
        routes: [],
        preconditions: "",
      };
      const last = lastResult(o.state, o.testDir, o.cwd, f.file, t.title, t.fixme);
      if (last !== undefined) test.lastRun = last;
      suiteOf(feature, f.file).tests.push(test);
    }
  }
  const unplannedAt = features.findIndex((x) => x.unplanned);
  const ordered = unplannedAt < 0 ? features : [...features.slice(0, unplannedAt), ...features.slice(unplannedAt).toSorted((a, b) => a.slug.localeCompare(b.slug, "en"))];

  // 3. The knowledge: scheme parts, crawl pages and endpoints; a feature groups under a part when every route it cites belongs to that one part.
  const scheme = parseSchemeOutline(await readFile(join(o.knowledgeDir, "scheme.md"), "utf8").catch(() => ""));
  const crawl = await readCrawl(join(o.knowledgeDir, "crawl")).catch(() => [] as CrawlPage[]);
  const endpoints = parseEndpoints(await readFile(join(o.knowledgeDir, "api", "endpoints.md"), "utf8").catch(() => ""));
  const routeOfCrawlFile = new Map(crawl.map((p) => [`crawl/${p.file}`, p.route]));
  const routeParts = new Map<string, Set<string>>();
  const belongs = (route: string, part: string) => {
    const set = routeParts.get(route) ?? new Set<string>();
    set.add(part);
    routeParts.set(route, set);
  };
  const citedRoute = (citation: string): string | undefined => routeOfCrawlFile.get((citation.split(" › ")[0] as string).trim());
  // A route is a page, so only a frontend part owns it: a payment provider or a data store that cites the page does not claim it.
  const frontends = new Set(scheme.parts.filter((p) => p.kind === "frontend").map((p) => p.name));
  // ponytail: exact strings only (a cited crawl page's route, an endpoint row's pages); matchPath's pattern and guess grades are the upgrade.
  for (const p of scheme.parts) for (const c of p.citations) {
    const route = citedRoute(c);
    if (route !== undefined && frontends.has(p.name)) belongs(route, p.name);
  }
  const rows = new Map(endpoints.map((e) => [endpointKey(e), e]));
  for (const conn of scheme.connections) {
    if (!frontends.has(conn.from)) continue;
    for (const c of conn.citations) {
      const route = citedRoute(c);
      if (route !== undefined) belongs(route, conn.from);
    }
    for (const e of conn.endpoints) for (const page of rows.get(e)?.pages ?? []) belongs(page, conn.from);
  }
  for (const feature of ordered) {
    if (feature.routes.length === 0) continue;
    const parts = new Set<string>();
    let every = true;
    for (const r of feature.routes) {
      const found = routeParts.get(r);
      if (found === undefined) every = false;
      else for (const p of found) parts.add(p);
    }
    if (every && parts.size === 1) feature.part = [...parts][0] as string;
  }

  // 4. The uncovered list.
  const cases = (plan?.suites ?? []).flatMap((s) => s.cases);
  const citedRoutes = new Set(cases.filter((c) => c.status !== "skipped").flatMap((c) => c.routes));
  const apiRequests = ordered.flatMap((x) => x.suites.flatMap((s) => s.tests.filter((t) => t.type === "api" && t.status !== "skipped").flatMap((t) => requests(testName(t), files.find((f) => f.file === t.file)?.source))));
  const cited = (e: Endpoint): boolean => apiRequests.some((q) => q.method === e.method && ["exact", "pattern"].includes(matchPath(q.path, e.pattern) ?? ""));
  const citedEndpoints = new Set(endpoints.filter(cited).map(endpointKey));
  const coveredParts = new Set(ordered.map((x) => x.part).filter((p): p is string => p !== undefined));
  for (const conn of scheme.connections) {
    if (!conn.endpoints.some((e) => citedEndpoints.has(e))) continue;
    coveredParts.add(conn.from);
    coveredParts.add(conn.to);
  }
  const neighbours = (name: string) => [...new Set(scheme.connections.flatMap((c) => (c.from === name ? [c.to] : c.to === name ? [c.from] : [])))];
  const partReason = (p: { name: string; kind: string }): string => {
    if (p.kind === "frontend") return "frontend: no feature's routes belong to it";
    if (p.kind === "backend") return "backend: no api case requests its endpoints";
    const via = neighbours(p.name);
    return `${p.kind}: no case reaches it directly${via.length === 0 ? "" : ` (connected to ${via.join(", ")})`}`;
  };
  const uncovered: Uncovered = {
    parts: scheme.parts.filter((p) => !coveredParts.has(p.name)).map((p) => ({ name: p.name, kind: p.kind, reason: partReason(p) })),
    routes: crawl.filter((p) => !citedRoutes.has(p.route)).map((p) => {
      const only = cases.filter((c) => c.status === "skipped" && c.routes.includes(p.route)).map((c) => c.id);
      return { route: p.route, title: p.title, reason: only.length === 0 ? "no case names it" : `cited only by skipped ${only.join(", ")}` };
    }),
    endpoints: endpoints.filter((e) => !citedEndpoints.has(endpointKey(e))).map((e) => ({ endpoint: endpointKey(e), pages: [...e.pages], reason: "no api case requests it" })),
  };

  // 5. The results the coverage file shows, where they are newer than the state's. Only a test on disk has one.
  const shown = o.shown === undefined ? undefined : shownResults(o.shown);
  for (const s of shown === undefined ? [] : ordered.flatMap((x) => x.suites)) {
    for (const t of s.tests) {
      const was = t.file === undefined ? undefined : shown?.get(`${s.file}\n${shownName(t)}`);
      if (was !== undefined && (t.lastRun === undefined || was.at > t.lastRun.at.slice(0, 10))) t.lastRun = was;
    }
  }

  return { product: o.product ?? plan?.product ?? basename(o.cwd), parts: scheme.parts.map((p) => ({ name: p.name, kind: p.kind })), features: ordered, uncovered, counts: count(ordered) };
}

/** A test as its line of `tests/coverage.md` names it: its id in backticks, then its title. */
const shownName = (t: CoverageTest): string => `${t.id === undefined ? "" : `\`${t.id}\` `}${t.title}`;

/**
 * The last results a coverage file shows, by test file and test (`<file>\n<shownName>`), each with its day: the lines of
 * the tree `renderCoverageMarkdown` writes. A line it did not write that way says nothing.
 */
export function shownResults(markdown: string): Map<string, { result: RunResult; at: string }> {
  const shown = new Map<string, { result: RunResult; at: string }>();
  let file = "";
  for (const line of markdown.split("\n")) {
    // Why a case needs a human is a model's text and may read like a title or a result: the line is read without it.
    const test = /^\s*- \S+ (.*) — .* · last: (passed|failed|skipped) (\d{4}-\d{2}-\d{2})(?: · not a user flow)?$/.exec(line.replace(/( — needs a human · .*?) · why: .*$/, "$1"));
    if (test !== null) shown.set(`${file}\n${test[1]}`, { result: test[2] as RunResult, at: test[3] as string });
    else file = /^\s*- `([^`]+)`$/.exec(line)?.[1] ?? file;
  }
  return shown;
}

function count(features: CoverageFeature[]): CoverageCounts {
  const c: CoverageCounts = { tests: 0, cases: 0, recorded: 0, byStatus: zero(COVERAGE_STATUSES), byTier: zero(TIERS), byPriority: zero(PRIORITIES), lastRun: { passed: 0, failed: 0, skipped: 0, none: 0 } };
  for (const t of features.flatMap((x) => x.suites.flatMap((s) => s.tests))) {
    if (t.file !== undefined) c.tests++;
    if (t.status !== "unplanned") c.cases++;
    if (t.recordedSteps > 0) c.recorded++;
    c.byStatus[t.status]++;
    for (const tier of t.tiers) c.byTier[tier]++;
    if (t.priority !== undefined) c.byPriority[t.priority]++;
    c.lastRun[t.lastRun?.result ?? "none"]++;
  }
  return c;
}

/** One feature, or the tests of one tier (a test without tiers is dropped); the uncovered list stays, the counts follow. */
export function filterCoverage(c: Coverage, f: { feature?: string; tier?: Tier }): Coverage {
  const features = c.features
    .filter((x) => f.feature === undefined || x.slug === f.feature)
    .map((x) => ({ ...x, suites: x.suites.map((s) => ({ ...s, tests: s.tests.filter((t) => f.tier === undefined || t.tiers.includes(f.tier)) })).filter((s) => s.tests.length > 0) }))
    .filter((x) => x.suites.length > 0);
  return { ...c, features, counts: count(features) };
}

// ---- renderers ----

const GLYPH: Record<CoverageStatus, string> = { written: "✓", planned: "○", skipped: "–", "needs-human": "✗", unplanned: "?" };
const WORD: Record<CoverageStatus, string> = { written: "written", planned: "planned", skipped: "skipped", "needs-human": "needs a human", unplanned: "unplanned" };
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `home-1: A guest sees the shop`, or the whole title of an unplanned test. */
export const testName = (t: CoverageTest): string => (t.id === undefined ? t.title : `${t.id}: ${t.title}`);

/** A reason is shown whole up to this many characters where it has one line. */
const BRIEF = 160;
/** A reason as a line of a list or a cell of a table shows it: on one line, cut at a word where it is long. */
export function briefReason(why: string): string {
  const line = why.replace(/\s*\n\s*/g, " ").trim();
  return line.length <= BRIEF ? line : `${line.slice(0, BRIEF).replace(/ [^ ]*$/, "").replace(/[,;:.]+$/, "")}…`;
}

/** `written · P0 · dev, production · 3 steps · last: passed 2026-10-22`; where a case needs a human, why comes last: `… · why: the cart line is not named` */
export function testFacts(t: CoverageTest): string {
  const status = `${WORD[t.status]}${t.draft ? " (draft on disk)" : t.fixme && t.status !== "needs-human" ? " (fixme)" : ""}`;
  const who = t.priority ?? (t.status === "unplanned" && t.tags.length > 0 ? t.tags.join(" ") : undefined);
  return [status, who, t.tiers.length === 0 ? undefined : t.tiers.join(", "), plural(t.recordedSteps, "step"), t.lastRun === undefined ? "never ran" : `last: ${t.lastRun.result} ${t.lastRun.at.slice(0, 10)}`, t.flow === undefined ? undefined : "not a user flow", t.reason === undefined ? undefined : `why: ${briefReason(t.reason)}`].filter((x): x is string => x !== undefined).join(" · ");
}

/** `4 cases: 1 written, 1 planned, 1 skipped, 1 needs a human; 1 unplanned test` */
export function featureFacts(x: CoverageFeature): string {
  const tests = x.suites.flatMap((s) => s.tests);
  const cases = tests.filter((t) => t.status !== "unplanned");
  const unplanned = tests.length - cases.length;
  const by = COVERAGE_STATUSES.filter((s) => s !== "unplanned").map((s) => [s, cases.filter((t) => t.status === s).length] as const).filter(([, n]) => n > 0).map(([s, n]) => `${n} ${WORD[s]}`);
  const tail = unplanned === 0 ? "" : plural(unplanned, "unplanned test");
  if (cases.length === 0) return tail;
  return `${plural(cases.length, "case")}: ${by.join(", ")}${tail === "" ? "" : `; ${tail}`}`;
}

const featureLabel = (x: CoverageFeature): string => `${x.slug} — ${x.title} (${featureFacts(x)})`;

export interface TreeNode {
  label: string;
  children: TreeNode[];
}

/** Box-drawing lines for nested nodes (`├── `, `└── `, `│   `): the tree `omniqa coverage` prints. */
export function drawTree(nodes: TreeNode[], prefix = ""): string[] {
  return nodes.flatMap((n, i) => {
    const last = i === nodes.length - 1;
    return [`${prefix}${last ? "└── " : "├── "}${n.label}`, ...drawTree(n.children, `${prefix}${last ? "    " : "│   "}`)];
  });
}

/** Part → feature → file → test as nested nodes: the parts with features first, then the flat features; `feature`, `file` and `test` label each level. */
function treeNodes(c: Coverage, feature: (x: CoverageFeature) => string, test: (t: CoverageTest) => string, part: (p: { name: string; kind: string }) => string, file: (f: string) => string): TreeNode[] {
  const leaf = (t: CoverageTest): TreeNode => ({ label: test(t), children: [] });
  const node = (x: CoverageFeature): TreeNode => ({ label: feature(x), children: x.suites.map((s) => ({ label: file(s.file), children: s.tests.map(leaf) })) });
  const grouped = c.parts.filter((p) => c.features.some((x) => x.part === p.name)).map((p) => ({ label: part(p), children: c.features.filter((x) => x.part === p.name).map(node) }));
  return [...grouped, ...c.features.filter((x) => x.part === undefined || !c.parts.some((p) => p.name === x.part)).map(node)];
}

const countsLine = (c: CoverageCounts): string => [
  COVERAGE_STATUSES.map((s) => `${WORD[s]} ${c.byStatus[s]}`).join(", "),
  `tiers: ${TIERS.map((t) => `${t} ${c.byTier[t]}`).join(", ")}`,
  `priorities: ${PRIORITIES.map((p) => `${p} ${c.byPriority[p]}`).join(", ")}`,
  `last run: ${c.lastRun.passed} passed, ${c.lastRun.failed} failed, ${c.lastRun.skipped} skipped, ${c.lastRun.none} never ran`,
].join(" · ");

/** The written e2e tests that do not read as user flows, in tree order. */
const notFlows = (c: Coverage): CoverageTest[] => c.features.flatMap((x) => x.suites.flatMap((s) => s.tests)).filter((t) => t.flow !== undefined);
const rewriteCommand = (tests: CoverageTest[]): string => `omniqa write --case ${tests.map((t) => t.id).join(",")}`;

/** The terminal tree with box-drawing characters, the tests that are not user flows, the uncovered list (unless `uncovered` is false) and the counts. */
export function renderCoverageTree(c: Coverage, o: { uncovered?: boolean } = {}): string {
  const u = c.uncovered;
  const flows = notFlows(c);
  return [
    `Coverage: ${c.product} · ${plural(c.counts.cases, "plan case")}, ${plural(c.counts.tests, "test")} on disk`,
    ...drawTree(treeNodes(c, featureLabel, (t) => `${GLYPH[t.status]} ${testName(t)} · ${testFacts(t)}`, (p) => `${p.name} [${p.kind}]`, (f) => f)),
    ...(flows.length === 0 ? [] : ["", `Not user flows (${flows.length}): ${rewriteCommand(flows)} rewrites them`, ...flows.map((t) => `  ${t.id} (${t.file}:${t.line}): ${(t.flow as string[]).join("; ")}`)]),
    ...(o.uncovered === false ? [] : [
      "",
      "Uncovered",
      `  parts (${u.parts.length}): ${u.parts.map((p) => `${p.name} (${p.kind}) — ${p.reason}`).join("; ") || "none"}`,
      `  routes (${u.routes.length}): ${u.routes.map((r) => `${r.route} — ${r.title || "(no title)"} — ${r.reason}`).join("; ") || "none"}`,
      `  endpoints (${u.endpoints.length}): ${u.endpoints.map((e) => `${e.endpoint} (pages ${e.pages.join(", ") || "none"}) — ${e.reason}`).join("; ") || "none"}`,
    ]),
    "",
    `Counts: ${countsLine(c.counts)}`,
  ].join("\n");
}

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ") || "none";
const table = (header: string[], rows: string[][]): string[] => [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)];

/** `tests/coverage.md`: the tree as nested bullets, the uncovered items as tables, the counts. */
const bullets = (nodes: TreeNode[], depth = 0): string[] => nodes.flatMap((n) => [`${"  ".repeat(depth)}- ${n.label}`, ...bullets(n.children, depth + 1)]);

export function renderCoverageMarkdown(c: Coverage, now = new Date()): string {
  const flows = notFlows(c);
  // A reason may name a tag of the page, <dialog>, which Markdown takes for one of the file's: it stays text, as it does in backticks.
  const tree = treeNodes(c, (x) => `**${x.slug}** — ${x.title} (${featureFacts(x)})`, (t) => `${GLYPH[t.status]} ${shownName(t)} — ${testFacts(t).replace(/`[^`]*`|</g, (m) => (m === "<" ? "&lt;" : m))}`, (p) => `**${p.name}** (${p.kind})`, (f) => `\`${f}\``);
  const u = c.uncovered;
  return [
    `# Coverage: ${c.product}`,
    "",
    `- date: ${now.toISOString().slice(0, 10)}`,
    `- plan cases: ${c.counts.cases}`,
    `- tests on disk: ${c.counts.tests}`,
    "",
    "Written by `omniqa coverage --md` (and by `omniqa plan`, `plan add`, the plan review page, `knowledge build`, `knowledge review`, `write` and `sync`, which refresh README.md's block with it): the test files are the truth of what exists, the plan adds the feature, tier, priority and anchors, the state adds the last result. Edit tests/plan.md, not this file.",
    "",
    "## Tree",
    "",
    ...bullets(tree),
    "",
    ...(flows.length === 0 ? [] : [`## Not user flows (${flows.length})`, "", `Rewrite them with \`${rewriteCommand(flows)}\`.`, "", ...table(["test", "file", "why"], flows.map((t) => [t.id as string, `${t.file}:${t.line}`, (t.flow as string[]).join("; ")])), ""]),
    "## Uncovered",
    "",
    `### Scheme parts (${u.parts.length})`,
    "",
    ...table(["part", "kind", "reason"], u.parts.map((p) => [p.name, p.kind, p.reason])),
    "",
    `### Routes (${u.routes.length})`,
    "",
    ...table(["route", "page", "reason"], u.routes.map((r) => [r.route, r.title, r.reason])),
    "",
    `### Endpoints (${u.endpoints.length})`,
    "",
    ...table(["endpoint", "pages", "reason"], u.endpoints.map((e) => [e.endpoint, e.pages.join(", "), e.reason])),
    "",
    "## Counts",
    "",
    ...table(["status", "tests"], COVERAGE_STATUSES.map((s) => [WORD[s], String(c.counts.byStatus[s])])),
    "",
    ...table(["tier", "tests"], TIERS.map((t) => [t, String(c.counts.byTier[t])])),
    "",
    ...table(["priority", "tests"], PRIORITIES.map((p) => [p, String(c.counts.byPriority[p])])),
    "",
    ...table(["last run", "tests"], [["passed", String(c.counts.lastRun.passed)], ["failed", String(c.counts.lastRun.failed)], ["skipped", String(c.counts.lastRun.skipped)], ["never ran", String(c.counts.lastRun.none)]]),
    "",
  ].join("\n");
}

/** The one-line summary for `omniqa status`. */
export function renderCoverageCounts(c: Coverage): string {
  const n = c.counts;
  const flows = notFlows(c);
  return `${plural(n.tests, "test")} on disk for ${plural(n.cases, "plan case")}: ${COVERAGE_STATUSES.map((s) => `${WORD[s]} ${n.byStatus[s]}`).join(", ")}; last run: ${n.lastRun.passed} passed, ${n.lastRun.failed} failed, ${n.lastRun.skipped} skipped, ${n.lastRun.none} never ran; uncovered: ${plural(c.uncovered.parts.length, "part")}, ${plural(c.uncovered.routes.length, "route")}, ${plural(c.uncovered.endpoints.length, "endpoint")}${flows.length === 0 ? "" : `; not user flows: ${flows.length} (${flows.map((t) => t.id).join(", ")})`}`;
}

/** `tests/coverage.md`, written by `writeCoverageFile` in readme.ts, which refreshes README.md's block after it. */
export const COVERAGE_FILE = "coverage.md";

/** The coverage of the project at `cwd`: its config's test directory, the plan and state when present, the knowledge directory. */
export async function collectProjectCoverage(cwd: string): Promise<Coverage> {
  const config = await loadConfig(cwd);
  const testDir = join(cwd, config.testDir);
  const plan = await readPlan(planPath(testDir));
  const shown = await readFile(join(testDir, COVERAGE_FILE), "utf8").catch(() => undefined);
  return collectCoverage({ cwd, testDir, knowledgeDir: join(cwd, KNOWLEDGE_DIR), ...(plan === undefined ? {} : { plan }), state: await readState(cwd), ...(shown === undefined ? {} : { shown }) });
}
