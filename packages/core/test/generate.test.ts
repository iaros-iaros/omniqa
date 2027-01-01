import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Role } from "../src/config.ts";
import type { Models, ModelRequest } from "../src/model.ts";
import type { Hit, Search } from "../src/search.ts";
import { validate } from "../src/schema.ts";
import { crawlPrompt, GENERATION_SCHEMA, originOf, parseTicket, planTests, pruneRecording, readCrawl, renderFile, routeTests, scenarioPrompt, ticketPrompt, writeSuite, type CrawlPage, type GeneratedTest } from "../src/generate.ts";

const TICKET = `# Guest can browse categories

As a guest I want to open a category from the home page.
See https://example.test/spec for the mockups.

## Acceptance criteria

- [ ] The home page shows category links
1. Clicking "Anime" opens the anime page

## Notes

- not a criterion
`;

test("parseTicket reads the title, the acceptance criteria and keeps the rest as the description", () => {
  const t = parseTicket(TICKET, "SHOP-1");
  assert.equal(t.key, "SHOP-1");
  assert.equal(t.title, "Guest can browse categories");
  assert.deepEqual(t.acceptanceCriteria, ["The home page shows category links", 'Clicking "Anime" opens the anime page']);
  assert.match(t.description, /^As a guest I want to open a category from the home page\.\nSee https:\/\/example\.test\/spec for the mockups\.\n\n## Notes\n\n- not a criterion$/);
  assert.deepEqual(t.links, ["https://example.test/spec"]);
});

test("parseTicket ends the criteria section at the next paragraph, not only at the next heading", () => {
  const t = parseTicket("# T\n\n## Acceptance criteria\n- one\n\n- two\nSee https://x.test/pull/1 for the change.\n- not a criterion\n", "SHOP-3");
  assert.deepEqual(t.acceptanceCriteria, ["one", "two"]);
  assert.equal(t.description, "See https://x.test/pull/1 for the change.\n- not a criterion");
});

test("parseTicket falls back to every list item and to the first line as the title", () => {
  const t = parseTicket("Fix the search box\n\nIt is broken.\n\n* typing shows suggestions\n* enter opens results\n", "SHOP-2");
  assert.equal(t.title, "Fix the search box");
  assert.deepEqual(t.acceptanceCriteria, ["typing shows suggestions", "enter opens results"]);
  assert.equal(t.description, "It is broken.");
  assert.deepEqual(t.links, []);
});

const page = (route: string, url: string, title: string, elements: string[], forms: string[], errors: string[]) =>
  [
    `# ${route} — ${title}`,
    "",
    "### Page",
    "",
    `- route: ${route}`,
    `- url: ${url}`,
    `- title: ${title}`,
    "- depth: 1",
    "- status: 200",
    "- crawled: 2026-10-15T00:00:00.000Z as guest",
    "",
    "### Elements",
    "",
    ...(elements.length === 0 ? ["none"] : elements),
    "",
    "### Forms",
    "",
    ...(forms.length === 0 ? ["- none"] : forms.map((f) => `- ${f}`)),
    "",
    "### Links",
    "",
    "- `/about` \"About\"",
    "- outbound: none",
    "",
    "### Console errors",
    "",
    ...(errors.length === 0 ? ["- none"] : errors.map((e) => `- ${e}`)),
    "",
  ].join("\n");

const FORM = 'form 1 (GET /search): fields: search "" (name=q); submit: Search';

async function crawlDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-gen-crawl-"));
  await writeFile(join(dir, "index.md"), "# Crawl of http://127.0.0.1:1234\n\nCrawled 2026-10-15 as guest: 3 pages.\n\n## Pages\n\n- `/` — Home (depth 0, 2 elements)\n- `/about` — About (depth 1, 1 elements)\n- `/items/{n}` — Item (depth 1, 0 elements)\n");
  await writeFile(join(dir, "changed-pages.md"), "# Changed pages\n");
  await writeFile(join(dir, "items__n.md"), page("/items/{n}", "http://127.0.0.1:1234/items/1", "Item", [], [], []));
  await writeFile(join(dir, "home.md"), page("/", "http://127.0.0.1:1234/", "Home", ["e1 | link | About", 'e2 | textbox | Search | value=""'], [], []));
  await writeFile(join(dir, "about.md"), page("/about", "http://127.0.0.1:1234/about", "About", ["e1 | button | Add to cart | disabled", "e2 | combobox | Size | disabled | options: S, M", "e3 | button | Compare"], [FORM], ["Failed to load resource: the server responded with a status of 404 ()"]));
  return dir;
}

test("readCrawl lists the crawled pages in index order with their concrete paths, elements, forms and console errors", async () => {
  const pages = await readCrawl(await crawlDir());
  assert.deepEqual(pages.map((p) => [p.route, p.path, p.title, p.as, p.file]), [["/", "/", "Home", "guest", "home.md"], ["/about", "/about", "About", "guest", "about.md"], ["/items/{n}", "/items/1", "Item", "guest", "items__n.md"]]);
  assert.deepEqual(pages[0]!.elements, ['link "About"', 'textbox "Search"']);
  assert.deepEqual(pages[1]!.elements, ['button "Add to cart" (disabled)', 'combobox "Size" (disabled)', 'button "Compare"'], "a control the page has disabled says so");
  assert.deepEqual(pages[1]!.forms, [FORM]);
  assert.deepEqual(pages[1]!.consoleErrors, ["Failed to load resource: the server responded with a status of 404 ()"]);
  assert.deepEqual(pages[0]!.consoleErrors, []);
});

const PAGES: CrawlPage[] = [
  { route: "/", path: "/", title: "Home", as: "guest", elements: ['link "About"', 'button "Search"'], forms: [], consoleErrors: [] },
  { route: "/about", path: "/about", title: "About", as: "guest", elements: ['button "Add to cart"'], forms: [FORM], consoleErrors: ["Failed to load resource: 404"] },
  { route: "/items/{n}", path: "/items/1", title: "Item", as: "guest", elements: [], forms: [], consoleErrors: [] },
  { route: "/chips", path: "/items/1", title: "Item again", as: "guest", elements: [], forms: [], consoleErrors: [] },
];

test("routeTests makes one smoke test per distinct path, checking console errors only where the crawl saw none", () => {
  assert.deepEqual(routeTests(PAGES), [
    { file: "smoke/routes", title: "/ loads without console errors", steps: [{ kind: "loads", value: "/" }] },
    { file: "smoke/routes", title: "/about loads", steps: [{ kind: "opens", value: "/about" }] },
    { file: "smoke/routes", title: "/items/1 loads without console errors", steps: [{ kind: "loads", value: "/items/1" }] },
  ]);
});

test("the prompts show the inventory, the ticket and the knowledge", () => {
  const crawl = crawlPrompt(PAGES, 12);
  assert.match(crawl, /^Site inventory crawled as guest \(4 pages\):\n/);
  assert.match(crawl, /\n### \/ — Home\nForms: none\nElements: link "About", button "Search"\n/);
  assert.match(crawl, /\n### \/about — About\nForms: form 1 \(GET \/search\)/);
  assert.match(crawl, /at most 12 tests/);
  const ticket = ticketPrompt(parseTicket(TICKET, "SHOP-1"), ["### crawl/home.md › / — Home", "link \"Anime\""]);
  assert.match(ticket, /^Ticket SHOP-1: Guest can browse categories\nDescription:\nAs a guest/);
  assert.match(ticket, /\nAcceptance criteria:\n1\. The home page shows category links\n2\. Clicking "Anime" opens the anime page\nKnowledge:\n### crawl\/home.md › \/ — Home\nlink "Anime"\n/);
  assert.match(ticket, /one test per acceptance criterion/);
  const scenario = scenarioPrompt("a guest can open the discover page", ["no hits"]);
  assert.match(scenario, /^Scenario: a guest can open the discover page\nKnowledge:\nno hits\n/);
});

test("GENERATION_SCHEMA accepts the writer's answer shape and rejects unknown step kinds", () => {
  const good = { tests: [{ file: "flows", title: "t", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: "x" }, { kind: "assert", value: "y" }] }] };
  assert.deepEqual(validate(GENERATION_SCHEMA, good), []);
  assert.ok(validate(GENERATION_SCHEMA, { tests: [{ file: "f", title: "t", steps: [{ kind: "loads", value: "/" }] }] }).length > 0);
});

function fakeModels(answer: unknown) {
  const calls: { role: Role; request: ModelRequest }[] = [];
  const models: Models = {
    async complete<T>(role: Role, request: ModelRequest): Promise<T> {
      calls.push({ role, request });
      return answer as T;
    },
  };
  return { models, calls };
}

const ANSWER = {
  tests: [
    { file: "Flows!", title: "guest can add to cart", steps: [{ kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] },
    { file: "flows", title: "guest can add to cart", steps: [{ kind: "goto", value: "/" }] },
    { file: "flows", title: "empty", steps: [{ kind: "do", value: "  " }] },
  ],
};

test("planTests from a crawl adds the writer's tests under smoke/, fixes their files and starts, and dedupes titles", async () => {
  const { models, calls } = fakeModels(ANSWER);
  const tests = await planTests({ from: { crawlDir: await crawlDir() }, models, product: "name: Shop\nenvironments:\n  local:\n    url: http://localhost\n    explore: false   # replay only\n" });
  assert.deepEqual(tests.slice(3), [
    { file: "smoke/flows", title: "guest can add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] },
    { file: "smoke/flows", title: "guest can add to cart (2)", steps: [{ kind: "goto", value: "/" }] },
  ]);
  assert.equal(tests[0]!.file, "smoke/routes");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.role, "writer");
  assert.match(calls[0]!.request.prompt, /^Site inventory crawled as guest/);
  assert.ok(calls[0]!.request.system.endsWith("\n\nProduct (.omniqa/product.yaml):\nname: Shop\nenvironments:\n  local:\n    url: http://localhost\n    explore: false"), calls[0]!.request.system.slice(-60));
  assert.equal(calls[0]!.request.schema, GENERATION_SCHEMA);
});

const HIT: Hit = { file: "crawl/home.md", heading: "/ — Home", snippet: "[Anime]", body: 'link "Anime"' };

test("planTests from a ticket files the tests under tickets/<key> and shows the knowledge hits", async () => {
  const { models, calls } = fakeModels({ tests: [{ file: "whatever", title: "home shows categories", steps: [{ kind: "goto", value: "/" }, { kind: "assert", value: "category links are shown" }] }] });
  const queries: string[] = [];
  const search: Search = (q) => {
    queries.push(q);
    return [HIT];
  };
  const tests = await planTests({ from: { ticket: parseTicket(TICKET, "SHOP-1") }, models, search });
  assert.deepEqual(tests.map((t) => t.file), ["tickets/shop-1"]);
  assert.deepEqual(queries, ["Guest can browse categories The home page shows category links Clicking \"Anime\" opens the anime page"]);
  assert.match(calls[0]!.request.prompt, /^Ticket SHOP-1: Guest can browse categories\n/);
  assert.match(calls[0]!.request.prompt, /\nKnowledge:\n### crawl\/home.md › \/ — Home\nlink "Anime"\n/);
});

test("planTests from a scenario files the tests under generated/<slug>", async () => {
  const { models, calls } = fakeModels({ tests: [{ file: "x", title: "discover opens", steps: [{ kind: "goto", value: "/discover" }, { kind: "assert", value: "characters are listed" }] }] });
  const tests = await planTests({ from: { scenario: "a guest can open the Discover page" }, models });
  assert.deepEqual(tests.map((t) => t.file), ["generated/a-guest-can-open-the-discover-page"]);
  assert.match(calls[0]!.request.prompt, /^Scenario: a guest can open the Discover page\nKnowledge:\nno hits\n/);
  assert.equal(originOf({ scenario: "a guest can open the Discover page" }), '"a guest can open the Discover page"');
  assert.equal(originOf({ crawlDir: "x" }), "smoke suite from the crawl");
  assert.equal(originOf({ ticket: parseTicket(TICKET, "SHOP-1") }), "tests for ticket SHOP-1");
});

const RENDERED = `// Generated by omniqa generate (smoke suite from the crawl) on 2026-10-15T20:05:00.000Z. Edit freely; the recordings live in __recordings__/.
import { test, expect, type Page } from "omniqa/test";

/** Opens a route, fails on an HTTP error, and returns the console errors seen while it loaded. */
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
}

/** Like opens, and fails on any console error: the crawl saw none on this route. */
async function loads(page: Page, route: string): Promise<void> {
  expect(await opens(page, route), \`console errors on \${route}\`).toEqual([]);
}

test("/ loads without console errors", async ({ page }) => {
  await loads(page, "/");
});

test("/about loads", async ({ page }) => {
  await opens(page, "/about");
});

test("guest can add to cart", async ({ page, agent }) => {
  await page.goto("/");
  await agent.do("click \\"Add to cart\\"");
  await agent.assert("the cart shows one item");
});
`;

const FLOW: GeneratedTest = { file: "smoke/flows", title: "guest can add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] };

test("renderFile writes the documented test file, with helpers only when route tests need them", () => {
  const now = new Date("2026-10-15T20:05:00Z");
  const routes = routeTests(PAGES).slice(0, 2);
  assert.equal(renderFile([...routes, FLOW], "smoke suite from the crawl", now), RENDERED);
  const agentOnly = renderFile([FLOW], "smoke suite from the crawl", now);
  assert.match(agentOnly, /^\/\/ Generated by omniqa generate \(smoke suite from the crawl\) on 2026-10-15T20:05:00.000Z.*\nimport \{ test \} from "omniqa\/test";\n\ntest\("guest can add to cart"/);
  assert.doesNotMatch(agentOnly, /async function (opens|loads)/);
  const opensOnly = renderFile([routes[1]!], "x", now);
  assert.match(opensOnly, /async function opens/);
  assert.doesNotMatch(opensOnly, /async function loads/);
});

test("renderFile gives a test with a login step the logIn fixture", () => {
  const member: GeneratedTest = { file: "tickets/shop-1", title: "member sees the shop", steps: [{ kind: "goto", value: "/" }, { kind: "login", value: "free" }, { kind: "assert", value: "the shop is shown" }] };
  const rendered = renderFile([member, FLOW], "tests for ticket SHOP-1", new Date("2026-10-15T20:05:00Z"));
  assert.match(rendered, /test\("member sees the shop", async \(\{ page, agent, logIn \}\) => \{\n  await page\.goto\("\/"\);\n  await logIn\("free"\);\n  await agent\.assert\("the shop is shown"\);\n\}\);/);
  assert.match(rendered, /test\("guest can add to cart", async \(\{ page, agent \}\) => \{/);
});

test("renderFile writes the call of a steps function a session ran as one line of its test, which asks for the agent", () => {
  const called: GeneratedTest = { file: "x", title: "the cart takes a widget", steps: [{ kind: "goto", value: "/" }, { kind: "steps", value: "addToCart" }] };
  assert.match(renderFile([called], "x", new Date(0)), /\ntest\("the cart takes a widget", async \(\{ page, agent \}\) => \{\n  await page\.goto\("\/"\);\n  await agent\.steps\.addToCart\(\);\n\}\);\n/);
  // What a model plans is no call: a session alone makes one.
  assert.equal(validate(GENERATION_SCHEMA, { tests: [{ file: "x", title: "t", steps: [{ kind: "steps", value: "addToCart" }] }] }).length > 0, true);
});

test("renderFile writes an assert's timeout as the test passes it: in milliseconds, the thousands apart", () => {
  const slow: GeneratedTest = { file: "x", title: "the image comes", steps: [{ kind: "goto", value: "/" }, { kind: "assert", value: "the image is shown", timeout: 180_000 }, { kind: "assert", value: "its caption says \"done\"", timeout: 900 }] };
  assert.match(renderFile([slow], "x", new Date(0)), /\n  await agent\.assert\("the image is shown", \{ timeout: 180_000 \}\);\n  await agent\.assert\("its caption says \\"done\\"", \{ timeout: 900 \}\);\n/);
});

test("pruneRecording drops one title and removes the file once it is empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-prune-"));
  const file = join(dir, "r.json");
  await writeFile(file, JSON.stringify({ a: { "0:x": { claim: "c", evidence: "e" } }, b: { "0:y": { claim: "c", evidence: "e" } } }));
  await pruneRecording(file, "a");
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, "utf8")) as object), ["b"]);
  await pruneRecording(file, "b");
  assert.equal(existsSync(file), false);
  await pruneRecording(file, "c");
});

test("writeSuite writes one file per group under the test directory", async () => {
  const testDir = await mkdtemp(join(tmpdir(), "omniqa-gen-tests-"));
  const now = new Date("2026-10-15T20:05:00Z");
  const files = await writeSuite(testDir, [...routeTests(PAGES).slice(0, 2), FLOW], "smoke suite from the crawl", now);
  assert.deepEqual(files, [join(testDir, "smoke", "routes.e2e.ts"), join(testDir, "smoke", "flows.e2e.ts")]);
  assert.match(await readFile(files[0]!, "utf8"), /test\("\/ loads without console errors"/);
  assert.match(await readFile(files[1]!, "utf8"), /test\("guest can add to cart"/);
  await mkdir(join(testDir, "x"));
});
