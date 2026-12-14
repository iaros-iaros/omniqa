import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { type ChangelogState, type ProposalsSection, type MarkerPush, type Synced, type Waiting, budgeted, caseTier, carriedProposals, BudgetExceeded, changedPaths, changelogGitEnv, changeSetLines, createModels, currentBranch, defaultBranch, describeChangeSet, git, ingest, HOSTS_FILE, KNOWLEDGE_DIR, KNOWLEDGE_STAMP, knowledgeCommit, localChangeSet, loadConfig, loadProduct, mapImpact, mergeEndpoints, openTranscript, parseEndpoints, parseRemote, parseStaticSections, planPath, postText, pushSynced, readCrawl, readPlan, readState, readSynced, README_FILE, RECORDINGS_DIR, readmeHasBlock, recordKnowledge, recordLastSeen, recordOwedCrawl, recordRun, recordSync, redactor, updateSync, removePendingChange, renderImpact, renderProposals, remoteBranch, renderReview, repoDirsOf, repoNameOf, resolveEnvironmentUrl, RUNS_DIR, selectEnvironment, schemeCounts, secretValues, SPEC_FILE, stampKnowledge, stampMaps, STATE_FILE, syncedRef, takeBranch, tierEnvironment, transcriptName, withReview, writeCoverageFile, writePlan, type Budgeted, type ChangeEvent, type ChangeSet, type ChangeSource, type Environment, type Impact, type KnowledgeCounts, type OmniqaConfig, type Plan, type PlanCase, type Product, type ReviewVerdict, type Scheme, type SchemeState, type State, type SyncSummary, type Transcript, productSecrets } from "@omniqa/core";
import { contextOptionsFor, crawlSite, createNetMap, launchBrowser, writeNetMap, type BrowserLike, type CrawlResult } from "@omniqa/web";
import { createGitHub } from "@omniqa/github";
import { createGitLab, gitlabUrl } from "@omniqa/gitlab";
import { gatherHosts, staticLine } from "./commands/knowledge.ts";
import { persistOutcome, selectGitHost } from "./commands/persist.ts";
import { hasKnowledge, indexProject } from "./commands/reindex.ts";
import { persistedText } from "./commands/status.ts";
import type { ReportTest } from "./commands/generate.ts";
import { artifactsArePublic, failureReport, testModelCalls, type JsonReport } from "./commands/test.ts";
import { removeReport, REPORT_DIR } from "./report.ts";
import { caseProject } from "./devices.ts";
import { createFixer } from "./fixer.ts";
import { createKnowledgeCreator, rebuildXref, xrefLine } from "./knowledge.ts";
import { hasWriteJob } from "./jobs.ts";
import { MAX_PROPOSALS, proposeCases } from "./planner.ts";
import { runCase, type Selected } from "./writer.ts";

export const DEFAULT_SYNC_BUDGET = 150;
/** Pages re-crawled per sync at most, the exact ones first. */
export const MAX_TARGET_PAGES = 20;

export interface SyncOptions {
  /** The environment the deploy landed on: the suite runs there (`suite`), the impacted pages are re-crawled there, the prod cases run there when it is a production tier (default with `suite`: the first production-tier environment, else the product's default environment; otherwise each tier's first exploring environment, else its first). */
  env?: string;
  budget?: number;
  /** Build the change set and the impact, then stop. */
  dryRun?: boolean;
  /** Commit or open a pull request for what the sync changed (default: on in CI). */
  persist?: boolean;
  scheduled?: boolean;
  /** Run every written case of the environment's tier on it before the maintenance, instead of the impacted cases: what a deploy job asks. Without `env`, the first production-tier environment, else the product's default environment. */
  suite?: boolean;
  /** Lines for the user (stdout). */
  out: (line: string) => void;
  /** Progress lines (stderr). */
  log: (line: string) => void;
  now?: () => Date;
}

export type SyncRequest =
  | { kind: "manual"; repo?: string; from?: string; to?: string }
  | { kind: "poll" }
  | { kind: "pending" }
  | { kind: "event"; event: ChangeEvent; eventId?: string };

/** A change set and where it came from: the pending change it drains, the repository directory on disk when there is one. */
export interface Resolved {
  changeSet: ChangeSet;
  /** The repository on disk when product.yaml has it: a `repos:` path, or the clone of a `repos:` git url under .omniqa/repos (made or pulled by the knowledge pass, so it may not exist yet). */
  repoDir?: string;
  eventId?: string;
}

export interface SyncContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  config: OmniqaConfig;
  product: Product;
  /** Repo name → directory on disk. */
  repoDirs: Record<string, string>;
  /** Repo name → its last synced commit as the remote's marker has it (syncedRef), when the marker is the later of it and this checkout's state.json: it then answers before that file, which only a merge moves. */
  synced?: Record<string, string>;
  /** Repo name → the pull request of a sync that waits, as the same marker has it (testsStandAt reads it). */
  waiting?: Record<string, Waiting>;
  /** The pages (paths of the site) an earlier sync could not crawl, as this checkout's state.json and the marker have them: crawled with this sync's own. */
  owed?: string[];
  now: () => Date;
  out: (line: string) => void;
  log: (line: string) => void;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const short = (sha: string) => sha.slice(0, 7);
const ids = (selected: Selected[]) => selected.map((s) => s.case.id).join(", ");
const firstLine = (text: string) => text.split("\n")[0] || "";
const isRemote = (s: string): boolean => /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(s);
const RANK = { exact: 3, pattern: 2, guess: 1 };

/** The dev-tier environment the sync crawls and runs the dev cases on: the named one when it is dev, else the first dev one with explore on, else the first dev one. */
export function devEnvironment(product: Product, name?: string): { name: string; environment: Environment } | undefined {
  return tierEnvironment(product, "dev", name);
}

export async function syncContext(cwd: string, env: NodeJS.ProcessEnv, o: Pick<SyncOptions, "out" | "log" | "now">): Promise<SyncContext> {
  const config = await loadConfig(cwd);
  const product = await loadProduct(cwd, env);
  return { cwd, env, config, product, repoDirs: repoDirsOf(cwd, product), now: o.now ?? (() => new Date()), out: o.out, log: o.log };
}

/** The git host that answers for the product repository: the configured changelog host, else the one gitHosts names; it reads with the token changelog.tokenEnv names when that variable is set (a private product repository), else the host's own token. */
export function changeSource(ctx: SyncContext, host?: ChangeEvent["host"]): ChangeSource & { name: string } {
  const which = host ?? ctx.config.changelog?.host ?? (ctx.config.gitHosts.gitlab !== undefined && ctx.config.gitHosts.github === undefined ? "gitlab" : "github");
  // the product token belongs to the changelog host only: a webhook from the other host keeps that host's own token, and so does the changelog host while the product token is unset
  const tokenEnv = which === ctx.config.changelog?.host && ctx.env[ctx.config.changelog.tokenEnv] ? ctx.config.changelog.tokenEnv : undefined;
  const withToken = (raw: unknown): unknown => (tokenEnv === undefined ? raw : { ...(raw as Record<string, unknown>), tokenEnv });
  if (which !== "gitlab") return createGitHub(withToken(ctx.config.gitHosts.github ?? {}), ctx.env);
  // A GitLab the config gives no address is the one the product's repository is on, never gitlab.com for a repository elsewhere.
  // ponytail: the first repos: url on a GitLab; a product on two of them says its url in the config.
  const given = { ...(ctx.config.gitHosts.gitlab as Record<string, unknown> | undefined) };
  const remote = (ctx.product.repos ?? []).find((entry) => parseRemote(entry)?.host.toLowerCase().includes("gitlab") === true);
  return createGitLab(withToken({ ...given, url: given.url ?? gitlabUrl(ctx.env, remote) }), ctx.env);
}

const knows = async (repoDir: string, sha: string): Promise<boolean> => git(repoDir, ["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false);

/** The commit of `name` the knowledge base describes: `state.knowledge.commit` is `name sha[, name sha]` (knowledgeCommit). */
const knowledgeCommitOf = (state: State, name: string): string | undefined => state.knowledge?.commit?.split(", ").map((part) => part.split(" ") as [string, string | undefined]).find(([n]) => n === name)?.[1];

/** The last synced commit of a repository: what the remote's marker says where it is the later of the two (runSync decides), else state.json. */
const seenCommit = (synced: Record<string, string> | undefined, state: State, name: string): string | undefined => (synced !== undefined && Object.hasOwn(synced, name) ? synced[name] : undefined) ?? state.changelog?.lastSeen[name];

/** Where a sync without --from starts: the last synced commit of the repository, else the commit its knowledge was built from. */
export const lastSynced = (state: State, name: string, synced?: Record<string, string>): string | undefined => seenCommit(synced, state, name) ?? knowledgeCommitOf(state, name);

/** The directory of the repository named by a host path (`o/r`) or a name, when product.yaml has it. */
const localDir = (ctx: SyncContext, repo: string): string | undefined => ctx.repoDirs[repoNameOf(repo)];

/** A change set for a webhook event: from the repository on disk when it has both commits, else from the host's compare. */
async function fromEvent(ctx: SyncContext, event: ChangeEvent): Promise<Resolved> {
  const name = repoNameOf(event.repo);
  const state = await readState(ctx.cwd);
  const after = event.after ?? event.ref?.replace(/^refs\/tags\//, "");
  if (after === undefined) throw new Error(`the ${event.kind} on ${event.repo} names no commit or tag to sync to`);
  const before = event.before ?? seenCommit(ctx.synced, state, name);
  if (before === undefined) throw new Error(`no earlier commit known for ${event.repo}: the ${event.kind} names none and no sync recorded one; run omniqa sync --from <sha> --to ${after} once`);
  const dir = localDir(ctx, event.repo);
  const base = { kind: event.kind, ref: event.ref, title: event.title, url: event.url };
  if (dir !== undefined && (await knows(dir, before)) && (await knows(dir, after))) {
    const c = await localChangeSet(dir, event.repo, before, after, event.kind);
    return { changeSet: { ...c, ...compact(base), host: event.host }, repoDir: dir };
  }
  const source = changeSource(ctx, event.host);
  const c = await source.compare(event.repo, before, after);
  return { changeSet: { host: event.host, repo: event.repo, before, after, ...compact(base), files: c.files, commits: c.commits, ...(c.url === undefined ? {} : { url: c.url }) }, ...(dir === undefined ? {} : { repoDir: dir }) };
}

const compact = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/**
 * The change sets a request asks for; `--poll` and the first poll are explained on `out`. A manual request names a repository of
 * product.yaml (the only one, or `--repo`) or `changelog.repo`: a `repos:` path is read with git on disk (no token; `--to` is its
 * HEAD); a `repos:` git url or `changelog.repo` goes through the host as a webhook does (`--to` is the head of `changelog.branch`),
 * since the url's clone under .omniqa/repos is gitignored, so stale by hand and absent in a fresh CI checkout: it answers only when
 * it has both commits, and the knowledge pass clones or pulls it afterwards.
 */
export async function resolveChangeSets(ctx: SyncContext, request: SyncRequest, dryRun = false): Promise<Resolved[]> {
  if (request.kind === "manual") {
    const names = Object.keys(ctx.repoDirs);
    const configured = ctx.config.changelog?.repo;
    const repo = request.repo ?? (names.length === 1 ? (names[0] as string) : configured);
    if (repo === undefined) throw new Error(names.length === 0 ? "no repository to compare: add repos: to product.yaml or changelog.repo to omniqa.config.ts" : `name the repository with --repo (${names.join(", ")})`);
    const name = repoNameOf(repo);
    // ponytail: a lastSeen ahead of --to (a poll recorded the head after a deploy) compares backwards; check ancestry with merge-base when it bites.
    const from = request.from ?? lastSynced(await readState(ctx.cwd), name, ctx.synced);
    if (from === undefined) throw new Error(`no commit to compare from for ${name}: nothing synced yet and no knowledge built from it; pass --from <sha>`);
    const dir = localDir(ctx, repo);
    const entry = (ctx.product.repos ?? []).find((x) => repoNameOf(x) === name);
    if (dir !== undefined && entry !== undefined && !isRemote(entry)) {
      const to = request.to ?? (await git(dir, ["rev-parse", "HEAD"]));
      return [{ changeSet: await localChangeSet(dir, name, from, to), repoDir: dir }];
    }
    const hostRepo = configured !== undefined && (repo === configured || repoNameOf(configured) === repo) ? configured : entry === undefined ? undefined : parseRemote(entry)?.path;
    if (hostRepo === undefined) throw new Error(`unknown repository ${JSON.stringify(repo)}: not a repos: path of product.yaml (${names.join(", ") || "none"}) nor changelog.repo (${configured ?? "none"})`);
    const source = changeSource(ctx);
    const host = ctx.config.changelog?.host ?? (source.name as ChangeSet["host"]);
    const to = request.to ?? (await source.branchHead(hostRepo, ctx.config.changelog?.branch ?? "main")).sha;
    // the change set is named as product.yaml names the repository (changelog.repo alone keeps its host path); the clone answers when it has both commits, else the host's compare (the token)
    const named = entry === undefined ? hostRepo : name;
    if (dir !== undefined && (await knows(dir, from)) && (await knows(dir, to))) return [{ changeSet: { ...(await localChangeSet(dir, named, from, to)), host }, repoDir: dir }];
    const c = await source.compare(hostRepo, from, to);
    return [{ changeSet: { host, repo: named, kind: "manual", before: from, after: to, files: c.files, commits: c.commits, ...(c.url === undefined ? {} : { url: c.url }), ...(c.commits.at(-1) === undefined ? {} : { title: c.commits.at(-1)!.title }) }, ...(dir === undefined ? {} : { repoDir: dir }) }];
  }
  if (request.kind === "poll") {
    const changelog = ctx.config.changelog;
    if (changelog === undefined) throw new Error("no changelog configured in omniqa.config.ts (changelog.host, changelog.repo); --poll has nothing to ask");
    const source = changeSource(ctx, changelog.host);
    const head = await source.branchHead(changelog.repo, changelog.branch);
    const name = repoNameOf(changelog.repo);
    const state = await readState(ctx.cwd);
    const seen = seenCommit(ctx.synced, state, name);
    if (seen === undefined) {
      await recordLastSeen(ctx.cwd, name, head.sha, ctx.now());
      ctx.out(`poll: ${changelog.repo} ${changelog.branch} at ${short(head.sha)}: first poll, recorded the head; nothing to compare`);
      return [];
    }
    const since = state.changelog?.lastPollAt ?? state.changelog?.lastSyncAt ?? new Date(0).toISOString();
    const merged = await source.mergedRequests(changelog.repo, changelog.branch, since);
    const releases = await source.releases(changelog.repo, since);
    const what = `${plural(merged.length, "merged request")}${merged.length === 0 ? "" : ` (${merged.map((m) => `#${m.number} ${m.title}`).join(", ")})`}, ${plural(releases.length, "release")}${releases.length === 0 ? "" : ` (${releases.map((r) => r.tag).join(", ")})`}`;
    if (seen === head.sha) {
      ctx.out(`poll: ${changelog.repo} ${changelog.branch} still at ${short(head.sha)}: ${what}; nothing to sync`);
      if (!dryRun) await recordLastSeen(ctx.cwd, name, head.sha, ctx.now());
      return [];
    }
    ctx.out(`poll: ${changelog.repo} ${changelog.branch} moved ${short(seen)}..${short(head.sha)}: ${what}`);
    const c = await source.compare(changelog.repo, seen, head.sha);
    const title = merged[0]?.title ?? head.title;
    const dir = localDir(ctx, changelog.repo);
    return [{ changeSet: { host: changelog.host, repo: changelog.repo, kind: "poll", before: seen, after: head.sha, ref: `refs/heads/${changelog.branch}`, ...(title === "" ? {} : { title }), files: c.files, commits: c.commits, ...(c.url === undefined ? {} : { url: c.url }) }, ...(dir === undefined ? {} : { repoDir: dir }) }];
  }
  if (request.kind === "event") return [{ ...(await fromEvent(ctx, request.event)), ...(request.eventId === undefined ? {} : { eventId: request.eventId }) }];
  const pending = (await readState(ctx.cwd)).pendingChanges;
  if (pending.length === 0) {
    ctx.out("nothing to sync: no pending changes (omniqa serve records them; --from <sha> or --poll builds one)");
    return [];
  }
  ctx.out(`pending: ${plural(pending.length, "change")} from omniqa serve`);
  const out: Resolved[] = [];
  for (const p of pending) {
    try {
      out.push({ ...(await fromEvent(ctx, p)), eventId: p.eventId });
    } catch (err) {
      ctx.out(`pending ${p.eventId} (${p.kind} on ${p.repo}): skipped: ${(err as Error).message.split("\n")[0]}`);
    }
  }
  return out;
}

/** The change set as the output shows it: `sync: ` before the first line. */
export function describeLines(c: ChangeSet): string[] {
  const [first, ...rest] = changeSetLines(c);
  return [`sync: ${first}`, ...rest];
}

/** The impact of a change set from the knowledge on disk, written to `.omniqa/runs/<ts>-impact.md`. */
export async function computeImpact(ctx: SyncContext, changeSet: ChangeSet): Promise<{ impact: Impact; file: string }> {
  const knowledgeDir = join(ctx.cwd, KNOWLEDGE_DIR);
  const read = (rel: string) => readFile(join(knowledgeDir, rel), "utf8").catch(() => "");
  const maps: Record<string, string> = {};
  for (const name of (await readdir(join(knowledgeDir, "repos")).catch(() => [])).toSorted()) maps[name] = await read(join("repos", name, "map.md"));
  const crawl = (await readCrawl(join(knowledgeDir, "crawl")).catch(() => [])).map((p) => ({ route: p.route, file: p.file }));
  const impact = mapImpact({ changeSet, repoName: repoNameOf(changeSet.repo), maps, xref: await read("xref.md"), plan: await readPlan(planPath(join(ctx.cwd, ctx.config.testDir))), crawl, scheme: await read("scheme.md") });
  const file = join(ctx.cwd, RUNS_DIR, `${ctx.now().toISOString().replace(/[:.]/g, "-")}-impact.md`);
  await mkdir(join(ctx.cwd, RUNS_DIR), { recursive: true });
  await writeFile(file, renderImpact(impact));
  return { impact, file };
}

export function impactLine(impact: Impact, file: string, cwd: string): string[] {
  const count = (c: "exact" | "pattern" | "guess") => impact.cases.filter((x) => x.confidence === c).length;
  return [
    `impact: ${plural(impact.sections.length, "section")}, ${plural(impact.routes.length, "route")}, ${plural(impact.pages.length, "page")}, ${plural(impact.endpoints.length, "endpoint")}, ${plural(impact.cases.length, "case")}; ${plural(impact.unmapped.length, "unmapped file")} → ${relative(cwd, file)}`,
    ...(impact.cases.length === 0 ? [] : [`  cases: ${impact.cases.map((c) => `${c.id} (${c.confidence})`).join(", ")}; exact ${count("exact")}, pattern ${count("pattern")}, guess ${count("guess")}`]),
  ];
}

/** What one sync works with beyond the context: its budget, transcript and redactor, the dev and production environments. */
interface SyncRun {
  budget: Budgeted;
  transcript: Transcript;
  redact: (text: string) => string;
  dev?: { name: string; environment: Environment };
  /** Where the prod cases run. */
  production?: { name: string; environment: Environment };
  /** Set once a case ran on production: the sync then persists through a pull request. */
  ranOnProduction?: boolean;
  /** The runs' model calls: counted in the total, never charged to the budget. */
  runCalls: number;
}

export interface KnowledgeUpdate {
  /** Repo maps rewritten. */
  maps: number;
  /** Routes of the pages re-crawled. */
  pages: string[];
  scheme: SyncSummary["knowledge"]["scheme"];
  /** Routes and `METHOD /path` handlers the change added to the map, and the routes it removed. */
  additions: { routes: string[]; endpoints: string[] };
  removedRoutes: string[];
  commit: string;
  stamp: string;
  /** The pages a crawl is owed once this pass is done: what it could not crawl, and what it was owed and did not get to. */
  owed: string[];
}

/**
 * What a change itself added to the rows of a repository's map, or took out of them: a row that is new, or gone, in a file
 * the change touches. The map in a checkout is as old as the last sync that committed (one that changes no test commits
 * none), so its difference with the product also holds what earlier changes did, and what an earlier sync already acted on:
 * the same case skipped again and the same route proposed again, at every deploy until a pull request is merged.
 */
export function ownChanges<T extends { file: string }>(old: T[], now: T[], key: (row: T) => string, touched: Set<string> | undefined): { added: string[]; removed: string[] } {
  const [before, after] = [new Set(old.map(key)), new Set(now.map(key))];
  const own = (row: T): boolean => touched === undefined || touched.has(row.file);
  return { added: [...new Set(now.filter((row) => !before.has(key(row)) && own(row)).map(key))], removed: [...new Set(old.filter((row) => !after.has(key(row)) && own(row)).map(key))] };
}

/** The impacted knowledge rewritten: the changed repository's map (its overview kept), a crawl of the impacted pages as every actor with their endpoint rows merged, on `preferred` (the --env environment) when it is given, the cross-reference, the scheme's impacted statements revised by the analyst behind the reviewer, the index and the knowledge commit. */
export async function updateKnowledge(ctx: SyncContext, r: Resolved, impact: Impact, run: SyncRun, preferred?: Where): Promise<KnowledgeUpdate> {
  const knowledgeDir = join(ctx.cwd, KNOWLEDGE_DIR);
  const name = repoNameOf(r.changeSet.repo);
  const mapFile = join(knowledgeDir, "repos", name, "map.md");
  const oldFacts = parseStaticSections(await readFile(mapFile, "utf8").catch(() => ""));
  const counts: KnowledgeCounts = { ...(await readState(ctx.cwd)).knowledge?.counts };

  // 1. the map: the dissection rewritten at the repository's current commit, the overview kept
  let maps = 0;
  const additions = { routes: [] as string[], endpoints: [] as string[] };
  let removedRoutes: string[] = [];
  const source = (ctx.product.repos ?? []).find((x) => repoNameOf(x) === name);
  if (source === undefined) {
    ctx.out(`static: ${r.changeSet.repo} is not a repos: source of product.yaml; its map was not rewritten`);
  } else {
    const gitEnv = changelogGitEnv(ctx.config, ctx.env);
    const result = await ingest({ source: isRemote(source) ? source : resolve(ctx.cwd, source), knowledgeDir, keepOverview: true, ...(gitEnv === undefined ? {} : { gitEnv }), log: (l) => ctx.log(`ingest: ${l}`) });
    const parsed = result.static === undefined ? parseStaticSections(await readFile(result.file, "utf8")) : undefined;
    ctx.out(staticLine(result.name, result.files, result.status, result.static, parsed, 0));
    if (result.commit !== undefined && !r.changeSet.after.startsWith(result.commit) && !result.commit.startsWith(r.changeSet.after)) ctx.out(`static: note: the repository on disk is at ${result.commit}, the change set ends at ${short(r.changeSet.after)}; the map describes what is on disk`);
    if (result.status === "written") maps = 1;
    // both sides read through the map's rows, so a row the parser cannot read (a path with parentheses) counts on neither
    const facts = parsed ?? parseStaticSections(await readFile(result.file, "utf8"));
    // The files this change touched, a renamed one under both names; undefined where the list is not whole (GitHub's
    // compare stops at 300 files), and every difference with the old map counts, as it did.
    const touched = r.changeSet.host === "local" || r.changeSet.files.length < 300 ? new Set(r.changeSet.files.flatMap((f) => (f.from === undefined ? [f.path] : [f.path, f.from]))) : undefined;
    const routes = ownChanges(oldFacts.routes, facts.routes, (x) => x.value, touched);
    additions.routes = routes.added;
    removedRoutes = routes.removed;
    additions.endpoints = ownChanges(oldFacts.handlers, facts.handlers, (h) => `${h.method} ${h.value}`, touched).added;
    counts.routes = facts.routes.length;
    counts.handlers = facts.handlers.length;
    counts.models = facts.models.length;
  }
  const stamp = await stampMaps(knowledgeDir, ctx.now());
  const commit = await knowledgeCommit(knowledgeDir);

  // 2. the impacted pages, re-crawled as a guest and as each account into their own directories; their endpoint rows replace the old ones
  const known = await readCrawl(join(knowledgeDir, "crawl")).catch(() => []);
  // a route with a placeholder is opened at the path the crawl once used for it
  const impacted = impact.pages.toSorted((a, b) => RANK[b.confidence] - RANK[a.confidence]).map((p) => known.find((k) => k.route === p.name.route)?.path ?? p.name.route).filter((p) => !/[{}]/.test(p));
  // The pages an earlier sync could not crawl (its site gave no answer, an account did not sign in) are crawled with this
  // one's: a sync moves the marker whatever its crawl did, so nothing else would crawl them before a change touches them again.
  const owed = ctx.owed ?? [];
  const targets = [...new Set([...impacted, ...owed])].slice(0, MAX_TARGET_PAGES);
  let owes = owed;
  const pages: string[] = [];
  // The crawl follows --env, where the change is live; else the dev tier, else production: the knowledge build's rule. No model acts in it, so explore has no say.
  const crawlOn = preferred ?? run.dev ?? run.production;
  if (crawlOn === undefined) ctx.out("crawl: skipped (no environment)");
  else if (targets.length === 0) ctx.out("crawl: skipped (no impacted page)");
  else {
    const { name: envName, environment } = crawlOn;
    const earlier = targets.filter((page) => !impacted.includes(page));
    if (earlier.length > 0) ctx.out(`crawl: ${plural(earlier.length, "page")} an earlier sync could not crawl: ${earlier.join(", ")}`);
    const baseUrl = resolveEnvironmentUrl(environment, ctx.env.OMNIQA_BRANCH ? { branch: ctx.env.OMNIQA_BRANCH } : {});
    const origin = new URL(baseUrl).origin;
    const capture = createNetMap(baseUrl);
    const accounts = Object.entries(ctx.product.accounts);
    const passes: { as: string; outDir: string; account?: { name: string; fields: Record<string, string>; loginPath: string } }[] = [
      { as: "guest", outDir: accounts.length === 0 ? join(knowledgeDir, "crawl") : join(knowledgeDir, "crawl", "guest") },
      ...accounts.map(([n, fields], i) => ({ as: n, outDir: i === 0 ? join(knowledgeDir, "crawl") : join(knowledgeDir, "crawl", n), account: { name: n, fields, loginPath: ctx.product.crawl.loginPath, ...(ctx.product.crawl.signedIn === undefined ? {} : { signedIn: ctx.product.crawl.signedIn }) } })),
    ];
    const tmp = await mkdtemp(join(tmpdir(), "omniqa-sync-crawl-"));
    const crawled = new Set<string>();
    /** The actors whose walk was not made (the site did not answer, an account did not sign in), each with why. */
    const notWalked = new Map<string, string>();
    let browser: BrowserLike | undefined;
    try {
      browser = await launchBrowser();
      const walks: CrawlResult[] = [];
      for (const pass of passes) {
        const page = await browser.newPage(contextOptionsFor(environment, baseUrl));
        const outDir = join(tmp, pass.as);
        try {
          // ponytail: the first target is the base url and the rest are seeds at depth 1 with the budget set to their count, so nothing else is followed; more than five targets under one parent path hit the crawler's sibling cap and are dropped.
          // The targets are pages the change touches, not the site's start page: the first one's error (a page the deploy removed, a member's page asked for as a guest) is its own.
          const walk = await crawlSite(page, { baseUrl: `${origin}${targets[0]}`, outDir, maxPages: targets.length, maxDepth: 1, exclude: ctx.product.crawl.exclude, deny: environment.deny, seeds: targets.slice(1), listed: true, seed: environment, capture, stamp, redact: run.redact, ...(pass.account === undefined ? {} : { account: pass.account }), log: (l) => ctx.log(`crawl ${envName} as ${pass.as}: ${l}`) });
          if (walk.unreachable !== undefined) notWalked.set(pass.as, walk.unreachable);
          walks.push(walk);
        } finally {
          await page.close();
        }
      }
      // An actor whose walk was not made (the site gave no answer, an account did not sign in): what the others saw of these
      // pages would replace the endpoint rows only that actor's walk gave, as a guest's walk in an account's place would its
      // pages. Nothing of the crawl is rewritten, as the knowledge build rewrites nothing then, and the sync goes on.
      if (notWalked.size > 0) {
        owes = [...new Set([...owed, ...targets])];
        ctx.out(`crawl ${envName}: not made: ${[...notWalked].map(([as, why]) => `${as} (${why})`).join(", ")}; the pages and the endpoints of the last crawl stay, and the next sync crawls ${targets.join(", ")}`);
      } else {
        owes = owed.filter((page) => !targets.includes(page));
        for (const pass of passes) {
          const outDir = join(tmp, pass.as);
          for (const p of await readCrawl(outDir).catch(() => [])) {
            await mkdir(pass.outDir, { recursive: true });
            await copyFile(join(outDir, p.file), join(pass.outDir, p.file));
            crawled.add(p.route);
          }
        }
        const tmpKnowledge = join(tmp, "knowledge");
        const net = await writeNetMap(capture, tmpKnowledge, stamp, { log: ctx.log, redact: run.redact });
        const fresh = parseEndpoints(await readFile(join(tmpKnowledge, "api", "endpoints.md"), "utf8").catch(() => ""));
        const previous = await readFile(join(knowledgeDir, "api", "endpoints.md"), "utf8").catch(() => "");
        await mkdir(join(knowledgeDir, "api"), { recursive: true });
        await writeFile(join(knowledgeDir, "api", "endpoints.md"), run.redact(stampKnowledge(mergeEndpoints(previous, fresh, [...crawled]), stamp)));
        pages.push(...crawled);
        const rows = fresh.filter((e) => e.pages.length === 0 || e.pages.some((p) => crawled.has(p))).length;
        ctx.out(`crawl ${envName} as ${passes.map((p) => p.as).join(", ")}: ${plural(pages.length, "page")} (${pages.join(", ")}): ${net.requests} requests, ${plural(rows, "endpoint row")} merged`);
      }
      // A host these pages link to or ask that the file does not name yet: added switched off, and said.
      const hosts = await gatherHosts(ctx.cwd, baseUrl, walks);
      if (hosts !== undefined) ctx.out(hosts);
    } finally {
      await browser?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // 3. the cross-reference
  const x = await rebuildXref(knowledgeDir, stamp);
  counts.endpoints = x.endpoints;
  counts.pages = x.pages;
  counts.xref = x.rows;
  ctx.out(xrefLine(x));

  // 4. the scheme: the statements the impact names are revised by the analyst, the reviewer judges, up to three rounds; no statement, no model
  let scheme: KnowledgeUpdate["scheme"] = "unchanged";
  let schemeState: SchemeState | undefined;
  const schemeFile = join(knowledgeDir, "scheme.md");
  const schemeStart = run.budget.used;
  if (impact.scheme.length === 0) ctx.out("scheme: unchanged (no statement cites the change)");
  else if (!existsSync(schemeFile)) {
    scheme = "skipped";
    ctx.out("scheme: skipped (no scheme.md yet: run omniqa knowledge build)");
  } else {
    ctx.out(`scheme: revising ${impact.scheme.map((i) => `${i.name.kind} ${i.name.name} (${i.confidence})`).join(", ")}`);
    const creator = await createKnowledgeCreator({ cwd: ctx.cwd, env: ctx.env, config: ctx.config, product: ctx.product, models: run.budget.models, transcript: run.transcript, log: ctx.log });
    try {
      const summary = [
        ...changeSetLines(r.changeSet),
        `impacted sections: ${impact.sections.map((i) => `${i.name} (${i.confidence})`).join(", ") || "none"}`,
        `re-crawled pages: ${pages.join(", ") || "none"}`,
        `impacted endpoints: ${impact.endpoints.map((e) => `${e.name} (${e.confidence})`).join(", ") || "none"}`,
        ...(additions.routes.length === 0 ? [] : [`routes added: ${additions.routes.join(", ")}`]),
        ...(additions.endpoints.length === 0 ? [] : [`handlers added: ${additions.endpoints.join(", ")}`]),
        ...(removedRoutes.length === 0 ? [] : [`routes removed: ${removedRoutes.join(", ")}`]),
      ].join("\n");
      let round = 0;
      let line = "";
      const history: { round: number; verdict: ReviewVerdict }[] = [];
      const reviewed = await withReview<Scheme>({
        transcript: run.transcript,
        label: "sync-knowledge",
        create: async (feedback) => {
          round++;
          const before = run.budget.used;
          const draft = await creator.draft(feedback, { summary, items: impact.scheme.map((i) => `${i.name.kind} ${i.name.name}`) });
          line = `creator wrote ${plural(draft.parts.length, "part")}, ${plural(draft.connections.length, "connection")} in ${plural(run.budget.used - before, "model call")}`;
          return draft;
        },
        review: async (draft) => {
          const verdict = await creator.review(draft);
          history.push({ round, verdict });
          ctx.out(`scheme: round ${round}: ${line}; reviewer: ${verdict.verdict} — ${firstLine(verdict.feedback || verdict.evidence)}`);
          return verdict;
        },
      });
      const c = schemeCounts(await readFile(schemeFile, "utf8"));
      await writeFile(join(knowledgeDir, "review.md"), renderReview({ verdict: reviewed.verdict, rounds: reviewed.rounds, needsHuman: reviewed.needsHuman, history }, stamp));
      counts.parts = c.parts;
      counts.connections = c.connections;
      scheme = reviewed.needsHuman ? "needsHuman" : "revised";
      schemeState = reviewed.needsHuman ? "needsHuman" : "approved";
      const sizes = `${plural(c.parts, "part")}, ${plural(c.connections, "connection")}, ${plural(c.entryPoints, "entry point")}, ${c.entities === 1 ? "1 entity" : `${c.entities} entities`}`;
      const calls = plural(run.budget.used - schemeStart, "model call");
      ctx.out(scheme === "revised" ? `scheme: revised after ${plural(reviewed.rounds, "round")} (${sizes}); ${calls}` : `scheme: needs a human after ${plural(reviewed.rounds, "round")} (${sizes}); last feedback: ${firstLine(reviewed.verdict.feedback)}; ${calls}`);
    } finally {
      creator.close();
    }
  }

  // 5. the index and the version
  const index = await indexProject(ctx.cwd);
  ctx.out(`index: ${plural(index.chunks, "chunk")} from ${plural(index.files, "file")}`);
  const builtAt = ctx.now().toISOString();
  await recordKnowledge(ctx.cwd, { commit, builtAt, ...(schemeState === undefined ? {} : { scheme: schemeState }), modelCalls: run.budget.used, counts });
  ctx.out(`knowledge commit: ${commit} built ${builtAt}; ${plural(run.budget.used, "model call")} of ${run.budget.limit}`);
  return { maps, pages, scheme, additions, removedRoutes, commit, stamp, owed: owes };
}

export type Outcome = "pass" | "healed" | "behaviour-changed" | "unsure" | "failed" | "fixed" | "regression" | "needs-human" | "skipped" | "not-run";

export interface CaseResult {
  id: string;
  title: string;
  file?: string;
  /** The case's tags as the plan has them: a notification names a test by its id and these. */
  tags?: string[];
  outcome: Outcome;
  /** The heal line, the error, the fixer's reasoning or why the case did not run. */
  detail?: string;
  /** The error of the run in which the test failed, kept when the fixer's reasoning takes `detail`. */
  failure?: string;
}

const OUTCOME_WORDS: Record<Outcome, string> = { pass: "pass", healed: "healed", "behaviour-changed": "behaviour changed", unsure: "unsure", failed: "failed", fixed: "fixed", regression: "regression", "needs-human": "needs a human", skipped: "skipped", "not-run": "not run" };
/** Each test of a JSON report by its title: pass, healed (a heal or re-verify line), behaviour changed, unsure or failed, with the first line that says why and its model calls. */
export function classifyRun(report: JsonReport): Map<string, { outcome: Outcome; detail?: string; calls: number }> {
  const out = new Map<string, { outcome: Outcome; detail?: string; calls: number }>();
  const visit = (suite: { specs?: { title: string; tests?: ReportTest[] }[]; suites?: unknown[] }) => {
    for (const spec of suite.specs ?? []) {
      const t = spec.tests?.[0];
      const results = t?.results ?? [];
      const annotations = (t?.annotations ?? []).map((a) => a.description ?? "");
      const heal = annotations.find((d) => /^omniqa: (healed|re-verified) /.test(d))?.split("\n")[0];
      const calls = t === undefined ? 0 : testModelCalls(t);
      const status = results.at(-1)?.status;
      if (status === "passed") out.set(spec.title, { outcome: heal === undefined ? "pass" : "healed", ...(heal === undefined ? {} : { detail: heal }), calls });
      else if (status === "skipped") out.set(spec.title, { outcome: "not-run", detail: "skipped by the test file (test.fixme or test.skip)", calls });
      else {
        const error = ((results.find((r) => r.error?.message !== undefined)?.error?.message ?? "failed").split("\n")[0] as string).replace(/^Error: /, "");
        out.set(spec.title, { outcome: /behavior changed at step/.test(error) ? "behaviour-changed" : /needs human review at step/.test(error) ? "unsure" : "failed", detail: error, calls });
      }
    }
    for (const child of suite.suites ?? []) visit(child as typeof suite);
  };
  visit(report);
  return out;
}

type Where = { name: string; environment: Environment };
/** A dev-tier environment, a production one with explore on, or one OMNIQA_ALLOW_EXPLORE names: the fixer may act there. */
const explores = (w: Where, env: NodeJS.ProcessEnv): boolean => w.environment.tier !== "prod" || w.environment.explore || env.OMNIQA_ALLOW_EXPLORE === w.name;
/** A case the run left failed, behaviour changed or unsure, where it ran and the run's error line: the fixer's input. */
interface Failed {
  selected: Selected;
  detail: string;
  where: Where;
  /** The project the case ran on, where the fixer runs it again. */
  project: string;
}
interface Group {
  where: Where;
  /** No --heal on a production environment: a miss heals there only where its explore is on. */
  heal: boolean;
  selected: Selected[];
}
const FAILED = new Set<Outcome>(["failed", "behaviour-changed", "unsure"]);
/** A test that failed on the change, however the fixer left it: what the plan pass is told, so that it proposes no case for what a regression broke. */
const JUDGED = new Set<Outcome>([...FAILED, "fixed", "regression", "needs-human"]);

/**
 * The written cases a sync runs, grouped by environment: with `suite`, every written case of that environment's tier, on it; else the impacted written cases, the dev ones on the dev environment, the prod ones on the production one. Cases that cannot run land in `notRun`.
 */
export function selectCases(plan: Plan, impact: Impact, run: SyncRun, suite: Where | undefined, notRun: CaseResult[]): Group[] {
  const groups = new Map<string, Group>();
  const add = (where: Where, s: Selected) => {
    const g = groups.get(where.name) ?? { where, heal: where.environment.tier !== "prod", selected: [] };
    g.selected.push(s);
    groups.set(where.name, g);
  };
  const all = plan.suites.flatMap((s) => s.cases.map((c) => ({ suite: s, case: c })));
  if (suite !== undefined) {
    for (const s of all) if (s.case.status === "written" && s.case.file !== undefined && s.case.tiers.includes(suite.environment.tier)) add(suite, s);
    return [...groups.values()];
  }
  const byId = new Map(all.map((x) => [x.case.id, x]));
  // ponytail: a case on a route the change removed runs too (removed routes are known only after the map is rewritten) and is marked skipped by the plan pass; the plan pass runs last, so a budget stop leaves it failed.
  for (const i of impact.cases) {
    const found = byId.get(i.id);
    if (found === undefined) continue;
    const c = found.case;
    const base = { id: c.id, title: c.title, ...(c.file === undefined ? {} : { file: c.file }) };
    if (c.status !== "written" || c.file === undefined) notRun.push({ ...base, outcome: "not-run", detail: c.status });
    else if (caseTier(c) === "prod") {
      if (run.production === undefined) notRun.push({ ...base, outcome: "not-run", detail: "a prod case and no production-tier environment" });
      else add(run.production, found);
    } else if (run.dev === undefined) notRun.push({ ...base, outcome: "not-run", detail: "no dev-tier environment" });
    else add(run.dev, found);
  }
  return [...groups.values()];
}

/** Pass 1: the selected cases run, one omniqa test run per environment; each ends pass, healed, behaviour changed, unsure, failed or not run. Resolves to the failures for the fixer. The runs' model calls are counted, not charged. */
export async function runCases(ctx: SyncContext, impact: Impact, run: SyncRun, suite: Where | undefined, into: { cases: CaseResult[]; ranOn?: string[]; page?: string; productionSteps?: number }): Promise<Failed[]> {
  const plan = await readPlan(planPath(join(ctx.cwd, ctx.config.testDir)));
  if (plan === undefined) {
    ctx.out("tests: skipped (no plan at tests/plan.md; run omniqa plan)");
    return [];
  }
  // A case runs on the first of its devices: one that runs on the phone alone has no test on the config's first project.
  const first = ctx.config.projects[0]?.name as string;
  const projectOf = (s: Selected): string => caseProject(ctx.config, s.case) ?? first;
  const projectsOf = (selected: Selected[] = []): string => [...new Set(selected.map(projectOf))].join(", ") || first;
  const cases = into.cases;
  const groups = selectCases(plan, impact, run, suite, cases);
  const notRun = cases.filter((c) => c.outcome === "not-run");
  if (suite !== undefined) {
    const g = groups[0];
    ctx.out(`tests: suite on ${suite.name} (${projectsOf(g?.selected)}): ${plural(g?.selected.length ?? 0, "written case")} of the ${suite.environment.tier} tier${g === undefined ? "" : `: ${ids(g.selected)}`}`);
  } else {
    const dev = groups.find((g) => g.where.environment.tier !== "prod");
    const prod = groups.find((g) => g.where.environment.tier === "prod");
    ctx.out(`tests: ${plural(impact.cases.length, "impacted case")}; running ${dev?.selected.length ?? 0} written${run.dev === undefined ? "" : ` on ${run.dev.name} (${projectsOf(dev?.selected)})`}: ${dev === undefined ? "none" : ids(dev.selected)}${prod === undefined ? "" : `; ${prod.selected.length} prod on ${prod.where.name}: ${ids(prod.selected)}`}${notRun.length === 0 ? "" : `; not run: ${notRun.map((c) => `${c.id} (${c.detail})`).join(", ")}`}`);
  }
  const failed: Failed[] = [];
  into.ranOn = groups.map((g) => g.where.name);
  // The tests search the knowledge through its index, a file git does not carry: a CI job's checkout has none until something builds
  // it, and the knowledge pass builds it after the tests. Built here as omniqa test builds it, from the knowledge as the sync before
  // left it: the product as the recordings knew it, which is what a heal's reviewer needs beside the page as it is now.
  if (groups.length > 0 && hasKnowledge(ctx.cwd)) ctx.log(`tests: indexed ${plural((await indexProject(ctx.cwd)).chunks, "chunk")} of knowledge`);
  // The failure page is the last run's, as omniqa test keeps it: an older one goes before the tests run.
  await removeReport(join(ctx.cwd, REPORT_DIR));
  // A failed attempt writes its film, and the page is drawn from the films. Not on a public repository's CI, where a job's artifact is anyone's to download.
  const anyones = artifactsArePublic(ctx.env);
  const filmDir = join(ctx.cwd, "test-results", `.film-${process.pid}`);
  // One run per environment and project, in the order their first case was selected.
  const runsOf = groups.flatMap((group) => [...new Set(group.selected.map(projectOf))].map((project) => ({ ...group, project, selected: group.selected.filter((s) => projectOf(s) === project) })));
  for (const g of runsOf) {
    const { project } = g;
    const onProduction = g.where.environment.tier === "prod";
    if (onProduction) run.ranOnProduction = true;
    const reportName = `${onProduction ? "omniqa-sync-production" : "omniqa-sync"}${project === first ? "" : `-${project}`}`;
    const result = await runCase(ctx.cwd, anyones ? ctx.env : { ...ctx.env, OMNIQA_FILM: filmDir }, { ids: g.selected.map((s) => s.case.id), envName: g.where.name, project, heal: g.heal, reportName, log: ctx.log });
    // ponytail: a run that leaves no report (no browser, a runner crash) fails the sync loudly instead of passing as not run; per-group not-run outcomes are the upgrade when a second environment's results matter.
    if (result.report === undefined) throw new Error(result.error ?? "the run left no report");
    run.runCalls += result.summary?.modelCalls ?? 0;
    if (result.summary !== undefined) await recordRun(ctx.cwd, { ...result.summary, report: join("test-results", `${reportName}.json`) });
    const classified = classifyRun(result.report);
    for (const s of g.selected) {
      const title = `${s.case.id}: ${s.case.title}`;
      const got = classified.get(title) ?? { outcome: "failed" as Outcome, detail: `no test titled ${JSON.stringify(title)} ran`, calls: 0 };
      cases.push({ id: s.case.id, title: s.case.title, file: s.case.file as string, ...(s.case.tags === undefined ? {} : { tags: s.case.tags }), outcome: got.outcome, ...(got.detail === undefined ? {} : { detail: got.detail }), ...(FAILED.has(got.outcome) && got.detail !== undefined ? { failure: got.detail } : {}) });
      ctx.out(`  ${s.case.id}: ${OUTCOME_WORDS[got.outcome]}${got.detail === undefined ? "" : ` — ${got.detail}`}`);
      if (FAILED.has(got.outcome)) failed.push({ selected: s, detail: got.detail ?? OUTCOME_WORDS[got.outcome], where: g.where, project });
    }
    for (const line of result.summary?.productionSteps ?? []) ctx.out(`  ${line}`);
    into.productionSteps = (into.productionSteps ?? 0) + (result.summary?.productionSteps ?? []).length;
    // ponytail: one page, of the last environment and project a test failed on; a sync that fails on two of them at once needs the reports merged.
    if (result.summary !== undefined && result.summary.failed > 0 && !anyones) {
      const page = await failureReport(ctx.cwd, ctx.env, result.summary, join(ctx.cwd, "test-results", `${reportName}.json`), filmDir, "omniqa-sync");
      if ("page" in page) into.page = page.page;
      ctx.out(`report: ${"page" in page ? page.page : page.none}`);
    }
    await rm(filmDir, { recursive: true, force: true });
  }
  return failed;
}

/** Pass 5: every failed case goes to the fixer on the environment it failed on, with the change set and the rewritten knowledge; a production environment that does not explore gets no fixer, a case on a route the change removed waits for the plan pass. */
export async function fixFailed(ctx: SyncContext, r: Resolved, impact: Impact, k: KnowledgeUpdate, run: SyncRun, failed: Failed[], cases: CaseResult[], /** The change set is wider than the one the impact was mapped for: the fixer is shown every file's hunks. */ wider = false): Promise<void> {
  const fixable = failed.filter((f) => !f.selected.case.routes.some((route) => k.removedRoutes.includes(route)));
  if (fixable.length === 0) return;
  ctx.out(`fix: ${plural(fixable.length, "failed case")}: ${fixable.map((f) => f.selected.case.id).join(", ")}`);
  const knowledge = [`sections rewritten: ${impact.sections.map((x) => x.name).join(", ") || "none"}`, `pages re-crawled: ${k.pages.join(", ") || "none"}`, `scheme: ${k.scheme}`].join("\n");
  // A fixer per environment and project: it runs a case again where the case failed.
  const byEnv = new Map<string, Failed[]>();
  for (const f of fixable) byEnv.set(`${f.where.name}\n${f.project}`, [...(byEnv.get(`${f.where.name}\n${f.project}`) ?? []), f]);
  for (const group of byEnv.values()) {
    const { where, project } = group[0]!;
    const entry = (f: Failed) => cases.find((c) => c.id === f.selected.case.id) as CaseResult;
    if (!explores(where, ctx.env)) {
      for (const f of group) {
        entry(f).outcome = "failed";
        entry(f).detail = `${f.detail}; no fixer: ${where.name} does not explore`;
        ctx.out(`  ${f.selected.case.id}: not fixed — ${where.name} is a production environment with explore off`);
      }
      continue;
    }
    const fixer = await createFixer({ cwd: ctx.cwd, env: ctx.env, config: ctx.config, product: ctx.product, envName: where.name, environment: where.environment, project, budget: run.budget, transcript: run.transcript, changeSet: r.changeSet, ...(wider ? {} : { mappedFiles: impact.files.filter((f) => f.confidence !== undefined).map((f) => f.path) }), knowledge, out: ctx.out, log: ctx.log });
    try {
      for (const f of group) {
        const fixed = await fixer.fix(f.selected, f.detail);
        const e = entry(f);
        e.outcome = fixed.status;
        if (fixed.feedback !== undefined) e.detail = fixed.feedback;
      }
    } finally {
      fixer.close();
    }
  }
}

/**
 * Pass 6: cases on routes the change removed are proposed as skipped; one planner call proposes cases for the functionality the
 * change added, when the impact names a route or a page or the map gained a route or a handler. Where the change is live on an
 * environment that explores (`named`), the proposals are of its tier: a job can write them there.
 */
export async function updatePlan(ctx: SyncContext, r: Resolved, impact: Impact, k: KnowledgeUpdate, run: SyncRun, named: Where | undefined, into: { cases: CaseResult[]; planned: PlanCase[]; leftOut: string[] }): Promise<void> {
  const planFile = planPath(join(ctx.cwd, ctx.config.testDir));
  const current = await readPlan(planFile);
  if (current === undefined) return;
  const cases = into.cases;
  const planLines: string[] = [];
  const skipped: string[] = [];
  for (const c of current.suites.flatMap((s) => s.cases)) {
    const gone = c.routes.find((route) => k.removedRoutes.includes(route));
    if (gone === undefined || c.status === "skipped") continue;
    c.status = "skipped";
    skipped.push(c.id);
    const detail = `route ${gone} is no longer declared`;
    planLines.push(`${c.id} skipped (${detail})`);
    const entry = cases.find((x) => x.id === c.id);
    if (entry !== undefined) {
      entry.outcome = "skipped";
      entry.detail = detail;
    } else cases.push({ id: c.id, title: c.title, ...(c.file === undefined ? {} : { file: c.file }), outcome: "skipped", detail });
  }
  if (skipped.length > 0) await writePlan(planFile, current);
  let dropped: string[] = [];
  if (impact.routes.length > 0 || impact.pages.length > 0 || k.additions.routes.length > 0 || k.additions.endpoints.length > 0) {
    const before = run.budget.used;
    const live = named !== undefined && explores(named, ctx.env) ? named : undefined;
    try {
      const p = await proposeCases({
        cwd: ctx.cwd, env: ctx.env, config: ctx.config, product: ctx.product, models: run.budget.models, transcript: run.transcript, log: ctx.log,
        changeSet: r.changeSet,
        impacted: { routes: impact.routes.map((x) => x.name), pages: impact.pages.map((x) => x.name.route) },
        mapped: impact.files.filter((f) => f.confidence !== undefined).map((f) => f.path),
        additions: k.additions,
        found: cases.filter((c) => JUDGED.has(c.outcome)).map((c) => `${c.id} ${c.title}: ${OUTCOME_WORDS[c.outcome]}${c.detail === undefined ? "" : ` — ${c.detail.replace(/\s*\n\s*/g, " ")}`}`),
        ...(live === undefined ? {} : { environment: { name: live.name, tier: live.environment.tier, mutations: live.environment.mutations } }),
      });
      into.planned = p.added;
      into.leftOut = p.leftOut;
      dropped = p.dropped;
      const calls = plural(run.budget.used - before, "model call");
      if (p.added.length > 0) planLines.push(`${plural(p.added.length, "case")} proposed for the change: ${p.added.map((c) => `${c.id} ${c.title}`).join(", ")}${p.leftOut.length === 0 ? "" : `; ${p.leftOut.length} more left out, over the limit of ${MAX_PROPOSALS}`}; ${calls}`);
      else planLines.push(`${dropped.length === 0 ? "nothing to propose (the change adds no functionality a case would cover)" : "no proposal stands"}; ${calls}`);
    } catch (err) {
      if (err instanceof BudgetExceeded) throw err;
      planLines.push(`proposals not made: ${firstLine((err as Error).message)}`);
    }
  }
  ctx.out(`plan: ${planLines.join("; ") || "unchanged"}`);
  for (const d of dropped) ctx.out(`  proposal dropped: ${d}`);
}

export interface SyncOutcome {
  changeSet: ChangeSet;
  impact: Impact;
  impactFile: string;
  knowledge?: KnowledgeUpdate;
  cases: CaseResult[];
  /** The environments the tests ran on. */
  ranOn?: string[];
  /** The failure page a run with a failed test left, relative to the project. */
  page?: string;
  /** The steps a model planned on a production environment: the log names each, the summary counts them. */
  productionSteps?: number;
  /** The cases the plan pass proposed and planned, and the titles it left out over the limit. */
  planned: PlanCase[];
  leftOut: string[];
  /** The budget message when the sync stopped early. */
  stopped?: string;
  modelCalls: number;
  summary?: SyncSummary;
  /** The report's path relative to the project. */
  report?: string;
}

const count = (cases: CaseResult[], outcome: Outcome) => cases.filter((c) => c.outcome === outcome).length;

const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, " ").trim();
/** What a page, a model or a title said, as Markdown shows it: on one line, and a tag in it stays text. */
const md = (text: string): string => oneLine(text).replace(/</g, "&lt;");

/** `step 2 ("click Checkout") on desktop` in a heal line or an error: the step's number, its words and what the line says after them. */
function stepOf(line: string): { n: string; words: string; says: string } | undefined {
  const m = /step (\d+) \(("(?:[^"\\]|\\.)*")\)(?: on (?:(?! after |[:(]).)+)?(?: after [^(:]+)?[:\s]*(.*)$/.exec(oneLine(line));
  if (m === null) return undefined;
  let words: string;
  try {
    words = JSON.parse(m[2] as string) as string;
  } catch {
    return undefined;
  }
  const says = m[3] as string;
  return { n: m[1] as string, words, says: /^\(test rot: (.*)\)$/.exec(says)?.[1] ?? says };
}

/** The tests that need someone, worst first, each kind under its word. */
const ATTENTION: { outcomes: Outcome[]; word: string; head: string }[] = [
  { outcomes: ["regression"], word: "Regression", head: "❌ Regression: the product is broken" },
  { outcomes: ["needs-human", "unsure"], word: "Needs a human", head: "⚠️ Needs a human: neither a defect nor an intended change for certain" },
  { outcomes: ["failed", "behaviour-changed"], word: "Still failing", head: "❌ Still failing" },
];
/** What the sync did to a test by itself. */
const HANDLED: { outcomes: Outcome[]; head: string }[] = [
  { outcomes: ["fixed"], head: "🔧 Fixed: the change was intended, the test was rewritten to follow it" },
  { outcomes: ["healed"], head: "🩹 Healed: the product works, the test was updated" },
  { outcomes: ["skipped"], head: "Skipped" },
];
const among = (cases: CaseResult[], outcomes: Outcome[]): CaseResult[] => cases.filter((c) => outcomes.includes(c.outcome));
/** `shop` of `o/shop`, in backticks with the commit the tests ran after. */
const afterCommit = (o: SyncOutcome): string => `after ${repoNameOf(o.changeSet.repo)} \`${short(o.changeSet.after)}\``;
const ranOn = (o: SyncOutcome): string => (o.ranOn === undefined || o.ranOn.length === 0 ? "" : ` on ${o.ranOn.join(", ")}`);

/** How a sync ended, in a few words: what is broken or waits for someone first, else what was rewritten, else that the tests passed. */
function headline(o: SyncOutcome): { mark: string; says: string } {
  const t = (o.summary as SyncSummary).tests;
  const bad = [t.regressions > 0 ? plural(t.regressions, "regression") : "", t.needsHuman > 0 ? `${t.needsHuman} ${t.needsHuman === 1 ? "needs" : "need"} a human` : "", t.failed > 0 ? `${t.failed} still failing` : ""].filter((part) => part !== "");
  if (bad.length > 0) return { mark: t.regressions + t.failed > 0 ? "❌ " : "⚠️ ", says: bad.join(", ") };
  if (t.fixed > 0) return { mark: "🔧 ", says: `${plural(t.fixed, "test")} rewritten to follow the change` };
  return t.ran > 0 ? { mark: "✅ ", says: `${plural(t.ran, "test")} passed` } : { mark: "", says: "No test ran" };
}

/** A test under its outcome: the step that failed or healed in the test's own words with what happened in it, then the fixer's reason. */
function caseLines(c: CaseResult): string[] {
  const head = `- \`${c.id}\` **${md(c.title)}**`;
  // The fixer's reasoning takes the detail; where it only adds to the run's error (no fixer on that environment), the longer line is the one shown.
  const extends_ = c.failure !== undefined && c.detail !== undefined && c.detail.startsWith(c.failure);
  const first = extends_ ? c.detail : c.failure ?? c.detail;
  if (first === undefined) return [head];
  const at = stepOf(first);
  return [head, at === undefined ? `  - ${md(first)}` : `  - **Step ${at.n}**, *${md(at.words)}*: ${md(at.says)}`, ...(c.failure !== undefined && c.detail !== undefined && !extends_ ? [`  - **Why:** ${md(c.detail)}`] : [])];
}

export interface SummaryOptions {
  /** The summary is a request's description: it says what merging does, and the choice of proposed tests stands at its head already. */
  request?: "pull request" | "merge request";
  /** The page of the CI job the sync runs in. */
  job?: string;
  /** The failure page the run left, relative to the project. */
  page?: string;
}

/**
 * How a sync ended, for a person: the result, the counts, each test under what happened to it (what passed folded away), what the
 * sync changed, and a link to the job. A commit's message, a request's description, the job's summary and the head of the report.
 */
export function renderSyncSummary(o: SyncOutcome, opts: SummaryOptions = {}): string {
  const s = o.summary as SyncSummary;
  const t = s.tests;
  const repo = repoNameOf(o.changeSet.repo);
  const head = headline(o);
  const files = o.changeSet.files;
  const title = o.changeSet.title === undefined ? "" : `${o.changeSet.url === undefined ? md(o.changeSet.title) : `[${md(o.changeSet.title).replace(/[[\]]/g, "\\$&")}](${o.changeSet.url})`} · `;
  const notRun = among(o.cases, ["not-run"]);
  const columns: [string, number, boolean][] = [["✅ Passed", t.passed, false], ["🩹 Healed", t.healed, false], ["🔧 Fixed", t.fixed, false], ["❌ Regression", t.regressions, true], ["⚠️ Needs a human", t.needsHuman, true], ["❌ Still failing", t.failed, true], ["Skipped", t.skipped, false], ["Not run", notRun.length, false]];
  const shown = columns.filter(([, n]) => n > 0);
  const folded = (label: string, lines: string[]): string => `<details><summary><b>${label} (${lines.length})</b></summary>\n\n${lines.join("\n")}\n\n</details>`;
  const ids = (cases: CaseResult[]): string => cases.map((c) => `\`${c.id}\``).join(", ");
  const healed = among(o.cases, ["healed"]);
  const fixed = among(o.cases, ["fixed"]);
  const skipped = among(o.cases, ["skipped"]);
  const k = o.knowledge;
  const learned = k === undefined ? [] : [k.maps > 0 ? plural(k.maps, "repository map") : "", k.pages.length > 0 ? plural(k.pages.length, "page") : "", k.scheme === "revised" ? "the scheme" : ""].filter((part) => part !== "");
  const changed = [
    ...(healed.length === 0 ? [] : [`- Keeps the healed steps of ${ids(healed)}`]),
    ...(fixed.length === 0 ? [] : [`- Keeps the rewritten ${fixed.length === 1 ? "test" : "tests"} of ${fixed.map((c) => `\`${c.id}\`${c.file === undefined ? "" : ` (\`${c.file}\`)`}`).join(", ")}`]),
    ...(skipped.length === 0 ? [] : [`- Marks ${ids(skipped)} skipped in the plan`]),
    ...(o.planned.length === 0 ? [] : [`- Adds ${plural(o.planned.length, "proposed case")} to the plan, written once ${o.planned.length === 1 ? "it is" : "they are"} chosen`]),
    ...(learned.length === 0 ? [] : [`- Brings the knowledge up to ${repo} \`${short(o.changeSet.after)}\`: ${learned.join(", ")}`]),
  ];
  const where = opts.job !== undefined ? ` · [the job's log${opts.page === undefined ? "" : " and failure page"}](${opts.job})` : opts.page === undefined ? "" : ` · failure page: \`${opts.page}\``;
  const blocks = [
    `## ${head.mark}${head.says}${ranOn(o)} ${afterCommit(o)}`,
    `${title}${plural(o.changeSet.commits.length, "commit")}, ${plural(files.length, "file")}${files.length === 0 || files.length > 3 ? "" : ` (${files.map((f) => `\`${f.path}\``).join(", ")})`}`,
    ...(shown.length === 0 ? [] : [[`| ${shown.map(([label]) => label).join(" | ")} |`, `|${shown.map(() => ":-:").join("|")}|`, `| ${shown.map(([, n, loud]) => (loud ? `**${n}**` : String(n))).join(" | ")} |`].join("\n")]),
    ...(o.stopped === undefined ? [] : [`> Stopped early: ${md(o.stopped)}`]),
    ...[...ATTENTION, ...HANDLED].flatMap((section) => {
      const cases = among(o.cases, section.outcomes);
      if (cases.length === 0) return [];
      const fix = section.outcomes[0] === "regression" ? [`${opts.request === undefined ? "" : `Merging this ${opts.request} does not fix it. `}The fix belongs in **${repo}**: the test is unchanged and passes again once the product does.`] : [];
      return [`### ${section.head}`, ...fix, cases.flatMap(caseLines).join("\n")];
    }),
    ...(t.passed === 0 ? [] : [folded("✅ Passed", among(o.cases, ["pass"]).map((c) => `- \`${c.id}\` ${md(c.title)}`))]),
    ...(notRun.length === 0 ? [] : [folded("Not run", notRun.map((c) => `- \`${c.id}\` ${md(c.title)}${c.detail === undefined ? "" : `: ${md(c.detail)}`}`))]),
    ...(opts.request !== undefined || (o.planned.length === 0 && o.leftOut.length === 0) ? [] : ["### 💡 Proposed tests", [...o.planned.map((c) => `- \`${c.id}\` ${md(c.title)}`), ...(o.leftOut.length === 0 ? [] : ["", `Left out, over the limit of ${MAX_PROPOSALS}:`, ...o.leftOut.map((title_) => `- ${md(title_)}`)])].join("\n")]),
    ...(changed.length === 0 ? [] : [`### ${opts.request === undefined ? "What the sync changed" : "What merging does"}`, changed.join("\n")]),
    `<sub>${plural(o.modelCalls, "model call")}${o.productionSteps === undefined || o.productionSteps === 0 ? "" : ` · ${plural(o.productionSteps, "step")} planned on production`}${where}</sub>`,
  ];
  return `${blocks.join("\n\n")}\n`;
}

/** The sync report, `.omniqa/runs/<ts>-sync.md`: the summary, which is also a commit's message, then the lines the sync printed and the impact tables; the persisted section is appended once the sync was persisted. */
export function renderSyncReport(o: SyncOutcome, lines: string[], persisted?: string, opts: Omit<SummaryOptions, "request"> = {}): string {
  const impact = renderImpact(o.impact).split("\n").slice(1).join("\n").trim();
  return [renderSyncSummary(o, opts), "## Log", "", ...lines, "", "## Impact", "", impact, "", ...(persisted === undefined ? [] : ["## Persisted", "", persisted, ""])].join("\n");
}

/** `tests: ran 3: passed 1, healed 1, fixed 1, regressions 0, needs a human 0, failed 0; skipped 1, planned 1; 7 model calls` */
export function testsLine(o: SyncOutcome): string {
  const t = o.summary?.tests;
  if (t === undefined) return "tests: none";
  return `tests: ran ${t.ran}: passed ${t.passed}, healed ${t.healed}, fixed ${t.fixed}, regressions ${t.regressions}, needs a human ${t.needsHuman}, failed ${t.failed}; skipped ${t.skipped}, planned ${o.summary?.planned ?? 0}; ${plural(o.modelCalls, "model call")}`;
}

const MAX_NOTIFY_LINES = 10;

/** The page of the CI job a sync runs in, where its log, its summary and its artifacts are; undefined outside CI. */
export function jobUrl(env: NodeJS.ProcessEnv): string | undefined {
  if (env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID) return `${env.GITHUB_SERVER_URL || "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  return env.CI_JOB_URL || undefined;
}

/**
 * The one message a channel gets when a sync has ended, however it ended (Slack's markup): the result, each test that needs
 * someone, was rewritten or was healed by its id and tags (never a step or a reason: those are a click away), the rest as
 * counts, and the links to the job and to the request. A sync in which every test passed is the result and the links.
 */
export function notifyText(o: SyncOutcome, links: { job?: string; request?: string } = {}): string {
  const t = (o.summary as SyncSummary).tests;
  const groups = ATTENTION.map((g) => ({ word: g.word, cases: among(o.cases, g.outcomes) })).filter((g) => g.cases.length > 0);
  // A heal comes before a proposal: it changed a test that was there, and what it changed waits in a request for a look.
  const said = groups.length > 0 ? "attention" : t.fixed > 0 ? "fixed" : t.healed > 0 ? "healed" : o.planned.length > 0 ? "proposed" : "passed";
  const head = headline(o);
  const first =
    said === "proposed" ? `💡 *${plural(o.planned.length, "test")} proposed* ${afterCommit(o)}`
    : said === "healed" ? `🩹 *${plural(t.healed, "test")} healed${ranOn(o)}* ${afterCommit(o)}`
    : `${head.mark}*${head.says}${ranOn(o)}* ${afterCommit(o)}`;
  const listed = said === "fixed" || said === "healed" ? [{ word: "", cases: among(o.cases, [said]) }] : groups;
  const lines: string[] = [];
  let named = 0;
  for (const g of listed) {
    const room = g.cases.slice(0, MAX_NOTIFY_LINES - named);
    if (room.length === 0) break;
    if (listed.length > 1) lines.push(`*${g.word}*`);
    lines.push(...room.map((c) => `• \`${c.id}\`${c.tags === undefined || c.tags.length === 0 ? "" : `  ${c.tags.join(" ")}`}`));
    named += room.length;
  }
  const more = listed.reduce((n, g) => n + g.cases.length, 0) - named;
  const write = `\`omniqa write --case ${o.planned.map((c) => c.id).join(",")}\` writes ${o.planned.length === 1 ? "it" : "them"}`;
  const rest = [
    // the first line of a clean pass has said it
    t.passed > 0 && said !== "passed" ? `✅ ${t.passed} passed` : "",
    t.healed > 0 && said !== "healed" ? `🩹 ${t.healed} healed` : "",
    t.fixed > 0 && said !== "fixed" ? `🔧 ${t.fixed} fixed` : "",
    o.planned.length > 0 && said !== "proposed" ? `💡 ${o.planned.length} proposed` : "",
    // without a request there is no choice to tick: the command that writes them
    o.planned.length > 0 && links.request === undefined ? write : "",
    links.job === undefined ? "" : `<${links.job}|Report>`,
    links.request === undefined ? "" : `<${links.request}|${/\/merge_requests\//.test(links.request) ? "Merge request" : "Pull request"}>`,
  ].filter((part) => part !== "");
  return [first, ...lines, ...(more > 0 ? [`… and ${more} more`] : []), ...(o.stopped === undefined ? [] : [`⚠️ Stopped early: ${oneLine(o.stopped)}`]), ...(rest.length === 0 ? [] : [rest.join(" · ")])].join("\n");
}

/** The choice at the head of a sync's pull request: boxes where a job reads them (the job is set up and the environment explores), else the cases and what to do instead. */
async function proposalsSection(ctx: SyncContext, o: SyncOutcome, named: Where | undefined): Promise<ProposalsSection> {
  const ci = (await selectGitHost(ctx.config, ctx.cwd, ctx.env))?.name === "gitlab" ? "gitlab" : "github";
  const live = named !== undefined && explores(named, ctx.env) ? named : undefined;
  const wanted = o.planned.map((c) => c.id).join(",");
  const section = {
    cases: o.planned.map((c) => ({ id: c.id, title: c.title, ...(c.mutating && live?.environment.tier === "prod" ? { changesData: live.name } : {}) })),
    leftOut: o.leftOut,
    request: ci === "gitlab" ? ("merge request" as const) : ("pull request" as const),
  };
  if (live !== undefined && (await hasWriteJob(ctx.cwd, ci))) return { ...section, submit: ci === "gitlab" ? "job" : "box", env: live.name };
  const instead =
    live !== undefined ? `This repository has no job that writes the chosen tests yet: run \`omniqa init --jobs\` once and push. Until then \`omniqa write --case ${wanted} --env ${live.name}\` writes them.`
    : named !== undefined ? `No job can walk these flows on ${named.name}, which does not explore: \`omniqa write --case ${wanted}\` writes them where the dev environment is reachable.`
    : `\`omniqa write --case ${wanted}\` writes them.`;
  return { ...section, instead };
}

/** The branch the one pull request of a branch's syncs comes from: one per branch under test and per project folder, as the marker is. */
const collectBranch = (marker: string): string => marker.replace(/^refs\/omniqa\/synced\//, "omniqa/sync/");

/**
 * An earlier sync's pull request that nobody merged yet holds what it healed, fixed and wrote. A CI job's checkout has none
 * of it and would do that work again, with the model calls it took: the sync starts from the request's files (`takeBranch`).
 * The open request, and whether the checkout now holds all it changed; undefined where none is open. What cannot be asked or
 * taken stops nothing: the sync then starts from the checkout's own tests, as it did before, and says so.
 */
async function startFromRequest(ctx: SyncContext, branch: string, paths: string[]): Promise<{ url: string; whole: boolean } | undefined> {
  try {
    const host = await selectGitHost(ctx.config, ctx.cwd, ctx.env);
    const head = host === undefined ? undefined : await remoteBranch(ctx.cwd, branch, ctx.env);
    const open = host === undefined || head === undefined ? undefined : await host.findPullRequest({ repoDir: ctx.cwd, branch });
    if (head === undefined || open === undefined) return undefined;
    const took = await takeBranch({ repoDir: ctx.cwd, head, paths, env: ctx.env });
    // What stays as it is here and matters to a run: a test, a recording, the plan. A work tree that stays holds its own state
    // file and knowledge, later than the request's, and those are said of no sync.
    const left = (took?.left ?? []).filter(reviewable);
    if (took === undefined) ctx.out(`sync: ${open.url} holds what earlier syncs changed, and this checkout does not reach the commit its branch left from: the sync starts from the checkout's own tests`);
    else ctx.out(`sync: starting from ${open.url}, which holds what earlier syncs changed: ${plural(took.taken.length, "file")} taken from ${branch}${left.length === 0 ? "" : `; ${plural(left.length, "file")} left as here (changed here, or on this branch since): ${left.join(", ")}`}`);
    return { url: open.url, whole: took !== undefined && left.length === 0 };
  } catch (err) {
    ctx.out(`sync: an open pull request of earlier syncs could not be looked for (${firstLine((err as Error).message)}): the sync starts from the checkout's own tests`);
    return undefined;
  }
}

/**
 * What a sync changes that someone reviews: a test, its recording, the sign-in helper, the plan. The state file, the date and
 * the commit in the knowledge, the coverage and the README change with every sync: they go along with a commit of those, and
 * are no commit and no pull request by themselves.
 */
const reviewable = (path: string): boolean => !path.includes(`${KNOWLEDGE_DIR}/`) && (SPEC_FILE.test(path) || path.includes(`${RECORDINGS_DIR}/`) || /(^|\/)(plan\.md|_auth\.ts)$/.test(path));

const digest = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
/**
 * A knowledge file as it says, without what moves with every sync whatever the file says: its stamp, and in a repository's
 * map the commit and the date it was made from and its last section, the files that commit changed.
 */
const unstamped = (text: string): string =>
  text
    .replace(new RegExp(`${KNOWLEDGE_STAMP.source}\n?`, "m"), "")
    .replace(/\n## Changes since last ingest\n[\s\S]*$/, "")
    .replace(/^(Generated by `omniqa ingest` from .*|- commit: `[0-9a-f]+`|- date: \d{4}-\d\d-\d\d)$/gm, "")
    .trimEnd();

/**
 * The files under `paths` that differ from HEAD, each with what it holds now: as it is, and as it says (a knowledge file
 * without its stamp). Taken when a sync starts and again when it ends: what differs between the two is what this sync
 * changed. A work tree that stays (omniqa serve, a developer's machine) keeps the files of an earlier sync whose pull request
 * nobody merged, and so does a checkout that started from that request: those are no reason for another commit.
 */
async function differingNow(cwd: string, paths: string[]): Promise<Map<string, { bytes: string; says: string }>> {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  const held = new Map<string, { bytes: string; says: string }>();
  if (root === undefined) return held;
  for (const path of await changedPaths(cwd, paths)) {
    const bytes = await readFile(join(root, path)).catch(() => undefined);
    held.set(join(root, path), bytes === undefined ? { bytes: "gone", says: "gone" } : { bytes: digest(bytes), says: path.includes(`${KNOWLEDGE_DIR}/`) ? digest(unstamped(bytes.toString("utf8"))) : digest(bytes) });
  }
  return held;
}

/**
 * The change set a fixer judges a failure by, when this checkout's tests were last synced at `from`, an earlier commit than
 * the sync starts from: an earlier sync's commit or pull request is not merged here, so a test may fail for a change that
 * sync already followed. Shown only the newer commits, the fixer would find nothing that accounts for the failure and call
 * it a regression.
 */
async function sinceCheckout(ctx: SyncContext, r: Resolved, from: string): Promise<Resolved> {
  const { repo, after, host, kind } = r.changeSet;
  try {
    if (r.repoDir !== undefined && (await knows(r.repoDir, from)) && (await knows(r.repoDir, after))) return { ...r, changeSet: { ...(await localChangeSet(r.repoDir, repo, from, after, kind)), host } };
    const configured = ctx.config.changelog?.repo;
    const entry = (ctx.product.repos ?? []).find((x) => repoNameOf(x) === repoNameOf(repo));
    const hostRepo = configured !== undefined && repoNameOf(configured) === repoNameOf(repo) ? configured : entry === undefined ? undefined : parseRemote(entry)?.path;
    if (hostRepo === undefined) return r;
    const c = await changeSource(ctx, host === "local" ? undefined : host).compare(hostRepo, from, after);
    return { ...r, changeSet: { ...r.changeSet, before: from, files: c.files, commits: c.commits } };
  } catch (err) {
    ctx.log(`fix: the changes since ${short(from)} could not be read (${firstLine((err as Error).message)}); the fixer reads this sync's alone`);
    return r;
  }
}

const FULL_COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Two ids of one commit: equal, or one the other's short form (seven characters at least). */
export const sameCommit = (a: string, b: string): boolean => Math.min(a.length, b.length) >= 7 && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase()));

/**
 * The commit this checkout's tests were last synced at, where the marker says a sync's pull request waits; undefined where
 * nothing waits, and the checkout is as synced as the marker (its own state file may name an older commit: a sync that changes
 * no test commits none). `seen` is what that state file names now. The same as when the request was opened: it still waits,
 * and the tests stand where the marker says. Another: a sync's commit was merged since, and the checkout says where it stands.
 */
export function testsStandAt(waiting: Waiting | undefined, seen: string | undefined): string | undefined {
  if (waiting === undefined) return undefined;
  return waiting.seen === (seen ?? "") ? waiting.from : seen;
}

/**
 * What the marker says of a waiting pull request once a sync is done, for tests that stood at `stand` when it began (from
 * `before`, where nothing waited). A commit on the branch brings the branch everything, and so does a whole suite that passed
 * with nothing to commit: nothing waits. A pull request leaves the tests where they stood. Nothing to commit otherwise leaves
 * things as they were: still waiting, or not.
 */
export function waitingAfter(o: { stand: string; before: string; seen: string | undefined; persisted: "commit" | "pull-request" | "nothing"; cleanSuite: boolean }): Waiting | null {
  if (o.persisted === "commit") return null;
  if (o.persisted === "nothing" && (o.cleanSuite || sameCommit(o.stand, o.before))) return null;
  return { from: o.stand, seen: o.seen ?? "" };
}

/**
 * The repositories the remote's marker answers for before this checkout's state.json: for each, the later of the two. A sync
 * made here without --persist moved the state file's commit of its repository and no marker, so the file answers for that
 * one; it says nothing later of the others, and one time for the whole file had it answer for all of them. A repository
 * whose commit the file notes without a time (an earlier version wrote it) has the file's last sync or poll for it, as
 * before. (A marker's time is whole seconds: the second it was pushed in counts as its own.)
 * ponytail: the marker has one time for all it names, so a marker moved since for another repository answers for this one
 * too; a time per entry in the marker's commit is the upgrade.
 */
export function markerAnswersFor(marker: Pick<Synced, "commits" | "at">, changelog: ChangelogState | undefined): string[] {
  const whole = Math.max(Date.parse(changelog?.lastSyncAt ?? "") || 0, Date.parse(changelog?.lastPollAt ?? "") || 0);
  const noted = (repo: string): number => {
    if (changelog === undefined || !Object.hasOwn(changelog.lastSeen, repo)) return 0;
    const at = changelog.seenAt !== undefined && Object.hasOwn(changelog.seenAt, repo) ? Date.parse(changelog.seenAt[repo] as string) : Number.NaN;
    return Number.isNaN(at) ? whole : at;
  };
  return Object.keys(marker.commits).filter((repo) => Date.parse(marker.at) + 999 >= noted(repo));
}

/** A marker that did not go, and was not refused: there was nowhere to push it, or nothing to push. */
const notPushed = (why: string): MarkerPush => ({ pushed: false, refused: false, why });

/** The commit a change set starts at, by its id, where it is one or the repository on disk can say; else undefined. */
async function startCommit(r: Resolved): Promise<string | undefined> {
  const { before } = r.changeSet;
  if (FULL_COMMIT.test(before)) return before;
  if (r.repoDir === undefined) return /^[0-9a-f]{7,}$/i.test(before) ? before : undefined;
  return git(r.repoDir, ["rev-parse", "--verify", "--quiet", `${before}^{commit}`]).catch(() => undefined);
}

/**
 * The commit a change set ends at, by its id: `after` may be the name it was asked for by (a tag, a branch, a short id), and a
 * marker holds commits. Undefined where nothing here can tell (a name compared through the host, with no commit in between).
 */
async function endCommit(r: Resolved): Promise<string | undefined> {
  const { after, commits } = r.changeSet;
  if (FULL_COMMIT.test(after)) return after;
  if (r.repoDir !== undefined) {
    const sha = await git(r.repoDir, ["rev-parse", "--verify", "--quiet", `${after}^{commit}`]).catch(() => undefined);
    if (sha !== undefined && FULL_COMMIT.test(sha)) return sha;
  }
  // ponytail: the last commit the host listed, where it lists them all (GitHub's compare stops at 250).
  const last = commits.at(-1)?.sha;
  if (last !== undefined && FULL_COMMIT.test(last) && commits.length < 250) return last;
  return /^[0-9a-f]{7,}$/i.test(after) ? after : undefined;
}

function summarize(o: SyncOutcome, at: string, budget: number, runCalls: number, suite?: Where): SyncSummary {
  const ran = o.cases.filter((c) => !["not-run", "skipped"].includes(c.outcome));
  return {
    at,
    host: o.changeSet.host,
    repo: o.changeSet.repo,
    kind: o.changeSet.kind,
    ...(suite === undefined ? {} : { suite: true, environment: suite.name }),
    before: o.changeSet.before,
    after: o.changeSet.after,
    ...(o.changeSet.title === undefined ? {} : { title: o.changeSet.title }),
    ...(o.changeSet.url === undefined ? {} : { url: o.changeSet.url }),
    files: o.changeSet.files.length,
    commits: o.changeSet.commits.length,
    impact: { sections: o.impact.sections.length, routes: o.impact.routes.length, endpoints: o.impact.endpoints.length, cases: o.impact.cases.length, unmapped: o.impact.unmapped.length },
    knowledge: { maps: o.knowledge?.maps ?? 0, pages: o.knowledge?.pages.length ?? 0, scheme: o.knowledge?.scheme ?? "skipped" },
    tests: { ran: ran.length, passed: count(o.cases, "pass"), healed: count(o.cases, "healed"), fixed: count(o.cases, "fixed"), regressions: count(o.cases, "regression"), needsHuman: count(o.cases, "needs-human") + count(o.cases, "unsure"), skipped: count(o.cases, "skipped"), failed: count(o.cases, "failed") + count(o.cases, "behaviour-changed") },
    planned: o.planned.length,
    modelCalls: o.modelCalls,
    ...(runCalls === 0 ? {} : { runCalls }),
    budget,
    ...(o.stopped === undefined ? {} : { stopped: o.stopped }),
    persisted: { kind: "off" },
  };
}

/** The pipeline for one request: resolve the change sets; for each: the run, the impact, the knowledge update, the fixer, the plan and the persistence, in that order. */
export async function runSync(cwd: string, env: NodeJS.ProcessEnv, request: SyncRequest, o: SyncOptions): Promise<SyncOutcome[]> {
  const ctx = await syncContext(cwd, env, o);
  const dev = devEnvironment(ctx.product, o.env);
  const production = tierEnvironment(ctx.product, "prod", o.env);
  const limit = o.budget ?? DEFAULT_SYNC_BUDGET;
  const accountValues = productSecrets(ctx.product);
  const redact = redactor([...secretValues(ctx.config, env), ...accountValues]);
  const outcomes: SyncOutcome[] = [];
  const lines: string[] = [];
  const out = ctx.out;
  /** One { text } post to notify.webhookEnv, redacted; a missing variable or a channel that is down is one line, never a failure. A project that set no variable hears of it only where `needed`: a message somebody would have had to act on. */
  const notify = async (text: string, needed: boolean): Promise<void> => {
    const n = ctx.config.notify;
    const url = env[n.webhookEnv];
    if (!url) {
      if (needed) ctx.log(`notify: ${n.webhookEnv} is not set; nothing sent`);
      return;
    }
    const error = await postText(url, redact(text));
    ctx.out(error === undefined ? "notify: sent" : redact(`notify: not sent: ${error}`));
  };
  // Every line is also the sync's report, and with it a commit's or a pull request's text: a test's error and a fixer's
  // reasoning quote what a page showed.
  ctx.out = (line) => {
    const safe = redact(line);
    lines.push(safe);
    out(safe);
  };
  // --suite without --env: the deploy landed on the production environment, the one the prod cases run on; a product without one (init's default: a dev environment only) runs its suite on its default environment
  const named = o.env !== undefined ? selectEnvironment(ctx.product, o.env) : o.suite === true ? (production ?? selectEnvironment(ctx.product)) : undefined;
  const suite = o.suite === true ? named : undefined;
  // Where the last sync ended is asked of the remote first: a checkout only knows what was merged into its branch. The marker is
  // this branch's and this folder's. A run that names its own --from needs none.
  const branch = await currentBranch(cwd, env).catch(() => undefined);
  const folder = await git(cwd, ["rev-parse", "--show-prefix"], env).catch(() => undefined);
  const ref = branch === undefined || folder === undefined ? undefined : syncedRef(branch, folder);
  const persistPaths = async (): Promise<string[]> => [KNOWLEDGE_DIR, ctx.config.testDir, STATE_FILE, HOSTS_FILE, ...((await readmeHasBlock(cwd)) ? [README_FILE] : [])];
  const began = await readState(cwd);
  ctx.owed = began.changelog?.owedCrawl ?? [];
  // What the branch itself says: the state file as committed, which a merge moves. A work tree that stays holds the file of the
  // sync before, and with it the files of a pull request nobody merged: taken for the branch, it would say that request was merged.
  const committed = folder === undefined ? began : await git(cwd, ["show", `HEAD:${folder}${STATE_FILE}`], env).then((text) => JSON.parse(text) as State, () => began);
  /** The default branch's marker, where this branch has none of its own yet: what the sync starts from, and what the branch's first marker starts from. */
  let inherited: string | undefined;
  if (ref !== undefined && !(request.kind === "manual" && request.from !== undefined)) {
    // A marker that is there and cannot be read: a sync that persists stops, since it would do an earlier sync's work again and
    // then write over what it could not read; one that only looks goes on from what its checkout says, and says so.
    let unread = false;
    const own = await readSynced(cwd, ref, env).catch((err: Error) => {
      if (o.persist === true && o.dryRun !== true) throw err;
      ctx.log(`${firstLine(err.message)}; starting from what ${STATE_FILE} says`);
      unread = true;
      return undefined;
    });
    // A branch that was never synced has no marker. It was cut from the default branch, whose marker says where that one's
    // tests stand; the state file the branch inherited is as old as the last sync that committed, and a sync from there
    // compared commits the default branch had synced already.
    const main = own !== undefined || unread ? undefined : await defaultBranch(cwd, env);
    if (main !== undefined && main !== branch) inherited = syncedRef(main, folder as string);
    const marker = own ?? (inherited === undefined ? undefined : await readSynced(cwd, inherited, env).catch(() => undefined));
    if (own !== undefined || marker === undefined) inherited = undefined;
    const from = inherited === undefined ? `${ref} on the remote (` : `${inherited} on the remote, the default branch's (${branch} has no marker of its own yet; `;
    // Repository by repository, the later of the two answers: a sync made here without --persist moved this checkout's
    // state.json for its repository, and no marker.
    if (marker !== undefined) ctx.owed = [...new Set([...ctx.owed, ...marker.owed])];
    const answers = marker === undefined ? [] : markerAnswersFor(marker, began.changelog);
    if (marker !== undefined && answers.length > 0) {
      ctx.synced = Object.fromEntries(answers.map((repo) => [repo, marker.commits[repo] as string]));
      ctx.waiting = Object.fromEntries(answers.filter((repo) => Object.hasOwn(marker.waiting, repo)).map((repo) => [repo, marker.waiting[repo] as Waiting]));
      const known = began.changelog?.lastSeen ?? {};
      for (const [repo, sha] of Object.entries(ctx.synced)) if (known[repo] !== sha) ctx.log(`last synced: ${repo} at ${short(sha)}, from ${from}${STATE_FILE} says ${known[repo] === undefined ? "nothing" : short(known[repo])})`);
    }
  }
  const resolved = await resolveChangeSets(ctx, request, o.dryRun === true).catch((err: Error) => {
    // A marker that names a commit the product repository does not have stops every sync: the way out is said with the error.
    // Only there: said under any other error (no changelog configured, a --to that does not exist), it would have a sound marker removed.
    const markers = Object.values(ctx.synced ?? {});
    const ofMarker = markers.some((sha) => err.message.includes(sha));
    const named = inherited ?? ref;
    throw !ofMarker || named === undefined ? err : new Error(`${firstLine(err.message)} (the sync starts from the commit ${named} names on the remote; git push origin :${named} removes that marker, and the next sync starts from ${STATE_FILE})`, { cause: err });
  });
  // A poll that found nothing to sync still learned where the branch stands. A CI job's checkout is thrown away, and the
  // state file's note of the head with it: every scheduled poll was then the first one. The marker on the remote holds it.
  if (request.kind === "poll" && resolved.length === 0 && o.persist === true && o.dryRun !== true && ref !== undefined && ctx.config.changelog !== undefined) {
    const polled = repoNameOf(ctx.config.changelog.repo);
    const head = (await readState(cwd)).changelog?.lastSeen[polled];
    if (head !== undefined && ctx.synced?.[polled] !== head) {
      const marker = await pushSynced(cwd, ref, { [polled]: head }, env, {}, inherited === undefined ? {} : { from: inherited });
      ctx.log(marker.pushed ? `last synced: ${polled} at ${short(head)}, pushed to ${ref}` : `last synced: the marker was not pushed (${redact(marker.why)}); the next poll here starts from what ${STATE_FILE} says`);
    }
  }
  // What earlier syncs changed and nobody merged yet: a sync that persists starts from it, once there is something to sync.
  // ponytail: a poll has written the head it found into the state file by now, so that file stays the checkout's and the
  // request's own (its list of the syncs before) is not taken; take it before the poll writes if that list is missed.
  const open = resolved.length > 0 && o.persist === true && o.dryRun !== true && ref !== undefined ? await startFromRequest(ctx, collectBranch(ref), await persistPaths()) : undefined;
  for (const r of resolved) {
    lines.length = 0;
    // Where this checkout's tests stand, when the marker says a sync's pull request waits (undefined: as synced as the marker).
    const repoName = repoNameOf(r.changeSet.repo);
    const seen = committed.changelog?.lastSeen[repoName];
    const stand = testsStandAt(ctx.waiting !== undefined && Object.hasOwn(ctx.waiting, repoName) ? ctx.waiting[repoName] : undefined, seen);
    // What differs from the branch before this sync touches anything, and of it what a reviewer would look at.
    const before = o.persist === true && o.dryRun !== true ? await differingNow(cwd, await persistPaths()) : new Map<string, { bytes: string; says: string }>();
    const held = new Map([...before].filter(([path]) => reviewable(path)).map(([path, file]) => [path, file.bytes]));
    for (const line of describeLines(r.changeSet)) ctx.out(line);
    const { impact, file } = await computeImpact(ctx, r.changeSet);
    for (const line of impactLine(impact, file, cwd)) ctx.out(line);
    if (o.dryRun === true) {
      ctx.out("dry run: nothing updated");
      outcomes.push({ changeSet: r.changeSet, impact, impactFile: file, cases: [], planned: [], leftOut: [], modelCalls: 0 });
      continue;
    }
    const budget = budgeted(createModels(ctx.config.models, { env }), limit);
    const transcript = await openTranscript(join(cwd, RUNS_DIR), transcriptName("sync", ctx.now()), { redact });
    await transcript.append({ kind: "sync", changeSet: { ...r.changeSet, files: r.changeSet.files.map((f) => ({ path: f.path, status: f.status })) }, impact: relative(cwd, file) });
    const outcome: SyncOutcome = { changeSet: r.changeSet, impact, impactFile: file, cases: [], planned: [], leftOut: [], modelCalls: 0 };
    const run: SyncRun = { budget, transcript, redact, runCalls: 0, ...(dev === undefined ? {} : { dev }), ...(production === undefined ? {} : { production }) };
    let failed: Failed[] = [];
    try {
      failed = await runCases(ctx, impact, run, suite, outcome);
      outcome.knowledge = await updateKnowledge(ctx, r, impact, run, named);
      // What the crawl could not make is owed: noted here for a work tree that stays, and beside the marker for a CI job's.
      ctx.owed = outcome.knowledge.owed;
      await recordOwedCrawl(cwd, ctx.owed);
      // A sync's pull request waits, so this checkout's tests stand at an earlier commit than this sync starts from: the fixer
      // reads the changes since that commit, or it would call a test an earlier sync already followed a regression.
      // Not where the sync started from that request's files, all of them: the tests then stand where the last sync left them.
      const behind = failed.length > 0 && stand !== undefined && !sameCommit(stand, r.changeSet.before) && open?.whole !== true;
      const judged = behind ? await sinceCheckout(ctx, r, stand) : r;
      if (judged !== r) ctx.out(`fix: this checkout's tests were last synced at ${short(stand as string)} (an earlier sync's pull request is not merged here): the fixer reads the changes since then, ${plural(judged.changeSet.commits.length, "commit")}`);
      await fixFailed(ctx, judged, impact, outcome.knowledge, run, failed, outcome.cases, judged !== r);
      await updatePlan(ctx, r, impact, outcome.knowledge, run, named, outcome);
      if (r.eventId !== undefined) await removePendingChange(cwd, r.eventId);
    } catch (err) {
      if (!(err instanceof BudgetExceeded)) throw err;
      outcome.stopped = err.message;
    }
    const order = new Map(impact.cases.map((c, i) => [c.id, i]));
    outcome.cases.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
    outcome.modelCalls = budget.used + run.runCalls;
    outcome.summary = summarize(outcome, ctx.now().toISOString(), limit, run.runCalls, suite);
    ctx.out(testsLine(outcome));
    try {
      ctx.out(`coverage: ${(await writeCoverageFile(cwd)).line}`);
    } catch (err) {
      ctx.log(`coverage: ${(err as Error).message.split("\n")[0]}`);
    }
    const reportFile = join(cwd, RUNS_DIR, `${ctx.now().toISOString().replace(/[:.]/g, "-")}-sync.md`);
    outcome.report = relative(cwd, reportFile);
    outcome.summary.report = outcome.report;
    // A CI job keeps the failure page among its artifacts when it fails, and a sync whose every failed test was rewritten ends green: the page is named where it can be found.
    const job = jobUrl(env);
    const red = ATTENTION.some((kind) => among(outcome.cases, kind.outcomes).length > 0);
    const links: Omit<SummaryOptions, "request"> = { ...(job === undefined ? {} : { job }), ...(outcome.page === undefined || (job !== undefined && !red) ? {} : { page: outcome.page }) };
    await writeFile(reportFile, redact(renderSyncReport(outcome, lines, undefined, links)));
    await recordSync(cwd, outcome.summary, ctx.now());
    let requestUrl: string | undefined;
    const asked = (await selectGitHost(ctx.config, cwd, env))?.name === "gitlab" ? "merge request" : "pull request";
    if (o.persist === true && outcome.stopped === undefined) {
      // A commit's message is the summary; the log and the impact stay in the report, with the job.
      const body = redact(renderSyncSummary(outcome, links));
      const described = redact(renderSyncSummary(outcome, { ...links, request: asked }));
      // the proposed tests head the pull request's description only
      const section = outcome.planned.length === 0 ? undefined : await proposalsSection(ctx, outcome, named);
      const prBody = section === undefined ? described : `${redact(renderProposals(section))}\n\n${described}`;
      const paths = await persistPaths();
      // What this sync changed. Of it, what a reviewer looks at is a reason for a commit or a pull request.
      const after = await differingNow(cwd, paths);
      const changed = new Set([...after.keys(), ...before.keys()].filter((path) => before.get(path)?.bytes !== after.get(path)?.bytes));
      const touched = new Set([...changed].filter(reviewable));
      // While earlier syncs wait in a pull request, more is a reason to add to it: a page crawled again, a statement of the
      // scheme revised (the knowledge, beyond the stamp every sync moves), a host the product links to since. None of it
      // opens a request by itself.
      const told = new Set<string>();
      for (const path of open === undefined ? [] : [...changed].filter((one) => one.includes(`${KNOWLEDGE_DIR}/`) || one.endsWith(HOSTS_FILE))) {
        const was = before.get(path)?.says ?? (await git(cwd, ["show", `HEAD:./${relative(cwd, path)}`]).then((text) => digest(unstamped(text)), () => undefined));
        if (was !== after.get(path)?.says) told.add(path);
      }
      const root = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => cwd);
      // One request takes every sync of this branch until it is merged: a later sync adds its commit and its summary, and its
      // proposals join the choice that is there.
      const collect = ref === undefined || branch === undefined ? undefined : {
        branch: collectBranch(ref),
        title: `sync: test updates for ${branch}`,
        body: (earlier: string): string => redact([carriedProposals(earlier, section), `Every sync of \`${branch}\` adds to this ${asked} until it is merged: each commit is one sync, with its summary as its message. The latest:`, described].filter((part) => part !== "").join("\n\n")),
      };
      /** One commit or pull request of what the sync changed, where `needs` finds a reason among the changed files (none given: any change is one). */
      const save = async (needs?: (path: string) => boolean): Promise<void> => {
        // A protected branch, a scheduled run or a case that ran on a production-tier environment persists through a pull request
        // Where the sync started from an open request, what goes to it is what this sync changed: the rest is there already, or is somebody's here.
        const persisted = await persistOutcome({ cwd, paths, ...(needs === undefined ? {} : { needs }), ...(open === undefined ? {} : { only: (path: string) => changed.has(join(root, path)) }), title: () => `sync: ${describeChangeSet(r.changeSet)}`, body, prBody, scheduled: o.scheduled === true || run.ranOnProduction === true, env, prPrefix: "omniqa/sync", ...(collect === undefined ? {} : { collect }), out });
        const result = persisted.result;
        outcome.summary = { ...(outcome.summary as SyncSummary), persisted: persisted.error !== undefined || result === undefined ? { kind: "off" } : result.kind === "nothing" ? { kind: "nothing" } : result.kind === "commit" ? { kind: "commit", branch: result.branch, sha: result.sha } : { kind: "pull-request", branch: result.branch, sha: result.sha, url: result.url } };
        await writeFile(reportFile, redact(renderSyncReport(outcome, lines, persisted.error === undefined ? persistedText(outcome.summary.persisted) : `not persisted: ${persisted.error}`, links)));
        await updateSync(cwd, { persisted: outcome.summary.persisted });
        if (persisted.error !== undefined) throw new Error(`persist failed: ${persisted.error}`);
        if (result?.kind === "pull-request") requestUrl = result.url;
      };
      await save((path) => touched.has(path) || told.has(path));
      // The change is synced whether its commit is on the branch, waits in a pull request or was not needed: the marker moves now.
      const repo = repoNameOf(r.changeSet.repo);
      const at = await endCommit(r);
      // Whether a pull request waits once this sync is done: said only where the commit the tests stand at has an id.
      const from = stand ?? (await startCommit(r));
      const kind = outcome.summary.persisted.kind;
      const waits = from === undefined || kind === "off" ? {} : { [repo]: waitingAfter({ stand: from, before: r.changeSet.before, seen, persisted: kind, cleanSuite: o.suite === true && failed.length === 0 && held.size === 0 }) };
      const marker = ref === undefined ? notPushed("the checkout names no branch") : at === undefined ? notPushed(`${r.changeSet.after} could not be read as a commit`) : await pushSynced(cwd, ref, { [repo]: at }, env, waits, { ...(inherited === undefined ? {} : { from: inherited }), ...(outcome.knowledge === undefined ? {} : { owed: outcome.knowledge.owed }) });
      if (marker.pushed) ctx.log(`last synced: ${repo} at ${short(at as string)}, pushed to ${ref}`);
      else if (marker.refused) {
        // The remote answered and does not take such a ref: the last synced commit travels the old way, in the state file a
        // commit or a pull request holds. Where this sync made neither, it makes one now, of what it changed.
        out(`last synced: the marker was not pushed (${redact(marker.why)}): ${STATE_FILE} holds the commit, as before`);
        if (outcome.summary.persisted.kind === "nothing") await save();
      } else {
        // Nowhere to keep one (no branch, no remote), or the remote was not reached: a commit made to carry the state file would
        // fail the same way, or have no branch to go to. One line, and the sync ends as it would have.
        out(`last synced: the marker was not pushed (${redact(marker.why)}); the next sync here starts from what ${STATE_FILE} says`);
      }
    }
    // a persist error threw above: the CI job fails and says why, so the outcome message is skipped
    // without a pull request there is no choice to tick: the cases are planned and this is how they get written
    if (outcome.planned.length > 0 && requestUrl === undefined) out(`proposed: omniqa write --case ${outcome.planned.map((c) => c.id).join(",")} writes the proposed ${outcome.planned.length === 1 ? "test" : "tests"}`);
    // The job summary GitHub Actions shows on the run's page: how the sync ended without opening the log, whether or not a request was opened.
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, redact(`${renderSyncSummary(outcome, links)}${requestUrl === undefined ? "" : `\n${asked[0]?.toUpperCase()}${asked.slice(1)}: ${requestUrl}\n`}`)).catch((err: Error) => ctx.log(`job summary: ${err.message.split("\n")[0]}`));
    // One message, when the sync has ended, whatever its end: a channel that hears only of failures cannot tell a deploy
    // that passed from a job that never ran, and a heal nobody was told of once rewrote a test to a look-alike control.
    await notify(notifyText(outcome, { ...(links.job === undefined ? {} : { job: links.job }), ...(requestUrl === undefined ? {} : { request: requestUrl }) }), failed.length > 0 || outcome.planned.length > 0);
    outcomes.push(outcome);
  }
  return outcomes;
}
