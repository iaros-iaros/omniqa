import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { renderHits } from "./agent.ts";
import type { Models } from "./model.ts";
import type { Recording } from "./recording.ts";
import { slugify } from "./persist.ts";
import { productForModels } from "./product.ts";
import type { JsonSchema } from "./schema.ts";
import type { Search } from "./search.ts";

/** goto: a path; login: a product.yaml account name; do: an intent for agent.do; assert: a claim for agent.assert; steps: the name of a steps function a session ran, for agent.steps; loads: status < 400 and no console errors; opens: status < 400 only. */
export interface GeneratedStep {
  kind: "goto" | "login" | "do" | "assert" | "steps" | "loads" | "opens";
  value: string;
  /** assert: how long the claim may take to come true, in ms (the timeout agent.assert takes). */
  timeout?: number;
}

/** An assert as a test file has it, with its timeout where it has one: in ms, the thousands apart (`{ timeout: 180_000 }`). */
export const assertLine = (claim: string, timeout?: number): string => `await agent.assert(${JSON.stringify(claim)}${timeout === undefined ? "" : `, { timeout: ${String(timeout).replace(/\B(?=(\d{3})+$)/g, "_")} }`});`;

export interface GeneratedTest {
  /** Kebab-case path under the test directory without the extension, e.g. `smoke/flows`. */
  file: string;
  title: string;
  steps: GeneratedStep[];
}

/** What the writer model answers. The route checks (loads, opens) are never asked of the model. */
export const GENERATION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    tests: {
      type: "array",
      items: {
        type: "object",
        properties: {
          file: { type: "string", description: "A short kebab-case file name, one per feature" },
          title: { type: "string", description: "Unique; names the user outcome" },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["goto", "do", "assert"] },
                value: { type: "string", description: "goto: a path on the product; do: one plain-English instruction; assert: one claim about the visible page" },
              },
              required: ["kind", "value"],
              additionalProperties: false,
            },
          },
        },
        required: ["file", "title", "steps"],
        additionalProperties: false,
      },
    },
  },
  required: ["tests"],
  additionalProperties: false,
};

export const GENERATOR_SYSTEM = `You write end-to-end tests for a web product, as JSON. Each test has a file, a title and steps:
goto (value = a path on the product; always the first step), do (value = one plain-English instruction a test agent performs on the page: click, fill, choose, open; a short sequence at most), assert (value = one claim about the visible page the agent verifies by reading it).
Rules: the tests run as a guest who is not logged in. Never pay, subscribe, delete, log out, upload or send real messages; use obviously fake test data. Two to five steps after goto. Titles are unique and name the user outcome. Use only routes and elements the inventory or knowledge shows. file is a short kebab-case name per feature.`;

export interface CrawlPage {
  /** `/items/{n}` */
  route: string;
  /** A concrete path to open: the route, or the crawled url's path when the route has placeholders. */
  path: string;
  title: string;
  /** Account the page was crawled as, or guest. */
  as: string;
  /** The page file under the crawl directory, e.g. `categories__widgets.md`. */
  file: string;
  /** `link "About"`, `button "Pay" (disabled)` */
  elements: string[];
  forms: string[];
  consoleErrors: string[];
}

const section = (text: string, heading: string): string => new RegExp(`^### ${heading}\\n([\\s\\S]*?)(?=^### |(?![\\s\\S]))`, "m").exec(text)?.[1]?.trim() ?? "";

/** The page files of a crawl, in the order of its index.md. */
export async function readCrawl(crawlDir: string): Promise<CrawlPage[]> {
  const names = await readdir(crawlDir).catch(() => undefined);
  if (names === undefined) throw new Error(`no crawl at ${crawlDir}; run omniqa crawl first`);
  const pages: CrawlPage[] = [];
  for (const name of names.filter((n) => n.endsWith(".md") && n !== "index.md" && n !== "changed-pages.md")) {
    const text = await readFile(join(crawlDir, name), "utf8");
    const field = (key: string) => new RegExp(`^- ${key}: (.*)$`, "m").exec(text)?.[1]?.trim() ?? "";
    const route = field("route");
    if (route === "") continue;
    let path = route;
    if (route.includes("{")) {
      try {
        path = new URL(field("url")).pathname.replace(/\/+$/, "") || "/";
      } catch {
        path = route;
      }
    }
    const lines = (heading: string) => section(text, heading).split("\n").map((l) => l.trim()).filter((l) => l !== "" && l !== "none" && l !== "- none");
    pages.push({
      route,
      path,
      file: name,
      title: field("title"),
      as: / as (.+)$/.exec(field("crawled"))?.[1] ?? "guest",
      elements: lines("Elements").map((l) => {
        const m = /^e\d+ \| ([^|]+) \| ([^|]*)/.exec(l);
        return m === null ? l : `${(m[1] as string).trim()} ${JSON.stringify((m[2] as string).trim())}${/ \| disabled(?= \||$)/.test(l) ? " (disabled)" : ""}`;
      }),
      forms: lines("Forms").map((l) => l.replace(/^- /, "")),
      consoleErrors: lines("Console errors").map((l) => l.replace(/^- /, "")),
    });
  }
  const index = await readFile(join(crawlDir, "index.md"), "utf8").catch(() => "");
  const order = [...index.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1] as string);
  const rank = (route: string) => {
    const i = order.indexOf(route);
    return i === -1 ? order.length : i;
  };
  return pages.toSorted((a, b) => rank(a.route) - rank(b.route) || a.route.localeCompare(b.route));
}

/** One smoke test per distinct path: no console errors where the crawl saw none, an HTTP check only elsewhere. */
export function routeTests(pages: CrawlPage[]): GeneratedTest[] {
  const seen = new Set<string>();
  const tests: GeneratedTest[] = [];
  for (const p of pages) {
    if (seen.has(p.path)) continue;
    seen.add(p.path);
    const clean = p.consoleErrors.length === 0;
    tests.push({ file: "smoke/routes", title: clean ? `${p.path} loads without console errors` : `${p.path} loads`, steps: [{ kind: clean ? "loads" : "opens", value: p.path }] });
  }
  return tests;
}

const MAX_ELEMENTS = 40;

export function crawlPrompt(pages: CrawlPage[], maxTests: number): string {
  const as = pages[0]?.as ?? "guest";
  return [
    `Site inventory crawled as ${as} (${pages.length} pages):`,
    ...pages.flatMap((p) => [
      "",
      `### ${p.route} — ${p.title}`,
      `Forms: ${p.forms.join("; ") || "none"}`,
      `Elements: ${p.elements.slice(0, MAX_ELEMENTS).join(", ") || "none"}${p.elements.length > MAX_ELEMENTS ? `, … ${p.elements.length - MAX_ELEMENTS} more` : ""}`,
    ]),
    "",
    `Propose at most ${maxTests} tests: one per form a guest can submit with harmless fake data (not login, payment or anything that sends messages), and one flow test per major feature of the product (2 to 5 steps), using only the routes and elements above. The crawl was made as ${as}; the tests run as a guest who is not logged in, so prefer pages a guest can use.`,
  ].join("\n");
}

/** A markdown spec file for `omniqa generate --from-ticket`: a title, prose and acceptance criteria. */
export interface TicketSpec {
  key: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  /** Every url in the file. */
  links: string[];
}

export function ticketPrompt(ticket: TicketSpec, knowledge: string[]): string {
  return [
    `Ticket ${ticket.key}: ${ticket.title}`,
    "Description:",
    ticket.description || "none",
    "Acceptance criteria:",
    ...(ticket.acceptanceCriteria.length === 0 ? ["none given; derive them from the description"] : ticket.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`)),
    "Knowledge:",
    ...knowledge,
    `Write one test per acceptance criterion, in order, that proves it on the product; file is tickets/${slugify(ticket.key)}.`,
  ].join("\n");
}

export function scenarioPrompt(scenario: string, knowledge: string[]): string {
  return [`Scenario: ${scenario}`, "Knowledge:", ...knowledge, `Write one or two tests that prove the scenario on the product; file is generated/${slugify(scenario)}.`].join("\n");
}

/** The text of a `- `, `* ` or `1. ` list item, without a leading checkbox. */
const item = (line: string): string | undefined => /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.+)$/.exec(line)?.[1]?.trim();
const heading = (line: string): boolean => /^#{1,6}\s+/.test(line);

/** A markdown ticket: `# title`, prose, and acceptance criteria as the list under a heading naming them (else every list item). */
export function parseTicket(markdown: string, key: string): TicketSpec {
  const rest = markdown.replace(/\r\n/g, "\n").split("\n");
  let title = "";
  const h1 = rest.findIndex((l) => /^#\s+\S/.test(l));
  if (h1 >= 0) title = (rest.splice(h1, 1)[0] as string).replace(/^#\s+/, "").trim();
  else {
    const first = rest.findIndex((l) => l.trim() !== "");
    if (first >= 0) title = (rest.splice(first, 1)[0] as string).trim();
  }
  const acStart = rest.findIndex((l) => heading(l) && /acceptance|criteria/i.test(l));
  const criteria: string[] = [];
  const kept: string[] = [];
  let inCriteria = false;
  rest.forEach((line, i) => {
    if (i === acStart) {
      inCriteria = true;
      return;
    }
    const c = item(line);
    // The section is the list under the heading; the next heading or a paragraph ends it.
    if (inCriteria && (heading(line) || (c === undefined && line.trim() !== ""))) inCriteria = false;
    if (c !== undefined && (inCriteria || acStart === -1)) criteria.push(c);
    else if (!inCriteria) kept.push(line);
  });
  return {
    key,
    title,
    description: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    acceptanceCriteria: criteria,
    links: [...new Set(markdown.match(/https?:\/\/[^\s)>\]]+/g) ?? [])],
  };
}

export type GenerateFrom = { crawlDir: string } | { ticket: TicketSpec } | { scenario: string };

/** How the generated files and the commit describe where the tests came from. */
export function originOf(from: GenerateFrom): string {
  if ("crawlDir" in from) return "smoke suite from the crawl";
  if ("ticket" in from) return `tests for ticket ${from.ticket.key}`;
  return JSON.stringify(from.scenario);
}

export interface GenerateOptions {
  from: GenerateFrom;
  models: Models;
  /** The knowledge index; ticket and scenario prompts carry its hits. */
  search?: Search;
  /** The raw text of .omniqa/product.yaml, appended to the system prompt. */
  product?: string;
  /** Cap for the crawl suite's model-proposed tests. Default 12. */
  maxTests?: number;
}

/** Route checks from the crawl plus the writer model's tests, filed, started with goto and deduped. */
export async function planTests(o: GenerateOptions): Promise<GeneratedTest[]> {
  const system = o.product === undefined ? GENERATOR_SYSTEM : `${GENERATOR_SYSTEM}\n\nProduct (.omniqa/product.yaml):\n${productForModels(o.product).trim()}`;
  const knowledge = (query: string) => (o.search === undefined ? ["no hits"] : renderHits(o.search(query, 5), 1500, query));
  let prompt: string;
  let fileOf: (name: string) => string;
  let tests: GeneratedTest[] = [];
  if ("crawlDir" in o.from) {
    const pages = await readCrawl(o.from.crawlDir);
    tests = routeTests(pages);
    prompt = crawlPrompt(pages, o.maxTests ?? 12);
    fileOf = (name) => `smoke/${slugify(name) || "flows"}`;
  } else if ("ticket" in o.from) {
    const t = o.from.ticket;
    prompt = ticketPrompt(t, knowledge([t.title, ...t.acceptanceCriteria].join(" ")));
    fileOf = () => `tickets/${slugify(t.key)}`;
  } else {
    const scenario = o.from.scenario;
    prompt = scenarioPrompt(scenario, knowledge(scenario));
    fileOf = () => `generated/${slugify(scenario)}`;
  }
  // ponytail: one writer call per command and no repair loop; a test the model got wrong fails its first run and is dropped, not fixed.
  const answer = await o.models.complete<{ tests: GeneratedTest[] }>("writer", { system, prompt, schema: GENERATION_SCHEMA, maxTokens: 8192 });
  const titles = new Map<string, number>(tests.map((t) => [`${t.file}\n${t.title}`, 1]));
  for (const t of answer.tests) {
    const steps = t.steps.filter((s) => s.value.trim() !== "").map((s) => ({ kind: s.kind, value: s.value.trim() }));
    if (steps.length === 0) continue;
    if (steps[0]?.kind !== "goto") steps.unshift({ kind: "goto", value: "/" });
    const file = fileOf(t.file);
    const title = t.title.trim();
    const n = (titles.get(`${file}\n${title}`) ?? 0) + 1;
    titles.set(`${file}\n${title}`, n);
    tests.push({ file, title: n === 1 ? title : `${title} (${n})`, steps });
  }
  return tests;
}

const OPENS = `/** Opens a route, fails on an HTTP error, and returns the console errors seen while it loaded. */
async function opens(page: Page, route: string): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  const response = await page.goto(route);
  expect(response?.status() ?? 0, \`\${route} answered HTTP \${response?.status()}\`).toBeLessThan(400);
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
  return errors;
}`;

const LOADS = `/** Like opens, and fails on any console error: the crawl saw none on this route. */
async function loads(page: Page, route: string): Promise<void> {
  expect(await opens(page, route), \`console errors on \${route}\`).toEqual([]);
}`;

function stepLine(s: GeneratedStep): string {
  switch (s.kind) {
    case "goto":
      return `await page.goto(${JSON.stringify(s.value)});`;
    case "login":
      return `await logIn(${JSON.stringify(s.value)});`;
    case "do":
      return `await agent.do(${JSON.stringify(s.value)});`;
    case "assert":
      return assertLine(s.value, s.timeout);
    case "steps":
      return `await agent.steps.${s.value}();`;
    default:
      return `await ${s.kind}(page, ${JSON.stringify(s.value)});`;
  }
}

/** One test file: a header, the import, the route helpers when a test needs them, one test() per entry. */
export function renderFile(tests: GeneratedTest[], origin: string, now: Date, by = "omniqa generate"): string {
  const kinds = new Set(tests.flatMap((t) => t.steps.map((s) => s.kind)));
  const helpers = kinds.has("loads") || kinds.has("opens");
  const parts = [
    `// Generated by ${by} (${origin}) on ${now.toISOString()}. Edit freely; the recordings live in __recordings__/.`,
    helpers ? 'import { test, expect, type Page } from "omniqa/test";' : 'import { test } from "omniqa/test";',
    "",
  ];
  if (helpers) parts.push(OPENS, "");
  if (kinds.has("loads")) parts.push(LOADS, "");
  for (const t of tests) {
    const names = ["page", ...(t.steps.some((s) => s.kind === "do" || s.kind === "assert" || s.kind === "steps") ? ["agent"] : []), ...(t.steps.some((s) => s.kind === "login") ? ["logIn"] : [])];
    const fixtures = `{ ${names.join(", ")} }`;
    parts.push(`test(${JSON.stringify(t.title)}, async (${fixtures}) => {`, ...t.steps.map((s) => `  ${stepLine(s)}`), "});", "");
  }
  return parts.join("\n");
}

/** Group by file and write `<testDir>/<file>.e2e.ts` for each; returns the paths written, in order of first appearance. */
export async function writeSuite(testDir: string, tests: GeneratedTest[], origin: string, now: Date): Promise<string[]> {
  const groups = new Map<string, GeneratedTest[]>();
  for (const t of tests) {
    const group = groups.get(t.file);
    if (group === undefined) groups.set(t.file, [t]);
    else group.push(t);
  }
  const files: string[] = [];
  for (const [file, group] of groups) {
    const path = join(testDir, `${file}.e2e.ts`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, renderFile(group, origin, now));
    files.push(path);
  }
  return files;
}

/** Drop a title from a sidecar recording, so a test that was kept out of the suite leaves no half-written steps behind. */
export async function pruneRecording(file: string, title: string): Promise<void> {
  let data: Recording;
  try {
    data = JSON.parse(await readFile(file, "utf8")) as Recording;
  } catch {
    return;
  }
  delete data[title];
  if (Object.keys(data).length === 0) await rm(file, { force: true });
  else await writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
}
