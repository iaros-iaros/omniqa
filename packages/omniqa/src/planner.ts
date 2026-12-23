import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { accountNotes, ACCOUNTS_FILE, buildPlan, carryStatuses, currentRef, describeAccount, readProduct, testsKnowledgeFile, caseNumbering, changeHunks, changeSetLines, checkPlan, chunkMarkdown, docSources, draftProblems, INDEX_FILE, onlyOn, KNOWLEDGE_DIR, leftOutLines, MAX_LEFT_OUT, openIndex, parsePlan, PLAN_SCHEMA, planPath, productSummary, readCrawl, readInstructions, readPlan, readState, recordedCommit, renderHits, renderPlan, renderPlanSummary, REVIEW_SCHEMA, runAgent, testIds, TIERS, writePlan, type AgentTool, type ChangeSet, type CrawlPage, type JsonSchema, type Models, type OmniqaConfig, type Plan, type PlanCase, type PlanContext, type DraftCase, type PlanDraft, type Product, type ReviewVerdict, type Tier, type Transcript } from "@omniqa/core";
import { signsIn } from "@omniqa/web";
import { hasKnowledge, indexProject } from "./commands/reindex.ts";
import { newCaseDevices } from "./devices.ts";
import { adminLine, loadAdmin } from "./admin.ts";
import { loadSkill } from "./skills.ts";

export interface PlannerOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  config: OmniqaConfig;
  product: Product;
  models: Models;
  transcript: Transcript;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface Planner {
  /** One run of the writer role; resolves with the plan its last successful `write_plan` wrote to tests/plan.md. `leftOut`: what the previous plan left out, shown with it. */
  draft(feedback?: string, previous?: Plan, leftOut?: string[]): Promise<Plan>;
  /** What the last draft left out of its plan, in the planner's words (that `write_plan`'s leftOut): a line each, none where it left nothing out. */
  leftOut(): string[];
  /** One reviewer verdict on the plan, against the routes and the knowledge outline. */
  review(plan: Plan): Promise<ReviewVerdict>;
  /** One writer-role round that fills the knowledge sections and routes of planned cases the user added (`knowledge: user-added`); resolves with the ids it anchored, the others keep the marker. */
  anchor(ids: string[]): Promise<string[]>;
  /** What the reviewer sees besides the plan: scope, environments, routes, knowledge files with their sections. */
  facts(): Promise<string>;
  close(): void;
}

/** The planner spent every step and wrote no plan: nothing in the project is to be fixed, so a stage says to run again. */
export class OutOfSteps extends Error {}

/** What a run's steps went to, the most used tool first: `search_knowledge 9, read_knowledge 5`. */
function spent(steps: { tool?: string }[]): string {
  const counts = new Map<string, number>();
  for (const s of steps) counts.set(s.tool ?? "no tool", (counts.get(s.tool ?? "no tool") ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([tool, n]) => `${tool} ${n}`).join(", ");
}

/** The planner needs room for a whole plan in one decision. */
export const PLAN_MAX_TOKENS = 16_000;
/**
 * The model calls of one planning round, as many as the knowledge creator's, which reads the same knowledge: the product, the
 * routes, some twenty files and searches, write_plan and a second write_plan after its problems. A cap, since every call sends
 * again all that was read: the 16 calls of one real round took 320k input tokens, 24 full ones take about 900k.
 */
export const PLAN_BUDGET = 24;
/** The cases one answer holds with room to spare: a longer plan is written in parts, write_plan and then add_suites. */
const PLAN_PART = 40;
/**
 * The calls a plan of the team's own tests gets on top of PLAN_BUDGET: each flow they check is a case, past the size limit,
 * and a long plan is written in parts. ponytail: a fixed room, some 300 cases; from the count of their tests if a suite is larger.
 */
export const PLAN_PART_CALLS = 8;
/** An anchoring round reads a few knowledge files and calls anchor_cases once. */
export const ANCHOR_BUDGET = 8;
const MAX_FILE = 16_000;
/** The knowledge outline is one line per file; a knowledge base of a hundred crawled pages and their guest views is 10 KB. */
const MAX_OUTLINE = 60_000;
/** The crawl's own index and diff: listed nowhere in the reviewer's facts, so a case may not cite them either. */
const BOOKKEEPING = /(^|\/)(index|changed-pages)\.md$/;

const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description });
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const clip = (text: string) => (text.length <= MAX_FILE ? text : `${text.slice(0, MAX_FILE)}\n… truncated: ${text.length - MAX_FILE} more characters`);

async function markdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => join(e.parentPath, e.name).slice(dir.length + 1).split(sep).join("/")).toSorted();
}

/** One line per knowledge file with its sections; the crawl's own index and diff are bookkeeping, not sections a case can depend on. */
async function knowledgeOutline(knowledgeDir: string): Promise<string> {
  const lines: string[] = [];
  for (const rel of (await markdownFiles(knowledgeDir)).filter((f) => !BOOKKEEPING.test(f))) {
    const text = await readFile(join(knowledgeDir, rel), "utf8");
    const sections = chunkMarkdown(text, rel).map((c) => c.heading).filter((h) => h !== rel && !text.startsWith(`# ${h}`));
    lines.push(`- ${rel}${sections.length === 0 ? "" : ` › ${sections.join("; ")}`}`);
  }
  const joined = lines.join("\n");
  return joined.length <= MAX_OUTLINE ? joined : `${joined.slice(0, MAX_OUTLINE)}\n… truncated`;
}

/** A citation as the plan writes it: the separator ` › ` whatever the model emitted (a literal `\u203a`, a `>`, stray spaces). */
export const normalizeRef = (ref: string): string => ref.replace(/\\u203a/gi, "›").replace(/\s*(›|>)\s*/, " › ").trim();

/** A citation as the plan writes it, of the page where the knowledge build keeps it now (`currentRef`). */
const cite = (knowledgeDir: string) => (ref: string): string => currentRef(knowledgeDir, normalizeRef(ref));

/** Why a case's knowledge references cannot stand: the crawl's bookkeeping, a file outside the knowledge directory or missing, a route without a slash. */
export function referenceProblems(knowledgeDir: string, c: { id: string; knowledge: string[]; routes: string[] }): string[] {
  const problems: string[] = [];
  for (const ref of c.knowledge) {
    const cited = (ref.split(" › ")[0] as string).trim();
    const target = resolve(knowledgeDir, cited);
    if (BOOKKEEPING.test(cited)) problems.push(`case ${c.id}: ${cited} is the crawl's bookkeeping, not a section; cite the page file (crawl/<route>.md) instead`);
    else if (!target.startsWith(knowledgeDir + sep) || !existsSync(target)) problems.push(`case ${c.id}: knowledge file ${cited} does not exist under ${KNOWLEDGE_DIR}`);
  }
  for (const route of c.routes) if (!route.startsWith("/")) problems.push(`case ${c.id}: route ${route} must start with /`);
  return problems;
}

/** The routes of the crawled pages whose forms have a password field. */
const passwordRoutes = (pages: Pick<CrawlPage, "route" | "forms">[]): string[] => [...new Set(pages.filter((p) => p.forms.some((f) => /(?:fields: |, )password "/.test(f))).map((p) => p.route))];

/**
 * How a test can sign in here, for the planner (read_product) and the plan's reviewer (its facts), so that no case is suggested which
 * the writer cannot write: as an account of product.yaml (the logIn fixture); without one only by typing what a user types, never a
 * password (the executor's element table leaves password fields out), so a password field the crawl saw rules every signed-in case out.
 * ponytail: the crawled pages decide; a login page the guest crawl never reached (no link leads there) reads as "no password field"
 * and the planner is sent to the knowledge. Crawl crawl.login_path as a seed when a plan is misled by that.
 */
/** What checkPlan holds a plan to: the kinds on, each environment's tier and switch, where the accounts that say so exist. */
const planContext = (product: Product, config: OmniqaConfig): PlanContext => ({
  scope: config.scope,
  environments: Object.fromEntries(Object.entries(product.environments).map(([n, e]) => [n, { tier: e.tier, mutations: e.mutations }])),
  ...(product.accountEnvironments === undefined ? {} : { accounts: product.accountEnvironments }),
});

/** The line that says what the product's admin does for a test and as which account, where the project has `.omniqa/admin.ts`: a flow that needs an action is planned by it. */
async function adminFacts(cwd: string, product: Pick<Product, "accounts">): Promise<string[]> {
  const admin = await loadAdmin(cwd);
  if (admin === undefined) return [];
  // The actions run where their account does: without it no flow is planned on them, and the plan says what would allow one.
  const runs = product.accounts[admin.account] === undefined ? `No test can run them yet: they sign in as the account ${admin.account}, which ${ACCOUNTS_FILE} does not have` : `They sign in as the account ${admin.account}, on a tier where it exists`;
  return [`${adminLine(admin.actions)}. ${runs}`];
}

export function signInFacts(product: Pick<Product, "accounts" | "accountEnvironments">, pages: Pick<CrawlPage, "route" | "forms">[]): string {
  // The login step signs in with what an account holds, a password or a one-time code; an account with neither is one no test signs in as.
  const accounts = Object.keys(product.accounts).filter((name) => signsIn(product.accounts[name] as Record<string, string>));
  const idle = Object.keys(product.accounts).filter((name) => !accounts.includes(name));
  // An account that exists on some environments only (its preloaded data is there and nowhere else) is signed in as there alone.
  const some = accounts.filter((name) => product.accountEnvironments?.[name] !== undefined);
  const where = some.length === 0 ? "" : ` ${some.map((name) => `${name} is ${onlyOn(product, name)}`).join("; ")}: a case signs in as ${some.length === 1 ? "it" : "each"} on a tier of its environments alone.`;
  if (accounts.length > 0) return `Sign-in: a test signs in as a product.yaml account (${accounts.join(", ")}) through its login step; a case names the account in its preconditions (account ${accounts[0]}).${where}${idle.length === 0 ? "" : ` No test signs in as ${idle.join(", ")}: ${idle.length === 1 ? "it holds" : "they hold"} no password and no one-time code.`}`;
  const none = `product.yaml has no account${idle.length === 0 ? "" : ` a test signs in as (${idle.join(", ")} ${idle.length === 1 ? "holds" : "hold"} no password and no one-time code)`}`;
  const seen = passwordRoutes(pages);
  if (seen.length > 0) return `Sign-in: ${none} and the login takes a password (the crawl saw a password field on ${seen.join(", ")}), which a test never types: no case with a signed-in actor can be written until an account is added to .omniqa/test-accounts.yaml.`;
  return `Sign-in: ${none}, so a test signs in only by typing what a user types, and it never types a password. The crawl saw no password field: where the knowledge shows a login without one and states values known in advance (a seeded user's phone and a fixed one-time code), a case may sign in that way, on the tiers where those values hold.`;
}

export function planPrompt(product: Product, config: OmniqaConfig, feedback?: string, previous?: Plan, leftOut: string[] = []): string {
  const tiers = [...new Set(Object.values(product.environments).map((e) => e.tier))].join(" and ");
  const lines = [`Write the test plan for ${product.name}: suites and cases for the ${tiers} tier${tiers.includes(" and ") ? "s, each case on one of them," : ""} and the scope e2e${config.scope.api ? " and api" : ""}. Use read_product, list_routes, search_knowledge and read_knowledge to ground every case, then call write_plan once with the whole plan (one of more than ${PLAN_PART} cases in parts: write_plan with the first suites, add_suites with the rest) and finish with a short summary of what it covers.`];
  const own = (product.test_repos ?? []).map(testsKnowledgeFile);
  if (own.length > 0) lines.push("", `The tests the team already has, apart from the product's, are listed by their titles in ${own.join(", ")}: read ${own.length === 1 ? "it" : "them"} with read_knowledge. Each flow they check that a test can do here is a case, past the plan's size limit where need be; the flows no test can do here are in leftOut, a line for each reason. Where a suite was read whole, its file starts with how its tests use accounts and test data: use each account as they do, and test what deletes an account the way they do.`);
  if (feedback !== undefined) lines.push("", `Feedback on your previous plan: ${feedback}`);
  const excluded = (previous?.suites ?? []).flatMap((s) => s.cases).filter((c) => c.status === "skipped");
  if (excluded.length > 0) lines.push("", "Excluded by the user on the plan review page (do not plan these again):", ...excluded.map((c) => `- ${c.title}`));
  if (previous !== undefined) lines.push("", "Your previous plan (tests/plan.md):", renderPlan(previous).trimEnd());
  // A revision is a whole plan again, its leftOut included: what still holds is said again, and what the plan now covers is dropped.
  if (previous !== undefined && leftOut.length > 0) lines.push("", "Left out of your previous plan (leftOut):", ...leftOut.map((line) => `- ${line}`));
  return lines.join("\n");
}

export const reviewPrompt = (facts: string, planText: string): string => `${facts}\n\nPlan to review (tests/plan.md):\n${planText.trimEnd()}`;

/** The anchoring round's task: the user-added cases with their suites, and the suites' other cases as the pattern to follow. */
export function anchorPrompt(plan: Plan, ids: string[]): string {
  const all = plan.suites.flatMap((s) => s.cases.map((c) => ({ s, c })));
  const targets = all.filter(({ c }) => ids.includes(c.id));
  const siblings = all.filter(({ s, c }) => !ids.includes(c.id) && targets.some((t) => t.s.slug === s.slug));
  return [
    "Anchor these cases the user added to tests/plan.md: for each, name the knowledge sections (as search_knowledge and read_knowledge name them, e.g. crawl/home.md › Page) and the routes (from list_routes) it depends on, the way the suite's other cases do, then call anchor_cases once with every case you could anchor and finish with one line. Leave out a case the knowledge does not cover.",
    "",
    "Cases to anchor:",
    ...targets.map(({ s, c }) => `- ${c.id} (suite ${s.slug} — ${s.title}; ${c.type}; tiers ${c.tiers.join(", ")}; preconditions: ${c.preconditions || "none"}): ${c.title}`),
    "",
    "Other cases of the same suites, with their knowledge and routes:",
    ...(siblings.length === 0 ? ["- none"] : siblings.map(({ c }) => `- ${c.id}: ${c.title} — knowledge: ${c.knowledge.join("; ") || "none"} — routes: ${c.routes.join(", ") || "none"}`)),
  ].join("\n");
}

/** The writer role on the kernel with the shipped test-plan skill and the tools read_product, search_knowledge, read_knowledge, list_routes, write_plan and add_suites; the reviewer role judges with review-plan. */
export async function createPlanner(o: PlannerOptions): Promise<Planner> {
  const log = o.log ?? (() => undefined);
  const now = o.now ?? (() => new Date());
  const skill = await loadSkill("test-plan");
  const reviewSkill = await loadSkill("review-plan");
  const instructions = await readInstructions(o.cwd);
  const knowledgeDir = join(o.cwd, KNOWLEDGE_DIR);
  const crawlDir = join(knowledgeDir, "crawl");
  const file = planPath(join(o.cwd, o.config.testDir));
  let index: ReturnType<typeof openIndex> | undefined;
  if (hasKnowledge(o.cwd)) {
    await indexProject(o.cwd);
    index = openIndex(join(o.cwd, INDEX_FILE));
  }
  const ctx = planContext(o.product, o.config);

  /** The routes of the crawl, then those of each further environment the groundwork crawled (crawl/<name>/): what production shows and the stage lacks is among them. */
  async function routes(): Promise<string> {
    const list = (pages: CrawlPage[]) => pages.map((p) => `- \`${p.route}\` — ${p.title || "(no title)"} (${p.elements.length} elements, ${p.forms.length} forms)`).join("\n");
    const pages = await readCrawl(crawlDir).catch(() => []);
    // The first environment owns crawl/ and may have given a guest no page: the others' pages are listed all the same.
    const lines = pages.length === 0 ? [] : [list(pages)];
    for (const [name, e] of Object.entries(o.product.environments)) {
      const own = await readCrawl(join(crawlDir, name)).catch(() => []);
      if (own.length > 0) lines.push(`On ${name} (${e.tier}), its pages cited as crawl/${name}/<page>.md:`, list(own));
    }
    return lines.length === 0 ? "no crawl yet: the plan can only rely on the repository maps and the documentation" : lines.join("\n");
  }

  const outline = () => knowledgeOutline(knowledgeDir);
  const signIn = async (): Promise<string> => signInFacts(o.product, await readCrawl(crawlDir).catch(() => []));

  /** `web 9d7af12, e2e f4d650d` from the repo maps' recorded commits. */
  async function productCommit(): Promise<string | undefined> {
    const parts: string[] = [];
    for (const name of (await readdir(join(knowledgeDir, "repos")).catch(() => [])).toSorted()) {
      const commit = recordedCommit(await readFile(join(knowledgeDir, "repos", name, "map.md"), "utf8").catch(() => ""));
      if (commit !== undefined) parts.push(`${name} ${commit}`);
    }
    return parts.length === 0 ? undefined : parts.join(", ");
  }

  const facts = async (): Promise<string> => [
    `Scope: e2e${o.config.scope.api ? ", api" : ""}`,
    productSummary(o.product).split("\n")[1] as string,
    await signIn(),
    ...(await adminFacts(o.cwd, o.product)),
    "Routes from the crawl:",
    await routes(),
    "Knowledge files (path › sections):",
    await outline(),
  ].join("\n");

  let written: Plan | undefined;
  /** The draft `written` was made from, which add_suites adds to. */
  let drafted: PlanDraft | undefined;
  /** What the plan in `written` leaves out, as its write_plan said. */
  let left: string[] = [];
  /** The plan the current draft revises, or the one on disk when it began: its written, skipped and needs-human statuses are carried into the new one. */
  let previousPlan: Plan | undefined;
  const tools: AgentTool[] = [
    {
      name: "read_product",
      description: "The product under test: environments with tier, read-only flag and explore, projects, scope, accounts with their roles and field names (never values), how a test can sign in (the Sign-in line), what the product's admin does for a test where the project says it (the Admin actions line), repositories and documentation sources.",
      schema: object({}),
      run: async () => {
        const notes = accountNotes(readProduct(o.cwd));
        const accounts = Object.keys(o.product.accounts).map((n) => describeAccount(o.product, n, notes[n]));
        return [
          productSummary(o.product, o.config.projects),
          `Scope: e2e${o.config.scope.api ? ", api" : ""}`,
          `Accounts: ${accounts.join("; ") || "none"}${o.product.roles.length === 0 ? "" : `; roles: ${o.product.roles.join(", ")}`}`,
          await signIn(),
          ...(await adminFacts(o.cwd, o.product)),
          `Repositories: ${(o.product.repos ?? []).join(", ") || "none"}`,
          ...((o.product.test_repos ?? []).length === 0 ? [] : [`Tests the team already has: ${(o.product.test_repos ?? []).map(testsKnowledgeFile).join(", ")}`]),
          `Documentation: ${(await docSources(o.cwd, o.product)).map((d) => d.label).join("; ") || "none"}`,
        ].join("\n");
      },
    },
    {
      name: "search_knowledge",
      description: "Full-text hits from the knowledge base (crawled pages, repository maps, documentation headings); natural-language questions work. Each hit names its file and heading: cite them in the plan's knowledge column.",
      schema: object({ query: str("Words to look for"), limit: int("Hits at most (default 5)") }, ["query"]),
      run: async (a) => {
        if (index === undefined) throw new Error("no knowledge yet: the groundwork did not run");
        const query = String(a.query);
        const hits = index.search(query, (a.limit as number | undefined) ?? 5);
        return [`${hits.length} hit${hits.length === 1 ? "" : "s"} for ${JSON.stringify(query)}`, ...renderHits(hits, 1500, query)].join("\n");
      },
    },
    {
      name: "read_knowledge",
      description: "A knowledge file by the path a hit names (relative to .omniqa/knowledge, e.g. repos/web/map.md or crawl/home.md).",
      schema: object({ path: str("Path relative to .omniqa/knowledge") }, ["path"]),
      run: async (a) => {
        const target = resolve(knowledgeDir, String(a.path));
        if (target !== knowledgeDir && !target.startsWith(knowledgeDir + sep)) throw new Error(`path leaves ${KNOWLEDGE_DIR}`);
        return clip(await readFile(target, "utf8"));
      },
    },
    {
      name: "list_routes",
      description: "Every route the crawl saw, with the page title and its element and form counts, then those of each further environment that was crawled; the routes column of the plan comes from here.",
      schema: object({}),
      run: routes,
    },
    {
      name: "write_plan",
      description: `Write the whole plan to tests/plan.md. Ids and statuses are assigned; the plan is validated first (one tier and one tag a case, read-only production cases, api only in scope, every case anchored to an existing knowledge file or a route) and refused with the problems to fix. leftOut takes what the plan does not cover although the product has it or the user asked for it: ${MAX_LEFT_OUT} lines at most, each with why no test can do it here and what would allow it; the user is shown them beside the plan.`,
      schema: { ...PLAN_SCHEMA, description: "The plan: suites with their cases, and what it leaves out" },
      run: (a) => save(a as unknown as PlanDraft),
    },
    {
      name: "add_suites",
      description: `Add suites to the plan write_plan wrote in this round, for a plan too long for one answer: write_plan takes the first suites and add_suites the next, ${PLAN_PART} cases or fewer a call. A suite whose slug the plan has takes the cases; leftOut lines join the plan's. The whole plan is validated again and written, or refused with the problems to fix and left as it was.`,
      schema: { ...PLAN_SCHEMA, description: "The suites to add, and what more the plan leaves out" },
      run: async (a) => {
        if (drafted === undefined) throw new Error("no plan written in this round yet: write_plan takes the first suites, add_suites the rest");
        const more = a as unknown as PlanDraft;
        const draft = structuredClone(drafted);
        draft.leftOut = [...(draft.leftOut ?? []), ...(more.leftOut ?? [])];
        for (const suite of more.suites) {
          const same = draft.suites.find((x) => x.slug === suite.slug);
          if (same === undefined) draft.suites.push(suite);
          else same.cases.push(...suite.cases);
        }
        return save(draft);
      },
    },
  ];

  /** A whole draft validated and written to tests/plan.md: write_plan's, or the one add_suites makes of it and what it adds. */
  async function save(draft: PlanDraft): Promise<string> {
    const header: Omit<Plan, "suites"> = { product: o.product.name, date: now().toISOString().slice(0, 10) };
    const commit = await productCommit();
    if (commit !== undefined) header.productCommit = commit;
    const knowledge = (await readState(o.cwd)).knowledge?.commit;
    if (knowledge !== undefined) header.knowledgeCommit = knowledge;
    // A case of the planner's carries one tag: the groups a user runs by are made here, with the plan.
    const problems = draftProblems(draft);
    for (const suite of draft.suites) for (const c of suite.cases) c.knowledge = c.knowledge.map(cite(knowledgeDir));
    // What else the plan breaks is said in the same refusal: a second in a row ends the planner's run, and over an older plan, whose
    // cases carry several tags, the first is soon spent on them. It is read without the tags: one of no form stops the parser.
    const read = problems.length === 0 ? draft : { ...draft, suites: draft.suites.map((s) => ({ ...s, cases: s.cases.map((c) => ({ ...c, tags: [] })) })) };
    // The ids the tests on disk carry are taken too: a case a re-plan dropped long ago may have left its test there.
    // The planner knows no device: an e2e case runs on the ones new cases run on here, and one a re-plan found again keeps its own.
    const plan = parsePlan(renderPlan(carryStatuses(buildPlan(read, header, await newCaseDevices(o.cwd, o.config, previousPlan)), previousPlan, await testIds(o.cwd, join(o.cwd, o.config.testDir)))));
    problems.push(...checkPlan(plan, ctx));
    for (const c of plan.suites.flatMap((s) => s.cases)) problems.push(...referenceProblems(knowledgeDir, c));
    if (problems.length > 0) throw new Error(problems.join("; "));
    await writePlan(file, plan);
    written = plan;
    drafted = draft;
    left = leftOutLines(draft);
    const given = (draft.leftOut ?? []).filter((line) => line.trim() !== "").length;
    return `plan written: ${renderPlanSummary(plan)}${left.length === 0 ? "" : `; left out: ${given > left.length ? `the first ${left.length} of ${given} lines` : `${left.length} line${left.length === 1 ? "" : "s"}`} kept for the user`}`;
  }

  /** The cases an anchoring round may write, set per round, and what it anchored. */
  let pending = new Set<string>();
  let anchored: string[] = [];
  const anchorTool: AgentTool = {
    name: "anchor_cases",
    description: "Fill the knowledge sections and routes of the user-added cases named in the task: each must name at least one existing knowledge section (as search_knowledge names them) or a route from list_routes. Call it once with every case you could anchor; leave out a case the knowledge does not cover.",
    schema: object({ cases: { type: "array", description: "The anchored cases", items: object({ id: str("The case id, e.g. home-7"), knowledge: { type: "array", items: { type: "string" }, description: "Knowledge sections: crawl/home.md › Page" }, routes: { type: "array", items: { type: "string" }, description: "Routes starting with /" } }, ["id", "knowledge", "routes"]) } }, ["cases"]),
    run: async (a) => {
      const plan = await readPlan(file);
      if (plan === undefined) throw new Error("no plan at tests/plan.md");
      const problems: string[] = [];
      const done: string[] = [];
      for (const row of a.cases as { id: string; knowledge?: string[]; routes?: string[] }[]) {
        const c = plan.suites.flatMap((s) => s.cases).find((x) => x.id === row.id);
        if (c === undefined || !pending.has(row.id)) {
          problems.push(`${row.id} is not one of the cases to anchor (${[...pending].join(", ")})`);
          continue;
        }
        const knowledge = (row.knowledge ?? []).map(cite(knowledgeDir)).filter((k) => k !== "");
        const routeList = (row.routes ?? []).map((r) => r.trim()).filter((r) => r !== "");
        if (knowledge.length === 0 && routeList.length === 0) problems.push(`case ${row.id}: name at least one knowledge section or route`);
        problems.push(...referenceProblems(knowledgeDir, { id: row.id, knowledge, routes: routeList }));
        if (problems.length > 0) continue;
        c.knowledge = knowledge;
        c.routes = routeList;
        done.push(row.id);
      }
      if (problems.length > 0) throw new Error(problems.join("; "));
      await writePlan(file, plan);
      anchored = done;
      return `anchored ${done.join(", ") || "nothing"}`;
    },
  };

  const system = (text: string) => [text.trim(), productSummary(o.product, o.config.projects), ...(instructions === undefined ? [] : [`Project instructions (.omniqa/instructions.md):\n${instructions}`])].join("\n\n");

  return {
    async anchor(ids) {
      const plan = await readPlan(file);
      if (plan === undefined) throw new Error("no plan at tests/plan.md");
      pending = new Set(ids);
      anchored = [];
      try {
        await runAgent({ role: "writer", skill, tools: [...tools.filter((t) => t.name !== "write_plan" && t.name !== "add_suites"), anchorTool], input: anchorPrompt(plan, ids), models: o.models, transcript: o.transcript, budget: ANCHOR_BUDGET, product: o.product, projects: o.config.projects, state: await readState(o.cwd), instructions, log });
      } finally {
        pending = new Set();
      }
      return anchored;
    },
    async draft(feedback, previous, leftOut) {
      written = undefined;
      drafted = undefined;
      left = [];
      // The plan the round revises, else the one on disk: every write of the round carries its statuses, add_suites' too.
      previousPlan = previous ?? (await readPlan(file));
      const run = await runAgent({ role: "writer", skill, tools, input: planPrompt(o.product, o.config, feedback, previous, leftOut), models: o.models, transcript: o.transcript, budget: PLAN_BUDGET + ((o.product.test_repos ?? []).length > 0 ? PLAN_PART_CALLS : 0), maxTokens: PLAN_MAX_TOKENS, product: o.product, projects: o.config.projects, state: await readState(o.cwd), instructions, log });
      if (written === undefined && run.status === "budget") throw new OutOfSteps(`the planner used all ${run.calls} of its steps and wrote no plan (${spent(run.steps)}); its steps are in ${relative(o.cwd, o.transcript.file)}`);
      if (written === undefined) throw new Error(`the planner finished without writing a plan (${run.status}): ${run.output || "no output"}`);
      return written;
    },
    review: async (plan) => o.models.complete<ReviewVerdict>("reviewer", { system: system(reviewSkill), prompt: reviewPrompt(await facts(), renderPlan(plan)), schema: REVIEW_SCHEMA }),
    leftOut: () => left,
    facts,
    close: () => index?.close(),
  };
}

const CASE_SCHEMA = PLAN_SCHEMA.properties!.suites!.items!.properties!.cases!.items as JsonSchema;

/** What the planner answers for a change: cases to append, each naming the suite it joins. */
export const ADDITIONS_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    cases: {
      type: "array",
      description: "The cases for the functionality the change added; empty when it added none",
      items: {
        type: "object",
        properties: { suite: str("The slug of the suite the case joins: a slug of the plan, or a new one"), suiteTitle: str("The new suite's title; empty for an existing suite"), ...CASE_SCHEMA.properties },
        required: ["suite", "suiteTitle", ...(CASE_SCHEMA.required ?? [])],
        additionalProperties: false,
      },
    },
  },
  required: ["cases"],
  additionalProperties: false,
};

type Addition = DraftCase & { suite: string; suiteTitle: string };

export interface Additions {
  routes: string[];
  /** `METHOD /path` */
  endpoints: string[];
}

/** A sync proposes this many cases at most; the titles beyond are named, not planned. */
export const MAX_PROPOSALS = 10;
/** The change's hunks shown to the proposal call at most. */
const PROPOSAL_HUNKS = 24_000;

export interface ProposeOptions extends PlannerOptions {
  changeSet: ChangeSet;
  /** The routes and the crawled pages the impact names. */
  impacted: { routes: string[]; pages: string[] };
  /** The changed files the impact mapped: their hunks are shown first. */
  mapped: string[];
  /** The routes and handlers the rewritten map gained. */
  additions: Additions;
  /** The tests that failed on the change, a line each with how it ended (fixed, a regression, left to a human): what a regression broke is never proposed as a case. */
  found?: string[];
  /** Where the change is live, when that environment explores: the cases are written there, so their tiers are its tier. */
  environment?: { name: string; tier: Tier; mutations: boolean };
}

/**
 * One writer call with the test-plan skill: the cases for the functionality a change added, from its hunks, the routes and pages
 * the impact names and the routes and handlers the map gained. Each answered case stands on its own: one that cites none of those
 * routes, cites knowledge that is not there or breaks the plan's rules is dropped with its reason, and the others stay. The first
 * MAX_PROPOSALS are appended as planned cases (the next ids, a new suite when the planner opens one); the titles beyond are left out.
 */
export async function proposeCases(o: ProposeOptions): Promise<{ plan: Plan; added: PlanCase[]; leftOut: string[]; dropped: string[] }> {
  const skill = await loadSkill("test-plan");
  const instructions = await readInstructions(o.cwd);
  const knowledgeDir = join(o.cwd, KNOWLEDGE_DIR);
  const file = planPath(join(o.cwd, o.config.testDir));
  const onDisk = await readPlan(file);
  if (onDisk === undefined) throw new Error("no plan at tests/plan.md to extend; run omniqa plan first");
  let plan: Plan = onDisk;
  const touched = [...new Set([...o.impacted.routes, ...o.impacted.pages])];
  const prompt = [
    "Propose a case only for functionality this change added or changed: something a user can now do, or a flow that now behaves differently (a new page, form, field, control, link, option, validation, state, endpoint or permission). A change of wording or looks adds no case, and a reworded step of an existing test is the fixer's. What the change broke or took away adds no case: a link that now leads nowhere, a control that now does nothing, a page that no longer opens is a defect to report, never a behaviour to plan. Propose nothing an existing case covers, a skipped one included: a skipped case was declined. An empty list is the right answer for a change that adds no functionality. The most important case first. Name an existing suite by its slug and open a new suite only when none fits; every case cites an impacted or added route in routes, or an added handler in its title; anchor each case in knowledge sections that exist.",
    `Scope: e2e${o.config.scope.api ? ", api" : ""}`,
    productSummary(o.product).split("\n")[1] as string,
    signInFacts(o.product, await readCrawl(join(knowledgeDir, "crawl")).catch(() => [])),
    ...(await adminFacts(o.cwd, o.product)),
    "The change:",
    ...changeSetLines(o.changeSet),
    changeHunks(o.changeSet, { first: o.mapped, cap: PROPOSAL_HUNKS }),
    `Routes and pages the change touches: ${touched.join(", ") || "none"}`,
    `Routes added: ${o.additions.routes.join(", ") || "none"}`,
    `Handlers added: ${o.additions.endpoints.join(", ") || "none"}`,
    ...(o.found === undefined || o.found.length === 0 ? [] : ["What the tests found on this change (a regression is a defect the change brought in: propose no case for the behaviour it left, the failed test reports it; a fixed test was rewritten to follow the change, so its case covers the new behaviour; a test that failed in any other way waits for a human, so no case for its behaviour yet):", ...o.found.map((f) => `- ${f}`)]),
    ...(o.environment === undefined ? [] : [`The change is live on ${o.environment.name} (${o.environment.tier} tier, mutations ${o.environment.mutations ? "on" : "off"}): the cases run there.`]),
    "Knowledge files (path › sections):",
    await knowledgeOutline(knowledgeDir),
    "",
    "The plan as it stands (tests/plan.md):",
    renderPlan(plan).trimEnd(),
  ].join("\n");
  const system = [skill.trim(), productSummary(o.product, o.config.projects), ...(instructions === undefined ? [] : [`Project instructions (.omniqa/instructions.md):\n${instructions}`])].join("\n\n");
  const answer = await o.models.complete<{ cases: Addition[] }>("writer", { system, prompt, schema: ADDITIONS_SCHEMA, maxTokens: 8_000 });
  const context = planContext(o.product, o.config);
  // what the plan on disk already breaks is not a proposal's fault
  const standing = checkPlan(plan, context);
  const cited = new Set([...touched, ...o.additions.routes]);
  // An id nothing carries: no case of the plan, in whichever suite it sits now, and no test on disk.
  const carried = await testIds(o.cwd, join(o.cwd, o.config.testDir));
  const added: PlanCase[] = [];
  const leftOut: string[] = [];
  const dropped: string[] = [];
  const devices = await newCaseDevices(o.cwd, o.config, plan);
  for (const c of answer.cases) {
    const title = c.title.trim();
    const slug = c.suite.trim();
    const tiers: Tier[] = [o.environment?.tier ?? c.tier];
    // One tag a case. The planner is asked once here, so a case it gave several is not lost over them: it keeps the first, its group, where write_plan has the plan revised.
    const tags = (c.tags ?? []).slice(0, 1);
    const knowledge = c.knowledge.map(cite(knowledgeDir));
    // the case is tried on a copy: a refused one leaves the plan as it was
    const next: Plan = structuredClone(plan);
    let suite = next.suites.find((s) => s.slug === slug);
    if (suite === undefined) next.suites.push((suite = { slug, title: c.suiteTitle.trim() || slug, tiers: [], cases: [] }));
    const widened = suite.tiers;
    suite.tiers = TIERS.filter((t) => widened.includes(t) || tiers.includes(t));
    const problems: string[] = [];
    if (!c.routes.some((r) => cited.has(r)) && !o.additions.endpoints.some((e) => title.includes(e))) problems.push(`it cites none of the routes the change touches or added (${[...cited, ...o.additions.endpoints].join(", ") || "none"})`);
    if (suite.cases.some((x) => x.title.trim().toLowerCase() === title.toLowerCase() && x.tiers.includes(tiers[0] as Tier))) problems.push(`suite ${slug} already has a case with this title on the ${tiers[0]} tier`);
    problems.push(...draftProblems({ suites: [{ slug, title: "", cases: [{ ...c, tags }] }] }).map((problem) => problem.replace(/^case .*? of suite \S+ /, "it ").replace(/^it: /, "")));
    const id = caseNumbering([...plan.suites.flatMap((s) => s.cases.map((x) => x.id)), ...carried])(slug);
    const made: PlanCase = { id, title, type: c.type, priority: c.priority, tiers, ...(tags.length === 0 ? {} : { tags }), ...(c.type === "e2e" ? { devices } : {}), mutating: c.mutating, preconditions: c.preconditions.trim(), knowledge, routes: c.routes, status: "planned" };
    suite.cases.push(made);
    problems.push(...[...referenceProblems(knowledgeDir, made), ...checkPlan(next, context).filter((p) => !standing.includes(p))].map((p) => p.replace(`case ${id}: `, "").replace(`case ${id} `, "it ")));
    if (problems.length > 0) dropped.push(`${title}: ${problems.join("; ")}`);
    else if (added.length === MAX_PROPOSALS) leftOut.push(title);
    else {
      plan = next;
      added.push(made);
    }
  }
  // What is written is read back first, as write_plan does: a plan no command can read must not reach the file.
  if (added.length > 0) await writePlan(file, parsePlan(renderPlan(plan)));
  return { plan, added, leftOut, dropped };
}
