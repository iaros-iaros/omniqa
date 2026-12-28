import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describeAccount, describeProject, INDEX_FILE, KNOWLEDGE_DIR, loadConfig, loadProduct, openIndex, planPath, readPlan, readState, renderHits, renderPlanSummary, replayWords, type Environment, type JsonSchema } from "@omniqa/core";
import { failedSpecs } from "../commands/generate.ts";
import { coverageText } from "../commands/coverage.ts";
import { hasKnowledge, indexProject } from "../commands/reindex.ts";
import { reviewPage, type ReviewPage } from "../commands/plan-review.ts";
import { collectStatus, planStateText, renderStatus, schemeStateText } from "../commands/status.ts";
import { createQaAgent, readSyncReport, testFiles, toolsLine } from "../qa.ts";
import { dotenv, HEAL_LOG, reason, type JsonReport } from "../commands/test.ts";
import { ROUND_BUDGET, WRITER_ROUNDS } from "../writer.ts";
import type { Tool } from "./server.ts";
import { DEFAULT_TITLE, openSession, type Session } from "./session.ts";

/** The built CLI next to this file's package. The long-running tools run it as a child, so the runner's inherited stdout never reaches the protocol stream and every flag keeps its CLI meaning. */
const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function cli(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--no-env-file", CLI, ...args], { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, stderr });
    });
  });
}

/** CLI flags from a tool argument: nothing when unset or false, the bare flag for true, flag and value otherwise. */
const flag = (name: string, value: unknown): string[] => (value === undefined || value === false ? [] : value === true ? [name] : [name, String(value)]);

const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description });
const bool = (description: string): JsonSchema => ({ type: "boolean", description });
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });

const ENV = str("product.yaml environment (default: the first with explore on, dev tier first, else the first)");
const PROJECT = str("A project of omniqa.config.ts (default: every project for omniqa_test, the first one elsewhere)");
const ALLOW = str("Name of an environment whose explore flag is off, to allow first runs and heals on it this once; logged");

/** An optional string argument, validated by the schema already. */
const opt = (v: unknown): string | undefined => (v === undefined ? undefined : String(v));

const envFlags = (e: Environment) => [e.tier, ...(e.mutations ? [] : ["read-only"]), `explore ${e.explore ? "on" : "off"}`, `replay ${replayWords(e)}`, ...(e.deny.length === 0 ? [] : [`deny: ${e.deny.join(", ")}`])].join(", ");

export function createTools(cwd: string, log: (line: string) => void): { tools: Tool[]; close(): Promise<void> } {
  let session: Session | undefined;
  let page: ReviewPage | undefined;
  const open = (): Session => {
    if (session === undefined) throw new Error("no browser session is open; call omniqa_open first");
    return session;
  };
  const tools: Tool[] = [
    {
      name: "omniqa_product",
      description: "The product under test from .omniqa/product.yaml and omniqa.config.ts: name, environments with url, tier and flags (read-only when mutations is off), projects, roles, and the account names with their field names (never the values).",
      inputSchema: object({}),
      async run() {
        const env = { ...dotenv(cwd), ...process.env };
        const config = await loadConfig(cwd);
        const product = await loadProduct(cwd, env);
        return [
          `product: ${product.name}`,
          "environments:",
          ...Object.entries(product.environments).map(([n, e]) => `  ${n}: ${e.url} (${envFlags(e)})`),
          `projects: ${config.projects.map(describeProject).join(", ")}`,
          `roles: ${product.roles.join(", ") || "none"}`,
          `accounts: ${Object.keys(product.accounts).map((n) => describeAccount(product, n)).join(", ") || "none"}`,
        ].join("\n");
      },
    },
    {
      name: "omniqa_search",
      description: "Full-text hits from the knowledge base (.omniqa/knowledge: repo maps, crawled pages, memories of earlier runs), the index rebuilt first the way omniqa test does. Natural-language questions work.",
      inputSchema: object({ query: str("Words to look for"), limit: int("Hits at most (default 5)") }, ["query"]),
      async run(a) {
        if (!hasKnowledge(cwd)) throw new Error("no knowledge yet: run omniqa ingest or omniqa crawl first");
        await indexProject(cwd);
        const index = openIndex(join(cwd, INDEX_FILE));
        try {
          const query = String(a.query);
          const hits = index.search(query, (a.limit as number | undefined) ?? 5);
          return [`${hits.length} hit${hits.length === 1 ? "" : "s"} for ${JSON.stringify(query)}`, ...renderHits(hits, 1500, query)].join("\n");
        } finally {
          index.close();
        }
      },
    },
    {
      name: "omniqa_status",
      description: "omniqa status: environments with tiers, projects, every test file with its titles and recorded steps, the knowledge base and its index, the last runs with their failures and heals, the pending product changes.",
      inputSchema: object({}),
      run: async () => renderStatus(await collectStatus(cwd, { ...dotenv(cwd), ...process.env })),
    },
    {
      name: "omniqa_plan",
      description: "The test plan tests/plan.md as omniqa plan wrote it (or a human edited it): one table per suite with each case's type, priority, tiers, read-only or mutating, preconditions, knowledge sections and routes; first line: the counts and whether it is approved or a draft.",
      inputSchema: object({}),
      async run() {
        const file = planPath(join(cwd, (await loadConfig(cwd)).testDir));
        const plan = await readPlan(file);
        if (plan === undefined) throw new Error("no plan at tests/plan.md yet: run omniqa plan");
        return `Plan: ${renderPlanSummary(plan)}; ${planStateText((await readState(cwd)).plan)}\n\n${await readFile(file, "utf8")}`;
      },
    },
    {
      name: "omniqa_plan_review",
      description: "omniqa plan review: open tests/plan.md as a page in the user's browser (the cases by tier, kind and tag, a checkbox per group and case, live counts, a field per tag that renames it, a feedback box) and return its url. Apply on the page writes the unchecked cases as skipped (a re-checked skipped case is planned again) and, with feedback, runs one planner round; the page lives as long as this server. The writer writes a skipped case only when a case id names it.",
      inputSchema: object({}),
      async run() {
        if (page !== undefined) throw new Error(`a plan review page is already open at ${page.url}`);
        page = await reviewPage(cwd, { log, replan: async (feedback) => {
          const r = await cli(cwd, ["plan", "--feedback", feedback]);
          log(r.code === 0 ? r.stdout.trim().split("\n").at(-1) ?? "plan revised" : reason(r.stderr, `omniqa plan exited ${r.code}`));
        } });
        return page.line;
      },
    },
    {
      name: "omniqa_coverage",
      description: "omniqa coverage: the tree scheme part → feature → test file → test with status, tags, recorded steps and last result, and why where a case needs a human (the test files first, then the plan and the last runs), the uncovered scheme parts, routes and endpoints, the counts; feature or tier narrow it. Read-only: omniqa plan add and omniqa coverage --page add tests.",
      inputSchema: object({ feature: str("A plan suite slug or a test file name, e.g. home"), tier: str("dev or prod") }),
      run: (a) => coverageText(cwd, { ...(a.feature === undefined ? {} : { feature: String(a.feature) }), ...(a.tier === undefined ? {} : { tier: String(a.tier) }) }),
    },
    {
      name: "omniqa_scheme",
      description: "The product scheme .omniqa/knowledge/scheme.md as omniqa knowledge build wrote it: the parts of the product, how they connect, the entry points per actor, the data entities and the limitations, every statement with its source; first line: approved, draft or needs a human, with the knowledge commit it describes.",
      inputSchema: object({}),
      async run() {
        const text = await readFile(join(cwd, KNOWLEDGE_DIR, "scheme.md"), "utf8").catch(() => undefined);
        if (text === undefined) throw new Error("no scheme at .omniqa/knowledge/scheme.md yet: run omniqa knowledge build");
        return `Scheme: ${schemeStateText((await readState(cwd)).knowledge ?? {})}\n\n${text}`;
      },
    },
    {
      name: "omniqa_sync",
      description: "The report of the last omniqa sync (index for an earlier one): the change set, the impact table, the knowledge rewritten, the tests healed, fixed, skipped or flagged, the model calls and where it was persisted. Read-only; omniqa sync itself runs from the shell, omniqa serve or a schedule.",
      inputSchema: object({ index: int("0 for the last sync, 1 for the one before, and so on") }),
      run: (a) => readSyncReport(cwd, (a.index as number | undefined) ?? 0, ""),
    },
    {
      name: "omniqa_ask",
      description: "One question to the QA agent (omniqa ask): it answers from the status, the knowledge base, the tests on disk and the recorded runs, running tools as it goes; it can run tests and explain a run behind a reviewer, and never heals on a production-tier environment whose explore is off. Returns the answer, the tools it used and the model calls; the transcript lands under .omniqa/runs/.",
      inputSchema: object({ question: str("The question, e.g. what is covered and what failed last?") }, ["question"]),
      async run(a) {
        const agent = await createQaAgent({ cwd, env: { ...dotenv(cwd), ...process.env }, log });
        try {
          const answer = await agent.ask(String(a.question));
          return `${answer.answer}\n\n${toolsLine(answer)}`;
        } finally {
          agent.close();
        }
      },
    },
    {
      name: "omniqa_write",
      description: "omniqa write: the test writer on the planned cases of tests/plan.md (filtered by suite, case, priority, tier or type): each case is walked in a browser session on its own tier (a prod case on a production-tier environment that explores), written as one test() with the tags of its row, run once and judged by the reviewer; tests/plan.md and state.json follow. Returns the writer's summary. Minutes and model calls; dryRun lists the cases instead.",
      inputSchema: object({ suite: str("A suite slug"), case: str("A case id, e.g. home-1"), priority: str("P0, P1 or P2"), tier: str("dev or prod"), type: str("e2e or api"), env: str("The environment for the cases of its tier: the dev ones, or the production-only ones where it explores (default: each tier's first exploring environment)"), project: PROJECT, budget: int(`Model calls at most for this run (default: the worst case, ${WRITER_ROUNDS} rounds of ${ROUND_BUDGET} for every selected case, so a run is not stopped by it; a round whose writer and session reach ${ROUND_BUDGET} calls ends its case: needs a human, with its last reviewed draft if it has one)`), dryRun: bool("List the cases in writing order and stop"), persist: bool("Commit the written files on the branch under test, or open a PR (default: on in CI)") }),
      async run(a) {
        const r = await cli(cwd, ["write", ...flag("--suite", a.suite), ...flag("--case", a.case), ...flag("--priority", a.priority), ...flag("--tier", a.tier), ...flag("--type", a.type), ...flag("--env", a.env), ...flag("--project", a.project), ...flag("--budget", a.budget), ...flag("--dry-run", a.dryRun), ...(a.persist === undefined ? [] : [a.persist === true ? "--persist" : "--no-persist"])]);
        if (!/^write: /m.test(r.stdout)) throw new Error(reason(r.stderr, `omniqa write exited ${r.code}`));
        return r.stdout.trim();
      },
    },
    {
      name: "omniqa_test",
      description: "Run the suite, or the given files, with omniqa test: replayed or agentic as the environment's replay and noReplay say (replayed by default, the models asked only where a recording is missing or misses; agentic: every step and assert through the models), heal on a miss where explore allows. Returns passed, failed, skipped, each failure's first error line and the heal lines. A real suite takes minutes.",
      inputSchema: object({ project: PROJECT, env: ENV, files: { type: "array", items: { type: "string" }, description: "Test files or directories relative to the project (default: the whole suite)" }, heal: bool("Re-plan on a replay miss even where explore is off"), allowExplore: ALLOW }),
      async run(a) {
        const files = testFiles(cwd, (await loadConfig(cwd)).testDir, a.files);
        const report = join(cwd, "test-results", "omniqa-mcp.json");
        const healLog = join(cwd, HEAL_LOG);
        await rm(report, { force: true });
        await rm(healLog, { force: true });
        const r = await cli(cwd, ["test", ...flag("--env", a.env), ...flag("--heal", a.heal), ...flag("--allow-explore", a.allowExplore), ...flag("--project", a.project), "--reporter=json", ...files], { OMNIQA_JSON_OUTPUT_FILE: report, OMNIQA_HEAL_LOG: healLog });
        let json: JsonReport;
        try {
          json = JSON.parse(await readFile(report, "utf8")) as JsonReport;
        } catch {
          throw new Error(reason(r.stderr, `omniqa test exited ${r.code} without a report`));
        }
        const s = json.stats;
        const failed = [...failedSpecs(json)].map(([key, error]) => `  - ${key.replace("\n", " › ")}: ${error}`);
        const heals = (await readFile(healLog, "utf8").catch(() => "")).trim();
        return [
          `${s.expected} passed, ${s.unexpected} failed, ${s.flaky} flaky, ${s.skipped} skipped in ${Math.round(s.duration / 100) / 10} s (omniqa test exited ${r.code})`,
          ...(failed.length === 0 ? [] : ["Failed:", ...failed]),
          ...(heals === "" ? [] : ["Heals:", ...heals.split("\n").map((l) => `  ${l}`)]),
        ].join("\n");
      },
    },
    {
      name: "omniqa_generate",
      description: "omniqa generate: write agent.do tests from the crawl (fromCrawl), a markdown ticket file (ticket) or a plain-English scenario, run each once on the environment so its recording exists, keep what passed. Returns the written files and the dropped titles.",
      inputSchema: object({ fromCrawl: bool("A smoke suite from .omniqa/knowledge/crawl: every route loads, forms submit, one flow per feature"), ticket: str("Path of a markdown ticket file: one test per acceptance criterion"), scenario: str("One or two tests for this plain-English scenario"), project: PROJECT, env: ENV, maxTests: int("Cap for the crawl suite's model-proposed tests (default 12)"), force: bool("Overwrite generated files that already exist"), allowExplore: ALLOW }),
      async run(a) {
        // The scenario follows "--": its words are a scenario whatever they look like, never a flag of the command.
        const r = await cli(cwd, ["generate", ...flag("--from-crawl", a.fromCrawl), ...flag("--from-ticket", a.ticket), ...flag("--project", a.project), ...flag("--env", a.env), ...flag("--max-tests", a.maxTests), ...flag("--force", a.force), ...flag("--allow-explore", a.allowExplore), ...(a.scenario === undefined ? [] : ["--", String(a.scenario)])]);
        // The runner's list reporter precedes the summary on stdout (the CLI inherits it); the summary starts at the `generated` line.
        const at = r.stdout.search(/^generated \d+ tests? in \d+ files? on /m);
        if (at < 0) throw new Error(reason(r.stderr, `omniqa generate exited ${r.code}`));
        return r.stdout.slice(at).trim();
      },
    },
    {
      name: "omniqa_crawl",
      description: "omniqa crawl: a read-only crawl of an environment into .omniqa/knowledge/crawl (same-origin links only, logged in as the crawl account), then the index is rebuilt. Returns the page counts and the changed-pages summary.",
      inputSchema: object({ env: ENV, maxPages: int("Page budget (default: crawl.max_pages, 50)") }),
      async run(a) {
        const r = await cli(cwd, ["crawl", ...flag("--env", a.env), ...flag("--max-pages", a.maxPages)]);
        if (r.code !== 0) throw new Error(reason(r.stderr, `omniqa crawl exited ${r.code}`));
        const changed = (await readFile(join(cwd, KNOWLEDGE_DIR, "crawl", "changed-pages.md"), "utf8").catch(() => "")).trim();
        return [r.stdout.trim(), changed].filter((s) => s !== "").join("\n\n");
      },
    },
    {
      name: "omniqa_open",
      description: "Open one browser session on an environment to author a test through OmniQA's own executor: a context with the project's device at the environment url, logged in as a product.yaml account when given. One session at a time; omniqa_close ends it. The environment's explore flag and deny list apply exactly as in omniqa test, so on an explore-off environment a step is refused instead of planned.",
      inputSchema: object({ env: ENV, project: PROJECT, account: str("A product.yaml account to log in as, through the login form at crawl.login_path (default /login); refused where something covers the form that a visitor answers first: omniqa_login after the step that answers it"), title: str(`The test title, which keys the recording (default: ${DEFAULT_TITLE})`), allowExplore: ALLOW }),
      async run(a) {
        if (session !== undefined) throw new Error("a browser session is already open; call omniqa_close first");
        session = await openSession({ cwd, env: opt(a.env), project: opt(a.project), account: opt(a.account), title: opt(a.title), allowExplore: opt(a.allowExplore), log });
        return session.banner;
      },
    },
    {
      name: "omniqa_login",
      description: "Log the open session in as a product.yaml account through the login form at crawl.login_path, as a test's logIn does: for a product whose login form something covers until a visitor answers it (a cookie or an age notice), where omniqa_open's account is refused. Open without an account, answer the notice with omniqa_do, then log in here; the spec keeps the login where it stood.",
      inputSchema: object({ account: str("A product.yaml account") }, ["account"]),
      run: (a) => open().logIn(String(a.account)),
    },
    {
      name: "omniqa_do",
      description: "Perform one test step in English on the open session through the executor model (agent.do), as a first run does. Returns the agent's report, the recorded actions and the page url and title.",
      inputSchema: object({ intent: str('One step, e.g. "add the first product to the cart and go to checkout"') }, ["intent"]),
      run: (a) => open().do(String(a.intent)),
    },
    {
      name: "omniqa_assert",
      description: "Verify a claim about the visible page through the verifier model (agent.assert). Returns the verdict and the evidence: a quote of the page or, with timeout, what appeared since the step before (appeared: 1 × div words left; gone: moving: one more block that shows words on the left, and nothing left that kept moving meanwhile); a claim the page does not prove is an error. A line `nothing recorded` before it says that the quoted words stood on the page while the result was still awaited, so a later run has nothing to wait for. With timeout, for a result the product is still making or makes anew on every run (a reply, a generated picture): the page is looked at again until the claim holds, the time is up or nothing on the page is still being made, and the spec's assert keeps the timeout.",
      inputSchema: object({ claim: str('One claim about the visible page, e.g. "the cart shows exactly one item"'), timeout: int("How long the claim may take to come true, in milliseconds (180000 for three minutes); leave it out for a claim the page proves now") }, ["claim"]),
      run: (a) => open().assert(String(a.claim), a.timeout === undefined || a.timeout === null ? undefined : Number(a.timeout)),
    },
    {
      name: "omniqa_snapshot",
      description: "The open session's page as the executor sees it: url and title, the numbered element table and the visible text.",
      inputSchema: object({}),
      run: () => open().snapshot(),
    },
    {
      name: "omniqa_close",
      description: "Close the session and return a ready-to-save omniqa/test spec built from the do and assert calls that succeeded, plus their recording entries. Saved as tests/<tier>/e2e/<name>.e2e.ts and tests/__recordings__/<tier>/e2e/<name>.json (the tier the session ran on: dev or prod), the first omniqa test run replays them with zero model calls.",
      inputSchema: object({}),
      async run() {
        const s = open();
        session = undefined;
        return s.close();
      },
    },
  ];
  return {
    tools,
    async close() {
      const s = session;
      session = undefined;
      await s?.close().catch(() => undefined);
      await page?.close();
      page = undefined;
    },
  };
}
