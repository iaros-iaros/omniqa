import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildPlan, collectProjectCoverage, parsePlan, recordRun, writePlan, type Plan } from "@omniqa/core";
import { launchBrowser } from "@omniqa/browser";
import { coverageView, startCoverageServer } from "../src/commands/coverage.ts";
import { renderCoveragePage } from "../src/coverage-page.ts";
import { cleanEnv, fakeModelServer, fakeProject, runCli, runCliLive, shopSite, type FakeModelServer } from "./helpers.ts";

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });

let site: { url: string; close(): void };
let models: FakeModelServer;
let dir: string;

const makePlan = (): Plan => {
  const plan = buildPlan({ suites: [
    { slug: "home", title: "Home page", cases: [
      { title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] },
      { title: "A guest reads about", type: "e2e", priority: "P1", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/about.md › Page"], routes: ["/about"] },
    ] },
    { slug: "api-x", title: "Items API", cases: [{ title: "A guest GET /api/items lists the items", type: "api", priority: "P1", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["api/endpoints.md › /api"], routes: [] }] },
  ] }, { product: "Shop", date: "2026-10-22" });
  plan.suites[0]!.cases[0]!.status = "written";
  plan.suites[0]!.cases[0]!.file = "tests/dev/e2e/home.e2e.ts";
  return plan;
};

const page = (route: string, title: string) => `# ${route} — ${title}\n\n### Page\n\n- route: ${route}\n- url: https://s.test${route}\n- title: ${title}\n- crawled: 2026-10-20T00:00:00.000Z as guest\n`;

before(async () => {
  site = await shopSite();
  models = await fakeModelServer();
  dir = await fakeProject(site.url, models);
  // A production-tier environment beside staging: a case may name the tier only where one has it.
  const product = join(dir, ".omniqa", "product.yaml");
  await writeFile(product, (await readFile(product, "utf8")).replace("  # production:\n", `  live: { url: ${site.url}/never, tier: production, explore: false, replay: true, mutations: false }\n  # production:\n`));
  // And the api kind on: the plan of these tests has an api suite, which only a project with that kind can hold.
  const config = join(dir, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace("  // scope: { e2e: true, api: false },\n", "  scope: { e2e: true, api: true },\n"));
  const k = join(dir, ".omniqa", "knowledge");
  await mkdir(join(k, "crawl"), { recursive: true });
  await mkdir(join(k, "api"), { recursive: true });
  await writeFile(join(k, "scheme.md"), "# Product scheme: Shop\n\n## Parts\n\n- **web** (frontend): Pages. (source: crawl/home.md › Page; crawl/about.md › Page)\n- **db** (datastore): Data. (source: repos/shop/map.md › Integrations)\n\n## Connections\n\n- web → db: Reads. (source: repos/shop/map.md › Models)\n");
  await writeFile(join(k, "crawl", "home.md"), page("/", "Shop"));
  await writeFile(join(k, "crawl", "about.md"), page("/about", "About"));
  await writeFile(join(k, "crawl", "lonely.md"), page("/lonely", "Lonely"));
  await writeFile(join(k, "crawl", "index.md"), "# Crawl\n\n## Pages\n\n- `/` — Shop\n- `/about` — About\n- `/lonely` — Lonely\n");
  await writeFile(join(k, "api", "endpoints.md"), "# API endpoints\n\n## /api\n\n- `GET /api/items` — pages: /; guest: 200 ×1; auth: none\n- `GET /api/me` — pages: /; guest: 401 ×1; auth: cookie\n");
  await mkdir(join(dir, "tests", "dev", "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "e2e", "home.e2e.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("home-1: A guest sees the shop", { tag: ["@home"] }, async ({ page }) => {\n  await page.goto("/");\n  await expect(page).toHaveTitle(/Shop/);\n});\n\ntest("extra: the nav has About", async ({ page }) => {\n  await page.goto("/");\n});\n');
  await mkdir(join(dir, "tests", "__recordings__", "dev", "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "__recordings__", "dev", "e2e", "home.json"), JSON.stringify({ "home-1: A guest sees the shop": { "0:aaaaaaaa": { claim: "c", evidence: "e" } } }));
  await writePlan(join(dir, "tests", "plan.md"), makePlan());
  await recordRun(dir, { at: "2026-10-21T10:00:00.000Z", projects: ["desktop"], environment: "staging", files: ["dev/e2e/home.e2e.ts"], passed: 2, failed: 0, flaky: 0, skipped: 0, failures: [], heals: [], durationMs: 100, exitCode: 0 });
});
after(async () => {
  site.close();
  await models.close();
});

test("omniqa coverage prints the tree, --json the model, --tier and --feature narrow it, --md writes tests/coverage.md", async () => {
  const r = await runCli(["coverage"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.split("\n\nCounts:")[0], `Coverage: Shop · 3 plan cases, 2 tests on disk
├── web [frontend]
│   └── home — Home page (2 cases: 1 written, 1 planned; 1 unplanned test)
│       └── tests/dev/e2e/home.e2e.ts
│           ├── ✓ home-1: A guest sees the shop · written · P0 · dev · 1 step · last: passed 2026-10-21
│           ├── ○ home-2: A guest reads about · planned · P1 · dev · 0 steps · never ran
│           └── ? extra: the nav has About · unplanned · dev · 0 steps · last: passed 2026-10-21
└── api-x — Items API (1 case: 1 planned)
    └── tests/prod/api/api-x.api.ts
        └── ○ api-x-1: A guest GET /api/items lists the items · planned · P1 · prod · 0 steps · never ran

Uncovered
  parts (1): db (datastore) — datastore: no case reaches it directly (connected to web)
  routes (1): /lonely — Lonely — no case names it
  endpoints (1): GET /api/me (pages /) — no api case requests it`);
  assert.match(r.stdout, /\n\nCounts: written 1, planned 2, skipped 0, needs a human 0, unplanned 1 · tiers: dev 3, prod 1 · priorities: P0 1, P1 2, P2 0 · last run: 2 passed, 0 failed, 0 skipped, 2 never ran\n$/);
  const json = await runCli(["coverage", "--json"], dir);
  assert.equal(json.code, 0, json.stderr);
  const c = JSON.parse(json.stdout) as { product: string; features: { slug: string; part?: string }[]; counts: { tests: number } };
  assert.deepEqual([c.product, c.features.map((f) => [f.slug, f.part]), c.counts.tests], ["Shop", [["home", "web"], ["api-x", undefined]], 2]);
  const tier = await runCli(["coverage", "--tier", "prod"], dir);
  assert.equal(tier.code, 0, tier.stderr);
  assert.match(tier.stdout, /api-x-1/);
  assert.doesNotMatch(tier.stdout, /home-1|home-2|extra:/);
  const one = await runCli(["coverage", "--feature", "api-x"], dir);
  assert.equal(one.code, 0, one.stderr);
  assert.doesNotMatch(one.stdout, /home-1|Uncovered/);
  assert.match(one.stdout, /api-x-1[\s\S]*\n\nCounts: written 0, planned 1/);
  assert.equal((await runCli(["coverage", "--tier", "qa"], dir)).code, 1);
  const none = await runCli(["coverage", "--feature", "nope"], dir);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /^omniqa coverage: no feature "nope" \(features: home, api-x\)\n$/);
  const md = await runCli(["coverage", "--md"], dir);
  assert.equal(md.code, 0, md.stderr);
  assert.equal(md.stdout, "Coverage: wrote tests/coverage.md (3 plan cases, 2 tests on disk) and README.md\n");
  assert.match(await readFile(join(dir, "tests", "coverage.md"), "utf8"), /^# Coverage: Shop\n[\s\S]*- \*\*web\*\* \(frontend\)\n  - \*\*home\*\* — Home page \(2 cases: 1 written, 1 planned; 1 unplanned test\)\n    - `tests\/dev\/e2e\/home\.e2e\.ts`\n      - ✓ `home-1` A guest sees the shop — written/);
  assert.match((await runCli(["--help"])).stdout, /\n  coverage\s+[^\n]*\n/);
  assert.match((await runCli(["coverage", "--help"])).stdout, /^omniqa coverage \[--tree\] \[--json\]/);
});

test("omniqa coverage opens the page for a person at the terminal who asks for nothing else; --tree, a narrowed view and a run without a terminal print the tree; --json and --md stay as they were", async () => {
  assert.equal(coverageView({}, true), "page", "the default at a terminal");
  assert.equal(coverageView({}, false), "tree", "piped output, CI, OMNIQA_NO_OPEN");
  assert.equal(coverageView({ tree: true }, true), "tree");
  assert.equal(coverageView({ tier: "dev" }, true), "tree", "the page shows the whole product: a narrowed view is the tree");
  assert.equal(coverageView({ feature: "home" }, true), "tree");
  assert.equal(coverageView({ json: true }, true), "json");
  assert.equal(coverageView({ md: true }, true), "none", "--md writes the file and stops");
  assert.equal(coverageView({ md: true, json: true }, true), "none");
  assert.equal(coverageView({ page: true }, false), "page", "--page asks for it anywhere");
  assert.equal(coverageView({ page: true, md: true }, false), "page");
  // The test process has no terminal: the plain command prints the tree, as --tree does by name.
  const plain = await runCli(["coverage"], dir);
  const tree = await runCli(["coverage", "--tree"], dir);
  assert.equal(tree.code, 0, tree.stderr);
  assert.match(tree.stdout, /^Coverage: Shop · /);
  assert.equal(tree.stdout, plain.stdout);
  const both = await runCli(["coverage", "--page", "--tree"], dir);
  assert.deepEqual([both.code, both.stderr], [1, "omniqa coverage: --page and --tree are two views of the coverage: pass one\n"]);
  assert.match((await runCli(["coverage", "--help"], dir)).stdout, /\n  At a terminal the coverage opens as a page in your browser[^\n]*--tree prints the tree here instead/);
});

test("omniqa plan add appends the case, runs one anchoring round on the planner, prints the row and the write command; a new suite is created; a planner that cannot anchor leaves user-added", async () => {
  models.script("planner", [decide("anchor_cases", { cases: [{ id: "home-3", knowledge: ["crawl/home.md › Page"], routes: ["/"] }] }), done("anchored")]);
  // A case runs on one tier: two are refused before anything is added, and so is a tag that is not @ and a lowercase word.
  assert.deepEqual(await runCli(["plan", "add", "home: A guest sees the footer", "--tier", "dev", "--tier", "prod"], dir).then((x) => [x.code, x.stderr]), [1, "omniqa plan add: --tier takes one tier, since a case runs on one: run omniqa plan add once with --tier dev and once with --tier prod\n"]);
  assert.deepEqual(await runCli(["plan", "add", "home: A guest sees the footer", "--tag", "footer"], dir).then((x) => [x.code, x.stderr]), [1, 'omniqa plan add: --tag takes @ and lowercase letters, digits and dashes (@auth), not "footer"\n']);
  const r = await runCli(["plan", "add", "home: A guest sees the footer", "--tier", "prod", "--tag", "@home", "--tag", "@footer", "--priority", "P2", "--note", "scroll down first"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, 'Plan: added home-3 "A guest sees the footer" (e2e, P2, prod, @home, @footer) to tests/plan.md\nAnchored home-3: crawl/home.md › Page; / (2 model calls)\nCoverage: wrote tests/coverage.md (4 plan cases, 2 tests on disk)\nNext: omniqa write --case home-3\n');
  assert.match(models.lastPrompt("planner"), /Cases to anchor:\n- home-3 \(suite home — Home page; e2e; tiers prod; preconditions: scroll down first\): A guest sees the footer\n\nOther cases of the same suites, with their knowledge and routes:\n- home-1: A guest sees the shop — knowledge: crawl\/home\.md › Page — routes: \/\n- home-2: A guest reads about — knowledge: crawl\/about\.md › Page — routes: \/about\n/);
  const plan = parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8"));
  const added = plan.suites[0]!.cases[2]!;
  assert.deepEqual([added.id, added.preconditions, added.knowledge, added.routes, added.tiers, added.tags, added.priority, added.mutating, added.status], ["home-3", "scroll down first", ["crawl/home.md › Page"], ["/"], ["prod"], ["@home", "@footer"], "P2", false, "planned"]);
  models.script("planner", [done("nothing fits")]);
  const fresh = await runCli(["plan", "add", "billing: A member sees the invoices", "--type", "e2e"], dir);
  assert.equal(fresh.code, 0, fresh.stdout + fresh.stderr);
  assert.equal(fresh.stdout, 'Plan: added billing-1 "A member sees the invoices" (e2e, P1, dev) to tests/plan.md (new suite billing)\nNot anchored: billing-1 keeps knowledge user-added (the planner found nothing to cite; 1 model call); the writer reads the suite\'s other cases instead\nCoverage: wrote tests/coverage.md (5 plan cases, 2 tests on disk)\nNext: omniqa write --case billing-1\n');
  const again = parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8"));
  assert.deepEqual(again.suites.at(-1)!.cases.map((c) => [c.id, c.knowledge]), [["billing-1", ["user-added"]]]);
  const bad = await runCli(["plan", "add", "nope"], dir);
  assert.equal(bad.code, 1);
  assert.equal(bad.stderr, 'omniqa plan add: expected "<suite-slug>: <title>", not "nope"\n');
  assert.match((await runCli(["plan", "add", "home: A guest sees the footer", "--tier", "prod"], dir)).stderr, /^omniqa plan add: plan\.md: suite home already has a case titled "A guest sees the footer" on the prod tier\n$/);
  assert.match((await runCli(["plan", "add", "home: x", "--tier", "qa"], dir)).stderr, /--tier must be dev or prod/);
  // A case no test can be written for is refused, as the planner's are: an api case with the kind off, a tier no environment has.
  const planBefore = await readFile(join(dir, "tests", "plan.md"), "utf8");
  const [config, yaml] = [join(dir, "omniqa.config.ts"), join(dir, ".omniqa", "product.yaml")];
  const [configText, productYaml] = [await readFile(config, "utf8"), await readFile(yaml, "utf8")];
  try {
    await writeFile(config, configText.replace("  scope: { e2e: true, api: true },\n", ""));
    const api = await runCli(["plan", "add", "home: The items are listed", "--type", "api"], dir);
    assert.deepEqual([api.code, api.stderr], [1, "omniqa plan add: an api case needs the kind on: scope: { api: true } in omniqa.config.ts\n"]);
    await writeFile(yaml, productYaml.split("\n").filter((l) => !/tier: production/.test(l)).join("\n"));
    const tier = await runCli(["plan", "add", "home: A guest sees the banner", "--tier", "prod"], dir);
    assert.deepEqual([tier.code, tier.stderr], [1, "omniqa plan add: no environment in .omniqa/product.yaml has tier prod: the case could run nowhere\n"]);
  } finally {
    await writeFile(config, configText);
    await writeFile(yaml, productYaml);
  }
  assert.equal(await readFile(join(dir, "tests", "plan.md"), "utf8"), planBefore, "and nothing is added");
  assert.match((await runCli(["plan", "add", "--help"], dir)).stdout, /^omniqa plan add "<suite-slug>: <title>"/);
  // The number of a test still on disk is not free, whatever the plan says: a case a re-plan dropped long ago left its test.
  const stray = join(dir, "tests", "billing.e2e.ts");
  const planText = await readFile(join(dir, "tests", "plan.md"), "utf8");
  await writeFile(stray, 'import { test } from "omniqa/test";\n\ntest("billing-4: A member downloads an invoice", async ({ page }) => {\n  await page.goto("/");\n});\n');
  try {
    models.script("planner", [done("nothing fits")]);
    assert.match((await runCli(["plan", "add", "billing: A member pays an invoice"], dir)).stdout, /^Plan: added billing-5 "A member pays an invoice" /);
  } finally {
    await rm(stray);
    await writeFile(join(dir, "tests", "plan.md"), planText);
    await runCli(["coverage", "--md"], dir);
  }
  // A case's devices: the ones omniqa init was told while the plan names none (here the project's one, which the line leaves
  // unsaid), or the ones --device names among the config's projects; then the line says the marks its test will carry.
  assert.deepEqual(added.devices, ["desktop"]);
  assert.deepEqual(await runCli(["plan", "add", "home: A guest opens the menu", "--device", "tablet"], dir).then((x) => [x.code, x.stderr]), [1, 'omniqa plan add: --device takes a project of omniqa.config.ts (desktop), not "tablet"\n']);
  try {
    await writeFile(config, configText.replace('    { name: "desktop" },\n', '    { name: "desktop" },\n    { name: "mobile", device: "iPhone 17" },\n'));
    models.script("planner", [done("nothing fits")]);
    const phone = await runCli(["plan", "add", "home: A guest opens the menu from the burger button", "--device", "mobile"], dir);
    assert.match(phone.stdout, /^Plan: added home-4 "A guest opens the menu from the burger button" \(e2e, P1, dev, \*mobile\) to tests\/plan\.md\n/, phone.stderr);
    models.script("planner", [done("nothing fits")]);
    const both = await runCli(["plan", "add", "home: A guest opens the cart", "--device", "desktop", "--device", "mobile"], dir);
    assert.match(both.stdout, /^Plan: added home-5 "A guest opens the cart" \(e2e, P1, dev, \*desktop, \*mobile\) to tests\/plan\.md\n/, both.stderr);
    assert.deepEqual(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases.slice(-2).map((c) => c.devices), [["mobile"], ["desktop", "mobile"]]);
    assert.deepEqual(await runCli(["plan", "add", "api-x: GET /api/me answers 401", "--type", "api", "--device", "mobile"], dir).then((x) => [x.code, x.stderr]), [1, "omniqa plan add: plan.md: an api case has no device\n"]);
  } finally {
    await writeFile(config, configText);
    await writeFile(join(dir, "tests", "plan.md"), planText);
    await runCli(["coverage", "--md"], dir);
  }
});

test("renderCoveragePage is one self-contained dark page in the plan page's look: the summary with the status toggles, the tests where they stand, a level at a time (a card a tier, a card a kind of it, a group for each tag as a panel that folds), every test as a row with its labels, the uncovered list, an Add test form per group, no external asset", async () => {
  const c = await collectProjectCoverage(dir);
  const html = renderCoveragePage(c, { interactive: true });
  assert.match(html, /^<!doctype html>\n<html lang="en">/);
  assert.match(html, /<title>Coverage: Shop<\/title>/);
  assert.match(html, /<header class="top"><span class="eyebrow">Coverage<\/span><h1>Shop<\/h1><span class="stamp">\d+ tests on disk for \d+ plan cases<\/span><\/header>/);
  assert.match(html, /<div class="big"><b>\d+<\/b><span class="muted">of \d+ cases written<\/span><\/div>/);
  assert.match(html, /<div id="filter"><span class="eyebrow">Show<\/span><div class="toggles"><label class="toggle"><input type="checkbox" class="status" value="written" checked><span class="status written">written<\/span><b>\d+<\/b><\/label>[\s\S]*value="needs-human" checked><span class="status needs-human">needs a human<\/span>[\s\S]*value="unplanned" checked>/, "the status filter is a row of toggles with their counts");
  assert.match(html, /<span class="eyebrow">Last run<\/span><div class="pairs"><span class="pair">passed <b>\d+<\/b><\/span>[\s\S]*<a class="pairs" href="#uncovered"><span class="pair">parts <b>\d+<\/b><\/span>/, "the counts the bottom tables used to hold");
  // A level at a time: a card a tier with what its tests are, which opens the cards of its kinds, each with the tags that head its groups.
  assert.ok(html.includes(['<nav class="cards tiers" aria-label="Tiers">', '<a class="card" href="#dev" data-open="dev"><h2>dev<span class="n">4 tests</span></h2><div class="meta">3 cases: 1 written, 2 planned; 1 unplanned test</div><div class="meta">e2e 4</div></a>', '<a class="card" href="#prod" data-open="prod"><h2>prod<span class="n">2 tests</span></h2><div class="meta">2 cases: 2 planned</div><div class="meta">e2e 1 · api 1</div></a>', "</nav>", '<div class="tray" data-in="dev" hidden>', '<nav class="cards kinds" aria-label="Kinds of dev tests">', '<a class="card" href="#dev/e2e" data-open="dev/e2e"><h2>e2e<span class="n">4 tests</span></h2><div class="meta">3 cases: 1 written, 2 planned; 1 unplanned test</div><div class="meta taglist"><span class="tag mono">@home</span></div></a>', "</nav>"].join("\n")), "the cards of the tiers, and of a tier's kinds");
  // A kind's card opens its groups: the tag its tests carry first with the features they come from, each a panel that folds, shut where the kind has several.
  assert.ok(html.includes(['<section class="leaf" data-in="dev/e2e" aria-label="dev e2e tests" hidden>', '<details class="group"><summary><span class="slug mono">@home</span><span class="name">Home page</span><span class="tally">1 case: 1 written</span></summary>', '<div class="file mono">tests/dev/e2e/home.e2e.ts</div>', '<table><colgroup><col class="c-state"><col class="c-id"><col><col class="c-prio"><col class="c-line"><col class="c-steps"><col class="c-run"></colgroup><thead><tr><th>Status</th><th>Id</th><th>Case</th><th>Priority</th><th>Line</th><th>Steps</th><th>Last run</th></tr></thead><tbody>'].join("\n")), "the group of a tag with its test file");
  assert.ok(html.includes('<tr data-status="written"><td class="meta"><span class="status written">written</span></td><td class="id mono">home-1</td><td class="case">A guest sees the shop</td><td class="meta"><span class="chip p0">P0</span></td><td class="meta line mono">3</td><td class="meta num">1</td><td class="meta"><span class="run passed">passed 2026-10-21</span></td></tr>'), "a written test: its status and priority as labels, its line, its steps, its last run; its tier, kind and tag are where it stands");
  // Tests without a tag are a group of their feature, a hand's test beside the plan's cases.
  assert.ok(html.includes(['<details class="group"><summary><span class="name">Home page</span><span class="tally">1 case: 1 planned; 1 unplanned test</span></summary>', '<div class="file mono">tests/dev/e2e/home.e2e.ts</div>'].join("\n")), "the tests of a feature that carry no tag");
  assert.ok(html.includes('<tr data-status="unplanned"><td class="meta"><span class="status unplanned">unplanned</span></td><td class="id mono"></td><td class="case">extra: the nav has About</td><td class="meta"></td>'), "a test without a plan row");
  // The other tier with its two kinds; a kind's one group is open inside it, and a tag besides the group's is said under the title.
  assert.ok(html.includes(['<div class="tray" data-in="prod" hidden>', '<nav class="cards kinds" aria-label="Kinds of prod tests">', '<a class="card" href="#prod/e2e" data-open="prod/e2e"><h2>e2e<span class="n">1 test</span></h2><div class="meta">1 case: 1 planned</div><div class="meta taglist"><span class="tag mono">@home</span></div></a>', '<a class="card" href="#prod/api" data-open="prod/api"><h2>api<span class="n">1 test</span></h2><div class="meta">1 case: 1 planned</div></a>', "</nav>", '<section class="leaf" data-in="prod/e2e" aria-label="prod e2e tests" hidden>', '<details class="group" open><summary><span class="slug mono">@home</span><span class="name">Home page</span><span class="tally">1 case: 1 planned</span></summary>', '<div class="file mono">tests/prod/e2e/home.e2e.ts</div>'].join("\n")));
  assert.match(html, /<section class="leaf" data-in="prod\/api" aria-label="prod api tests" hidden>\n<details class="group" open><summary><span class="name">Items API<\/span>[\s\S]*<div class="file mono">tests\/prod\/api\/api-x\.api\.ts<\/div>/);
  assert.ok(html.includes('<td class="id mono">home-3</td><td class="case">A guest sees the footer<div class="pre"><b>Also</b><span class="tag mono">@footer</span></div></td>'), "a tag a test carries besides its group's");
  assert.doesNotMatch(html, /class="part">web|data-tiers|<th>Tier/, "no scheme part heads the tests, and no column says a tier");
  assert.match(html, /<script>[\s\S]*function place\(\) \{[\s\S]*addEventListener\("hashchange", place\);/, "the cards' script");
  // Add test stands in a group, folded: the tier, the kind and the tag are the group's, and the form asks for the rest.
  assert.ok(html.includes(['<details class="adder"><summary>Add test</summary>', '<form class="add" data-suite="home" data-tier="dev" data-type="e2e" data-tag="@home">', '<span class="eyebrow">Add test</span>', '<input type="text" name="title" placeholder="One sentence: the actor and the outcome, e.g. A guest sees the footer links" required>', '<select name="priority" aria-label="Priority"><option>P0</option><option selected>P1</option><option>P2</option></select>', '<input type="text" name="note" placeholder="note: a precondition or a hint for the writer">', '<button type="submit">Apply</button>'].join("\n")));
  assert.ok(html.includes('<form class="add" data-suite="api-x" data-tier="prod" data-type="api">'), "a group without a tag sends none");
  assert.match(html, /<section id="uncovered">[\s\S]*<td>db<\/td>[\s\S]*<td>\/lonely<\/td>[\s\S]*<td>GET \/api\/me<\/td>[\s\S]*<\/section>/);
  assert.match(html, /<style>:root\{color-scheme:dark;/, "dark, as the plan page");
  assert.match(html, new RegExp(`\\ncol\\.c-id\\{width:max\\(104px,${Math.max(...c.features.flatMap((x) => x.suites.flatMap((s) => s.tests.map((t) => (t.id ?? "").length))))}ch \\+ 20px\\)\\}\\n`), "the id column is as wide as the longest id, as the plan page's");
  assert.doesNotMatch(html, /https?:\/\/|<link|src=|@import/, "no external asset");
  const flat = renderCoveragePage(c, { interactive: false, message: "Static view" });
  assert.doesNotMatch(flat, /<form/);
  assert.match(flat, /<p id="message" role="status">Static view<\/p>/);
});

test("the coverage server serves the page and POST /add appends the case through the planner round, answering the rows, the lines and the write command; omniqa coverage --page runs until its timeout", async () => {
  models.script("planner", [decide("anchor_cases", { cases: [{ id: "api-x-2", knowledge: ["api/endpoints.md › /api"], routes: [] }] }), done("ok")]);
  const printed: string[] = [];
  // in process, so the key the CLI would read from .env comes with the environment
  const server = await startCoverageServer(dir, { ...cleanEnv, OPENAI_API_KEY: "fake" }, { out: (l) => printed.push(l), log: () => undefined, timeoutMs: 60_000 });
  try {
    const first = await fetch(server.url);
    assert.equal(first.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(await first.text(), /<form class="add" data-suite="api-x" data-tier="prod" data-type="api">/);
    assert.equal((await fetch(`${server.url}nope`)).status, 404);
    assert.equal((await fetch(`${server.url}add`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status, 400);
    assert.equal((await fetch(`${server.url}add`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ suite: "api-x", title: "" }) })).status, 400);
    for (const tags of [["items"], "@items", [1]]) assert.equal((await fetch(`${server.url}add`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ suite: "api-x", title: "A guest GET /api/me is refused", tags }) })).status, 400, `a tag that is none: ${JSON.stringify(tags)}`);
    const r = await fetch(`${server.url}add`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ suite: "api-x", title: "A guest GET /api/me is refused", type: "api", tier: "dev", tags: ["@items"], priority: "P1", note: "no cookie" }) });
    assert.equal(r.status, 200, await r.clone().text());
    const body = (await r.json()) as { added: { id: string; knowledge: string[]; preconditions: string; type: string }[]; anchored: string[]; command: string; lines: string[] };
    assert.deepEqual([body.added.map((c) => [c.id, c.type, c.knowledge, c.preconditions]), body.anchored, body.command], [[["api-x-2", "api", ["api/endpoints.md › /api"], "no cookie"]], ["api-x-2"], "omniqa write --case api-x-2"]);
    assert.equal(body.lines.at(-1), "Next: omniqa write --case api-x-2");
    assert.equal(printed.join("\n"), 'Plan: added api-x-2 "A guest GET /api/me is refused" (api, P1, dev, @items) to tests/plan.md\nAnchored api-x-2: api/endpoints.md › /api (2 model calls)\nCoverage: wrote tests/coverage.md (6 plan cases, 2 tests on disk)\nNext: omniqa write --case api-x-2');
    const dup = await fetch(`${server.url}add`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ suite: "api-x", title: "A guest GET /api/me is refused" }) });
    assert.equal(dup.status, 400);
    assert.match(((await dup.json()) as { message: string }).message, /already has a case titled/);
    const plan = parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8"));
    assert.deepEqual([plan.suites[1]!.cases.at(-1)!.id, plan.suites[1]!.cases.at(-1)!.tags], ["api-x-2", ["@items"]], "the case carries the tag of the group its form stood in");
    assert.match(await (await fetch(server.url)).text(), /<td class="id mono">api-x-2<\/td>/, "the page re-renders from disk");
  } finally {
    await server.close();
  }
  await assert.rejects(fetch(server.url), "the server is closed");
  const live = runCliLive(["coverage", "--page", "--timeout", "0.02"], dir, { OMNIQA_NO_OPEN: "1" });
  const m = await live.waitFor(/Coverage page: open (http:\/\/127\.0\.0\.1:\d+\/) \(Add test appends to tests\/plan\.md and prints the write command here; Ctrl-C or 0\.02 minutes end it\)/);
  assert.match(await (await fetch(m[1] as string)).text(), /<title>Coverage: Shop<\/title>/);
  const ended = await live.done;
  assert.equal(ended.code, 0, ended.stderr);
  assert.match(ended.stdout, /\nCoverage page: closed \(timed out\)\n$/);
  assert.equal((await runCli(["coverage", "--page", "--timeout", "0"], dir)).code, 1);
});

test("omniqa coverage and omniqa status list a written e2e test that is not a user flow with the command that rewrites it; --json carries why", async () => {
  const file = join(dir, "tests", "dev", "e2e", "home.e2e.ts");
  const source = await readFile(file, "utf8");
  await writeFile(file, source.replace('async ({ page }) => {\n  await page.goto("/");\n', 'async ({ page }) => {\n  await page.goto("/");\n  await page.goto("/about");\n'));
  try {
    const r = await runCli(["coverage"], dir);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /\n[│ ├─]+ ✓ home-1: A guest sees the shop · written · P0 · dev · 1 step · last: passed 2026-10-21 · not a user flow\n/);
    assert.match(r.stdout, /\n\nNot user flows \(1\): omniqa write --case home-1 rewrites them\n  home-1 \(tests\/dev\/e2e\/home\.e2e\.ts:3\): step 2 opens \/about with page\.goto: a user clicks the link or button that leads there\n\nUncovered\n/);
    const json = JSON.parse((await runCli(["coverage", "--json"], dir)).stdout) as { features: { suites: { tests: { id?: string; flow?: string[] }[] }[] }[] };
    assert.deepEqual(json.features[0]!.suites[0]!.tests.filter((t) => t.flow !== undefined).map((t) => [t.id, t.flow]), [["home-1", ["step 2 opens /about with page.goto: a user clicks the link or button that leads there"]]]);
    assert.match((await runCli(["status"], dir)).stdout, /\nCoverage: [^\n]*; not user flows: 1 \(home-1\)\n/);
  } finally {
    await writeFile(file, source);
  }
});

/** Why home-2 needs a human, in the two lines the writer left above its test.fixme. */
const WHY = ["the page opens as a <dialog> over the shop — title · text · links — and the test asserts none of them, so it passes on a blank one as well:", "assert the first line of the text, then close the dialog and assert that `Shop` is the heading again (seen at /about?visit=0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0)"];
/** The project as the writer leaves it with two cases that need a human: home-2 with its draft, a test.fixme under WHY, and api-x-1 without one. Both files go back when the test ends. */
async function leftForHuman(t: { after(fn: () => Promise<void>): void }): Promise<void> {
  const [file, planFile] = [join(dir, "tests", "dev", "e2e", "home.e2e.ts"), join(dir, "tests", "plan.md")];
  const [source, planText] = [await readFile(file, "utf8"), await readFile(planFile, "utf8")];
  t.after(async () => {
    await writeFile(file, source);
    await writeFile(planFile, planText);
  });
  await writeFile(file, `${source}\n${WHY.map((line) => `// needs a human: ${line}\n`).join("")}test.fixme("home-2: A guest reads about", { tag: ["@home"] }, async ({ page }) => {\n  await page.goto("/about");\n});\n`);
  const plan = parsePlan(planText);
  Object.assign(plan.suites[0]!.cases[1]!, { status: "needs-human", file: "tests/dev/e2e/home.e2e.ts" });
  Object.assign(plan.suites[1]!.cases[0]!, { status: "needs-human" });
  await writePlan(planFile, plan);
}

test("omniqa coverage says why a case needs a human at the end of its line, cut at a word; --json carries it whole, and a case whose writer left no test says nothing more", async (t) => {
  await leftForHuman(t);
  const r = await runCli(["coverage"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("── ✗ home-2: A guest reads about · needs a human · P1 · dev · 0 steps · last: skipped 2026-10-21 · why: the page opens as a <dialog> over the shop — title · text · links — and the test asserts none of them, so it passes on a blank one as well: assert the first…\n"), r.stdout);
  assert.match(r.stdout, /── ✗ api-x-1: A guest GET \/api\/items lists the items · needs a human · P1 · prod · 0 steps · never ran\n/);
  const json = JSON.parse((await runCli(["coverage", "--json"], dir)).stdout) as { features: { suites: { tests: { id?: string; status: string; reason?: string }[] }[] }[] };
  assert.deepEqual(json.features.flatMap((f) => f.suites.flatMap((s) => s.tests)).filter((x) => x.status === "needs-human").map((x) => [x.id, x.reason]), [["home-2", WHY.join(" ")], ["api-x-1", undefined]]);
});

test("the coverage page says why a case needs a human under its title, whole however long it is, on a phone too; a case whose writer left no test has its title alone", async (t) => {
  await leftForHuman(t);
  const html = renderCoveragePage(await collectProjectCoverage(dir), { interactive: true });
  assert.ok(html.includes(`<td class="id mono">home-2</td><td class="case">A guest reads about<div class="pre"><b>Why</b>${WHY.join(" ").replace("<dialog>", "&lt;dialog&gt;")}</div></td>`), html.split("\n").find((line) => line.includes(">home-2<")));
  assert.ok(html.includes('<td class="id mono">api-x-1</td><td class="case">A guest GET /api/items lists the items</td>'));
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await phone.setContent(html);
  // Every level open: a row has a place once its tier, its kind and its group are.
  const ends = await phone.evaluate(() => {
    for (const el of document.querySelectorAll<HTMLElement>("[data-in]")) el.hidden = false;
    for (const d of document.querySelectorAll("details")) d.open = true;
    return [...document.querySelectorAll("td.case .pre")].filter((el) => el.textContent?.startsWith("Why")).map((el) => Math.round(el.getBoundingClientRect().right));
  });
  assert.ok(ends.length === 1 && ends[0]! > 0 && ends[0]! <= 390, `an address in the reason breaks, it does not run off the page: it ends at ${ends.join(", ")}px of 390`);
});

test("in a browser, a status toggle hides its rows, and the Add test form appends the new case as a row with its labels and says what to run", async () => {
  models.script("planner", [decide("anchor_cases", { cases: [{ id: "home-4", knowledge: ["crawl/home.md › Page"], routes: [] }] }), done("ok")]);
  const server = await startCoverageServer(dir, { ...cleanEnv, OPENAI_API_KEY: "fake" }, { out: () => undefined, log: () => undefined, timeoutMs: 60_000 });
  const browser = await launchBrowser();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(server.url);
    // The cards first, then a kind's groups, shut; the dev e2e tests tagged @home are a group of them.
    assert.equal(await page.locator('.tray[data-in="dev"]').isVisible(), false, "a tier's kinds wait for its card");
    await page.locator('a.card[data-open="dev"]').click();
    await page.locator('a.card[data-open="dev/e2e"]').click();
    const home = page.locator('[data-in="dev/e2e"] details.group:has(form[data-tag="@home"])');
    await home.locator("summary .name").waitFor();
    assert.equal(await home.evaluate((d: HTMLDetailsElement) => d.open), false, "a kind's groups are shut where it has several");
    await home.locator("summary .name").click();
    const hidden = (status: string): Promise<boolean[]> => page.evaluate((s: string) => [...document.querySelectorAll(`tr[data-status="${s}"]`)].map((r) => (r as HTMLElement).hidden), status);
    assert.ok((await hidden("planned")).length > 0 && (await hidden("planned")).every((h) => !h), "every status shows at first");
    // The toggle's own checkbox is invisible under its label: the label takes the click.
    await page.locator('input.status[value="planned"]').uncheck();
    assert.deepEqual([(await hidden("planned")).every((h) => h), (await hidden("written")).every((h) => !h)], [true, true], "planned rows are hidden, written ones stay");
    await page.locator('input.status[value="planned"]').check();
    // The group's form, behind its Add test line.
    const form = home.locator("form.add");
    assert.equal(await form.locator('input[name="title"]').isVisible(), false, "folded until asked for");
    await home.locator("details.adder > summary").click();
    await form.locator('input[name="title"]').fill("A guest sees the footer links");
    await form.locator("button").click();
    await page.getByText("Next: omniqa write --case home-4").waitFor();
    assert.equal(await page.evaluate(() => [...(document.querySelector('form.add[data-tier="dev"][data-tag="@home"]') as Element).closest("details.group")!.querySelectorAll('tr[data-status="planned"]')].find((r) => r.textContent?.includes("home-4"))?.innerHTML), '<td class="meta"><span class="status planned">planned</span></td><td class="id mono">home-4</td><td class="case">A guest sees the footer links</td><td class="meta"><span class="chip p1">P1</span></td><td class="meta line mono"></td><td class="meta num">0</td><td class="meta"><span class="run">never ran</span></td>', "the new case is a row of the group its form stands in");
    assert.deepEqual(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases.filter((c) => c.id === "home-4").map((c) => [c.tiers, c.type, c.tags]), [[["dev"], "e2e", ["@home"]]], "on the group's tier, with its kind and its tag");
  } finally {
    await browser.close();
    await server.close();
  }
});
