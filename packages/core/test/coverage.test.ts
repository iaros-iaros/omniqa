import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectCoverage, filterCoverage, flowProblems, renderCoverageCounts, renderCoverageMarkdown, renderCoverageTree, scanTestSource } from "../src/coverage.ts";
import { buildPlan, type Plan } from "../src/plan.ts";
import { renderScheme } from "../src/dissect/scheme.ts";
import type { State } from "../src/state.ts";

const SCHEME = renderScheme({
  overview: "A shop.",
  parts: [
    { name: "web", kind: "frontend", responsibilities: "The pages.", citations: ["crawl/home.md › Page"] },
    { name: "api", kind: "backend", responsibilities: "The API.", citations: ["api/endpoints.md › /api"] },
    { name: "db", kind: "datastore", responsibilities: "Postgres.", citations: ["repos/shop/map.md › Integrations", "crawl/home.md › Page"] },
  ],
  connections: [
    { from: "web", to: "api", how: "Pages call the API.", endpoints: ["GET /api/items", "GET /api/me"], citations: ["api/endpoints.md › /api"] },
    { from: "api", to: "db", how: "Models.", endpoints: [], citations: ["repos/shop/map.md › Models"] },
  ],
  entryPoints: [{ actor: "guest", routes: ["/"], description: "Browses.", citations: ["crawl/home.md › Page"] }],
  entities: [],
  limitations: ["none"],
}, "Shop", "<!-- knowledge: shop abc 2026-10-22T00:00:00.000Z -->");
const ENDPOINTS = "# API endpoints\n\n## /api\n\n- `GET /api/items` — pages: /, /about; guest: 200 ×2; auth: none\n- `GET /api/me` — pages: /; guest: 401 ×1; free: 200 ×1; auth: cookie\n- `POST /api/cart` — pages: /; free: 201 ×1; auth: cookie\n";
const page = (route: string, title: string) => `# ${route} — ${title}\n\n### Page\n\n- route: ${route}\n- url: https://s.test${route}\n- title: ${title}\n- crawled: 2026-10-20T00:00:00.000Z as guest\n\n### Elements\n\ne1 | link | About\n`;

const makePlan = (): Plan => {
  const plan = buildPlan({ suites: [
    { slug: "home", title: "Home page", cases: [
      { title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] },
      { title: "A guest reads about", type: "e2e", priority: "P1", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/about.md › Page"], routes: ["/about"] },
      { title: "A member sees the cart", type: "e2e", priority: "P2", tier: "dev", tags: [], mutating: true, preconditions: "account free (member)", knowledge: ["crawl/home.md › Page"], routes: ["/"] },
      { title: "A guest reads the orphan page", type: "e2e", priority: "P2", tier: "dev", tags: ["@orphan"], mutating: false, preconditions: "", knowledge: ["crawl/orphan.md › Page"], routes: ["/orphan"] },
    ] },
    { slug: "api-x", title: "Items API", cases: [{ title: "A guest GET /api/items lists the items", type: "api", priority: "P1", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["api/endpoints.md › /api"], routes: [] }] },
    { slug: "elsewhere", title: "Elsewhere", cases: [{ title: "A guest opens the help", type: "e2e", priority: "P2", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/help.md › Page"], routes: ["/help"] }] },
  ] }, { product: "Shop", date: "2026-10-22" });
  const [home, apiX] = plan.suites as [Plan["suites"][0], Plan["suites"][0]];
  home.cases[0]!.status = "written";
  home.cases[0]!.file = "tests/dev/e2e/home.e2e.ts";
  home.cases[2]!.status = "needs-human";
  home.cases[2]!.file = "tests/dev/e2e/home.e2e.ts";
  home.cases[3]!.status = "skipped";
  apiX.cases[0]!.status = "written";
  apiX.cases[0]!.file = "tests/dev/api/api-x.api.ts";
  return plan;
};

const HOME = `import { test, expect } from "omniqa/test";

test("home-1: A guest sees the shop", { tag: ["@home"] }, async ({ page, agent }) => {
  await page.goto("/");
});

test("home-2: A guest reads about", { tag: ["@home", "@about"] }, async ({ page }) => {
  await page.goto("/about");
});

// needs a human: the cart line is not named
test.fixme("home-3: A member sees the cart", { tag: ["@cart"] }, async ({ page, agent, logIn }) => {
  await page.goto("/");
});

test('hand-written: the footer says "shop"', { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/");
});
`;
const PLAIN = 'import { test } from "omniqa/test";\n\ntest("plain home loads", { tag: "@P1" }, async ({ page }) => {\n  await page.goto("/");\n});\n';
const API = 'import { test, expect } from "omniqa/test";\n\ntest("api-x-1: A guest GET /api/items lists the items", { tag: ["@items"] }, async ({ api }) => {\n  const response = await api.get("/api/items");\n  expect(response.status()).toBe(200);\n});\n';

/** A test of the fixture's home file as state.json's results name it. */
const key = (title: string): string => `dev/e2e/home.e2e.ts › ${title}`;

async function fixture(): Promise<{ cwd: string; testDir: string; knowledgeDir: string; state: State }> {
  const cwd = await mkdtemp(join(tmpdir(), "omniqa-coverage-"));
  const testDir = join(cwd, "tests");
  const knowledgeDir = join(cwd, ".omniqa", "knowledge");
  await mkdir(join(testDir, "dev", "e2e"), { recursive: true });
  await mkdir(join(testDir, "dev", "api"), { recursive: true });
  await mkdir(join(testDir, "__recordings__", "dev", "e2e"), { recursive: true });
  await mkdir(join(knowledgeDir, "crawl"), { recursive: true });
  await mkdir(join(knowledgeDir, "api"), { recursive: true });
  await writeFile(join(testDir, "dev", "e2e", "home.e2e.ts"), HOME);
  await writeFile(join(testDir, "plain.e2e.ts"), PLAIN);
  await writeFile(join(testDir, "dev", "api", "api-x.api.ts"), API);
  await writeFile(join(testDir, "__recordings__", "dev", "e2e", "home.json"), JSON.stringify({ "home-1: A guest sees the shop": { "0:aaaaaaaa": { intent: "x", actions: [] }, "1:bbbbbbbb": { claim: "y", evidence: "z" }, "2:cccccccc": { claim: "y2", evidence: "z2" } } }));
  await writeFile(join(knowledgeDir, "scheme.md"), SCHEME);
  await writeFile(join(knowledgeDir, "api", "endpoints.md"), ENDPOINTS);
  await writeFile(join(knowledgeDir, "crawl", "home.md"), page("/", "Shop"));
  await writeFile(join(knowledgeDir, "crawl", "about.md"), page("/about", "About us"));
  await writeFile(join(knowledgeDir, "crawl", "orphan.md"), page("/orphan", "Orphan"));
  await writeFile(join(knowledgeDir, "crawl", "lonely.md"), page("/lonely", "Lonely"));
  await writeFile(join(knowledgeDir, "crawl", "index.md"), "# Crawl\n\n## Pages\n\n- `/` — Shop\n- `/about` — About us\n- `/orphan` — Orphan\n- `/lonely` — Lonely\n");
  const state: State = { version: 1, pendingChanges: [], lastRuns: [
    { at: "2026-10-20T10:00:00.000Z", projects: ["desktop"], environment: "staging", files: ["dev/e2e/home.e2e.ts", "plain.e2e.ts"], passed: 2, failed: 1, flaky: 0, skipped: 1, failures: [{ title: "dev/e2e/home.e2e.ts › home-2: A guest reads about", error: "boom" }], heals: [], durationMs: 1000, exitCode: 1 },
    { at: "2026-10-21T10:00:00.000Z", projects: ["desktop"], environment: "production", files: ["dev/e2e/home.e2e.ts"], passed: 3, failed: 0, flaky: 0, skipped: 1, failures: [], heals: [], durationMs: 1000, exitCode: 0 },
  ] };
  return { cwd, testDir, knowledgeDir, state };
}

test("scanTestSource finds every test() with its title, line, tags, fixme flag and plan id", () => {
  const tests = scanTestSource(HOME, "tests/dev/e2e/home.e2e.ts");
  assert.deepEqual(tests.map((t) => [t.line, t.id, t.title, t.fixme, t.tags]), [
    [3, "home-1", "home-1: A guest sees the shop", false, ["@home"]],
    [7, "home-2", "home-2: A guest reads about", false, ["@home", "@about"]],
    [12, "home-3", "home-3: A member sees the cart", true, ["@cart"]],
    [16, undefined, 'hand-written: the footer says "shop"', false, ["@smoke"]],
  ]);
  assert.deepEqual(scanTestSource('test.describe("x", () => {});\ntest.skip(`a\\`b`, async () => {});', "f").map((t) => [t.title, t.fixme]), [["a`b", true]]);
  assert.deepEqual(scanTestSource('test("auth-1: A member signs in", { tag: ["@auth", "*desktop", "*mobile"] }, async () => {});\ntest("auth-2: x", { tag: ["@auth"] }, async () => {});', "f").map((t) => [t.tags, t.devices]), [[["@auth"], ["desktop", "mobile"]], [["@auth"], undefined]], "a device's mark is no tag: the devices of a test are read apart, none where it carries no mark");
});

/** The reason of each test of a source, in its order. */
const reasonsIn = (source: string) => scanTestSource(source, "f").map((t) => t.reason);

test("scanTestSource reads why a fixme needs a human off the comment lines directly above it, several as one reason; there is none where another line stands between, where the comment is somebody's own and where the test runs", () => {
  assert.deepEqual(reasonsIn(HOME), [undefined, undefined, "the cart line is not named", undefined]);
  const fixme = 'test.fixme("home-3: A member sees the cart", async () => {});\n';
  assert.deepEqual(reasonsIn(`// needs a human: the page said — \`12\` · twice\n// needs a human: name the cart line\n${fixme}`), ["the page said — `12` · twice name the cart line"]);
  assert.deepEqual(reasonsIn(`${fixme}// needs a human: the second one's\n${fixme}`), [undefined, "the second one's"], "each test its own");
  assert.deepEqual(reasonsIn(`test.describe("cart", () => {\r\n  // needs a human: name the cart line\r\n  ${fixme}});\r\n`), ["name the cart line"], "indented in a describe, in a file with Windows line ends");
  assert.deepEqual(reasonsIn(`// needs a human: of a test that was here\n\n${fixme}`), [undefined]);
  assert.deepEqual(reasonsIn(`// off until the cart is back\n${fixme}`), [undefined]);
  assert.deepEqual(reasonsIn(`// needs a human: \n${fixme}`), [undefined], "a line that says nothing");
  assert.deepEqual(reasonsIn(`// needs a human: name the cart line\n${fixme.replace(".fixme", "")}`), [undefined], "a person made it run and left the line");
});

test("collectCoverage joins the test files, the plan and the last runs into features grouped by scheme part, with the uncovered list and the counts", async () => {
  const f = await fixture();
  const c = await collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir, plan: makePlan(), state: f.state });
  assert.equal(c.product, "Shop");
  assert.deepEqual(c.parts.map((p) => [p.name, p.kind]), [["web", "frontend"], ["api", "backend"], ["db", "datastore"]]);
  assert.deepEqual(c.features.map((x) => [x.slug, x.part, x.unplanned, x.suites.map((s) => s.file)]), [
    ["home", "web", false, ["tests/dev/e2e/home.e2e.ts"]], // the datastore citing the home page does not claim its route
    ["api-x", undefined, false, ["tests/dev/api/api-x.api.ts"]],
    ["elsewhere", undefined, false, ["tests/prod/e2e/elsewhere.e2e.ts"]],
    ["plain", undefined, true, ["tests/plain.e2e.ts"]],
  ]);
  const home = c.features[0]!.suites[0]!.tests;
  assert.deepEqual(home.map((t) => [t.id, t.status, t.file, t.line, t.fixme, t.draft, t.recordedSteps, t.lastRun?.result, t.lastRun?.at]), [
    ["home-1", "written", "tests/dev/e2e/home.e2e.ts", 3, false, false, 3, "passed", "2026-10-21T10:00:00.000Z"],
    ["home-2", "planned", "tests/dev/e2e/home.e2e.ts", 7, false, true, 0, "passed", "2026-10-21T10:00:00.000Z"],
    ["home-3", "needs-human", "tests/dev/e2e/home.e2e.ts", 12, true, false, 0, "skipped", "2026-10-21T10:00:00.000Z"],
    ["home-4", "skipped", undefined, undefined, false, false, 0, undefined, undefined],
    [undefined, "unplanned", "tests/dev/e2e/home.e2e.ts", 16, false, false, 0, "passed", "2026-10-21T10:00:00.000Z"],
  ]);
  assert.deepEqual([home[4]!.title, home[4]!.tags, home[4]!.type, home[4]!.tiers, home[4]!.priority], ['hand-written: the footer says "shop"', ["@smoke"], "e2e", ["dev"], undefined], "a test without a plan row is of the tier whose folder it sits in");
  assert.deepEqual(home[3]!.tags, ["@orphan"], "a case without a test carries the tags of its row");
  assert.deepEqual(home[0]!.tags, ["@home"], "a written one the tags its file has");
  const plain = c.features[3]!.suites[0]!.tests[0]!;
  // a priority tag an older OmniQA wrote, or a hand put there, is a tag like any other: a priority is the plan's
  assert.deepEqual([plain.title, plain.status, plain.tags, plain.priority, plain.lastRun?.result, plain.lastRun?.environment], ["plain home loads", "unplanned", ["@P1"], undefined, "passed", "staging"]);
  assert.equal(c.features[2]!.suites[0]!.tests[0]!.status, "planned", "a plan case without a test keeps its plan status");
  assert.deepEqual(c.uncovered.parts.map((p) => [p.name, p.reason]), [["db", "datastore: no case reaches it directly (connected to api)"]]);
  assert.deepEqual(c.uncovered.routes.map((r) => [r.route, r.reason]), [["/orphan", "cited only by skipped home-4"], ["/lonely", "no case names it"]]);
  assert.deepEqual(c.uncovered.endpoints.map((e) => e.endpoint), ["GET /api/me", "POST /api/cart"]);
  assert.deepEqual(c.counts, { tests: 6, cases: 6, recorded: 1, byStatus: { planned: 2, written: 2, skipped: 1, "needs-human": 1, unplanned: 2 }, byTier: { dev: 6, prod: 1 }, byPriority: { P0: 1, P1: 2, P2: 3 }, lastRun: { passed: 4, failed: 0, skipped: 1, none: 3 } });
});

test("a test's last result is its own, not its file's: one the run filtered out, cut short or never loaded is not passed because another test of its file ran; a state.json of an earlier build is read as before", async () => {
  const f = await fixture();
  // The newest run says what each of its tests did (state.results); it ran home-1 alone (--grep), in a file of five.
  const own: State = { version: 1, pendingChanges: [], lastRuns: [{ ...f.state.lastRuns![1]!, perTest: true }], results: { "dev/e2e/home.e2e.ts › home-1: A guest sees the shop": { result: "passed", at: "2026-10-21T10:00:00.000Z", environment: "production" } } };
  const last = async (state: State) => (await collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir, plan: makePlan(), state })).features[0]!.suites[0]!.tests.map((t) => [t.id, t.lastRun?.result, t.lastRun?.environment]);
  assert.deepEqual(await last(own), [["home-1", "passed", "production"], ["home-2", undefined, undefined], ["home-3", undefined, undefined], ["home-4", undefined, undefined], [undefined, undefined, undefined]]);
  // A run of an earlier build, which said nothing per test, still answers for the tests no later run did: by its file, as it always did.
  const mixed: State = { ...own, lastRuns: [f.state.lastRuns![0]!, ...own.lastRuns!] };
  assert.deepEqual((await last(mixed)).slice(0, 3), [["home-1", "passed", "production"], ["home-2", "failed", "staging"], ["home-3", "skipped", "staging"]]);
  // A test that failed, one that was skipped, and a fixme whose last run passed nothing.
  const outcomes: State = { ...own, results: { ...own.results, "dev/e2e/home.e2e.ts › home-2: A guest reads about": { result: "failed", at: "2026-10-22T10:00:00.000Z" }, "dev/e2e/home.e2e.ts › home-3: A member sees the cart": { result: "skipped", at: "2026-10-22T10:00:00.000Z" } } };
  assert.deepEqual((await last(outcomes)).slice(1, 3).map((t) => t[1]), ["failed", "skipped"]);
});

test("a test's last result is the newer of the state's and the one the coverage file on disk shows: a file another run wrote (a CI job of another group of tests, a branch that was pulled) keeps its results where this state knows none or an older one", async () => {
  const f = await fixture();
  const at = (shown: string | undefined, state: State) => collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir, plan: makePlan(), state, ...(shown === undefined ? {} : { shown }) });
  const none: State = { version: 1, pendingChanges: [], lastRuns: [] };
  // The file as another run left it on 2026-10-22: home-1 passed, home-2 failed, the hand-written test passed.
  const theirs: State = { ...none, results: { [key("home-1: A guest sees the shop")]: { result: "passed", at: "2026-10-22T09:00:00.000Z" }, [key("home-2: A guest reads about")]: { result: "failed", at: "2026-10-22T09:00:00.000Z" }, [key('hand-written: the footer says "shop"')]: { result: "passed", at: "2026-10-22T09:00:00.000Z" } } };
  const shown = renderCoverageMarkdown(await at(undefined, theirs), new Date("2026-10-22T12:00:00.000Z"));
  // This state: home-1 failed the day before, home-2 passed the day after, the hand-written test never ran.
  const own: State = { ...none, results: { [key("home-1: A guest sees the shop")]: { result: "failed", at: "2026-10-21T10:00:00.000Z", environment: "production" }, [key("home-2: A guest reads about")]: { result: "passed", at: "2026-10-23T08:00:00.000Z" } } };
  const c = await at(shown, own);
  assert.deepEqual(c.features[0]!.suites[0]!.tests.map((t) => [t.id, t.lastRun?.result, t.lastRun?.at]), [
    ["home-1", "passed", "2026-10-22"], // the file's, a day newer
    ["home-2", "passed", "2026-10-23T08:00:00.000Z"], // the state's, a day newer
    ["home-3", undefined, undefined],
    ["home-4", undefined, undefined],
    [undefined, "passed", "2026-10-22"], // the file's: this state never ran it
  ]);
  assert.deepEqual(c.counts.lastRun, { passed: 3, failed: 0, skipped: 0, none: 5 }, "the counts are of the results shown");
  // On the same day the state's stands: it knows the hour and the environment.
  const sameDay = await at(shown, { ...none, results: { [key("home-1: A guest sees the shop")]: { result: "failed", at: "2026-10-22T23:00:00.000Z" } } });
  assert.deepEqual([sameDay.features[0]!.suites[0]!.tests[0]!.lastRun?.result, sameDay.features[0]!.suites[0]!.tests[0]!.lastRun?.at], ["failed", "2026-10-22T23:00:00.000Z"]);
  // What is read is what was written: a state that knows nothing gives the file back, every test of it, whatever its title holds.
  const all = renderCoverageMarkdown(await at(undefined, f.state), new Date("2026-10-22T12:00:00.000Z"));
  assert.match(all, /last: skipped 2026-10-21/);
  assert.equal(renderCoverageMarkdown(await at(all, none), new Date("2026-10-22T12:00:00.000Z")), all);
  // A case whose test is gone from disk shows no result, whatever the file said of it.
  const gone = shown.replace(/(`home-4` [^\n]* · )never ran/, "$1last: passed 2026-10-22");
  assert.notEqual(gone, shown);
  assert.equal((await at(gone, none)).features[0]!.suites[0]!.tests[3]!.lastRun, undefined);
});

test("the coverage file is read back whatever a reason in it says: no part of a reason is taken for a title or a result, on the line of a test that ran and of one that never did; a file of an older OmniQA, which wrote no reasons, is read as before", async () => {
  const f = await fixture();
  const day = new Date("2026-10-22T12:00:00.000Z");
  const none: State = { version: 1, pendingChanges: [], lastRuns: [] };
  const file = async (state: State, shown?: string) => renderCoverageMarkdown(await collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir, plan: makePlan(), state, ...(shown === undefined ? {} : { shown }) }), day);
  const reasons = [
    "the total — `12 · 00` — is not named",
    "the run said · last: passed 2099-01-01",
    "the file says — `home-3` A member sees the cart — written · P2 · dev · 1 step · last: passed 2099-01-01",
    "it never ran · why: nobody knows — or · last: failed 2099-01-01 · not a user flow",
    "`tests/dev/api/api-x.api.ts`",
    "the `<dialog>` stays open: a tag in backticks is text already",
  ];
  for (const reason of reasons) {
    await writeFile(join(f.testDir, "dev", "e2e", "home.e2e.ts"), HOME.replace("the cart line is not named", reason));
    const [ran, never] = [await file(f.state), await file(none)];
    assert.ok(ran.includes(`\n      - ✗ \`home-3\` A member sees the cart — needs a human · P2 · dev · 0 steps · last: skipped 2026-10-21 · why: ${reason}\n`), ran);
    assert.ok(never.includes(`\n      - ✗ \`home-3\` A member sees the cart — needs a human · P2 · dev · 0 steps · never ran · why: ${reason}\n`), never);
    // What is read is what was written: a state that knows nothing gives each file back.
    assert.equal(await file(none, ran), ran);
    assert.equal(await file(none, never), never);
    const older = ran.replace(` · why: ${reason}`, "");
    assert.notEqual(older, ran);
    assert.equal(await file(none, older), ran, "the results of an older file, and the reason off the test file");
  }
});

test("a feature whose routes belong to two parts, or to none, stays flat; without a scheme nothing is grouped; without a plan every file is unplanned", async () => {
  const f = await fixture();
  const plan = makePlan();
  plan.suites[0]!.cases[1]!.routes = ["/about", "/nowhere"];
  const c = await collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir, plan, state: f.state });
  assert.equal(c.features[0]!.part, undefined);
  const bare = await collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: join(f.cwd, "nope"), plan: makePlan(), state: f.state });
  assert.deepEqual([bare.parts, bare.features.map((x) => x.part), bare.uncovered], [[], [undefined, undefined, undefined, undefined], { parts: [], routes: [], endpoints: [] }]);
  const noPlan = await collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir });
  assert.deepEqual(noPlan.features.map((x) => [x.slug, x.unplanned, x.suites[0]!.tests.length]), [["api-x", true, 1], ["home", true, 4], ["plain", true, 1]]);
  assert.ok(noPlan.product.startsWith("omniqa-coverage-"), "the directory name when there is no plan");
  assert.deepEqual(noPlan.uncovered.routes.map((r) => r.route), ["/", "/about", "/orphan", "/lonely"]);
});

test("filterCoverage keeps one feature or one tier and recounts; the renderers print the tree, the markdown and the counts line", async () => {
  const f = await fixture();
  const c = await collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir, plan: makePlan(), state: f.state });
  const one = filterCoverage(c, { feature: "home" });
  assert.deepEqual([one.features.map((x) => x.slug), one.counts.tests, one.counts.cases], [["home"], 4, 4]);
  const prod = filterCoverage(c, { tier: "prod" });
  assert.deepEqual(prod.features.flatMap((x) => x.suites.flatMap((s) => s.tests.map((t) => t.id ?? t.title))), ["elsewhere-1"]);
  const tree = renderCoverageTree(c);
  assert.equal(tree, `Coverage: Shop · 6 plan cases, 6 tests on disk
├── web [frontend]
│   └── home — Home page (4 cases: 1 written, 1 planned, 1 skipped, 1 needs a human; 1 unplanned test)
│       └── tests/dev/e2e/home.e2e.ts
│           ├── ✓ home-1: A guest sees the shop · written · P0 · dev · 3 steps · last: passed 2026-10-21
│           ├── ○ home-2: A guest reads about · planned (draft on disk) · P1 · dev · 0 steps · last: passed 2026-10-21
│           ├── ✗ home-3: A member sees the cart · needs a human · P2 · dev · 0 steps · last: skipped 2026-10-21 · why: the cart line is not named
│           ├── – home-4: A guest reads the orphan page · skipped · P2 · dev · 0 steps · never ran
│           └── ? hand-written: the footer says "shop" · unplanned · @smoke · dev · 0 steps · last: passed 2026-10-21
├── api-x — Items API (1 case: 1 written)
│   └── tests/dev/api/api-x.api.ts
│       └── ✓ api-x-1: A guest GET /api/items lists the items · written · P1 · dev · 0 steps · never ran
├── elsewhere — Elsewhere (1 case: 1 planned)
│   └── tests/prod/e2e/elsewhere.e2e.ts
│       └── ○ elsewhere-1: A guest opens the help · planned · P2 · prod · 0 steps · never ran
└── plain — hand-written, not in the plan (1 unplanned test)
    └── tests/plain.e2e.ts
        └── ? plain home loads · unplanned · @P1 · 0 steps · last: passed 2026-10-20

Uncovered
  parts (1): db (datastore) — datastore: no case reaches it directly (connected to api)
  routes (2): /orphan — Orphan — cited only by skipped home-4; /lonely — Lonely — no case names it
  endpoints (2): GET /api/me (pages /) — no api case requests it; POST /api/cart (pages /) — no api case requests it

Counts: written 2, planned 2, skipped 1, needs a human 1, unplanned 2 · tiers: dev 6, prod 1 · priorities: P0 1, P1 2, P2 3 · last run: 4 passed, 0 failed, 1 skipped, 3 never ran`);
  assert.doesNotMatch(renderCoverageTree(one, { uncovered: false }), /Uncovered/);
  assert.match(renderCoverageTree(one, { uncovered: false }), /\n\nCounts: written 1, planned 1/);
  const md = renderCoverageMarkdown(c, new Date("2026-10-22T12:00:00.000Z"));
  assert.match(md, /^# Coverage: Shop\n\n- date: 2026-10-22\n- plan cases: 6\n- tests on disk: 6\n\nWritten by `omniqa coverage --md`[^\n]*\n\n## Tree\n\n- \*\*web\*\* \(frontend\)\n  - \*\*home\*\* — Home page \(4 cases: 1 written, 1 planned, 1 skipped, 1 needs a human; 1 unplanned test\)\n    - `tests\/dev\/e2e\/home\.e2e\.ts`\n      - ✓ `home-1` A guest sees the shop — written · P0 · dev · 3 steps · last: passed 2026-10-21\n/);
  assert.match(md, /\n- \*\*plain\*\* — hand-written, not in the plan \(1 unplanned test\)\n  - `tests\/plain\.e2e\.ts`\n    - \? plain home loads — unplanned · @P1 · 0 steps · last: passed 2026-10-20\n/);
  assert.match(md, /\n## Uncovered\n\n### Scheme parts \(1\)\n\n\| part \| kind \| reason \|\n\|---\|---\|---\|\n\| db \| datastore \| datastore: no case reaches it directly \(connected to api\) \|\n\n### Routes \(2\)\n\n\| route \| page \| reason \|\n\|---\|---\|---\|\n\| \/orphan \| Orphan \| cited only by skipped home-4 \|\n\| \/lonely \| Lonely \| no case names it \|\n\n### Endpoints \(2\)\n\n\| endpoint \| pages \| reason \|\n\|---\|---\|---\|\n\| GET \/api\/me \| \/ \| no api case requests it \|\n\| POST \/api\/cart \| \/ \| no api case requests it \|\n\n## Counts\n\n\| status \| tests \|\n/);
  assert.equal(renderCoverageCounts(c), "6 tests on disk for 6 plan cases: written 2, planned 2, skipped 1, needs a human 1, unplanned 2; last run: 4 passed, 0 failed, 1 skipped, 3 never ran; uncovered: 1 part, 2 routes, 2 endpoints");
});

test("a case that needs a human says why at the end of its line in the tree and the file, cut at a word past 160 characters, a tag in it text in the file; the model has it whole; a case without a test, a fixme without the comment and a case of another status say none", async () => {
  const f = await fixture();
  const long = "the cart opens as a <dialog> over the page: the widget, its price and the total are all in it and the test asserts none of them, so it passes on an empty cart as well as on a full one";
  const cut = "the cart opens as a <dialog> over the page: the widget, its price and the total are all in it and the test asserts none of them, so it passes on an empty cart…";
  await writeFile(join(f.testDir, "dev", "e2e", "home.e2e.ts"), HOME.replace("the cart line is not named", long).replace('test("home-2: ', '// off until the page is back\ntest.fixme("home-2: '));
  const plan = makePlan();
  plan.suites[0]!.cases[1]!.status = "needs-human";
  plan.suites[2]!.cases[0]!.status = "needs-human";
  const at = () => collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir, plan, state: f.state });
  const c = await at();
  assert.deepEqual(c.features.flatMap((x) => x.suites.flatMap((s) => s.tests)).filter((t) => t.status === "needs-human").map((t) => [t.id, t.file, t.reason]), [
    ["home-2", "tests/dev/e2e/home.e2e.ts", undefined],
    ["home-3", "tests/dev/e2e/home.e2e.ts", long],
    ["elsewhere-1", undefined, undefined],
  ]);
  const [tree, md] = [renderCoverageTree(c), renderCoverageMarkdown(c)];
  assert.ok(tree.includes(`├── ✗ home-3: A member sees the cart · needs a human · P2 · dev · 0 steps · last: skipped 2026-10-21 · why: ${cut}\n`), tree);
  assert.ok(md.includes(`- ✗ \`home-3\` A member sees the cart — needs a human · P2 · dev · 0 steps · last: skipped 2026-10-21 · why: ${cut.replace("<", "&lt;")}\n`), md);
  for (const text of [tree, md]) assert.equal(text.split(" · why: ").length, 2, "one line says why");
  // Unchecked on the review page, the case is skipped by choice: the writer's old reason is not why.
  plan.suites[0]!.cases[2]!.status = "skipped";
  const skipped = await at();
  assert.equal(skipped.features[0]!.suites[0]!.tests[2]!.reason, undefined);
  assert.match(renderCoverageTree(skipped), /– home-3: A member sees the cart · skipped \(fixme\) · P2 · dev · 0 steps · last: skipped 2026-10-21\n/);
});

test("flowProblems names a page.goto after the first step, a url checked by a pattern and a do recorded as a navigation; a path check, the root predicate and one first goto pass", () => {
  const block = `test("home-1: A guest follows the About link", { tag: ["@dev"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.assert("the About link is shown");
  await page.goto("/about");
  await expect(page).toHaveURL(/^https?:\\/\\/[^/]+\\/about$/);
  await expect(page).toHaveURL(/\\/about/);
  await expect(page).toHaveURL((url) => url.pathname === "/");
});`;
  const recording = { "0:aaaaaaaa": { claim: "the About link is shown", evidence: "About" }, "1:bbbbbbbb": { intent: "open the about page", actions: [{ verb: "navigate" as const, value: "https://s.test/about" }] }, "2:cccccccc": { intent: "click About", actions: [{ verb: "click" as const }], projects: { mobile: [{ verb: "navigate" as const, value: "/m/about" }] } } };
  assert.deepEqual(flowProblems(block, recording), [
    "step 3 opens /about with page.goto: a user clicks the link or button that leads there",
    "step 4 checks the url with the pattern /^https?:\\/\\/[^/]+\\/about$/: expectUrl takes a path",
    'do "open the about page" was recorded as navigate to https://s.test/about: a user clicks the link or button that leads there',
    'do "click About" was recorded as navigate to /m/about: a user clicks the link or button that leads there',
  ]);
  assert.deepEqual(flowProblems('test("home-2: x", async ({ page, agent }) => {\n  await page.goto("/cart?x=1");\n  await agent.do("click About");\n  await expect(page).toHaveURL(/\\/cart\\?x=1/);\n});', { "0:x": { intent: "click About", actions: [{ verb: "navigate" as const, value: "" }] } }), [], "an empty navigate (a device reopening its app) is not an address");
});

test("collectCoverage marks the written e2e tests that are not user flows; the tree, the markdown and the counts line list them with the write command", async () => {
  const f = await fixture();
  await writeFile(join(f.testDir, "dev", "e2e", "home.e2e.ts"), HOME.replace('async ({ page, agent }) => {\n  await page.goto("/");\n});', 'async ({ page, agent }) => {\n  await page.goto("/");\n  await page.goto("/about");\n  await expect(page).toHaveURL(/^https?:\\/\\/[^/]+\\/?([?#]|$)/);\n});').replace('async ({ page }) => {\n  await page.goto("/about");\n});', 'async ({ page }) => {\n  await page.goto("/about");\n  await page.goto("/");\n});'));
  await writeFile(join(f.testDir, "plain.e2e.ts"), PLAIN.replace('await page.goto("/");', 'await page.goto("/");\n  await page.goto("/about");'));
  const c = await collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir, plan: makePlan(), state: f.state });
  const flows = c.features.flatMap((x) => x.suites.flatMap((s) => s.tests)).filter((t) => t.flow !== undefined).map((t) => [t.id, t.flow]);
  assert.deepEqual(flows, [["home-1", ["step 2 opens /about with page.goto: a user clicks the link or button that leads there", "step 3 checks the url with the pattern /^https?:\\/\\/[^/]+\\/?([?#]|$)/: expectUrl takes a path"]]], "a draft (home-2), a fixme, a hand-written test and an api test are not judged");
  const tree = renderCoverageTree(c);
  assert.match(tree, /\n│           ├── ✓ home-1: A guest sees the shop · written · P0 · dev · 3 steps · last: passed 2026-10-21 · not a user flow\n/);
  assert.match(tree, /\n\nNot user flows \(1\): omniqa write --case home-1 rewrites them\n  home-1 \(tests\/dev\/e2e\/home\.e2e\.ts:3\): step 2 opens \/about with page\.goto: a user clicks the link or button that leads there; step 3 checks the url with the pattern \/\^https\?:\\\/\\\/\[\^\/\]\+\\\/\?\(\[\?#\]\|\$\)\/: expectUrl takes a path\n\nUncovered\n/);
  assert.match(renderCoverageMarkdown(c), /\n## Not user flows \(1\)\n\nRewrite them with `omniqa write --case home-1`\.\n\n\| test \| file \| why \|\n\|---\|---\|---\|\n\| home-1 \| tests\/dev\/e2e\/home\.e2e\.ts:3 \| step 2 opens \/about with page\.goto[^\n]*\|\n\n## Uncovered\n/);
  assert.match(renderCoverageCounts(c), /; uncovered: 1 part, 2 routes, 2 endpoints; not user flows: 1 \(home-1\)$/);
});

test("a *.security.ts file an older OmniQA wrote is no test file: the coverage lists nothing of it", async () => {
  const f = await fixture();
  await mkdir(join(f.testDir, "prod", "sec"), { recursive: true });
  await writeFile(join(f.testDir, "prod", "sec", "sec-passive.security.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("sec-passive-1: a guest raises no finding", async ({ page }) => {\n  await page.goto("/");\n});\n');
  const c = await collectCoverage({ cwd: f.cwd, testDir: f.testDir, knowledgeDir: f.knowledgeDir });
  assert.deepEqual(c.features.flatMap((feature) => feature.suites.map((s) => s.file)).filter((file) => file?.includes("sec")), []);
  assert.equal(c.features.some((feature) => feature.slug === "sec-passive"), false);
});
