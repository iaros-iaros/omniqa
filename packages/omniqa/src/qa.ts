import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels, INDEX_FILE, KNOWLEDGE_DIR, loadConfig, loadProduct, openIndex, openTranscript, planPath, productSummary, readInstructions, readPlan, readState, redactor, renderHits, renderPlanSummary, REVIEW_SCHEMA, runAgent, RUNS_DIR, secretValues, selectEnvironment, transcriptName, withReview, type AgentRun, type AgentTool, type JsonSchema, type ModelRequest, type Models, type Product, type ReviewVerdict, type Role, type RunSummary, type Transcript, type Turn, productSecrets } from "@omniqa/core";
import { hasKnowledge, indexProject } from "./commands/reindex.ts";
import { coverageText } from "./commands/coverage.ts";
import { collectStatus, planStateText, renderRun, renderStatus, schemeStateText, syncLine } from "./commands/status.ts";
import { endpointGroups } from "./knowledge.ts";
import { reviewPage, type ReviewPage } from "./commands/plan-review.ts";
import { HEAL_LOG, healLines, reason, RUN_REPORT, type JsonReport } from "./commands/test.ts";
import { loadSkill } from "./skills.ts";
import { readVisualFiles, tryVisual, writeVisual } from "./visual.ts";

/** The built CLI next to this file: run_tests runs it as a child so the runner's output stays out of the conversation. */
const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));
/** A file read for the model is cut here. */
const MAX_FILE = 16_000;

export interface QaOptions {
  cwd: string;
  /** .env merged with the process environment (runEnv). */
  env: NodeJS.ProcessEnv;
  /** The transcript file under .omniqa/runs. Default `<timestamp>-chat.jsonl`. */
  transcriptName?: string;
  /** Asks the user a yes/no question; without it, anything that needs confirmation is refused. */
  confirm?: (question: string) => Promise<boolean>;
  log?: (line: string) => void;
  /** A kernel step line (a tool's result and its time): a terminal's status line; default log. */
  progress?: (line: string) => void;
  /** Called as a tool starts, with its arguments: the chat prints the tool under the question. */
  onTool?: (name: string, args: Record<string, unknown>) => void;
}

export interface QaAnswer {
  answer: string;
  status: AgentRun["status"];
  /** The tools that ran, in first-use order. */
  tools: string[];
  /** Every model call of the turn, review rounds included. */
  calls: number;
}

export interface QaAgent {
  product?: Product;
  transcript: Transcript;
  /** One turn: the question with the earlier turns as context. */
  ask(question: string, history?: Turn[]): Promise<QaAnswer>;
  close(): void;
}

const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description });
const bool = (description: string): JsonSchema => ({ type: "boolean", description });
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const flag = (name: string, value: unknown): string[] => (value === undefined || value === false ? [] : value === true ? [name] : [name, String(value)]);
const clip = (text: string) => (text.length <= MAX_FILE ? text : `${text.slice(0, MAX_FILE)}\n… truncated: ${text.length - MAX_FILE} more characters`);

/**
 * The files a tool hands `omniqa test`, which reads its arguments in any order: an entry that starts with a dash would be a
 * flag (`--heal`, `--persist`, `--allow-explore`, another `--env`), past what the tool's own arguments offer and what it asks
 * a person first, and a path outside the test directory would run a file that is no test of the project's (a package's, the
 * product's own clone under .omniqa, one from anywhere). Both are refused before the run.
 */
export function testFiles(cwd: string, testDir: string, files: unknown): string[] {
  const list = (files as string[] | undefined) ?? [];
  const root = resolve(cwd, testDir);
  for (const file of list) {
    const why = file.startsWith("-") ? "a flag" : resolve(cwd, file) !== root && !resolve(cwd, file).startsWith(root + sep) ? "outside it" : undefined;
    if (why !== undefined) throw new Error(`refused: files takes test files and directories under ${testDir}/, and ${JSON.stringify(file)} is ${why}`);
  }
  return list;
}

/** `file` must be `root` or below it; anything that resolves outside is refused before the read. */
async function readInside(root: string, file: string, label: string): Promise<string> {
  if (file !== root && !file.startsWith(root + sep)) throw new Error(`path leaves ${label}`);
  return clip(await readFile(file, "utf8"));
}

export const EXPLANATION_SCHEMA: JsonSchema = object({ explanation: str("A short explanation of the run: what ran, what passed, what failed and why as far as the facts show it, what healed") }, ["explanation"]);

/** The sync's line and its report (or a note when the report is gone), for the QA agent and the MCP tool. */
export async function readSyncReport(cwd: string, index: number, hint: string): Promise<string> {
  const syncs = (await readState(cwd)).changelog?.syncs ?? [];
  if (syncs.length === 0) throw new Error(`no sync recorded in .omniqa/state.json yet: run omniqa sync${hint}`);
  const s = index >= 0 ? syncs.at(-1 - index) : undefined;
  if (s === undefined) throw new Error(`only ${syncs.length} recorded sync${syncs.length === 1 ? "" : "s"}; index must be below that`);
  const text = s.report === undefined ? undefined : await readFile(resolve(cwd, s.report), "utf8").catch(() => undefined);
  return `Sync ${syncLine(s)}\n\n${text === undefined ? `The report ${s.report ?? "(none)"} is no longer on disk.` : clip(text.trim())}`;
}

/** The CLI as a child with its stdin closed, so a command that would ask a question (omniqa plan's approval) takes the EOF path instead of waiting. */
function cli(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = execFile(process.execPath, ["--no-env-file", CLI, ...args], { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, stderr });
    });
    child.stdin?.end();
  });
}

const explainPrompt = (facts: string, feedback?: string) => [`Explain this test run for the user.`, facts, ...(feedback === undefined ? [] : [`Reviewer feedback on your previous draft: ${feedback}`])].join("\n");
const reviewPrompt = (facts: string, draft: string) => `Facts:\n${facts}\n\nExplanation to review:\n${draft}`;

/** The QA agent of `omniqa ask`, `omniqa chat` and `omniqa_ask`: the chat role on the kernel with the project's read-only tools, test runs, reviewed explanations and the visual tests' files. */
export async function createQaAgent(o: QaOptions): Promise<QaAgent> {
  const config = await loadConfig(o.cwd);
  const log = o.log ?? (() => undefined);
  let product: Product | undefined;
  try {
    product = await loadProduct(o.cwd, o.env);
  } catch (err) {
    log(`no product: ${(err as Error).message}`);
  }
  let calls = 0;
  const real = createModels(config.models, { env: o.env });
  const models: Models = {
    async complete<T>(role: Role, request: ModelRequest): Promise<T> {
      calls++;
      return real.complete<T>(role, request);
    },
  };
  const skill = await loadSkill("qa-agent");
  const reviewSkill = await loadSkill("review-answer");
  const instructions = await readInstructions(o.cwd);
  const accountValues = (product === undefined ? [] : productSecrets(product));
  const redact = redactor([...secretValues(config, o.env), ...accountValues]);
  const transcript = await openTranscript(join(o.cwd, RUNS_DIR), o.transcriptName ?? transcriptName("chat"), { redact });
  let index: ReturnType<typeof openIndex> | undefined;
  if (hasKnowledge(o.cwd)) {
    await indexProject(o.cwd);
    index = openIndex(join(o.cwd, INDEX_FILE));
  }
  const knowledgeDir = join(o.cwd, KNOWLEDGE_DIR);
  const testDir = join(o.cwd, config.testDir);
  const planFile = planPath(testDir);
  /** A role's system prompt outside the tool loop: the skill, the product, the instructions. */
  const system = (text: string) => [text.trim(), ...(product === undefined ? [] : [productSummary(product, config.projects)]), ...(instructions === undefined ? [] : [`Project instructions (.omniqa/instructions.md):\n${instructions}`])].join("\n\n");

  /** What the reviewer and the explainer see: the run summary, the report's tests with their status, errors and report lines, the heal log. */
  async function runFacts(run: RunSummary): Promise<string> {
    const lines = ["Run summary:", renderRun(run)];
    // Every run writes its report to the same file, and omniqa test starts by emptying the heal log: both are the last
    // run's. Read for an earlier run, they were another run's tests and heals under this one's summary.
    const runs = (await readState(o.cwd)).lastRuns ?? [];
    const own = (file: string | undefined): boolean => file !== undefined && (runs.findLast((r) => r.report === file)?.at ?? run.at) === run.at;
    if (run.report !== undefined && !own(run.report)) return [...lines, "The JSON report and the heal log on disk are a later run's, which wrote its own over this one's: the summary is all there is of this run."].join("\n");
    if (run.report !== undefined) {
      try {
        const report = JSON.parse(await readFile(resolve(o.cwd, run.report), "utf8")) as JsonReport;
        lines.push("Tests in the report:");
        const visit = (suite: JsonReport) => {
          for (const spec of suite.specs ?? []) {
            for (const t of spec.tests ?? []) {
              const results = t.results ?? [];
              const errors = results.map((r) => r.error?.message?.split("\n")[0]).filter((m): m is string => m !== undefined && m !== "");
              lines.push(`- ${spec.file} › ${spec.title} [${t.projectName ?? "?"}]: ${results.map((r) => r.status).join(", ") || "no result"}${errors.length === 0 ? "" : `; errors: ${errors.join(" | ")}`}`);
              for (const a of t.annotations ?? []) if (a.type === "omniqa") lines.push(`  ${a.description ?? ""}`);
            }
          }
          for (const child of suite.suites ?? []) visit(child as JsonReport);
        };
        visit(report);
      } catch {
        lines.push("The JSON report is no longer on disk.");
      }
    }
    // The heal log is the last omniqa test's: a run that wrote another report (a sync's, the writer's) made none of it.
    const heals = own(RUN_REPORT) && run.report === RUN_REPORT ? healLines(await readFile(join(o.cwd, HEAL_LOG), "utf8").catch(() => "")).heals : "";
    if (heals !== "") lines.push("Heal log:", heals);
    return lines.join("\n");
  }

  let page: ReviewPage | undefined;
  const tools: AgentTool[] = [
    {
      name: "status",
      description: "The project at a glance: environments with tiers, projects, every test file with its titles and recorded steps, the knowledge base, the last runs with their failures, the pending changes.",
      schema: object({}),
      run: async () => renderStatus(await collectStatus(o.cwd, o.env)),
    },
    {
      name: "search_knowledge",
      description: "Full-text hits from the knowledge base (repo maps, crawled pages, memories); natural-language questions work. Each hit names its file and heading.",
      schema: object({ query: str("Words to look for"), limit: int("Hits at most (default 5)") }, ["query"]),
      run: async (a) => {
        if (index === undefined) throw new Error("no knowledge yet: run omniqa ingest or omniqa crawl first");
        const query = String(a.query);
        const hits = index.search(query, (a.limit as number | undefined) ?? 5);
        return [`${hits.length} hit${hits.length === 1 ? "" : "s"} for ${JSON.stringify(query)}`, ...renderHits(hits, 1500, query)].join("\n");
      },
    },
    {
      name: "read_knowledge",
      description: "A knowledge file by the path a hit names (relative to .omniqa/knowledge, e.g. repos/web/map.md or crawl/home.md).",
      schema: object({ path: str("Path relative to .omniqa/knowledge") }, ["path"]),
      run: (a) => readInside(knowledgeDir, resolve(knowledgeDir, String(a.path)), KNOWLEDGE_DIR),
    },
    {
      name: "list_tests",
      description: "Every test file with its titles and recorded steps.",
      schema: object({}),
      run: async () => {
        const s = await collectStatus(o.cwd, o.env);
        const files = s.suites.flatMap((d) => d.files);
        return files.length === 0 ? `no test files under ${s.testDir}/` : files.flatMap((f) => [`${f.file}: ${f.titles.length} tests, ${f.recordedSteps} recorded steps`, ...f.titles.map((t) => `  - ${t}`)]).join("\n");
      },
    },
    {
      name: "read_test",
      description: "A test file's source, by the path list_tests or status shows (relative to the project).",
      schema: object({ path: str("Path relative to the project, e.g. tests/smoke/login.e2e.ts") }, ["path"]),
      run: (a) => readInside(testDir, resolve(o.cwd, String(a.path)), config.testDir),
    },
    {
      name: "run_tests",
      description: "Run omniqa test (replayed or agentic as the environment's replay and noReplay say, replayed by default; heal on a miss where explore allows) on the given project, environment and files, and return the run summary. Takes minutes. Heal on a production-tier environment whose explore is off needs the user's confirmation.",
      schema: object({ project: str("A project of omniqa.config.ts (default: every project)"), env: str("A product.yaml environment (default: the first with explore on, dev tier first, else the first)"), files: { type: "array", items: { type: "string" }, description: "Test files or directories relative to the project (default: the whole suite)" }, heal: bool("Re-plan on a replay miss even where explore is off") }),
      run: async (a) => {
        const envName = a.env as string | undefined;
        if (a.heal === true && product !== undefined) {
          const { name, environment } = selectEnvironment(product, envName);
          // A production environment that explores heals like dev; only one whose explore is off asks first.
          if (environment.tier === "prod" && !environment.explore) {
            const confirmed = o.confirm === undefined ? false : await o.confirm(`Heal on the production-tier environment ${JSON.stringify(name)}? [y/N] `);
            if (!confirmed) throw new Error(`refused: --heal on the production-tier environment ${JSON.stringify(name)} needs your confirmation in omniqa chat`);
          }
        }
        const files = testFiles(o.cwd, config.testDir, a.files);
        // The run this call makes is told by its time: state.json keeps the last runs only, so the list need not grow.
        const before = (await readState(o.cwd)).lastRuns?.at(-1)?.at;
        const r = await cli(o.cwd, ["test", ...flag("--env", a.env), ...flag("--heal", a.heal), ...flag("--project", a.project), ...files], o.env);
        const run = (await readState(o.cwd)).lastRuns?.at(-1);
        if (run === undefined || run.at === before) throw new Error(reason(r.stderr, `omniqa test exited ${r.code} without a run summary`));
        return renderRun(run);
      },
    },
    {
      name: "explain_run",
      description: "An explanation of a recorded run (the last one by default) from its summary, the JSON report and the heal log, checked by a reviewer before it is returned.",
      schema: object({ index: int("0 for the last run, 1 for the one before, and so on") }),
      run: async (a) => {
        const runs = (await readState(o.cwd)).lastRuns ?? [];
        const i = (a.index as number | undefined) ?? 0;
        const run = i >= 0 ? runs.at(-1 - i) : undefined;
        if (run === undefined) throw new Error(runs.length === 0 ? "no recorded run yet: call run_tests first" : `only ${runs.length} recorded run${runs.length === 1 ? "" : "s"}; index must be below that`);
        const facts = await runFacts(run);
        const reviewed = await withReview<string>({
          create: async (feedback) => (await models.complete<{ explanation: string }>("chat", { system: system(skill), prompt: explainPrompt(facts, feedback), schema: EXPLANATION_SCHEMA })).explanation,
          review: (draft) => models.complete<ReviewVerdict>("reviewer", { system: system(reviewSkill), prompt: reviewPrompt(facts, draft), schema: REVIEW_SCHEMA }),
          transcript,
          label: "explain_run",
        });
        const outcome = reviewed.needsHuman ? `needs a human: the reviewer did not approve after ${reviewed.rounds} rounds; last feedback: ${reviewed.verdict.feedback}` : `reviewer approved after ${reviewed.rounds} round${reviewed.rounds === 1 ? "" : "s"}`;
        return `${reviewed.draft}\n(${outcome})`;
      },
    },
    {
      name: "read_plan",
      description: "The test plan tests/plan.md: suites and cases with type, priority, tiers, read-only or mutating, preconditions, the knowledge sections and routes each depends on, and whether the reviewer approved it and the user approved it.",
      schema: object({}),
      run: async () => {
        const plan = await readPlan(planFile);
        if (plan === undefined) return "no plan at tests/plan.md yet: run omniqa plan, or propose_plan here";
        return `Plan: ${renderPlanSummary(plan)}; ${planStateText((await readState(o.cwd)).plan)}\n\n${clip(await readFile(planFile, "utf8"))}`;
      },
    },
    {
      name: "read_coverage",
      description: "What is covered, from the test files first (every test with its plan id, tags and recorded steps, hand-written ones included), the plan (feature, tier, priority) and the last runs: the tree scheme part → feature → test file → test with status and last result, and why where a case needs a human, the uncovered scheme parts, routes and endpoints, the counts. Call it for any question about what is covered, what is not, or what a feature's tests are; a feature slug or a tier narrows it.",
      schema: object({ feature: str("A plan suite slug or a test file name, e.g. home"), tier: str("dev or production") }),
      run: async (a) => clip(await coverageText(o.cwd, { ...(a.feature === undefined ? {} : { feature: String(a.feature) }), ...(a.tier === undefined ? {} : { tier: String(a.tier) }) })),
    },
    {
      name: "propose_plan",
      description: "Run omniqa plan: the groundwork, the planner and the reviewer, leaving a new draft in tests/plan.md for the user to approve (omniqa plan --approve or omniqa init). With feedback, one planner round that revises the current plan. Takes minutes. Overwriting an approved plan needs the user's confirmation in omniqa chat. With add, appends the listed cases to the current plan instead (ids continue the suite's numbering, a new suite slug creates the suite, one planner round anchors them, the plan stays approved, no confirmation needed): the way to add a test for something specific the user names.",
      schema: object({ feedback: str("What the new plan must change, e.g. add a checkout suite (default: a fresh plan)"), add: { type: "array", description: "Cases to append instead of re-planning", items: object({ suite: str("The suite slug (a new one creates the suite)"), title: str("One sentence: the actor and the outcome, e.g. A guest sees the footer links"), type: str("e2e (default) or api"), tier: str("dev (default) or prod: the one tier the case runs on"), tags: { type: "array", items: { type: "string" }, description: "The case's one tag, the group it joins: [\"@auth\"] (default: the tag its suite's cases share). More only where the user names them" }, priority: str("P0, P1 (default) or P2"), note: str("A precondition or a hint for the writer") }, ["suite", "title"]) } }),
      run: async (a) => {
        const add = a.add as { suite: string; title: string; type?: string; tier?: string; tags?: string[]; priority?: string; note?: string }[] | undefined;
        if (add !== undefined && add.length > 0) {
          const outputs: string[] = [];
          for (const c of add) {
            const r = await cli(o.cwd, ["plan", "add", `${c.suite}: ${c.title}`, ...flag("--type", c.type), ...flag("--tier", c.tier), ...(c.tags ?? []).flatMap((t) => ["--tag", t]), ...flag("--priority", c.priority), ...flag("--note", c.note)], o.env);
            if (r.code !== 0) throw new Error(reason(r.stderr, `omniqa plan add exited ${r.code}`));
            outputs.push(r.stdout.trim());
          }
          return outputs.join("\n");
        }
        if ((await readState(o.cwd)).plan?.approvedAt !== undefined) {
          const confirmed = o.confirm === undefined ? false : await o.confirm("The plan in tests/plan.md is approved. Overwrite it with a new draft? [y/N] ");
          if (!confirmed) throw new Error("refused: the plan in tests/plan.md is approved; overwriting it with a new draft needs your confirmation in omniqa chat");
        }
        const r = await cli(o.cwd, ["plan", ...flag("--feedback", a.feedback)], o.env);
        if (r.code !== 0) throw new Error(r.stdout.trim().split("\n").at(-1) || reason(r.stderr, `omniqa plan exited ${r.code}`));
        return r.stdout.trim();
      },
    },
    {
      name: "review_plan_page",
      description: "Open the plan review page in the user's browser: tests/plan.md as a page with the cases by tier, kind and tag, a checkbox per group and case, a field per tag that renames it and a feedback box. Returns the url; Apply on the page writes the unchecked cases as skipped (a re-checked skipped case is planned again) and, with feedback, runs one planner round. Call it when the user wants to choose what gets covered.",
      schema: object({}),
      run: async () => {
        if (page !== undefined) return `the plan review page is already open at ${page.url}`;
        page = await reviewPage(o.cwd, { log, replan: async (feedback) => {
          const r = await cli(o.cwd, ["plan", "--feedback", feedback], o.env);
          log(r.code === 0 ? r.stdout.trim().split("\n").at(-1) ?? "plan revised" : reason(r.stderr, `omniqa plan exited ${r.code}`));
        } });
        return page.line;
      },
    },
    {
      name: "write_tests",
      description: "Run omniqa write: the test writer on the planned cases (all of them, or one suite, case or priority), each walked in a browser session on the dev tier, run once and judged by the reviewer; tests/plan.md and state.json follow. Takes minutes and model calls, so it needs the user's confirmation in omniqa chat. Returns the writer's summary.",
      schema: object({ suite: str("A suite slug of tests/plan.md"), case: str("A case id, e.g. home-1"), priority: str("P0, P1 or P2") }),
      run: async (a) => {
        const what = a.case !== undefined ? `case ${String(a.case)}` : a.suite !== undefined ? `suite ${String(a.suite)}` : a.priority !== undefined ? `the ${String(a.priority)} cases` : "every planned case";
        const confirmed = o.confirm === undefined ? false : await o.confirm(`Write tests for ${what} (model calls, minutes)? [y/N] `);
        if (!confirmed) throw new Error("refused: writing tests makes model calls and changes the test files; confirm it in omniqa chat");
        const r = await cli(o.cwd, ["write", ...flag("--suite", a.suite), ...flag("--case", a.case), ...flag("--priority", a.priority), "--no-persist"], o.env);
        if (r.code !== 0 && !/^write: /m.test(r.stdout)) throw new Error(reason(r.stderr, `omniqa write exited ${r.code}`));
        return r.stdout.trim();
      },
    },
    {
      name: "read_scheme",
      description: "The product scheme knowledge/scheme.md: the parts of the product, how they connect (which pages call which endpoints, which handlers touch which models, where auth sits), the entry points per actor, the data entities and the limitations, every statement with its source; first line: whether the reviewer approved it and the knowledge commit it describes. Read it first for any question about how something works.",
      schema: object({}),
      run: async () => {
        const text = await readFile(join(knowledgeDir, "scheme.md"), "utf8").catch(() => undefined);
        if (text === undefined) return "no scheme yet: run omniqa knowledge build";
        return `Scheme: ${schemeStateText((await readState(o.cwd)).knowledge ?? {})}\n\n${clip(text)}`;
      },
    },
    {
      name: "read_endpoints",
      description: "api/endpoints.md: the API calls the crawl observed, grouped by path prefix with the pages that call them, the status codes per actor (guest, each account) and whether they carried a cookie or an authorization header; with a prefix, only the groups under it.",
      schema: object({ prefix: str("A path prefix such as /api/v1/users (default: the whole file)") }),
      run: async (a) => {
        const text = await readFile(join(knowledgeDir, "api", "endpoints.md"), "utf8").catch(() => undefined);
        if (text === undefined) return "no api/endpoints.md yet: run omniqa knowledge build (it crawls the dev environment with network capture)";
        return endpointGroups(text, a.prefix as string | undefined);
      },
    },
    {
      name: "read_sync",
      description: "The report of the last sync (index 0) or an earlier one: the change set, the impact table, the knowledge rewritten, the tests healed, fixed, skipped or flagged, the model calls, where it was persisted. Call it for any question about what a product change did to the knowledge or the tests.",
      schema: object({ index: int("0 for the last sync, 1 for the one before, and so on") }),
      run: async (a) => {
        try {
          return await readSyncReport(o.cwd, (a.index as number | undefined) ?? 0, ", or run_sync here");
        } catch (err) {
          const message = (err as Error).message;
          if (message.startsWith("no sync recorded")) return message;
          throw err;
        }
      },
    },
    {
      name: "run_sync",
      description: "Run omniqa sync as a child: the pending webhook changes, two commits (from, to, repo), or `to` alone from the last synced commit (a deploy) of a repository of product.yaml; the knowledge, the impacted tests and the plan change on disk, nothing is persisted. Minutes and model calls, so it needs the user's confirmation in omniqa chat. Returns the sync's output; read_sync has the report.",
      schema: object({ from: str("The commit the change starts from (default with `to`: the last synced commit, else the commit the knowledge was built from; with neither `from` nor `to`: the pending changes omniqa serve recorded)"), to: str("The commit the change ends at (default: the repository's HEAD)"), repo: str("The repository name when product.yaml lists several") }),
      run: async (a) => {
        const what = a.from === undefined && a.to === undefined ? "on the pending changes" : `from ${a.from === undefined ? "the last synced commit" : String(a.from)} to ${a.to === undefined ? "HEAD" : String(a.to)}${a.repo === undefined ? "" : ` on ${String(a.repo)}`}`;
        const confirmed = o.confirm === undefined ? false : await o.confirm(`Run omniqa sync ${what} (model calls, minutes; the knowledge, the tests and the plan change on disk)? [y/N] `);
        if (!confirmed) throw new Error("refused: a sync makes model calls and rewrites the knowledge, the tests and the plan on disk; confirm it in omniqa chat");
        const r = await cli(o.cwd, ["sync", ...flag("--from", a.from), ...flag("--to", a.to), ...flag("--repo", a.repo), "--no-persist"], o.env);
        if (r.code !== 0 && !/^(sync|poll|pending|nothing to sync): /m.test(r.stdout)) throw new Error(reason(r.stderr, `omniqa sync exited ${r.code}`));
        return r.stdout.trim();
      },
    },
    {
      name: "read_visual",
      description: "The visual tests' two files as they are on disk: .omniqa/visual-pages.yaml (the sitemap or a list of pages, the paths left out, the mask selectors of live values) and .omniqa/visual-hooks.ts (the product's own code a capture runs for what cookies and localStorage cannot close: an age gate, a consent, a guide).",
      schema: object({}),
      run: () => readVisualFiles(o.cwd),
    },
    {
      name: "try_visual",
      description: "Capture one page as a visual run does, on one project, with the hooks file as it is on disk, keeping nothing. Says what a run would make of it (no baseline yet, passes, fails against its baseline and where, or skipped and why), what is still fixed over the page once the hooks ran (each layer's place, share of the screen and text, the selectors that find it alone, and its buttons and links with the page.getByRole call or selectors that find each alone), and whether an overlay keeps it scroll-locked; with twice, a second capture and the elements where the two differ. 10 to 60 seconds a capture.",
      schema: object({ page: str("A path of the environment (/pricing) or a whole url"), project: str("A web project of omniqa.config.ts (default: the first on Chrome)"), env: str("A product.yaml environment (default: the one a visual run takes)"), lang: str("The hreflang of a language version, which the hooks get as ctx.lang (default: the pages file's for that page)"), twice: bool("Capture the page twice and name what differs: candidates for mask") }, ["page"]),
      run: (a) => tryVisual({ cwd: o.cwd, env: o.env, page: String(a.page), ...(a.project === undefined ? {} : { project: String(a.project) }), ...(a.env === undefined ? {} : { environment: String(a.env) }), ...(a.lang === undefined ? {} : { lang: String(a.lang) }), twice: a.twice === true }),
    },
    {
      name: "write_visual",
      description: "Write .omniqa/visual-hooks.ts (file hooks) or .omniqa/visual-pages.yaml (file pages) whole, once the user answers yes to the change omniqa chat shows them. A pages file that does not parse is refused before the question; a hooks file that does not load, or whose default export is not { afterLoad, beforeShot }, after it, and the file is put back as it was. Call try_visual after it to see what the change does.",
      schema: object({ file: { type: "string", enum: ["hooks", "pages"], description: "hooks: .omniqa/visual-hooks.ts; pages: .omniqa/visual-pages.yaml" }, text: str("The whole new text of the file, what it keeps included") }, ["file", "text"]),
      run: (a) => writeVisual(o.cwd, a.file === "pages" ? "pages" : "hooks", String(a.text), o.confirm),
    },
    {
      name: "read_pending_changes",
      description: "The product changes omniqa serve received that nothing has synced yet.",
      schema: object({}),
      run: async () => {
        const changes = (await readState(o.cwd)).pendingChanges;
        return changes.length === 0 ? "no pending changes" : changes.map((c) => `${c.receivedAt} ${c.kind} on ${c.repo}${c.title === undefined ? "" : `: ${c.title}`}${c.url === undefined ? "" : ` (${c.url})`}`).join("\n");
      },
    },
  ];

  const onTool = o.onTool;
  const traced: AgentTool[] = onTool === undefined ? tools : tools.map((t) => ({ ...t, run: (args) => { onTool(t.name, args); return t.run(args); } }));
  return {
    ...(product === undefined ? {} : { product }),
    transcript,
    async ask(question, history = []) {
      const before = calls;
      const run = await runAgent({ role: "chat", skill, tools: traced, input: question, models, transcript, product, projects: config.projects, state: await readState(o.cwd), instructions, history, log: o.progress ?? log });
      const answer = run.status === "done" ? run.output : run.status === "budget" ? `stopped after ${run.steps.length} steps without an answer` : `the agent gave up: ${run.output}`;
      return { answer: redact(answer), status: run.status, tools: run.tools, calls: calls - before };
    },
    close: () => {
      index?.close();
      void page?.close();
    },
  };
}

/** `tools: status, search_knowledge · 3 model calls · transcript .omniqa/runs/…` */
export function toolsLine(a: QaAnswer, transcript?: string): string {
  return `tools: ${a.tools.join(", ") || "none"} · ${a.calls} model call${a.calls === 1 ? "" : "s"}${transcript === undefined ? "" : ` · transcript ${transcript}`}`;
}
