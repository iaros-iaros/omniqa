import { after, before, test } from "node:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlan, createModels, docName, isSignInPage, loadConfig, loadProduct, openTranscript, parsePlan, readState, recordKnowledge, recordOnboarding, recordPlan, withReview, writePlan, type Plan } from "@omniqa/core";
import { brief, groundwork, missingEnvNames, planLines, reviewerText, runStages } from "../src/commands/plan.ts";
import { ciFiles, storedAnswers, type Answers } from "../src/commands/init.ts";
import { createPlanner, OutOfSteps, PLAN_BUDGET, PLAN_PART_CALLS, signInFacts } from "../src/planner.ts";

/** The planner's calls in the fixture project, whose product.yaml names the team's own tests: room for a plan written in parts. */
const BUDGET = PLAN_BUDGET + PLAN_PART_CALLS;
import { pageRenderer } from "../src/knowledge.ts";
import type { LineReader } from "../src/prompt.ts";
import { cleanEnv, cliPath, fakeModelServer, fakeProject, filesHolding, flat, gitIn, linkOmniqa, runCliLive, runCliWith, shopSite, type FakeModelServer } from "./helpers.ts";

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });
const postApply = (url: string, body: unknown) => fetch(`${url}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const env = { ...cleanEnv, OPENAI_API_KEY: "fake" };
const suites = (c: unknown) => ({ suites: [{ slug: "shop", title: "Shop", cases: [c] }] });

// What the stages print is compared as plain text: a test's stdout is a pipe, so no colour, and a line is laid out 100 wide.
const RULE = "─".repeat(100);
/** A stage's header: a blank line, the stage with what runs under it, a rule. */
const stage = (n: number, title: string, note = ""): string => `\nStage ${n}/5  ${title}${note === "" ? "" : `  ${note}`}\n${RULE}\n`;
/** A round's row: what the planner wrote and the verdict in columns of a fixed width, since a row is printed as its round ends. */
const round = (n: number, wrote: string, verdict: "✔ approve" | "✖ revise", text: string): string => `    round ${n}  ${wrote.padEnd(31)}  ${verdict.padEnd(9)}  ${text}`;
const PLANNING = "  Planning  planner: fake (writer) · reviewer: fake · ";
const GUEST_ONLY = "    none  No signed-in page is tested, and what changes or deletes something is done as a guest\n          only. Add accounts to .omniqa/test-accounts.yaml any time, then run omniqa init.\n";
const APPROVE = "  › Approve this plan? [y/N/feedback] ";
const APPROVED = "  ✔ Plan approved: tests/plan.md is the suite's index.";
const keys = (...names: string[]): string => `\n  Keys  add these lines to .env, then run omniqa init again (it resumes at the keys stage)\n${names.map((n) => `    ${n}=\n`).join("")}`;
/** What the plan stage says of the dev tier's GitHub workflow once it is written again with the two variables of an account: its row, and the step that is left. */
const WORKFLOWS = (email: string, password: string): string[] => ["  Workflows", `    .github/workflows/omniqa-dev.yml  passes ${email} and ${password} to its jobs`, `    1  add the secrets ${email} and ${password} under Settings → Secrets and`, "       variables → Actions, each with the value it has in .env", ""];
/** `text` as the source of a pattern. */
const rx = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

let site: { url: string; close(): void };
let models: FakeModelServer;
let dir: string;
let remote: string;
let suite: string;

/** A bare remote with two commits, so a shallow clone is told apart from a full one. */
async function bareRepo(): Promise<string> {
  const work = await mkdtemp(join(tmpdir(), "omniqa-src-"));
  await gitIn(work, "init", "-q", "-b", "main");
  await gitIn(work, "config", "user.name", "T");
  await gitIn(work, "config", "user.email", "t@t.test");
  await mkdir(join(work, "src"));
  await writeFile(join(work, "src", "routes.tsx"), "export const paths = ['/', '/about', '/login'];\n");
  await writeFile(join(work, "package.json"), '{ "name": "shop-web", "dependencies": { "react": "19.3.0" } }\n');
  await gitIn(work, "add", "-A");
  await gitIn(work, "commit", "-q", "-m", "one");
  await writeFile(join(work, "README.md"), "# Shop\n\n## What it does\n\nSells one widget to guests and members.\n");
  await gitIn(work, "add", "-A");
  await gitIn(work, "commit", "-q", "-m", "two");
  const bare = join(await mkdtemp(join(tmpdir(), "omniqa-bare-")), "shop-web.git");
  await gitIn(work, "clone", "-q", "--bare", work, bare);
  return bare;
}

before(async () => {
  site = await shopSite();
  models = await fakeModelServer();
  dir = await fakeProject(site.url, models);
  remote = await bareRepo();
  const docs = join(dir, "handbook");
  await mkdir(docs);
  await writeFile(join(docs, "a.md"), "# A\n\n## A1\n");
  await writeFile(join(docs, "b.html"), "<h1>C</h1>");
  suite = join(await mkdtemp(join(tmpdir(), "omniqa-suite-")), "shop-e2e");
  await mkdir(join(suite, "tests"), { recursive: true });
  await writeFile(join(suite, "tests", "cart.spec.ts"), "test.describe('Cart', () => {\n  test('A guest adds the widget to the cart', async () => {});\n});\n");
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: true }\n  prod: { url: ${site.url}/never, tier: production, explore: false, mutations: false }\nrepos: [${JSON.stringify(remote)}]\ntest_repos: [${JSON.stringify(suite)}]\ndocs: [handbook, ${site.url}/account]\n`);
});
after(async () => {
  site.close();
  await models.close();
});

test("groundwork crawls each dev environment as a guest within 15 pages, maps the repos through shallow clones, reads the docs headings and rebuilds the index; a second run keeps the crawl", async () => {
  const logged: string[] = [];
  const r = await groundwork(dir, cleanEnv, (l) => logged.push(l));
  assert.deepEqual(r.crawled, ["staging"]);
  assert.equal(r.pages, 3, logged.join("\n"));
  assert.deepEqual(r.repos.map((x) => [x.name, x.status]), [["shop-web", "written"]]);
  assert.deepEqual(r.tests, [{ name: "shop-e2e", files: 1, tests: 1 }], "the tests the team already has are read from their titles");
  assert.match(await readFile(join(dir, ".omniqa", "knowledge", "tests", "shop-e2e.md"), "utf8"), /^# Tests the team already has: shop-e2e\n[\s\S]*\n## tests\/cart\.spec\.ts\n- Cart\n  - A guest adds the widget to the cart\n$/);
  assert.deepEqual(r.docs, [{ name: "handbook", files: 2, written: 2, unchanged: 0 }, { name: docName(`${site.url}/account`), files: 0, written: 0, unchanged: 0, unread: "opens a sign-in page" }, { name: "shop-web", files: 1, written: 1, unchanged: 0 }], "the clone's README.md is documentation without a docs: entry, and a page behind a sign-in is not read");
  assert.ok(r.chunks >= 4, `chunks ${r.chunks}`);
  const index = await readFile(join(dir, ".omniqa", "knowledge", "crawl", "index.md"), "utf8");
  assert.match(index, new RegExp(`^# Crawl of ${site.url}\\n\\nCrawled \\d{4}-\\d\\d-\\d\\d as guest: 3 pages, depth up to 2, budget 15`));
  assert.deepEqual(r.guestless.map((g) => [g.name, g.why]), [["prod", "its start page answered HTTP 404"]], "production is walked beside the dev tier, explore off or not: this one's url answers no page");
  const clone = join(dir, ".omniqa", "repos", "shop-web");
  assert.ok(existsSync(join(clone, "src", "routes.tsx")));
  assert.equal(await gitIn(clone, "rev-list", "--count", "HEAD"), "1", "shallow");
  const map = await readFile(join(dir, ".omniqa", "knowledge", "repos", "shop-web", "map.md"), "utf8");
  assert.match(map, /\n- `\/about` \(src\/routes\.tsx:1\)\n/);
  assert.match(map, /^# shop-web\n<!-- knowledge: shop-web [0-9a-f]{7,} \d{4}-[^\n]+ -->\n/, "the groundwork stamps the maps it writes");
  assert.match(await readFile(join(dir, ".omniqa", "knowledge", "docs", "handbook", "a.md"), "utf8"), /^# A\n<!-- knowledge: no-repo|<!-- knowledge: shop-web [0-9a-f]+ [^\n]+ -->\n\n- source: [^\n]+handbook\n- file: a\.md\n[\s\S]*## A1\n$/);
  assert.ok(existsSync(join(dir, ".omniqa", "knowledge", "docs", "handbook", "b.md")));
  assert.match(await readFile(join(dir, ".omniqa", "knowledge", "docs", "shop-web", "readme.md"), "utf8"), /^# Shop\n<!-- knowledge: shop-web [0-9a-f]+ [^\n]+ -->\n\n- source: [^\n]+\/\.omniqa\/repos\/shop-web\n- file: README\.md\n[\s\S]*\n## What it does\n\nSells one widget to guests and members\.\n$/, "the README is read in full under docs/<repo>/");
  const state = JSON.parse(await readFile(join(dir, ".omniqa", "state.json"), "utf8")) as { knowledge: { pages: number; repos: string[]; chunks: number } };
  assert.deepEqual([state.knowledge.pages, state.knowledge.repos, state.knowledge.chunks], [3, ["shop-web"], r.chunks]);
  const again = await groundwork(dir, cleanEnv, (l) => logged.push(l));
  assert.deepEqual([again.crawled, again.pages, again.repos.map((x) => x.status), again.docs.map((d) => d.unread ?? d.unchanged)], [[], 3, ["unchanged"], [2, "opens a sign-in page", 1]]);
  assert.ok(logged.some((l) => /crawl of staging exists/.test(l)), logged.join("\n"));
});

test("groundwork stops at a repository it would clone and cannot read before it crawls anything", async (t) => {
  const server = createServer((_request, response) => response.writeHead(401, { "WWW-Authenticate": 'Basic realm="tests"' }).end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  // No askpass program (an editor's terminal sets one): git can only ask the terminal, which omniqa tells it not to.
  const askpass = process.env.GIT_ASKPASS;
  process.env.GIT_ASKPASS = "";
  t.after(() => (askpass === undefined ? delete process.env.GIT_ASKPASS : (process.env.GIT_ASKPASS = askpass)));
  const tests = `http://127.0.0.1:${(server.address() as AddressInfo).port}/group/shop-e2e.git`;
  const project = await fakeProject(site.url, models);
  await writeFile(join(project, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url} }\ntest_repos: [${JSON.stringify(tests)}]\n`);
  const logged: string[] = [];
  await assert.rejects(groundwork(project, cleanEnv, (l) => logged.push(l)), (err: Error) => {
    assert.equal(err.message, `${tests} asks for a sign-in: give its ssh url, git@127.0.0.1:group/shop-e2e.git, under test_repos: in .omniqa/product.yaml (git reads it with this machine's ssh key), or set TEST_REPO_TOKEN in .env to a token that reads it`);
    return true;
  });
  assert.deepEqual(logged.filter((l) => l.startsWith("crawl")), [], "nothing was crawled before the repository was refused");
  assert.ok(!existsSync(join(project, ".omniqa", "knowledge", "crawl")));
});

test("groundwork reads the team's tests with TEST_REPO_TOKEN where it is set, and sends that token alone to their server", async (t) => {
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="tests"' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const askpass = process.env.GIT_ASKPASS;
  process.env.GIT_ASKPASS = "";
  t.after(() => (askpass === undefined ? delete process.env.GIT_ASKPASS : (process.env.GIT_ASKPASS = askpass)));
  const tests = `http://127.0.0.1:${(server.address() as AddressInfo).port}/group/shop-e2e.git`;
  const project = await fakeProject(site.url, models);
  await writeFile(join(project, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url} }\ntest_repos: [${JSON.stringify(tests)}]\n`);
  await assert.rejects(groundwork(project, { ...cleanEnv, TEST_REPO_TOKEN: "tests-token" }, () => undefined), /asks for a sign-in/);
  assert.ok(seen.length > 0, "the server was asked");
  assert.deepEqual([...new Set(seen.filter((h) => h !== undefined))], [`basic ${Buffer.from("oauth2:tests-token").toString("base64")}`], "the tests' token and nothing else");
});

test("groundwork crawls each production-tier environment, beside the dev tier or alone, whether or not it explores; the planner lists the routes of each", async () => {
  const only = await fakeProject(site.url, models);
  const yaml = join(only, ".omniqa", "product.yaml");
  const crawl = join(only, ".omniqa", "knowledge", "crawl");
  const head = new RegExp(`^# Crawl of ${site.url}\\n\\nCrawled \\d{4}-\\d\\d-\\d\\d as guest: 3 pages, depth up to 2, budget 15`);
  await writeFile(yaml, `name: Shop\nenvironments:\n  prod: { url: ${site.url}, tier: production, explore: false }\n`);
  const logged: string[] = [];
  // explore says whether a model may plan a step there: the crawl is code that follows links, and walks a replay-only production too.
  const alone = await groundwork(only, cleanEnv, (l) => logged.push(l));
  assert.deepEqual([alone.crawled, alone.pages], [["prod"], 3], logged.join("\n"));
  assert.match(await readFile(join(crawl, "index.md"), "utf8"), head, "production alone owns crawl/, where list_routes reads it");
  assert.ok(!existsSync(join(crawl, "prod")));
  await rm(crawl, { recursive: true });
  await writeFile(yaml, `name: Shop\nenvironments:\n  live: { url: ${site.url}, tier: production, explore: false }\n  staging: { url: ${site.url}/never }\n`);
  const beside = await groundwork(only, cleanEnv, (l) => logged.push(l));
  assert.deepEqual([beside.crawled, beside.pages, beside.guestless.map((g) => g.name)], [["live"], 3, ["staging"]], logged.join("\n"));
  const facts = async (): Promise<string> => {
    const config = await loadConfig(only);
    const planner = await createPlanner({ cwd: only, env, config, product: await loadProduct(only, env), models: createModels(config.models, { env }), transcript: await openTranscript(join(only, ".omniqa", "runs"), "routes-test.jsonl") });
    try {
      return await planner.facts();
    } finally {
      planner.close();
    }
  };
  assert.match(await facts(), /\nRoutes from the crawl:\nOn live \(prod\), its pages cited as crawl\/live\/<page>\.md:\n- `\/` — Shop [^\n]+\n- `\/about` [^\n]+\n- `\/search` [^\n]+\nKnowledge files/, "a dev tier that gave a guest no page does not hide production's pages");
  await rm(crawl, { recursive: true });
  await writeFile(yaml, `name: Shop\nenvironments:\n  live: { url: ${site.url}, tier: production, explore: false }\n  staging: { url: ${site.url} }\n`);
  const both = await groundwork(only, cleanEnv, (l) => logged.push(l));
  assert.deepEqual([both.crawled, both.pages], [["staging", "live"], 6], logged.join("\n"));
  assert.match(await readFile(join(crawl, "live", "index.md"), "utf8"), head, "beside a dev-tier environment, production is crawled into a folder of its own");
  assert.match(await facts(), /\nRoutes from the crawl:\n- `\/` — Shop [^\n]+\n- `\/about` [^\n]+\n- `\/search` [^\n]+\nOn live \(prod\), its pages cited as crawl\/live\/<page>\.md:\n- `\/` — Shop [^\n]+\n- `\/about` [^\n]+\n- `\/search` [^\n]+\nKnowledge files/);
});

test("the planner writes the plan through write_plan, a mutating production case and a missing knowledge file are refused before the reviewer sees them, and the reviewer's feedback is carried into round two", async () => {
  const badCase = { title: "A guest buys", type: "e2e", priority: "P0", tier: "prod", tags: ["@shop"], mutating: true, preconditions: "", knowledge: [], routes: ["/"] };
  const goodCase = { ...badCase, mutating: false, knowledge: ["crawl/home.md › Page"] };
  models.script("planner", [decide("read_product", {}), decide("write_plan", suites({ ...goodCase, tags: [] })), decide("list_routes", {}), decide("write_plan", suites(badCase)), decide("list_routes", {}), decide("write_plan", suites({ ...goodCase, knowledge: ["crawl/nope.md"] })), decide("search_knowledge", { query: "shop" }), decide("write_plan", suites({ ...goodCase, knowledge: ["crawl/index.md › Pages"] })), decide("write_plan", suites(goodCase)), done("written"), decide("write_plan", suites({ ...goodCase, title: "A guest sees the shop" })), done("revised")]);
  models.script("review-plan", [{ verdict: "revise", feedback: "name the page", evidence: "crawl/home.md" }, { verdict: "approve", feedback: "", evidence: "home route listed" }]);
  await recordKnowledge(dir, { commit: "shop-web abc1234" });
  const config = await loadConfig(dir);
  const product = await loadProduct(dir, env);
  const transcript = await openTranscript(join(dir, ".omniqa", "runs"), "plan-test.jsonl");
  const planner = await createPlanner({ cwd: dir, env, config, product, models: createModels(config.models, { env }), transcript });
  try {
    let last: Plan | undefined;
    const reviewed = await withReview({ create: async (f) => (last = await planner.draft(f, last)), review: (p) => planner.review(p), transcript, label: "plan" });
    assert.equal(reviewed.rounds, 2);
    assert.equal(reviewed.needsHuman, false);
    assert.deepEqual(reviewed.draft.suites[0]!.cases.map((c) => [c.id, c.title, c.mutating]), [["shop-1", "A guest sees the shop", false]]);
    assert.deepEqual([models.calls.filter((r) => r === "planner").length, models.calls.filter((r) => r === "review-plan").length], [12, 2]);
    const lines = (await readFile(transcript.file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const errors = lines.filter((l) => l.tool === "write_plan" && l.error !== undefined).map((l) => String(l.error));
    assert.equal(errors[0], 'write_plan failed: case "A guest buys" of suite shop has no tag: give it one, the area of the product it belongs to most', "a case of the planner's carries its tag: the groups a user runs by");
    assert.match(errors[1]!, /^write_plan failed: case shop-1 mutates on the production tier, whose environments are read-only/);
    assert.match(errors[2]!, /^write_plan failed: case shop-1: knowledge file crawl\/nope\.md does not exist under \.omniqa\/knowledge/);
    assert.match(errors[3]!, /^write_plan failed: case shop-1: crawl\/index\.md is the crawl's bookkeeping, not a section; cite the page file \(crawl\/<route>\.md\) instead/);
    assert.match(String(lines.find((l) => l.tool === "read_product")!.result), /^Product: Shop\nEnvironments: staging [^\n]+ \(dev, mutations on, explore on\); prod [^\n]+ \(prod, read-only, explore off\)\nProjects: desktop\nScope: e2e\nAccounts: none\nSign-in: product\.yaml has no account, so a test signs in only by typing what a user types[^\n]+\nRepositories: .*shop-web\.git\nTests the team already has: tests\/shop-e2e\.md\nDocumentation: handbook; http:\/\/127\.0\.0\.1:\d+\/account; shop-web: README\.md$/);
    assert.match(models.lastPrompt("planner"), /\n\nThe tests the team already has, apart from the product's, are listed by their titles in tests\/shop-e2e\.md: read it with read_knowledge\. Each flow they check that a test can do here is a case, past the plan's size limit where need be; the flows no test can do here are in leftOut, a line for each reason\. Where a suite was read whole, its file starts with how its tests use accounts and test data: use each account as they do, and test what deletes an account the way they do\.\n/);
    assert.match(models.lastPrompt("planner"), /then call write_plan once with the whole plan \(one of more than 40 cases in parts: write_plan with the first suites, add_suites with the rest\)/);
    assert.match(String(lines.find((l) => l.tool === "list_routes")!.result), /^- `\/` — Shop \(\d+ elements, 0 forms\)\n- `\/about` — About \(\d+ elements, 0 forms\)\n- `\/search` — Search \(\d+ elements, 1 forms\)$/);
    assert.match(String(lines.find((l) => l.tool === "write_plan" && l.error === undefined)!.result), /^plan written: 1 suite, 1 case \(dev 0, prod 1; P0 1, P1 0, P2 0; e2e 1, api 0\); 0 of 1 written$/);
    assert.match(models.lastPrompt("planner"), /^Task: Write the test plan for Shop[\s\S]*Feedback on your previous plan: name the page\n\nYour previous plan \(tests\/plan\.md\):\n# Test plan: Shop\n/);
    assert.match(models.lastPrompt("review-plan"), /^Scope: e2e\nEnvironments: staging [^\n]+\nSign-in: product\.yaml has no account, so a test signs in only by typing what a user types[^\n]+\nRoutes from the crawl:\n- `\/` — Shop[\s\S]*Knowledge files \(path › sections\):\n- crawl\/about\.md\n- crawl\/home\.md\n- crawl\/search\.md\n- docs\/handbook\/a\.md › A1\n- docs\/handbook\/b\.md\n- docs\/shop-web\/readme\.md › What it does\n- repos\/shop-web\/map\.md › Stack; Directory layout; Routes[\s\S]*Plan to review \(tests\/plan\.md\):\n# Test plan: Shop\n/);
    const written = parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8"));
    assert.deepEqual([written.product, written.suites[0]!.cases[0]!.title, written.productCommit, written.knowledgeCommit], ["Shop", "A guest sees the shop", `shop-web ${await gitIn(join(dir, ".omniqa", "repos", "shop-web"), "rev-parse", "--short", "HEAD")}`, "shop-web abc1234"]);
    assert.match(await readFile(join(dir, "tests", "plan.md"), "utf8"), /\n- knowledge commit: shop-web abc1234\n/);
  } finally {
    planner.close();
  }
});

test("a case carried over from a plan made before the accounts cites the guest's page where the knowledge build moved it, and write_plan writes the citation as the page is now", async () => {
  const moved = join(dir, ".omniqa", "knowledge", "crawl", "guest");
  await mkdir(moved, { recursive: true });
  await writeFile(join(moved, "signup.md"), "# /signup\n\n## Page\n\nA form: email, password, Sign up.\n");
  const carried = { title: "A guest signs up", type: "e2e", priority: "P0", tier: "dev", tags: ["@auth"], mutating: true, preconditions: "", knowledge: ["crawl/signup.md › Page"], routes: ["/signup"] };
  models.script("planner", [decide("write_plan", suites(carried)), done("written")]);
  const config = await loadConfig(dir);
  const planner = await createPlanner({ cwd: dir, env, config, product: await loadProduct(dir, env), models: createModels(config.models, { env }), transcript: await openTranscript(join(dir, ".omniqa", "runs"), "plan-moved.jsonl") });
  try {
    const plan = await planner.draft();
    assert.deepEqual(plan.suites[0]!.cases[0]!.knowledge, ["crawl/guest/signup.md › Page"]);
    assert.match(await readFile(join(dir, "tests", "plan.md"), "utf8"), /crawl\/guest\/signup\.md › Page/);
  } finally {
    planner.close();
    await rm(moved, { recursive: true });
  }
});

test("a planner that spends every step without writing a plan says what the steps went to and where they are kept; with the team's own tests it has room for a plan in parts", async () => {
  models.script("planner", Array.from({ length: BUDGET }, (_, i) => decide(i < 2 ? "list_routes" : "read_product", {})));
  const config = await loadConfig(dir);
  const product = await loadProduct(dir, env);
  const transcript = await openTranscript(join(dir, ".omniqa", "runs"), "plan-steps.jsonl");
  const planner = await createPlanner({ cwd: dir, env, config, product, models: createModels(config.models, { env }), transcript });
  try {
    await assert.rejects(planner.draft(), (err: Error) => {
      assert.ok(err instanceof OutOfSteps, "nothing to fix in the project: the stage says to run again");
      assert.equal(err.message, `the planner used all ${BUDGET} of its steps and wrote no plan (read_product ${BUDGET - 2}, list_routes 2); its steps are in .omniqa/runs/plan-steps.jsonl`);
      return true;
    });
    assert.match(models.lastPrompt("planner"), /\nThis is the last model call: finish the task with it\.\n\nDecide: /, "the planner is told when it is on its last step");
  } finally {
    planner.close();
  }
});

test("a planner that finishes without write_plan is an error the stage reports", async () => {
  models.script("planner", [done("I have nothing")]);
  const config = await loadConfig(dir);
  const product = await loadProduct(dir, env);
  const transcript = await openTranscript(join(dir, ".omniqa", "runs"), "plan-none.jsonl");
  const planner = await createPlanner({ cwd: dir, env, config, product, models: createModels(config.models, { env }), transcript });
  try {
    await assert.rejects(planner.draft(), /the planner finished without writing a plan \(done\): I have nothing/);
  } finally {
    planner.close();
  }
});

const goodCase = { title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] };
const approve = { verdict: "approve", feedback: "", evidence: "home route listed" };
/** omniqa init goes on from the keys gate into the knowledge build: the creator and reviewer roles need answers. */
const SCHEME = { overview: "A shop. (source: crawl/home.md › Page)", parts: [{ name: "web", kind: "frontend", responsibilities: "The shop pages.", citations: ["crawl/home.md › Page"] }, { name: "api", kind: "backend", responsibilities: "Serves the shop.", citations: ["repos/shop-web/map.md › Routes"] }], connections: [{ from: "web", to: "api", how: "The pages are served by the api.", endpoints: [], citations: ["repos/shop-web/map.md › Routes"] }], entryPoints: [{ actor: "guest", routes: ["/"], description: "Opens the shop.", citations: ["crawl/home.md"] }], entities: [], limitations: ["No production crawl."] };
const scriptKnowledge = () => {
  models.script("knowledge", [decide("write_scheme", SCHEME), done("w")]);
  models.script("review-knowledge", [{ verdict: "approve", feedback: "", evidence: "connected and cited" }]);
};
const state = async (at = dir) => (await readState(at)) as { onboarding?: { stage: string }; plan?: { approvedAt?: string; verdict?: string; rounds?: number; modelCalls?: number; needsHuman?: boolean } };

test("omniqa plan runs the groundwork, the planner and reviewer rounds, asks for approval and runs the keys gate", async () => {
  models.script("planner", [decide("write_plan", suites(goodCase)), done("written"), decide("write_plan", suites({ ...goodCase, title: "A guest sees the shop again" })), done("revised")]);
  models.script("review-plan", [{ verdict: "revise", feedback: "more", evidence: "e" }, approve]);
  const r = await runCliWith(["plan"], dir, ["y"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // The groundwork in columns: what, how much, of which; the last column wraps under itself.
  assert.match(r.stdout, new RegExp(`^${rx(stage(1, "Plan"))}\\n  Groundwork\\n    crawl  3 pages +staging kept, prod gives a guest no page: its start page answered HTTP 404;\\n +check the environment's url in \\.omniqa\\/product\\.yaml\\n    repos  1 +shop-web \\(unchanged, 3 files\\)\\n    tests  1 test +shop-e2e \\(1 file; read whole: no account found\\)\\n    docs   3 files +handbook \\(2 files, 0 written, 2 unchanged\\), 127\\.0\\.0\\.1_\\d+__account \\(not\\s+read:\\s+opens\\s+a\\s+sign-in\\s+page;\\s+save\\s+it\\s+as\\s+a\\s+PDF\\s+or\\s+markdown\\s+file\\s+and\\s+list\\s+its\\s+path\\s+under\\s+docs:\\),\\s+shop-web\\s+\\(1\\s+file,\\s+0\\s+written,\\s+1\\s+unchanged\\)\\n    index  \\d+ chunks  from \\d+ files\\n`));
  // A row for each round, under a line that names the two models at work.
  assert.ok(r.stdout.includes(`\n\n${PLANNING}up to 3 rounds\n${round(1, "1 suite, 1 case in 2 calls", "✖ revise", "more")}\n${round(2, "1 suite, 1 case in 2 calls", "✔ approve", "home route listed")}\n\n  Plan  tests/plan.md\n`), r.stdout);
  // No account is known and the documents spell none out: a line and a row, and piped input is asked nothing. The look is no round of the plan: its call is not among the plan's.
  assert.match(r.stdout, new RegExp(`\\n    index  \\d+ chunks  from \\d+ files\\n\\n  Test accounts\\n    No test account found in the repository, the team's tests or the documents\\.\\n${rx(GUEST_ONLY)}\\n${rx(PLANNING)}`));
  assert.doesNotMatch(r.stdout, /press Enter/);
  assert.match(models.lastPrompt("review-plan"), /\nSign-in: product\.yaml has no account/, "the plan is a guest's");
  // The plan as a table with the reviewer's line, then a header for each stage that follows.
  assert.ok(r.stdout.includes(`\n\n  Plan  tests/plan.md\n    suites    1\n    cases     1\n    tiers     dev 1\n    priority  P0 1 · P1 0 · P2 0\n    reviewer  approved after 2 rounds (6 model calls); evidence: home route listed\n${stage(2, "Approval")}\n${APPROVE}${APPROVED}\n${stage(3, "Keys", "omniqa doctor")}  ok  bun `), r.stdout);
  assert.match(r.stdout, /\n  no problems\nNext: omniqa init runs the knowledge build \(stage knowledge\), or omniqa knowledge build/);
  const s = await state();
  assert.equal(s.onboarding?.stage, "knowledge");
  assert.deepEqual([s.plan?.verdict, s.plan?.rounds, s.plan?.modelCalls, s.plan?.needsHuman, typeof s.plan?.approvedAt], ["approve", 2, 6, false, "string"]);
  assert.equal(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases[0]!.title, "A guest sees the shop again");
  assert.match(r.stdout, /\n  ok  chrome 156\.0\.8078\.4 installed and starts \(Chrome for Testing, the browser the tests run on\)\n/, "the doctor's lines are indented under the keys stage");
  assert.match(await readFile(join(dir, "tests", "coverage.md"), "utf8"), /○ `shop-1` A guest sees the shop again — planned · P0/, "the plan stage refreshes the coverage");
});

test("N leaves the plan as a draft, free text runs one more planner round with that feedback, and the question repeats", async () => {
  models.script("planner", [decide("write_plan", suites(goodCase)), done("w"), decide("write_plan", suites(goodCase)), done("w"), decide("write_plan", suites(goodCase)), done("w"), decide("write_plan", suites({ ...goodCase, title: "A guest logs in" })), done("w2")]);
  models.script("review-plan", [{ verdict: "revise", feedback: "r1", evidence: "e1" }, { verdict: "revise", feedback: "r2", evidence: "e2" }, { verdict: "revise", feedback: "r3", evidence: "e3" }, approve]);
  const draft = await runCliWith(["plan"], dir, ["N"]);
  assert.equal(draft.code, 0, draft.stdout + draft.stderr);
  assert.match(draft.stdout, new RegExp(`\\n    reviewer  needs a human: not approved after 3 rounds \\(\\d+ model calls\\); last feedback: r3\\n${rx(stage(2, "Approval"))}\\n${rx(APPROVE)}  Plan left as a draft in tests/plan\\.md; omniqa plan --approve, or omniqa init, approves it later\\.\\n$`));
  let s = await state();
  assert.deepEqual([s.onboarding?.stage, s.plan?.approvedAt, s.plan?.needsHuman], ["approval", undefined, true]);
  scriptKnowledge();
  const fed = await runCliWith(["init"], dir, ["add a login case", "y"]);
  // The writer is unscripted, so its one case fails: init does not call that done.
  assert.equal(fed.code, 1, fed.stdout + fed.stderr);
  assert.match(fed.stdout, /\nomniqa init: stage tests: 1 case failed and none was written: the lines above say why\. Fix it and run omniqa init again, or untick that case on the plan review page it offers first\n$/);
  // Resumed at the approval, the stage shows the plan it asks about; the round the feedback starts prints its own row and the plan again, under the same header.
  const asked = `\\n  Plan  tests/plan\\.md\\n    suites    1\\n    cases     1\\n    tiers     dev 1\\n    priority  P0 1 · P1 0 · P2 0\\n    reviewer  `;
  assert.match(fed.stdout, new RegExp(`^omniqa init: resuming at stage approval\\n${rx(stage(2, "Approval"))}${asked}needs a human[^\\n]*\\n\\n${rx(APPROVE)}\\n${rx(PLANNING)}1 round with your feedback\\n${rx(round(1, "1 suite, 1 case in 2 calls", "✔ approve", "home route listed"))}\\n${asked}approved after 1 round \\(3 model calls\\); evidence: home route listed\\n\\n${rx(APPROVE)}${rx(APPROVED)}\\n`));
  assert.equal(fed.stdout.split("Stage 2/5").length, 2, "one header for the stage, however often it asks");
  assert.match(fed.stdout, new RegExp(`\\n  no problems\\n${rx(stage(4, "Knowledge", "omniqa knowledge build"))}  static: shop-web [^\\n]+\\n  docs: handbook[^\\n]+\\n  docs: 127\\.0\\.0\\.1_\\d+__account not read: opens a sign-in page; save it as a PDF or markdown file and list its path under docs:\\n  docs: shop-web 1 file \\(0 written, 1 unchanged\\)\\n  crawl staging as guest: [^\\n]+\\n  xref: [^\\n]+\\n  scheme: round 1: creator wrote 2 parts, 1 connection in 2 model calls; reviewer: approve — connected and cited\\n  scheme: approved after 1 round[^\\n]+\\n  index: [^\\n]+\\n  knowledge commit: shop-web [0-9a-f]+ built [^\\n]+\\nReview the plan in your browser\\? \\[Y/n\\] ${rx(stage(5, "Tests", "omniqa write (dev tier, budget 480 model calls)"))}  write: 1 case on staging`), "init goes on from the knowledge stage into the tests stage");
  assert.match(models.lastPrompt("planner"), /Feedback on your previous plan: add a login case\n\nYour previous plan \(tests\/plan\.md\):/);
  assert.equal(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases[0]!.title, "A guest logs in");
  s = await state();
  assert.deepEqual([s.onboarding?.stage, typeof s.plan?.approvedAt], ["tests", "string"], "a case failed: the onboarding stays at the tests stage, where the next omniqa init picks it up");
  models.script("planner", [decide("write_plan", suites(goodCase)), done("w")]);
  models.script("review-plan", [approve]);
  const again = await runCliWith(["plan", "--approve"], dir, []);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /\n  no problems\nNext: the knowledge base is built \(knowledge commit [^\n]+\); omniqa knowledge build refreshes it\.\n$/);
  assert.equal((await state()).onboarding?.stage, "tests", "a re-plan after the knowledge stage goes back to the tests stage");
});

test("omniqa plan --feedback runs one round and --approve skips the question; an unscripted planner fails the stage with a resume hint", async () => {
  models.script("planner", [decide("write_plan", suites({ ...goodCase, title: "A guest searches" })), done("w")]);
  models.script("review-plan", [approve]);
  const r = await runCliWith(["plan", "--feedback", "cover search", "--approve"], dir, []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /Approve this plan\?/);
  assert.match(r.stdout, new RegExp(`\\n${rx(PLANNING)}1 round with your feedback\\n    round 1  [^\\n]*✔ approve[^\\n]*\\n\\n  Plan  tests/plan\\.md\\n[\\s\\S]*?\\n    reviewer  approved after 1 round[^\\n]*\\n${rx(stage(2, "Approval"))}${rx(APPROVED)}\\n`));
  assert.match(models.lastPrompt("planner"), /Feedback on your previous plan: cover search/);
  assert.equal((await state()).onboarding?.stage, "tests", "the knowledge built in the test above keeps the stage");
  const failed = await runCliWith(["plan"], dir, ["y"]);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /\nomniqa plan: stage plan failed: the planner finished without writing a plan \(done\): unscripted; fix it and run omniqa plan again\n$/);
  assert.equal(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases[0]!.title, "A guest searches", "the plan on disk survives a failed round");
  // A planner that read until its steps ran out: nothing here is the user's to fix, so the line says what happened and to run again.
  models.script("planner", Array.from({ length: BUDGET }, () => decide("read_product", {})));
  const spent = await runCliWith(["plan"], dir, ["y"]);
  assert.equal(spent.code, 1);
  assert.match(spent.stdout, new RegExp(`\\nomniqa plan: stage plan failed: the planner used all ${BUDGET} of its steps and wrote no plan \\(read_product ${BUDGET}\\); its steps are in \\.omniqa/runs/[^ /]+-plan\\.jsonl; run omniqa plan again, and if it happens again give the writer role another model \\(models\\.writer in omniqa\\.config\\.ts\\)\\n$`));
});

test("a planner round with the user's feedback that fails at the approval question says why in one line and hands the feedback back as the command that tries it again: it ended on a stack trace, the feedback gone", async () => {
  await recordOnboarding(dir, "approval");
  const before = await readFile(join(dir, "tests", "plan.md"), "utf8");
  // The planner is unscripted: it finishes without a plan, as a model that fails does.
  const r = await runCliWith(["init"], dir, ["it's not enough: cover $HOME too"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\nomniqa init: the planner round with your feedback failed: the planner finished without writing a plan \(done\): unscripted; tests\/plan\.md is as it was\. To try it again: omniqa plan --feedback 'it'\\''s not enough: cover \$HOME too'\n$/);
  assert.doesNotMatch(r.stdout + r.stderr, /\n {4}at /, "no stack");
  assert.equal(await readFile(join(dir, "tests", "plan.md"), "utf8"), before);
  assert.equal((await state()).onboarding?.stage, "approval");
  await recordOnboarding(dir, "tests");
});

test("the planner and its reviewer are told the admin actions of .omniqa/admin.ts where the project has the file, and nothing of an admin where it has none", async () => {
  const own = await fakeProject(site.url, models);
  const config = await loadConfig(own);
  /** A planner's facts for its reviewer, and what its read_product answers. */
  const told = async (name: string, vars: Record<string, string> = {}): Promise<[string, string]> => {
    const transcript = await openTranscript(join(own, ".omniqa", "runs"), `${name}.jsonl`);
    const planner = await createPlanner({ cwd: own, env, config, product: await loadProduct(own, { ...env, ...vars }), models: createModels(config.models, { env }), transcript });
    try {
      models.script("planner", [decide("read_product", {}), done("nothing")]);
      await assert.rejects(planner.draft(), /the planner finished without writing a plan/);
      const lines = (await readFile(transcript.file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      return [await planner.facts(), String(lines.find((l) => l.tool === "read_product")!.result)];
    } finally {
      planner.close();
    }
  };
  for (const text of await told("no-admin")) assert.ok(!text.includes("Admin actions"), text);
  await writeFile(join(own, ".omniqa", "admin.ts"), `export default { account: "boss", signIn: () => undefined, actions: { "give plan": { does: "puts the member on a paid plan", args: { plan: "pro or team" }, run: () => undefined }, "delete member": { does: "deletes the member's account", run: () => undefined } } };\n`);
  // The account the actions sign in as is not among the project's: the line says so, and no flow is planned on them yet.
  const missing = String.raw`Admin actions \(\.omniqa\/admin\.ts\), run through the product's admin API, where "the member" is the account the test signed up: give plan \(plan: pro or team\): puts the member on a paid plan; delete member: deletes the member's account\. No test can run them yet: they sign in as the account boss, which \.omniqa\/test-accounts\.yaml does not have`;
  const [facts, product] = await told("admin");
  assert.match(facts, new RegExp(String.raw`\nSign-in: [^\n]+\n${missing}\nRoutes from the crawl:\n`));
  assert.match(product, new RegExp(String.raw`\nSign-in: [^\n]+\n${missing}\nRepositories: `));
  await writeFile(join(own, ".omniqa", "test-accounts.yaml"), "boss: { email: $OMNIQA_BOSS_EMAIL, password: $OMNIQA_BOSS_PASSWORD }   # role admin\n");
  const withAccount = await told("admin-account", { OMNIQA_BOSS_EMAIL: "admin@shop.test", OMNIQA_BOSS_PASSWORD: "b0ss-pass" });
  const signedIn = String.raw`Admin actions \(\.omniqa\/admin\.ts\), run through the product's admin API, where "the member" is the account the test signed up: give plan \(plan: pro or team\): puts the member on a paid plan; delete member: deletes the member's account\. They sign in as the account boss, on a tier where it exists`;
  assert.match(withAccount[0], new RegExp(String.raw`\nSign-in: [^\n]+\n${signedIn}\nRoutes from the crawl:\n`));
  assert.match(withAccount[1], new RegExp(String.raw`\nSign-in: [^\n]+\n${signedIn}\nRepositories: `));
  assert.match(withAccount[1], /\nAccounts: boss \(email, password; role admin\)/, "where it exists is the accounts line's to say");
});

test("signInFacts tells the planner and its reviewer how a test can sign in: as a product.yaml account, by typing where the crawl saw no password field, or not at all where it saw one and no account exists", () => {
  const page = (route: string, forms: string[]) => ({ route, path: route, title: "", as: "guest", file: "x.md", elements: [], forms, consoleErrors: [] });
  const login = page("/login", ['form 1 (POST /login): fields: text "Email" (name=email), password "Password" (name=password); submit: Log in']);
  const code = page("/app/login", ['form 1 (POST ): fields: tel "Phone" (name=phone); submit: Get the code']);
  assert.equal(signInFacts({ accounts: { free: { email: "a", password: "b" }, sms: { phone: "+1", code: "1" } } }, [login]), "Sign-in: a test signs in as a product.yaml account (free, sms) through its login step; a case names the account in its preconditions (account free).", "a password or a one-time code: the login step signs in with what the account holds");
  assert.equal(signInFacts({ accounts: { free: { email: "a", password: "b" }, pro: { username: "p", password: "b" }, max: { username: "m", password: "b" } }, accountEnvironments: { pro: ["prod"], max: ["prod", "live"] } }, [login]), "Sign-in: a test signs in as a product.yaml account (free, pro, max) through its login step; a case names the account in its preconditions (account free). pro is on prod only; max is on prod, live only: a case signs in as each on a tier of its environments alone.", "where an account exists is said, so that no case signs in as it elsewhere");
  // An account with nothing to prove who it is (a link sent to a mailbox) is one no test signs in as: said, so that no case is planned for it.
  assert.equal(signInFacts({ accounts: { free: { email: "a", password: "b" }, mailed: { email: "m" }, pro: {} } }, [login]), "Sign-in: a test signs in as a product.yaml account (free) through its login step; a case names the account in its preconditions (account free). No test signs in as mailed, pro: they hold no password and no one-time code.");
  assert.equal(signInFacts({ accounts: { mailed: { email: "m" } } }, [login]), "Sign-in: product.yaml has no account a test signs in as (mailed holds no password and no one-time code) and the login takes a password (the crawl saw a password field on /login), which a test never types: no case with a signed-in actor can be written until an account is added to .omniqa/test-accounts.yaml.");
  assert.equal(signInFacts({ accounts: {} }, [page("/", []), login]), "Sign-in: product.yaml has no account and the login takes a password (the crawl saw a password field on /login), which a test never types: no case with a signed-in actor can be written until an account is added to .omniqa/test-accounts.yaml.");
  assert.match(signInFacts({ accounts: { mailed: { email: "m" } } }, [code]), /^Sign-in: product\.yaml has no account a test signs in as \(mailed holds no password and no one-time code\), so a test signs in only by typing what a user types, /);
  assert.equal(signInFacts({ accounts: {} }, [code]), "Sign-in: product.yaml has no account, so a test signs in only by typing what a user types, and it never types a password. The crawl saw no password field: where the knowledge shows a login without one and states values known in advance (a seeded user's phone and a fixed one-time code), a case may sign in that way, on the tiers where those values hold.");
});

test("the plan stage says once what a project with no test account gets and what would allow more, naming the file; the planner and its reviewer are told why no case signs in", async () => {
  const kept = await Promise.all(["tests/plan.md", ".omniqa/state.json"].map((f) => readFile(join(dir, f), "utf8")));
  const loginPage = join(dir, ".omniqa", "knowledge", "crawl", "login.md");
  await writeFile(loginPage, `# /login — Login\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n### Page\n\n- route: /login\n- url: ${site.url}/login\n- title: Login\n\n### Forms\n\n- form 1 (POST /login): fields: text "Email" (name=email), password "Password" (name=password); submit: Log in\n`);
  try {
    models.script("planner", [decide("read_product", {}), decide("write_plan", suites(goodCase)), done("w")]);
    models.script("review-plan", [approve]);
    const r = await runCliWith(["plan", "--feedback", "guests only", "--approve"], dir, []);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`\\n    index  [^\\n]+\\n\\n  Test accounts\\n${rx(GUEST_ONLY)}\\n${rx(PLANNING)}1 round with your feedback\\n    round 1  `));
    assert.equal(r.stdout.split("No signed-in page is tested").length, 2, "said once");
    assert.doesNotMatch(r.stdout, /No test account found|Found a test account/, "--approve asks nothing, and a round with feedback revises the plan that is there: neither looks for an account");
    assert.match(models.lastPrompt("review-plan"), /\nSign-in: product\.yaml has no account and the login takes a password \(the crawl saw a password field on \/login\), which a test never types: no case with a signed-in actor can be written until an account is added to \.omniqa\/test-accounts\.yaml\.\nRoutes from the crawl:\n/);
  } finally {
    await rm(loginPage);
    await writeFile(join(dir, "tests", "plan.md"), kept[0]!);
    await writeFile(join(dir, ".omniqa", "state.json"), kept[1]!);
  }
});

test("the keys gate stops with the .env lines still needed and omniqa init resumes there; at stage review the draft on disk is reviewed before any planner call", async () => {
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: true }\n  prod: { url: ${site.url}/never, tier: production, explore: false, mutations: false }\naccounts:\n  free: { email: $OMNIQA_FREE_EMAIL, password: $OMNIQA_FREE_PASSWORD }\nroles: [member]\n`);
  models.script("planner", [decide("read_product", {}), decide("write_plan", suites({ ...goodCase, preconditions: "account free (member)" })), done("w")]);
  const stopped = await runCliWith(["plan"], dir, ["y"]);
  assert.equal(stopped.code, 1, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout, new RegExp(`${rx(APPROVED)}\\n${rx(stage(3, "Keys", "omniqa doctor"))}[\\s\\S]*\\n  !!  product\\.yaml: accounts\\.free\\.email references OMNIQA_FREE_EMAIL, which is not set in the environment\\n[\\s\\S]*\\n  1 problem\\n${rx(keys("OMNIQA_FREE_EMAIL", "OMNIQA_FREE_PASSWORD"))}$`));
  assert.equal((await state()).onboarding?.stage, "keys");
  await writeFile(join(dir, ".env"), "OPENAI_API_KEY=fake\nOMNIQA_FREE_EMAIL=someone@example.test\nOMNIQA_FREE_PASSWORD=hunter22\n");
  scriptKnowledge();
  await recordKnowledge(dir, { builtAt: undefined }); // no build yet: init goes through the knowledge stage
  const resumed = await runCliWith(["init"], dir, []);
  // The writer is unscripted in this file, so the one case fails and the tests stage is not done: every stage before it is.
  assert.equal(resumed.code, 1, resumed.stdout + resumed.stderr);
  assert.match(resumed.stdout, new RegExp(`^omniqa init: resuming at stage keys\\n${rx(stage(3, "Keys", "omniqa doctor"))}[\\s\\S]*\\n  no problems\\n${rx(stage(4, "Knowledge", "omniqa knowledge build"))}  static: no repositories in product\\.yaml\\n  docs: none\\n  crawl staging as guest, free: [^\\n]+\\n[\\s\\S]*\\nReview the plan in your browser\\? \\[Y/n\\] \\nStage 5/5  Tests  omniqa write`));
  assert.doesNotMatch(resumed.stdout + resumed.stderr, /hunter22|someone@example/);
  assert.equal((await state()).onboarding?.stage, "tests");
  const planners = models.calls.filter((r) => r === "planner").length;
  await recordOnboarding(dir, "review");
  const reviewed = await runCliWith(["init"], dir, ["y"]);
  assert.equal(reviewed.code, 1, reviewed.stdout + reviewed.stderr);
  assert.doesNotMatch(reviewed.stdout, /Stage 4\/5/, "a re-review after the build keeps the knowledge");
  assert.ok(reviewed.stdout.startsWith(`omniqa init: resuming at stage review\n${stage(1, "Plan")}\n${PLANNING}up to 3 rounds\n${round(1, "the draft on disk", "✔ approve", "unscripted")}\n\n  Plan  tests/plan.md\n`), reviewed.stdout);
  assert.equal(models.calls.filter((r) => r === "planner").length, planners, "no planner call when the reviewer approves the draft");
  assert.equal((await state()).onboarding?.stage, "tests");
});

test("a fresh directory reaches an approved plan through the interview, the groundwork and the planner without a hand edit", async () => {
  const fresh = await mkdtemp(join(tmpdir(), "omniqa-fresh-"));
  await linkOmniqa(fresh);
  models.script("planner", [decide("list_routes", {}), decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [{ ...goodCase }] }] }), done("w")]);
  models.script("review-plan", [approve]);
  scriptKnowledge();
  const answers = ["Shop2", "staging", site.url, "dev", "y", "", remote, "", "", "", "", "", "e2e", "both", "none", "openai-compatible", models.url, "OPENAI_API_KEY", "fake", "", "", "", "", "", "", "", "y"];
  const r = await runCliWith(["init"], fresh, answers, { OPENAI_API_KEY: "fake" });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`OmniQA project ready for Shop2\\.[\\s\\S]*${rx(stage(1, "Plan"))}\\n  Groundwork\\n    crawl  3 pages +staging crawled\\n    repos  1 +shop-web \\(written, 3 files\\)\\n    docs   1 file +shop-web \\(1 file, 1 written, 0 unchanged\\)\\n[\\s\\S]*Plan approved[\\s\\S]*\\n  no problems\\n${rx(stage(4, "Knowledge", "omniqa knowledge build"))}[\\s\\S]*\\nReview the plan in your browser\\? \\[Y/n\\] \\nStage 5/5  Tests  omniqa write[\\s\\S]*\\n  written 0, needs a human 0, failed 1; [^\\n]+\\n[\\s\\S]*\\nomniqa init: stage tests: 1 case failed and none was written: the lines above say why\\. Fix it and run omniqa init again, or untick that case on the plan review page it offers first\\n$`), "the writer is unscripted here, so its case fails: every stage before the tests is done, and init says the last one is not");
  assert.deepEqual([(await state(fresh)).onboarding?.stage, existsSync(join(fresh, ".omniqa", "repos", "shop-web", "src", "routes.tsx")), existsSync(join(fresh, ".omniqa", "knowledge", "scheme.md"))], ["tests", true, true]);
  const planned = parsePlan(await readFile(join(fresh, "tests", "plan.md"), "utf8"));
  assert.equal(planned.product, "Shop2");
  assert.deepEqual(planned.suites[0]?.cases.map((c) => c.devices), [["desktop", "mobile"]], "the devices the interview was told for the e2e tests are the ones a planned case runs on");
});

const devSuite = { suites: [{ slug: "shop", title: "Shop", cases: [{ ...goodCase }] }] };
const ACCOUNTS_HEAD = "# The accounts OmniQA signs in with: what each sign-in takes, an email, a username or a phone, with a password or a one-time code (code).\n# A password or a code names a variable of .env and is never written here; who signs in may be written as it is.\n# environments: [prod] names the environments an account exists on; an account without it is on every one.\n# On an environment that allows mutations, a test may change or delete what these accounts own.\n";

test("the plan stage looks for a test account before it asks: one a document spells out is offered, yes writes it to .omniqa/test-accounts.yaml as names of variables with where its values are written, the plan is made with it and the keys step names its variables; no value of the passage is in the output, the file or a transcript, and a no is no account", async () => {
  const withDocs = async (): Promise<string> => {
    const own = await fakeProject(site.url, models);
    await writeFile(join(own, "handbook.md"), "# Shop handbook\n\n## Test users\n\nSign in with demo@shop.test / demo1234 on staging.\n");
    const yaml = join(own, ".omniqa", "product.yaml");
    await writeFile(yaml, `${await readFile(yaml, "utf8")}docs: [handbook.md]\n`);
    models.script("find-accounts", [(prompt: string) => ({ accounts: [{ name: "demo", fields: ["email", "password"], passage: Number(/\[(\d+)\] [^\n]*handbook\.md › Test users\n/.exec(prompt)?.[1]) }] })]);
    models.script("planner", [decide("write_plan", devSuite), done("w")]);
    models.script("review-plan", [approve]);
    return own;
  };
  const own = await withDocs();
  const r = await runCliWith(["init"], own, ["y", "y"], env);
  // The account's variables are not in .env yet: the keys step stops there, naming them.
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const where = new RegExp(`\\n    index  \\d+ chunks?  from \\d+ files?\\n\\n  Test accounts\\n  › Found a test account in ([^\\n]*handbook\\.md › Test users)\\. Add it as "demo", role member\\? \\[Y/n\\] \\n${rx(WORKFLOWS("OMNIQA_DEMO_EMAIL", "OMNIQA_DEMO_PASSWORD").map((line) => `${line}\n`).join(""))}${rx(PLANNING)}up to 3 rounds\\n`).exec(r.stdout)?.[1];
  assert.ok(where !== undefined, r.stdout + r.stderr);
  assert.equal(await readFile(join(own, ".omniqa", "test-accounts.yaml"), "utf8"), `${ACCOUNTS_HEAD}demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }   # role member; values: ${where}\n`);
  assert.doesNotMatch(r.stdout, /No test account found|No signed-in page is tested/);
  assert.match(models.lastPrompt("review-plan"), /\nSign-in: a test signs in as a product\.yaml account \(demo\) through its login step/, "the plan is made with the account");
  assert.ok(r.stdout.endsWith(keys("OMNIQA_DEMO_EMAIL", "OMNIQA_DEMO_PASSWORD")), r.stdout);
  assert.match(await readFile(join(own, ".env.example"), "utf8"), /\nOMNIQA_DEMO_EMAIL=\nOMNIQA_DEMO_PASSWORD=\n$/, ".env.example names the variables of the file's accounts");
  // The passage is documentation, and stays where it was (the knowledge the planner reads): nothing OmniQA printed, wrote for git or recorded of this run holds its values.
  assert.doesNotMatch(r.stdout + r.stderr, /demo1234|demo@shop\.test/);
  const runs = join(own, ".omniqa", "runs");
  for (const name of [...(await readdir(runs)).map((n) => join(runs, n)), join(own, ".omniqa", "state.json"), join(own, ".env.example")]) assert.doesNotMatch(await readFile(name, "utf8"), /demo1234|demo@shop\.test/, name);

  // No, and the end of the input, are no account: nothing is written, and the plan is a guest's.
  const refused = await withDocs();
  const no = await runCliWith(["init"], refused, ["n"], env);
  assert.equal(no.code, 0, no.stdout + no.stderr);
  assert.ok(no.stdout.includes(`Add it as "demo", role member? [Y/n] ${GUEST_ONLY}\n${PLANNING}`), no.stdout);
  assert.doesNotMatch(no.stdout, /No test account found/, "one was found");
  assert.equal(existsSync(join(refused, ".omniqa", "test-accounts.yaml")), false);
  const ended = await withDocs();
  assert.ok((await runCliWith(["init"], ended, [], env)).stdout.includes(`Add it as "demo", role member? [Y/n] ${GUEST_ONLY}`));
  assert.equal(existsSync(join(ended, ".omniqa", "test-accounts.yaml")), false);
});

test("the plan stage reads the team's tests whole and offers the accounts they sign in with first: who signs in is written as the suite writes it, the password by its variable, an account of some environments with them, and no password reaches the model or a file", async () => {
  const own = await fakeProject(site.url, models);
  const team = join(await mkdtemp(join(tmpdir(), "omniqa-suite-")), "shop-e2e");
  await mkdir(join(team, "e2e", "prod"), { recursive: true });
  await writeFile(join(team, ".gitignore"), ".env\n");
  await writeFile(join(team, ".env"), "SHOP_PRO_PASSWORD=pro-secret-1\n");
  await writeFile(join(team, "e2e", "config.ts"), 'export const accounts = {\n  buyer: { username: "pro-buyer", password: process.env.SHOP_PRO_PASSWORD || "pro-secret-1" },\n  member: { email: "member@shop.test", password: process.env.SHOP_MEMBER_PASSWORD },\n};\n');
  await writeFile(join(team, "e2e", "prod", "pay.spec.ts"), 'test("A buyer pays", async () => { await signIn(accounts.buyer); });\n');
  await gitIn(team, "init", "-q");
  await gitIn(team, "add", "-A");
  await gitIn(team, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "suite");
  const yaml = join(own, ".omniqa", "product.yaml");
  await writeFile(yaml, `${(await readFile(yaml, "utf8")).replace("roles: []", `  prod: { url: ${site.url}/never, tier: production, explore: false }\nroles: []`)}test_repos: [${team}]\n`);
  models.script("read-tests", [
    decide("read_file", { path: "e2e/config.ts" }),
    decide("report", {
      accounts: [
        { name: "buyer", file: "e2e/config.ts", signIn: [{ field: "username", value: "pro-buyer", variable: "" }, { field: "password", value: "", variable: "SHOP_PRO_PASSWORD" }], environments: ["prod"], usedFor: "the prod tests sign in as it to pay", changedBy: "none deletes it" },
        { name: "member", file: "e2e/config.ts", signIn: [{ field: "email", value: "member@shop.test", variable: "" }, { field: "password", value: "", variable: "SHOP_MEMBER_PASSWORD" }], environments: [], usedFor: "the tests of every environment sign in as it", changedBy: "none changes it" },
      ],
      practices: [],
    }),
  ]);
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const r = await runCliWith(["init"], own, ["y", "n", "y"], env);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\n    tests +1 test +shop-e2e \(1 file; read whole: 2 accounts\)\n/);
  assert.ok(r.stdout.includes("\n  Test accounts\n  › buyer (shop-e2e › e2e/config.ts): the prod tests sign in as it to pay; none deletes it. Add it, on prod only? [Y/n]   › member (shop-e2e › e2e/config.ts): the tests of every environment sign in as it; none changes it. Add it? [Y/n] \n"), r.stdout);
  assert.equal(await readFile(join(own, ".omniqa", "test-accounts.yaml"), "utf8"), `${ACCOUNTS_HEAD}buyer: { username: "pro-buyer", password: $SHOP_PRO_PASSWORD, environments: [prod] }   # role member; the prod tests sign in as it to pay; none deletes it; values: shop-e2e › e2e/config.ts\n`);
  assert.match(models.lastPrompt("review-plan"), /\nSign-in: a test signs in as a product\.yaml account \(buyer\) through its login step; [^\n]*buyer is on prod only: a case signs in as it on a tier of its environments alone\.\n/);
  assert.ok(r.stdout.endsWith(keys("SHOP_PRO_PASSWORD")), r.stdout);
  assert.match(await readFile(join(own, ".omniqa", "knowledge", "tests", "shop-e2e.md"), "utf8"), /\n- account buyer, in e2e\/config\.ts: username "pro-buyer", password \$SHOP_PRO_PASSWORD; on prod only; /);
  const runs = join(own, ".omniqa", "runs");
  for (const name of [...(await readdir(runs)).map((n) => join(runs, n)), join(own, ".omniqa", "state.json"), join(own, ".omniqa", "test-accounts.yaml"), join(own, ".omniqa", "knowledge", "tests", "shop-e2e.md")]) assert.doesNotMatch(await readFile(name, "utf8"), /pro-secret-1/, name);
  assert.doesNotMatch(r.stdout + r.stderr + models.lastPrompt("read-tests"), /pro-secret-1/);
});

/** A text a line may wrap: its words with any space or line break between them. */
const words = (text: string) => rx(text).replace(/ +/g, "\\s+");

test("the plan stage offers the mailbox the team's tests read: yes writes it into product.yaml as names of variables, the names into .env.example, and the steps that give them values; the planner then sees it, and no value is read", async () => {
  const own = await fakeProject(site.url, models);
  const team = join(await mkdtemp(join(tmpdir(), "omniqa-suite-")), "shop-e2e");
  await mkdir(join(team, "helpers"), { recursive: true });
  await writeFile(join(team, ".gitignore"), ".env\n");
  await writeFile(join(team, ".env"), "MAILPIT_PASS=mail-secret-1\n");
  await writeFile(join(team, "helpers", "mailbox.ts"), 'export const mailbox = { url: process.env.MAILPIT_BASE_URL, user: process.env.MAILPIT_USER, pass: process.env.MAILPIT_PASS };\nexport const address = (tag: string) => `shop_${tag}@${process.env.MAIL_DOMAIN}`;\n');
  await writeFile(join(team, "confirm.spec.ts"), 'test("A new member confirms the email", async () => { await readLetter(address("c")); });\n');
  await gitIn(team, "init", "-q");
  await gitIn(team, "add", "-A");
  await gitIn(team, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "suite");
  const yaml = join(own, ".omniqa", "product.yaml");
  const original = `${await readFile(yaml, "utf8")}test_repos: [${team}]\n`;
  await writeFile(yaml, original);
  const stateFile = join(own, ".omniqa", "state.json");
  const stored = JSON.parse(await readFile(stateFile, "utf8"));
  stored.onboarding.answers.ci = "gitlab";
  await writeFile(stateFile, JSON.stringify(stored));
  const mailbox = { service: "Mailpit", file: "helpers/mailbox.ts", url: "MAILPIT_BASE_URL", user: "MAILPIT_USER", password: "MAILPIT_PASS", id: "", domain: "MAIL_DOMAIN", start: "shop" };
  models.script("read-tests", [decide("report", { accounts: [], practices: [], mailbox })]);
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const r = await runCliWith(["plan"], own, ["y"], env);
  const question = "Your team's tests read mail through Mailpit (MAILPIT_BASE_URL, MAILPIT_USER, MAILPIT_PASS, MAIL_DOMAIN): use the same mailbox? [Y/n] ";
  const line = 'mailbox: { service: mailpit, url: $MAILPIT_BASE_URL, user: $MAILPIT_USER, password: $MAILPIT_PASS, address: "shop_omniqa_{random}@$MAIL_DOMAIN" }';
  assert.ok(r.stdout.includes(`\n  Mailbox\n  › ${question}`), r.stdout);
  assert.match(flat(r.stdout), new RegExp(rx(`.omniqa/product.yaml ${line}`)));
  assert.match(flat(r.stdout), / 1 copy the values of MAILPIT_BASE_URL, MAILPIT_USER, MAILPIT_PASS and MAIL_DOMAIN from the \.env of shop-e2e into \.env 2 add them under Settings → CI\/CD → Variables, MAILPIT_PASS masked /);
  assert.equal(await readFile(yaml, "utf8"), `${original}${line}\n`);
  assert.match(await readFile(join(own, ".env.example"), "utf8"), /\nMAILPIT_BASE_URL=\nMAILPIT_USER=\nMAILPIT_PASS=\nMAIL_DOMAIN=\n$/);
  assert.match(models.lastPrompt("review-plan") + models.lastSystem("planner"), /\nMailbox: each test has an address of its own and reads its letters \(the mail steps\); signUp signs up at it(\n|$)/, "the plan is made with the mailbox");
  // The mailbox is there: the next plan asks nothing of it, and the suite read at its commit stands.
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const next = await runCliWith(["plan"], own, [], env);
  assert.doesNotMatch(next.stdout, /Mailbox\n/);
  assert.match(next.stdout, /shop-e2e \(\d+ files?; read whole at [0-9a-f]+: no account found\)/);
  assert.doesNotMatch(r.stdout + r.stderr + next.stdout + models.lastPrompt("read-tests"), /mail-secret-1/);
  // No: product.yaml is left as it was.
  await writeFile(yaml, original);
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const no = await runCliWith(["plan"], own, ["n"], env);
  assert.ok(no.stdout.includes(`› ${question}`), no.stdout);
  assert.equal(await readFile(yaml, "utf8"), original);
});

test("the plan stage offers to port the admin helper of the team's tests: yes has a model draft .omniqa/admin.ts from it, with what is left to do as steps, and the plan is made with its actions; no writes nothing, and neither does a port without a draft", async () => {
  const own = await fakeProject(site.url, models);
  const team = join(await mkdtemp(join(tmpdir(), "omniqa-suite-")), "shop-e2e");
  await mkdir(join(team, "helpers"), { recursive: true });
  await writeFile(join(team, ".gitignore"), ".env\n");
  await writeFile(join(team, ".env"), "SHOP_ADMIN_PASSWORD=adm1n-secret-1\n");
  await writeFile(join(team, "helpers", "admin.ts"), 'const admin = { email: "admin@shop.test", password: process.env.SHOP_ADMIN_PASSWORD || "adm1n-secret-1" };\nexport const givePlan = async (userId: number, plan = "pro") => fetch(`${process.env.SHOP_BASE_URL}/api/admin/users/${userId}/plan`, { method: "POST", headers: { cookie: await signIn(admin) }, body: JSON.stringify({ plan }) });\n');
  await writeFile(join(team, "plan.spec.ts"), 'test("A member the admin gave a plan sees it on the home page", async () => { await givePlan(user.id); });\n');
  await gitIn(team, "init", "-q");
  await gitIn(team, "add", "-A");
  await gitIn(team, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "suite");
  const yaml = join(own, ".omniqa", "product.yaml");
  await writeFile(yaml, `${await readFile(yaml, "utf8")}test_repos: [${team}]\n`);
  const accounts = join(own, ".omniqa", "test-accounts.yaml");
  const file = join(own, ".omniqa", "admin.ts");
  const boss = { ...env, OMNIQA_BOSS_EMAIL: "admin@shop.test", OMNIQA_BOSS_PASSWORD: "b0ss-pass" };
  const draft = {
    account: "boss",
    url: "",
    signIn: 'return api.post("/login", { data: { email: account.email, password: account.password } });',
    actions: [
      { name: "give plan", does: "puts the member on a paid plan", args: [{ name: "plan", takes: "pro or team, default pro" }], run: 'return api.post(`/api/admin/users/${member.id}/plan`, { data: { plan: args.plan ?? "pro" } });' },
      { name: "delete member", does: "deletes the member's account", args: [], run: "return api.delete(`/api/admin/users/${member.id}`);" },
    ],
    notPorted: [{ name: "createNews", why: "it uploads a picture, and the client sends no file" }],
  };
  /** One `omniqa plan` with the answers typed in, and what the planner's reviewer was told. */
  const plan = async (answers: string[], vars: NodeJS.ProcessEnv, port?: unknown[]) => {
    if (port !== undefined) models.script("port-admin", port);
    models.script("planner", [decide("write_plan", devSuite), done("w")]);
    models.script("review-plan", [approve]);
    const ports = (): number => models.calls.filter((c) => c === "port-admin").length;
    const earlier = ports();
    const r = await runCliWith(["plan"], own, answers, vars);
    return { r, facts: models.lastPrompt("review-plan"), ported: ports() - earlier };
  };
  const question = "Your team's tests act as the product's admin through shop-e2e › helpers/admin.ts: write .omniqa/admin.ts from it? [Y/n] ";
  const line = String.raw`Admin actions \(\.omniqa\/admin\.ts\), run through the product's admin API, where "the member" is the account the test signed up: give plan \(plan: pro or team, default pro\): puts the member on a paid plan; delete member: deletes the member's account`;

  // Yes, in a project that has the account the helper signs in as: the file, its row, and the one thing left to do.
  await writeFile(accounts, "boss: { email: $OMNIQA_BOSS_EMAIL, password: $OMNIQA_BOSS_PASSWORD }   # role admin\n");
  models.script("read-tests", [decide("report", { accounts: [], practices: [], admin: { file: "helpers/admin.ts" } })]);
  const yes = await plan(["y"], boss, [decide("read_file", { path: "helpers/admin.ts" }), decide("write_admin", draft)]);
  assert.equal(yes.r.code, 0, yes.r.stderr);
  assert.ok(yes.r.stdout.includes(`\n  Admin\n  › ${question}`), yes.r.stdout);
  assert.match(flat(yes.r.stdout), / \.omniqa\/admin\.ts 2 actions, as boss: give plan and delete member \(2 model calls\) not ported createNews: it uploads a picture, and the client sends no file 1 read \.omniqa\/admin\.ts before a test runs it: a model drafted it from shop-e2e › helpers\/admin\.ts (?!2 )/);
  const text = await readFile(file, "utf8");
  assert.match(text, /^\/\/ What the product's admin does for a test[^]*\n {2}account: "boss",\n {2}async signIn\(api, account\) \{\n[^]*\n {4}"give plan": \{\n[^]*\n\} satisfies AdminActions;\n\n\/\/ Not ported from helpers\/admin\.ts:\n\/\/ - createNews: it uploads a picture, and the client sends no file\n$/);
  assert.match(yes.facts, new RegExp(String.raw`\n${line}\. They sign in as the account boss, on a tier where it exists\n`), "the plan is made with the file's actions");
  assert.match(models.lastPrompt("port-admin"), /password: process\.env\.SHOP_ADMIN_PASSWORD \|\| "…"/, "the helper is read with its password blanked");
  assert.doesNotMatch(yes.r.stdout + yes.r.stderr + text + models.lastPrompt("port-admin"), /adm1n-secret-1|b0ss-pass/);
  assert.deepEqual([...(await filesHolding(own, "adm1n-secret-1")), ...(await filesHolding(own, "b0ss-pass"))], []);

  // The file is there: the next plan asks nothing, and no model is asked for it.
  const next = await plan([], boss);
  assert.doesNotMatch(next.r.stdout, /\n {2}Admin\n/);
  assert.equal(next.ported, 0);
  assert.equal(await readFile(file, "utf8"), text);

  // Yes, without the account: the step that names it, and a plan that is told no test can run the actions yet.
  await rm(file);
  await rm(accounts);
  const bare = await plan(["y"], env, [decide("write_admin", { ...draft, notPorted: [] })]);
  assert.match(flat(bare.r.stdout), / \.omniqa\/admin\.ts 2 actions, as boss: give plan and delete member \(1 model call\) 1 read \.omniqa\/admin\.ts before a test runs it: a model drafted it from shop-e2e › helpers\/admin\.ts 2 add the account boss to \.omniqa\/test-accounts\.yaml: the actions sign in as it /);
  assert.match(bare.facts, new RegExp(String.raw`\n${line}\. No test can run them yet: they sign in as the account boss, which \.omniqa\/test-accounts\.yaml does not have\n`));

  // No: nothing is written, and no model is asked.
  await rm(file);
  const no = await plan(["n"], env);
  assert.ok(no.r.stdout.includes(`› ${question}`), no.r.stdout);
  assert.deepEqual([existsSync(file), no.ported], [false, 0]);
  assert.doesNotMatch(no.facts, /Admin actions/);

  // A port that ends without a draft: said in a line with how to go on, and the plan is made without the file.
  const none = await plan(["y"], env, [done("the admin API takes a token in a header")]);
  assert.equal(none.r.code, 0, none.r.stderr);
  assert.match(flat(none.r.stdout), / \.omniqa\/admin\.ts was not written: the model wrote none: the admin API takes a token in a header\. To plan the flows an admin starts, write it by hand \(docs\/reference\.md#admin-actions\)\. /);
  assert.equal(existsSync(file), false);
});

test("the plan stage offers a Mailosaur box by its server's id and its key; for a service OmniQA has no reader of it says how to read its letters in .omniqa/mailbox.ts", async () => {
  const own = await fakeProject(site.url, models);
  const team = join(await mkdtemp(join(tmpdir(), "omniqa-suite-")), "shop-e2e");
  await mkdir(join(team, "helpers"), { recursive: true });
  await writeFile(join(team, "helpers", "mailbox.ts"), "export const box = { server: process.env.MAILOSAUR_SERVER_ID, key: process.env.MAILOSAUR_API_KEY };\n");
  await gitIn(team, "init", "-q");
  await gitIn(team, "add", "-A");
  await gitIn(team, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "suite");
  const yaml = join(own, ".omniqa", "product.yaml");
  const original = `${await readFile(yaml, "utf8")}test_repos: [${team}]\n`;
  await writeFile(yaml, original);
  const stateFile = join(own, ".omniqa", "state.json");
  const stored = JSON.parse(await readFile(stateFile, "utf8"));
  stored.onboarding.answers.ci = "gitlab";
  await writeFile(stateFile, JSON.stringify(stored));
  const mailosaur = { service: "Mailosaur", file: "helpers/mailbox.ts", url: "", user: "", password: "MAILOSAUR_API_KEY", id: "MAILOSAUR_SERVER_ID", domain: "", start: "" };
  models.script("read-tests", [decide("report", { accounts: [], practices: [], mailbox: mailosaur })]);
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const r = await runCliWith(["plan"], own, ["y"], env);
  const line = 'mailbox: { service: mailosaur, server: $MAILOSAUR_SERVER_ID, key: $MAILOSAUR_API_KEY, address: "omniqa_{random}@$MAILOSAUR_SERVER_ID.mailosaur.net" }';
  assert.ok(r.stdout.includes("\n  Mailbox\n  › Your team's tests read mail through Mailosaur (MAILOSAUR_SERVER_ID, MAILOSAUR_API_KEY): use the same mailbox? [Y/n] "), r.stdout);
  assert.match(flat(r.stdout), new RegExp(rx(`.omniqa/product.yaml ${line}`)));
  assert.match(flat(r.stdout), / 1 copy the values of MAILOSAUR_SERVER_ID and MAILOSAUR_API_KEY from the \.env of shop-e2e into \.env 2 add them under Settings → CI\/CD → Variables, MAILOSAUR_API_KEY masked /);
  assert.equal(await readFile(yaml, "utf8"), `${original}${line}\n`);
  assert.match(await readFile(join(own, ".env.example"), "utf8"), /\nMAILOSAUR_SERVER_ID=\nMAILOSAUR_API_KEY=\n$/);
  assert.match(models.lastSystem("planner"), /\nMailbox: each test has an address of its own and reads its letters/, "the plan is made with the mailbox");
  // A service OmniQA has no reader of: what to write and where, and product.yaml as it was.
  await writeFile(yaml, original);
  await writeFile(join(team, "helpers", "mailbox.ts"), "export const box = { url: process.env.TESTMAIL_URL, key: process.env.TESTMAIL_KEY };\n");
  await gitIn(team, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "another service");
  models.script("read-tests", [decide("report", { accounts: [], practices: [], mailbox: { ...mailosaur, service: "Testmail", url: "TESTMAIL_URL", password: "TESTMAIL_KEY", id: "", domain: "MAIL_DOMAIN" } })]);
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const other = await runCliWith(["plan"], own, ["y"], env);
  assert.match(flat(other.stdout), new RegExp(rx(`Mailbox Your team's tests read mail through Testmail (shop-e2e › helpers/mailbox.ts), which OmniQA has no reader of. To plan the flows a letter proves: 1 write .omniqa/mailbox.ts, which reads a test's letters (docs/reference.md#a-mailbox) 2 add mailbox: { service: custom, address: "omniqa_{random}@$MAIL_DOMAIN" } to .omniqa/product.yaml `)), other.stdout);
  assert.equal(await readFile(yaml, "utf8"), original);
});

test("the plan stage writes OmniQA's own GitHub workflows again with the variables the product now reads, so that their jobs get them: an account's, then the mailbox's beside them, and what is left to do is the secrets' page; a workflow changed since OmniQA wrote it is left as it is, with the lines to add", async () => {
  const own = await fakeProject(site.url, models);
  const DEV = ".github/workflows/omniqa-dev.yml";
  const workflow = join(own, DEV);
  const stored = storedAnswers((await readState(own)).onboarding?.answers) as Answers;
  const rendered = (...names: string[]): string => ciFiles(stored, { root: "", dir: "" }, ["OPENAI_API_KEY", ...names])[DEV] as string;
  assert.equal(await readFile(workflow, "utf8"), rendered(), "the fixture's workflow is the one init wrote");
  const plan = async (input: string[] = []): Promise<string> => {
    models.script("planner", [decide("write_plan", devSuite), done("w")]);
    models.script("review-plan", [approve]);
    const r = await runCliWith(["plan"], own, input, { ...env, OMNIQA_DEMO_PASSWORD: "pw-secret-1" });
    assert.doesNotMatch(r.stdout + r.stderr, /pw-secret-1/);
    return r.stdout;
  };
  const PAGE = "under Settings → Secrets and variables → Actions";

  // An account its owner added to the file: the tier's jobs are given its variables.
  const accounts = join(own, ".omniqa", "test-accounts.yaml");
  await writeFile(accounts, "demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }   # role member\n");
  const first = await plan();
  assert.equal(await readFile(workflow, "utf8"), rendered("OMNIQA_DEMO_EMAIL", "OMNIQA_DEMO_PASSWORD"));
  assert.ok(first.includes(`\n  Workflows\n    ${DEV}  passes OMNIQA_DEMO_EMAIL and OMNIQA_DEMO_PASSWORD to its jobs\n`), first);
  assert.match(flat(first), new RegExp(rx(` to its jobs 1 add the secrets OMNIQA_DEMO_EMAIL and OMNIQA_DEMO_PASSWORD ${PAGE}, each with the value it has in .env `)));

  // The mailbox the team's tests read comes next: its names stand beside the ones the workflow passes already.
  const team = join(await mkdtemp(join(tmpdir(), "omniqa-suite-")), "shop-e2e");
  await mkdir(join(team, "helpers"), { recursive: true });
  await writeFile(join(team, "helpers", "mailbox.ts"), "export const mailbox = { url: process.env.MAILPIT_BASE_URL };\nexport const address = (tag: string) => `shop_${tag}@${process.env.MAIL_DOMAIN}`;\n");
  await writeFile(join(team, "confirm.spec.ts"), 'test("A new member confirms the email", async () => { await readLetter(address("c")); });\n');
  await gitIn(team, "init", "-q");
  await gitIn(team, "add", "-A");
  await gitIn(team, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "suite");
  const yaml = join(own, ".omniqa", "product.yaml");
  await writeFile(yaml, `${await readFile(yaml, "utf8")}test_repos: [${team}]\n`);
  models.script("read-tests", [decide("report", { accounts: [], practices: [], mailbox: { service: "Mailpit", file: "helpers/mailbox.ts", url: "MAILPIT_BASE_URL", user: "", password: "", id: "", domain: "MAIL_DOMAIN", start: "shop" } })]);
  const second = await plan(["y"]);
  assert.equal(await readFile(workflow, "utf8"), rendered("OMNIQA_DEMO_EMAIL", "OMNIQA_DEMO_PASSWORD", "MAILPIT_BASE_URL", "MAIL_DOMAIN"));
  // The mailbox's own steps end with the values of .env: the secrets' page is said once, under the workflow that now reads them.
  assert.match(flat(second), new RegExp(rx(` 1 copy the values of MAILPIT_BASE_URL and MAIL_DOMAIN from the .env of shop-e2e into .env Workflows ${DEV} passes MAILPIT_BASE_URL and MAIL_DOMAIN to its jobs 1 add the secrets MAILPIT_BASE_URL and MAIL_DOMAIN ${PAGE}, each with the value it has in .env `)));

  // Nothing new to pass: nothing is written and nothing is said.
  assert.doesNotMatch(await plan(), /Workflows/);

  // A workflow with a line of its owner's is theirs: it is left, and the lines it lacks are printed to paste.
  const mine = `${await readFile(workflow, "utf8")}# a line of my own\n`;
  await writeFile(workflow, mine);
  await writeFile(accounts, `${await readFile(accounts, "utf8")}pro: { email: "pro@shop.test", password: $SHOP_PRO_PASSWORD }   # role member\n`);
  const fourth = await plan();
  assert.equal(await readFile(workflow, "utf8"), mine);
  assert.match(flat(fourth), new RegExp(rx(` Workflows 1 add the secret SHOP_PRO_PASSWORD ${PAGE}, with the value it has in .env 2 add to ${DEV}, under env: in each of its jobs (the file was changed since OmniQA wrote it, so it is left as it is): SHOP_PRO_PASSWORD: \${{ secrets.SHOP_PRO_PASSWORD }} `)));
  assert.ok(fourth.includes("\n          SHOP_PRO_PASSWORD: ${{ secrets.SHOP_PRO_PASSWORD }}\n"), fourth);
});

test("where no test account is found, a suite of the team's that was not read whole is named as such, not among what was looked in", async () => {
  const own = await fakeProject(site.url, models);
  const team = join(await mkdtemp(join(tmpdir(), "omniqa-suite-")), "shop-e2e");
  await mkdir(join(team, "e2e"), { recursive: true });
  await writeFile(join(team, "e2e", "pay.spec.ts"), 'test("A buyer pays", async () => { await signIn(accounts.buyer); });\n');
  await gitIn(team, "init", "-q");
  await gitIn(team, "add", "-A");
  await gitIn(team, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "suite");
  const yaml = join(own, ".omniqa", "product.yaml");
  await writeFile(yaml, `${await readFile(yaml, "utf8")}test_repos: [${team}]\n`);
  const refused = decide("report", { accounts: [{ name: "buyer" }], practices: [] });
  models.script("read-tests", [refused, refused]);
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const r = await runCliWith(["plan"], own, ["y"], env);
  assert.match(r.stdout, new RegExp(words("shop-e2e (1 file; not read whole: its report was refused: $.accounts[0].file is required, and 4 more problems)")), r.stdout);
  assert.match(r.stdout, new RegExp(`\\n  Test accounts\\n    ${words("No test account found in the repository or the documents; shop-e2e was not read whole (the tests row above says why).")}\\n`), r.stdout);
});

test("at a terminal the plan stage waits where no test account is found: an account added to .omniqa/test-accounts.yaml before Enter is one the plan is made with", async () => {
  const own = await fakeProject(site.url, models);
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const lines: string[] = [];
  const asked: string[] = [];
  const reader: LineReader = {
    question: async (prompt) => {
      asked.push(prompt);
      // The first question is the wait: the account is added while it waits. The second is the approval, left unanswered.
      if (asked.length > 1) return undefined;
      await writeFile(join(own, ".omniqa", "test-accounts.yaml"), "late: { email: $OMNIQA_LATE_EMAIL, password: $OMNIQA_LATE_PASSWORD }   # role member\n");
      return "";
    },
    close: () => undefined,
  };
  const code = await runStages(own, "plan", { reader, out: (l) => lines.push(l), log: () => undefined, command: "init", terminal: true });
  assert.equal(code, 0, lines.join("\n"));
  // The block is the accounts' own: what the look found, what to do now, and the line the Enter is typed on. The account added meanwhile signs in, so nothing more is said of it there: its variables are the workflow's to pass.
  const at = lines.indexOf("  Test accounts");
  assert.deepEqual(lines.slice(at - 1, at + 11), ["", "  Test accounts", "    No test account found in the repository or the documents.", "    Add accounts to .omniqa/test-accounts.yaml now and press Enter, or press Enter to go on as a", "    guest only.", "", ...WORKFLOWS("OMNIQA_LATE_EMAIL", "OMNIQA_LATE_PASSWORD"), `${PLANNING}up to 3 rounds`], lines.join("\n"));
  assert.deepEqual(asked, ["  › ", APPROVE]);
  assert.match(models.lastPrompt("review-plan"), /\nSign-in: a test signs in as a product\.yaml account \(late\) through its login step/);
  assert.match(await readFile(join(own, ".env.example"), "utf8"), /\nOMNIQA_LATE_EMAIL=\nOMNIQA_LATE_PASSWORD=\n$/);
});

test("an account that holds nothing to prove who it is, neither a password nor a one-time code, is kept and said once where the plan is made: no test signs in as it, and the planner and its reviewer are told so", async () => {
  const own = await fakeProject(site.url, models);
  await writeFile(join(own, ".omniqa", "test-accounts.yaml"), "mailed: { email: $OMNIQA_MAILED_EMAIL }   # a link is sent to its mailbox\nsms: { phone: $OMNIQA_SMS_PHONE, code: $OMNIQA_SMS_CODE }\n");
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const lines: string[] = [];
  const reader: LineReader = { question: async () => undefined, close: () => undefined };
  // The keys step stops it: the accounts' variables are not in .env.
  assert.equal(await runStages(own, "plan", { reader, out: (l) => lines.push(l), log: () => undefined, command: "plan", approve: true }), 1, lines.join("\n"));
  const at = lines.indexOf("  Test accounts");
  assert.deepEqual(lines.slice(at - 1, at + 5), ["", "  Test accounts", "    mailed  no password and no one-time code, so no test signs in as it; where the product takes a", "            fixed code for testing, add code: $NAME to the account's line in", "            .omniqa/test-accounts.yaml", ""], lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("No signed-in page is tested")), "the project has accounts");
  assert.match(models.lastPrompt("review-plan"), /\nSign-in: a test signs in as a product\.yaml account \(sms\) through its login step; a case names the account in its preconditions \(account sms\)\. No test signs in as mailed: it holds no password and no one-time code\.\n/);
  assert.ok(`${lines.join("\n")}\n`.endsWith(keys("OMNIQA_MAILED_EMAIL", "OMNIQA_SMS_PHONE", "OMNIQA_SMS_CODE")), lines.join("\n"));
});

test("accounts added after the plan was made: omniqa test and omniqa plan say so and do what they were asked; omniqa init on a project whose onboarding is done goes back to the plan stage for one round on top of the plan as it stands, then the keys step for the new variables, and the knowledge build is owed for their walks", async () => {
  const own = await fakeProject(site.url, models);
  const member = { ...goodCase, title: "A member sees their orders", preconditions: "account pro (member)" };
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  assert.equal((await runCliWith(["plan", "--approve"], own, [], env)).code, 0);
  assert.deepEqual((await readState(own)).plan?.accounts, [], "the plan's round records the accounts it was made with: none");
  // The onboarding is done and the knowledge built, by a build that kept no list of accounts; a week later two accounts are added.
  await recordKnowledge(own, { builtAt: "2026-11-01T00:00:00.000Z", commit: "no-repo" });
  await recordOnboarding(own, "done");
  await writeFile(join(own, ".omniqa", "test-accounts.yaml"), "pro: { email: $OMNIQA_PRO_EMAIL, password: $OMNIQA_PRO_PASSWORD }   # role member\nadmin: { email: $OMNIQA_ADMIN_EMAIL, password: $OMNIQA_ADMIN_PASSWORD }   # role admin\n");
  const values = { OMNIQA_PRO_EMAIL: "pro@example.test", OMNIQA_PRO_PASSWORD: "pro-secret", OMNIQA_ADMIN_EMAIL: "admin@example.test", OMNIQA_ADMIN_PASSWORD: "admin-secret" };
  const sentence = "2 accounts were added since the plan was made (pro, admin)";
  const ran = await runCliWith(["test", "--pass-with-no-tests"], own, [], { ...env, ...values });
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.ok(ran.stderr.includes(`omniqa test: ${sentence}: run omniqa init\n`), ran.stderr);

  models.script("planner", [decide("write_plan", { suites: [{ ...devSuite.suites[0], cases: [...devSuite.suites[0]!.cases, member] }] }), done("w")]);
  models.script("review-plan", [approve]);
  const init = await runCliWith(["init"], own, ["y"], env);
  // Their variables are not in .env: the keys step stops there, and the next omniqa init goes on from it.
  assert.equal(init.code, 1, init.stdout + init.stderr);
  assert.match(init.stdout, new RegExp(`^omniqa init: resuming at stage plan: 2 accounts were added since the plan was made \\(pro, admin\\)\\n${rx(stage(1, "Plan"))}\\n  Groundwork\\n[\\s\\S]*\\n\\n${rx(PLANNING)}1 round with your feedback\\n${rx(round(1, "1 suite, 2 cases in 2 calls", "✔ approve", "home route listed"))}\\n\\n  Plan  tests/plan\\.md\\n    suites    1\\n    cases     2\\n[\\s\\S]*?\\n    reviewer  [^\\n]*\\n${rx(stage(2, "Approval"))}\\n${rx(APPROVE)}${rx(APPROVED)}\\n${rx(stage(3, "Keys", "omniqa doctor"))}`));
  assert.ok(init.stdout.endsWith(keys("OMNIQA_PRO_EMAIL", "OMNIQA_PRO_PASSWORD", "OMNIQA_ADMIN_EMAIL", "OMNIQA_ADMIN_PASSWORD")), init.stdout);
  assert.doesNotMatch(init.stdout, /Test accounts|Found a test account|No test account found|No signed-in page is tested/, "accounts are known, and each signs in: nothing is looked for and nothing is said of them");
  assert.match(models.lastPrompt("planner"), /Feedback on your previous plan: 2 accounts were added since the plan was made \(pro, admin\): plan the cases they allow, and keep every case of the plan as it is\n\nYour previous plan \(tests\/plan\.md\):\n/);
  const cases = parsePlan(await readFile(join(own, "tests", "plan.md"), "utf8")).suites[0]!.cases;
  assert.deepEqual(cases.map((c) => [c.id, c.title]), [["shop-1", "A guest sees the shop"], ["shop-2", "A member sees their orders"]], "the case that was there keeps its id");
  let s = await readState(own);
  assert.deepEqual([s.onboarding?.stage, s.plan?.accounts, s.knowledge?.accounts], ["keys", ["pro", "admin"], []], "the knowledge is known to be built without them");
  assert.match(await readFile(join(own, ".env.example"), "utf8"), /\nOMNIQA_PRO_EMAIL=\nOMNIQA_PRO_PASSWORD=\nOMNIQA_ADMIN_EMAIL=\nOMNIQA_ADMIN_PASSWORD=\n$/);
  assert.doesNotMatch(init.stdout + init.stderr, /pro-secret|admin-secret/);

  // With the values in .env the keys step passes, and sends the project to the knowledge stage though a build exists: its walks were made without them.
  await writeFile(join(own, ".env"), `OPENAI_API_KEY=fake\n${Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join("")}`);
  const lines: string[] = [];
  const reader: LineReader = { question: async () => undefined, close: () => undefined };
  assert.equal(await runStages(own, "keys", { reader, out: (l) => lines.push(l), log: () => undefined, command: "plan" }), 0, lines.join("\n"));
  assert.equal(lines.at(-1), "Next: omniqa init runs the knowledge build (stage knowledge), or omniqa knowledge build.");
  assert.equal((await readState(own)).onboarding?.stage, "knowledge");

  // omniqa plan says it too, then plans: its round is made with the account, so only the walk is still owed, which a done project's init goes back for.
  await recordOnboarding(own, "done");
  await writeFile(join(own, ".omniqa", "test-accounts.yaml"), `${await readFile(join(own, ".omniqa", "test-accounts.yaml"), "utf8")}late: { email: $OMNIQA_PRO_EMAIL, password: $OMNIQA_PRO_PASSWORD }\n`);
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const planned = await runCliWith(["plan", "--approve"], own, [], env);
  assert.equal(planned.code, 0, planned.stdout + planned.stderr);
  assert.ok(planned.stdout.startsWith(`1 account was added since the plan was made (late): run omniqa init\n${stage(1, "Plan")}\n  Groundwork\n`), planned.stdout);
  assert.match(planned.stdout, /\n  no problems\nNext: omniqa init runs the knowledge build \(stage knowledge\), or omniqa knowledge build\.\n$/);
  s = await readState(own);
  assert.deepEqual([s.onboarding?.stage, s.plan?.accounts, s.knowledge?.accounts], ["done", ["pro", "admin", "late"], []]);
  // (The key is taken away so that this init stops before the build: where it goes back to is what is looked at.)
  await writeFile(join(own, ".env"), "OPENAI_API_KEY=fake\n");
  const walk = await runCliWith(["init"], own, [], env);
  assert.equal(walk.code, 1, walk.stdout + walk.stderr);
  assert.ok(walk.stdout.startsWith(`omniqa init: resuming at stage keys: the knowledge was built before 3 accounts were added (pro, admin, late)\n${stage(3, "Keys", "omniqa doctor")}`), walk.stdout);
});

test("omniqa init waits at stage plan for the model key: Enter re-reads .env and the stage goes on", async () => {
  const fresh = await fakeProject(site.url, models);
  await writeFile(join(fresh, ".env"), "");
  models.script("planner", [decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [{ ...goodCase }] }] }), done("w")]);
  models.script("review-plan", [approve]);
  const child = spawn(process.execPath, ["--no-env-file", cliPath, "init"], { cwd: fresh, env: cleanEnv });
  let stdout = "";
  child.stdout.on("data", (c: Buffer) => {
    stdout += c.toString();
    // the key arrives while init waits; Enter, then EOF leaves the plan as a draft
    if (stdout.endsWith("=<your key for " + models.url + ">\n  › ")) void writeFile(join(fresh, ".env"), "OPENAI_API_KEY=fake\n").then(() => child.stdin.end("\n"));
  });
  const code = await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(code, 0, stdout);
  assert.match(stdout, new RegExp(`^omniqa init: resuming at stage plan\\n\\n  Model key\\n  Add this line to \\.env \\(cp \\.env\\.example \\.env makes one\\)\\. Then press Enter; Ctrl-D stops here\\.\\n    OPENAI_API_KEY=<your key for ${rx(models.url)}>\\n  › ${rx(stage(1, "Plan"))}\\n  Groundwork\\n[\\s\\S]*${rx(APPROVE)}  Plan left as a draft`));
});

test("omniqa init at stage plan names the key the provider refused, and how to choose another provider", async () => {
  const fresh = await fakeProject(site.url, models);
  models.fail(401);
  try {
    const r = await runCliWith(["init"], fresh, [], env);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const url = models.url.replace(/[.]/g, "\\.");
    assert.match(r.stdout, new RegExp(`\\nomniqa init: stage plan failed: ${url} refused the key in OPENAI_API_KEY \\(HTTP 401\\): the writer model fake needs a key for that API there; ${url}/chat/completions answered HTTP 401: [^\\n]*; fix the key in \\.env and run omniqa init again, or run omniqa init --force to choose another provider\\n$`));
  } finally {
    models.fail(undefined);
  }
});

test("missingEnvNames lists model keys, account vars and device tokens, and git-host tokens only inside a git repository, as the doctor does", async () => {
  // A project of its own: loadConfig imports omniqa.config.ts once per path, so an edited config in `dir` would not be seen here.
  const own = await fakeProject(site.url, models);
  await rm(join(own, ".git"), { recursive: true }); // init made it a repository; the first check is outside one
  const config = await readFile(join(own, "omniqa.config.ts"), "utf8");
  await writeFile(join(own, "omniqa.config.ts"), config.replace("export default defineConfig({", 'export default defineConfig({\n  gitHosts: { gitlab: { tokenEnv: "GL_TOKEN" } },\n  devices: { android: { runner: "remote", url: "https://devbox/agent-device" } },'));
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\naccounts:\n  free: { email: $OMNIQA_FREE_EMAIL, password: $OMNIQA_FREE_PASSWORD }   # the values live in .env\n  # paid: { email: $OMNIQA_PAID_EMAIL }\n`);
  assert.deepEqual(await missingEnvNames(own, { OPENAI_API_KEY: "fake", OMNIQA_FREE_EMAIL: "e" }), ["OMNIQA_FREE_PASSWORD", "AGENT_DEVICE_DAEMON_AUTH_TOKEN"], "outside a repository persistence is off, so its token is not needed");
  await gitIn(own, "init", "-q");
  assert.deepEqual(await missingEnvNames(own, { OPENAI_API_KEY: "fake", OMNIQA_FREE_EMAIL: "e", AGENT_DEVICE_DAEMON_AUTH_TOKEN: "t" }), ["OMNIQA_FREE_PASSWORD", "GL_TOKEN"]);
  // The variables of an account in .omniqa/test-accounts.yaml are the project's as those of product.yaml are.
  await writeFile(join(own, ".omniqa", "test-accounts.yaml"), "demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }   # role member\n");
  assert.deepEqual(await missingEnvNames(own, { OPENAI_API_KEY: "fake", OMNIQA_FREE_EMAIL: "e", OMNIQA_FREE_PASSWORD: "p", AGENT_DEVICE_DAEMON_AUTH_TOKEN: "t", GL_TOKEN: "g", OMNIQA_DEMO_EMAIL: "d" }), ["OMNIQA_DEMO_PASSWORD"]);
});

test("the keys gate goes on in the repository omniqa init made, which has no remote yet", async () => {
  // A project of its own (loadConfig imports omniqa.config.ts once per path), with the changelog init writes for a product repository.
  const own = await fakeProject(site.url, models);
  const config = await readFile(join(own, "omniqa.config.ts"), "utf8");
  await writeFile(join(own, "omniqa.config.ts"), config.replace("export default defineConfig({", 'export default defineConfig({\n  changelog: { host: "github", repo: "shop/web", branch: "main" },'));
  const lines: string[] = [];
  const reader: LineReader = { question: async () => undefined, close: () => undefined };
  const code = await runStages(own, "keys", { reader, out: (l) => lines.push(l), log: () => undefined, command: "plan" });
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(lines.includes('  --  no git remote "origin": persistence and the changelog need one (git remote add origin <url>)'), lines.join("\n"));
  assert.deepEqual(lines.slice(-2), ["  no problems", "Next: omniqa init runs the knowledge build (stage knowledge), or omniqa knowledge build."]);
  assert.equal((await state(own)).onboarding?.stage, "knowledge");
});

test("the plan reviewer sees every knowledge file in its outline, scheme.md and xref.md included, when there are hundreds of them", async () => {
  const own = await fakeProject(site.url, models);
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n`);
  const knowledge = join(own, ".omniqa", "knowledge");
  await mkdir(join(knowledge, "crawl"), { recursive: true });
  for (let i = 0; i < 500; i++) await writeFile(join(knowledge, "crawl", `some-longer-page-name-${String(i).padStart(3, "0")}.md`), `# /page-${i} — Page ${i}\n\n### Page\n\n- route: /page-${i}\n`);
  await writeFile(join(knowledge, "scheme.md"), "# Product scheme: Shop\n\n## Overview\n\nA shop.\n\n## Parts\n\n- **web** (frontend): pages (source: crawl/page-000.md)\n");
  await writeFile(join(knowledge, "xref.md"), "# Cross-reference\n\n## Endpoints to handlers\n\n| a | b | c | d |\n");
  const config = await loadConfig(own);
  const product = await loadProduct(own, env);
  const transcript = await openTranscript(join(own, ".omniqa", "runs"), "plan-outline.jsonl");
  const planner = await createPlanner({ cwd: own, env, config, product, models: createModels(config.models, { env }), transcript });
  try {
    const facts = await planner.facts();
    assert.match(facts, /\n- scheme\.md › Overview; Parts\n- xref\.md › Endpoints to handlers$/);
    assert.match(facts, /\n- crawl\/some-longer-page-name-499\.md\n/);
  } finally {
    planner.close();
  }
});

test("a re-plan keeps the id, the written and skipped statuses of the cases whose titles match, re-appends a dropped skipped case, and the planner is told which titles the user excluded", async () => {
  const own = await fakeProject(site.url, models);
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n`);
  await mkdir(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(own, ".omniqa", "knowledge", "crawl", "home.md"), "# / — Shop\n\n### Page\n\n- route: /\n");
  const previous = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [
    { title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] },
    { title: "A guest reads the about page", type: "e2e", priority: "P2", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/about"] },
  ] }] }, { product: "Shop", date: "2026-10-22" });
  previous.suites[0]!.cases[0]!.status = "written";
  previous.suites[0]!.cases[0]!.file = "tests/shop.e2e.ts";
  previous.suites[0]!.cases[1]!.status = "skipped";
  await writePlan(join(own, "tests", "plan.md"), previous);
  const shopCase = { title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] };
  models.script("planner", [decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [{ ...shopCase, title: "A guest searches the shop" }, shopCase] }] }), done("w")]);
  const config = await loadConfig(own);
  const product = await loadProduct(own, env);
  const transcript = await openTranscript(join(own, ".omniqa", "runs"), "plan-carry.jsonl");
  const planner = await createPlanner({ cwd: own, env, config, product, models: createModels(config.models, { env }), transcript });
  try {
    const plan = await planner.draft("add search", previous);
    // The planner put the new case first: the written one keeps shop-1, the id in its test's title, and the new one takes the next free number.
    assert.deepEqual(plan.suites[0]!.cases.map((c) => [c.id, c.title, c.status, c.file]), [["shop-3", "A guest searches the shop", "planned", undefined], ["shop-1", "A guest sees the shop", "written", "tests/shop.e2e.ts"], ["shop-2", "A guest reads the about page", "skipped", undefined]]);
    assert.match(models.lastPrompt("planner"), /\n\nExcluded by the user on the plan review page \(do not plan these again\):\n- A guest reads the about page\n/);
    assert.match(await readFile(join(own, "tests", "plan.md"), "utf8"), /\| shop-2 \| A guest reads the about page \|[^\n]*\| skipped \| none \|\n/);
  } finally {
    planner.close();
  }
});

/** A plan's suites as their slugs, and their cases as id, title and status. */
const planRows = (p: Plan) => p.suites.map((x) => [x.slug, x.cases.map((c) => [c.id, c.title, c.status])]);

test("a plan too long for one answer is written in parts: add_suites adds to what write_plan wrote, a suite named again takes the cases, a case of the plan before keeps its id and status, and add_suites first is refused", async () => {
  const own = await fakeProject(site.url, models);
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n`);
  await mkdir(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(own, ".omniqa", "knowledge", "crawl", "home.md"), "# / — Shop\n\n### Page\n\n- route: /\n");
  const shopCase = { title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] };
  const aboutCase = { ...shopCase, title: "A guest reads the about page", routes: ["/about"] };
  const onDisk = buildPlan({ suites: [{ slug: "about", title: "About", cases: [aboutCase] }] }, { product: "Shop", date: "2026-10-22" });
  onDisk.suites[0]!.cases[0]!.status = "written";
  onDisk.suites[0]!.cases[0]!.file = "tests/about.e2e.ts";
  await writePlan(join(own, "tests", "plan.md"), onDisk);
  models.script("planner", [
    decide("add_suites", { suites: [{ slug: "shop", title: "Shop", cases: [shopCase] }] }),
    decide("write_plan", suites(shopCase)),
    decide("add_suites", { suites: [{ slug: "shop", title: "Shop", cases: [{ ...shopCase, title: "A guest searches the shop" }] }, { slug: "about", title: "About", cases: [aboutCase] }], leftOut: ["Orders: seeing them takes a member. An account would allow it."] }),
    done("w"),
  ]);
  const config = await loadConfig(own);
  const transcript = await openTranscript(join(own, ".omniqa", "runs"), "plan-parts.jsonl");
  const planner = await createPlanner({ cwd: own, env, config, product: await loadProduct(own, env), models: createModels(config.models, { env }), transcript });
  try {
    const plan = await planner.draft();
    // The written case came in the second part: its status is carried from the plan the round started from, not from the first part.
    const want = [["shop", [["shop-1", "A guest sees the shop", "planned"], ["shop-2", "A guest searches the shop", "planned"]]], ["about", [["about-1", "A guest reads the about page", "written"]]]];
    assert.deepEqual(planRows(plan), want);
    assert.deepEqual(planRows(parsePlan(await readFile(join(own, "tests", "plan.md"), "utf8"))), want);
    assert.deepEqual(planner.leftOut(), ["Orders: seeing them takes a member. An account would allow it."]);
    const steps = (await readFile(transcript.file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { tool?: string; result?: string; error?: string }).filter((l) => l.tool === "add_suites");
    assert.equal(steps[0]!.error, "add_suites failed: no plan written in this round yet: write_plan takes the first suites, add_suites the rest");
    assert.match(String(steps[1]!.result), /^plan written: 2 suites, 3 cases /);
  } finally {
    planner.close();
  }
});

/** A draft of the shop's suite: a case for each title, all with these tags and this knowledge. */
const shopCases = (tags: string[], titles: string[], knowledge = goodCase.knowledge) => ({ suites: [{ slug: "shop", title: "Shop", cases: titles.map((title) => ({ ...goodCase, title, tags, knowledge })) }] });
const hasTwoTags = (title: string): string => `case "${title}" of suite shop has 2 tags: give it one, the area of the product it belongs to most`;
const citesNoFile = (id: string): string => `case ${id}: knowledge file crawl/nope.md does not exist under .omniqa/knowledge`;

test("a case of the planner's carries one tag: over an older plan whose cases carry several, write_plan and add_suites refuse a case with two until it has one, in one refusal with whatever else the plan breaks (a second in a row ends the planner's run), and a case that has its test keeps the tags of its row, which its file carries", async () => {
  const own = await fakeProject(site.url, models);
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n`);
  await mkdir(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(own, ".omniqa", "knowledge", "crawl", "home.md"), "# / — Shop\n\n### Page\n\n- route: /\n");
  const [sees, empties, reads] = ["A guest sees the shop", "A guest empties the cart", "A guest reads the about page"] as const;
  const older = buildPlan(shopCases(["@shop", "@cart"], [sees, empties]) as Parameters<typeof buildPlan>[0], { product: "Shop", date: "2026-10-22" });
  Object.assign(older.suites[0]!.cases[0]!, { status: "written", file: "tests/dev/e2e/shop.e2e.ts" });
  await writePlan(join(own, "tests", "plan.md"), older);
  models.script("planner", [
    decide("write_plan", shopCases(["@shop", "@cart"], [sees, empties], ["crawl/nope.md"])),
    decide("write_plan", shopCases(["@shop"], [sees, empties])),
    decide("add_suites", shopCases(["@shop", "cart"], [reads], ["crawl/nope.md"])),
    decide("add_suites", shopCases(["@shop"], [reads])),
    done("w"),
  ]);
  const config = await loadConfig(own);
  const transcript = await openTranscript(join(own, ".omniqa", "runs"), "plan-one-tag.jsonl");
  const planner = await createPlanner({ cwd: own, env, config, product: await loadProduct(own, env), models: createModels(config.models, { env }), transcript });
  try {
    const plan = await planner.draft("add the about page", older);
    assert.match(models.lastPrompt("planner"), /\n\| shop-2 \| A guest empties the cart \|[^\n]*\| @shop @cart \|/, "the plan it revises is shown to it as it is");
    const errors = (await readFile(transcript.file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { error?: string }).flatMap((l) => l.error ?? []);
    assert.deepEqual(errors, [
      `write_plan failed: ${hasTwoTags(sees)}; ${hasTwoTags(empties)}; ${citesNoFile("shop-1")}; ${citesNoFile("shop-2")}`,
      `add_suites failed: ${hasTwoTags(reads)}; case "${reads}" of suite shop: the tag "cart" must be @ and lowercase letters, digits and dashes (@auth, @check-out); ${citesNoFile("shop-3")}`,
    ]);
    const want = [["shop-1", "written", ["@shop", "@cart"]], ["shop-2", "planned", ["@shop"]], ["shop-3", "planned", ["@shop"]]];
    assert.deepEqual(plan.suites[0]!.cases.map((c) => [c.id, c.status, c.tags]), want);
    assert.deepEqual(parsePlan(await readFile(join(own, "tests", "plan.md"), "utf8")).suites[0]!.cases.map((c) => [c.id, c.status, c.tags]), want);
  } finally {
    planner.close();
  }
});

test("the planner keeps what its last accepted write_plan left out: more than eight lines are cut to the first eight and it is told so, a refused call changes nothing, and the next draft starts with none", async () => {
  const own = await fakeProject(site.url, models);
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n`);
  await mkdir(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(own, ".omniqa", "knowledge", "crawl", "home.md"), "# / — Shop\n\n### Page\n\n- route: /\n");
  const many = Array.from({ length: 10 }, (_, i) => `Thing ${i + 1}: no test can do it here. A switch of .omniqa/product.yaml would allow it.`);
  const unanchored = { suites: [{ slug: "shop", title: "Shop", cases: [{ ...goodCase, knowledge: ["crawl/nope.md"] }] }], leftOut: ["Said with a plan that was refused."] };
  models.script("planner", [decide("write_plan", { ...devSuite, leftOut: many }), decide("write_plan", unanchored), done("w"), decide("write_plan", devSuite), done("w")]);
  const config = await loadConfig(own);
  const transcript = await openTranscript(join(own, ".omniqa", "runs"), "plan-left-out.jsonl");
  const planner = await createPlanner({ cwd: own, env, config, product: await loadProduct(own, env), models: createModels(config.models, { env }), transcript });
  try {
    assert.deepEqual(planner.leftOut(), [], "before a draft");
    const first = await planner.draft();
    assert.deepEqual(planner.leftOut(), many.slice(0, 8));
    const steps = (await readFile(transcript.file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { tool?: string; result?: string; error?: string }).filter((l) => l.tool === "write_plan");
    assert.match(String(steps[0]!.result), /^plan written: 1 suite, 1 case \([^)\n]*\); 0 of 1 written; left out: the first 8 of 10 lines kept for the user$/);
    assert.match(String(steps[1]!.error), /^write_plan failed: case shop-1: knowledge file crawl\/nope\.md does not exist/);
    // The revision is shown the lines beside the plan they belong to, and writes a plan that leaves nothing out.
    await planner.draft("the switch is on now", first, planner.leftOut());
    assert.match(models.lastPrompt("planner"), /\n\| shop-1 \| A guest sees the shop \|[^\n]*\n\nLeft out of your previous plan \(leftOut\):\n- Thing 1: [^\n]*\n(- Thing \d: [^\n]*\n){7}Tool calls so far:\n/);
    assert.deepEqual(planner.leftOut(), []);
    assert.doesNotMatch(await readFile(join(own, "tests", "plan.md"), "utf8"), /Thing 1|left out/i, "tests/plan.md holds the suites alone");
  } finally {
    planner.close();
  }
});

test("stage tests asks whether to review the plan in the browser; n (or EOF) skips the page", async () => {
  await recordOnboarding(dir, "tests");
  const r = await runCliWith(["init"], dir, ["n"]);
  // (The unscripted writer fails the case after the question: the exit code is that, not the question's.)
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^omniqa init: resuming at stage tests\nReview the plan in your browser\? \[Y\/n\] /);
  assert.doesNotMatch(r.stdout, /Plan review: open/);
  const eof = await runCliWith(["init"], dir, []);
  assert.equal(eof.code, 1, eof.stdout + eof.stderr);
  assert.doesNotMatch(eof.stdout, /Plan review: open/);
});

test("stage tests runs the writer for the dev tier after the review question, prints the commands per tier and moves to done; done says so again", async () => {
  const shop = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest reads about", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/", "/about"] }] }] }, { product: "Shop", date: "2026-10-22" });
  await writePlan(join(dir, "tests", "plan.md"), shop);
  await recordOnboarding(dir, "tests");
  models.script("write-tests", [decide("open_session", {}), decide("do", { intent: 'click "About"' }), decide("assert", { claim: "about us is shown" }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "about us is shown" }] }), done("w")]);
  models.script("review-tests", [{ verdict: "approve", feedback: "", evidence: "about us" }]);
  const r = await runCliWith(["init"], dir, ["n"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^omniqa init: resuming at stage tests\\nReview the plan in your browser\\? \\[Y/n\\] ${rx(stage(5, "Tests", "omniqa write (dev tier, budget 480 model calls)"))}  write: 1 case on staging \\(desktop\\); budget 480 model calls\\n    shop-1 round 1: writer 6 calls, session 3 calls → tests/dev/e2e/shop\\.e2e\\.ts \\(3 steps, 2 recorded\\); first run passed \\(0 model calls\\); reviewer approve — about us\\n  shop-1: written tests/(?:dev|prod)/e2e/shop\\.e2e\\.ts \\(10 model calls, [\\d.]+ s\\)\\n  written 1, needs a human 0, failed 0; 10 model calls [^\\n]+\\n  coverage: wrote tests/coverage\\.md [^\\n]+\\nDone: 1 of 1 case written; run them per tier:\\n  omniqa test dev   # on staging\\n  omniqa test prod  # on prod\\n$`));
  assert.equal((await state()).onboarding?.stage, "done");
  assert.equal(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases[0]!.status, "written");
  const again = await runCliWith(["init"], dir, []);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /^omniqa init: resuming at stage done\nomniqa init: the onboarding is done; run the suites per tier:\n  omniqa test dev   # on staging\n  omniqa test prod  # on prod\n$/);
});

test("omniqa plan on a project whose onboarding is done plans again and leaves it done, as a draft and approved alike", async () => {
  assert.equal((await state()).onboarding?.stage, "done");
  models.script("planner", [decide("write_plan", suites(goodCase)), done("w")]);
  models.script("review-plan", [approve]);
  const draft = await runCliWith(["plan"], dir, ["N"]);
  assert.equal(draft.code, 0, draft.stdout + draft.stderr);
  assert.match(draft.stdout, /Plan left as a draft in tests\/plan\.md; omniqa plan --approve approves it later\.\n$/);
  // It stood at approval after this, and at tests once approved.
  assert.deepEqual([(await state()).onboarding?.stage, (await state()).plan?.approvedAt], ["done", undefined]);
  models.script("planner", [decide("write_plan", suites(goodCase)), done("w")]);
  models.script("review-plan", [approve]);
  const approved = await runCliWith(["plan", "--approve"], dir, []);
  assert.equal(approved.code, 0, approved.stdout + approved.stderr);
  assert.match(approved.stdout, /\n {2}no problems\nNext: omniqa write writes the cases this plan added \(the onboarding is done: omniqa init writes none\)\.\n$/);
  assert.deepEqual([(await state()).onboarding?.stage, typeof (await state()).plan?.approvedAt], ["done", "string"]);
});

/** For one test: the production environment explores, on the site itself, so a prod case can be walked where it runs. */
async function withLiveProd(run: () => Promise<void>): Promise<void> {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const kept = await readFile(yaml, "utf8");
  await writeFile(yaml, kept.replace(/  prod: \{[^}]*\}/, `  prod: { url: ${site.url}, tier: prod, replay: true, mutations: false }`));
  try {
    await run();
  } finally {
    await writeFile(yaml, kept);
  }
}

test("stage tests asks whether to write the prod cases on the production environment the writer would walk them on; n writes nothing and prints the omniqa write command", () => withLiveProd(async () => {
  for (const tier of ["dev", "prod"]) await rm(join(dir, "tests", tier, "e2e", "shop.e2e.ts"), { force: true });
  await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest reads about", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/", "/about"] }] }] }, { product: "Shop", date: "2026-10-22" }));
  await recordOnboarding(dir, "tests");
  const r = await runCliWith(["init"], dir, ["n", "n"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^omniqa init: resuming at stage tests\nReview the plan in your browser\? \[Y\/n\] Write the 1 prod case on prod now \(budget 480 model calls\)\? \[Y\/n\] Next: omniqa write   # the 1 prod case on prod, budget 480 model calls\n$/, "a prod case is walked on prod, where it will run; no Done line claims that suites were written");
  assert.equal((await state()).onboarding?.stage, "done");
  assert.equal(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases[0]!.status, "planned");
}));

test("stage tests writes nothing the review page unticked: a prod case unchecked there is neither asked about nor written", async () => {
  for (const tier of ["dev", "prod"]) await rm(join(dir, "tests", tier, "e2e", "shop.e2e.ts"), { force: true });
  await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest reads about", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/", "/about"] }] }] }, { product: "Shop", date: "2026-10-22" }));
  await recordOnboarding(dir, "tests");
  const live = runCliLive(["init"], dir, { OMNIQA_NO_OPEN: "1" });
  live.write("y");
  const [, url] = await live.waitFor(/Plan review: open (http:\/\/127\.0\.0\.1:\d+\/)/);
  assert.equal((await fetch(`${url}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unchecked: ["shop-1"], feedback: "" }) })).status, 200);
  // Were the unticked case still asked about, this answer would decline it: the output must not hold the question at all.
  live.write("n");
  const r = await live.done;
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\nPlan review: skipped shop-1\n/);
  assert.doesNotMatch(r.stdout, /prod case|Stage 5\/5/, "what the page unticked is not offered to the writer");
  assert.equal(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases[0]!.status, "skipped");
  assert.equal((await state()).onboarding?.stage, "done");
});

test("stage tests with Enter at that question writes the prod cases in the same run, on production, and Done counts the cases written", () => withLiveProd(async () => {
  for (const tier of ["dev", "prod"]) await rm(join(dir, "tests", tier, "e2e", "shop.e2e.ts"), { force: true });
  await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest reads about", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/", "/about"] }] }] }, { product: "Shop", date: "2026-10-22" }));
  await recordOnboarding(dir, "tests");
  models.script("write-tests", [decide("open_session", {}), decide("do", { intent: 'click "About"' }), decide("assert", { claim: "about us is shown" }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "about us is shown" }] }), done("w")]);
  models.script("review-tests", [{ verdict: "approve", feedback: "", evidence: "about us" }]);
  const r = await runCliWith(["init"], dir, ["n", ""]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^omniqa init: resuming at stage tests\\nReview the plan in your browser\\? \\[Y/n\\] Write the 1 prod case on prod now \\(budget 480 model calls\\)\\? \\[Y/n\\] ${rx(stage(5, "Tests", "omniqa write (prod cases, budget 480 model calls)"))}  write: 1 case on prod \\(desktop\\); budget 480 model calls\\n    omniqa: explored on production \\(prod\\): step 1 [^\\n]+\\n    omniqa: explored on production \\(prod\\): step 2 [^\\n]+\\n    shop-1 round 1: [^\\n]+\\n  shop-1: written tests/(?:dev|prod)/e2e/shop\\.e2e\\.ts [^\\n]+\\n  written 1, needs a human 0, failed 0; [^\\n]+\\n  coverage: [^\\n]+\\nDone: 1 of 1 case written; run them per tier:\\n  omniqa test dev   # on staging\\n  omniqa test prod  # on prod\\n$`));
  assert.equal((await state()).onboarding?.stage, "done");
  assert.equal(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases[0]!.status, "written");
}));

test("stage tests without an environment to write the prod cases on names the explore switch instead of asking", async () => {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const kept = await readFile(yaml, "utf8");
  await writeFile(yaml, `name: Shop\nenvironments:\n  prod: { url: ${site.url}, tier: production, explore: false, replay: true }\n`);
  try {
    for (const tier of ["dev", "prod"]) await rm(join(dir, "tests", tier, "e2e", "shop.e2e.ts"), { force: true });
    await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest reads about", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/", "/about"] }] }] }, { product: "Shop", date: "2026-10-22" }));
    await recordOnboarding(dir, "tests");
    const r = await runCliWith(["init"], dir, ["n"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^omniqa init: resuming at stage tests\nReview the plan in your browser\? \[Y\/n\] 1 prod case stays planned: set explore: true on a production environment in \.omniqa\/product\.yaml, then omniqa write\n$/);
    assert.equal((await state()).onboarding?.stage, "done");
  } finally {
    await writeFile(yaml, kept);
  }
});

test("the plan stage stops before the planner when the dev environment's base page does not load: one line names the environment, its url and the error, the stage stays at plan, and the next run crawls afresh", async () => {
  const dead = createServer((req) => req.socket.destroy());
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
  const deadUrl = `http://127.0.0.1:${(dead.address() as { port: number }).port}`;
  try {
    const own = await fakeProject(deadUrl, models);
    const planners = models.calls.filter((r) => r === "planner").length;
    const r = await runCliWith(["init"], own, [], env);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const url = deadUrl.replace(/\./g, "\\.");
    assert.match(r.stdout, new RegExp(`^omniqa init: resuming at stage plan\\n${rx(stage(1, "Plan"))}\\n  Groundwork\\nomniqa init: stage plan failed: environment staging at ${url} did not load \\(is the product running there\\?\\): net::ERR_[A-Z_]+ at ${url}/; fix it and run omniqa init again\\n$`));
    assert.match(r.stderr, new RegExp(`^omniqa init: crawl staging: ${url} did not load: net::ERR_[A-Z_]+ at ${url}/\\n`), "the progress line says the same");
    assert.equal(models.calls.filter((r) => r === "planner").length, planners, "no planner call");
    assert.equal((await state(own)).onboarding?.stage, "plan");
    assert.equal(existsSync(join(own, ".omniqa", "knowledge", "crawl", "index.md")), false, "no crawl is kept for the next run");
    assert.equal(existsSync(join(own, "tests", "plan.md")), false);
    await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n`);
    models.script("planner", [decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [{ ...goodCase }] }] }), done("w")]);
    models.script("review-plan", [approve]);
    const again = await runCliWith(["plan", "--approve"], own, [], env);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.match(again.stdout, new RegExp(`^${rx(stage(1, "Plan"))}\\n  Groundwork\\n    crawl  3 pages +staging crawled\\n    repos  none\\n    docs   none\\n`));
  } finally {
    dead.close();
  }
});

test("the plan stage goes on where the product answers and gives a guest no page, as long as something else is known: a 401 is one line that says what would walk it, the environment's cookies are a guest's too, a 5xx stops the stage as a product that is down does, and so does a plan with nothing to be made from", async () => {
  let broken = false;
  let missing = false;
  const gated = createServer((req, res) => {
    if (broken) return void res.writeHead(503, { "content-type": "text/html" }).end("<!doctype html><title>Down</title>");
    if (missing) return void res.writeHead(404, { "content-type": "text/html" }).end("<!doctype html><title>Not found</title>");
    if (!/(^|;\s*)pass=team(;|$)/.test(req.headers.cookie ?? "")) return void res.writeHead(401, { "content-type": "text/html" }).end("<!doctype html><title>Members only</title>");
    res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Shop</title><h1>Shop</h1>");
  });
  await new Promise<void>((resolve) => gated.listen(0, "127.0.0.1", resolve));
  const gatedUrl = `http://127.0.0.1:${(gated.address() as { port: number }).port}`;
  try {
    const own = await fakeProject(gatedUrl, models);
    const index = join(own, ".omniqa", "knowledge", "crawl", "index.md");
    // The product keeps a guest out: nothing to crawl as one, and nothing that says the product is down.
    const logged: string[] = [];
    // Nothing else is known either (no repository, no documentation): a plan would be made of nothing, and no model is asked for one.
    const planners = models.calls.filter((r) => r === "planner").length;
    const nothing = await runCliWith(["plan", "--approve"], own, [], env);
    assert.equal(nothing.code, 1, nothing.stdout + nothing.stderr);
    assert.match(nothing.stdout + nothing.stderr, /nothing to plan from: staging gives a guest no page \(its start page answered HTTP 401\), and \.omniqa\/product\.yaml names no repository and no documentation\. Give the crawl a way in \(an account in \.omniqa\/test-accounts\.yaml, or the environment's cookies:\), or name a repository or a document, then run omniqa plan again/);
    assert.equal(models.calls.filter((r) => r === "planner").length, planners, "no planner call");
    assert.equal(existsSync(index), false, "a page that says no is no crawl");
    // With a document to read, the plan is made from it, and one line says what the guest was refused and what would walk the product.
    const yaml = join(own, ".omniqa", "product.yaml");
    await writeFile(join(own, "handbook.md"), "# Shop handbook\n\n## Buying\n\nPick a widget and add it to the cart.\n");
    await writeFile(yaml, `${await readFile(yaml, "utf8")}docs: [handbook.md]\n`);
    const kept = await groundwork(own, env, (line) => logged.push(line));
    assert.deepEqual([kept.pages, kept.crawled, kept.guestless], [0, [], [{ name: "staging", why: "its start page answered HTTP 401", hint: "an account in .omniqa/test-accounts.yaml, or the environment's cookies: in .omniqa/product.yaml, lets a crawl in" }]]);
    models.script("planner", [done("nothing to plan from")]);
    const r = await runCliWith(["plan", "--approve"], own, [], env);
    // The sentence wraps under itself in the last column: its words are what is compared.
    const refused = rx("staging gives a guest no page: its start page answered HTTP 401; an account in .omniqa/test-accounts.yaml, or the environment's cookies: in .omniqa/product.yaml, lets a crawl in").replace(/ /g, "\\s+");
    assert.match(r.stdout, new RegExp(`^${rx(stage(1, "Plan"))}\\n  Groundwork\\n    crawl  0 pages +${refused}\\n    repos  none\\n`), r.stdout + r.stderr);
    assert.equal(models.calls.filter((r) => r === "planner").length, planners + 1, "the planner is asked");
    // With an account that signs in, the knowledge build is what walks it.
    const guestOnly = await readFile(yaml, "utf8");
    const accounts = join(own, ".omniqa", "test-accounts.yaml");
    await writeFile(accounts, "free: { email: $OMNIQA_FREE_EMAIL, password: $OMNIQA_FREE_PASSWORD }\n");
    assert.equal((await groundwork(own, { ...env, OMNIQA_FREE_EMAIL: "member@example.test", OMNIQA_FREE_PASSWORD: "pw" }, () => undefined)).guestless[0]?.hint, "omniqa knowledge build walks it as each test account");
    await rm(accounts);
    // A start page that is not there is a url to check, and one the lists keep the crawl from is the lists' doing.
    missing = true;
    assert.deepEqual((await groundwork(own, env, () => undefined)).guestless, [{ name: "staging", why: "its start page answered HTTP 404", hint: "check the environment's url in .omniqa/product.yaml" }]);
    missing = false;
    await writeFile(yaml, `${guestOnly}crawl: { exclude: ["/"] }\n`);
    assert.deepEqual((await groundwork(own, env, () => undefined)).guestless, [{ name: "staging", why: "crawl.exclude or the environment's deny list keeps the crawl from its start page", hint: "take that entry out of .omniqa/product.yaml" }]);
    await writeFile(yaml, guestOnly);
    // A visitor the environment lets in by a cookie (cookies: in product.yaml) is the guest the crawl walks as.
    await writeFile(yaml, (await readFile(yaml, "utf8")).replace(/(\n  staging:\n)/, "$1    cookies: [{ name: pass, value: team }]\n"));
    assert.match(await readFile(yaml, "utf8"), /cookies: \[\{ name: pass, value: team \}\]/);
    const letIn = await groundwork(own, env, () => undefined);
    assert.deepEqual([letIn.pages, letIn.crawled, letIn.guestless], [1, ["staging"], []]);
    // The product answers that it is broken: the stage stops, as it does when nothing answers.
    await rm(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true, force: true });
    broken = true;
    await assert.rejects(groundwork(own, env, () => undefined), new RegExp(`^Error: environment staging at ${gatedUrl.replace(/\./g, "\\.")} did not load \\(is the product running there\\?\\): its start page answered HTTP 503$`));
  } finally {
    gated.close();
  }
});

/** What a planner left out of a plan, and the rows the terminal makes of it. */
const LEFT_OUT = ["Checkout on production: the product has no production environment to submit an order on. An environment of the production tier in .omniqa/product.yaml would allow it.", "Password reset: the link arrives by mail (the handbook signs in with [redacted]). A mailbox a test can read would allow it."];
const LEFT_OUT_ROWS = ["    left out  Checkout on production: the product has no production environment to submit an order", "              on. An environment of the production tier in .omniqa/product.yaml would allow it.", "    left out  Password reset: the link arrives by mail (the handbook signs in with [redacted]). A", "              mailbox a test can read would allow it."];

/** A case of a draft: an e2e one on production, unless `more` says otherwise. */
const drafted = (title: string, more: Partial<Plan["suites"][number]["cases"][number]> = {}) => ({ title, type: "e2e" as const, priority: "P0" as const, tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"], ...more });

test("the plan prints as a table under its file's name: the tiers that have cases, every priority, the types once a case is not an e2e one, the statuses once a case is written, skipped or needs a human, the reviewer's line wrapped under itself", () => {
  // A fresh plan of e2e cases on one tier: neither the tier without a case, nor a type, nor a status is a row.
  const fresh = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [drafted("A guest sees the shop"), drafted("A guest reads about", { priority: "P2" })] }] }, { product: "Shop", date: "2026-11-24" });
  assert.deepEqual(planLines("/project", "/project/tests/plan.md", fresh, undefined), ["", "  Plan  tests/plan.md", "    suites    1", "    cases     2", "    tiers     prod 2", "    priority  P0 1 · P1 0 · P2 1", "    reviewer  no review recorded (a hand-written or edited plan)"]);
  const mixed = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [drafted("A guest sees the shop", { tier: "prod", tags: [] }), drafted("A guest reads about"), drafted("GET /api/items lists the widgets", { type: "api", tier: "dev", tags: [], priority: "P1" }), drafted("A guest searches", { tier: "dev", tags: [] })] }] }, { product: "Shop", date: "2026-11-24" });
  mixed.suites[0]!.cases[0]!.status = "written";
  mixed.suites[0]!.cases[1]!.status = "skipped";
  mixed.suites[0]!.cases[3]!.status = "needs-human";
  const ps = { updatedAt: "", verdict: "approve" as const, rounds: 2, needsHuman: false, feedback: "", evidence: "Routes /, /about and /search are listed, and every case names an action with the product's reaction to it.", modelCalls: 9 };
  assert.deepEqual(planLines("/project", "/project/tests/plan.md", mixed, ps), [
    "",
    "  Plan  tests/plan.md",
    "    suites    1",
    "    cases     4",
    "    tiers     dev 2 · prod 2",
    "    priority  P0 3 · P1 1 · P2 0",
    "    types     e2e 3 · api 1",
    "    status    1 of 4 written · 1 skipped · 1 needs a human",
    "    reviewer  approved after 2 rounds (9 model calls); evidence: Routes /, /about and /search are",
    "              listed, and every case names an action with the product's reaction to it.",
  ]);
  // What the planner left out closes the table, a row each.
  assert.deepEqual(planLines("/project", "/project/tests/plan.md", fresh, { ...ps, leftOut: LEFT_OUT }).slice(6), ["    reviewer  approved after 2 rounds (9 model calls); evidence: Routes /, /about and /search are", "              listed, and every case names an action with the product's reaction to it.", ...LEFT_OUT_ROWS]);
  assert.deepEqual(planLines("/project", "/project/tests/plan.md", fresh, { ...ps, leftOut: [] }).length, 8, "none, no row");
});

test("what the planner leaves out of a plan is the user's to read: write_plan takes the lines, the stage prints them as rows of the plan's table and keeps them in state.json, the approval's page shows them, and tests/plan.md is as it was; the plan before a revision is shown with what it left out, a draft approved as it is keeps its lines, a plan that leaves nothing out clears them, and no value of an account is among them", async () => {
  const own = await fakeProject(site.url, models);
  // An account whose values are in .env: a planner that quotes one of them is not repeated.
  await writeFile(join(own, ".omniqa", "test-accounts.yaml"), "free: { email: $OMNIQA_FREE_EMAIL, password: $OMNIQA_FREE_PASSWORD }   # role member\n");
  await writeFile(join(own, ".env"), "OPENAI_API_KEY=fake\nOMNIQA_FREE_EMAIL=member@example.test\nOMNIQA_FREE_PASSWORD=hunter22\n");
  const reader: LineReader = { question: async () => undefined, close: () => undefined };
  const run = (from: "plan" | "review", more: { approve?: boolean; feedback?: string; page?: boolean }) => {
    const lines: string[] = [];
    return { lines, code: runStages(own, from, { reader, out: (l) => lines.push(l), log: () => undefined, command: "plan", open: false, ...more }) };
  };
  const kept = async () => (JSON.parse(await readFile(join(own, ".omniqa", "state.json"), "utf8")) as { plan: { leftOut?: string[] } }).plan;

  // The lines as a model writes them: one broken over two lines and naming the account's password, one empty.
  const written = [LEFT_OUT[0]!, LEFT_OUT[1]!.replace("arrives by mail", "arrives\n   by mail").replace("[redacted]", "hunter22"), "  "];
  models.script("planner", [decide("write_plan", { ...devSuite, leftOut: written }), done("w")]);
  models.script("review-plan", [approve]);
  const first = run("plan", { page: true });
  let url: string | undefined;
  for (let i = 0; i < 1500 && url === undefined; i++) {
    url = /at (http:\/\/127\.0\.0\.1:\d+\/)$/.exec(first.lines.find((l) => l.startsWith("  › Review and approve it at ")) ?? "")?.[1];
    if (url === undefined) await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(url !== undefined, first.lines.join("\n"));
  // The terminal: rows of the plan's table, under the reviewer's.
  const at = first.lines.findIndex((l) => l.startsWith("    reviewer  "));
  assert.deepEqual(first.lines.slice(at + 1, at + 6), [...LEFT_OUT_ROWS, ""], first.lines.join("\n"));
  // The page: a block of its own under the reviewer's.
  const page = await (await fetch(url)).text();
  assert.ok(page.includes(`</details>\n<section class="leftout" aria-label="Left out">\n<span class="eyebrow">Left out</span>\n<ol>\n<li>${LEFT_OUT[0]}</li>\n<li>${LEFT_OUT[1]}</li>\n</ol>\n</section>\n`), page);
  assert.equal((await postApply(url, { unchecked: [], feedback: "" })).status, 200);
  assert.equal(await first.code, 0, first.lines.join("\n"));
  // The state: the lines as they were shown, kept through the approval. The plan's file has none of them.
  assert.deepEqual((await kept()).leftOut, LEFT_OUT);
  assert.equal(typeof (await state(own)).plan?.approvedAt, "string");
  assert.doesNotMatch(await readFile(join(own, "tests", "plan.md"), "utf8"), /left out|Checkout on production|Password reset/i);
  for (const file of [join(own, ".omniqa", "state.json"), join(own, "tests", "plan.md")]) assert.doesNotMatch(await readFile(file, "utf8"), /hunter22/, file);
  assert.doesNotMatch(first.lines.join("\n") + page, /hunter22/);
  const runs = join(own, ".omniqa", "runs");
  const transcript = (await Promise.all((await readdir(runs)).filter((n) => n.endsWith("-plan.jsonl")).map((n) => readFile(join(runs, n), "utf8")))).join("");
  assert.match(transcript, /"result":"plan written: 1 suite, 1 case [^"]*; left out: 2 lines kept for the user"/, "the planner is told what was kept of its lines");

  // A draft the reviewer approves as it is (stage review: no planner call) is the same plan: its lines stay.
  models.script("review-plan", [approve]);
  const reviewed = run("review", { approve: true });
  assert.equal(await reviewed.code, 0, reviewed.lines.join("\n"));
  assert.deepEqual([(await kept()).leftOut, reviewed.lines.filter((l) => l.startsWith("    left out  ")).length], [LEFT_OUT, 2]);

  // A revision is shown what the plan before it left out, and says it again or not: this one leaves nothing out, and the lines are gone.
  models.script("planner", [decide("write_plan", devSuite), done("w")]);
  models.script("review-plan", [approve]);
  const revised = run("plan", { feedback: "plan the checkout: production allows it now", approve: true });
  assert.equal(await revised.code, 0, revised.lines.join("\n"));
  assert.ok(models.lastPrompt("planner").includes(`\n\nLeft out of your previous plan (leftOut):\n- ${LEFT_OUT[0]}\n- ${LEFT_OUT[1]}\nTool calls so far:\n`), models.lastPrompt("planner"));
  assert.equal("leftOut" in (await kept()), false);
  assert.ok(!revised.lines.some((l) => l.includes("left out")), revised.lines.join("\n"));
});

test("brief keeps the first sentence of a reviewer's text for a terminal line, at most 200 characters; reviewerText gives the terminal that and the page the whole text", () => {
  assert.equal(brief("home route listed"), "home route listed");
  assert.equal(brief("Facts: 'Scope: e2e, api'. Knowledge: all cited.\nMore"), "Facts: 'Scope: e2e, api'.");
  assert.equal(brief("Routes https://staging.example.com (dev) and 1.5 pages are listed! Next."), "Routes https://staging.example.com (dev) and 1.5 pages are listed!");
  assert.equal(brief(`${"a".repeat(250)}. b`), `${"a".repeat(199)}…`);
  assert.equal(brief(""), "");
  const ps = { updatedAt: "", verdict: "approve" as const, rounds: 2, needsHuman: false, feedback: "", evidence: "Facts: 'Scope: e2e'. All cited.", modelCalls: 18 };
  assert.equal(reviewerText(ps, { full: false }), "approved after 2 rounds (18 model calls); evidence: Facts: 'Scope: e2e'.");
  assert.equal(reviewerText(ps, { full: true }), "approved after 2 rounds (18 model calls); evidence: Facts: 'Scope: e2e'. All cited.");
  assert.equal(reviewerText({ ...ps, verdict: "revise", needsHuman: true, rounds: 3, feedback: "No P0 case. Add one." }, { full: false }), "needs a human: not approved after 3 rounds (18 model calls); last feedback: No P0 case.");
  assert.equal(reviewerText({ updatedAt: "" }, { full: true }), "no review recorded (a hand-written or edited plan)");
  assert.equal(reviewerText(undefined, { full: false }), "no review recorded (a hand-written or edited plan)");
});

test("at a terminal the approval happens on the review page: Approve writes the selection and approves, feedback runs a planner round and reopens the page, Cancel and the timeout leave a draft; --approve skips the page", async () => {
  const own = await fakeProject(site.url, models);
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n`);
  await mkdir(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(own, ".omniqa", "knowledge", "crawl", "home.md"), "# / — Shop\n\n### Page\n\n- route: /\n");
  const shopCase = { title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] };
  const aboutCase = { ...shopCase, title: "A guest reads the about page", priority: "P2", routes: ["/about"] };
  const file = join(own, "tests", "plan.md");
  const draft = async () => {
    await writePlan(file, buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [shopCase, aboutCase] }] }, { product: "Shop", date: "2026-11-02" }));
    await recordPlan(own, { verdict: "approve", rounds: 2, needsHuman: false, feedback: "", evidence: "Facts: 'Scope: e2e'. Knowledge: every section is cited. Plan: one suite.", modelCalls: 6 });
    await recordOnboarding(own, "approval");
  };
  const reader: LineReader = { question: async () => undefined, close: () => undefined };
  const run = (extra: { timeoutMs?: number; approve?: boolean } = {}) => {
    const lines: string[] = [];
    const code = runStages(own, "approval", { reader, out: (l) => lines.push(l), log: () => undefined, command: "plan", page: true, open: false, ...extra });
    const url = async (nth: number): Promise<string> => {
      for (let i = 0; i < 500; i++) {
        const found = lines.filter((l) => l.startsWith("  › Review and approve it at "));
        if (found.length >= nth) return /at (http:\/\/127\.0\.0\.1:\d+\/)$/.exec(found[nth - 1]!)![1]!;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`no page ${nth} in:\n${lines.join("\n")}`);
    };
    return { lines, code, url };
  };
  const statuses = async () => parsePlan(await readFile(file, "utf8")).suites.flatMap((s) => s.cases.map((c) => [c.id, c.status]));

  // Approve with a case unchecked and feedback: the selection is written, one planner round runs, the page comes back with the revised plan; Approve again approves it.
  await draft();
  models.script("planner", [decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [shopCase, aboutCase] }] }), done("w")]);
  models.script("review-plan", [{ verdict: "approve", feedback: "", evidence: "revised as asked. Still cited." }]);
  const first = run();
  const url1 = await first.url(1);
  const page = await (await fetch(url1)).text();
  assert.match(page, /<button id="apply" type="button">Approve<\/button>/);
  assert.match(page, /<summary><span class="eyebrow">Reviewer<\/span><span class="verdict">approved after 2 rounds \(6 model calls\)<\/span><\/summary>\n<p>evidence: Facts: &#39;Scope: e2e&#39;\. Knowledge: every section is cited\. Plan: one suite\.<\/p>/, "the page carries the whole evidence");
  assert.equal((await postApply(url1, { unchecked: ["shop-2"], feedback: "keep the about page out" })).status, 200);
  const url2 = await first.url(2);
  assert.match(await (await fetch(url2)).text(), /data-id="shop-2" data-tier="dev" data-type="e2e" data-tags="[^"]*" data-priority="P2">/, "the revised plan's page shows the skipped case unchecked");
  assert.equal((await postApply(url2, { unchecked: ["shop-2"], feedback: "" })).status, 200);
  assert.equal(await first.code, 0, first.lines.join("\n"));
  const shown = first.lines.map((l) => l.replace(/http:\/\/127\.0\.0\.1:\d+\//, "<url>"));
  // The page was not opened here (open: false), so the line says where it is and no more; what its buttons do is under it.
  const open = ["", "  › Review and approve it at <url>", "    Approve writes the unchecked cases as skipped and approves the plan; with feedback, one planner", "    round comes first and the page reopens; Cancel or 30 minutes leave a draft."];
  const table = ["", "  Plan  tests/plan.md", "    suites    1", "    cases     2", "    tiers     dev 2", "    priority  P0 1 · P1 0 · P2 1"];
  assert.deepEqual(shown.slice(0, 35), [
    ...stage(2, "Approval").split("\n").slice(0, 3),
    ...table,
    "    reviewer  approved after 2 rounds (6 model calls); evidence: Facts: 'Scope: e2e'.",
    ...open,
    "  Plan review: skipped shop-2",
    "",
    `${PLANNING}1 round with your feedback`,
    round(1, "1 suite, 2 cases in 2 calls", "✔ approve", "revised as asked."),
    ...table,
    "    status    0 of 2 written · 1 skipped",
    "    reviewer  approved after 1 round (3 model calls); evidence: revised as asked.",
    ...open,
    "  Plan review: no change",
    APPROVED,
    ...stage(3, "Keys", "omniqa doctor").split("\n").slice(0, 3),
  ]);
  assert.equal(shown.at(-1), "Next: omniqa init runs the knowledge build (stage knowledge), or omniqa knowledge build.");
  assert.match(models.lastPrompt("planner"), /Feedback on your previous plan: keep the about page out\n\nExcluded by the user on the plan review page \(do not plan these again\):\n- A guest reads the about page\n/);
  assert.deepEqual(await statuses(), [["shop-1", "planned"], ["shop-2", "skipped"]]);
  let s = await state(own);
  assert.deepEqual([s.onboarding?.stage, typeof s.plan?.approvedAt, s.plan?.rounds], ["knowledge", "string", 1]);

  // Cancel leaves the draft, the stage and the plan as they were.
  await draft();
  const cancelled = run();
  assert.equal((await fetch(`${await cancelled.url(1)}cancel`, { method: "POST", headers: { "content-type": "application/json" } })).status, 200);
  assert.equal(await cancelled.code, 0, cancelled.lines.join("\n"));
  assert.equal(cancelled.lines.at(-1), "  Plan left as a draft in tests/plan.md (review cancelled); omniqa plan --approve, or omniqa init, approves it later.");
  s = await state(own);
  assert.deepEqual([s.onboarding?.stage, s.plan?.approvedAt], ["approval", undefined]);
  assert.deepEqual(await statuses(), [["shop-1", "planned"], ["shop-2", "planned"]]);

  // So does the timeout.
  const timed = run({ timeoutMs: 20 });
  assert.equal(await timed.code, 0, timed.lines.join("\n"));
  assert.equal(timed.lines.at(-1), "  Plan left as a draft in tests/plan.md (review timed out); omniqa plan --approve, or omniqa init, approves it later.");
  assert.equal((await state(own)).onboarding?.stage, "approval");

  // --approve answers without a page.
  const approved = run({ approve: true });
  assert.equal(await approved.code, 0, approved.lines.join("\n"));
  assert.ok(!approved.lines.some((l) => /Plan review:|Review and approve it at/.test(l)), approved.lines.join("\n"));
  // Resumed at the approval, the stage shows the plan it approves, under its header, then the keys stage.
  assert.deepEqual([approved.lines.slice(0, 5), approved.lines.indexOf(APPROVED)], [["", "Stage 2/5  Approval", RULE, "", "  Plan  tests/plan.md"], 10], approved.lines.join("\n"));

  // A round with feedback that adds a case and drops one: the page that reopens names both and marks the new case (which took the number the dropped one freed), the state keeps them for a page opened later, and the approval takes them out.
  await draft();
  const contactCase = { ...shopCase, title: "A guest sends the contact form", priority: "P1", routes: ["/contact"] };
  models.script("planner", [decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [shopCase, contactCase] }] }), done("w")]);
  models.script("review-plan", [{ verdict: "approve", feedback: "", evidence: "revised as asked." }]);
  const revised = run();
  assert.doesNotMatch(await (await fetch(await revised.url(1))).text(), /<section class="round"|class="chip new"/, "a plan no round with feedback made says nothing of one");
  assert.equal((await postApply(await revised.url(1), { unchecked: [], feedback: "the contact form instead of the about page" })).status, 200);
  const marked = await (await fetch(await revised.url(2))).text();
  assert.match(marked, /<div><b>1 case added<\/b><a class="mono" href="#" data-case="shop-2">shop-2<\/a><\/div>\n<div><b>1 case dropped<\/b>A guest reads the about page<\/div>/);
  assert.match(marked, /<tr data-group="g0" class="new">\n<td class="check"><input type="checkbox" class="case" id="c-shop-2"[^\n]*\n[^\n]*\n<td class="case"><label for="c-shop-2"><span class="chip new">new<\/span>A guest sends the contact form<\/label>/);
  assert.deepEqual(((await readState(own)).plan as { round?: unknown }).round, { added: ["shop-2"], dropped: ["A guest reads the about page"] });
  assert.equal((await postApply(await revised.url(2), { unchecked: [], feedback: "" })).status, 200);
  assert.equal(await revised.code, 0, revised.lines.join("\n"));
  const approvedPlan = (await readState(own)).plan as { round?: unknown; approvedAt?: string };
  assert.deepEqual([approvedPlan.round, typeof approvedPlan.approvedAt], [undefined, "string"], "an approved plan has no last round to show");
});

test("pageRenderer reads a page as the pinned Chrome draws it: the text an app's scripts write, and the sign-in route an app sends its visitor to", async () => {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/app/") res.end("<title>Wiki</title><div id=root></div><script>document.getElementById('root').innerHTML = '<h1>Plans</h1><p>A member buys a plan from the pricing page.</p>'</script>");
    else res.end("<title>Wiki</title><script>location.hash = '#/login'; document.title = 'Sign in | Wiki'</script>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const pages = pageRenderer();
  try {
    const app = await pages.render(`${base}/app/`);
    assert.deepEqual([app.url, app.title, app.status, app.html.includes("<p>A member buys a plan from the pricing page.</p>")], [`${base}/app/`, "Wiki", 200, true]);
    const gate = await pages.render(`${base}/gate/#/wiki/overview`);
    assert.deepEqual([gate.url, gate.title, isSignInPage(`${base}/gate/#/wiki/overview`, gate)], [`${base}/gate/#/login`, "Sign in | Wiki", true]);
  } finally {
    await pages.close();
    server.close();
  }
});
