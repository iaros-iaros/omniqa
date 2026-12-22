import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { tierOf, type Environment } from "./product.ts";
import type { JsonSchema } from "./schema.ts";
import { writeWhole } from "./state.ts";

/** e2e: an agentic browser or device test; api: a deterministic request test. */
export type CaseType = "e2e" | "api";
export type Priority = "P0" | "P1" | "P2";
export type Tier = Environment["tier"];
/** written: the writer wrote and the reviewer approved its test; skipped: unchecked on the plan review page; needs-human: the reviewer never approved it (its test is a test.fixme), or the writer ended without a test (no file). */
export type CaseStatus = "planned" | "written" | "skipped" | "needs-human";
export const CASE_TYPES: CaseType[] = ["e2e", "api"];
export const PRIORITIES: Priority[] = ["P0", "P1", "P2"];
export const TIERS: Tier[] = ["dev", "prod"];
export const CASE_STATUSES: CaseStatus[] = ["planned", "written", "skipped", "needs-human"];

export interface PlanCase {
  /** `<suite slug>-<n>` */
  id: string;
  title: string;
  type: CaseType;
  priority: Priority;
  /**
   * The tier the case runs on, as a list of one. ponytail: the list is the file's from before a case ran on one tier, and a
   * plan of that time may still name two (checkPlan says so, omniqa write refuses the case); a `tier` field once no such plan is read.
   */
  tiers: Tier[];
  /** The case's tag, which is its group (`@auth`): what its test is written with. A list, since a row of an older plan, or one a hand wrote, may carry several: the first is its group. Absent: none. */
  tags?: string[];
  /** The devices the test of an e2e case runs on, by the names of omniqa.config.ts's projects (`desktop`, `mobile`): what its test is marked with (`*desktop`). Absent: no mark, and its test runs on every device; an api case has none. */
  devices?: string[];
  /** A mutating case may only run on a production tier whose environment allows mutations. */
  mutating: boolean;
  /** Account role, data; empty when none. */
  preconditions: string;
  /** Knowledge sections the case depends on: `crawl/cart.md › Forms`, `repos/web/map.md › Routes`. */
  knowledge: string[];
  /** Routes the case depends on: `/cart`, `/orders/{id}`. */
  routes: string[];
  status: CaseStatus;
  /** written or needs-human: the test file relative to the project, e.g. `tests/home.e2e.ts`; the test is titled `<id>: <title>`. */
  file?: string;
}

export interface PlanSuite {
  slug: string;
  title: string;
  tiers: Tier[];
  cases: PlanCase[];
}

export interface Plan {
  product: string;
  /** YYYY-MM-DD */
  date: string;
  productCommit?: string;
  knowledgeCommit?: string;
  suites: PlanSuite[];
}

/** What a case of the planner's is before it has an id: one tier, and one tag (`draftProblems`) as the list a row holds. */
export type DraftCase = Omit<PlanCase, "id" | "status" | "tiers" | "file" | "tags" | "devices"> & { tier: Tier; tags: string[] };

/** What the planner's `write_plan` tool takes: ids and statuses are assigned by `buildPlan`, and a suite's tiers are its cases'. */
export interface PlanDraft {
  suites: { slug: string; title: string; cases: DraftCase[] }[];
  /**
   * What the plan leaves out although the product has it or the user asked for it, a line each: what it is, why no test can do
   * it here, what would allow it. For the user: state.json keeps the lines (`plan.leftOut`), tests/plan.md does not carry them.
   */
  leftOut?: string[];
}

/** A draft says this many things it left out at most: a list to read at a glance, not a second plan. */
export const MAX_LEFT_OUT = 8;

export interface PlanContext {
  scope: { api: boolean };
  environments: Record<string, { tier: Tier; mutations: boolean }>;
  /** The environments an account exists on, for the accounts that name them: a case signs in as one on a tier that has it. */
  accounts?: Record<string, string[]>;
}

export interface PlanSummary {
  suites: number;
  cases: number;
  byTier: Record<Tier, number>;
  byPriority: Record<Priority, number>;
  byType: Record<CaseType, number>;
  byStatus: Record<CaseStatus, number>;
}

/** `tests/plan.md` */
export const planPath = (testDir: string): string => join(testDir, "plan.md");

/** `tests/accepted-cases.yaml`: the cases that are taken as they are (the maintainer's name for the file). */
export const ACCEPTED_FILE = "accepted-cases.yaml";

/**
 * The accepted cases of a test directory: a case's id and the reason. What a case found is how the product is meant to
 * work (two accounts of one workspace read that workspace), and its owner says so here: OmniQA writes no test for it and
 * reports nothing of it. A file of its own, not a part of product.yaml, and for a case of any kind. No file: none.
 */
export async function readAccepted(testDir: string): Promise<Record<string, string>> {
  const text = await readFile(join(testDir, ACCEPTED_FILE), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (text === undefined) return {};
  const shape = `a case's id and the reason it is accepted (access-2: "The workspace is shared by design.")`;
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    throw new Error(`${ACCEPTED_FILE}: ${(err as Error).message.split("\n")[0]}; each line is ${shape}`, { cause: err });
  }
  if (doc === null || doc === undefined) return {};
  if (typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${ACCEPTED_FILE}: each line is ${shape}`);
  const accepted: Record<string, string> = {};
  for (const [id, reason] of Object.entries(doc)) {
    if (typeof reason !== "string" || reason.trim() === "") throw new Error(`${ACCEPTED_FILE}: ${id} has no reason; each line is ${shape}`);
    accepted[id] = reason.trim();
  }
  return accepted;
}

class PlanError extends Error {}

function fail(message: string): never {
  throw new PlanError(`plan.md: ${message}`);
}

/** A tag: `@` and lowercase letters, digits and dashes. */
export const TAG = /^@[a-z0-9][a-z0-9-]*$/;
const tagProblem = (tag: string): string => `the tag ${JSON.stringify(tag)} must be @ and lowercase letters, digits and dashes (@auth, @check-out)`;

/**
 * What a draft's cases break before they are a plan: a case of the planner's carries one tag, of the form. With more, the
 * tests that carry a tag and the tests of its group were not the same ones (half of a real plan's cases had two or three).
 */
export function draftProblems(draft: Pick<PlanDraft, "suites">): string[] {
  return draft.suites.flatMap((s) => s.cases.flatMap((c) => {
    const at = `case ${JSON.stringify(c.title)} of suite ${s.slug}`;
    const tags = c.tags ?? [];
    return [...(tags.length === 1 ? [] : [`${at} has ${tags.length === 0 ? "no tag" : `${tags.length} tags`}: give it one, the area of the product it belongs to most`]), ...tags.filter((t) => !TAG.test(t)).map((t) => `${at}: ${tagProblem(t)}`)];
  }));
}

const str = (description: string): JsonSchema => ({ type: "string", description });
const list = (items: JsonSchema, description: string): JsonSchema => ({ type: "array", items, description });

export const PLAN_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    suites: list({
      type: "object",
      properties: {
        slug: str("Lowercase letters, digits and dashes; the prefix of the suite's case ids"),
        title: str("What the suite covers, e.g. Search and browse the shop"),
        cases: list({
          type: "object",
          properties: {
            title: str("One sentence naming the actor, the action and the outcome, e.g. A guest opens a product from the search page and lands on its page"),
            type: { type: "string", enum: CASE_TYPES, description: "e2e: an agentic browser or device test; api: a deterministic request test (only when scope.api is on)" },
            priority: { type: "string", enum: PRIORITIES, description: "P0: a critical journey; P1: important; P2: nice to have" },
            tier: { type: "string", enum: TIERS, description: "The tier the case runs on, dev or prod. One: a journey wanted on both tiers is two cases, each planned from what that tier shows" },
            tags: list({ type: "string" }, "One tag, @ and a lowercase word (@auth, @checkout, @cart): the area of the product the case belongs to most, the same tag for the same area in every suite, kind and tier"),
            mutating: { type: "boolean", description: "true when the case changes product data (signs up, posts, buys); a mutating case cannot run on a read-only production tier" },
            preconditions: str("Account role and data the case needs, e.g. account free (member); empty when none"),
            knowledge: list({ type: "string" }, "Knowledge sections the case depends on, as search_knowledge names them: crawl/cart.md › Forms, repos/web/map.md › Routes"),
            routes: list({ type: "string" }, "Routes the case depends on, from list_routes: /cart, /orders/{id}"),
          },
          required: ["title", "type", "priority", "tier", "tags", "mutating", "preconditions", "knowledge", "routes"],
          additionalProperties: false,
        }, "The suite's cases, critical journeys first"),
      },
      required: ["slug", "title", "cases"],
      additionalProperties: false,
    }, "The suites, critical journeys first"),
    leftOut: list({ type: "string" }, `At most ${MAX_LEFT_OUT} lines, none when the plan leaves nothing out: each names one thing the plan does not cover although the product has it or the user asked for it, why no test can do it here, and what would allow it (an account in .omniqa/test-accounts.yaml, a switch of .omniqa/product.yaml, an environment)`),
  },
  required: ["suites"],
  additionalProperties: false,
};

const NONE = /^(none|-|)$/i;
const clean = (s: string): string => s.trim().replace(/^\*\*(.*)\*\*$/, "$1").replace(/^`(.*)`$/, "$1").trim();
const text = (s: string): string => (NONE.test(clean(s)) ? "" : clean(s));
const items = (values: string[]): string[] => values.map(clean).filter((x) => !NONE.test(x));

/** What a draft says it left out: each entry on one line, an empty one dropped, the first MAX_LEFT_OUT kept. */
export const leftOutLines = (draft: Pick<PlanDraft, "leftOut">): string[] => (draft.leftOut ?? []).map(oneLine).filter((line) => line !== "").slice(0, MAX_LEFT_OUT);

/** Ids `<slug>-<n>` and status `planned`; `none` preconditions and empty references dropped. `devices` are what every e2e case runs on (the planner knows no device); none given, no case names one. */
export function buildPlan(draft: PlanDraft, header: Omit<Plan, "suites">, devices: string[] = []): Plan {
  const plan: Plan = { product: header.product, date: header.date, suites: [] };
  if (header.productCommit !== undefined) plan.productCommit = header.productCommit;
  if (header.knowledgeCommit !== undefined) plan.knowledgeCommit = header.knowledgeCommit;
  plan.suites = draft.suites.map((s) => ({
    slug: s.slug.trim(),
    title: oneLine(s.title),
    tiers: TIERS.filter((t) => s.cases.some((c) => c.tier === t)),
    cases: s.cases.map((c, i): PlanCase => {
      const tags = [...new Set((c.tags ?? []).map((t) => t.trim()))];
      return { id: `${s.slug.trim()}-${i + 1}`, title: c.title.trim(), type: c.type, priority: c.priority, tiers: [c.tier], ...(tags.length === 0 ? {} : { tags }), ...(c.type !== "e2e" || devices.length === 0 ? {} : { devices: [...devices] }), mutating: c.mutating, preconditions: text(c.preconditions), knowledge: items(c.knowledge), routes: items(c.routes), status: "planned" };
    }),
  }));
  return plan;
}

const COLUMNS = ["id", "title", "type", "priority", "tiers", "tags", "devices", "mutates", "preconditions", "knowledge", "routes", "status", "file"] as const;
type Column = (typeof COLUMNS)[number];
/** Header names a hand edit may use, lowercased. */
const ALIASES: Record<string, Column> = { id: "id", title: "title", case: "title", type: "type", kind: "type", priority: "priority", prio: "priority", tiers: "tiers", tier: "tiers", tags: "tags", tag: "tags", devices: "devices", device: "devices", mutates: "mutates", mutating: "mutates", mode: "mutates", preconditions: "preconditions", precondition: "preconditions", knowledge: "knowledge", sections: "knowledge", "knowledge sections": "knowledge", routes: "routes", route: "routes", status: "status", file: "file", "test file": "file", test: "file" };
const INTRO = "Suites run on the environments of the tiers they name; a prod case must be read-only unless the environment allows mutations. Each case names the knowledge sections and routes it depends on, so a product change can be mapped to the tests it touches. Edit by hand freely: `omniqa plan` rewrites the file and `omniqa status` reads it.";

/** A title as a line of the file: a line break in a planner's text would start a line of its own, read back as a row or a heading. */
const oneLine = (s: string): string => s.replace(/\s*[\r\n]\s*/g, " ").trim();
const cell = (s: string): string => s.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|").trim() || "none";
/** A cell of a column the plan does not know, as the hand wrote it: empty stays empty. */
const own = (s: string): string => s.replace(/\|/g, "\\|");

/**
 * What a hand added to a plan file and the plan does not hold: the lines above the suites, a suite's lines outside its
 * table, its columns of the hand's own (a row's cells by the case's id, or its title where the row had none yet), and the
 * sections that are no suite. The file says "Edit by hand freely", and a rewrite renders the plan alone.
 */
interface Kept {
  top: string[];
  suites: Map<string, { notes: string[]; columns: string[]; cells: Map<string, string[]> }>;
  sections: string[][];
}

/** One table per suite, so humans can edit it; `parsePlan` reads it back. `kept` is what the file it replaces held besides the plan (`keptOf`). */
export function renderPlan(plan: Plan, kept?: Kept): string {
  const lines = [`# Test plan: ${oneLine(plan.product)}`, "", `- product: ${oneLine(plan.product)}`, `- date: ${oneLine(plan.date)}`];
  if (plan.productCommit !== undefined) lines.push(`- product commit: ${oneLine(plan.productCommit)}`);
  if (plan.knowledgeCommit !== undefined) lines.push(`- knowledge commit: ${oneLine(plan.knowledgeCommit)}`);
  lines.push("", INTRO, "");
  if (kept !== undefined && kept.top.length > 0) lines.push(...kept.top, "");
  for (const s of plan.suites) {
    const k = kept?.suites.get(s.slug);
    const columns = k?.columns ?? [];
    lines.push(`## ${oneLine(s.slug)} — ${oneLine(s.title)}`, "", `Tiers: ${s.tiers.join(", ")}`, "", `| ${[...COLUMNS, ...columns.map(own)].join(" | ")} |`, `|${[...COLUMNS, ...columns].map(() => "---").join("|")}|`);
    for (const c of s.cases) {
      const theirs = k?.cells.get(c.id) ?? k?.cells.get(c.title);
      lines.push(`| ${[...[c.id, c.title, c.type, c.priority, c.tiers.join(", "), (c.tags ?? []).join(" "), (c.devices ?? []).join(", "), c.mutating ? "mutating" : "read-only", c.preconditions, c.knowledge.join("; "), c.routes.join(", "), c.status, c.file ?? ""].map(cell), ...columns.map((_, i) => own(theirs?.[i] ?? ""))].join(" | ")} |`);
    }
    lines.push("");
    if (k !== undefined && k.notes.length > 0) lines.push(...k.notes, "");
  }
  for (const section of kept?.sections ?? []) lines.push(...section, "");
  return lines.join("\n");
}

/** `| a | b \| c |` → ["a", "b | c"]: the outer empties of a piped row dropped, escaped pipes kept. */
export function splitCells(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && line[i + 1] === "|") {
      current += "|";
      i++;
    } else if (ch === "|") {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  if (cells.length > 0 && cells[0]!.trim() === "") cells.shift();
  if (cells.length > 0 && cells.at(-1)!.trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

const isAlignment = (cells: string[]): boolean => cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
const slugify = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "suite";
const splitList = (s: string, separator: RegExp): string[] => items(s.split(separator));

function parseSuite(heading: string, body: string[], seenIds: Set<string>): PlanSuite | undefined {
  const m = /^([a-z0-9][a-z0-9-]*)\s*(?:—|–|:|-)\s+(.+)$/.exec(heading);
  const slug = m === null ? slugify(heading) : (m[1] as string);
  const title = m === null ? heading.trim() : (m[2] as string).trim();
  const rows = body.filter((l) => l.trim().startsWith("|")).map(splitCells);
  if (rows.length === 0) return undefined;
  const header = rows[0]!.map((h) => ALIASES[clean(h).toLowerCase()]);
  if (!header.includes("title")) return undefined;
  const where = `suite "${slug}"`;
  const column = (cells: string[], name: Column): string => cells[header.indexOf(name)] ?? "";
  const tiersLine = body.map((l) => /^\s*tiers\s*:\s*(.*)$/i.exec(l)).find((x) => x !== null);
  const declared = tiersLine === undefined ? undefined : parseTiers(tiersLine[1] as string, `${where}: Tiers`);
  const cases: PlanCase[] = [];
  // A row of the security kind, which an older OmniQA planned: the plan loads without it, and without a suite of nothing else.
  const read = rows.slice(1).filter((r) => !isAlignment(r));
  const kept = read.filter((cells) => clean(column(cells, "type")).toLowerCase() !== "security");
  if (kept.length === 0 && read.length > 0) return undefined;
  for (const cells of kept) {
    const n = cases.length + 1;
    const at = `${where}, row ${n}`;
    // A row without an id gets one once every row of the plan is read (parsePlan): the suite's next free number.
    const id = clean(column(cells, "id"));
    if (id !== "" && seenIds.has(id)) fail(`${at}: duplicate id ${JSON.stringify(id)}`);
    if (id !== "") seenIds.add(id);
    const caseTitle = clean(column(cells, "title"));
    if (caseTitle === "") fail(`${at}: title is required`);
    const type = (clean(column(cells, "type")).toLowerCase() || "e2e") as CaseType;
    if (!CASE_TYPES.includes(type)) fail(`${at}: type must be one of ${CASE_TYPES.join(", ")}`);
    const priority = clean(column(cells, "priority")).toUpperCase() as Priority;
    if (!PRIORITIES.includes(priority)) fail(`${at}: priority must be one of ${PRIORITIES.join(", ")}`);
    const mutates = clean(column(cells, "mutates")).toLowerCase();
    let mutating: boolean;
    if (/^(read-?only|read only|no|n|false|none)$/.test(mutates)) mutating = false;
    else if (/^(mutating|mutates|yes|y|true|writes?|)$/.test(mutates)) mutating = true;
    else fail(`${at}: mutates must be read-only or mutating`);
    const status = (clean(column(cells, "status")).toLowerCase() || "planned") as CaseStatus;
    if (!CASE_STATUSES.includes(status)) fail(`${at}: status must be one of ${CASE_STATUSES.join(", ")}`);
    const file = text(column(cells, "file"));
    const tags = splitList(column(cells, "tags"), /[,;\s]+/);
    for (const t of tags) if (!TAG.test(t)) fail(`${at}: ${tagProblem(t)}`);
    // A device is a project's name, which may be two words: a comma or a semicolon parts them.
    const devices = splitList(column(cells, "devices"), /[,;]+/);
    if (devices.length > 0 && type !== "e2e") fail(`${at}: ${NO_DEVICE}`);
    cases.push({
      id,
      title: caseTitle,
      type,
      priority,
      tiers: parseTiers(column(cells, "tiers"), at),
      ...(tags.length === 0 ? {} : { tags }),
      ...(devices.length === 0 ? {} : { devices }),
      mutating,
      preconditions: text(column(cells, "preconditions")),
      knowledge: splitList(column(cells, "knowledge"), /;/),
      routes: splitList(column(cells, "routes"), /[;,\s]+/),
      status,
      ...(file === "" ? {} : { file }),
    });
  }
  const suiteTiers = declared ?? TIERS.filter((t) => cases.some((c) => c.tiers.includes(t)));
  // A row that names no tier runs on the suite's first one: a case runs on one tier, dev where nothing says otherwise.
  for (const c of cases) if (c.tiers.length === 0) c.tiers = [suiteTiers[0] ?? "dev"];
  return { slug, title, tiers: suiteTiers.length === 0 ? ["dev"] : suiteTiers, cases };
}

function parseTiers(s: string, at: string): Tier[] {
  const found = splitList(s.toLowerCase(), /[,;/\s]+/).map((word) => tierOf(word) ?? fail(`${at}: tiers must be ${TIERS.join(" or ")}`));
  return TIERS.filter((t) => found.includes(t));
}

/** Lines without the blank ones around them, and one blank line where there were several. */
const tidy = (lines: string[]): string[] => {
  const out = lines.filter((l, i) => l.trim() !== "" || (lines[i - 1] ?? "").trim() !== "");
  while (out.length > 0 && (out[0] as string).trim() === "") out.shift();
  while (out.length > 0 && (out.at(-1) as string).trim() === "") out.pop();
  return out;
};
const isRow = (line: string): boolean => line.trim().startsWith("|");

/** What a plan file holds besides its plan, split as `parsePlan` splits it; any text is taken, a plan or not. */
export function keptOf(source: string): Kept {
  const kept: Kept = { top: [], suites: new Map(), sections: [] };
  let heading: string | undefined;
  let body: string[] = [];
  let fenced = false;
  const flush = (): void => {
    if (heading === undefined) {
      // The title, the header's fields and the intro are the plan's own, written anew each time.
      kept.top = tidy(body.filter((l) => !/^#\s+Test plan:/i.test(l) && !/^[-*]\s*(product|date|product commit|knowledge commit)\s*:/i.test(l) && !l.startsWith(INTRO.slice(0, 40))));
      return;
    }
    const rows = body.filter(isRow).map(splitCells);
    const header = (rows[0] ?? []).map((h) => ALIASES[clean(h).toLowerCase()]);
    if (!header.includes("title")) {
      kept.sections.push([`## ${heading}`, "", ...tidy(body)]);
      return;
    }
    const slug = /^([a-z0-9][a-z0-9-]*)\s*(?:—|–|:|-)\s+(.+)$/.exec(heading)?.[1] ?? slugify(heading);
    const theirs = header.flatMap((name, i) => (name === undefined ? [i] : []));
    const cells = new Map<string, string[]>();
    for (const row of rows.slice(1).filter((r) => !isAlignment(r))) {
      const key = clean(row[header.indexOf("id")] ?? "") || clean(row[header.indexOf("title")] ?? "");
      if (theirs.some((i) => (row[i] ?? "") !== "")) cells.set(key, theirs.map((i) => row[i] ?? ""));
    }
    kept.suites.set(slug, { notes: tidy(body.filter((l) => !isRow(l) && !/^\s*tiers\s*:/i.test(l))), columns: theirs.map((i) => (rows[0] as string[])[i] as string), cells });
  };
  for (const line of source.split(/\r?\n/)) {
    if (line.startsWith("```")) fenced = !fenced;
    const h = fenced ? null : /^##\s+(.+?)\s*$/.exec(line);
    if (h === null) body.push(line);
    else {
      flush();
      heading = h[1] as string;
      body = [];
    }
  }
  flush();
  return kept;
}

/**
 * Read a plan file, hand edits included: columns by header name, bold and backticks ignored, sections without a table skipped.
 * A row without an id takes its suite's next free number, after every `<slug>-<n>` the file holds in whichever suite: the ids
 * of a suite are no longer its rows counted once a re-plan kept them, and a case that moved kept its id.
 */
export function parsePlan(source: string): Plan {
  const lines = source.split(/\r?\n/);
  const title = lines.map((l) => /^#\s+Test plan:\s*(.*)$/i.exec(l)).find((m) => m !== null)?.[1]?.trim();
  const field = (name: string): string | undefined => lines.map((l) => new RegExp(`^[-*]\\s*${name}\\s*:\\s*(.*)$`, "i").exec(l)).find((m) => m !== null)?.[1]?.trim();
  const product = field("product") || title;
  if (product === undefined || product === "") fail('no "# Test plan: <product>" title');
  const plan: Plan = { product, date: field("date") ?? "", suites: [] };
  const productCommit = field("product commit");
  const knowledgeCommit = field("knowledge commit");
  if (productCommit !== undefined && productCommit !== "") plan.productCommit = productCommit;
  if (knowledgeCommit !== undefined && knowledgeCommit !== "") plan.knowledgeCommit = knowledgeCommit;
  const seenIds = new Set<string>();
  let heading: string | undefined;
  let body: string[] = [];
  let fenced = false;
  const flush = () => {
    if (heading === undefined) return;
    const suite = parseSuite(heading, body, seenIds);
    if (suite !== undefined) plan.suites.push(suite);
  };
  for (const line of lines) {
    if (line.startsWith("```")) fenced = !fenced;
    const h = fenced ? null : /^##\s+(.+?)\s*$/.exec(line);
    if (h !== null) {
      flush();
      heading = h[1] as string;
      body = [];
    } else {
      body.push(line);
    }
  }
  flush();
  const next = caseNumbering([...seenIds]);
  for (const suite of plan.suites) for (const c of suite.cases) if (c.id === "") c.id = next(suite.slug);
  return plan;
}

const SLUG = /^[a-z0-9][a-z0-9-]*$/;

/** The structural rules a plan must meet before it is written; each problem names the suite or case. */
export function checkPlan(plan: Plan, ctx: PlanContext): string[] {
  const problems: string[] = [];
  if (plan.suites.length === 0) problems.push("the plan has no suites");
  const environments = Object.values(ctx.environments);
  const tiersPresent = new Set(environments.map((e) => e.tier));
  const productionWritable = environments.some((e) => e.tier === "prod" && e.mutations);
  const seen = new Set<string>();
  for (const s of plan.suites) {
    if (!SLUG.test(s.slug)) problems.push(`suite ${JSON.stringify(s.slug)}: slug must be lowercase letters, digits and dashes`);
    if (seen.has(s.slug)) problems.push(`suite ${JSON.stringify(s.slug)} appears twice`);
    seen.add(s.slug);
    for (const c of s.cases) {
      if (c.status === "skipped") continue;
      if (c.tiers.length > 1) problems.push(`case ${c.id} names two tiers: a case runs on one, and a journey wanted on both is two cases`);
      for (const t of c.tiers) if (!s.tiers.includes(t)) problems.push(`case ${c.id}: tier ${t} is not among the suite's tiers (${s.tiers.join(", ")})`);
      for (const t of c.tiers) if (!tiersPresent.has(t)) problems.push(`case ${c.id}: no environment has tier ${t}`);
      if (c.type === "api" && !ctx.scope.api) problems.push(`case ${c.id} is an api case but scope.api is off in omniqa.config.ts`);
      if (c.mutating && c.tiers.includes("prod") && !productionWritable) problems.push(`case ${c.id} mutates on the production tier, whose environments are read-only (mutations: false); mark it read-only or drop prod from its tiers`);
      const account = caseAccount(c.preconditions);
      const on = account === undefined ? undefined : ctx.accounts?.[account];
      for (const t of c.tiers) if (on !== undefined && !Object.entries(ctx.environments).some(([name, e]) => e.tier === t && on.includes(name))) problems.push(`case ${c.id} signs in as ${account}, which is on ${on.join(", ")} only: no environment of the ${t} tier has it; plan it on a tier that has it, or with another account`);
      if (c.knowledge.length === 0 && c.routes.length === 0) problems.push(`case ${c.id} names no knowledge section or route`);
    }
  }
  return problems;
}

/** The account a case's preconditions sign in as (`account free (member)`). */
export const caseAccount = (preconditions: string): string | undefined => /account (\w+)/.exec(preconditions)?.[1];

const zero = <K extends string>(keys: K[]): Record<K, number> => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

export function summarizePlan(plan: Plan): PlanSummary {
  const s: PlanSummary = { suites: plan.suites.length, cases: 0, byTier: zero(TIERS), byPriority: zero(PRIORITIES), byType: zero(CASE_TYPES), byStatus: zero(CASE_STATUSES) };
  for (const c of plan.suites.flatMap((x) => x.cases)) {
    s.cases++;
    for (const t of c.tiers) s.byTier[t]++;
    s.byPriority[c.priority]++;
    s.byType[c.type]++;
    s.byStatus[c.status]++;
  }
  return s;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const counts = (r: Record<string, number>) => Object.entries(r).map(([k, n]) => `${k} ${n}`).join(", ");

/** `2 suites, 3 cases (dev 3, production 1; P0 1, P1 1, P2 1; e2e 2, api 1); 1 of 3 written, 1 skipped, 1 needs a human` (the two tails only when non-zero) */
export function renderPlanSummary(plan: Plan): string {
  const s = summarizePlan(plan);
  const human = s.byStatus["needs-human"];
  const tails = [...(s.byStatus.skipped === 0 ? [] : [`${s.byStatus.skipped} skipped`]), ...(human === 0 ? [] : [`${human} need${human === 1 ? "s" : ""} a human`])];
  return `${plural(s.suites, "suite")}, ${plural(s.cases, "case")} (${counts(s.byTier)}; ${counts(s.byPriority)}; ${counts(s.byType)}); ${s.byStatus.written} of ${s.cases} written${tails.map((t) => `, ${t}`).join("")}`;
}

/** The test title of a case, as the writer writes it and `--grep` finds it. */
export const testTitle = (c: PlanCase): string => `${c.id}: ${c.title}`;

/** The tier a case runs on. */
export const caseTier = (c: Pick<PlanCase, "tiers">): Tier => c.tiers[0] ?? "dev";

/** A device's mark on a test, `*desktop`: the sign is the marks' own, so a mark is never read as a tag (`@auth`). */
export const deviceMark = (device: string): string => `*${device}`;
/** The devices a test's tag list marks (`["@auth", "*desktop"]`: desktop); undefined where it carries no mark: such a test runs on every device. */
export function markedDevices(said: string[]): string[] | undefined {
  const devices = said.filter((t) => t.startsWith("*")).map((t) => t.slice(1));
  return devices.length === 0 ? undefined : devices;
}

/** The group of the tests that carry no tag: hand-written ones, since a planned case always has one. */
export const UNTAGGED = "untagged";
/**
 * The group of a test, from its tag list (a describe block's tags first): its first tag, which is where the plan's page and the
 * coverage's page show it, and the one job of a CI run that takes it. A device's mark is no tag.
 */
export const testGroup = (said: string[]): string => said.find((t) => !t.startsWith("*")) ?? UNTAGGED;

/**
 * The options of a case's `test()` as its file is written: `{ tag: ["@auth", "*desktop"] }, `, its row's tags and then a mark
 * for each device of its row, and nothing where the row has neither. A tag is a group of the user's tests: none says a kind
 * or a tier. A mark says a device the test runs on.
 */
export function tagOption(c: Pick<PlanCase, "tags" | "devices">): string {
  const said = [...(c.tags ?? []), ...(c.devices ?? []).map(deviceMark)];
  return said.length === 0 ? "" : `{ tag: [${said.map((t) => JSON.stringify(t)).join(", ")}] }, `;
}

/** A test file by its suffix: `*.e2e.ts`, `*.api.ts`. */
export const SPEC_FILE = /\.(e2e|api)\.ts$/;
/** The kind a test file's suffix says. */
export const fileKind = (file: string): CaseType | undefined => SPEC_FILE.exec(file)?.[1] as CaseType | undefined;

/** `tests/dev/e2e/<slug>.e2e.ts`, `tests/prod/api/<slug>.api.ts`: where a suite's tests of one tier and kind are written, the kind's folder inside its tier's. */
export const suiteFile = (testDir: string, slug: string, type: CaseType, tier: Tier): string => join(testDir, tier, type, `${slug}.${type}.ts`);

/** The tier whose folder a path sits in (`tests/dev/…`, `tests/prod/…`, the folder itself too); undefined outside both: such a test is the user's own and runs on every environment. */
export function fileTier(testDir: string, path: string): Tier | undefined {
  const first = relative(testDir, path).split(/[\\/]/)[0];
  return TIERS.find((t) => t === first);
}

const KEPT: CaseStatus[] = ["written", "skipped", "needs-human"];
const titleKey = (title: string): string => title.trim().toLowerCase();

/** The ids `<slug>-<n>` still free, counted after every number `ids` hold, in whichever suite those cases sit: a number is handed out once. */
export function caseNumbering(ids: string[]): (slug: string) => string {
  const highest = new Map<string, number>();
  const taken = (id: string): void => {
    const m = /^(.*)-(\d+)$/.exec(id);
    if (m !== null) highest.set(m[1] as string, Math.max(highest.get(m[1] as string) ?? 0, Number(m[2])));
  };
  ids.forEach(taken);
  return (slug) => {
    const id = `${slug}-${(highest.get(slug) ?? 0) + 1}`;
    taken(id);
    return id;
  };
}

/**
 * A re-plan keeps what the writer and the user decided. A case whose title matches a previous case is that case: it keeps its
 * id and its title as it was spelled, which the title of its test carries, its file, and its status when it was written,
 * skipped or needs a human. It is looked for in its own suite first and then in any other, and one previous case is found
 * once. A case the previous plan did not have takes its suite's next free number, after every number a case of that plan
 * keeps or has a test under and after every id in `taken` (the ids the tests on disk carry), so it gets the id of no test
 * on disk. A skipped case
 * the planner dropped is appended to its suite (created from the previous one when the new plan has none) so a re-plan never
 * reintroduces it as planned.
 */
export function carryStatuses(plan: Plan, previous: Plan | undefined, taken: string[] = []): Plan {
  if (previous === undefined) return plan;
  // ponytail: exact title match (trimmed, case-insensitive); a rephrased case starts over as planned, under a new id.
  const left = previous.suites.flatMap((s) => s.cases.map((c) => ({ slug: s.slug, c })));
  const found = new Map<PlanCase, PlanCase>();
  for (const anySuite of [false, true]) {
    for (const s of plan.suites) {
      for (const c of s.cases) {
        const i = found.has(c) ? -1 : left.findIndex((old) => titleKey(old.c.title) === titleKey(c.title) && old.c.tiers.includes(caseTier(c)) && (anySuite || old.slug === s.slug));
        if (i >= 0) found.set(c, (left.splice(i, 1)[0] as { c: PlanCase }).c);
      }
    }
  }
  // A number stays taken while something may carry it: a case of the new plan, or a test on disk (`taken`, and a file the
  // previous plan names). A planned case the planner dropped never had a test and frees its number, so a plan the planner
  // rewrites whole before any test exists starts at 1 again.
  const free = new Set(left.filter((old) => old.c.status === "planned" && old.c.file === undefined).map((old) => old.c.id));
  const next = caseNumbering([...previous.suites.flatMap((s) => s.cases.map((c) => c.id)).filter((id) => !free.has(id)), ...taken]);
  const suites: PlanSuite[] = plan.suites.map((s) => ({ ...s, cases: s.cases.map((c) => {
    const old = found.get(c);
    if (old === undefined) return { ...c, id: next(s.slug) };
    // The devices as they were: the ones its user gave it, which a re-plan knows nothing of.
    const { devices: _every, ...again } = c;
    const kept = { ...again, id: old.id, title: old.title, ...(old.devices === undefined ? {} : { devices: old.devices }), ...(KEPT.includes(old.status) ? { status: old.status } : {}) };
    // The title as it was: a run finds the case's test by it, letter for letter.
    if (old.file === undefined) return kept;
    // Its test is written with the tags of its row: a re-plan that tagged it otherwise would name groups its file does not carry.
    const { tags: _planned, ...rest } = kept;
    return { ...rest, file: old.file, ...(old.tags === undefined ? {} : { tags: old.tags }) };
  }) }));
  for (const ps of previous.suites) {
    const dropped = ps.cases.filter((c) => c.status === "skipped" && left.some((old) => old.c === c));
    if (dropped.length === 0) continue;
    let suite = suites.find((s) => s.slug === ps.slug);
    if (suite === undefined) {
      suite = { slug: ps.slug, title: ps.title, tiers: [...ps.tiers], cases: [] };
      suites.push(suite);
    }
    // What is appended keeps its tier, and its suite's tiers take that tier in: a suite's tiers are its cases'.
    for (const c of dropped) suite.cases.push({ ...c });
    suite.tiers = TIERS.filter((t) => (suite as PlanSuite).cases.some((c) => c.tiers.includes(t)));
  }
  return { ...plan, suites };
}

/**
 * The plan review page's selection: an unchecked case becomes skipped, a checked skipped one is planned again, or written
 * where it has its test (a caller that knows the test is a test.fixme makes it needs-human); the input is
 * left alone. `shown` are the ids the page showed, where the plan is no longer the one it showed: a case that is not among
 * them is no part of the selection and stays as it is.
 */
export function applyReview(plan: Plan, unchecked: string[], shown?: Iterable<string>): { plan: Plan; skipped: string[]; restored: string[] } {
  const ids = new Set(plan.suites.flatMap((s) => s.cases.map((c) => c.id)));
  for (const id of unchecked) if (!ids.has(id)) throw new PlanError(`plan.md: unknown case id ${JSON.stringify(id)}`);
  const off = new Set(unchecked);
  const on = shown === undefined ? ids : new Set(shown);
  const skipped: string[] = [];
  const restored: string[] = [];
  const suites = plan.suites.map((s) => ({ ...s, cases: s.cases.map((c): PlanCase => {
    if (!on.has(c.id)) return { ...c };
    if (off.has(c.id)) {
      if (c.status !== "skipped") skipped.push(c.id);
      return { ...c, status: "skipped" };
    }
    if (c.status === "skipped") {
      restored.push(c.id);
      // A case that has its test was written before it was unticked: planned again, omniqa write would write it a second time.
      return { ...c, status: c.file === undefined ? "planned" : "written" };
    }
    return { ...c };
  }) }));
  return { plan: { ...plan, suites }, skipped, restored };
}

/**
 * The plan with tags renamed (`{ "@auth": "@login" }`) on every case that carries one; two tags given one name become one, and a
 * tag no case carries renames nothing. `changed` are the ids of the cases whose tags are no longer what they were; the input is left alone.
 */
export function renameTags(plan: Plan, renames: Record<string, string>): { plan: Plan; changed: string[] } {
  for (const to of Object.values(renames)) if (!TAG.test(to)) throw new PlanError(`plan.md: ${tagProblem(to)}`);
  const changed: string[] = [];
  const suites = plan.suites.map((s) => ({ ...s, cases: s.cases.map((c): PlanCase => {
    if (c.tags === undefined) return { ...c };
    const tags = [...new Set(c.tags.map((t) => renames[t] ?? t))];
    if (tags.join(" ") !== c.tags.join(" ")) changed.push(c.id);
    return { ...c, tags };
  }) }));
  return { plan: { ...plan, suites }, changed };
}

const NO_DEVICE = "an api case has no device";

/** The devices the plan's e2e cases run on, each once, in the order the plan first names them: what a case added to it runs on. */
export const planDevices = (plan: Plan): string[] => [...new Set(plan.suites.flatMap((s) => s.cases.flatMap((c) => c.devices ?? [])))];

/**
 * The plan with the devices of the cases `devices` names by their ids (`{ "auth-1": ["mobile"] }`), each once. `changed` are
 * the ids of the cases whose devices are no longer what they were; the input is left alone. A case runs on one device at
 * least, and an api case has none.
 */
export function setDevices(plan: Plan, devices: Record<string, string[]>): { plan: Plan; changed: string[] } {
  const cases = new Map(plan.suites.flatMap((s) => s.cases.map((c) => [c.id, c] as const)));
  for (const [id, said] of Object.entries(devices)) {
    const c = cases.get(id);
    if (c === undefined) throw new PlanError(`plan.md: unknown case id ${JSON.stringify(id)}`);
    if (c.type !== "e2e") throw new PlanError(`plan.md: case ${id} is an api case, and an api test has no device`);
    if (said.length === 0) throw new PlanError(`plan.md: case ${id} names no device: a case runs on one at least (skip the case to run it on none)`);
  }
  const changed: string[] = [];
  const suites = plan.suites.map((s) => ({ ...s, cases: s.cases.map((c): PlanCase => {
    if (!Object.hasOwn(devices, c.id)) return { ...c };
    const next = [...new Set(devices[c.id])];
    if (next.join("\n") !== (c.devices ?? []).join("\n")) changed.push(c.id);
    return { ...c, devices: next };
  }) }));
  return { plan: { ...plan, suites }, changed };
}

/** The knowledge marker of a case the user added before a planner round anchored it; the writer reads the suite's other cases instead. */
export const USER_ADDED = "user-added";

export interface CaseAddition {
  /** The suite slug; a new one creates the suite. */
  suite: string;
  title: string;
  /** Default e2e. */
  type?: CaseType;
  /** The one tier the case runs on, as a list of one. Default dev. */
  tiers?: Tier[];
  /** The user's own, several too where they typed several. Default: the tag every case of the suite carries. */
  tags?: string[];
  /** An e2e case's devices. Default: the ones the plan's e2e cases run on (`planDevices`). */
  devices?: string[];
  /** Default P1. */
  priority?: Priority;
  /** Becomes the precondition. */
  note?: string;
  /** The title of the suite when this addition creates it (default: the slug in words). */
  suiteTitle?: string;
  /** What a planning rule knows and a user does not: the case's anchors (default: `user-added` and no route) and whether it mutates (default: by its tiers). */
  knowledge?: string[];
  routes?: string[];
  mutating?: boolean;
}

const suiteTitle = (slug: string): string => slug.replace(/-/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/**
 * Append planned cases: ids continue the suite's numbering (after every `<slug>-<n>` the plan holds, in whichever suite, and after every id in `taken`, the ids the tests on disk carry), the note is the precondition, knowledge is `user-added` until a
 * planner round anchors it, routes empty; a case with the production tier is read-only, a dev-only one mutating (the writer may
 * click); the suite's tiers widen to the case's; an e2e case runs on the devices it names, else on the ones the plan's e2e cases run on.
 * A new slug creates the suite; a title the suite already has is refused. The input is left alone.
 */
export function addCases(plan: Plan, additions: CaseAddition[], taken: string[] = []): { plan: Plan; added: PlanCase[] } {
  const suites: PlanSuite[] = plan.suites.map((s) => ({ ...s, tiers: [...s.tiers], cases: s.cases.map((c) => ({ ...c })) }));
  const added: PlanCase[] = [];
  const next = caseNumbering([...suites.flatMap((s) => s.cases.map((c) => c.id)), ...taken]);
  const every = planDevices(plan);
  for (const a of additions) {
    const slug = a.suite.trim();
    if (!SLUG.test(slug)) throw new PlanError(`plan.md: suite slug ${JSON.stringify(slug)} must be lowercase letters, digits and dashes`);
    const title = a.title.trim();
    if (title === "") throw new PlanError("plan.md: a case needs a title");
    const caseTiers = TIERS.filter((t) => (a.tiers ?? ["dev"]).includes(t));
    if (caseTiers.length === 0) throw new PlanError(`plan.md: tiers must be ${TIERS.join(" or ")}`);
    if (caseTiers.length > 1) throw new PlanError(`plan.md: a case runs on one tier (${TIERS.join(" or ")}); a journey wanted on both is two cases`);
    for (const t of a.tags ?? []) if (!TAG.test(t)) throw new PlanError(`plan.md: ${tagProblem(t)}`);
    const type = a.type ?? "e2e";
    if (a.devices !== undefined && type !== "e2e") throw new PlanError(`plan.md: ${NO_DEVICE}`);
    if (a.devices?.length === 0) throw new PlanError("plan.md: a case runs on one device at least");
    const devices = type === "e2e" ? a.devices ?? every : [];
    let suite = suites.find((s) => s.slug === slug);
    if (suite === undefined) {
      suite = { slug, title: a.suiteTitle ?? suiteTitle(slug), tiers: [...caseTiers], cases: [] };
      suites.push(suite);
    }
    if (suite.cases.some((c) => titleKey(c.title) === titleKey(title) && c.tiers.includes(caseTiers[0] as Tier))) throw new PlanError(`plan.md: suite ${slug} already has a case titled ${JSON.stringify(title)} on the ${caseTiers[0]} tier`);
    // Without a tag of its own a case takes the one its whole suite carries: the first, where an older plan's cases share several.
    const others = suite.cases.filter((c) => c.status !== "skipped");
    const shared = others[0]?.tags?.find((t) => others.every((c) => (c.tags ?? []).includes(t)));
    const tags = a.tags ?? (shared === undefined ? [] : [shared]);
    const widened = suite.tiers;
    suite.tiers = TIERS.filter((t) => widened.includes(t) || caseTiers.includes(t));
    // ponytail: mutating follows the tiers (production read-only, dev may click); a --mutating flag is the upgrade if a read-only dev case matters.
    const c: PlanCase = { id: next(slug), title, type, priority: a.priority ?? "P1", tiers: caseTiers, ...(tags.length === 0 ? {} : { tags }), ...(devices.length === 0 ? {} : { devices: [...devices] }), mutating: a.mutating ?? !caseTiers.includes("prod"), preconditions: (a.note ?? "").trim(), knowledge: a.knowledge ?? [USER_ADDED], routes: a.routes ?? [], status: "planned" };
    suite.cases.push(c);
    added.push(c);
  }
  return { plan: { ...plan, suites }, added };
}

/** The plan at `file`, or undefined when there is none. */
export async function readPlan(file: string): Promise<Plan | undefined> {
  try {
    return parsePlan(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Write the plan over the file, with what a hand added to the file kept (`keptOf`). */
export async function writePlan(file: string, plan: Plan): Promise<void> {
  const before = await readFile(file, "utf8").catch(() => undefined);
  await writeWhole(file, renderPlan(plan, before === undefined ? undefined : keptOf(before)));
}
