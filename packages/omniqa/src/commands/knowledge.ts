import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { accountOn, ACCOUNTS_FILE, budgeted, onlyOn, addHosts, BudgetExceeded, changelogGitEnv, createModels, docSources, HOSTS_FILE, ingest, ingestDocs, KNOWLEDGE_DIR, knowledgeCommit, knowledgeStamp, loadConfig, loadProduct, modelFor, openTranscript, PRODUCT_FILE, parseStaticSections, readState, recordKnowledge, redactor, renderReview, resolveEnvironmentUrl, RUNS_DIR, schemeCounts, secretValues, selectEnvironment, stampMaps, tierEnvironment, transcriptName, withReview, writeCoverageFile, type Environment, type KnowledgeCounts, type Product, type ReviewVerdict, type Scheme, type SchemeState, type StaticFacts, productSecrets } from "@omniqa/core";
import { contextOptionsFor, crawlSite, createNetMap, launchBrowser, linkedHostsOf, writeNetMap, type ContextOptions, type CrawlResult, type PageLike } from "@omniqa/web";
import { createKnowledgeCreator, pageRenderer, rebuildXref, SAVE_IT, xrefLine } from "../knowledge.ts";
import { indexProject } from "./reindex.ts";
import { runEnv } from "./test.ts";
import { terminalSinks } from "../progress.ts";

const USAGE = `omniqa knowledge build [--skip-crawl] [--skip-static] [--budget N] [--env <name>] | review

  build   The knowledge base under .omniqa/knowledge: the repository maps with their dissection (routes, handlers, models,
          auth, flags, integrations, config, pipelines, tests) and an analyst summary, the documentation in full, a crawl of
          the dev-tier environment (or a production-tier one that explores: named with --env, or when there is no dev
          tier) as a guest and as each account with network capture (api/endpoints.md, api/auth.md, crawl/scripts.md,
          crawl/navigation.md, crawl/forms.md), the cross-reference (xref.md), the product scheme written by the analyst
          and judged by the reviewer (scheme.md, review.md), then the index. One line per pass. Every file carries the
          knowledge commit; state.json records it. A production-tier environment whose explore is off is never crawled.
  review  Re-run the reviewer on the current scheme.md and update review.md and the state.

  --skip-crawl    Keep the crawl and the api files as they are
  --skip-static   Keep the repository maps as they are
  --budget N      Model calls at most for the build (default ${80}); the build stops with a message when it is reached,
                  and names the command that goes on from what it made (no page is opened again)
  --env <name>    The environment to crawl (default: the first dev-tier one, else the first production one)
`;

export const DEFAULT_BUDGET = 80;
/** What going on from a build stopped past its walks keeps, in the words of the line that names the command. */
export const KEPT = "what this build made stays, so no page is opened again";
/** The command that goes on from a build that failed past its walks, read off its error. */
export const failedPast = (err: unknown): string | undefined => (typeof (err as { goOn?: unknown } | undefined)?.goOn === "string" ? (err as { goOn: string }).goOn : undefined);

export interface BuildOptions {
  skipCrawl?: boolean;
  skipStatic?: boolean;
  budget?: number;
  env?: string;
  /** Lines for the user (stdout). */
  out: (line: string) => void;
  /** Lines that stay (stderr): a note on a docs source, a coverage file that could not be written. */
  log: (line: string) => void;
  /** Progress lines (every ingested file, crawled page and analyst step); default: log. */
  progress?: (line: string) => void;
}

export interface BuildReport {
  docs: { name: string; files: number; written: number; unchanged: number }[];
  repos: { name: string; files: number; status: string; counts: Record<string, number>; skipped: string[] }[];
  crawl?: { environment: string; actors: string[]; pages: number; requests: number; endpoints: number; scripts: number; sourceMaps: number; forms: number; edges: number };
  xref?: { exact: number; pattern: number; guess: number; unmatchedEndpoints: number; unmatchedHandlers: number; unmatchedPages: number };
  scheme?: { state: SchemeState; rounds: number; counts: ReturnType<typeof schemeCounts>; feedback: string; evidence: string };
  modelCalls: number;
  budget: number;
  /** The budget message when the build stopped early. */
  stopped?: string;
  /**
   * With `stopped`: the command that goes on. Past the walks it keeps what this build made of them (`--skip-…`), so no page
   * is opened a second time; `walked` says which of the two it is. (A build that fails past the walks
   * throws, and its error carries that command as `goOn`.)
   */
  goOn?: { command: string; walked: boolean };
  index?: { files: number; chunks: number };
  commit: string;
  ms: number;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The environment the build crawls: the named one, else the first dev-tier one, else the first production one. The crawl is code that
 * follows links (it submits only the login form): explore, which says whether a model may plan a step there, has no say in it.
 */
export function crawlTarget(product: Product, name?: string): { name: string; environment: Environment } | undefined {
  if (name !== undefined) return selectEnvironment(product, name);
  return tierEnvironment(product, "dev") ?? tierEnvironment(product, "prod");
}
const firstLine = (text: string) => text.split("\n")[0] || "";

/** One actor's walk of a crawl: a guest, or an account signed in first. */
interface Pass {
  as: string;
  outDir: string;
  account?: { name: string; fields: Record<string, string>; loginPath: string; signedIn?: string };
}

/**
 * A guest, then each account the environment has, each into a folder of its own under `root`; the first account's pages
 * are `root` itself (the guest's, when there is no account).
 */
export function passesOf(product: Product, root: string, environment: string): Pass[] {
  const accounts = Object.entries(product.accounts).filter(([name]) => accountOn(product, name, environment));
  return [
    { as: "guest", outDir: accounts.length === 0 ? root : join(root, "guest") },
    ...accounts.map(([name, fields], i) => ({ as: name, outDir: i === 0 ? root : join(root, name), account: { name, fields, loginPath: product.crawl.loginPath, ...(product.crawl.signedIn === undefined ? {} : { signedIn: product.crawl.signedIn }) } })),
  ];
}

/** The passes of one crawl in one browser, each on a page of its own. */
async function crawlPasses(passes: Pass[], crawl: (page: PageLike, pass: Pass) => Promise<CrawlResult>, context: ContextOptions): Promise<CrawlResult[]> {
  const results: CrawlResult[] = [];
  const browser = await launchBrowser();
  try {
    for (const pass of passes) {
      // With what the environment asks of a context: its HTTP sign-in, its own certificate.
      const page = await browser.newPage(context);
      try {
        results.push(await crawl(page, pass));
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
  return results;
}

/**
 * Why the passes of a crawl are no crawl to build knowledge from, and what to do about it, each a part of one sentence for
 * the user. A guest the product keeps out (a 401 for a product that signs its members in) is still a crawl, and so is an
 * account with nothing to type, which walks as a guest and is kept out as one: those passes are not made, the members' are.
 */
export function noCrawl(envName: string, baseUrl: string, passes: Pass[], results: CrawlResult[]): { why: string; fix: string } | undefined {
  const notMade = results.flatMap((result, i) => (result.unreachable === undefined ? [] : [{ result, why: result.unreachable, pass: passes[i] as Pass }]));
  const again = "run omniqa knowledge build again";
  const where = `environment ${envName} at ${baseUrl}`;
  // The product fails: nothing answers, or a 5xx. First, whoever met it: an account's "could not sign in" behind a gateway's
  // 502 names the wrong thing, and a file written without the one actor who met it reads as if that actor never asked.
  const down = notMade.find(({ result }) => result.cause === "no-answer" || (result.status ?? 0) >= 500);
  if (down !== undefined) return { why: `${where} did not load${notMade.length === results.length ? "" : ` for ${down.pass.as}`} (is the product running there?): ${down.why}`, fix: `${again} once it answers` };
  // An account that was to sign in and did not is what a user fixes in their own files.
  const signIn = notMade.find(({ result }) => result.cause === "sign-in");
  if (signIn !== undefined) return { why: signIn.why.replace(/^(could not sign in as \S+)/, `$1 on ${envName}`), fix: `check the account's values in .env and crawl.login_path in ${PRODUCT_FILE}, then ${again}` };
  // An account that signed in and was given no page, while others walk.
  const member = notMade.find(({ result, pass }) => pass.account !== undefined && result.as === pass.as);
  if (member !== undefined) return { why: `${where} gave ${member.pass.as} no page to crawl: ${member.why}`, fix: `${again} once it does` };
  // What is left not made was asked as a guest. Some pass was made: a crawl.
  const first = notMade[0];
  if (first === undefined || notMade.length < results.length) return undefined;
  // No pass at all, and the product answers: what would let the crawl in depends on what kept it out.
  const fix = first.result.cause === "excluded"
    ? `take the entry that matches the start page out of crawl.exclude or the environment's deny list in ${PRODUCT_FILE}`
    : first.result.status === 404
      ? `check the environment's url in ${PRODUCT_FILE}`
      : `give the crawl a way in (an account that signs in, with a password or a one-time code, in ${ACCOUNTS_FILE}, or the environment's cookies: in ${PRODUCT_FILE})`;
  return { why: `${where} gives no visitor a page to crawl: ${first.why}`, fix: `${fix}, then ${again}` };
}
/** `noCrawl` as the one sentence a build stops with: what was not rewritten, then what to do. */
const stopLine = (no: { why: string; fix: string }, kept: string): string => `${no.why}. ${kept}; ${no.fix} (--skip-crawl builds from the crawl on disk)`;

/**
 * The hosts walks saw beside the product's own (a partner's site its pages link to, a service they ask) are added to
 * `.omniqa/approved-hosts.yaml`, each switched off: a product links to hosts that are not its owner's, and nothing is opened or asked
 * there before the owner says so. The line that names the new ones; none where the file already names them all.
 */
export async function gatherHosts(cwd: string, baseUrl: string, walks: CrawlResult[]): Promise<string | undefined> {
  const found = linkedHostsOf(baseUrl, walks.flatMap((walk) => walk.seen?.asked ?? []), walks.flatMap((walk) => walk.seen?.outbound ?? []));
  let added: string[];
  try {
    added = await addHosts(cwd, found);
  } catch (err) {
    // A file its owner broke: the walk is made and paid for, so the build goes on and says it. A run that needs the switches stops on it.
    return `hosts: ${HOSTS_FILE} was not read, so no host was added to it: ${firstLine((err as Error).message)}`;
  }
  if (added.length === 0) return undefined;
  const shown = 10;
  return `hosts: ${added.length} new in ${HOSTS_FILE}, switched off: ${added.slice(0, shown).join(", ")}${added.length > shown ? ` and ${added.length - shown} more` : ""} (there, tests: true lets a test open a host)`;
}

const isRemote = (s: string): boolean => /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(s);

/** The env var names the analyst and reviewer models need that are not set. */
export async function missingKnowledgeKeys(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const config = await loadConfig(cwd);
  return [...new Set([modelFor(config.models, "analyst").apiKeyEnv, modelFor(config.models, "reviewer").apiKeyEnv])].filter((n) => env[n] === undefined || env[n] === "");
}

export const staticLine = (name: string, files: number, status: string, s: StaticFacts | undefined, parsed: ReturnType<typeof parseStaticSections> | undefined, calls: number): string => {
  if (s !== undefined) return `static: ${name} ${files} files (${status}): routes ${s.routes.length}, handlers ${s.handlers.length}, models ${s.models.length}, auth ${s.auth.length}, flags ${s.flags.length}, integrations ${s.integrations.length}, env ${s.env.length}, pipeline ${s.pipeline.length}, tests ${s.tests.length}; skipped: ${s.skipped.join(" | ") || "nothing"}; ${plural(calls, "model call")}`;
  return `static: ${name} ${files} files (${status}): routes ${parsed?.routes.length ?? 0}, handlers ${parsed?.handlers.length ?? 0}, models ${parsed?.models.length ?? 0}`;
};

/** The passes in order: static, docs, crawl, xref, scheme, index; one line per pass through `o.out`; a BudgetExceeded ends the build with `report.stopped`. */
export async function buildKnowledge(cwd: string, env: NodeJS.ProcessEnv, o: BuildOptions): Promise<BuildReport> {
  const progress = o.progress ?? o.log;
  const started = Date.now();
  const missing = await missingKnowledgeKeys(cwd, env);
  if (missing.length > 0) throw new Error(`the knowledge build needs ${missing.join(", ")} in .env (the analyst and reviewer models)`);
  const config = await loadConfig(cwd);
  const product = await loadProduct(cwd, env);
  const knowledgeDir = join(cwd, KNOWLEDGE_DIR);
  const limit = o.budget ?? DEFAULT_BUDGET;
  const budget = budgeted(createModels(config.models, { env }), limit);
  const accountValues = productSecrets(product);
  const redact = redactor([...secretValues(config, env), ...accountValues]);
  const transcript = await openTranscript(join(cwd, RUNS_DIR), transcriptName("knowledge"), { redact });
  const report: BuildReport = { docs: [], repos: [], modelCalls: 0, budget: limit, commit: "no-repo", ms: 0 };
  const counts: KnowledgeCounts = {};
  const now = new Date();
  let stamp = knowledgeStamp(await knowledgeCommit(knowledgeDir), now);
  // only the scheme pass writes scheme.md; a build stopped after the analyst rewrote it leaves a draft
  const readScheme = () => readFile(join(knowledgeDir, "scheme.md"), "utf8").catch(() => undefined);
  const schemeBefore = await readScheme();

  const branch: Record<string, string> = env.OMNIQA_BRANCH ? { branch: env.OMNIQA_BRANCH } : {};
  const chosen = o.skipCrawl ? undefined : crawlTarget(product, o.env);
  /**
   * The look before a walk: every pass signs in and opens the first page the walk would, and writes and sends nothing. The
   * walk's own frontier (its budget, its lists, the pages the product names for it), so the two agree on whether there is a
   * page to open; it stops at the first one that does.
   */
  const look = (envName: string, environment: Environment, baseUrl: string, passes: Pass[]) =>
    crawlPasses(passes, (page, pass) => crawlSite(page, { baseUrl, outDir: pass.outDir, maxPages: product.crawl.maxPages, maxDepth: product.crawl.maxDepth, exclude: product.crawl.exclude, deny: environment.deny, seeds: product.crawl.seeds, seed: environment, redact, probe: true, ...(pass.account === undefined ? {} : { account: pass.account }), log: (l) => progress(`crawl ${envName} as ${pass.as}: ${l}`) }), contextOptionsFor(environment, baseUrl));
  // 0. Is there a site to crawl? Asked before anything is rewritten or paid for: every pass signs in and opens the start page,
  // and writes nothing. A build that went on over a site that was down wrote empty request files and paid for a scheme of them.
  if (chosen !== undefined) {
    const baseUrl = resolveEnvironmentUrl(chosen.environment, branch);
    const passes = passesOf(product, join(knowledgeDir, "crawl"), chosen.name);
    const no = noCrawl(chosen.name, baseUrl, passes, await look(chosen.name, chosen.environment, baseUrl, passes));
    if (no !== undefined) throw new Error(stopLine(no, "Nothing was rewritten"));
  }

  try {
    // 1. the repository maps with their dissection and the analyst summary, then the stamp every later file carries
    if (o.skipStatic) o.out("static: skipped");
    const gitEnv = changelogGitEnv(config, env, product);
    for (const source of o.skipStatic ? [] : product.repos ?? []) {
      const before = budget.used;
      const r = await ingest({ source: isRemote(source) ? source : resolve(cwd, source), knowledgeDir, deep: true, role: "analyst", models: budget.models, ...(gitEnv === undefined ? {} : { gitEnv }), tokenEnv: config.changelog?.tokenEnv, log: (l) => progress(`ingest: ${l}`) });
      const parsed = r.static === undefined ? parseStaticSections(await readFile(r.file, "utf8")) : undefined;
      const s = r.static;
      const rowCounts: Record<string, number> = s === undefined ? { routes: parsed?.routes.length ?? 0, handlers: parsed?.handlers.length ?? 0, models: parsed?.models.length ?? 0 } : { routes: s.routes.length, handlers: s.handlers.length, models: s.models.length, auth: s.auth.length, flags: s.flags.length, integrations: s.integrations.length, env: s.env.length, pipeline: s.pipeline.length, tests: s.tests.length };
      report.repos.push({ name: r.name, files: r.files, status: r.status, counts: rowCounts, skipped: s?.skipped ?? [] });
      o.out(staticLine(r.name, r.files, r.status, s, parsed, budget.used - before));
      counts.routes = (counts.routes ?? 0) + (rowCounts.routes ?? 0);
      counts.handlers = (counts.handlers ?? 0) + (rowCounts.handlers ?? 0);
      counts.models = (counts.models ?? 0) + (rowCounts.models ?? 0);
    }
    if (!o.skipStatic && (product.repos ?? []).length === 0) o.out("static: no repositories in product.yaml");
    stamp = await stampMaps(knowledgeDir, now);
    report.commit = await knowledgeCommit(knowledgeDir);
    if (report.repos.length > 0) await recordKnowledge(cwd, { lastIngest: new Date().toISOString(), repos: [...new Set([...((await readState(cwd)).knowledge?.repos ?? []), ...report.repos.map((r) => r.name)])].toSorted() });

    // 2. the documentation in full: the docs: entries, then each repository's own README.md and docs/
    const sources = await docSources(cwd, product);
    const docPages = pageRenderer();
    try {
      for (const source of sources) {
        try {
          const d = await ingestDocs({ ...source, knowledgeDir, stamp, render: docPages.render });
          if (d.unread !== undefined) {
            o.out(`docs: ${d.name} not read: ${d.unread}; ${SAVE_IT}`);
            continue;
          }
          for (const note of d.notes) o.log(`docs ${d.name}: ${note}`);
          report.docs.push({ name: d.name, files: d.files, written: d.written, unchanged: d.unchanged });
          o.out(`docs: ${d.name} ${plural(d.files, "file")} (${d.written} written, ${d.unchanged} unchanged)`);
        } catch (err) {
          o.out(`docs: ${source.label} failed: ${firstLine((err as Error).message)}; skipped`);
        }
      }
    } finally {
      await docPages.close();
    }
    if (sources.length === 0) o.out("docs: none");
    counts.docs = report.docs.reduce((n, d) => n + d.files, 0);

    // 3. the crawl with network capture, as a guest and as each account
    if (chosen === undefined) {
      o.out(o.skipCrawl ? "crawl: skipped" : "crawl: skipped (no environment)");
    } else {
      const { name: envName, environment } = chosen;
      const baseUrl = resolveEnvironmentUrl(environment, branch);
      const capture = createNetMap(baseUrl);
      const passes = passesOf(product, join(knowledgeDir, "crawl"), envName);
      const results = await crawlPasses(passes, (page, pass) => crawlSite(page, { baseUrl, outDir: pass.outDir, maxPages: product.crawl.maxPages, maxDepth: product.crawl.maxDepth, exclude: product.crawl.exclude, deny: environment.deny, seeds: product.crawl.seeds, seed: environment, capture, redact, stamp, ...(pass.account === undefined ? {} : { account: pass.account }), log: (l) => progress(`crawl ${envName} as ${pass.as}: ${l}`) }), contextOptionsFor(environment, baseUrl));
      // The site was there a moment ago (pass 0) and is not now, or an account no longer signs in: what is on disk of the requests and the scheme stays.
      const gone = noCrawl(envName, baseUrl, passes, results);
      if (gone !== undefined) throw new Error(stopLine(gone, "The requests, the cross-reference and the scheme were not rewritten"));
      const pages = results.reduce((n, r) => n + r.pages, 0);
      const net = await writeNetMap(capture, knowledgeDir, stamp, { log: o.log, redact });
      // Who the crawl was made as: a guest the product keeps out is named with why, not among the actors.
      const walkedAs = passes.filter((_, i) => results[i]?.unreachable === undefined).map((p) => p.as);
      const notAs = [
        ...passes.flatMap((p, i) => (results[i]?.unreachable === undefined ? [] : [`${p.as} (${results[i]?.unreachable})`])),
        ...Object.keys(product.accounts).filter((name) => !accountOn(product, name, envName)).map((name) => `${name} (${onlyOn(product, name)})`),
      ];
      report.crawl = { environment: envName, actors: walkedAs, pages, requests: net.requests, endpoints: net.endpoints, scripts: net.scripts, sourceMaps: net.sourceMaps, forms: net.forms, edges: net.edges };
      await recordKnowledge(cwd, { lastCrawl: new Date().toISOString(), pages: results[passes.findIndex((p) => p.outDir === join(knowledgeDir, "crawl"))]?.pages ?? 0 });
      o.out(`crawl ${envName} as ${walkedAs.join(", ")}: ${pages} pages, ${net.requests} requests, ${net.endpoints} endpoints, ${plural(net.scripts, "script")} (${plural(net.sourceMaps, "source map")}), ${net.forms} forms, ${net.edges} links${notAs.length === 0 ? "" : `; not walked as ${notAs.join(", ")}`}`);
      const hosts = await gatherHosts(cwd, baseUrl, results);
      if (hosts !== undefined) o.out(hosts);
    }

    // 4. the cross-reference from the files on disk, so skipped passes still count
    const x = await rebuildXref(knowledgeDir, stamp);
    report.xref = { exact: x.exact, pattern: x.pattern, guess: x.guess, unmatchedEndpoints: x.unmatchedEndpoints, unmatchedHandlers: x.unmatchedHandlers, unmatchedPages: x.unmatchedPages };
    counts.endpoints = x.endpoints;
    counts.pages = x.pages;
    counts.requests = report.crawl?.requests ?? counts.requests;
    counts.xref = x.rows;
    o.out(xrefLine(x));

    // 5. the scheme: the analyst writes, the reviewer judges, up to three rounds
    const creator = await createKnowledgeCreator({ cwd, env, config, product, models: budget.models, transcript, log: progress });
    const schemeStart = budget.used;
    try {
      let round = 0;
      let line = "";
      const history: { round: number; verdict: ReviewVerdict }[] = [];
      const reviewed = await withReview<Scheme>({
        transcript,
        label: "knowledge",
        create: async (feedback) => {
          round++;
          const before = budget.used;
          const scheme = await creator.draft(feedback);
          line = `creator wrote ${plural(scheme.parts.length, "part")}, ${plural(scheme.connections.length, "connection")} in ${plural(budget.used - before, "model call")}`;
          return scheme;
        },
        review: async (scheme) => {
          const verdict = await creator.review(scheme);
          history.push({ round, verdict });
          o.out(`scheme: round ${round}: ${line}; reviewer: ${verdict.verdict} — ${firstLine(verdict.feedback || verdict.evidence)}`);
          return verdict;
        },
      });
      const text = await readFile(join(knowledgeDir, "scheme.md"), "utf8");
      const c = schemeCounts(text);
      const state: SchemeState = reviewed.needsHuman ? "needsHuman" : "approved";
      await writeFile(join(knowledgeDir, "review.md"), renderReview({ verdict: reviewed.verdict, rounds: reviewed.rounds, needsHuman: reviewed.needsHuman, history }, stamp));
      report.scheme = { state, rounds: reviewed.rounds, counts: c, feedback: reviewed.verdict.feedback, evidence: reviewed.verdict.evidence };
      counts.parts = c.parts;
      counts.connections = c.connections;
      const sizes = `${plural(c.parts, "part")}, ${plural(c.connections, "connection")}, ${plural(c.entryPoints, "entry point")}, ${c.entities === 1 ? "1 entity" : `${c.entities} entities`}`;
      const schemeCalls = plural(budget.used - schemeStart, "model call");
      o.out(state === "approved" ? `scheme: approved after ${plural(reviewed.rounds, "round")} (${sizes}); ${schemeCalls}` : `scheme: needs a human after ${plural(reviewed.rounds, "round")} (${sizes}); last feedback: ${firstLine(reviewed.verdict.feedback)}; ${schemeCalls}`);
    } finally {
      creator.close();
    }

    // 6. the index and the version
    report.index = await indexProject(cwd);
    o.out(`index: ${plural(report.index.chunks, "chunk")} from ${plural(report.index.files, "file")}`);
    const builtAt = new Date().toISOString();
    // A pass this build skipped left its files, so its counts stay too.
    await recordKnowledge(cwd, { commit: report.commit, builtAt, scheme: report.scheme?.state ?? "draft", modelCalls: budget.used, counts: { ...(await readState(cwd)).knowledge?.counts, ...counts }, accounts: Object.keys(product.accounts) });
    o.out(`knowledge commit: ${report.commit} built ${builtAt}; ${plural(budget.used, "model call")} of ${limit}`);
  } catch (err) {
    // The cross-reference is written after the walks: a build that ends past it has made them, and going on needs none again.
    const walked = report.xref !== undefined;
    const keep = walked ? "--skip-static --skip-crawl " : "";
    // A failure past the walks (the analyst ran out of steps, a model's key) carries the command too: `goOn` on the error.
    if (!(err instanceof BudgetExceeded)) throw walked ? Object.assign(err as Error, { goOn: `omniqa knowledge build ${keep}`.trim() }) : err;
    report.stopped = err.message;
    report.goOn = { command: `omniqa knowledge build ${keep}--budget ${limit * 2}`, walked };
    await recordKnowledge(cwd, { modelCalls: budget.used, ...((await readScheme()) === schemeBefore ? {} : { scheme: "draft" }) });
  }
  await writeCoverageFile(cwd).catch((err: Error) => o.log(`coverage: ${err.message.split("\n")[0]}`));
  report.modelCalls = budget.used;
  report.ms = Date.now() - started;
  return report;
}

/** One reviewer verdict on the scheme on disk: review.md and state.knowledge.scheme follow. */
export async function reviewKnowledge(cwd: string, env: NodeJS.ProcessEnv, o: Pick<BuildOptions, "out" | "log" | "progress">): Promise<{ verdict: ReviewVerdict; state: SchemeState }> {
  const missing = await missingKnowledgeKeys(cwd, env);
  if (missing.length > 0) throw new Error(`the knowledge review needs ${missing.join(", ")} in .env (the reviewer model)`);
  const config = await loadConfig(cwd);
  const product = await loadProduct(cwd, env);
  const knowledgeDir = join(cwd, KNOWLEDGE_DIR);
  const text = await readFile(join(knowledgeDir, "scheme.md"), "utf8").catch(() => undefined);
  if (text === undefined) throw new Error("no scheme at .omniqa/knowledge/scheme.md yet: run omniqa knowledge build");
  const budget = budgeted(createModels(config.models, { env }), 3);
  const accountValues = productSecrets(product);
  const transcript = await openTranscript(join(cwd, RUNS_DIR), transcriptName("knowledge-review"), { redact: redactor([...secretValues(config, env), ...accountValues]) });
  const creator = await createKnowledgeCreator({ cwd, env, config, product, models: budget.models, transcript, log: o.progress ?? o.log });
  try {
    const verdict = await creator.review(text);
    await transcript.append({ kind: "review", label: "knowledge-review", round: 1, verdict });
    const stamp = knowledgeStamp(await knowledgeCommit(knowledgeDir), new Date());
    await writeFile(join(knowledgeDir, "review.md"), renderReview({ verdict, rounds: 1, needsHuman: false, history: [{ round: 1, verdict }] }, stamp));
    const state: SchemeState = verdict.verdict === "approve" ? "approved" : "draft";
    await recordKnowledge(cwd, { scheme: state });
    await writeCoverageFile(cwd).catch((err: Error) => o.log(`coverage: ${err.message.split("\n")[0]}`));
    o.out(`scheme: ${verdict.verdict} — ${firstLine(verdict.feedback || verdict.evidence)}; ${plural(budget.used, "model call")}`);
    return { verdict, state };
  } finally {
    creator.close();
  }
}

/** `omniqa knowledge build|review` */
export async function knowledge(args: string[], cwd: string): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "--help" || sub === "-h") {
    stdout.write(USAGE);
    return 0;
  }
  if (sub !== "build" && sub !== "review") {
    stderr.write(`omniqa knowledge: ${sub === undefined ? "a subcommand is required" : `unknown subcommand "${sub}"`}\n\n${USAGE}`);
    return 1;
  }
  let values: { "skip-crawl"?: boolean; "skip-static"?: boolean; budget?: string; env?: string; help?: boolean };
  try {
    values = parseArgs({ args: rest, strict: true, options: { "skip-crawl": { type: "boolean" }, "skip-static": { type: "boolean" }, budget: { type: "string" }, env: { type: "string" }, help: { type: "boolean", short: "h" } } }).values;
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  // The review is the reviewer once more on the scheme as it is: a flag of the build would be read and do nothing.
  const idle = sub === "review" ? (["budget", "skip-crawl", "skip-static", "env"] as const).find((k) => values[k] !== undefined) : undefined;
  if (idle !== undefined) {
    stderr.write(`omniqa knowledge review: --${idle} is a flag of the build; the review is the reviewer once more on the scheme as it is, and takes none\n`);
    return 1;
  }
  const budget = values.budget === undefined ? undefined : Number(values.budget);
  if (budget !== undefined && (!Number.isInteger(budget) || budget < 1)) {
    stderr.write("omniqa knowledge: --budget must be a positive integer\n");
    return 1;
  }
  const env = runEnv(cwd, { heal: false });
  const sinks = terminalSinks("omniqa knowledge: ");
  const o: BuildOptions = { out: sinks.out, log: sinks.log, progress: sinks.progress };
  if (values["skip-crawl"] === true) o.skipCrawl = true;
  if (values["skip-static"] === true) o.skipStatic = true;
  if (budget !== undefined) o.budget = budget;
  if (values.env !== undefined) o.env = values.env;
  try {
    if (sub === "review") {
      await reviewKnowledge(cwd, env, o);
      return 0;
    }
    const report = await buildKnowledge(cwd, env, o);
    if (report.stopped !== undefined) {
      stdout.write(`omniqa knowledge build: stopped: ${report.stopped}\n`);
      if (report.goOn?.walked === true) stdout.write(`omniqa knowledge build: go on with ${report.goOn.command}: ${KEPT}\n`);
      return 1;
    }
    return 0;
  } catch (err) {
    stderr.write(`omniqa knowledge ${sub}: ${firstLine((err as Error).message)}\n`);
    const goOn = failedPast(err);
    if (goOn !== undefined) stderr.write(`omniqa knowledge build: once that is fixed, go on with ${goOn}: ${KEPT}\n`);
    return 1;
  } finally {
    sinks.done();
  }
}
