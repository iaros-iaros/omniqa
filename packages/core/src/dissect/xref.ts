import { normalizeRoute, type StaticFacts } from "./static.ts";

/** exact: the normalized paths are equal; pattern: a declared placeholder took a concrete segment; guess: a shared tail (a proxy prefix, a relative client path). */
export type Confidence = "exact" | "pattern" | "guess";

export interface XrefRow {
  left: string;
  right: string;
  confidence: Confidence;
  evidence: string;
}

/** One row of `api/endpoints.md`. */
export interface Endpoint {
  method: string;
  pattern: string;
  pages: string[];
  /** `guest: 401 ×2; free: 200 ×3` */
  statuses: string;
  /** `cookie`, `authorization`, `cookie+authorization` or `none` */
  auth: string;
}

export interface XrefForm {
  page: string;
  method: string;
  action: string;
  /** `POST /login → 302 → /` when the crawl submitted it. */
  submitted?: string;
}

export interface XrefInputs {
  endpoints: Endpoint[];
  handlers: StaticFacts["handlers"];
  /** Crawled routes. */
  pages: string[];
  routes: StaticFacts["routes"];
  forms: XrefForm[];
  models: StaticFacts["models"];
}

export interface Xref {
  endpoints: XrefRow[];
  pages: XrefRow[];
  forms: XrefRow[];
  models: XrefRow[];
  unmatchedEndpoints: string[];
  unmatchedHandlers: string[];
  unmatchedPages: string[];
}

const RANK: Record<Confidence, number> = { exact: 3, pattern: 2, guess: 1 };
const segments = (p: string): string[] => normalizeRoute(p).split("/").slice(1);
const same = (a: string, b: string): boolean => a === b || a === "{}" || b === "{}";

/** How well a runtime path (ids as `{n}`/`{id}`) fits a declared one (any placeholder syntax). */
export function matchPath(runtime: string, declared: string): Confidence | undefined {
  const r = normalizeRoute(runtime);
  const d = normalizeRoute(declared);
  if (r === d) return "exact";
  const rs = segments(r);
  const ds = segments(d);
  if (rs.length === ds.length && ds.every((s, i) => same(s, rs[i] as string))) return "pattern";
  // a shared tail of two segments with at least one concrete agreement: `/proxy-api/v1/users/{}` ~ `/api/v1/users/{}`, `/api/v1/auth/login` ~ `/auth/login`
  if (rs.length >= 2 && ds.length >= 2) {
    const rt = rs.slice(-2);
    const dt = ds.slice(-2);
    if (rt.every((s, i) => same(s, dt[i] as string)) && rt.some((s, i) => s === dt[i] && s !== "{}")) return "guess";
  }
  return undefined;
}

const ev = (f: { file: string; line: number }) => `${f.file}:${f.line}`;
const methodFits = (want: string, declared: string) => declared === want || declared === "ANY" || declared === "ALL";

/** The best candidate: the confidence first, then `prefer` (a handler with the endpoint's own method over ANY, a framework handler over a path string), the first one on a tie. */
function best<T>(candidates: T[], grade: (c: T) => Confidence | undefined, prefer: (c: T) => number = () => 0): { item: T; confidence: Confidence } | undefined {
  let found: { item: T; confidence: Confidence; score: number } | undefined;
  for (const item of candidates) {
    const confidence = grade(item);
    if (confidence === undefined) continue;
    const score = RANK[confidence] * 10 + prefer(item);
    if (found === undefined || score > found.score) found = { item, confidence, score };
  }
  return found;
}

const LOOSE_DETECTORS = new Set(["path string", "client call", "fetch call"]);

/** Runtime endpoints to code handlers, crawled pages to declared routes, forms to endpoints, models to the endpoints whose handlers mention them. */
export function crossReference(i: XrefInputs): Xref {
  const matchedHandlers = new Set<StaticFacts["handlers"][number]>();
  const endpointHandler = new Map<Endpoint, { item: StaticFacts["handlers"][number]; confidence: Confidence }>();
  const endpoints: XrefRow[] = [];
  const unmatchedEndpoints: string[] = [];
  for (const e of i.endpoints) {
    const hit = best(i.handlers.filter((h) => methodFits(e.method, h.method)), (h) => matchPath(e.pattern, h.value), (h) => (h.method === e.method ? 2 : 0) + (LOOSE_DETECTORS.has(h.detector) ? 0 : 1));
    const pages = e.pages.length === 0 ? "" : `pages ${e.pages.join(", ")}`;
    if (hit === undefined) {
      unmatchedEndpoints.push(`${e.method} ${e.pattern}${pages === "" ? "" : ` (${pages})`}`);
      continue;
    }
    matchedHandlers.add(hit.item);
    endpointHandler.set(e, hit);
    endpoints.push({ left: `${e.method} ${e.pattern}`, right: `${hit.item.method} ${hit.item.value}${hit.item.handler === undefined ? "" : ` → ${hit.item.handler}`}`, confidence: hit.confidence, evidence: [ev(hit.item), ...(pages === "" ? [] : [pages])].join("; ") });
  }
  const unmatchedHandlers = i.handlers.filter((h) => !matchedHandlers.has(h)).map((h) => `${h.method} ${h.value} (${ev(h)})`);

  const pages: XrefRow[] = [];
  const unmatchedPages: string[] = [];
  for (const route of i.pages) {
    const hit = best(i.routes, (r) => matchPath(route, r.value));
    if (hit === undefined) unmatchedPages.push(route);
    else pages.push({ left: route, right: `${hit.item.value}${hit.item.component === undefined ? "" : ` → ${hit.item.component}`}`, confidence: hit.confidence, evidence: ev(hit.item) });
  }

  const forms: XrefRow[] = [];
  for (const f of i.forms) {
    const left = `${f.page}: ${f.method} ${f.action}`;
    if (f.submitted !== undefined) {
      const [method, pattern] = f.submitted.split(" ");
      forms.push({ left, right: `${method} ${pattern}`, confidence: "exact", evidence: `submit observed: ${f.submitted}` });
      continue;
    }
    if (f.action === "") continue;
    const hit = best(i.endpoints.filter((e) => e.method === f.method.toUpperCase()), (e) => matchPath(f.action, e.pattern));
    if (hit === undefined) continue;
    // a form the crawl never submitted is matched by its action attribute: never better than a pattern match
    const handler = endpointHandler.get(hit.item);
    forms.push({ left, right: `${hit.item.method} ${hit.item.pattern}`, confidence: hit.confidence === "exact" ? "pattern" : hit.confidence, evidence: [`form action ${f.action}`, ...(handler === undefined ? [] : [ev(handler.item)])].join("; ") });
  }

  const models: XrefRow[] = [];
  const seen = new Set<string>();
  for (const m of i.models) {
    for (const [e, hit] of endpointHandler) {
      if (!(hit.item.models ?? []).includes(m.value)) continue;
      const key = `${m.value}|${e.method} ${e.pattern}`;
      if (seen.has(key)) continue;
      seen.add(key);
      models.push({ left: m.value, right: `${e.method} ${e.pattern}`, confidence: hit.confidence, evidence: `${ev(m)}; ${ev(hit.item)}` });
    }
  }
  return { endpoints, pages, forms, models, unmatchedEndpoints, unmatchedHandlers, unmatchedPages };
}

/** Per table or list; a 900-handler api leaves hundreds of handlers the crawl never called, and the agent reads them clipped anyway. */
const MAX_ROWS = 1_000;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
const table = (headers: string[], rows: XrefRow[]): string[] => [
  `| ${headers.join(" | ")} | confidence | evidence |`,
  `|${headers.map(() => "---").join("|")}|---|---|`,
  ...(rows.length === 0 ? [`| none | | | |`] : rows.slice(0, MAX_ROWS).map((r) => `| ${cell(r.left)} | ${cell(r.right)} | ${r.confidence} | ${cell(r.evidence)} |`)),
  ...(rows.length > MAX_ROWS ? [`| … and ${rows.length - MAX_ROWS} more | | | |`] : []),
];
const bullets = (items: string[]): string[] => (items.length === 0 ? ["- none"] : [...items.slice(0, MAX_ROWS).map((x) => `- ${x}`), ...(items.length > MAX_ROWS ? [`- … and ${items.length - MAX_ROWS} more`] : [])]);
const count = (rows: XrefRow[]) => `${rows.length} rows (exact ${rows.filter((r) => r.confidence === "exact").length}, pattern ${rows.filter((r) => r.confidence === "pattern").length}, guess ${rows.filter((r) => r.confidence === "guess").length})`;

/** `knowledge/xref.md` */
export function renderXref(x: Xref, stamp: string): string {
  return [
    "# Cross-reference",
    stamp,
    "",
    "What the running product showed (api/endpoints.md, the crawl) tied to the code that serves it (the repository maps). exact: the paths are equal once ids and placeholders are normalized; pattern: a declared placeholder took a concrete segment, or a form is linked by its action attribute; guess: only the tail of the paths agrees (a proxy prefix, a relative client path). The unmatched lists are as much a finding as the matches.",
    "",
    "## Endpoints to handlers",
    "",
    `Runtime endpoints matched to code handlers by method and path: ${count(x.endpoints)}.`,
    "",
    ...table(["endpoint (runtime)", "handler (code)"], x.endpoints),
    "",
    "## Pages to routes",
    "",
    `Crawled pages matched to declared page routes and their components: ${count(x.pages)}.`,
    "",
    ...table(["page (crawl)", "route (code)"], x.pages),
    "",
    "## Forms to endpoints",
    "",
    `Forms matched to the endpoint their submit hit (observed) or their action names (pattern): ${count(x.forms)}.`,
    "",
    ...table(["form (page: method action)", "endpoint"], x.forms),
    "",
    "## Models to endpoints",
    "",
    `Models matched to the endpoints whose handler code mentions them: ${count(x.models)}.`,
    "",
    ...table(["model", "endpoint"], x.models),
    "",
    "## Unmatched endpoints",
    "",
    `Runtime endpoints no handler in the maps explains (${x.unmatchedEndpoints.length}): served by code outside the repositories, by a framework the heuristics do not read, or by a file past the dissection caps.`,
    "",
    ...bullets(x.unmatchedEndpoints),
    "",
    "## Unmatched handlers",
    "",
    `Code handlers the crawl never called (${x.unmatchedHandlers.length}): pages the crawl did not reach, actions it never performs (it submits only the login form), or dead code.`,
    "",
    ...bullets(x.unmatchedHandlers),
    "",
    "## Unmatched pages",
    "",
    `Crawled pages no declared route matched (${x.unmatchedPages.length}): server-rendered pages, routes built from constants, or files past the caps.`,
    "",
    ...bullets(x.unmatchedPages),
    "",
  ].join("\n");
}

/** The rows of `api/endpoints.md`. */
export function parseEndpoints(text: string): Endpoint[] {
  const out: Endpoint[] = [];
  for (const m of text.matchAll(/^- `([A-Z]+) ([^`]+)` — pages: ([^;\n]*); (.*?); auth: (\S+)$/gm)) {
    const pages = (m[3] as string).trim();
    out.push({ method: m[1] as string, pattern: m[2] as string, pages: pages === "none" || pages === "" ? [] : pages.split(",").map((p) => p.trim()), statuses: m[4] as string, auth: m[5] as string });
  }
  return out;
}

/** The rows of `crawl/forms.md`, one per page and form (the first actor's row wins, which is the one with the submit when there is one). */
export function parseForms(text: string): XrefForm[] {
  const out: XrefForm[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("| ") || /^\|\s*page\s*\|/.test(line) || /^\|-{3}/.test(line) || /^\|\s*none\s*\|/.test(line)) continue;
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replace(/\\\|/g, "|"));
    if (cells.length < 6) continue;
    const [page, , form, , , observed] = cells as [string, string, string, string, string, string];
    const m = /^form \d+ \((?:(\w+) ([^)]*)|no form element)\)/.exec(form);
    if (m === null) continue;
    const key = `${page}|${form}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const submitted = observed === "not submitted" || observed === "" ? undefined : observed;
    // a form without a <form> element has no action to match: only an observed submit ties it to an endpoint
    if (m[1] === undefined && submitted === undefined) continue;
    out.push({ page, method: m[1] ?? "", action: m[2] ?? "", ...(submitted === undefined ? {} : { submitted }) });
  }
  return out;
}
