import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { ReviewVerdict } from "../kernel.ts";
import type { JsonSchema } from "../schema.ts";

/** A statement's sources: `crawl/cart.md › Page`, `repos/web/map.md › API endpoints`, `api/routes/UserRoute.php:7`. */
export interface Cited {
  citations: string[];
}

export type PartKind = "frontend" | "backend" | "datastore" | "thirdparty";
export const PART_KINDS: PartKind[] = ["frontend", "backend", "datastore", "thirdparty"];

export interface SchemePart extends Cited {
  name: string;
  kind: PartKind;
  responsibilities: string;
}

export interface SchemeConnection extends Cited {
  from: string;
  to: string;
  how: string;
  /** `METHOD /pattern` rows of api/endpoints.md the connection goes through; empty when none was observed. */
  endpoints: string[];
}

export interface SchemeEntryPoint extends Cited {
  actor: string;
  routes: string[];
  description: string;
}

export interface SchemeEntity extends Cited {
  name: string;
  description: string;
}

/** The product scheme: what the parts are, how they connect, where each actor comes in, what the data is, what was not observable. */
export interface Scheme {
  overview: string;
  parts: SchemePart[];
  connections: SchemeConnection[];
  entryPoints: SchemeEntryPoint[];
  entities: SchemeEntity[];
  limitations: string[];
}

const str = (description: string): JsonSchema => ({ type: "string", description });
const list = (items: JsonSchema, description: string): JsonSchema => ({ type: "array", items, description });
const citations = list({ type: "string" }, "Where this comes from: a knowledge file and section (crawl/cart.md › Page, repos/web/map.md › API endpoints, api/endpoints.md › /api/v1) or a code location path:line from a map's evidence; at least one");

export const SCHEME_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    overview: str("Three to eight sentences: what the product is and how its parts work together, ending with its sources as (source: crawl/home.md › Page; repos/web/map.md › Routes)"),
    parts: list({
      type: "object",
      properties: { name: str("Short name, e.g. web, api, mysql, stripe"), kind: { type: "string", enum: PART_KINDS, description: "frontend, backend, datastore or thirdparty" }, responsibilities: str("What this part does, one to three sentences"), citations },
      required: ["name", "kind", "responsibilities", "citations"],
      additionalProperties: false,
    }, "The parts of the product: frontend areas, backend services, data stores, third parties"),
    connections: list({
      type: "object",
      properties: { from: str("A part name"), to: str("A part name"), how: str("How they connect: which pages call which endpoints, which handlers touch which models, where auth sits"), endpoints: list({ type: "string" }, "Rows of api/endpoints.md this connection goes through, as `METHOD /pattern`; empty when none was observed"), citations },
      required: ["from", "to", "how", "endpoints", "citations"],
      additionalProperties: false,
    }, "How the parts connect; every part must appear in at least one"),
    entryPoints: list({
      type: "object",
      properties: { actor: str("guest, member, admin, …"), routes: list({ type: "string" }, "The routes this actor starts from"), description: str("What the actor can do from there"), citations },
      required: ["actor", "routes", "description", "citations"],
      additionalProperties: false,
    }, "Entry points per actor"),
    entities: list({
      type: "object",
      properties: { name: str("The data entity, e.g. User, Order, Coupon"), description: str("What it is and which parts own it"), citations },
      required: ["name", "description", "citations"],
      additionalProperties: false,
    }, "The data entities"),
    limitations: list({ type: "string" }, "What was not observable: environments not crawled, code outside the repositories, flows the crawl never performs; at least one"),
  },
  required: ["overview", "parts", "connections", "entryPoints", "entities", "limitations"],
  additionalProperties: false,
};

export interface SchemeContext {
  knowledgeDir: string;
  /** Repo name → its local directory, for path:line citations. */
  repoDirs: Record<string, string>;
  /** `METHOD /pattern` rows of api/endpoints.md. */
  endpoints: string[];
}

const CITATION_LINE = /^(.+?):(\d+)$/;
const inside = (root: string, target: string) => target === root || target.startsWith(root + sep);
// ponytail: one level of parentheses inside a group (`(source: docs/a.md › API (v2))`); a deeper one cuts the citation short.
const SOURCE_GROUP = /\(source: ((?:[^()]|\([^()]*\))*)\)/g;
/** A `(source: …)` group with the spaces before it: what `schemeOverview` removes, the same grammar and limit as SOURCE_GROUP. */
const SOURCE_SUFFIX = new RegExp(`[ \\t]*${SOURCE_GROUP.source}`, "g");
/** The citations of a free text, the Overview: every `(source: a; b)` group in it, the suffix `renderScheme` gives each other statement. */
const sourcesOf = (text: string): string[] => [...text.matchAll(SOURCE_GROUP)].flatMap((m) => (m[1] as string).split(";")).map((c) => c.trim()).filter((c) => c !== "");

/** H2 and H3 headings outside code fences, in order: the sections a citation may name (`crawl/home.md › Page`). */
export function sectionsOf(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    const m = fenced ? null : /^#{2,3} (.+?)\s*$/.exec(line);
    if (m !== null) out.push(m[1] as string);
  }
  return out;
}

/** The structural and citation rules a scheme must meet before it is written; each problem names the statement. */
export async function checkScheme(s: Scheme, ctx: SchemeContext): Promise<string[]> {
  const problems: string[] = [];
  const knowledgeDir = resolve(ctx.knowledgeDir);
  const cache = new Map<string, Promise<string | undefined>>();
  const read = (file: string): Promise<string | undefined> => {
    if (!cache.has(file)) cache.set(file, readFile(file, "utf8").catch(() => undefined));
    return cache.get(file) as Promise<string | undefined>;
  };
  const notFound = (label: string, what: string) => problems.push(`${label}: ${what} is not under .omniqa/knowledge or a repository`);

  const check = async (label: string, cited: Cited): Promise<void> => {
    if (cited.citations.length === 0) {
      problems.push(`${label}: no citation`);
      return;
    }
    for (const raw of cited.citations) {
      const c = raw.trim();
      const lined = c.includes(" › ") ? null : CITATION_LINE.exec(c);
      if (lined !== null) {
        const path = lined[1] as string;
        const line = Number(lined[2]);
        const [head, ...rest] = path.split("/");
        const candidates = [...(head !== undefined && ctx.repoDirs[head] !== undefined && rest.length > 0 ? [join(ctx.repoDirs[head] as string, ...rest)] : []), ...Object.values(ctx.repoDirs).map((d) => join(d, path))];
        let text: string | undefined;
        for (const candidate of candidates) {
          if (!Object.values(ctx.repoDirs).some((d) => inside(resolve(d), resolve(candidate)))) continue;
          text = await read(candidate);
          if (text !== undefined) break;
        }
        if (text === undefined) {
          notFound(label, path);
          continue;
        }
        const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
        if (line < 1 || line > lines) problems.push(`${label}: ${path} has ${lines} lines, not ${line}`);
        continue;
      }
      const [file, section] = c.split(" › ").map((x) => x.trim()) as [string, string | undefined];
      const target = resolve(knowledgeDir, file);
      const text = inside(knowledgeDir, target) ? await read(target) : undefined;
      if (text === undefined) {
        notFound(label, file);
        continue;
      }
      if (section !== undefined && section !== "") {
        const sections = sectionsOf(text);
        if (!sections.includes(section)) problems.push(`${label}: section ${section} not found in ${file} (sections: ${sections.join(", ") || "none"})`);
      }
    }
  };

  const overview = sourcesOf(s.overview);
  if (overview.length === 0) problems.push("overview: no citation (its sources go at its end: (source: crawl/home.md › Page; …))");
  else await check("overview", { citations: overview });
  for (const p of s.parts) await check(`part ${p.name}`, p);
  for (const c of s.connections) await check(`connection ${c.from} → ${c.to}`, c);
  for (const e of s.entryPoints) await check(`entry point ${e.actor}`, e);
  for (const e of s.entities) await check(`entity ${e.name}`, e);

  const parts = new Set(s.parts.map((p) => p.name));
  const connected = new Set<string>();
  const known = new Set(ctx.endpoints.map((e) => e.trim()));
  for (const c of s.connections) {
    const label = `connection ${c.from} → ${c.to}`;
    for (const end of [c.from, c.to]) {
      if (parts.has(end)) connected.add(end);
      else problems.push(`${label}: ${end} is not a part`);
    }
    for (const e of c.endpoints) if (!known.has(e.trim())) problems.push(`${label}: endpoint ${e} is not in api/endpoints.md`);
  }
  for (const p of s.parts) if (!connected.has(p.name)) problems.push(`part ${p.name}: no connection names it`);
  if (s.limitations.length === 0) problems.push("limitations: at least one");
  return problems;
}

const source = (c: Cited) => ` (source: ${c.citations.join("; ")})`;
const bullets = (rows: string[]) => (rows.length === 0 ? ["- none"] : rows);

/** `knowledge/scheme.md`: one H2 per section so the index chunks it; every statement ends with its sources. */
export function renderScheme(s: Scheme, product: string, stamp: string): string {
  return [
    `# Product scheme: ${product}`,
    stamp,
    "",
    "## Overview",
    "",
    s.overview.trim(),
    "",
    "## Parts",
    "",
    ...bullets(s.parts.map((p) => `- **${p.name}** (${p.kind}): ${p.responsibilities.trim()}${source(p)}`)),
    "",
    "## Connections",
    "",
    ...bullets(s.connections.map((c) => `- ${c.from} → ${c.to}: ${c.how.trim()}${c.endpoints.length === 0 ? "" : ` Endpoints: ${c.endpoints.join(", ")}`}${source(c)}`)),
    "",
    "## Entry points",
    "",
    ...bullets(s.entryPoints.map((e) => `- **${e.actor}**: ${e.description.trim()}${e.routes.length === 0 ? "" : ` Routes: ${e.routes.join(", ")}`}${source(e)}`)),
    "",
    "## Entities",
    "",
    ...bullets(s.entities.map((e) => `- **${e.name}**: ${e.description.trim()}${source(e)}`)),
    "",
    "## Limitations",
    "",
    ...bullets(s.limitations.map((l) => `- ${l.trim()}`)),
    "",
  ].join("\n");
}

const sectionBody = (text: string, heading: string): string => new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(text)?.[1] ?? "";
const countBullets = (text: string, heading: string): number => sectionBody(text, heading).split("\n").filter((l) => l.startsWith("- ") && l !== "- none").length;

/** The sizes of a rendered scheme, for state and status. */
export function schemeCounts(text: string): { parts: number; connections: number; entryPoints: number; entities: number } {
  return { parts: countBullets(text, "Parts"), connections: countBullets(text, "Connections"), entryPoints: countBullets(text, "Entry points"), entities: countBullets(text, "Entities") };
}

export interface ReviewRecord {
  verdict: ReviewVerdict;
  rounds: number;
  needsHuman: boolean;
  history: { round: number; verdict: ReviewVerdict }[];
}

const firstLine = (s: string) => s.split("\n")[0]?.trim() ?? "";

/** `knowledge/review.md`: the last verdict, its feedback and evidence, and one line per round. */
export function renderReview(r: ReviewRecord, stamp: string): string {
  return [
    "# Knowledge review",
    stamp,
    "",
    `- verdict: ${r.verdict.verdict}`,
    `- rounds: ${r.rounds}`,
    `- needs human: ${r.needsHuman ? "yes" : "no"}`,
    "",
    "## Feedback",
    "",
    r.verdict.feedback.trim() || "none",
    "",
    "## Evidence",
    "",
    r.verdict.evidence.trim() || "none",
    "",
    "## Rounds",
    "",
    ...bullets(r.history.map((h) => `- round ${h.round}: ${h.verdict.verdict} — ${firstLine(h.verdict.verdict === "approve" ? h.verdict.evidence : h.verdict.feedback) || "no detail"}`)),
    "",
  ].join("\n");
}

export interface SchemeOutline {
  parts: { name: string; kind: string; responsibilities: string; citations: string[] }[];
  connections: { from: string; to: string; how: string; endpoints: string[]; citations: string[] }[];
}

/** `text (source: a; b)` → `[text, ["a", "b"]]`: the sources `renderScheme` appends to a statement. */
function unsourced(line: string): [string, string[]] {
  const at = line.lastIndexOf(" (source: ");
  if (at < 0) return [line, []];
  return [line.slice(0, at), line.slice(at + " (source: ".length).replace(/\)$/, "").split(";").map((s) => s.trim()).filter((s) => s !== "")];
}

/** The parts and connections of a scheme.md `renderScheme` wrote: what the coverage tree groups features by and README.md draws. */
export function parseSchemeOutline(text: string): SchemeOutline {
  const rows = (heading: string) => sectionBody(text, heading).split("\n").filter((l) => l.startsWith("- ") && l !== "- none");
  const parts: SchemeOutline["parts"] = [];
  for (const line of rows("Parts")) {
    const [head, sources] = unsourced(line);
    const m = /^- \*\*(.+?)\*\* \((\w+)\): /.exec(head);
    if (m !== null) parts.push({ name: m[1] as string, kind: m[2] as string, responsibilities: head.slice(m[0].length), citations: sources });
  }
  const connections: SchemeOutline["connections"] = [];
  for (const line of rows("Connections")) {
    const [head, sources] = unsourced(line);
    const m = /^- (.+?) → (.+?): ([\s\S]*)$/.exec(head);
    if (m === null) continue;
    const rest = m[3] as string;
    const at = rest.lastIndexOf(" Endpoints: ");
    const endpoints = at < 0 ? [] : rest.slice(at + " Endpoints: ".length).split(",").map((e) => e.trim()).filter((e) => e !== "");
    connections.push({ from: m[1] as string, to: m[2] as string, how: at < 0 ? rest : rest.slice(0, at), endpoints, citations: sources });
  }
  return { parts, connections };
}

/** The entry points, entities and limitations of a scheme.md `renderScheme` wrote: what the scheme page shows beside the parts. */
/** `- **name**: rest (source: …)` → its name, the rest and the sources; undefined for any other line. */
function namedRow(line: string): { name: string; rest: string; citations: string[] } | undefined {
  const [head, sources] = unsourced(line);
  const m = /^- \*\*(.+?)\*\*: ([\s\S]*)$/.exec(head);
  return m === null ? undefined : { name: m[1] as string, rest: m[2] as string, citations: sources };
}

export function parseSchemeDetails(text: string): { entryPoints: SchemeEntryPoint[]; entities: SchemeEntity[]; limitations: string[] } {
  const rows = (heading: string) => sectionBody(text, heading).split("\n").filter((l) => l.startsWith("- ") && l !== "- none");
  const entryPoints: SchemeEntryPoint[] = [];
  for (const row of rows("Entry points").map(namedRow)) {
    if (row === undefined) continue;
    const at = row.rest.lastIndexOf(" Routes: ");
    entryPoints.push({ actor: row.name, description: (at < 0 ? row.rest : row.rest.slice(0, at)).trim(), routes: at < 0 ? [] : row.rest.slice(at + " Routes: ".length).split(",").map((r) => r.trim()).filter((r) => r !== ""), citations: row.citations });
  }
  const entities: SchemeEntity[] = [];
  for (const row of rows("Entities").map(namedRow)) if (row !== undefined) entities.push({ name: row.name, description: row.rest.trim(), citations: row.citations });
  return { entryPoints, entities, limitations: rows("Limitations").map((l) => l.slice(2).trim()) };
}

/** The Overview of a scheme.md `renderScheme` wrote, its `(source: …)` groups removed: what README.md shows. */
export function schemeOverview(text: string): string {
  return sectionBody(text, "Overview").replace(SOURCE_SUFFIX, "").trim();
}
