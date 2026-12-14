import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { buildPlan, parsePlan, parseProposals, pushSynced, readState, recordLastSeen, stepKey, writePlan, writeState } from "@omniqa/core";
import { fixtureRepo } from "../../core/test/dissect-fixture.ts";
import { markerAnswersFor, ownChanges, sameCommit, testsStandAt, waitingAfter } from "../src/sync.ts";
import { renderE2eTest, upsertTest } from "../src/writer.ts";
import { cleanEnv, fakeGitHub, fakeModelServer, fakeProject, gitIn, gitProject, runCli, shopSite, type FakeGitHub, type FakeModelServer } from "./helpers.ts";

let site: { url: string; close(): void };
let models: FakeModelServer;
let github: FakeGitHub;
let hooks: Server;
let hookUrl: string;
/** Every body the fake team channel received, in order. */
const posted: { text: string }[] = [];
let dir: string;
let repo: string;
let name: string;
let c1: string;
let c2: string;
/** The repository's map as the ingest at c1 wrote it: what a checkout holds until a sync commits. */
let mapAtC1: string;

const commitAll = async (message: string): Promise<string> => {
  await gitIn(repo, "add", "-A");
  await gitIn(repo, "commit", "-q", "-m", message);
  return gitIn(repo, "rev-parse", "HEAD");
};
const pc = (title: string, routes: string[], tiers: ("dev" | "prod")[]) => ({ title, type: "e2e" as const, priority: "P1" as const, tier: tiers.at(-1) as "dev" | "prod", tags: [], mutating: true, preconditions: "", knowledge: ["crawl/home.md › Page"], routes, status: "written" as const });
/** A recorded click with the reaction the fake shop gives it (the cart's line changes): a recording without one is filled in by the run, which is a change of the tests a sync then commits. */
const click = (label: string) => ({ verb: "click", targets: [{ kind: "role", role: "button", name: label }], fingerprint: { tag: "button", text: label }, reaction: "screen" });
const configFile = (extra: string) => `import { defineConfig } from "omniqa";
export default defineConfig({ models: { default: { provider: "openai-compatible", model: "fake", baseUrl: ${JSON.stringify(models.url)}, apiKeyEnv: "OPENAI_API_KEY" } }, gitHosts: { github: { url: ${JSON.stringify(github.url)}, tokenEnv: "FAKE_TOKEN" } }, ${extra} });
`;
const CHANGELOG = (repoName: string) => `changelog: { host: "github", repo: "o/${repoName}", branch: "main", tokenEnv: "PRODUCT_TOKEN" }, notify: { webhookEnv: "TEAM_WEBHOOK" }`;
/** The marker of this project's branch and folder: the fixture's checkout is on `feature`, the project at the repository's top. */
const MARKER = "refs/omniqa/synced/feature/top";
const testFile = () => join(dir, "tests", "shop.e2e.ts");
const recordingFile = () => join(dir, "tests", "__recordings__", "shop.json");
let original: { source: string; recording: string };
/** shop-2 as the fixture wrote it, clicking a Checkout button the shop never had: every test that needs a failure starts here. */
const restoreTests = async (): Promise<void> => {
  await writeFile(testFile(), original.source);
  await writeFile(recordingFile(), original.recording);
};

// A test is a story of its own: the pull requests the ones before it opened were merged or closed since.
beforeEach(() => github.opened.forEach((_, i) => github.closed.add(i + 1)));

before(async () => {
  site = await shopSite();
  models = await fakeModelServer();
  repo = await fixtureRepo();
  name = basename(repo);
  await gitIn(repo, "init", "-q", "-b", "main");
  await gitIn(repo, "config", "user.name", "T");
  await gitIn(repo, "config", "user.email", "t@t.test");
  c1 = await commitAll("feat: the shop");
  github = await fakeGitHub(repo);
  // A Slack-shaped channel: records every { text } body; /down answers 500.
  hooks = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      posted.push(JSON.parse(body) as { text: string });
      res.writeHead(req.url === "/down" ? 500 : 200);
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => hooks.listen(0, "127.0.0.1", resolve));
  hookUrl = `http://127.0.0.1:${(hooks.address() as { port: number }).port}`;
  dir = await fakeProject(site.url, models);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: true }\n  live: { url: ${site.url}, tier: production, explore: true, replay: true }\nrepos: [${JSON.stringify(repo)}]\n`);
  await writeFile(join(dir, "omniqa.config.ts"), configFile(CHANGELOG(name)));
  assert.equal((await runCli(["ingest", repo], dir)).code, 0);
  mapAtC1 = await readFile(join(dir, ".omniqa", "knowledge", "repos", name, "map.md"), "utf8");
  // Three written cases: two on both tiers, one on dev only. The recordings replay on the fake shop, except "Checkout", which it never had.
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [pc("A guest adds a widget to the cart", ["/"], ["dev", "prod"]), pc("A guest checks out", ["/"], ["dev", "prod"]), pc("A guest reads about", ["/about"], ["dev"])] }] }, { product: "Shop", date: "2026-11-09" });
  const cases = plan.suites[0]!.cases;
  // The first two as a plan from before a case ran on one tier has them: a sync still reads such a plan, and runs them on both.
  for (const c of cases.slice(0, 2)) c.tiers = ["dev", "prod"];
  plan.suites[0]!.tiers = ["dev", "prod"];
  for (const c of cases) {
    c.status = "written";
    c.file = "tests/shop.e2e.ts";
  }
  await writePlan(join(dir, "tests", "plan.md"), plan);
  let source: string | undefined;
  source = upsertTest(source, "shop-1", renderE2eTest(cases[0]!, [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }]), "e2e");
  source = upsertTest(source, "shop-2", renderE2eTest(cases[1]!, [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Checkout"' }, { kind: "assert", value: "the cart shows one item" }]), "e2e");
  source = upsertTest(source, "shop-3", renderE2eTest(cases[2]!, [{ kind: "goto", value: "/about" }, { kind: "expectTitle", value: "About" }]), "e2e");
  const recording = `${JSON.stringify({
    "shop-1: A guest adds a widget to the cart": { [stepKey(0, 'click "Add to cart"')]: { intent: 'click "Add to cart"', actions: [click("Add to cart")] }, [stepKey(1, "the cart shows one item")]: { claim: "the cart shows one item", evidence: "Cart: 1 item" } },
    "shop-2: A guest checks out": { [stepKey(0, 'click "Checkout"')]: { intent: 'click "Checkout"', actions: [click("Checkout")] }, [stepKey(1, "the cart shows one item")]: { claim: "the cart shows one item", evidence: "Cart: 1 item" } },
  }, null, 2)}\n`;
  original = { source: source as string, recording };
  await mkdir(join(dir, "tests", "__recordings__"), { recursive: true });
  await restoreTests();
  await mkdir(join(dir, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n<!-- knowledge: ${name} ${c1.slice(0, 7)} 2026-11-09T00:00:00.000Z -->\n\n### Page\n\n- route: /\n- url: ${site.url}/\n- title: Shop\n\n### Elements\n\ne1 | link | About\ne2 | button | Add to cart\n`);
  await writeFile(join(dir, ".omniqa", "knowledge", "xref.md"), `# Cross-reference\n\n## Pages to routes\n\n| page (crawl) | route (code) | confidence | evidence |\n|---|---|---|---|\n| / | / | exact | src/app/routes.tsx:7 |\n`);
  // The product change every test syncs: the login page becomes a modal, the wishlist a page; the Checkout button was renamed.
  await writeFile(join(repo, "src", "app", "routes.tsx"), (await readFile(join(repo, "src", "app", "routes.tsx"), "utf8")).replace('const paths = ["/", "/login"];', 'const paths = ["/", "/wishlist"];'));
  c2 = await commitAll("feat(cart): rename Checkout to Add to cart on purpose");
});
after(async () => {
  site.close();
  await models.close();
  await github.close();
  await new Promise<void>((resolve) => hooks.close(() => resolve()));
});

test("omniqa sync --to <sha> alone starts from the last synced commit, else the commit the knowledge was built from, else asks for --from", async () => {
  const saved = await readState(dir);
  const state = await readState(dir);
  if (state.knowledge !== undefined) delete state.knowledge.commit;
  await writeState(dir, state);
  try {
    const none = await runCli(["sync", "--to", c2, "--dry-run"], dir);
    assert.equal(none.code, 1, none.stdout + none.stderr);
    assert.match(none.stderr, new RegExp(`^omniqa sync: no commit to compare from for ${name}: nothing synced yet and no knowledge built from it; pass --from <sha>\\n`));
    const known = await readState(dir);
    known.knowledge = { ...known.knowledge, commit: `${name} ${c1.slice(0, 7)}`, builtAt: "2026-11-09T00:00:00.000Z" };
    await writeState(dir, known);
    const fromKnowledge = await runCli(["sync", "--to", c2, "--dry-run"], dir);
    assert.equal(fromKnowledge.code, 0, fromKnowledge.stdout + fromKnowledge.stderr);
    assert.match(fromKnowledge.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, 1 file — feat\\(cart\\): rename Checkout to Add to cart on purpose\\n`), "the knowledge describes c1, so the sync starts there");
    const moved = await readState(dir);
    moved.knowledge = { ...moved.knowledge, commit: `${name} ${c2.slice(0, 7)}` };
    await writeState(dir, moved);
    await recordLastSeen(dir, name, c1);
    const fromSeen = await runCli(["sync", "--to", c2, "--dry-run"], dir);
    assert.equal(fromSeen.code, 0, fromSeen.stdout + fromSeen.stderr);
    assert.match(fromSeen.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, `), "a synced commit wins over the knowledge commit, which would give an empty range here");
  } finally {
    await writeState(dir, saved);
  }
});

test("the run comes first, then the knowledge, then the fixer for every failed case; a budget of one stops the sync in the fix pass with the run's outcomes kept", async () => {
  await restoreTests();
  await recordLastSeen(dir, name, c1);
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] }]);
  const r = await runCli(["sync", "--from", c1, "--to", c2, "--budget", "1", "--no-persist"], dir);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const out = r.stdout;
  const at = (re: RegExp) => {
    const m = re.exec(out);
    assert.ok(m !== null, `${re} in:\n${out}`);
    return m.index;
  };
  const run = at(/\ntests: 3 impacted cases; running 3 written on staging \(desktop\): shop-1, shop-2, shop-3\n  shop-1: pass\n  shop-2: behaviour changed — behavior changed at step 1 \("click \\"Checkout\\""\) on desktop: the flow is gone\n  shop-3: pass\n/);
  const knowledge = at(new RegExp(`\\nstatic: ${name} `));
  const fix = at(/\nfix: 1 failed case: shop-2\n  shop-2 round 1: intended — the commit renames Checkout to Add to cart; test rewritten \(3 steps\)\n/);
  assert.ok(run < knowledge && knowledge < fix, "run, then knowledge, then fix");
  assert.match(out, /\nomniqa sync: stopped: model call budget of 1 reached \(used \d+\); raise it with --budget\n$/, "the fixer's decision was the one call; the fixer charges its re-run, so the reviewer was over the budget");
  assert.match(out, /\ntests: ran 3: passed 2, healed 0, fixed 0, regressions 0, needs a human 0, failed 1; skipped 0, planned 0; \d+ model calls\n/, "the run's outcomes are kept; its heal and verdict calls count in the total but never stop the sync");
  const s = (await readState(dir)).changelog?.syncs.at(-1);
  assert.match(s?.stopped ?? "", /^model call budget of 1 reached/);
  assert.deepEqual([s?.tests.ran, s?.tests.failed, s?.budget], [3, 1, 1]);
});

test("--suite runs every written case of the environment's tier on it, the crawl follows --env and the summary says suite on <env>", async () => {
  await restoreTests();
  await recordLastSeen(dir, name, c1);
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] }]);
  models.script("review-tests", [{ verdict: "approve", feedback: "", evidence: "the step follows the commit" }]);
  const r = await runCli(["sync", "--to", c2, "--env", "live", "--suite", "--no-persist"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = r.stdout;
  assert.match(out, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\)`), "--from defaults to the last synced commit");
  assert.match(out, /\ntests: suite on live \(desktop\): 2 written cases of the prod tier: shop-1, shop-2\n  shop-1: pass\n  shop-2: behaviour changed — behavior changed at step 1/, "shop-3 runs on dev only, so the production suite leaves it out");
  assert.match(out, /\ncrawl live as guest: 1 page \(\/\): \d+ requests, \d+ endpoint rows? merged\n/, "the impacted page is re-crawled where the deploy landed, not on the dev tier");
  assert.match(out, /\nfix: 1 failed case: shop-2\n[\s\S]*\n  shop-2: fixed tests\/shop\.e2e\.ts \(\d+ model calls, [\d.]+ s\)\n/, "the fixer runs on production because it explores");
  assert.match(out, /\ntests: ran 2: passed 1, healed 0, fixed 1, regressions 0, needs a human 0, failed 0; skipped 0, planned 0; \d+ model calls\n/);
  assert.match(await readFile(testFile(), "utf8"), /test\("shop-2: A guest checks out"[^\n]*\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Add to cart\\""\);/);
  const state = await readState(dir);
  const s = state.changelog?.syncs.at(-1);
  assert.deepEqual([s?.suite, s?.environment, state.changelog?.lastSeen[name]], [true, "live", c2]);
  const status = await runCli(["status"], dir);
  assert.match(status.stdout, new RegExp(`\\nLast sync: \\d{4}-[^ ]+ manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): suite on live; impact `));
});

test("--suite alone is a deploy of the branch head on the production environment: --to defaults to the repository's HEAD, --env to the first production-tier environment; an empty --to or --env counts as absent; without a production tier the suite runs on the default environment", async () => {
  await restoreTests();
  await recordLastSeen(dir, name, c1);
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] }]);
  models.script("review-tests", [{ verdict: "approve", feedback: "", evidence: "the step follows the commit" }]);
  const r = await runCli(["sync", "--suite", "--no-persist"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\)`), "from the last synced commit to the HEAD of the repos: path");
  assert.match(r.stdout, /\ntests: suite on live \(desktop\): 2 written cases of the prod tier: shop-1, shop-2\n/);
  const state = await readState(dir);
  const s = state.changelog?.syncs.at(-1);
  assert.deepEqual([s?.suite, s?.environment, state.changelog?.lastSeen[name]], [true, "live", c2]);
  // the deploy job passes --to "$OMNIQA_SHA" --env "$OMNIQA_ENV", both empty when its hook sent no payload: the same deploy (shop-2 is fixed now, so it passes clean)
  await recordLastSeen(dir, name, c1);
  const empty = await runCli(["sync", "--suite", "--to", "", "--env", "", "--no-persist"], dir);
  assert.equal(empty.code, 0, empty.stdout + empty.stderr);
  assert.match(empty.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\)`));
  assert.match(empty.stdout, /\ntests: suite on live \(desktop\): 2 written cases of the prod tier: shop-1, shop-2\n  shop-1: pass\n  shop-2: pass\n/);
  assert.equal((await readState(dir)).changelog?.syncs.at(-1)?.environment, "live");
  // a product without a production-tier environment (init's default, a dev environment only) runs the suite on its default environment
  const yaml = join(dir, ".omniqa", "product.yaml");
  const yamlBefore = await readFile(yaml, "utf8");
  await writeFile(yaml, yamlBefore.replace(/\n  live: [^\n]*/, ""));
  try {
    await recordLastSeen(dir, name, c1);
    const dev = await runCli(["sync", "--suite", "--no-persist"], dir);
    assert.equal(dev.code, 0, dev.stdout + dev.stderr);
    assert.match(dev.stdout, /\ntests: suite on staging \(desktop\): 3 written cases of the dev tier: shop-1, shop-2, shop-3\n/, "the dev tier's suite, shop-3 included");
    assert.equal((await readState(dir)).changelog?.syncs.at(-1)?.environment, "staging");
  } finally {
    await writeFile(yaml, yamlBefore);
  }
});

test("a repos: git url is read through the host as a webhook is: --suite alone takes the head of changelog.branch, --to <sha> that commit; a fresh checkout has no clone to ask and none is made before the knowledge pass", async () => {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const yamlBefore = await readFile(yaml, "utf8");
  // the fake GitHub serves o/<name> from the fixture repository; --dry-run stops before the knowledge pass, so the url is never cloned
  await writeFile(yaml, yamlBefore.replace(`repos: [${JSON.stringify(repo)}]`, `repos: ["https://github.com/o/${name}"]`));
  try {
    await recordLastSeen(dir, name, c1);
    const seen = github.requests.length;
    const head = await runCli(["sync", "--suite", "--dry-run"], dir, { FAKE_TOKEN: "t" });
    assert.equal(head.code, 0, head.stdout + head.stderr);
    assert.match(head.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, 1 file — feat\\(cart\\): rename Checkout to Add to cart on purpose\\n`), "the branch head through the host, named as product.yaml names the repository");
    assert.match(head.stdout, /\ndry run: nothing updated\n$/);
    assert.ok(github.requests.slice(seen).includes(`GET /api/v3/repos/o/${name}/branches/main`), "the head came from the host");
    assert.ok(github.requests.slice(seen).some((p) => p.startsWith(`GET /api/v3/repos/o/${name}/compare/${c1}...${c2}`)), "the change set came from the host's compare");
    assert.ok(!existsSync(join(dir, ".omniqa", "repos", name)), "nothing cloned");
    await recordLastSeen(dir, name, c1);
    const to = await runCli(["sync", "--to", c2, "--suite", "--dry-run"], dir, { FAKE_TOKEN: "t" });
    assert.equal(to.code, 0, to.stdout + to.stderr);
    assert.match(to.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, 1 file`));
    assert.match(to.stdout, /\ndry run: nothing updated\n$/);
  } finally {
    await writeFile(yaml, yamlBefore);
  }
});

test("a production environment that does not explore gets no fixer: the failed case stays failed and says why", async () => {
  await restoreTests();
  await recordLastSeen(dir, name, c1);
  const yaml = join(dir, ".omniqa", "product.yaml");
  const yamlBefore = await readFile(yaml, "utf8");
  await writeFile(yaml, yamlBefore.replace("live: { url: " + site.url + ", tier: production, explore: true, replay: true }", "live: { url: " + site.url + ", tier: production, explore: false, replay: true }"));
  const calls = models.calls.length;
  try {
    posted.length = 0;
    const r = await runCli(["sync", "--to", c2, "--env", "live", "--suite", "--no-persist"], dir, { TEAM_WEBHOOK: `${hookUrl}/hook` });
    // A test that fails where no fixer may act is still a failing test on the deployed product: the run ends red.
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /\nomniqa sync: failed: 1 test still failing \(shop-2\)\n$/);
    assert.equal(posted.length, 1, "one message, when the sync has ended");
    assert.match(posted[0]!.text, new RegExp(`^❌ \\*1 still failing on live\\* after ${name} \`${c2.slice(0, 7)}\`\\n• \`shop-2\`[^\\n]*\\n✅ 1 passed$`));
    assert.match(r.stdout, /\n  shop-2: not fixed — live is a production environment with explore off\n/);
    // The crawl is not the fixer: it follows --env to where the change is live, whatever explore says there.
    assert.doesNotMatch(r.stdout, /\ncrawl: [^\n]*explore/);
    assert.doesNotMatch(r.stdout, /\nfix: [^\n]*\n  shop-2 round/);
    assert.ok(!models.calls.slice(calls).includes("fix-test"), "no fixer call");
    const s = (await readState(dir)).changelog?.syncs.at(-1);
    assert.equal(s?.tests.ran, 2);
    assert.equal(s?.tests.failed, 1);
    const outcome = await readFile(join(dir, ".omniqa", "runs", (await readdir(join(dir, ".omniqa", "runs"))).filter((f) => f.endsWith("-sync.md")).toSorted().at(-1) as string), "utf8");
    assert.match(outcome, /\n### ❌ Still failing\n\n- `shop-2` \*\*A guest checks out\*\*\n  - \*\*Step 1\*\*, [^\n]*; no fixer: live does not explore\n/);
  } finally {
    await writeFile(yaml, yamlBefore);
  }
});

test("every sync posts one message to notify.webhookEnv once it has ended: the result and the id of each test that needs someone, no step and no reason; a clean pass says so too; a channel that is down is one log line; a regression ends the run red, a fixed test does not", async () => {
  const env = { TEAM_WEBHOOK: `${hookUrl}/hook`, PRODUCT_TOKEN: "Checkout" };
  await restoreTests();
  await recordLastSeen(dir, name, c1);
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] }]);
  models.script("review-tests", [{ verdict: "approve", feedback: "", evidence: "the step follows the commit" }]);
  posted.length = 0;
  const r = await runCli(["sync", "--to", c2, "--env", "live", "--suite", "--no-persist"], dir, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal((r.stdout.match(/\nnotify: sent\n/g) ?? []).length, 1, r.stdout);
  assert.equal(posted.length, 1);
  // The lines a sync prints are its report too, and with --persist a commit's or a pull request's text: a secret a test's error or a
  // fixer's reasoning quotes is in none of them (the product token here is the word the renamed button carried).
  assert.ok(r.stdout.includes("[redacted]") && !r.stdout.includes("Checkout"), r.stdout);
  const runs = join(dir, ".omniqa", "runs");
  const report = await readFile(join(runs, (await readdir(runs)).filter((f) => f.endsWith("-sync.md")).toSorted().at(-1)!), "utf8");
  assert.ok(report.includes("[redacted]") && !report.includes("Checkout"), report);
  // A rewritten test says why it was rewritten, in the fixer's words about the change: the step's failure alone says what the run met, not what the change did.
  assert.match(report, /\n### 🔧 Fixed: the change was intended, the test was rewritten to follow it\n\n- `shop-2` \*\*A guest checks out\*\*\n  - \*\*Step 1\*\*, [^\n]+\n  - \*\*Why:\*\* the commit renames \[redacted\] to Add to cart\n/);
  assert.match(posted[0]!.text, new RegExp(`^🔧 \\*1 test rewritten to follow the change on live\\* after ${name} \`${c2.slice(0, 7)}\`\\n• \`shop-2\`[^\\n]*\\n✅ 1 passed$`));
  assert.ok(!posted[0]!.text.includes("Checkout") && !posted[0]!.text.includes("step"), "the message carries no step and no reason: neither a page's words nor a secret can be in it");
  // The failure page of the run in which the test failed: the deploy job keeps the folder as its artifact.
  assert.match(r.stdout, /\n  shop-2: behaviour changed — [^\n]*\nreport: report\/index\.html\n/);
  assert.equal(existsSync(join(dir, "report", "index.html")), true);
  // shop-2 is fixed now: the same deploy passes clean, and the channel hears that too
  await recordLastSeen(dir, name, c1);
  posted.length = 0;
  const clean = await runCli(["sync", "--to", c2, "--env", "live", "--suite", "--no-persist"], dir, env);
  assert.equal(clean.code, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /\ntests: ran 2: passed 2, /);
  assert.equal((clean.stdout.match(/\nnotify: sent\n/g) ?? []).length, 1, clean.stdout);
  assert.equal(posted.length, 1);
  assert.match(posted[0]!.text, new RegExp(`^✅ \\*2 tests passed on live\\* after ${name} \`${c2.slice(0, 7)}\`$`));
  // Without the variable a clean pass has nothing to say about it: the line is for a message somebody would have needed.
  const quiet = await runCli(["sync", "--to", c2, "--env", "live", "--suite", "--no-persist"], dir, { PRODUCT_TOKEN: "Checkout" });
  assert.equal(quiet.code, 0, quiet.stdout + quiet.stderr);
  assert.doesNotMatch(quiet.stdout + quiet.stderr, /notify:/);
  // the channel answers 500: logged, the sync still green
  await restoreTests();
  await recordLastSeen(dir, name, c1);
  models.script("fix-test", [{ decision: "regression", reasoning: "nothing in the change set accounts for it", steps: [] }]);
  posted.length = 0;
  const down = await runCli(["sync", "--to", c2, "--env", "live", "--suite", "--no-persist"], dir, { TEAM_WEBHOOK: `${hookUrl}/down` });
  // A regression is what the deploy job is there to find: the run ends red, whether a channel heard of it or not.
  assert.equal(down.code, 1, down.stdout + down.stderr);
  assert.match(down.stdout, /\nomniqa sync: failed: 1 regression \(shop-2\)\n$/);
  assert.equal((down.stdout.match(/\nnotify: not sent: the webhook answered HTTP 500\n/g) ?? []).length, 1, down.stdout);
  assert.equal(posted.length, 1);
  assert.match(down.stdout, /\n  shop-2: regression — nothing in the change set accounts for it/);
  // What the change broke is reported, not planned: the proposal call reads the verdict, with the rule that a regression is never a case.
  assert.match(models.lastPrompt("planner"), /\nWhat the tests found on this change \(a regression is a defect the change brought in: propose no case for the behaviour it left, [^\n]+\):\n- shop-2 A guest checks out: regression — nothing in the change set accounts for it\n/);
  assert.match(posted.at(-1)!.text, /^❌ \*1 regression on live\* after \S+ `[0-9a-f]{7}`\n• `shop-2`[^\n]*\n✅ 1 passed$/);
  // the variable unset: one log line, nothing posted
  await restoreTests();
  await recordLastSeen(dir, name, c1);
  posted.length = 0;
  models.script("fix-test", [{ decision: "regression", reasoning: "nothing in the change set accounts for it", steps: [] }]);
  // In a CI job the same summary a pull request would carry is the job's own page, opened or not, with the link to the job on it.
  const jobSummary = join(dir, "test-results", "job-summary.md");
  await rm(jobSummary, { force: true });
  const unset = await runCli(["sync", "--to", c2, "--env", "live", "--suite", "--no-persist"], dir, { GITHUB_STEP_SUMMARY: jobSummary, GITLAB_CI: "true", CI_JOB_URL: "https://ci.test/jobs/9", CI_PROJECT_DIR: dir });
  assert.equal(unset.code, 1, unset.stdout + unset.stderr);
  const shown = await readFile(jobSummary, "utf8");
  assert.match(shown, new RegExp(`^## ❌ 1 regression on live after ${name} \`${c2.slice(0, 7)}\`\\n`));
  assert.match(shown, /\n### ❌ Regression: the product is broken\n\nThe fix belongs in \*\*[^*]+\*\*: the test is unchanged and passes again once the product does\.\n\n- `shop-2` \*\*A guest checks out\*\*\n  - \*\*Step 1\*\*, \*click "Checkout"\*: [^\n]+\n  - \*\*Why:\*\* nothing in the change set accounts for it\n/);
  assert.match(shown, /\n<sub>\d+ model calls · \[the job's log and failure page\]\(https:\/\/ci\.test\/jobs\/9\)<\/sub>\n$/);
  assert.ok(!shown.includes("## Log"), "no log on the job's page: the job has its own");
  // A GitLab job that failed keeps the report among its artifacts: the run's last line is where the page in one file opens.
  assert.match(unset.stdout, /\nomniqa sync: failed: 1 regression \(shop-2\)\nomniqa sync: the report in one file: https:\/\/ci\.test\/jobs\/9\/artifacts\/file\/report\/omniqa-sync-e2e-report\.html\n$/);
  assert.equal(existsSync(join(dir, "report", "omniqa-sync-e2e-report.html")), true);
  assert.match(unset.stderr, /omniqa sync: notify: TEAM_WEBHOOK is not set; nothing sent\n/);
  assert.equal(posted.length, 0);
});

test("a sync's tests search the knowledge where the checkout has no index yet, as a CI job's has none: the file is not in git", async () => {
  await restoreTests();
  await recordLastSeen(dir, name, c1);
  await rm(join(dir, ".omniqa", "index.sqlite"), { force: true });
  models.script("fix-test", [{ decision: "regression", reasoning: "nothing in the change set accounts for it", steps: [] }]);
  const r = await runCli(["sync", "--to", c2, "--env", "live", "--suite", "--no-persist"], dir);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  // The heal reviewer of the test pass is the one call that shows it: without an index it was asked with no knowledge at all, and
  // took a look-alike control for the recorded one.
  assert.match(models.lastPrompt("reviewer"), /\nRelevant knowledge:\n/);
});

test("the notifications go out on SLACK_WEBHOOK_URL when the config names no notify block", async () => {
  const config = join(dir, "omniqa.config.ts");
  await writeFile(config, configFile(`changelog: { host: "github", repo: "o/${name}", branch: "main" }`));
  try {
    await restoreTests();
    await recordLastSeen(dir, name, c1);
    models.script("fix-test", [{ decision: "regression", reasoning: "nothing in the change set accounts for it", steps: [] }]);
    posted.length = 0;
    const r = await runCli(["sync", "--to", c2, "--env", "live", "--suite", "--no-persist"], dir, { SLACK_WEBHOOK_URL: `${hookUrl}/hook` });
    assert.equal(r.code, 1, `a regression ends the run red: ${r.stdout}${r.stderr}`);
    assert.equal((r.stdout.match(/\nnotify: sent\n/g) ?? []).length, 1, r.stdout);
    assert.match(posted[0]?.text ?? "", new RegExp(`^❌ \\*1 regression on live\\* after ${name} \`${c2.slice(0, 7)}\`\\n• \`shop-2\``));
  } finally {
    await writeFile(config, configFile(CHANGELOG(name)));
  }
});

test("changelog.tokenEnv reads the product repository through the host when its variable is set; unset, the git host's own token does", async () => {
  await recordLastSeen(dir, name, c1);
  const neither = await runCli(["sync", "--poll", "--dry-run"], dir);
  assert.equal(neither.code, 1, neither.stdout + neither.stderr);
  assert.match(neither.stderr, /FAKE_TOKEN is not set/, "neither token set: the host's own token is the one asked for, not PRODUCT_TOKEN");
  const hostOnly = await runCli(["sync", "--poll", "--dry-run"], dir, { FAKE_TOKEN: "t" });
  assert.equal(hostOnly.code, 0, hostOnly.stdout + hostOnly.stderr);
  assert.match(hostOnly.stdout, new RegExp(`^poll: o/${name} main moved ${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}: `), "the product token unset: the host's token reads the product repository");
  const r = await runCli(["sync", "--poll", "--dry-run"], dir, { PRODUCT_TOKEN: "p" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^poll: o/${name} main moved ${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}: `));
  assert.ok(github.requests.some((p) => p.startsWith(`GET /api/v3/repos/o/${name}/compare/${c1}...${c2}`)), "the change set came from the host's compare");
});

// ---- proposed tests: what a deploy added, chosen on the pull request ----

/** A case as the planner answers it for a change: read-only, on dev, on the home page. */
const proposal = (title: string, over: Record<string, unknown> = {}) => ({ suite: "shop", suiteTitle: "", title, type: "e2e", priority: "P1", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"], ...over });

test("a deploy that adds functionality proposes tests: the choice heads the pull request where a job reads it, the commit keeps the summary alone and the channel's one message counts them with the link; without the job, on an environment that does not explore and without a pull request the section and the line say what to do instead", async () => {
  const env = { TEAM_WEBHOOK: `${hookUrl}/hook`, FAKE_TOKEN: "t" };
  const bare = await gitProject(dir);
  await gitIn(dir, "remote", "set-url", "origin", `https://github.com/o/${name}.git`);
  await gitIn(dir, "remote", "set-url", "--push", "origin", bare);
  const job = join(dir, ".github", "workflows", "omniqa-write.yml");
  const writeJob = async () => {
    await mkdir(join(dir, ".github", "workflows"), { recursive: true });
    await writeFile(job, "name: omniqa write\n");
  };
  /** One deploy of the same change, with what the planner answers for it. */
  const deploy = async (cases: unknown[], ...args: string[]) => {
    // The same change once more: neither the checkout nor the marker on the remote has seen it.
    await recordLastSeen(dir, name, c1);
    await gitIn(bare, "update-ref", "-d", MARKER).catch(() => undefined);
    models.script("planner", [{ cases }]);
    posted.length = 0;
    const r = await runCli(["sync", "--to", c2, "--suite", ...args, "--persist"], dir, env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    return r.stdout;
  };
  const planCases = async () => parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases;
  const deployed = `after ${name} \`${c2.slice(0, 7)}\``;
  const opened = github.opened.length;
  const request = `http://x/o/${name}/pull/${opened + 1}`;

  // the job is set up and the deploy landed on live, which explores: the boxes, the last one unticked
  await writeJob();
  await restoreTests();
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] }]);
  models.script("review-tests", [{ verdict: "approve", feedback: "", evidence: "the step follows the commit" }]);
  const first = await deploy([proposal("A guest saves a widget to the wishlist and finds it there", { mutating: true }), proposal("A guest opens the wishlist from the home page")]);
  assert.match(first, /\nplan: 2 cases proposed for the change: shop-4 A guest saves a widget to the wishlist and finds it there, shop-5 A guest opens the wishlist from the home page; 1 model call\n/);
  assert.match(models.lastPrompt("planner"), /\nThe change is live on live \(prod tier, mutations on\): the cases run there\.\n/);
  assert.equal(github.opened.length, opened + 1);
  const pr = github.opened.at(-1)!;
  assert.deepEqual([pr.head, pr.base], ["omniqa/sync/feature/top", "feature"], "the branch's one request: no time and no commit in the name of where it comes from");
  const choice = [
    "<!-- omniqa:proposals env=live -->",
    "## Proposed tests",
    "",
    "This change added functionality no test covers. Untick what you do not want, then tick the last box: the chosen tests are written into this pull request, the others are declined and not proposed again.",
    "",
    "- [x] `shop-4` A guest saves a widget to the wishlist and finds it there (changes data on live)",
    "- [x] `shop-5` A guest opens the wishlist from the home page",
    "- [ ] **Write the selected tests**",
    "<!-- /omniqa:proposals -->",
  ].join("\n");
  assert.ok(pr.body.startsWith(`${choice}\n\n## 🔧 1 test rewritten to follow the change on live ${deployed}\n`), pr.body.slice(0, 900));
  assert.match(pr.body, /\n### What merging does\n\n- Keeps the rewritten test of `shop-2` \(`tests\/shop\.e2e\.ts`\)\n- Adds 2 proposed cases to the plan, written once they are chosen\n/);
  for (const gone of ["## Log", "## Impact", "### 💡 Proposed tests"]) assert.ok(!pr.body.includes(gone), `the description carries no log, no impact table and the choice once: ${gone}`);
  const one = await gitIn(bare, "rev-parse", pr.head);
  const message = await gitIn(bare, "log", "-1", "--format=%B", pr.head);
  assert.ok(message.includes("### 💡 Proposed tests\n\n- `shop-4` A guest saves a widget to the wishlist and finds it there\n- `shop-5` A guest opens the wishlist from the home page\n") && !message.includes("omniqa:proposals") && !message.includes("- [x]") && !message.includes("## Log"), "the commit keeps the summary: the choice is the description's alone");
  assert.deepEqual((await planCases()).slice(3).map((c) => [c.id, c.status, c.tiers]), [["shop-4", "planned", ["prod"]], ["shop-5", "planned", ["prod"]]], "planned, and of the tier the deploy landed on: the job writes them there");
  assert.equal(posted.length, 1, "one message: the proposals are a count in it");
  assert.match(posted[0]!.text, new RegExp(`^🔧 \\*1 test rewritten to follow the change on live\\* after [^\\n]+\\n• \`shop-2\`[^\\n]*\\n✅ 1 passed · 💡 2 proposed · <http://x/o/${name}/pull/${opened + 1}\\|Pull request>$`));
  assert.ok(!first.includes("\nproposed: "), "through a pull request the choice is there, not in the log");

  // a project set up before the job existed: no box nothing would read, and the one command that adds the job
  await rm(job);
  const noJob = await deploy([proposal("A guest removes a widget from the wishlist")]);
  assert.match(noJob, /\nplan: 1 case proposed for the change: shop-6 A guest removes a widget from the wishlist; 1 model call\n/);
  // The request of the deploy before is still open: this sync adds to it, a commit on the one that is there, and opens no second one.
  assert.match(noJob, new RegExp(`^sync: starting from ${request}, which holds what earlier syncs changed: 0 files taken from omniqa/sync/feature/top\\n`), "this work tree stayed, and holds them already");
  assert.match(noJob, new RegExp(`\\nomniqa persist: added [0-9a-f]{7} to ${request} \\(from omniqa/sync/feature/top into feature\\)\\n`));
  assert.equal(github.opened.length, opened + 1);
  assert.equal(await gitIn(bare, "rev-parse", `${pr.head}^`), one, "on the first sync's commit");
  assert.equal(pr.title, "sync: test updates for feature", "a request that holds several syncs says so");
  const second = pr.body;
  // The choice somebody may be making stays first, as it is; this sync's list, which no job reads, stands under it, and the report is the latest.
  const list = "<!-- omniqa:proposals -->\n## Proposed tests\n\nThis change added functionality no test covers. This repository has no job that writes the chosen tests yet: run `omniqa init --jobs` once and push. Until then `omniqa write --case shop-6 --env live` writes them.\n\n- `shop-6` A guest removes a widget from the wishlist\n<!-- /omniqa:proposals -->";
  assert.ok(second.startsWith(`${choice}\n\n${list}\n\nEvery sync of \`feature\` adds to this pull request until it is merged: each commit is one sync, with its summary as its message. The latest:\n\n## ✅ 2 tests passed on live ${deployed}\n`), second.slice(0, 1600));
  assert.equal(second.match(/^## (?!Proposed tests)/gm)?.length, 1, "one summary: the earlier one is its commit's message");
  assert.deepEqual(parseProposals(second), { done: false, env: "live", ticked: ["shop-4", "shop-5"], unticked: [], submit: false });
  assert.deepEqual(posted.map((x) => x.text), [`💡 *1 test proposed* ${deployed}\n✅ 2 passed · <${request}|Pull request>`], "a clean pass posts the proposals alone");

  // live does not explore: no job can walk a flow there, whatever is set up; the planner's tiers stand
  await writeJob();
  const product = join(dir, ".omniqa", "product.yaml");
  const explored = await readFile(product, "utf8");
  await writeFile(product, explored.replace("tier: production, explore: true,", "tier: production, explore: false,"));
  try {
    await deploy([proposal("A guest shares the wishlist by link")]);
  } finally {
    await writeFile(product, explored);
  }
  const third = pr.body;
  assert.ok(third.startsWith(`${choice}\n\n<!-- omniqa:proposals -->\n## Proposed tests\n\nThis change added functionality no test covers. No job can walk these flows on live, which does not explore: \`omniqa write --case shop-7\` writes them where the dev environment is reachable.\n\n- \`shop-7\` A guest shares the wishlist by link\n<!-- /omniqa:proposals -->\n\n${list}\n\nEvery sync of `), third.slice(0, 1600));
  assert.equal(github.opened.length, opened + 1);
  assert.deepEqual((await planCases()).at(-1)!.tiers, ["dev"]);
  assert.ok(!models.lastPrompt("planner").includes("The change is live on"));

  // a sync that commits on its branch (nothing ran on production, and the request was merged since): the cases are planned, the log and the line name the command
  github.closed.add(opened + 1);
  const committed = await deploy([proposal("A guest sorts the wishlist by price")], "--env", "staging");
  assert.match(committed, /\nomniqa persist: committed [0-9a-f]{7} on feature\nproposed: omniqa write --case shop-8 writes the proposed test\nnotify: sent\n$/);
  assert.equal(github.opened.length, opened + 1, "no pull request");
  assert.equal(posted.length, 1);
  assert.match(posted[0]!.text, new RegExp(`^💡 \\*1 test proposed\\* after [^\\n]+\\n✅ \\d+ passed · \`omniqa write --case shop-8\` writes it$`));
  assert.deepEqual((await planCases()).at(-1)!.tiers, ["dev"], "staging is a dev environment: the case is of its tier");

  // a change that adds nothing a user can do: one line in the log, and the channel hears of the tests alone
  const nothing = await deploy([], "--env", "staging");
  assert.match(nothing, /\nplan: nothing to propose \(the change adds no functionality a case would cover\); 1 model call\n/);
  assert.doesNotMatch(nothing, /\nproposed: /);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.text, `✅ *3 tests passed on staging* ${deployed}`);
  assert.equal((await planCases()).length, 8);
});

/** shop-2 as a sync fixed it for the renamed button, with the recording of the same two steps: the suite passes on the shop as it is. */
const fixedTests = async (): Promise<void> => {
  await writeFile(testFile(), original.source.replace('click \\"Checkout\\"', 'click \\"Add to cart\\"'));
  const recording = JSON.parse(original.recording) as Record<string, unknown>;
  await writeFile(recordingFile(), `${JSON.stringify({ ...recording, "shop-2: A guest checks out": recording["shop-1: A guest adds a widget to the cart"] }, null, 2)}\n`);
};
/** The plan's row of shop-2 as it was when the test was written, whatever an earlier test's fixer made of it. */
const shopTwoWritten = async (): Promise<void> => {
  const plan = parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8"));
  for (const c of plan.suites.flatMap((suite) => suite.cases)) if (c.id === "shop-2") Object.assign(c, { status: "written", file: "tests/shop.e2e.ts" });
  await writePlan(join(dir, "tests", "plan.md"), plan);
};

/** A checkout as a CI job has it: its state.json names the commit the last merged sync ended at, long ago. */
const checkedOutAt = async (sha: string): Promise<void> => {
  const state = await readState(dir);
  state.changelog = { ...(state.changelog ?? { syncs: [] }), lastSeen: { ...state.changelog?.lastSeen, [name]: sha }, lastSyncAt: "2026-11-01T00:00:00.000Z" };
  delete state.changelog.lastPollAt;
  await writeState(dir, state);
};

test("a deploy that changed no test commits nothing and opens no pull request, and the last synced commit moves all the same: it is kept in a ref on the remote, this branch's, which the next deploy reads before its checkout's state.json", async () => {
  const env = { TEAM_WEBHOOK: `${hookUrl}/hook`, FAKE_TOKEN: "t" };
  const bare = await gitIn(dir, "remote", "get-url", "--push", "origin");
  const marker = async () => JSON.parse(await gitIn(bare, "cat-file", "blob", `${MARKER}:synced.json`).catch(() => "null")) as Record<string, string> | null;
  const refs = () => gitIn(bare, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
  // The checkout a CI job has: the tests as the last deploy fixed them, nothing waiting to be committed.
  await gitIn(dir, "add", "-A");
  await gitIn(dir, "commit", "-q", "-m", "test: the suite as it stands");
  await gitIn(bare, "update-ref", "-d", MARKER).catch(() => undefined);
  await checkedOutAt(c1);
  const opened = github.opened.length;
  const branches = await refs();
  models.script("planner", [{ cases: [] }]);
  const clean = await runCli(["sync", "--to", c2, "--suite", "--persist"], dir, env);
  assert.equal(clean.code, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /\ntests: ran 2: passed 2, /);
  assert.match(clean.stdout, /\nomniqa persist: nothing to commit\n/, clean.stdout);
  assert.equal(github.opened.length, opened, "the state file, a date in the knowledge and the last results are no pull request");
  assert.equal(await refs(), branches, "and no commit on a branch");
  assert.deepEqual(await marker(), { [name]: c2 }, "the deploy is synced, though nothing was merged");
  assert.match((await readState(dir)).changelog?.syncs.at(-1)?.persisted.kind ?? "", /^nothing$/);

  // The next deploy's checkout still says c1, since no merge brought anything: the sync starts from the marker.
  await checkedOutAt(c1);
  const next = await runCli(["sync", "--suite", "--dry-run"], dir, env);
  assert.equal(next.code, 0, next.stdout + next.stderr);
  assert.match(next.stdout, new RegExp(`^sync: manual on ${name} \\(${c2.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 0 commits, 0 files`), next.stdout);
  assert.match(next.stderr, new RegExp(`omniqa sync: last synced: ${name} at ${c2.slice(0, 7)}, from ${MARKER} on the remote \\(\\.omniqa/state\\.json says ${c1.slice(0, 7)}\\)\\n`), next.stderr);
  // A run that names its own --from asks nothing of the remote.
  const named = await runCli(["sync", "--from", c1, "--to", c2, "--dry-run"], dir, env);
  assert.match(named.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, `));
  assert.doesNotMatch(named.stderr, /last synced:/);
  // A sync made here since, without --persist, moved this checkout's state.json and no marker: the later of the two answers.
  await pushSynced(dir, MARKER, { [name]: c1 }, { ...cleanEnv });
  await recordLastSeen(dir, name, c2, new Date(Date.now() + 5_000));
  const later = await runCli(["sync", "--suite", "--dry-run"], dir, env);
  assert.match(later.stdout, new RegExp(`^sync: manual on ${name} \\(${c2.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 0 commits, `), later.stdout);
  assert.doesNotMatch(later.stderr, /last synced:/);
  // Without a marker (a project that never synced with this version) state.json answers as before.
  await gitIn(bare, "update-ref", "-d", MARKER);
  await checkedOutAt(c1);
  const without = await runCli(["sync", "--suite", "--dry-run"], dir, env);
  assert.match(without.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, `), without.stdout);
  assert.doesNotMatch(without.stderr, /last synced:/);

  // A sync its budget stopped has not finished the change: the marker stays where it was, so the run made again compares the same commits.
  await restoreTests();
  await checkedOutAt(c1);
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] }]);
  const stopped = await runCli(["sync", "--to", c2, "--suite", "--budget", "1", "--persist"], dir, env);
  assert.equal(stopped.code, 1, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout, /\nomniqa sync: stopped: /);
  assert.equal(await marker(), null);
  await restoreTests();
});

test("a branch that has no marker of its own starts from the default branch's: cut from it after its last sync, the branch inherited a state file as old as the last sync that committed, and compared from that commit again", async () => {
  const env = { TEAM_WEBHOOK: `${hookUrl}/hook`, FAKE_TOKEN: "t" };
  // (Run by itself, this test makes the project a repository with a remote; in the file's order an earlier test has.)
  const bare = await gitIn(dir, "remote", "get-url", "--push", "origin").catch(() => gitProject(dir));
  const MAIN = "refs/omniqa/synced/main/top";
  // main, the remote's default branch, was synced to c2 with nothing to commit; feature was cut from it and never synced.
  await gitIn(bare, "update-ref", "-d", MARKER).catch(() => undefined);
  await pushSynced(dir, MAIN, { [name]: c2 }, { ...cleanEnv });
  await checkedOutAt(c1);
  try {
    const first = await runCli(["sync", "--suite", "--dry-run"], dir, env);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.match(first.stdout, new RegExp(`^sync: manual on ${name} \\(${c2.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 0 commits, 0 files`), first.stdout + first.stderr);
    assert.match(first.stderr, new RegExp(`omniqa sync: last synced: ${name} at ${c2.slice(0, 7)}, from ${MAIN} on the remote, the default branch's \\(feature has no marker of its own yet; \\.omniqa/state\\.json says ${c1.slice(0, 7)}\\)\\n`), first.stderr);
    // A branch that has one answers for itself, whatever the default branch's says.
    await pushSynced(dir, MARKER, { [name]: c1 }, { ...cleanEnv });
    const own = await runCli(["sync", "--suite", "--dry-run"], dir, env);
    assert.match(own.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, `), own.stdout + own.stderr);
    assert.doesNotMatch(own.stderr, /the default branch's/);
  } finally {
    await gitIn(bare, "update-ref", "-d", MAIN);
    await gitIn(bare, "update-ref", "-d", MARKER).catch(() => undefined);
  }
});

test("a remote that does not take the marker, or cannot be read: the last synced commit travels in state.json as it did, and a sync that persists never goes on from a marker it could not read", async () => {
  const env = { TEAM_WEBHOOK: `${hookUrl}/hook`, FAKE_TOKEN: "t" };
  const bare = await gitIn(dir, "remote", "get-url", "--push", "origin");
  await fixedTests();
  await shopTwoWritten();
  await gitIn(dir, "add", "-A");
  await gitIn(dir, "commit", "-q", "-m", "test: the suite as it stands").catch(() => undefined);
  await gitIn(bare, "update-ref", "-d", MARKER).catch(() => undefined);
  // The host refuses a ref that is no branch and no tag.
  const hook = join(bare, "hooks", "pre-receive");
  await mkdir(join(bare, "hooks"), { recursive: true });
  await writeFile(hook, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/omniqa/*) echo "refs outside heads and tags are not taken here" >&2; exit 1;; esac; done\n', { mode: 0o755 });
  try {
    await checkedOutAt(c1);
    const opened = github.opened.length;
    models.script("planner", [{ cases: [] }]);
    const refused = await runCli(["sync", "--to", c2, "--suite", "--persist"], dir, env);
    assert.equal(refused.code, 0, refused.stdout + refused.stderr);
    // Nothing a reviewer looks at changed, and the marker was refused: the state file is then what keeps the commit, in a pull request as before.
    assert.match(refused.stdout, new RegExp(`\\nomniqa persist: nothing to commit\\nlast synced: the marker was not pushed \\([^\\n]*refs outside heads and tags are not taken here[^\\n]*\\): \\.omniqa/state\\.json holds the commit, as before\\nomniqa persist: opened http://x/o/${name}/pull/\\d+ from omniqa/sync/feature/top into feature\\n`), refused.stdout);
    assert.equal(github.opened.length, opened + 1);
    assert.equal((await readState(dir)).changelog?.syncs.at(-1)?.persisted.kind, "pull-request");
  } finally {
    await rm(hook);
  }
  // The remote cannot be read at all (no access, no answer): a sync that persists stops before it does anything,
  await gitIn(dir, "remote", "set-url", "--push", "origin", join(bare, "..", "gone.git"));
  try {
    await checkedOutAt(c1);
    const calls = models.calls.length;
    const blind = await runCli(["sync", "--to", c2, "--suite", "--persist"], dir, env);
    assert.equal(blind.code, 1, blind.stdout + blind.stderr);
    assert.match(blind.stderr, new RegExp(`^omniqa sync: the last synced commits could not be read from the remote \\(${MARKER}\\): `));
    assert.equal(blind.stdout, "");
    assert.equal(models.calls.length, calls);
    // and one that only looks goes on from what its checkout says, and says so.
    const looking = await runCli(["sync", "--to", c2, "--suite", "--dry-run"], dir, env);
    assert.equal(looking.code, 0, looking.stdout + looking.stderr);
    assert.match(looking.stderr, new RegExp(`omniqa sync: the last synced commits could not be read from the remote \\(${MARKER}\\): [^\\n]*; starting from what \\.omniqa/state\\.json says\\n`));
    assert.match(looking.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, `));
  } finally {
    await gitIn(dir, "remote", "set-url", "--push", "origin", bare);
  }
});

test("a sync that has nowhere to keep a marker says so in one line and ends as it would have: a checkout on no branch, a project without a remote; a tag is kept as the commit it names, and the way to remove a marker is said only where the marker is what failed", async () => {
  const env = { TEAM_WEBHOOK: `${hookUrl}/hook`, FAKE_TOKEN: "t" };
  const bare = await gitIn(dir, "remote", "get-url", "--push", "origin");
  const marker = async () => JSON.parse(await gitIn(bare, "cat-file", "blob", `${MARKER}:synced.json`).catch(() => "null")) as Record<string, string> | null;
  await fixedTests();
  await shopTwoWritten();
  await gitIn(dir, "add", "-A");
  await gitIn(dir, "commit", "-q", "-m", "test: the suite as it stands").catch(() => undefined);
  await gitIn(bare, "update-ref", "-d", MARKER).catch(() => undefined);
  const quiet = async (...flags: string[]) => {
    await checkedOutAt(c1);
    models.script("planner", [{ cases: [] }]);
    return runCli(["sync", "--to", c2, "--suite", "--persist", ...flags], dir, env);
  };
  // On no branch (a tag's pipeline, a checkout by commit): no marker can be kept, nothing changed, and the sync ends well.
  const head = await gitIn(dir, "rev-parse", "HEAD");
  await gitIn(dir, "checkout", "-q", "--detach");
  try {
    const detached = await quiet();
    assert.equal(detached.code, 0, detached.stdout + detached.stderr);
    assert.match(detached.stdout, /\nomniqa persist: nothing to commit\nlast synced: the marker was not pushed \(the checkout names no branch\); the next sync here starts from what \.omniqa\/state\.json says\n/, detached.stdout);
    assert.equal(await marker(), null);
  } finally {
    await gitIn(dir, "checkout", "-q", "-f", "feature");
  }
  // Without a remote: the same line with its reason, no commit made to carry the state file, and no failed push.
  await gitIn(dir, "remote", "remove", "origin");
  try {
    const alone = await quiet();
    assert.equal(alone.code, 0, alone.stdout + alone.stderr);
    assert.match(alone.stdout, /\nomniqa persist: nothing to commit\nlast synced: the marker was not pushed \(the project has no remote\); the next sync here starts from what \.omniqa\/state\.json says\n/, alone.stdout);
    assert.equal(await gitIn(dir, "rev-parse", "HEAD"), head, "no commit was made here");
  } finally {
    await gitIn(dir, "remote", "add", "origin", `https://github.com/o/${name}.git`);
    await gitIn(dir, "remote", "set-url", "--push", "origin", bare);
  }
  // A deploy named by its tag: the marker holds the commit, which the next sync reads back.
  await gitIn(repo, "tag", "-f", "v1.1.0", c2);
  await checkedOutAt(c1);
  models.script("planner", [{ cases: [] }]);
  const tagged = await runCli(["sync", "--to", "v1.1.0", "--suite", "--persist"], dir, env);
  assert.equal(tagged.code, 0, tagged.stdout + tagged.stderr);
  assert.deepEqual(await marker(), { [name]: c2 }, "the commit, not the name it was asked for by");
  await checkedOutAt(c1);
  const next = await runCli(["sync", "--suite", "--dry-run"], dir, env);
  assert.match(next.stdout, new RegExp(`^sync: manual on ${name} \\(${c2.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 0 commits, `), next.stdout + next.stderr);
  // A commit of the user's own that is not there is said as it is: nothing about the marker, which is sound.
  const typo = await runCli(["sync", "--to", "0123456789abcdef0123456789abcdef01234567", "--suite", "--dry-run"], dir, env);
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /unknown commit 0123456789abcdef0123456789abcdef01234567 in /);
  assert.doesNotMatch(typo.stderr, /removes that marker/);
  // A marker that names a commit the product repository does not have: the way out is said.
  assert.deepEqual(await pushSynced(dir, MARKER, { [name]: "f".repeat(40) }, { ...cleanEnv }), { pushed: true });
  const lost = await runCli(["sync", "--suite", "--dry-run"], dir, env);
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, new RegExp(`unknown commit f{40} in [^\\n]* \\(the sync starts from the commit ${MARKER} names on the remote; git push origin :${MARKER} removes that marker, and the next sync starts from \\.omniqa/state\\.json\\)`), lost.stderr);
  await gitIn(bare, "update-ref", "-d", MARKER);
});

test("what a change itself added to a map or took out of it: a row that is new, or gone, in a file the change touches; the rest of the difference with an old map is earlier changes' doing", () => {
  const row = (value: string, file: string) => ({ value, file });
  const old = [row("/", "src/routes.tsx"), row("/login", "src/routes.tsx"), row("/help", "src/help/routes.tsx")];
  const now = [row("/", "src/routes.tsx"), row("/wishlist", "src/routes.tsx"), row("/faq", "src/help/routes.tsx")];
  const key = (r: { value: string }) => r.value;
  // The change touched the routes file: its route is new, the one it dropped is gone. The help routes changed before it.
  assert.deepEqual(ownChanges(old, now, key, new Set(["src/routes.tsx"])), { added: ["/wishlist"], removed: ["/login"] });
  // A change that touched neither file did neither: a sync of it has nothing to skip and nothing to propose.
  assert.deepEqual(ownChanges(old, now, key, new Set(["README.md"])), { added: [], removed: [] });
  // A file the change removed, or renamed, is one it touched (the old name counts for what is gone).
  assert.deepEqual(ownChanges(old, [row("/", "src/routes.tsx"), row("/login", "src/routes.tsx")], key, new Set(["src/help/routes.tsx"])), { added: [], removed: ["/help"] });
  // Where the list of changed files is not whole (a host cuts a long one), every difference counts, as it did.
  assert.deepEqual(ownChanges(old, now, key, undefined), { added: ["/wishlist", "/faq"], removed: ["/login", "/help"] });
  // A row declared twice is one row.
  assert.deepEqual(ownChanges([], [row("/a", "x.ts"), row("/a", "x.ts")], key, new Set(["x.ts"])), { added: ["/a"], removed: [] });
});

test("where a checkout's tests stand: as synced as the marker unless a sync's pull request waits, then at the commit the marker names for it, or where a merge since has brought the checkout; and what the marker says of it after each kind of sync", () => {
  const [c, d, e] = ["c", "d", "e"].map((x) => x.repeat(40)) as [string, string, string];
  // Nothing waits: the checkout's own state file may name an old commit (a sync that changed no test commits none), and says nothing.
  assert.equal(testsStandAt(undefined, c), undefined);
  // A pull request waits, and the checkout names what it named when the request was opened: its tests stand where the marker says.
  assert.equal(testsStandAt({ from: c, seen: c }, c), c);
  assert.equal(testsStandAt({ from: d, seen: "" }, undefined), d, "a checkout whose state names no commit yet");
  // The checkout names another commit: a sync's commit was merged since, and the checkout says where it stands.
  assert.equal(testsStandAt({ from: c, seen: c }, d), d);
  // After the sync. A commit on the branch brings everything; so does a whole suite that passed with nothing to commit.
  assert.equal(waitingAfter({ stand: c, before: d, seen: c, persisted: "commit", cleanSuite: false }), null);
  assert.equal(waitingAfter({ stand: c, before: d, seen: c, persisted: "nothing", cleanSuite: true }), null);
  // A pull request: the tests stay where they stood, the first one's commit kept through the next ones.
  assert.deepEqual(waitingAfter({ stand: d, before: d, seen: c, persisted: "pull-request", cleanSuite: false }), { from: d, seen: c });
  assert.deepEqual(waitingAfter({ stand: c, before: d, seen: c, persisted: "pull-request", cleanSuite: false }), { from: c, seen: c });
  // Nothing to commit and something still waits (a test failed and was not fixed, or only the impacted cases ran): it still waits.
  assert.deepEqual(waitingAfter({ stand: c, before: d, seen: undefined, persisted: "nothing", cleanSuite: false }), { from: c, seen: "" });
  // Nothing to commit and the tests stood at the marker: they stand at the new one.
  assert.equal(waitingAfter({ stand: d, before: d.slice(0, 7), seen: c, persisted: "nothing", cleanSuite: false }), null, "a short id is the same commit");
  assert.equal(sameCommit(e, e.slice(0, 12)) && sameCommit(e.slice(0, 7), e) && !sameCommit(e, d) && !sameCommit("e", e), true);
});

test("the marker and the state file answer repository by repository, the later of the two for each: a sync of one repository without --persist, or one its budget stopped, leaves the marker its answer for the others", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(40)) as [string, string, string, string];
  const marker = { commits: { web: b, api: d }, at: "2026-11-19T10:00:05+00:00" };
  const syncs: never[] = [];
  // web was synced here since, without --persist: the state file answers for it, and for it alone.
  assert.deepEqual(markerAnswersFor(marker, { lastSeen: { web: c, api: a }, seenAt: { web: "2026-11-19T11:00:00.000Z", api: "2026-11-18T09:00:00.000Z" }, lastSyncAt: "2026-11-19T11:00:00.000Z", syncs }), ["api"]);
  // A sync its budget stopped moved the file's time and no commit: the marker still answers.
  assert.deepEqual(markerAnswersFor(marker, { lastSeen: { web: a }, seenAt: { web: "2026-11-18T09:00:00.000Z" }, lastSyncAt: "2026-11-19T11:00:00.000Z", syncs }), ["web", "api"]);
  // A repository the state file names no commit for has nothing later to say.
  assert.deepEqual(markerAnswersFor(marker, { lastSeen: { web: c }, seenAt: { web: "2026-11-19T11:00:00.000Z" }, lastSyncAt: "2026-11-19T11:00:00.000Z", syncs }), ["api"]);
  // The second a marker was pushed in counts as its own (its time is whole seconds).
  assert.deepEqual(markerAnswersFor(marker, { lastSeen: { web: b }, seenAt: { web: "2026-11-19T10:00:05.700Z" }, syncs }), ["web", "api"]);
  // A state file an earlier version wrote has one time for all it names: its last sync or poll, as before.
  assert.deepEqual(markerAnswersFor(marker, { lastSeen: { web: c, api: a }, lastSyncAt: "2026-11-19T11:00:00.000Z", syncs }), []);
  assert.deepEqual(markerAnswersFor(marker, { lastSeen: { web: c, api: a }, lastSyncAt: "2026-11-19T09:00:00.000Z", lastPollAt: "2026-11-19T11:00:00.000Z", syncs }), []);
  assert.deepEqual(markerAnswersFor(marker, { lastSeen: { web: a, api: a }, lastSyncAt: "2026-11-19T09:00:00.000Z", syncs }), ["web", "api"]);
  assert.deepEqual(markerAnswersFor(marker, undefined), ["web", "api"]);
});

test("a fix that waits in a pull request nobody merged is not made again: the next deploy's sync starts from that request's files, in a CI job's checkout too; where the request is gone unmerged the failure is no regression, since the fixer reads the changes since the commit the branch's tests stand at; a pull request is opened for what a sync changed, not for what an earlier one left in the work tree; after deploys that changed no test the fixer reads its own deploy alone", async () => {
  const env = { TEAM_WEBHOOK: `${hookUrl}/hook`, FAKE_TOKEN: "t" };
  const bare = await gitIn(dir, "remote", "get-url", "--push", "origin");
  const waiting = async () => JSON.parse(await gitIn(bare, "cat-file", "blob", `${MARKER}:waiting.json`).catch(() => "null")) as Record<string, { from: string; seen: string }> | null;
  await gitIn(bare, "update-ref", "-d", MARKER).catch(() => undefined);
  const fix = { decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] };
  const approve = { verdict: "approve", feedback: "", evidence: "the step follows the commit" };
  // What a CI job checks out: the branch as it is committed, with the state file of the last sync that committed (c1).
  const freshCheckout = async (): Promise<void> => {
    await gitIn(dir, "checkout", "-q", "-f", "feature");
    await gitIn(dir, "clean", "-q", "-fd", "tests", ".omniqa/knowledge");
  };
  await restoreTests();
  await shopTwoWritten();
  await checkedOutAt(c1);
  await gitIn(dir, "add", "-A");
  await gitIn(dir, "commit", "-q", "-m", "test: the suite as main has it").catch(() => undefined);

  // Deploy c2 renamed the button. Its sync fixes shop-2 in a pull request and moves the marker; the branch is never given the fix.
  models.script("fix-test", [fix]);
  models.script("review-tests", [approve]);
  models.script("planner", [{ cases: [] }]);
  const opened = github.opened.length;
  const first = await runCli(["sync", "--to", c2, "--suite", "--persist"], dir, env);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /\n  shop-2: fixed tests\/shop\.e2e\.ts /);
  assert.doesNotMatch(first.stdout, /this checkout's tests were last synced at/, "the first deploy's own range is the whole story");
  assert.equal(github.opened.length, opened + 1);
  assert.deepEqual(await waiting(), { [name]: { from: c1, seen: c1 } }, "the marker moved, and says that the branch's tests still stand at c1");

  const request = `http://x/o/${name}/pull/${opened + 1}`;
  const held = await gitIn(bare, "rev-parse", "omniqa/sync/feature/top");

  // Deploy c3 changes something else, in a fresh checkout: a CI job's has the branch's shop-2, which fails for the change deploy c2
  // made. The request holds the fix, and the sync starts from its files: nothing fails, and no model is asked for the fix again.
  await freshCheckout();
  await writeFile(join(repo, "src", "app", "footer.tsx"), "export const Footer = () => <footer>Shop</footer>;\n");
  const c3 = await commitAll("chore: a footer");
  models.script("planner", [{ cases: [] }]);
  const [asked, fixes] = [models.calls.filter((role) => role === "planner").length, models.calls.filter((role) => role === "fix-test").length];
  const r = await runCli(["sync", "--to", c3, "--suite", "--persist"], dir, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^sync: starting from ${request}, which holds what earlier syncs changed: \\d+ files taken from omniqa/sync/feature/top\\nsync: manual on ${name} \\(${c2.slice(0, 7)}\\.\\.${c3.slice(0, 7)}\\): 1 commit, 1 file — chore: a footer\\n`), r.stdout);
  assert.equal(await readFile(testFile(), "utf8"), await gitIn(bare, "show", "omniqa/sync/feature/top:tests/shop.e2e.ts").then((text) => `${text}\n`), "the test as the request has it");
  assert.match(r.stdout, /\ntests: ran 2: passed 2, /, r.stdout);
  assert.equal(models.calls.filter((role) => role === "fix-test").length, fixes, "the fix is not made a second time");
  assert.doesNotMatch(r.stdout, /this checkout's tests were last synced at|regression —|omniqa sync: failed/);
  // The sync itself is of the new commit alone: nothing of c2 is proposed or mapped again.
  assert.match(r.stdout, /\nplan: unchanged\n/, r.stdout);
  assert.equal(models.calls.filter((role) => role === "planner").length, asked, "no planner call for a route an earlier deploy added");
  // The footer is a file the knowledge's map did not have. No test changed, which alone would open no request; one is open,
  // and what the sync learnt goes to it: a commit on the first, with nothing of the tests in it.
  assert.match(r.stdout, new RegExp(`\\nomniqa persist: added [0-9a-f]{7} to ${request} \\(from omniqa/sync/feature/top into feature\\)\\n`), r.stdout);
  assert.equal(await gitIn(bare, "rev-parse", "omniqa/sync/feature/top^"), held);
  const rode = (await gitIn(bare, "diff", "--name-only", held, "omniqa/sync/feature/top")).split("\n");
  assert.ok(rode.includes(`.omniqa/knowledge/repos/${name}/map.md`) && rode.includes(".omniqa/state.json"), rode.join(", "));
  assert.deepEqual(rode.filter((file) => /\.e2e\.ts$|__recordings__|plan\.md$/.test(file)), [], "the tests are as the request had them");
  assert.equal(github.opened.length, opened + 1);
  assert.deepEqual(await waiting(), { [name]: { from: c1, seen: c1 } }, "the request still waits");

  // The request is closed without a merge, and its fix goes with it: the branch's tests still stand at c1. At the next deploy
  // shop-2 fails again in a fresh checkout, for the change deploy c2 made.
  github.closed.add(opened + 1);
  await freshCheckout();
  await writeFile(join(repo, "src", "app", "footer.tsx"), "export const Footer = () => <footer>Our shop</footer>;\n");
  const c3b = await commitAll("chore: the footer says whose");
  models.script("fix-test", [fix]);
  models.script("review-tests", [approve]);
  models.script("planner", [{ cases: [] }]);
  const again = await runCli(["sync", "--to", c3b, "--suite", "--persist"], dir, env);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.match(again.stdout, new RegExp(`^sync: manual on ${name} \\(${c3.slice(0, 7)}\\.\\.${c3b.slice(0, 7)}\\): 1 commit, 1 file — chore: the footer says whose\\n`), again.stdout);
  assert.match(again.stdout, new RegExp(`\\nfix: this checkout's tests were last synced at ${c1.slice(0, 7)} \\(an earlier sync's pull request is not merged here\\): the fixer reads the changes since then, 3 commits\\n`), again.stdout);
  assert.match(models.lastPrompt("fix-test"), new RegExp(`\\nChange set: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c3b.slice(0, 7)}\\): 3 commits, 2 files[^\\n]*\\n[\\s\\S]*rename Checkout to Add to cart on purpose`));
  assert.match(again.stdout, /\n  shop-2: fixed tests\/shop\.e2e\.ts /);
  assert.doesNotMatch(again.stdout, /regression —|omniqa sync: failed/);
  assert.equal(github.opened.length, opened + 2, "the fix is a change to the tests: a pull request");
  assert.equal(await gitIn(bare, "rev-parse", "omniqa/sync/feature/top^"), await gitIn(dir, "rev-parse", "feature"), "the branch the closed request left behind starts over, from the branch under test");
  assert.deepEqual(await waiting(), { [name]: { from: c1, seen: c1 } }, "the first request's commit is kept through the second");
  // The work tree stays as that sync left it (a pull request moves no branch). The next deploy changes no test: the fixed
  // file of the last one is still there, unmerged, and is no reason for another pull request.
  await writeFile(join(repo, "src", "app", "footer.tsx"), "export const Footer = () => <footer>The shop</footer>;\n");
  const c4 = await commitAll("chore: the footer's words");
  const quiet = await runCli(["sync", "--to", c4, "--suite", "--persist"], dir, env);
  assert.equal(quiet.code, 0, quiet.stdout + quiet.stderr);
  assert.match(quiet.stdout, /\ntests: ran 2: passed 2, /);
  assert.match(quiet.stdout, /\nomniqa persist: nothing to commit\n/);
  assert.equal(github.opened.length, opened + 2, "no pull request for an earlier one's files");
  assert.deepEqual(await waiting(), { [name]: { from: c1, seen: c1 } }, "a suite that passes on files the branch does not have says nothing of the branch: the request still waits");

  // Someone fixes the test on the branch by hand and closes the request: the whole suite passes on the branch as it is, and nothing waits.
  github.closed.add(opened + 2);
  await freshCheckout();
  await fixedTests();
  await gitIn(dir, "add", "tests");
  await gitIn(dir, "commit", "-q", "-m", "test: shop-2 fixed by hand");
  await writeFile(join(repo, "src", "app", "footer.tsx"), "export const Footer = () => <footer>A shop</footer>;\n");
  const c4b = await commitAll("chore: an article");
  models.script("planner", [{ cases: [] }]);
  const byHand = await runCli(["sync", "--to", c4b, "--suite", "--persist"], dir, env);
  assert.equal(byHand.code, 0, byHand.stdout + byHand.stderr);
  assert.match(byHand.stdout, /\nomniqa persist: nothing to commit\n/);
  assert.equal(await waiting(), null);

  // Deploys that change no test follow (no commit, no pull request: the branch's state file stays where the last sync that
  // committed left it, while the marker moves). A deploy that then breaks a test is read by itself.
  await freshCheckout();
  await writeFile(join(repo, "src", "app", "footer.tsx"), "export const Footer = () => <footer>The whole shop</footer>;\n");
  const c5 = await commitAll("chore: more words");
  models.script("planner", [{ cases: [] }]);
  const still = await runCli(["sync", "--to", c5, "--suite", "--persist"], dir, env);
  assert.equal(still.code, 0, still.stdout + still.stderr);
  assert.match(still.stdout, /\nomniqa persist: nothing to commit\n/);
  assert.equal(await waiting(), null);
  await freshCheckout();
  await restoreTests();
  await gitIn(dir, "add", "tests");
  await gitIn(dir, "commit", "-q", "-m", "test: a step the next deploy breaks");
  await writeFile(join(repo, "src", "app", "footer.tsx"), "export const Footer = () => <footer>Shop!</footer>;\n");
  const c6 = await commitAll("chore: fewer words");
  models.script("fix-test", [fix]);
  models.script("review-tests", [approve]);
  models.script("planner", [{ cases: [] }]);
  const alone = await runCli(["sync", "--to", c6, "--suite", "--persist"], dir, env);
  assert.equal(alone.code, 0, alone.stdout + alone.stderr);
  assert.doesNotMatch(alone.stdout, /this checkout's tests were last synced at/, alone.stdout);
  assert.match(models.lastPrompt("fix-test"), new RegExp(`\\nChange set: manual on ${name} \\(${c5.slice(0, 7)}\\.\\.${c6.slice(0, 7)}\\): 1 commit, 1 file`), "the deploy's own commit, not everything since the last sync that committed");
});

test("a deploy that touched no route acts on none, though the map in its checkout is older than the deploy before it: a change to a note skips no case for a route an earlier change took out, and asks the planner nothing for one it added", async () => {
  // The map as the last sync that committed left it (c1: /login declared, /wishlist not yet), and a planned case on the login page.
  await writeFile(join(dir, ".omniqa", "knowledge", "repos", name, "map.md"), mapAtC1);
  const planFile = join(dir, "tests", "plan.md");
  const plan = parsePlan(await readFile(planFile, "utf8"));
  plan.suites[0]!.cases.push({ ...pc("A member signs in", ["/login"], ["dev"]), tiers: ["dev"], id: "shop-90", status: "planned" });
  await writePlan(planFile, plan);
  const before = await gitIn(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "NOTES.md"), "A note.\n");
  const noted = await commitAll("docs: a note");
  models.script("planner", [{ cases: [proposal("A guest opens the wishlist from the home page, once more")] }]);
  const r = await runCli(["sync", "--from", before, "--to", noted], dir, { TEAM_WEBHOOK: `${hookUrl}/hook`, FAKE_TOKEN: "t" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /no longer declared|proposed for the change/, r.stdout);
  assert.equal(parsePlan(await readFile(planFile, "utf8")).suites[0]!.cases.find((c) => c.id === "shop-90")?.status, "planned", "the login case is as it was");
});

test("a scheduled poll in CI gets past its first poll: the head it finds goes to the marker on the remote, since the checkout that noted it is thrown away with the job and every poll was the first one", async () => {
  const env = { TEAM_WEBHOOK: `${hookUrl}/hook`, FAKE_TOKEN: "t", PRODUCT_TOKEN: "t" };
  const bare = await gitIn(dir, "remote", "get-url", "--push", "origin");
  const marker = async () => JSON.parse(await gitIn(bare, "cat-file", "blob", `${MARKER}:synced.json`).catch(() => "null")) as { commits?: Record<string, string> } | Record<string, string> | null;
  const file = join(dir, ".omniqa", "state.json");
  const kept = await readFile(file, "utf8");
  // A checkout that knows of no sync and no poll, as a job's is where nothing was persisted yet.
  const fresh = JSON.stringify({ ...(JSON.parse(kept) as Record<string, unknown>), changelog: undefined });
  try {
    await gitIn(bare, "update-ref", "-d", MARKER).catch(() => undefined);
    await writeFile(file, fresh);
    const head = await gitIn(repo, "rev-parse", "HEAD");
    const first = await runCli(["sync", "--poll", "--persist"], dir, env);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.match(first.stdout, new RegExp(`^poll: o/${name} main at ${head.slice(0, 7)}: first poll, recorded the head; nothing to compare\\n`));
    assert.match(JSON.stringify(await marker()), new RegExp(`"${name}":"${head}"`), "the marker holds the head the poll found");
    // The next job: the same checkout again, and the marker answers where the state file cannot.
    await writeFile(file, fresh);
    const second = await runCli(["sync", "--poll", "--persist"], dir, env);
    assert.equal(second.code, 0, second.stdout + second.stderr);
    assert.match(second.stdout, new RegExp(`^poll: o/${name} main still at ${head.slice(0, 7)}: `), second.stdout + second.stderr);
  } finally {
    await writeFile(file, kept);
    await gitIn(bare, "update-ref", "-d", MARKER).catch(() => undefined);
  }
});
