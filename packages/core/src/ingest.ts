import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { sshUrlOf, TEST_REPO_TOKEN, testsGitEnv, unattendedEnv } from "./git.ts";
import { PRODUCT_FILE } from "./product.ts";
import { dissectStatic, isAuthName, renderStaticSections, STATIC_FORMAT, type StaticCaps, type StaticFacts } from "./dissect/static.ts";
import type { Models } from "./model.ts";
import type { JsonSchema } from "./schema.ts";

const exec = promisify(execFile);
// ponytail: a GIT_CONFIG_COUNT the caller's environment already carries is replaced by the one passed in; append at that index if a CI ever sets one.
const run = async (cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> => {
  try {
    return (await exec(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...(env === undefined ? {} : { env: { ...process.env, ...env } }) })).stdout.trim();
  } catch (err) {
    // execFile's message starts with the command line, and a stage prints one line: why it failed is what the command said.
    const said = String((err as { stderr?: unknown }).stderr ?? "").split("\n").map((l) => l.trim()).filter((l) => l !== "");
    const why = said.find((l) => /^(fatal|error):/.test(l)) ?? said.at(-1);
    if (why === undefined) throw err;
    throw new Error(`${cmd} ${args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-C") ?? ""} failed: ${why}`, { cause: err });
  }
};

/** Never descended into when a source is not a git work tree (git ls-files honours .gitignore itself). */
export const EXCLUDED_DIRS = new Set(["node_modules", "vendor", "dist", "build", "out", ".next", ".nuxt", ".turbo", ".cache", "__pycache__", "coverage", "test-results", "playwright-report", "target"]);
const MAX_FILES = 50_000;
const MAX_READ = 200_000;
const MANIFESTS = new Set(["package.json", "composer.json", "go.mod", "pyproject.toml", "requirements.txt", "Gemfile", "Cargo.toml", "pom.xml", "build.gradle"]);
const KNOWN_NPM = ["react", "react-dom", "react-router", "react-router-dom", "next", "vue", "vue-router", "nuxt", "@angular/core", "svelte", "@sveltejs/kit", "solid-js", "express", "fastify", "koa", "@nestjs/core", "hono", "@playwright/test", "cypress", "jest", "vitest", "typescript", "webpack", "vite", "tailwindcss", "redux", "@reduxjs/toolkit", "mobx", "graphql", "@apollo/client", "prisma", "@prisma/client", "typeorm", "mongoose", "storybook", "@storybook/react"];
const KNOWN_COMPOSER = ["php", "laravel/framework", "symfony/framework-bundle", "symfony/http-kernel", "symfony/symfony", "league/route", "slim/slim", "laminas/laminas-mvc", "yiisoft/yii2", "doctrine/orm", "phpunit/phpunit", "codeception/codeception", "twig/twig"];
const ROUTE_FILE = /route|router|(^|[._-])(api|paths|urls|endpoints)([._-]|$)/i;
const ENDPOINT = /(?:->|\.|::)\s*(get|post|put|patch|delete|options|head|any|all)\s*(?:<[^>]*>)?\s*\(\s*(['"`])(\/[^'"`\s]*)\2/gi;
const PATH_STRING = /(['"`])(\/[^'"`\s]*)\1/g;
const COMPONENT_DIR = /^(components|pages|views|screens|modals|widgets|layouts)$/i;
const TEST_ID_ATTRS = ["data-testid", "data-test-id", "data-test", "data-class", "data-cy", "data-qa", "data-automation-id", "data-e2e"];
const TEST_ID = /data-(testid|test-id|test|class|cy|qa|automation-id|e2e)(?:[~^$*|]?=["']([^"']{1,80})["']|(?==|\]|\s*=))/g;
const MARKUP_EXT = ["tsx", "jsx", "vue", "svelte", "astro", "html", "htm", "twig", "php", "erb", "hbs", "ts", "js", "mjs", "cjs"];
const isAuth = isAuthName;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.|Test\.php$/;
const MAX_ROUTE_FILES = 300;
const MAX_TEST_ID_FILES = 4000;
const CAPS = { routes: 500, endpoints: 400, componentDirs: 60, entries: 80, auth: 60, changes: 100, layoutRows: 30, children: 8 };
/** Files named after routes come before api clients, so page paths survive the caps in a big repo. */
const routeRank = (file: string) => (/route|router|paths|urls/i.test(posix.basename(file)) ? 0 : 1);

export interface Listed {
  /** Posix paths relative to the repo root. */
  files: string[];
  /** Short HEAD sha when the source is a git work tree with a commit. */
  commit?: string;
}

async function walk(root: string, rel: string, out: string[]): Promise<void> {
  const entries = (await readdir(join(root, rel), { withFileTypes: true })).toSorted((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) {
    if (out.length >= MAX_FILES) return;
    const path = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) {
      if (!EXCLUDED_DIRS.has(e.name) && (!e.name.startsWith(".") || e.name === ".github")) await walk(root, path, out);
    } else if (e.isFile()) {
      out.push(path);
    }
  }
}

/** Tracked and untracked-but-not-ignored files through git when `dir` is in a work tree, else a pruned walk. */
/**
 * Whether `file` of the repository at `root` is, as the path it really is, still inside it. A link that leaves a repository
 * (a README that is a symlink to a key or an .env of the machine it is mapped on) is none of its files: read, its target's
 * text would be copied into tracked knowledge.
 */
export async function staysInside(root: string, file: string): Promise<boolean> {
  const [base, real] = await Promise.all([realpath(root).catch(() => undefined), realpath(join(root, file)).catch(() => undefined)]);
  return base !== undefined && real !== undefined && (real === base || real.startsWith(base + sep));
}

export async function listFiles(dir: string): Promise<Listed> {
  const inRepo = await run("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"]).then((s) => s === "true", () => false);
  if (!inRepo) {
    const files: string[] = [];
    await walk(dir, "", files);
    return { files };
  }
  const out = await run("git", ["-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const files: string[] = [];
  // Git lists a link as a file; the walk above never follows one.
  for (const file of out.split("\0").filter(Boolean).slice(0, MAX_FILES).toSorted()) {
    const link = await lstat(join(dir, file)).then((s) => s.isSymbolicLink(), () => false);
    if (!link || (await staysInside(dir, file))) files.push(file);
  }
  const commit = await run("git", ["-C", dir, "rev-parse", "--short", "HEAD"]).catch(() => undefined);
  return commit === undefined ? { files } : { files, commit };
}

export interface RepoFacts {
  name: string;
  source: string;
  commit?: string;
  files: number;
  manifests: { file: string; name?: string; hints: string[] }[];
  languages: [string, number][];
  /** Tree order: a top-level directory, then its larger children. */
  layout: { dir: string; files: number; kinds: string }[];
  rootFiles: string[];
  routes: { path: string; file: string }[];
  endpoints: { method: string; path: string; file: string }[];
  components: { dir: string; entries: string[] }[];
  testIds: { attribute: string; count: number; files: number; examples: string[] }[];
  playwrightTestId?: { attribute: string; file: string };
  auth: { files: string[]; paths: string[] };
  changes?: { from: string; to: string; files: string[] };
  /** The dissection: routes, handlers, models, auth, flags, integrations, env names, pipelines, tests with path:line evidence. */
  static?: StaticFacts;
}

const extOf = (file: string): string => {
  const name = posix.basename(file);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

function counts(items: Iterable<string>): [string, number][] {
  const map = new Map<string, number>();
  for (const item of items) map.set(item, (map.get(item) ?? 0) + 1);
  return [...map].toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

const kinds = (files: string[]) => counts(files.map(extOf).filter(Boolean)).slice(0, 2).map(([ext, n]) => `${ext} ${n}`).join(", ");

function layoutOf(files: string[]): RepoFacts["layout"] {
  const byTop = new Map<string, string[]>();
  for (const f of files) {
    const [top] = f.split("/");
    if (f.includes("/")) (byTop.get(top as string) ?? byTop.set(top as string, []).get(top as string))!.push(f);
  }
  const rows: RepoFacts["layout"] = [];
  const tops = [...byTop].toSorted((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).slice(0, CAPS.layoutRows);
  for (const [top, inside] of tops) {
    rows.push({ dir: `${top}/`, files: inside.length, kinds: kinds(inside) });
    const bySecond = new Map<string, string[]>();
    for (const f of inside) {
      const parts = f.split("/");
      if (parts.length > 2) (bySecond.get(parts[1] as string) ?? bySecond.set(parts[1] as string, []).get(parts[1] as string))!.push(f);
    }
    // ponytail: two levels only; a third level would help repos like api/app/<everything>. Add it when maps of such repos read as one flat bucket.
    const children = [...bySecond].filter(([, fs]) => fs.length >= files.length * 0.03 || fs.length >= 50).toSorted((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).slice(0, CAPS.children);
    for (const [second, fs] of children) rows.push({ dir: `${top}/${second}/`, files: fs.length, kinds: kinds(fs) });
  }
  return rows;
}

async function readCapped(dir: string, file: string): Promise<string> {
  const buffer = await readFile(join(dir, file)).catch(() => Buffer.alloc(0));
  return buffer.subarray(0, MAX_READ).toString("utf8");
}

function manifestHints(file: string, text: string): { name?: string; hints: string[] } {
  const name = posix.basename(file);
  if (name !== "package.json" && name !== "composer.json") return { hints: [] };
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { hints: ["unparseable"] };
  }
  const known = name === "package.json" ? KNOWN_NPM : KNOWN_COMPOSER;
  const sections = name === "package.json" ? ["dependencies", "devDependencies"] : ["require", "require-dev"];
  const hints: string[] = [];
  for (const section of sections) {
    const deps = json[section];
    if (typeof deps !== "object" || deps === null) continue;
    for (const [dep, version] of Object.entries(deps as Record<string, unknown>)) if (known.includes(dep)) hints.push(`${dep} ${String(version)}`);
  }
  return typeof json.name === "string" ? { name: json.name, hints } : { hints };
}

const looksLikeRoute = (p: string) => p.length <= 120 && !/\/\/|[?\\%]/.test(p) && !p.startsWith("/*") && !/\.[a-z0-9]{1,5}$/i.test(p);

/** Everything the map says, derived from the file list, the manifests, the route files and a sample of the markup. */
export async function collectFacts(dir: string, name: string, source: string, listed: Listed): Promise<RepoFacts> {
  const files = listed.files;
  const manifests: RepoFacts["manifests"] = [];
  for (const file of files.filter((f) => MANIFESTS.has(posix.basename(f)) && f.split("/").length <= 3).slice(0, 20)) {
    manifests.push({ file, ...manifestHints(file, await readCapped(dir, file)) });
  }

  const routes: RepoFacts["routes"] = [];
  const endpoints: RepoFacts["endpoints"] = [];
  const seenRoutes = new Set<string>();
  const seenEndpoints = new Set<string>();
  const routeFiles = files.filter((f) => ROUTE_FILE.test(posix.basename(f)) && !TEST_FILE.test(f)).toSorted((a, b) => routeRank(a) - routeRank(b) || (a < b ? -1 : 1));
  for (const file of routeFiles.slice(0, MAX_ROUTE_FILES)) {
    const text = await readCapped(dir, file);
    const spans: [number, number][] = [];
    for (const m of text.matchAll(ENDPOINT)) {
      spans.push([m.index, m.index + m[0].length]);
      const key = `${(m[1] as string).toUpperCase()} ${m[3]}`;
      if (!seenEndpoints.has(key) && looksLikeRoute(m[3] as string)) {
        seenEndpoints.add(key);
        endpoints.push({ method: (m[1] as string).toUpperCase(), path: m[3] as string, file });
      }
    }
    for (const m of text.matchAll(PATH_STRING)) {
      const path = m[2] as string;
      if (spans.some(([a, b]) => m.index >= a && m.index < b) || seenRoutes.has(path) || !looksLikeRoute(path)) continue;
      seenRoutes.add(path);
      routes.push({ path, file });
    }
  }

  const componentDirs = new Map<string, Set<string>>();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      if (!COMPONENT_DIR.test(parts[i] as string)) continue;
      const key = parts.slice(0, i + 1).join("/");
      const next = parts[i + 1] as string;
      const entry = i + 1 < parts.length - 1 ? `${next}/` : next.replace(/\.[^.]+$/, "");
      (componentDirs.get(key) ?? componentDirs.set(key, new Set()).get(key))!.add(entry);
      break;
    }
  }
  const components = [...componentDirs]
    .toSorted((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1))
    .slice(0, CAPS.componentDirs)
    .map(([d, entries]) => ({ dir: d, entries: [...entries].toSorted() }));

  const testIdCount = new Map<string, { count: number; files: Set<string>; examples: string[] }>();
  // ponytail: a sample of 4000 markup files, markup-like extensions first; a repo whose test ids live only in the long tail reads as "none found".
  const markup = files.filter((f) => MARKUP_EXT.includes(extOf(f))).toSorted((a, b) => MARKUP_EXT.indexOf(extOf(a)) - MARKUP_EXT.indexOf(extOf(b)) || (a < b ? -1 : 1)).slice(0, MAX_TEST_ID_FILES);
  let playwrightTestId: RepoFacts["playwrightTestId"];
  for (const file of markup) {
    const text = await readCapped(dir, file);
    if (playwrightTestId === undefined && /^playwright\.config\.[cm]?[jt]s$/.test(posix.basename(file))) {
      const m = /testIdAttribute:\s*['"]([^'"]+)['"]/.exec(text);
      if (m !== null) playwrightTestId = { attribute: m[1] as string, file };
    }
    for (const m of text.matchAll(TEST_ID)) {
      const attribute = `data-${m[1]}`;
      const entry = testIdCount.get(attribute) ?? testIdCount.set(attribute, { count: 0, files: new Set(), examples: [] }).get(attribute)!;
      entry.count++;
      entry.files.add(file);
      if (m[2] !== undefined && entry.examples.length < 5 && !entry.examples.includes(m[2])) entry.examples.push(m[2]);
    }
  }
  const testIds = TEST_ID_ATTRS.filter((a) => testIdCount.has(a))
    .map((attribute) => ({ attribute, count: testIdCount.get(attribute)!.count, files: testIdCount.get(attribute)!.files.size, examples: testIdCount.get(attribute)!.examples }))
    .toSorted((a, b) => b.count - a.count);

  const auth = {
    files: files.filter(isAuth).slice(0, CAPS.auth),
    paths: [...routes.filter((r) => isAuth(r.path)).map((r) => r.path), ...endpoints.filter((e) => isAuth(e.path)).map((e) => `${e.method} ${e.path}`)].slice(0, CAPS.auth),
  };

  const facts: RepoFacts = {
    name,
    source,
    files: files.length,
    manifests,
    languages: counts(files.map(extOf).filter(Boolean)).slice(0, 8),
    layout: layoutOf(files),
    rootFiles: files.filter((f) => !f.includes("/")).slice(0, 20),
    routes: routes.slice(0, CAPS.routes),
    endpoints: endpoints.slice(0, CAPS.endpoints),
    components,
    testIds,
    auth,
  };
  if (listed.commit !== undefined) facts.commit = listed.commit;
  if (playwrightTestId !== undefined) facts.playwrightTestId = playwrightTestId;
  return facts;
}

const date = (d: Date) => d.toISOString().slice(0, 10);

/** The map, modeled on a hand-written OVERVIEW.md plus a generated INDEX.md: one H2 per topic so the index chunks it by topic. With `facts.static`, the dissection's Routes and API endpoints replace the name heuristics and its other sections follow Test ids. */
export function renderMap(facts: RepoFacts, now: Date, overview?: { overview: string; gotchas: string[] }, stamp?: string): string {
  const lines: string[] = [`# ${facts.name}`, ...(stamp === undefined ? [] : [stamp]), ""];
  lines.push(`Generated by \`omniqa ingest\` from ${facts.source}${facts.commit === undefined ? "" : ` (commit \`${facts.commit}\`)`} on ${date(now)}. Regenerated whole on re-ingest; keep hand-written notes in a separate file next to it.`, "");
  if (overview !== undefined) {
    lines.push("## Overview", "", overview.overview.trim(), "");
    if (overview.gotchas.length > 0) lines.push("Gotchas:", "", ...overview.gotchas.map((g) => `- ${g}`), "");
  }
  lines.push("## Stack", "");
  for (const m of facts.manifests) lines.push(`- \`${m.file}\`${m.name === undefined ? "" : ` ${m.name}`}${m.hints.length === 0 ? "" : `: ${m.hints.join(", ")}`}`);
  lines.push(`- languages: ${facts.languages.map(([ext, n]) => `${ext} ${n}`).join(", ") || "none"}`, "");
  lines.push("## Directory layout", "");
  for (const row of facts.layout) lines.push(`${row.dir.split("/").length > 2 ? "  " : ""}- \`${row.dir}\` — ${row.files} files${row.kinds === "" ? "" : ` (${row.kinds})`}`);
  if (facts.rootFiles.length > 0) lines.push(`- root files: ${facts.rootFiles.join(", ")}`);
  const dissection = facts.static === undefined ? undefined : renderStaticSections(facts.static);
  /** `## <heading>` and the `## <heading>: <file>` sections that follow it. */
  const sectionOf = (heading: string): string[] => {
    const at = dissection!.indexOf(`## ${heading}`);
    const end = dissection!.findIndex((l, i) => i > at && l.startsWith("## ") && !l.startsWith(`## ${heading}:`));
    const slice = dissection!.slice(at, end < 0 ? dissection!.length : end);
    while (slice.at(-1) === "") slice.pop();
    return slice;
  };
  if (dissection !== undefined) {
    lines.push("", ...sectionOf("Routes"), ...sectionOf("API endpoints"));
  } else {
    lines.push("", "## Routes", "", "Page paths found in route files (names containing route, router, paths, urls, endpoints or api).", "");
    lines.push(...facts.routes.map((r) => `- \`${r.path}\` (${r.file})`));
    if (facts.routes.length === 0) lines.push("- none found");
    lines.push("", "## API endpoints", "", "HTTP method calls in route files.", "");
    lines.push(...facts.endpoints.map((e) => `- \`${e.method} ${e.path}\` (${e.file})`));
    if (facts.endpoints.length === 0) lines.push("- none found");
  }
  lines.push("", "## Components", "", "Children of directories named components, pages, views, screens, modals, widgets or layouts.", "");
  for (const c of facts.components) {
    const shown = c.entries.slice(0, CAPS.entries);
    lines.push(`- \`${c.dir}/\`: ${shown.join(", ")}${c.entries.length > shown.length ? `, … and ${c.entries.length - shown.length} more` : ""}`);
  }
  if (facts.components.length === 0) lines.push("- none found");
  lines.push("", "## Test ids", "");
  for (const t of facts.testIds) lines.push(`- \`${t.attribute}\`: ${t.count} occurrences in ${t.files} files; examples: ${t.examples.join(", ")}`);
  if (facts.testIds.length === 0) lines.push("- no data-* test id attribute found in the source; the markup may add one at build time");
  if (facts.playwrightTestId !== undefined) lines.push(`- Playwright testIdAttribute: \`${facts.playwrightTestId.attribute}\` (${facts.playwrightTestId.file})`);
  if (dissection !== undefined) {
    for (const heading of ["Models", "Auth", "Flags", "Integrations", "Config", "Pipeline", "Tests", "Dissection"]) lines.push("", ...sectionOf(heading));
  } else {
    lines.push("", "## Auth", "", "Files and paths whose names mention auth, login, signup, register, password, session, oauth or sso.", "");
    lines.push(`- files: ${facts.auth.files.join(", ") || "none"}`);
    lines.push(`- paths: ${facts.auth.paths.join(", ") || "none"}`);
  }
  lines.push("", "## Ingest", "", `- source: ${facts.source}`);
  if (facts.commit !== undefined) lines.push(`- commit: \`${facts.commit}\``);
  lines.push(`- date: ${date(now)}`, `- files: ${facts.files}`);
  if (facts.changes !== undefined) {
    const shown = facts.changes.files.slice(0, CAPS.changes);
    lines.push("", "## Changes since last ingest", "", `- from \`${facts.changes.from}\` to \`${facts.changes.to}\`: ${facts.changes.files.length} files`, ...shown.map((f) => `- ${f}`));
    if (facts.changes.files.length > shown.length) lines.push(`- … and ${facts.changes.files.length - shown.length} more`);
  }
  return `${lines.join("\n")}\n`;
}

export function recordedCommit(mapText: string): string | undefined {
  return /^- commit: `([0-9a-f]+)`$/m.exec(mapText)?.[1];
}

/** The Overview section of a map as `renderMap` wrote it: the paragraph and the gotchas. */
export function recordedOverview(mapText: string): { overview: string; gotchas: string[] } | undefined {
  const body = /^## Overview\n\n([\s\S]*?)(?=\n## )/m.exec(mapText)?.[1];
  if (body === undefined) return undefined;
  const [text, gotchas = ""] = body.split(/\n\nGotchas:\n\n/);
  return { overview: (text as string).trim(), gotchas: gotchas.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2)) };
}

export const OVERVIEW_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    overview: { type: "string", description: "Three to eight sentences: what the product is, how the code is laid out, where routes, components, auth and test ids live" },
    gotchas: { type: "array", items: { type: "string" }, description: "Short bullets a newcomer would trip over; may be empty" },
  },
  required: ["overview", "gotchas"],
  additionalProperties: false,
};

export const INGEST_SYSTEM = "You write the overview of a repository map for QA engineers and test-generating agents. Use only the map you are given; do not invent files or features. Answer as JSON with overview and gotchas.";

export interface IngestOptions {
  /** A local path, or a git url (https, ssh or anything ending in .git) to clone. */
  source: string;
  knowledgeDir: string;
  /** Ask a model for an overview section. Needs `models`. */
  deep?: boolean;
  models?: Models;
  /** The overview's role. Default writer; the knowledge build passes analyst. */
  role?: "writer" | "analyst";
  /** Run the static dissection (routes, handlers, models, auth, flags, integrations, env names, pipelines, tests). Default true. */
  static?: boolean;
  caps?: Partial<StaticCaps>;
  /** The knowledge stamp the map carries after its H1. */
  stamp?: string;
  /** Reuse the existing map's Overview section instead of asking a model (the changelog sync: the sections are rewritten, the overview stands). */
  keepOverview?: boolean;
  /** Where git urls are cloned. Default: `<knowledgeDir>/../repos`. */
  reposDir?: string;
  /** Extra environment for the clone and the pull of a git url: the credentials of a private repository (core's gitAuthEnv). */
  gitEnv?: NodeJS.ProcessEnv;
  /** The variable whose token reads the repository (`changelog.tokenEnv`): a clone or a pull it refuses for want of a sign-in names it. */
  tokenEnv?: string;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface IngestResult {
  name: string;
  file: string;
  status: "written" | "unchanged";
  commit?: string;
  files: number;
  /** The dissection, when the map was written with one. */
  static?: StaticFacts;
}

const isGitUrl = (s: string) => /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(s) || s.endsWith(".git");
const repoName = (s: string) => basename(s.replace(/\/+$/, "")).replace(/\.git$/, "");

/** Where each repository of product.yaml is read, by name: a local path resolved against cwd, or a git url's shallow clone under .omniqa/repos/<name>. */
export function repoDirsOf(cwd: string, product: { repos?: string[] }): Record<string, string> {
  const dirs: Record<string, string> = {};
  for (const source of product.repos ?? []) dirs[repoName(source)] = isGitUrl(source) ? join(cwd, ".omniqa", "repos", repoName(source)) : resolve(cwd, source);
  return dirs;
}

/** What git says when it wanted a sign-in and had none to give: no credentials, no askpass, and no terminal to ask. */
const SIGN_IN = /could not read (Username|Password)|Authentication failed/;

/** How a source of git commands is reached: its clone's environment, the variable whose token signs in, and whether it is a repository of tests. */
export interface Reach {
  gitEnv?: NodeJS.ProcessEnv;
  tokenEnv?: string;
  tests?: boolean;
}

/**
 * What a repository of tests that asks for a sign-in is told: its ssh url, which git reads with this machine's key (only commands
 * run on a machine read the team's tests, never CI), or a token of the tests' own.
 */
function testsSignIn(url: string): string {
  const remote = sshUrlOf(url);
  const ssh = remote === undefined ? "its ssh url" : `its ssh url, ${remote},`;
  return `: give ${ssh} under test_repos: in ${PRODUCT_FILE} (git reads it with this machine's ssh key), or set ${TEST_REPO_TOKEN} in .env to a token that reads it`;
}

/**
 * A git command that reads `source` over the network (the clone, the pull) from `dir`: nothing is asked on the terminal, where
 * no one would see the question under omniqa's lines and wait, and a repository that asks for a sign-in is said with the
 * variable whose token gives one (`tokenEnv`), and for a repository of tests its ssh url, instead of in git's words.
 */
async function reach(source: string, args: string[], dir: string, o: Reach): Promise<void> {
  try {
    await run("git", args, await unattendedEnv(dir, { ...process.env, ...o.gitEnv }));
  } catch (err) {
    if (!SIGN_IN.test((err as Error).message)) throw err;
    const url = source.replace(/:\/\/[^@/\s]+@/, "://");
    throw new Error(`${url} asks for a sign-in${o.tests === true ? testsSignIn(url) : o.tokenEnv === undefined ? ", and omniqa has no token for it: clone it yourself and give its folder in repos:" : `: set ${o.tokenEnv} to a token that can read it`}`, { cause: err });
  }
}

/** A git url's shallow clone in `dir`. Shallow: the map reads the tree, and a later pull still lists the diff from the commit the clone had. A local path goes through file:// because git ignores --depth on a plain local clone. */
// ponytail: no time limit, since a big repository's first clone takes minutes; git's http.lowSpeedLimit and http.lowSpeedTime if a stalled connection ever holds one.
async function clone(source: string, dir: string, o: Reach = {}): Promise<void> {
  await mkdir(dirname(dir), { recursive: true });
  await reach(source, ["clone", "-q", "--depth", "1", existsSync(source) ? pathToFileURL(resolve(source)).href : source, dir], dirname(dir), o);
}

/** The git command that reaches a repository without cloning it: the ref its HEAD names, or none. */
const lsRemote = (source: string): string[] => ["ls-remote", "-q", source, "HEAD"];

/**
 * Each git url of `repos` and `test_repos` with no clone in .omniqa/repos/ yet, reached as its clone will be (`git ls-remote`, nothing
 * asked on the terminal): one its server refuses throws the clone's own line. The plan stage asks it before it crawls, so a clone
 * that cannot be made stops it at once; a clone that is there is pulled later, and a pull that fails stops nothing.
 */
export async function reachRepos(cwd: string, product: { repos?: string[]; test_repos?: string[] }, env: NodeJS.ProcessEnv, o: Pick<Reach, "gitEnv" | "tokenEnv"> = {}): Promise<void> {
  const sources = [...(product.repos ?? []).map((source) => ({ source, tests: false })), ...(product.test_repos ?? []).map((source) => ({ source, tests: true }))];
  for (const { source, tests } of sources) {
    if (!/^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(source) || existsSync(join(cwd, ".omniqa", "repos", repoName(source)))) continue;
    await reach(source, lsRemote(source), cwd, tests ? { gitEnv: testsGitEnv(source, env, o.gitEnv), tests } : o);
  }
}

/** Whether git reads `source` now, as its clone would (`git ls-remote`, nothing asked on the terminal): init asks it of a url as it is typed. */
export async function canRead(source: string, gitEnv?: NodeJS.ProcessEnv): Promise<boolean> {
  return reach(source, lsRemote(source), process.cwd(), gitEnv === undefined ? {} : { gitEnv }).then(() => true, () => false);
}

/**
 * The folder each repository of product.yaml is read from, by name, with a git url's clone made where it is not on disk yet (as
 * `ingest` makes it; one that is there is left as it is: the knowledge build pulls it). `missing` names what is not there: a
 * clone that failed, a local path that does not exist.
 */
export async function fetchRepos(cwd: string, product: { repos?: string[] }, gitEnv?: NodeJS.ProcessEnv): Promise<{ dirs: Record<string, string>; missing: string[] }> {
  const dirs: Record<string, string> = {};
  const missing: string[] = [];
  for (const source of product.repos ?? []) {
    const name = repoName(source);
    const dir = repoDirsOf(cwd, { repos: [source] })[name] as string;
    if (!existsSync(dir) && isGitUrl(source)) await clone(source, dir, { gitEnv }).catch(() => undefined);
    if (existsSync(dir)) dirs[name] = dir;
    else missing.push(name);
  }
  return { dirs, missing };
}

/**
 * The folder a source is read from and its name: a local path as it is, a git url's shallow clone under `reposDir` (default
 * `<knowledgeDir>/../repos`), made where it is not there yet and pulled where it is. A pull that fails leaves the clone as it was,
 * read as it is (`reading`: what the line says is done with it).
 */
async function checkout(o: Pick<IngestOptions, "source" | "knowledgeDir" | "reposDir" | "gitEnv" | "tokenEnv"> & Pick<Reach, "tests">, log: (line: string) => void, reading: string): Promise<{ dir: string; name: string }> {
  if (!isGitUrl(o.source)) return { dir: resolve(o.source), name: basename(resolve(o.source)) };
  const name = repoName(o.source);
  const dir = join(o.reposDir ?? join(dirname(o.knowledgeDir), "repos"), name);
  if (existsSync(dir)) {
    log(`pulling ${name}`);
    await reach(o.source, ["-C", dir, "pull", "-q", "--ff-only"], dir, o).catch((err: Error) => log(`pull failed, ${reading} the clone as is: ${err.message.split("\n")[0]}`));
  } else {
    log(`cloning ${o.source}`);
    await clone(o.source, dir, o);
  }
  return { dir, name };
}

/** Write `<knowledgeDir>/repos/<name>/map.md`. Incremental: unchanged when the commit is the one recorded in the map; otherwise rewritten with the diff listed. */
export async function ingest(o: IngestOptions): Promise<IngestResult> {
  const log = o.log ?? (() => undefined);
  const now = o.now ?? (() => new Date());
  const { dir, name } = await checkout(o, log, "mapping");
  const file = join(o.knowledgeDir, "repos", name, "map.md");
  const listed = await listFiles(dir);
  const existing = await readFile(file, "utf8").catch(() => "");
  const previous = recordedCommit(existing);
  const result: IngestResult = { name, file, status: "written", files: listed.files.length };
  if (listed.commit !== undefined) result.commit = listed.commit;
  // ponytail: incremental means "skip when the commit did not move, list the diff when it did"; the map itself is cheap enough to regenerate whole.
  // A map written before the dissection, or by an older dissection format, is stale even at the same commit.
  const current = o.static === false || new RegExp(`^- format: ${STATIC_FORMAT}$`, "m").test(existing);
  if (listed.commit !== undefined && previous === listed.commit && current) return { ...result, status: "unchanged" };
  const facts = await collectFacts(dir, name, o.source, listed);
  if (o.static !== false) {
    facts.static = await dissectStatic(dir, listed.files, { ...(o.caps === undefined ? {} : { caps: o.caps }), log });
    result.static = facts.static;
  }
  if (previous !== undefined && listed.commit !== undefined) {
    const diff = await run("git", ["-C", dir, "diff", "--name-only", previous, listed.commit]).catch(() => undefined);
    if (diff !== undefined) facts.changes = { from: previous, to: listed.commit, files: diff.split("\n").filter(Boolean) };
  }
  let overview: { overview: string; gotchas: string[] } | undefined = o.keepOverview ? recordedOverview(existing) : undefined;
  if (o.deep) {
    if (o.models === undefined) throw new Error("omniqa ingest --deep needs the model layer");
    overview = await o.models.complete(o.role ?? "writer", { system: INGEST_SYSTEM, prompt: renderMap(facts, now()).slice(0, 40_000), schema: OVERVIEW_SCHEMA });
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, renderMap(facts, now(), overview, o.stamp));
  return result;
}

/** A test file of a repository of tests: a spec of a JavaScript runner, a feature, a test module (helpers, page objects and config are none). */
const SUITE_FILE = /\.(test|spec|cy|e2e)\.[cm]?[jt]sx?$|\.feature$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|_spec\.rb$|(Test|Cest)\.php$|Tests?\.(java|kt)$/;
const MAX_SUITE_FILES = 2_000;
/** describe, test, it and their kin, with a title in quotes on the line or the next: JavaScript and TypeScript runners, and Ruby's. */
const TEST_CALL = /^([ \t]*)(describe|context|suite|feature|it|test|specify|scenario)((?:\.(?:describe|only|skip|fixme|fail|slow|serial|parallel|concurrent|todo))*)[ \t]*\(?\s*(['"`])((?:\\.|(?!\4)[^\\\n])*)\4/gm;
const GHERKIN = /^([ \t]*)(Feature|Rule|Scenario Outline|Scenario Template|Scenario|Example):[ \t]*(.+?)[ \t]*$/gm;
const TEST_FUNCTION = /^([ \t]*)(?:(class)[ \t]+Test_?(\w*)|(?:def|func|(?:public[ \t]+)?function)[ \t]+[Tt]est_?(\w+)[ \t]*\()/gm;

export interface TestTitle {
  title: string;
  /** How many groups it is inside. */
  depth: number;
  /** A group of tests (a describe, a feature, a test class), not a test. */
  group: boolean;
}

/**
 * The groups and tests of a test file in order, by their titles: describe, test and it (JavaScript, TypeScript, Ruby), a feature's
 * scenarios, test functions (Python, Go, PHP). A title is as written, a template's `${…}` included.
 * ponytail: nesting by indentation, which formatted code keeps; Java's @Test methods, Robot Framework and Codeception's methods are not read, and their files are named without titles.
 */
export function testTitles(text: string, file: string): TestTitle[] {
  const found: { at: number; indent: number; title: string; group: boolean }[] = [];
  if (file.endsWith(".feature")) {
    for (const m of text.matchAll(GHERKIN)) found.push({ at: m.index, indent: (m[1] as string).length, title: m[3] as string, group: m[2] === "Feature" || m[2] === "Rule" });
  } else if (/\.(py|go|php|java|kt)$/.test(file)) {
    for (const m of text.matchAll(TEST_FUNCTION)) found.push({ at: m.index, indent: (m[1] as string).length, title: (m[2] === undefined ? (m[4] as string) : (m[3] as string)).replace(/_/g, " ").trim(), group: m[2] !== undefined });
  } else {
    for (const m of text.matchAll(TEST_CALL)) found.push({ at: m.index, indent: (m[1] as string).length, title: (m[5] as string).replace(/\\(.)/g, "$1"), group: ["describe", "context", "suite", "feature"].includes(m[2] as string) || (m[3] as string).includes(".describe") });
  }
  const open: number[] = [];
  const out: TestTitle[] = [];
  for (const f of found.toSorted((a, b) => a.at - b.at)) {
    if (f.title === "") continue;
    while (open.length > 0 && (open.at(-1) as number) >= f.indent) open.pop();
    out.push({ title: f.title, depth: open.length, group: f.group });
    if (f.group) open.push(f.indent);
  }
  return out;
}

/** Where the tests of a repository the team already has are listed, relative to the knowledge folder: `tests/<name>.md`. */
export const testsKnowledgeFile = (source: string): string => `tests/${repoName(source)}.md`;

export interface TestsResult {
  name: string;
  /** `<knowledgeDir>/tests/<name>.md` */
  file: string;
  /** The folder the suite was read from: the path, or a git url's clone. */
  dir: string;
  /** Its commit, where it is a git work tree. */
  commit?: string;
  /** Test files. */
  files: number;
  tests: number;
}

/**
 * Write `<knowledgeDir>/tests/<name>.md`: the tests of a repository the team already has, apart from the product's, a section a
 * test file with its groups and tests by their titles. Nothing is installed or run. A git url is cloned and pulled as `ingest`
 * does it.
 */
export async function ingestTests(o: Pick<IngestOptions, "source" | "knowledgeDir" | "reposDir" | "gitEnv" | "tokenEnv" | "log">): Promise<TestsResult> {
  const { dir, name } = await checkout({ ...o, tests: true }, o.log ?? (() => undefined), "reading");
  const listed = await listFiles(dir);
  const sections: string[] = [];
  let files = 0;
  let tests = 0;
  // ponytail: the first MAX_SUITE_FILES test files in path order; a bigger suite needs its folders listed as repositories of their own.
  for (const rel of listed.files.filter((f) => SUITE_FILE.test(f)).slice(0, MAX_SUITE_FILES)) {
    const titles = testTitles(await readCapped(dir, rel), rel);
    files++;
    tests += titles.filter((t) => !t.group).length;
    const lines = titles.length === 0 ? ["- (no title it could read: the file's name is all there is)"] : titles.map((t) => `${"  ".repeat(t.depth)}- ${t.title}`);
    sections.push(["", `## ${rel}`, ...lines].join("\n"));
  }
  const file = join(o.knowledgeDir, testsKnowledgeFile(name));
  const head = [`# Tests the team already has: ${name}`, "", `- source: ${o.source}`, ...(listed.commit === undefined ? [] : [`- commit: ${listed.commit}`])];
  const summary = `- ${tests} test${tests === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"}, read from their titles. Each test is a flow the team checks; an indented line is inside the group above it.`;
  // What a read of the whole suite wrote stays: it is made again when the suite has a new commit, not with the titles.
  const kept = suiteReadOf(await readFile(file, "utf8").catch(() => ""));
  const text = `${[...head, summary, ...sections].join("\n")}\n`;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, kept === undefined ? text : withSuiteRead(text, kept));
  return { name, file, dir, files, tests, ...(listed.commit === undefined ? {} : { commit: listed.commit }) };
}

/** The heading of what a model read of the whole suite (how its tests use accounts and test data), above the titles. */
export const SUITE_READ_HEADING = "## How the team's tests use accounts and test data";

/** That section of a tests file, from its heading to the first test file's; none where it has none. */
export function suiteReadOf(text: string): string | undefined {
  const at = text.indexOf(`\n${SUITE_READ_HEADING}\n`);
  if (at === -1) return undefined;
  const next = text.indexOf("\n\n## ", at + 1);
  return text.slice(at + 1, next === -1 ? undefined : next).trimEnd();
}

/** A tests file with `section` in the place of its read, or above its first test file where it has none. */
export function withSuiteRead(text: string, section: string): string {
  const old = suiteReadOf(text);
  if (old !== undefined) return text.replace(old, () => section);
  const at = text.indexOf("\n\n## ");
  return at === -1 ? `${text.trimEnd()}\n\n${section}\n` : `${text.slice(0, at)}\n\n${section}${text.slice(at)}`;
}
