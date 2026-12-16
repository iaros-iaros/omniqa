import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { accountNotes, checkScheme, crossReference, describeAccount, readProduct, docSources, INDEX_FILE, KNOWLEDGE_DIR, knowledgeCommit, knowledgeStamp, openIndex, parseEndpoints, parseForms, parseStaticSections, productSummary, readCrawl, readInstructions, readState, renderHits, renderScheme, renderXref, repoDirsOf, REVIEW_SCHEMA, runAgent, SCHEME_SCHEMA, schemeCounts, sectionsOf, type AgentTool, type JsonSchema, type Models, type OmniqaConfig, type Product, type ReviewVerdict, type Scheme, type Transcript, type XrefInputs, type RenderedPage } from "@omniqa/core";
import { launchBrowser, type BrowserLike } from "@omniqa/web";
import { hasKnowledge, indexProject } from "./commands/reindex.ts";
import { loadSkill } from "./skills.ts";

export interface KnowledgeCreatorOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  config: OmniqaConfig;
  product: Product;
  models: Models;
  transcript: Transcript;
  log?: (line: string) => void;
  now?: () => Date;
}

/** The changelog sync's revise mode: the statements a change touched (`part api`, `connection web → api`) and the change in a few lines. */
export interface Revise {
  summary: string;
  items: string[];
}

export interface KnowledgeCreator {
  /** One run of the analyst role; resolves with the scheme its last successful `write_scheme` wrote to knowledge/scheme.md. With `revise`, only the named statements are rewritten. */
  draft(feedback?: string, revise?: Revise): Promise<Scheme>;
  /** One reviewer verdict on a scheme (or the markdown on disk) against the endpoints, the cross-reference and the knowledge outline. */
  review(scheme: Scheme | string): Promise<ReviewVerdict>;
  /** What the reviewer sees besides the scheme. */
  facts(): Promise<string>;
  /** Repo name → local directory, for path:line citations. */
  repoDirs: Record<string, string>;
  close(): void;
}

/** The creator needs room for a whole scheme in one decision. */
export const SCHEME_MAX_TOKENS = 16_000;
export const SCHEME_BUDGET = 24;
const MAX_FILE = 16_000;
/** Per fact file in the reviewer's prompt: a real product's endpoints and cross-reference are 30 to 60 KB each; cut, the reviewer said so and judged half. */
const MAX_FACTS = 60_000;
/** The crawl's own index and diff: not sections a statement can cite. */
const BOOKKEEPING = /(^|\/)(index|changed-pages)\.md$/;

const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description });
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const clip = (text: string, max = MAX_FILE) => (text.length <= max ? text : `${text.slice(0, max)}\n… truncated: ${text.length - max} more characters`);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function markdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => join(e.parentPath, e.name).slice(dir.length + 1).split(sep).join("/")).toSorted();
}

export function schemePrompt(product: Product, feedback?: string, previous?: string, revise?: Revise): string {
  const lines = revise === undefined
    ? [`Write the product scheme for ${product.name}: its parts (frontend areas, backend services, data stores, third parties) with their responsibilities, how they connect (which pages call which endpoints, which handlers touch which models, where auth sits), the entry points per actor, the data entities, and the limitations of what was observed. Use read_product, list_knowledge, read_endpoints, read_xref, search_knowledge and read_knowledge first, cite a knowledge file and section or a path:line for every statement, then call write_scheme once with the whole scheme and finish with a short summary of the parts and connections.`]
    : [`Revise the product scheme for ${product.name} after a change to the product: rewrite only these statements, the ones whose sources the change touched, and keep every other statement of your previous scheme as it is:`, ...revise.items.map((i) => `- ${i}`), "", "The change:", revise.summary.trimEnd(), "", "Read the revised sources (read_knowledge, read_endpoints, read_xref, search_knowledge) before rewriting, cite them, then call write_scheme once with the whole scheme and finish with one line naming what changed."];
  if (feedback !== undefined) lines.push("", `Reviewer feedback on your previous scheme: ${feedback}`);
  if (previous !== undefined) lines.push("", "Your previous scheme (knowledge/scheme.md):", previous.trimEnd());
  return lines.join("\n");
}

export const reviewPrompt = (facts: string, schemeText: string): string => `${facts}\n\nScheme to review (knowledge/scheme.md):\n${schemeText.trimEnd()}`;

/** The groups of api/endpoints.md whose heading starts with `prefix`, or the whole file. */
export function endpointGroups(text: string, prefix?: string): string {
  if (prefix === undefined || prefix === "") return clip(text);
  const groups = text.split(/^(?=## )/m).filter((g) => g.startsWith("## "));
  const wanted = groups.filter((g) => (g.split("\n")[0] as string).slice(3).trim().startsWith(prefix));
  if (wanted.length === 0) return `no endpoint group starts with ${prefix}; groups: ${groups.map((g) => (g.split("\n")[0] as string).slice(3).trim()).join(", ") || "none"}`;
  return clip(wanted.map((g) => g.trimEnd()).join("\n\n") + "\n");
}

export interface XrefReport {
  rows: number;
  exact: number;
  pattern: number;
  guess: number;
  unmatchedEndpoints: number;
  unmatchedHandlers: number;
  unmatchedPages: number;
  /** The inputs' sizes: the endpoint rows and the crawled routes. */
  endpoints: number;
  pages: number;
}

/** Rebuild `xref.md` from the files on disk: api/endpoints.md, every crawl directory, crawl/forms.md and the repo maps. */
export async function rebuildXref(knowledgeDir: string, stamp: string): Promise<XrefReport> {
  const crawlDir = join(knowledgeDir, "crawl");
  const crawlDirs = [crawlDir, ...(await readdir(crawlDir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => join(crawlDir, e.name))];
  const pageRoutes = new Set<string>();
  for (const d of crawlDirs) for (const p of await readCrawl(d).catch(() => [])) pageRoutes.add(p.route);
  const read = (rel: string) => readFile(join(knowledgeDir, rel), "utf8").catch(() => "");
  const inputs: XrefInputs = { endpoints: parseEndpoints(await read(join("api", "endpoints.md"))), handlers: [], pages: [...pageRoutes].toSorted(), routes: [], forms: parseForms(await read(join("crawl", "forms.md"))), models: [] };
  for (const name of (await readdir(join(knowledgeDir, "repos")).catch(() => [])).toSorted()) {
    const parsed = parseStaticSections(await read(join("repos", name, "map.md")));
    inputs.handlers.push(...parsed.handlers);
    inputs.routes.push(...parsed.routes);
    inputs.models.push(...parsed.models);
  }
  const xref = crossReference(inputs);
  await writeFile(join(knowledgeDir, "xref.md"), renderXref(xref, stamp));
  const rows = [...xref.endpoints, ...xref.pages, ...xref.forms, ...xref.models];
  const count = (c: string) => rows.filter((r) => r.confidence === c).length;
  return { rows: rows.length, exact: count("exact"), pattern: count("pattern"), guess: count("guess"), unmatchedEndpoints: xref.unmatchedEndpoints.length, unmatchedHandlers: xref.unmatchedHandlers.length, unmatchedPages: xref.unmatchedPages.length, endpoints: inputs.endpoints.length, pages: pageRoutes.size };
}

export const xrefLine = (x: XrefReport): string => `xref: exact ${x.exact}, pattern ${x.pattern}, guess ${x.guess}; unmatched endpoints ${x.unmatchedEndpoints}, handlers ${x.unmatchedHandlers}, pages ${x.unmatchedPages}`;

/** The analyst role on the kernel with the shipped knowledge skill and the tools read_product, list_knowledge, read_knowledge, search_knowledge, read_xref, read_endpoints and write_scheme; the reviewer role judges with review-knowledge. */
export async function createKnowledgeCreator(o: KnowledgeCreatorOptions): Promise<KnowledgeCreator> {
  const log = o.log ?? (() => undefined);
  const now = o.now ?? (() => new Date());
  const skill = await loadSkill("knowledge");
  const reviewSkill = await loadSkill("review-knowledge");
  const instructions = await readInstructions(o.cwd);
  const knowledgeDir = join(o.cwd, KNOWLEDGE_DIR);
  const schemeFile = join(knowledgeDir, "scheme.md");
  const repoDirs = repoDirsOf(o.cwd, o.product);
  let index: ReturnType<typeof openIndex> | undefined;
  if (hasKnowledge(o.cwd)) {
    await indexProject(o.cwd);
    index = openIndex(join(o.cwd, INDEX_FILE));
  }
  const readKnowledge = (rel: string) => readFile(join(knowledgeDir, rel), "utf8").catch(() => "");

  async function outline(): Promise<string> {
    const lines: string[] = [];
    for (const rel of (await markdownFiles(knowledgeDir)).filter((f) => !BOOKKEEPING.test(f))) {
      const text = await readKnowledge(rel);
      // The sections checkScheme accepts (H2 and H3: a crawl page's ### Page), so the creator and the reviewer see the same list.
      const sections = sectionsOf(text);
      lines.push(`- ${rel}${sections.length === 0 ? "" : ` › ${sections.join("; ")}`}`);
    }
    return clip(lines.join("\n"), MAX_FACTS);
  }

  const facts = async (): Promise<string> => [
    "Endpoints (api/endpoints.md):",
    clip(await readKnowledge("api/endpoints.md") || "none yet", MAX_FACTS),
    "",
    "Cross-reference (xref.md):",
    clip(await readKnowledge("xref.md") || "none yet", MAX_FACTS),
    "",
    "Knowledge files (path › sections):",
    await outline(),
  ].join("\n");

  const stamp = async () => knowledgeStamp(await knowledgeCommit(knowledgeDir), now());
  let written: Scheme | undefined;
  const tools: AgentTool[] = [
    {
      name: "read_product",
      description: "The product under test: environments with tier, read-only flag and explore, projects, scope, accounts with their roles and field names (never values), repositories and documentation sources.",
      schema: object({}),
      run: async () => {
        const notes = accountNotes(readProduct(o.cwd));
        const accounts = Object.keys(o.product.accounts).map((n) => describeAccount(o.product, n, notes[n]));
        return [
          productSummary(o.product, o.config.projects),
          `Scope: e2e${o.config.scope.api ? ", api" : ""}`,
          `Accounts: ${accounts.join("; ") || "none"}${o.product.roles.length === 0 ? "" : `; roles: ${o.product.roles.join(", ")}`}`,
          `Repositories: ${(o.product.repos ?? []).join(", ") || "none"}`,
          `Documentation: ${(await docSources(o.cwd, o.product)).map((d) => d.label).join("; ") || "none"}`,
        ].join("\n");
      },
    },
    {
      name: "list_knowledge",
      description: "Every knowledge file with its sections, as citations name them (path › section).",
      schema: object({}),
      run: outline,
    },
    {
      name: "read_knowledge",
      description: "A knowledge file by its path (relative to .omniqa/knowledge, e.g. repos/web/map.md, crawl/home.md, api/auth.md).",
      schema: object({ path: str("Path relative to .omniqa/knowledge") }, ["path"]),
      run: async (a) => {
        const target = resolve(knowledgeDir, String(a.path));
        if (target !== knowledgeDir && !target.startsWith(knowledgeDir + sep)) throw new Error(`path leaves ${KNOWLEDGE_DIR}`);
        return clip(await readFile(target, "utf8"));
      },
    },
    {
      name: "search_knowledge",
      description: "Full-text hits from the knowledge base (maps, crawled pages, endpoints, docs); natural-language questions work. Each hit names its file and heading: cite them.",
      schema: object({ query: str("Words to look for"), limit: int("Hits at most (default 5)") }, ["query"]),
      run: async (a) => {
        if (index === undefined) throw new Error("no knowledge yet");
        const query = String(a.query);
        const hits = index.search(query, (a.limit as number | undefined) ?? 5);
        return [`${plural(hits.length, "hit")} for ${JSON.stringify(query)}`, ...renderHits(hits, 1500, query)].join("\n");
      },
    },
    {
      name: "read_xref",
      description: "xref.md: runtime endpoints, pages, forms and models tied to the code's handlers and routes with a confidence per row, plus the unmatched lists.",
      schema: object({}),
      run: async () => clip(await readKnowledge("xref.md") || "no xref.md yet"),
    },
    {
      name: "read_endpoints",
      description: "api/endpoints.md: the API calls the crawl observed, grouped by path prefix with the calling pages, the statuses per actor and the auth they carried; with a prefix, only the groups under it (e.g. /api/v1/users).",
      schema: object({ prefix: str("A path prefix such as /api/v1 (default: the whole file)") }),
      run: async (a) => {
        const text = await readKnowledge("api/endpoints.md");
        if (text === "") return "no api/endpoints.md yet: the crawl did not run";
        return endpointGroups(text, a.prefix as string | undefined);
      },
    },
    {
      name: "write_scheme",
      description: "Write the whole scheme to knowledge/scheme.md. Refused (the result lists the problems to fix, then call it again) when a statement has no citation, cites a file, section or line that does not exist, names an endpoint that is not in api/endpoints.md, when a part has no connection, or when the limitations are empty.",
      schema: { ...SCHEME_SCHEMA, description: "The scheme: overview, parts, connections, entry points, entities, limitations" },
      run: async (a) => {
        const scheme = a as unknown as Scheme;
        const endpoints = parseEndpoints(await readKnowledge("api/endpoints.md")).map((e) => `${e.method} ${e.pattern}`);
        const problems = await checkScheme(scheme, { knowledgeDir, repoDirs, endpoints });
        // A refusal is a result, not a tool error: the kernel ends a run on two errors in a row, and a scheme is usually fixed in more than one try.
        if (problems.length > 0) return `scheme refused; fix these and call write_scheme again: ${problems.join("; ")}`;
        const text = renderScheme(scheme, o.product.name, await stamp());
        await writeFile(schemeFile, text);
        written = scheme;
        const c = schemeCounts(text);
        return `scheme written: ${plural(c.parts, "part")}, ${plural(c.connections, "connection")}, ${plural(c.entryPoints, "entry point")}, ${plural(c.entities, "entity").replace("entitys", "entities")}, ${plural(scheme.limitations.length, "limitation")}`;
      },
    },
  ];

  const system = (text: string) => [text.trim(), productSummary(o.product, o.config.projects), ...(instructions === undefined ? [] : [`Project instructions (.omniqa/instructions.md):\n${instructions}`])].join("\n\n");

  return {
    repoDirs,
    async draft(feedback, revise) {
      written = undefined;
      const previous = await readFile(schemeFile, "utf8").catch(() => undefined);
      const run = await runAgent({ role: "analyst", skill, tools, input: schemePrompt(o.product, feedback, previous, revise), models: o.models, transcript: o.transcript, budget: SCHEME_BUDGET, maxTokens: SCHEME_MAX_TOKENS, product: o.product, projects: o.config.projects, state: await readState(o.cwd), instructions, log });
      if (written === undefined) throw new Error(`the knowledge creator finished without writing a scheme (${run.status}): ${run.output || "no output"}`);
      return written;
    },
    review: async (scheme) => o.models.complete<ReviewVerdict>("reviewer", { system: system(reviewSkill), prompt: reviewPrompt(await facts(), typeof scheme === "string" ? scheme : renderScheme(scheme, o.product.name, await stamp())), schema: REVIEW_SCHEMA }),
    facts,
    close: () => index?.close(),
  };
}

/** What to do with a documentation page OmniQA cannot read (a sign-in page, one without text), as the plan stage and the knowledge build say it. */
export const SAVE_IT = "save it as a PDF or markdown file and list its path under docs:";

/**
 * Pages as the pinned Chrome draws them, for the documentation readers (core's `render`): the browser starts at the first page
 * asked and stops at close(), so a reader that never needs it never starts it.
 */
export function pageRenderer(): { render: (url: string) => Promise<RenderedPage>; close: () => Promise<void> } {
  let browser: Promise<BrowserLike> | undefined;
  return {
    render: async (url) => {
      browser ??= launchBrowser();
      const page = await (await browser).newPage();
      try {
        const response = await page.goto(url, { waitUntil: "load", timeout: 30_000 });
        await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
        const seen = await page.evaluate<Omit<RenderedPage, "status">>("({ url: location.href, title: document.title, html: document.documentElement.outerHTML })");
        return response === null ? seen : { ...seen, status: response.status() };
      } finally {
        await page.close();
      }
    },
    close: async () => {
      await (await browser?.catch(() => undefined))?.close();
    },
  };
}
