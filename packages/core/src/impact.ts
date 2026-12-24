import { posix } from "node:path";
import type { ChangeFile, ChangeSet } from "./adapters.ts";
import { describeChangeSet, hunksOf } from "./changelog.ts";
import { parseStaticSections } from "./dissect/static.ts";
import { normalizeRoute } from "./dissect/static.ts";
import { matchPath, type Confidence } from "./dissect/xref.ts";
import type { CaseStatus, Plan } from "./plan.ts";

/** One `path:line` evidence of a repo map, under its H2 section (`API endpoints: <file>` counts under `API endpoints`). */
export interface Evidence {
  section: string;
  file: string;
  line: number;
  row: string;
}

/** The map sections whose rows carry evidence; the others (Overview, Stack, Directory layout, Components, Ingest, Dissection, and the Test ids of a map an earlier version wrote) describe the tree, not a fact. */
const FACT_SECTIONS = new Set(["Routes", "API endpoints", "Models", "Auth", "Flags", "Integrations", "Config", "Pipeline", "Tests"]);
const EVIDENCE = /\(([^():\s]+\.[A-Za-z0-9]+)(?::(\d+))?\)/;

export function mapEvidence(mapText: string): Evidence[] {
  const out: Evidence[] = [];
  let section = "";
  let fenced = false;
  for (const line of mapText.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    if (fenced) continue;
    const h = /^## (.+?)\s*$/.exec(line);
    if (h !== null) {
      section = ((h[1] as string).split(":")[0] as string).trim();
      continue;
    }
    if (!FACT_SECTIONS.has(section) || !line.startsWith("- ")) continue;
    const m = EVIDENCE.exec(line);
    if (m === null) continue;
    out.push({ section, file: m[1] as string, line: m[2] === undefined ? 1 : Number(m[2]), row: line });
  }
  return out;
}

export interface ImpactInputs {
  changeSet: ChangeSet;
  /** The map the change set's repository has: `repos/<repoName>/map.md`. */
  repoName: string;
  /** Repo name → map text. */
  maps: Record<string, string>;
  xref: string;
  plan?: Plan;
  /** The crawl pages: route and file name under the crawl directory. */
  crawl: { route: string; file: string }[];
  scheme: string;
}

export interface Impacted<T = string> {
  name: T;
  confidence: Confidence;
  /** The link that gave the confidence. */
  via: string;
}

export interface ImpactedCase extends Impacted {
  id: string;
  title: string;
  status: CaseStatus;
  file?: string;
}

export interface Impact {
  changeSet: ChangeSet;
  files: { path: string; status: ChangeFile["status"]; confidence?: Confidence }[];
  /** `repos/<repo>/map.md › <section>` */
  sections: Impacted[];
  /** Declared route values. */
  routes: Impacted[];
  /** Crawl pages; `file` is relative to the knowledge directory, empty when the page was never crawled. */
  pages: Impacted<{ route: string; file: string }>[];
  /** `METHOD /pattern` as api/endpoints.md names them. */
  endpoints: Impacted[];
  cases: ImpactedCase[];
  scheme: Impacted<{ kind: string; name: string }>[];
  /** Changed files no fact or guess reaches. */
  unmapped: string[];
}

const RANK: Record<Confidence, number> = { exact: 3, pattern: 2, guess: 1 };
/** The weaker of two links in a chain. */
export const weaker = (a: Confidence, b: Confidence): Confidence => (RANK[a] <= RANK[b] ? a : b);

class Best<T = string> {
  readonly items = new Map<string, Impacted<T>>();
  add(key: string, name: T, confidence: Confidence, via: string): void {
    const have = this.items.get(key);
    if (have === undefined || RANK[confidence] > RANK[have.confidence]) this.items.set(key, { name, confidence, via });
  }
  get(key: string): Confidence | undefined {
    return this.items.get(key)?.confidence;
  }
  list(): Impacted<T>[] {
    return [...this.items.values()];
  }
}

const stem = (file: string): string => posix.basename(file).replace(/\.[^.]+$/, "");
const segmentsOf = (route: string): string[] => normalizeRoute(route).split("/").slice(1);
/** How a plan case's route fits a crawled page: equal → exact; the case's placeholders take the page's segments → pattern; a page placeholder never takes a concrete case segment (a catch-all page is not every page). */
export function routeFits(caseRoute: string, pageRoute: string): Confidence | undefined {
  const c = segmentsOf(caseRoute);
  const p = segmentsOf(pageRoute);
  if (normalizeRoute(caseRoute) === normalizeRoute(pageRoute)) return "exact";
  if (c.length !== p.length) return undefined;
  return c.every((seg, i) => seg === p[i] || (seg === "{}" && p[i] !== "{}")) ? "pattern" : undefined;
}
/** The group heading api/endpoints.md files an endpoint under: the path minus its last segment, three segments at most. */
export function endpointGroup(pattern: string): string {
  const segments = pattern.split("/").slice(1);
  return `/${segments.slice(0, Math.min(3, Math.max(1, segments.length - 1))).join("/")}`;
}
const tableRows = (text: string, heading: string): string[][] => {
  const body = new RegExp(`^## ${heading.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(text)?.[1] ?? "";
  return body.split("\n").filter((l) => l.startsWith("| ") && !/^\|\s*none\s*\|/.test(l)).slice(1).map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replace(/\\\|/g, "|"))).filter((cells) => cells.length >= 4 && !/^-+$/.test(cells[0] as string));
};
const firstEvidence = (cell: string): string => (cell.split(";")[0] as string).trim();

/** From the changed files through the repo map (every fact with its path:line), xref.md, the crawl, tests/plan.md and scheme.md to what the change touches, with a confidence per link. */
export function mapImpact(i: ImpactInputs): Impact {
  const changed = new Map(i.changeSet.files.map((f) => [f.path, f]));
  const mapText = i.maps[i.repoName] ?? "";
  const sectionName = (s: string) => `repos/${i.repoName}/map.md › ${s}`;
  const hunksByFile = new Map([...changed].map(([p, f]) => [p, hunksOf(f.patch ?? "")]));

  /** exact: the line is inside a hunk, the fact covers the whole file (line 1) or the file is gone; pattern: the file changed elsewhere. */
  const lineConfidence = (file: string, line: number): Confidence | undefined => {
    const f = changed.get(file);
    if (f === undefined) return undefined;
    const hunks = hunksByFile.get(file) ?? [];
    return line === 1 || f.status === "removed" || hunks.some((h) => line >= h.from && line < h.from + h.count) ? "exact" : "pattern";
  };

  // 1. the facts in changed files → sections
  const fileConfidence = new Best();
  const sections = new Best();
  for (const e of mapEvidence(mapText)) {
    const c = lineConfidence(e.file, e.line);
    if (c === undefined) continue;
    fileConfidence.add(e.file, e.file, c, `${e.file}:${e.line}`);
    sections.add(sectionName(e.section), sectionName(e.section), c, `${e.file}:${e.line}`);
  }
  const parsed = parseStaticSections(mapText);
  const unmappedFiles = [...changed.keys()].filter((p) => fileConfidence.get(p) === undefined);
  const guessed = new Best();

  // 2. routes and handlers: by their fact, or a guess by the component or handler class a changed file is named after
  const routes = new Best();
  for (const r of parsed.routes) {
    const c = lineConfidence(r.file, r.line);
    if (c !== undefined) routes.add(r.value, r.value, c, `${r.file}:${r.line}`);
    for (const p of unmappedFiles) {
      if (r.component !== undefined && r.component.toLowerCase() === stem(p).toLowerCase()) {
        routes.add(r.value, r.value, "guess", `component ${r.component} ↔ ${p}`);
        guessed.add(p, p, "guess", `component ${r.component}`);
      }
    }
  }
  const handlers = new Best();
  for (const h of parsed.handlers) {
    const key = `${h.file}:${h.line}`;
    const c = lineConfidence(h.file, h.line);
    if (c !== undefined) handlers.add(key, key, c, key);
    for (const p of unmappedFiles) {
      const cls = h.handler?.split("::")[0];
      if (cls !== undefined && cls.toLowerCase() === stem(p).toLowerCase()) {
        handlers.add(key, key, "guess", `handler ${cls} ↔ ${p}`);
        guessed.add(p, p, "guess", `handler ${cls}`);
      }
    }
  }
  // the Components section lists directories with their entries: a changed file under one is a guess for that section
  for (const m of mapText.matchAll(/^- `([^`]+)\/`: ([^\n]+)$/gm)) {
    const dir = m[1] as string;
    const entries = (m[2] as string).split(",").map((e) => e.trim().replace(/\/$/, ""));
    for (const p of unmappedFiles) {
      if (posix.dirname(p) === dir && entries.includes(stem(p))) {
        sections.add(sectionName("Components"), sectionName("Components"), "guess", `${dir}/ lists ${stem(p)}`);
        guessed.add(p, p, "guess", `${dir}/ lists ${stem(p)}`);
      }
    }
  }

  // 3. pages: xref's pages-to-routes rows for the impacted routes; a guess when an unmapped file's hunks name a crawled route
  const pages = new Best<{ route: string; file: string }>();
  const pageFile = (route: string) => {
    const file = i.crawl.find((p) => p.route === route)?.file;
    return file === undefined ? "" : `crawl/${file}`;
  };
  for (const [page, right, confidence] of tableRows(i.xref, "Pages to routes")) {
    const route = (right as string).split(" → ")[0]!.trim();
    const c = routes.get(route);
    if (c !== undefined) pages.add(page as string, { route: page as string, file: pageFile(page as string) }, weaker(c, confidence as Confidence), `${page} → ${route} (${routes.items.get(route)?.via})`);
  }
  for (const p of unmappedFiles) {
    const patch = changed.get(p)?.patch ?? "";
    for (const m of patch.matchAll(/^[+-].*?['"`](\/[^'"`\s]*)['"`]/gm)) {
      for (const page of i.crawl) {
        if (routeFits(page.route, m[1] as string) === "exact") {
          pages.add(page.route, { route: page.route, file: `crawl/${page.file}` }, "guess", `${m[1]} in ${p}`);
          guessed.add(p, p, "guess", `${m[1]} in a hunk`);
        }
      }
    }
  }

  // 4. endpoints: xref's endpoints-to-handlers rows for the impacted handlers; a model reaches its endpoints at pattern at most
  const endpoints = new Best();
  for (const [endpoint, , confidence, evidence] of tableRows(i.xref, "Endpoints to handlers")) {
    const key = firstEvidence(evidence as string);
    const c = handlers.get(key);
    if (c !== undefined) endpoints.add(endpoint as string, endpoint as string, weaker(c, confidence as Confidence), `${key} (${handlers.items.get(key)?.via})`);
  }
  for (const [model, endpoint, confidence, evidence] of tableRows(i.xref, "Models to endpoints")) {
    const c = lineConfidence(...(firstEvidence(evidence as string).split(":") as [string, string]).map((x, k) => (k === 0 ? x : Number(x))) as [string, number]);
    if (c !== undefined) endpoints.add(endpoint as string, endpoint as string, weaker(weaker(c, confidence as Confidence), "pattern"), `model ${model} (${firstEvidence(evidence as string)})`);
  }

  // 5. the plan's cases through their knowledge sections and routes
  const pageByBase = new Map(pages.list().map((p) => [posix.basename(p.name.file), p]));
  const cases: ImpactedCase[] = [];
  for (const c of i.plan?.suites.flatMap((s) => s.cases) ?? []) {
    const links = new Best();
    for (const ref of c.knowledge) {
      const [file, section] = ref.split(" › ").map((x) => x.trim()) as [string, string | undefined];
      if (file === `repos/${i.repoName}/map.md`) {
        const key = sectionName((section ?? "").split(":")[0]!.trim());
        const hit = section === undefined ? sections.list()[0] : sections.items.get(key);
        if (hit !== undefined) links.add(ref, ref, hit.confidence, hit.name);
      } else if (file.startsWith("crawl/")) {
        const hit = pageByBase.get(posix.basename(file));
        if (hit !== undefined) links.add(ref, ref, hit.confidence, `page ${hit.name.route}`);
      } else if (file === "api/endpoints.md") {
        for (const e of endpoints.list()) if (section === undefined || section === "" || endpointGroup(e.name.split(" ")[1] as string) === section) links.add(ref, ref, e.confidence, `endpoint ${e.name}`);
      } else if (file === "scheme.md" || file === "xref.md") {
        const any = [...sections.list(), ...pages.list(), ...endpoints.list()].map((x) => x.confidence);
        if (any.length > 0) links.add(ref, ref, "pattern", `${file} describes a changed section`);
      }
    }
    for (const route of c.routes) {
      for (const p of pages.list()) {
        const fit = routeFits(route, p.name.route);
        if (fit !== undefined) links.add(`route ${route}`, `route ${route}`, fit === "exact" ? p.confidence : weaker(p.confidence, "pattern"), `page ${p.name.route}`);
      }
      for (const r of routes.list()) {
        const fit = matchPath(route, r.name);
        if (fit === "exact" || fit === "pattern") links.add(`route ${route}`, `route ${route}`, fit === "exact" ? r.confidence : weaker(r.confidence, "pattern"), r.via);
      }
    }
    const best = links.list().toSorted((a, b) => RANK[b.confidence] - RANK[a.confidence])[0];
    if (best === undefined) continue;
    cases.push({ id: c.id, name: c.id, title: c.title, status: c.status, ...(c.file === undefined ? {} : { file: c.file }), confidence: best.confidence, via: links.list().map((l) => l.name).join("; ") });
  }

  // 6. the scheme's statements through their citations, endpoints and routes
  const scheme = new Best<{ kind: string; name: string }>();
  const KINDS: [string, string][] = [["Parts", "part"], ["Connections", "connection"], ["Entry points", "entry point"], ["Entities", "entity"]];
  for (const [heading, kind] of KINDS) {
    const body = new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(i.scheme)?.[1] ?? "";
    for (const line of body.split("\n").filter((l) => l.startsWith("- ") && l !== "- none")) {
      const name = kind === "connection" ? (/^- (.+?): /.exec(line)?.[1] ?? line) : (/^- \*\*(.+?)\*\*/.exec(line)?.[1] ?? line);
      const key = `${kind} ${name}`;
      const citations = (/\(source: ([^)]*)\)\s*$/.exec(line)?.[1] ?? "").split(";").map((s) => s.trim()).filter((s) => s !== "");
      for (const cite of citations) {
        const lined = cite.includes(" › ") ? null : /^(.+?):(\d+)$/.exec(cite);
        if (lined !== null) {
          const path = (lined[1] as string).replace(new RegExp(`^${i.repoName}/`), "");
          const c = lineConfidence(path, Number(lined[2]));
          if (c !== undefined) scheme.add(key, { kind, name }, c, cite);
          continue;
        }
        const [file, section] = cite.split(" › ").map((x) => x.trim()) as [string, string | undefined];
        if (file === `repos/${i.repoName}/map.md`) {
          const hit = sections.items.get(sectionName((section ?? "").split(":")[0]!.trim()));
          if (hit !== undefined) scheme.add(key, { kind, name }, hit.confidence, cite);
        } else if (file.startsWith("crawl/")) {
          const hit = pageByBase.get(posix.basename(file));
          if (hit !== undefined) scheme.add(key, { kind, name }, hit.confidence, cite);
        } else if (file === "api/endpoints.md") {
          for (const e of endpoints.list()) if (section === undefined || section === "" || endpointGroup(e.name.split(" ")[1] as string) === section) scheme.add(key, { kind, name }, e.confidence, cite);
        }
      }
      for (const e of (/ Endpoints: ([^(]+?)(?: \(source:|$)/.exec(line)?.[1] ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "")) {
        const c = endpoints.get(e);
        if (c !== undefined) scheme.add(key, { kind, name }, c, `endpoint ${e}`);
      }
      for (const r of (/ Routes: ([^(]+?)(?: \(source:|$)/.exec(line)?.[1] ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "")) {
        for (const p of pages.list()) if (routeFits(r, p.name.route) === "exact") scheme.add(key, { kind, name }, p.confidence, `route ${r}`);
      }
    }
  }

  const files = i.changeSet.files.map((f) => {
    const confidence = fileConfidence.get(f.path) ?? guessed.get(f.path);
    return { path: f.path, status: f.status, ...(confidence === undefined ? {} : { confidence }) };
  });
  return { changeSet: i.changeSet, files, sections: sections.list(), routes: routes.list(), pages: pages.list(), endpoints: endpoints.list(), cases, scheme: scheme.list(), unmapped: files.filter((f) => f.confidence === undefined).map((f) => f.path) };
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim() || "none";
const table = (headers: string[], rows: string[][]): string[] => (rows.length === 0 ? ["- none"] : [`| ${headers.join(" | ")} |`, `|${headers.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)]);

/** `.omniqa/runs/<ts>-impact.md`: one table per kind and the unmapped list. */
export function renderImpact(x: Impact): string {
  return [
    `# Impact: ${describeChangeSet(x.changeSet)}`,
    "",
    "From the changed files through the repo map (every fact with its path:line), xref.md, the crawl, tests/plan.md and scheme.md. exact: the fact's line is inside a changed hunk, or the fact covers the whole file; pattern: the fact's file changed elsewhere; guess: no fact cites the file, it is linked by the component or handler it is named after, by a listed component directory, or by a route path in its hunks. A chain keeps the weakest of its links.",
    "",
    "## Files",
    "",
    ...table(["file", "status", "confidence"], x.files.map((f) => [f.path, f.status, f.confidence ?? "unmapped"])),
    "",
    "## Knowledge sections",
    "",
    ...table(["section", "confidence", "via"], x.sections.map((s) => [s.name, s.confidence, s.via])),
    "",
    "## Routes",
    "",
    ...table(["route", "confidence", "via"], x.routes.map((r) => [r.name, r.confidence, r.via])),
    "",
    "## Pages",
    "",
    ...table(["page", "file", "confidence", "via"], x.pages.map((p) => [p.name.route, p.name.file, p.confidence, p.via])),
    "",
    "## Endpoints",
    "",
    ...table(["endpoint", "confidence", "via"], x.endpoints.map((e) => [e.name, e.confidence, e.via])),
    "",
    "## Cases",
    "",
    ...table(["case", "title", "status", "file", "confidence", "via"], x.cases.map((c) => [c.id, c.title, c.status, c.file ?? "", c.confidence, c.via])),
    "",
    "## Scheme",
    "",
    ...table(["item", "confidence", "via"], x.scheme.map((s) => [`${s.name.kind} ${s.name.name}`, s.confidence, s.via])),
    "",
    "## Unmapped files",
    "",
    ...(x.unmapped.length === 0 ? ["- none"] : x.unmapped.map((f) => `- ${f}`)),
    "",
  ].join("\n");
}
