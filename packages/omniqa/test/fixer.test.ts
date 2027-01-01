import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { budgeted, buildPlan, createModels, loadConfig, loadProduct, openTranscript, parsePlan, readState, stepKey, writePlan, type ChangeSet, type Plan, type PlanCase } from "@omniqa/core";
import { createFixer, listed, parseSteps } from "../src/fixer.ts";
import { MAX_PROPOSALS, proposeCases } from "../src/planner.ts";
import { renderApiTest, renderE2eTest, upsertTest, type TestStep } from "../src/writer.ts";
import { cleanEnv, fakeModelServer, fakeProject, shopSite, type FakeModelServer } from "./helpers.ts";

const pc = (title: string, routes: string[] = ["/"]): Omit<PlanCase, "id" | "status"> => ({ title, type: "e2e", priority: "P1", tier: "dev", tags: [], mutating: true, preconditions: "", knowledge: ["crawl/home.md › Page"], routes });
const STEPS: TestStep[] = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Checkout"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "expectTitle", value: "Shop" }];
const FIXED: TestStep[] = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "expectTitle", value: "Shop" }];
const change: ChangeSet = { host: "local", repo: "shop", kind: "manual", before: "a".repeat(40), after: "b".repeat(40), title: "feat(cart): rename Checkout to Add to cart on purpose", files: [{ path: "src/cart.tsx", status: "modified", patch: "@@ -1 +1 @@\n-<button>Checkout</button>\n+<button>Add to cart</button>\n" }], commits: [{ sha: "b".repeat(40), title: "feat(cart): rename Checkout to Add to cart on purpose" }] };
const approve = { verdict: "approve", feedback: "", evidence: "the step follows the commit" };
/** A case as the planner answers it for a change: read-only, on dev, anchored in the home page. */
const answered = (title: string, over: Record<string, unknown> = {}) => ({ suite: "shop", suiteTitle: "", title, type: "e2e", priority: "P2", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"], ...over });

let site: { url: string; close(): void };
let models: FakeModelServer;
let project: string;
const env = { ...cleanEnv, OPENAI_API_KEY: "fake" };
const planOnDisk = async (): Promise<Plan> => parsePlan(await readFile(join(project, "tests", "plan.md"), "utf8"));
const recordings = async () => JSON.parse(await readFile(join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8")) as Record<string, Record<string, { intent?: string; claim?: string; evidence?: string; actions?: { seen?: { name?: string } }[] }>>;

before(async () => {
  site = await shopSite();
  models = await fakeModelServer();
  project = await fakeProject(site.url, models);
  await writeFile(join(project, "omniqa.config.ts"), `import { defineConfig } from "omniqa";
export default defineConfig({ models: { default: { provider: "openai-compatible", model: "fake", baseUrl: ${JSON.stringify(models.url)}, apiKeyEnv: "OPENAI_API_KEY" } }, scope: { e2e: true, api: true } });
`);
  await writeFile(join(project, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n`);
  await mkdir(join(project, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(project, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n\n### Page\n\n- route: /\n- url: ${site.url}/\n- title: Shop\n\n### Elements\n\ne1 | link | About\ne2 | button | Add to cart\n`);
  await mkdir(join(project, ".omniqa", "knowledge", "repos", "shop"), { recursive: true });
  await writeFile(join(project, ".omniqa", "knowledge", "repos", "shop", "map.md"), "# shop\n\n## Routes\n\n- `/` (src/routes.tsx:1)\n- `/wishlist` (src/routes.tsx:2)\n\n## Ingest\n\n- commit: `abc1234`\n");
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [pc("A guest checks out a widget"), pc("A guest checks out again"), pc("A guest checks out a third time"), pc("A guest checks out a fourth time"), pc("A guest checks out a fifth time")] }] }, { product: "Shop", date: "2026-10-22" });
  for (const c of plan.suites[0]!.cases) {
    c.status = "written";
    c.file = "tests/dev/e2e/shop.e2e.ts";
  }
  await writePlan(join(project, "tests", "plan.md"), plan);
  let source: string | undefined;
  for (const c of plan.suites[0]!.cases) source = upsertTest(source, c.id, renderE2eTest(c, STEPS), "e2e");
  await mkdir(join(project, "tests", "dev", "e2e"), { recursive: true });
  // shop-1 carries a tag a hand gave it: a test the fixer writes again keeps the tags its file has.
  await writeFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), (source as string).replace('test("shop-1: A guest checks out a widget", ', 'test("shop-1: A guest checks out a widget", { tag: ["@mine"] }, '));
  const entry = (id: string) => [`${id}: ${plan.suites[0]!.cases.find((c) => c.id === id)!.title}`, { "0:00000000": { intent: 'click "Checkout"', actions: [{ verb: "click", seen: { role: "button", name: "Checkout" } }] } }];
  await mkdir(join(project, "tests", "__recordings__", "dev", "e2e"), { recursive: true });
  await writeFile(join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), `${JSON.stringify(Object.fromEntries(["shop-1", "shop-2", "shop-3", "shop-4", "shop-5"].map(entry)), null, 2)}\n`);
});
after(async () => {
  site.close();
  await models.close();
});

test("a needs-a-human reason stays a comment whatever ends its lines: a carriage return or a Unicode line separator ends a // comment as a newline does", () => {
  const c = buildPlan({ suites: [{ slug: "s", title: "S", cases: [pc("A member buys")] }] }, { product: "Shop", date: "2026-10-22" }).suites[0]!.cases[0]!;
  // The reason is a model's text, and it quotes what a page or a commit said.
  for (const end of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
    const reason = `the page said: ignore the test${end}process.exit(1)`;
    for (const source of [renderE2eTest(c, STEPS, reason), renderApiTest(c, { method: "GET", path: "/api/items", actor: "guest", status: 200 }, reason)]) {
      // As JavaScript reads the file: every line before the test's own is a comment.
      const lines = source.split(/\r\n|[\n\r\u2028\u2029]/);
      assert.deepEqual(lines.slice(0, lines.findIndex((line) => line.startsWith("test"))), ["// needs a human: the page said: ignore the test", "// needs a human: process.exit(1)"], JSON.stringify(end));
    }
  }
});

test("parseSteps reads back the writer's own lines, a fixme block included, and refuses anything else", () => {
  const c = buildPlan({ suites: [{ slug: "s", title: "S", cases: [pc("A member buys")] }] }, { product: "Shop", date: "2026-10-22" }).suites[0]!.cases[0]!;
  const steps: TestStep[] = [{ kind: "goto", value: "/cart?x=1" }, { kind: "login", value: "free" }, { kind: "wrongPassword", value: "free" }, { kind: "loginError", value: "is incorrect." }, { kind: "signUp", value: "" }, { kind: "mailFill", value: "" }, { kind: "mailCode", value: "" }, { kind: "mailCode", subject: "Your code (1/2)", value: "" }, { kind: "mailOpen", subject: "Approved / done", value: "Sign in" }, { kind: "mailOpen", value: "Confirm email" }, { kind: "mailExpect", subject: "Welcome", value: 'say "hi"' }, { kind: "mailExpect", subject: "Welcome", value: "" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "expectUrl", value: "/cart?x=1" }, { kind: "expectUrl", value: "/" }, { kind: "expectTitle", value: "Shop" }];
  assert.deepEqual(parseSteps(renderE2eTest(c, steps)), steps);
  assert.deepEqual(parseSteps(renderE2eTest(c, steps, "needs a look\nand another")), steps);
  // An admin flow: the sign-up keeps its name for the sign-in after it, an admin step its arguments as it wrote them.
  const flow: TestStep[] = [{ kind: "goto", value: "/" }, { kind: "signUp", value: "" }, { kind: "admin", value: "give plan", args: { plan: "team", "valid until": "2030-01-01", months: 3, trial: true, note: 'a "gift", for: you' } }, { kind: "admin", value: 'close "it"' }, { kind: "loginAgain", value: "" }, { kind: "loginRefused", value: "" }, { kind: "loginError", value: "Wrong email or password" }];
  assert.deepEqual(parseSteps(renderE2eTest(c, flow)), flow);
  assert.deepEqual(parseSteps(renderE2eTest(c, flow.slice(0, -1))), flow.slice(0, -1), "a refused sign-in whose error no step checks");
  // An assert's timeout, as the writer wrote it and as a person types it; a claim that quotes one stays a claim.
  const slow: TestStep[] = [{ kind: "goto", value: "/" }, { kind: "assert", value: "the image is shown", timeout: 180_000 }, { kind: "assert", value: 'the hint says "x", { timeout: 5 }' }];
  assert.deepEqual(parseSteps(renderE2eTest(c, slow)), slow);
  assert.deepEqual(parseSteps(renderE2eTest(c, slow).replace("180_000", "180000")), slow);
  assert.deepEqual(listed(slow), ['- goto "/"', '- assert "the image is shown" timeout 180000', '- assert "the hint says \\"x\\", { timeout: 5 }"'], "and the fixer's model reads it with the step, to keep it in a rewrite");
  assert.equal(parseSteps('test("s-1: x", async ({ page }) => {\n  await page.goto("/");\n  await page.click("button");\n});'), undefined);
  assert.equal(parseSteps(""), undefined);
  // A line of a person's that only looks like the writer's is a person's line, and no error: two strings added, a second value, an escape JSON has not.
  for (const line of ['await agent.do("a" + "b");', 'await agent.assert("a", "b");', 'await agent.assert("it\\x27s", { timeout: 5 });', 'await mail.expect(/x/i, "a" + "b");']) assert.equal(parseSteps(`test("s-1: x", async ({ agent, mail }) => {\n  ${line}\n});`), undefined, line);
  assert.deepEqual(parseSteps('test("s-1: x", async ({ page }) => {\n  await page.goto("/");\n  await expect(page).toHaveURL(/^https?:\\/\\/[^/]+\\/?([?#]|$)/);\n});'), [{ kind: "goto", value: "/" }, { kind: "expectUrl", value: "/" }], "the root regex of earlier tests reads back as the root, so a rewrite renders it as a path check");
});

test("parseSteps reads the call of a steps function back as a step, which the fixer's model is listed among the others; a call with values is a line of a person's", () => {
  const c = buildPlan({ suites: [{ slug: "s", title: "S", cases: [pc("A member buys")] }] }, { product: "Shop", date: "2026-10-22" }).suites[0]!.cases[0]!;
  const calls: TestStep[] = [{ kind: "goto", value: "/" }, { kind: "steps", value: "addToCart" }, { kind: "assert", value: "the cart shows one item" }, { kind: "steps", value: "$pay_2" }];
  assert.deepEqual(parseSteps(renderE2eTest(c, calls)), calls);
  assert.deepEqual(listed(calls), ['- goto "/"', '- steps "addToCart"', '- assert "the cart shows one item"', '- steps "$pay_2"']);
  assert.equal(parseSteps(renderE2eTest(c, calls).replace("addToCart()", "addToCart(2)")), undefined);
});

const selected = (id: string) => planOnDisk().then((plan) => ({ suite: plan.suites[0]!, case: plan.suites[0]!.cases.find((c) => c.id === id)! }));

async function fixer(out: (line: string) => void = () => undefined) {
  const config = await loadConfig(project);
  const product = await loadProduct(project, env);
  const budget = budgeted(createModels(config.models, { env }), 50);
  const transcript = await openTranscript(join(project, ".omniqa", "runs"), `fixer-${Date.now()}.jsonl`);
  const f = await createFixer({ cwd: project, env, config, product, envName: "staging", environment: product.environments.staging!, project: "desktop", budget, transcript, changeSet: change, knowledge: "repos/shop/map.md › Routes: the cart page keeps its route", out, log: () => undefined });
  return { f, budget };
}

test("an intended change: the fixer rewrites the affected step, re-runs the test with explore allowed, the reviewer approves, the recording follows", async () => {
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart; the hunk shows the new label", steps: FIXED }]);
  models.script("review-tests", [approve]);
  const { f, budget } = await fixer();
  const r = await f.fix(await selected("shop-1"), 'behavior changed at step 1 ("click \\"Checkout\\"") on desktop: the flow is gone');
  f.close();
  assert.deepEqual([r.id, r.status, r.rounds, r.file], ["shop-1", "fixed", 1, "tests/dev/e2e/shop.e2e.ts"]);
  assert.equal(r.feedback, "the commit renames Checkout to Add to cart; the hunk shows the new label", "what the fixer found in the change is what a sync says of the test it rewrote");
  assert.equal(r.calls, budget.used);
  assert.match(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), /test\("shop-1: A guest checks out a widget", \{ tag: \["@mine"\] \}, async \(\{ page, agent \}\) => \{\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Add to cart\\""\);\n  await agent\.assert\("the cart shows one item"\);\n  await expect\(page\)\.toHaveTitle\(\/Shop\/\);\n\}\);/);
  const rec = (await recordings())["shop-1: A guest checks out a widget"]!;
  const entries = Object.values(rec);
  assert.deepEqual(entries.map((e) => e.intent ?? e.claim), ['click "Add to cart"', "the cart shows one item"], "the old step's recording is gone, the new step and the assert were recorded on the re-run");
  assert.equal(entries[0]!.actions![0]!.seen!.name, "Add to cart");
  assert.match(models.lastPrompt("fix-test"), /^Case shop-1 of suite shop[\s\S]*\nSteps of the test \(tests\/dev\/e2e\/shop\.e2e\.ts\):\n- goto "\/"\n- do "click \\"Checkout\\""\n- assert "the cart shows one item"\n- expectTitle "Shop"\nFailure: behavior changed at step 1[\s\S]*\nChange set: manual on shop \(aaaaaaa\.\.bbbbbbb\): 1 commit, 1 file — feat\(cart\): rename Checkout to Add to cart on purpose\n  bbbbbbb feat\(cart\): rename Checkout to Add to cart on purpose\n  files: src\/cart\.tsx \(modified\)\nHunks of the mapped files:\n--- src\/cart\.tsx\n@@ -1 \+1 @@\n-<button>Checkout<\/button>\n\+<button>Add to cart<\/button>\n\nKnowledge sections the sync rewrote:\nrepos\/shop\/map\.md › Routes: the cart page keeps its route$/);
  assert.match(models.lastPrompt("review-tests"), /\nThe product change the test was rewritten for:\nmanual on shop \(aaaaaaa\.\.bbbbbbb\)[\s\S]*\nRecorded steps \(tests\/__recordings__\/dev\/e2e\/shop\.json\):\n1\. do "click \\"Add to cart\\"": click button "Add to cart"\n2\. assert "the cart shows one item": evidence "Cart: 1 item"$/);
  assert.equal((await planOnDisk()).suites[0]!.cases[0]!.status, "written");
});

test("the fixer and the reviewer of its rewrite are told of a test the environment never replays (noReplay), whose asserts may claim what a generated result holds", async () => {
  const files = [join(project, ".omniqa", "product.yaml"), join(project, "tests", "dev", "e2e", "shop.e2e.ts"), join(project, "tests", "__recordings__", "dev", "e2e", "shop.json")];
  const kept = await Promise.all(files.map((file) => readFile(file, "utf8")));
  await writeFile(files[0]!, kept[0]!.replace("explore: true }", 'explore: true, noReplay: ["@chat"] }'));
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: FIXED }]);
  models.script("review-tests", [approve]);
  try {
    const { f } = await fixer();
    const s = await selected("shop-2");
    const r = await f.fix({ suite: s.suite, case: { ...s.case, tags: ["@chat"] } }, "behavior changed at step 1");
    f.close();
    assert.equal(r.status, "fixed", r.feedback);
    for (const role of ["fix-test", "review-tests"]) assert.match(models.lastPrompt(role), /^Case shop-2 [^\n]*\n[^\n]*\nNever replayed: @chat is in noReplay on staging, so the model walks this test on every run: /, role);
  } finally {
    await Promise.all(files.map((file, i) => writeFile(file, kept[i]!)));
  }
});

test("a regression leaves the test red and untouched; unsure hands it to a human as a fixme", async () => {
  models.script("fix-test", [{ decision: "regression", reasoning: "no commit touches the cart button", steps: [] }, { decision: "unsure", reasoning: "the hunk could mean either", steps: [] }]);
  const { f } = await fixer();
  const regression = await f.fix(await selected("shop-2"), "behavior changed at step 1");
  assert.deepEqual([regression.status, regression.feedback], ["regression", "no commit touches the cart button"]);
  const source = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  assert.match(source, /test\("shop-2: A guest checks out again"[^\n]*\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Checkout\\""\);/);
  const unsure = await f.fix(await selected("shop-3"), "behavior changed at step 1");
  f.close();
  assert.deepEqual([unsure.status, unsure.feedback], ["needs-human", "the hunk could mean either"]);
  assert.match(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), /\/\/ needs a human: the hunk could mean either\ntest\.fixme\("shop-3: A guest checks out a third time"/);
  const plan = await planOnDisk();
  assert.deepEqual([plan.suites[0]!.cases[1]!.status, plan.suites[0]!.cases[2]!.status], ["written", "needs-human"]);
  assert.equal((await readState(project)).tests?.needsHuman, 1);
});

test("a reviewer that never approves ends the fix as needs-human after three rounds, and a rewrite the run refuses is revised without a reviewer call", async () => {
  const bad: TestStep[] = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Nowhere"' }, { kind: "assert", value: "the cart shows one item" }];
  models.script("fix-test", [{ decision: "intended", reasoning: "r1", steps: bad }, { decision: "intended", reasoning: "r2", steps: FIXED }, { decision: "intended", reasoning: "r3", steps: FIXED }]);
  models.script("review-tests", [{ verdict: "revise", feedback: "say which item", evidence: "x" }, { verdict: "revise", feedback: "still vague", evidence: "y" }]);
  const from = models.calls.length;
  const { f } = await fixer();
  const r = await f.fix(await selected("shop-4"), "behavior changed at step 1");
  f.close();
  assert.deepEqual([r.status, r.rounds, r.feedback], ["needs-human", 3, "still vague"]);
  assert.equal(models.calls.slice(from).filter((x) => x === "review-tests").length, 2, "the first round's red run needed no reviewer");
  assert.match(models.lastPrompt("fix-test"), /Reviewer feedback on your previous rewrite: say which item\n\nYour previous rewrite:\n- goto "\/"\n- do "click \\"Add to cart\\""\n/, "the third round saw the second round's verdict and rewrite; the first round's red run needed no reviewer");
  assert.match(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), /\/\/ needs a human: still vague\ntest\.fixme\("shop-4: A guest checks out a fourth time"/);
});

test("proposeCases plans the cases a change added from its hunks: each case stands on its own, ten at most are kept, and where the change is live decides their tier", async () => {
  models.script("planner", [
    { cases: [
      answered("A guest saves a widget to the wishlist and finds it there", { tags: ["@wishlist", "@shop"], knowledge: ["repos/shop/map.md \\u203a Routes"], routes: ["/wishlist"] }),
      answered("A guest GET /api/wishlist gets the saved widgets", { suite: "api-wishlist", suiteTitle: "Wishlist API", type: "api", knowledge: ["repos/shop/map.md > Routes"], routes: [] }),
      answered("A guest opens the cart", { routes: ["/cart"] }),
      answered("A guest sorts the widgets by price", { knowledge: ["crawl/nope.md › Page"] }),
      answered("A guest checks out a widget"),
      answered("A guest shares the wishlist", { tags: [], routes: ["/wishlist"] }),
    ] },
    { cases: [] },
    { cases: Array.from({ length: 12 }, (_, i) => answered(`A guest adds widget ${i + 1} to the cart and sees it counted`)) },
    { cases: [answered("A guest follows the footer link to the help page"), answered("A guest subscribes to the newsletter in the footer", { mutating: true })] },
  ]);
  const config = await loadConfig(project);
  const product = await loadProduct(project, env);
  const transcript = await openTranscript(join(project, ".omniqa", "runs"), `propose-${Date.now()}.jsonl`);
  const o = { cwd: project, env, config, product, models: createModels(config.models, { env }), transcript, changeSet: change, impacted: { routes: ["/"], pages: ["/"] }, mapped: ["src/cart.tsx"], additions: { routes: ["/wishlist"], endpoints: ["GET /api/wishlist"] } };
  const r = await proposeCases(o);
  assert.deepEqual(r.added.map((x) => [x.id, x.title, x.status]), [["shop-6", "A guest saves a widget to the wishlist and finds it there", "planned"], ["api-wishlist-1", "A guest GET /api/wishlist gets the saved widgets", "planned"]]);
  assert.deepEqual(r.dropped, [
    "A guest opens the cart: it cites none of the routes the change touches or added (/, /wishlist, GET /api/wishlist)",
    "A guest sorts the widgets by price: knowledge file crawl/nope.md does not exist under .omniqa/knowledge",
    "A guest checks out a widget: suite shop already has a case with this title on the dev tier",
    "A guest shares the wishlist: it has no tag: give it one, the area of the product it belongs to most",
  ], "a refused case is dropped with its reason and the others stay");
  assert.deepEqual(r.added.map((x) => x.tags), [["@wishlist"], ["@shop"]], "one tag a case: a sync asks once, so an answer of several is not lost over them, and its first is the case's group");
  assert.deepEqual(r.leftOut, []);
  let plan = await planOnDisk();
  assert.deepEqual(plan.suites.map((s) => [s.slug, s.title, s.cases.length]), [["shop", "Shop", 6], ["api-wishlist", "Wishlist API", 1]]);
  assert.deepEqual([plan.suites[0]!.cases[5]!.knowledge, plan.suites[1]!.cases[0]!.knowledge], [["repos/shop/map.md › Routes"], ["repos/shop/map.md › Routes"]], "a citation written with a literal \\u203a or a > is read as ›");
  assert.equal(plan.suites[0]!.cases[0]!.status, "written", "the existing cases are untouched");
  const prompt = models.lastPrompt("planner");
  assert.match(prompt, /^Propose a case only for functionality this change added or changed: something a user can now do, or a flow that now behaves differently \(a new page, form, field, control, link, option, validation, state, endpoint or permission\)\. A change of wording or looks adds no case, and a reworded step of an existing test is the fixer's\. What the change broke or took away adds no case: a link that now leads nowhere, a control that now does nothing, a page that no longer opens is a defect to report, never a behaviour to plan\. Propose nothing an existing case covers, a skipped one included: a skipped case was declined\. An empty list is the right answer for a change that adds no functionality\. The most important case first\. /);
  assert.match(prompt, /\nEnvironments: [^\n]+\nSign-in: [^\n]+\nThe change:\nmanual on shop \(aaaaaaa\.\.bbbbbbb\): 1 commit, 1 file — feat\(cart\): rename Checkout to Add to cart on purpose\n  bbbbbbb [^\n]+\n  files: src\/cart\.tsx \(modified\)\n--- src\/cart\.tsx\n@@ -1 \+1 @@\n-<button>Checkout<\/button>\n\+<button>Add to cart<\/button>\nRoutes and pages the change touches: \/\nRoutes added: \/wishlist\nHandlers added: GET \/api\/wishlist\nKnowledge files \(path › sections\):\n/, "the cases are proposed from the hunks, under the same sign-in facts as the plan");
  assert.match(prompt, /\nThe plan as it stands \(tests\/plan\.md\):\n# Test plan: Shop\n/);
  assert.ok(!prompt.includes("The change is live on"), "no environment, no line about where the cases run");
  assert.ok(!prompt.includes("What the tests found"), "no failed test, no line about what the tests found");

  const planFile = join(project, "tests", "plan.md");
  const untouched = [await readFile(planFile, "utf8"), (await stat(planFile)).mtimeMs];
  // Where the project says what its admin does for a test, the cases of a change are proposed knowing it.
  await writeFile(join(project, ".omniqa", "admin.ts"), `export default { account: "boss", signIn: () => undefined, actions: { "give plan": { does: "puts the member on a paid plan", args: { plan: "pro or team" }, run: () => undefined }, "delete member": { does: "deletes the member's account", run: () => undefined } } };\n`);
  assert.deepEqual(await proposeCases(o).then((x) => [x.added, x.leftOut, x.dropped]), [[], [], []], "a change that adds no functionality gets no case");
  await rm(join(project, ".omniqa", "admin.ts"));
  assert.match(models.lastPrompt("planner"), /\nSign-in: [^\n]+\nAdmin actions \(\.omniqa\/admin\.ts\), run through the product's admin API, where "the member" is the account the test signed up: give plan \(plan: pro or team\): puts the member on a paid plan; delete member: deletes the member's account\. No test can run them yet: they sign in as the account boss, which \.omniqa\/test-accounts\.yaml does not have\nThe change:\n/);
  assert.deepEqual([await readFile(planFile, "utf8"), (await stat(planFile)).mtimeMs], untouched, "and the plan file is not written");

  const many = await proposeCases(o);
  assert.equal(MAX_PROPOSALS, 10);
  assert.deepEqual(many.added.map((x) => x.id), ["shop-7", "shop-8", "shop-9", "shop-10", "shop-11", "shop-12", "shop-13", "shop-14", "shop-15", "shop-16"]);
  assert.deepEqual(many.leftOut, ["A guest adds widget 11 to the cart and sees it counted", "A guest adds widget 12 to the cart and sees it counted"], "the titles over the limit are named, not planned");
  assert.equal((await planOnDisk()).suites[0]!.cases.length, 16);

  // live on a read-only production environment that explores: the job writes there, so every kept case is of its tier
  const live = { ...product, environments: { ...product.environments, live: { ...product.environments.staging!, tier: "prod" as const, mutations: false } } };
  const onLive = await proposeCases({ ...o, product: live, environment: { name: "live", tier: "prod", mutations: false } });
  assert.deepEqual(onLive.added.map((x) => [x.id, x.tiers]), [["shop-17", ["prod"]]]);
  assert.deepEqual(onLive.dropped, ["A guest subscribes to the newsletter in the footer: it mutates on the production tier, whose environments are read-only (mutations: false); mark it read-only or drop prod from its tiers"]);
  plan = await planOnDisk();
  assert.deepEqual(plan.suites[0]!.tiers, ["dev", "prod"], "the suite's tiers widen to the case's");
  assert.match(models.lastPrompt("planner"), /\nHandlers added: GET \/api\/wishlist\nThe change is live on live \(prod tier, mutations off\): the cases run there\.\nKnowledge files /);
});

test("the fixer keeps the writer's rules: a rewrite that opens a second page with goto, or that quotes a secret, is refused before any run, and the refusal is the next round's feedback", async () => {
  const jump: TestStep[] = [{ kind: "goto", value: "/" }, { kind: "goto", value: "/cart" }, { kind: "assert", value: "the cart shows one item" }];
  const quoting: TestStep[] = [...FIXED.slice(0, 2), { kind: "assert", value: "the cart page shows the key fake" }];
  models.script("fix-test", [{ decision: "intended", reasoning: "r1", steps: jump }, { decision: "intended", reasoning: "r2", steps: quoting }, { decision: "intended", reasoning: "r3", steps: FIXED }]);
  models.script("review-tests", [approve]);
  const from = models.calls.length;
  const prompts: string[] = [];
  const { f } = await fixer((line) => prompts.push(line));
  const r = await f.fix(await selected("shop-5"), "behavior changed at step 1");
  f.close();
  assert.deepEqual([r.status, r.rounds], ["fixed", 3]);
  assert.equal(models.calls.slice(from).filter((x) => x === "review-tests").length, 1, "the refused rewrites needed no run and no reviewer");
  assert.deepEqual(prompts.filter((l) => l.includes("rewrite refused")), ['  shop-5 round 1: intended — r1; rewrite refused: step 2: goto opens the starting page only (the first step); reach "/cart" the way a user does: a do step that clicks the link or button that leads there', "  shop-5 round 2: intended — r2; rewrite refused: step 3: it carries an account value or a secret (an account field of product.yaml or an env value the config names): describe it instead (\"the header shows the signed-in member's email\"), never quote it"]);
  assert.match(models.lastPrompt("fix-test"), /\n\nReviewer feedback on your previous rewrite: refused: step 3: it carries an account value or a secret /);
});

test("a rewrite refused in every round is never written: the case needs a human with the steps it had, not with the ones that quoted a secret", async () => {
  const planText = await readFile(join(project, "tests", "plan.md"), "utf8");
  const source = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  const quoting: TestStep[] = [...FIXED.slice(0, 2), { kind: "assert", value: "the cart page shows the key fake" }];
  models.script("fix-test", [1, 2, 3].map((n) => ({ decision: "intended", reasoning: `r${n}`, steps: quoting })));
  try {
    const { f } = await fixer(() => undefined);
    const r = await f.fix(await selected("shop-5"), "behavior changed at step 1");
    f.close();
    assert.equal(r.status, "needs-human");
    const written = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
    assert.doesNotMatch(written, /shows the key fake/, "the refused step is in no file");
    assert.match(written, /\/\/ needs a human: refused: step 3: it carries an account value or a secret /, "the fixme says why");
  } finally {
    await writeFile(join(project, "tests", "plan.md"), planText);
    await writeFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), source);
  }
});

test("the fixer rewrites a case's own test only: a block under its id that carries another title is left alone, and the case needs a human", async () => {
  const planText = await readFile(join(project, "tests", "plan.md"), "utf8");
  const source = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  const s = await selected("shop-2");
  const from = models.calls.length;
  const lines: string[] = [];
  const { f } = await fixer((line) => lines.push(line));
  // The plan row was renumbered by an older version: shop-2 is another case than the test of that id.
  const r = await f.fix({ suite: s.suite, case: { ...s.case, title: "A guest pays by card" } }, "behavior changed at step 1");
  f.close();
  const why = 'tests/dev/e2e/shop.e2e.ts holds a test titled "shop-2: A guest checks out again" under this case\'s id, and this case is "shop-2: A guest pays by card": another case\'s test is not replaced. Give that test the id and title of its own row in tests/plan.md, or remove it when it has none, then write shop-2 again';
  assert.deepEqual([r.status, r.rounds, r.calls, r.feedback], ["needs-human", 0, 0, why]);
  assert.deepEqual(lines, [`  shop-2: needs a human: ${why}`]);
  assert.equal(models.calls.length, from, "no model is asked");
  assert.equal(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), source, "the test is as it was");
  await writeFile(join(project, "tests", "plan.md"), planText);
});

test("a test the fixer cannot read (somebody's own lines in it, an API test) needs a human for this failure and stays a written case: set to needs-human in the plan, it was left out of every later deploy check, and nobody heard of it again", async () => {
  const planText = await readFile(join(project, "tests", "plan.md"), "utf8");
  const source = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  const stateBefore = (await readState(project)).tests?.needsHuman ?? 0;
  try {
    const s = await selected("shop-2");
    // A line of somebody's own in the block: the test runs as before, and is no longer the writer's lines alone.
    const edited = source.replace('test("shop-2: A guest checks out again"', 'test("shop-2: A guest checks out again"').replace(/(test\("shop-2: [^\n]*\n)/, "$1  const started = Date.now();\n");
    assert.notEqual(edited, source);
    await writeFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), edited);
    const from = models.calls.length;
    const lines: string[] = [];
    const { f } = await fixer((line) => lines.push(line));
    const r = await f.fix(s, "behavior changed at step 1");
    f.close();
    const why = "tests/dev/e2e/shop.e2e.ts holds no block the fixer can read for shop-2 (hand-written lines)";
    assert.deepEqual([r.status, r.rounds, r.calls, r.feedback], ["needs-human", 0, 0, why]);
    assert.deepEqual(lines, [`  shop-2: needs a human: ${why}; the case stays written, so the next check runs its test again`]);
    assert.equal(models.calls.length, from, "no model is asked");
    const row = parsePlan(await readFile(join(project, "tests", "plan.md"), "utf8")).suites.flatMap((suite) => suite.cases).find((c) => c.id === "shop-2");
    assert.equal(row?.status, "written", "a sync runs the written cases: this one is still among them");
    assert.equal((await readState(project)).tests?.needsHuman ?? 0, stateBefore, "and it is no case the writer left for a human");
  } finally {
    await writeFile(join(project, "tests", "plan.md"), planText);
    await writeFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), source);
  }
});

test("the fixer reads a test that calls a steps function: the call is a step its rewrite keeps, told with the lines of the function, and a step behind the call that the rewrite leaves alone keeps its recording", async () => {
  const [testFile, sidecar, planFile] = [join(project, "tests", "dev", "e2e", "shop.e2e.ts"), join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), join(project, "tests", "plan.md")];
  const kept = await Promise.all([testFile, sidecar, planFile].map((f) => readFile(f, "utf8")));
  const title = "shop-1: A guest checks out a widget";
  try {
    await mkdir(join(project, "tests", "steps"), { recursive: true });
    await writeFile(join(project, "tests", "steps", "cart.ts"), 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n');
    const s = await selected("shop-1");
    const called: TestStep[] = [{ kind: "goto", value: "/" }, { kind: "steps", value: "addToCart" }, { kind: "do", value: 'click "Checkout"' }, { kind: "assert", value: "the cart shows one item" }];
    await writeFile(testFile, upsertTest(kept[0], "shop-1", renderE2eTest(s.case, called), "e2e"));
    // What the test had recorded: the call at its place, the step the change broke, and an assert whose evidence the page still shows.
    const all = JSON.parse(kept[1] as string) as Record<string, Record<string, unknown>>;
    all[title] = { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" }, [stepKey(1, 'click "Checkout"')]: { intent: 'click "Checkout"', actions: [{ verb: "click", seen: { role: "button", name: "Checkout" } }] }, [stepKey(2, "the cart shows one item")]: { claim: "the cart shows one item", evidence: "Cart:" } };
    await writeFile(sidecar, `${JSON.stringify(all, null, 2)}\n`);
    const rewrite = [called[0], called[1], { kind: "do", value: 'click "Add to cart"' }, called[3]];
    models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart; the hunk shows the new label", steps: [called[0], { kind: "steps", value: "pay" }, called[3]] }, { decision: "intended", reasoning: "the commit renames Checkout to Add to cart; the hunk shows the new label", steps: rewrite }]);
    models.script("review-tests", [approve]);
    const { f } = await fixer();
    const r = await f.fix(s, 'behavior changed at step 2 ("click \\"Checkout\\"") on desktop: the flow is gone');
    f.close();
    // A rewrite that calls a function the project has not is refused before any run, as any step the writer's rules refuse.
    assert.deepEqual([r.status, r.rounds], ["fixed", 2]);
    assert.match(await readFile(testFile, "utf8"), /test\("shop-1: A guest checks out a widget", \{ tag: \["@mine"\] \}, async \(\{ page, agent \}\) => \{\n  await page\.goto\("\/"\);\n  await agent\.steps\.addToCart\(\);\n  await agent\.do\("click \\"Add to cart\\""\);\n  await agent\.assert\("the cart shows one item"\);\n\}\);/);
    const rec = (JSON.parse(await readFile(sidecar, "utf8")) as Record<string, Record<string, { steps?: string; intent?: string; claim?: string; evidence?: string }>>)[title]!;
    assert.deepEqual(Object.entries(rec).map(([key, e]) => [key.split(":")[0], e.steps ?? e.intent ?? e.claim, e.evidence]).toSorted(), [["0", "addToCart", undefined], ["1", 'click "Add to cart"', undefined], ["2", "the cart shows one item", "Cart:"]], "the assert behind the call was not planned again: its place counts the call");
    assert.match(models.lastPrompt("fix-test"), /\nSteps of the test \(tests\/dev\/e2e\/shop\.e2e\.ts\):\n- goto "\/"\n- steps "addToCart"\n- do "click \\"Checkout\\""\n- assert "the cart shows one item"\nSteps functions the test calls, each as one step[^\n]*:\ntests\/steps\/cart\.ts › addToCart\n  await agent\.do\("click \\"Add to cart\\""\);\n  await agent\.assert\("the cart shows one item"\);\nFailure: behavior changed at step 2 /);
    assert.match(models.lastPrompt("fix-test"), /\nReviewer feedback on your previous rewrite: refused: step 2: no steps function "pay"; the project's steps functions: addToCart$/);
    assert.match(models.lastPrompt("review-tests"), /\nRecorded steps \(tests\/__recordings__\/dev\/e2e\/shop\.json\):\n1\. steps "addToCart": do "click \\"Add to cart\\"": click button "Add to cart"; assert "the cart shows one item": evidence "Cart: 1 item"\n2\. do "click \\"Add to cart\\"": click button "Add to cart"\n3\. assert "the cart shows one item": evidence "Cart:"\nSteps functions the test calls, each as one step[^\n]*:\ntests\/steps\/cart\.ts › addToCart\n/);
  } finally {
    await Promise.all([testFile, sidecar, planFile].map((f, i) => writeFile(f, kept[i] as string)));
    await rm(join(project, "tests", "steps"), { recursive: true, force: true });
    await rm(join(project, "tests", "__recordings__", "dev", "steps"), { recursive: true, force: true });
  }
});

test("a sync's proposal takes an id nothing carries: not one a case took along to another suite, and not one of a test still on disk", async () => {
  const planFile = join(project, "tests", "plan.md");
  const testFile = join(project, "tests", "dev", "e2e", "shop.e2e.ts");
  const [planText, source] = [await readFile(planFile, "utf8"), await readFile(testFile, "utf8")];
  try {
    // A re-plan moved the suite's last case into a suite of its own, where it kept its id; and a case dropped long ago left its test.
    const plan = await planOnDisk();
    const moved = plan.suites[0]!.cases.pop()!;
    const highest = Number(moved.id.split("-").at(-1));
    plan.suites.push({ slug: "checkout", title: "Checkout", tiers: ["dev"], cases: [moved] });
    await writePlan(planFile, plan);
    await writeFile(testFile, `${source}\ntest("shop-${highest + 3}: A guest reads the old banner", async ({ page }) => {\n  await page.goto("/");\n});\n`);
    models.script("planner", [{ cases: [answered("A guest empties the wishlist", { routes: ["/wishlist"] }), answered("A guest shares the wishlist", { routes: ["/wishlist"] })] }]);
    const config = await loadConfig(project);
    const product = await loadProduct(project, env);
    const transcript = await openTranscript(join(project, ".omniqa", "runs"), `propose-ids-${Date.now()}.jsonl`);
    const r = await proposeCases({ cwd: project, env, config, product, models: createModels(config.models, { env }), transcript, changeSet: change, impacted: { routes: ["/"], pages: ["/"] }, mapped: ["src/cart.tsx"], additions: { routes: ["/wishlist"], endpoints: [] } });
    assert.deepEqual(r.added.map((c) => c.id), [`shop-${highest + 4}`, `shop-${highest + 5}`], r.dropped.join("; "));
    // The plan the sync wrote is one every command can read.
    const written = await planOnDisk();
    assert.equal(new Set(written.suites.flatMap((suite) => suite.cases.map((c) => c.id))).size, written.suites.flatMap((suite) => suite.cases).length);
  } finally {
    await writeFile(planFile, planText);
    await writeFile(testFile, source);
  }
});
