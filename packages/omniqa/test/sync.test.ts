import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { readState, recordPendingChange } from "@omniqa/core";
import { fixtureRepo } from "../../core/test/dissect-fixture.ts";
import { fakeGitHub, fakeModelServer, fakeProject, gitIn, gitProject, runCli, shopSite, type FakeGitHub, type FakeModelServer } from "./helpers.ts";

let site: { url: string; close(): void };
let models: FakeModelServer;
let github: FakeGitHub;
let dir: string;
let repo: string;
let name: string;
let c1: string;
let c2: string;

const runs = async (suffix: string) => (await readdir(join(dir, ".omniqa", "runs"))).filter((f) => f.endsWith(suffix)).toSorted();
const commitAll = async (message: string): Promise<string> => {
  await gitIn(repo, "add", "-A");
  await gitIn(repo, "commit", "-q", "-m", message);
  return gitIn(repo, "rev-parse", "HEAD");
};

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
  dir = await fakeProject(site.url, models);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: true }\nrepos: [${JSON.stringify(repo)}]\n`);
  assert.equal((await runCli(["ingest", repo], dir)).code, 0);
  await writeFile(join(repo, "src", "app", "routes.tsx"), (await readFile(join(repo, "src", "app", "routes.tsx"), "utf8")).replace('{ path: "/items/:id", element: <ItemPage /> }', '{ path: "/items/:id", element: <ItemPage />, title: "Item" }'));
  await mkdir(join(repo, "docs"), { recursive: true });
  await writeFile(join(repo, "docs", "notes.md"), "notes\n");
  c2 = await commitAll("feat(items): title the item page");
});
after(async () => {
  site.close();
  await models.close();
  await github.close();
});

test("omniqa sync --from --to --repo builds the change set from the repository on disk and writes the impact; --dry-run stops there", async () => {
  const r = await runCli(["sync", "--from", c1, "--to", c2, "--repo", name, "--dry-run"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, 2 files — feat\\(items\\): title the item page\\n  ${c2.slice(0, 7)} feat\\(items\\): title the item page\\n  files: docs/notes\\.md \\(added\\), src/app/routes\\.tsx \\(modified\\)\\n`));
  assert.match(r.stdout, /\nimpact: 1 section, 6 routes, 0 pages, 0 endpoints, 0 cases; 1 unmapped file → \.omniqa\/runs\/[\w-]+-impact\.md\ndry run: nothing updated\n$/, "the hunk on the item route's line: that route exact, the file's five other routes pattern");
  const impact = await readFile(join(dir, ".omniqa", "runs", (await runs("-impact.md")).at(-1) as string), "utf8");
  assert.match(impact, new RegExp(`^# Impact: manual on ${name} `));
  assert.match(impact, /\| docs\/notes\.md \| added \| unmapped \|\n\| src\/app\/routes\.tsx \| modified \| exact \|/);
  assert.match(impact, /\| \/items\/\{id\} \| exact \| src\/app\/routes\.tsx:3 \|/);
  const one = await runCli(["sync", "--from", c1, "--dry-run"], dir);
  assert.equal(one.code, 0, one.stdout + one.stderr);
  assert.match(one.stdout, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\)`), "one repository: --repo is implied and --to defaults to its HEAD");
  const bad = await runCli(["sync", "--from", "0".repeat(40), "--dry-run"], dir);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, new RegExp(`^omniqa sync: unknown commit 0{40} in `));
  assert.equal((await runCli(["sync", "--from", c1, "--repo", "nope", "--dry-run"], dir)).code, 1);
});

test("omniqa sync without flags drains the pending webhook changes (local when the repository is on disk) and says when there is nothing", async () => {
  const nothing = await runCli(["sync", "--dry-run"], dir);
  assert.equal(nothing.code, 0, nothing.stdout + nothing.stderr);
  assert.equal(nothing.stdout, "nothing to sync: no pending changes (omniqa serve records them; --from <sha> or --poll builds one)\n");
  await recordPendingChange(dir, { host: "github", repo: `o/${name}`, kind: "push", before: c1, after: c2, ref: "refs/heads/main", title: "feat(items): title the item page" }, "d-1");
  const r = await runCli(["sync", "--dry-run"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^pending: 1 change from omniqa serve\\nsync: push on o/${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, 2 files — feat\\(items\\): title the item page\\n`));
  assert.equal((await readState(dir)).pendingChanges.length, 1, "a dry run leaves the pending change in place");
});

test("omniqa sync --poll asks the host: the first poll records the branch head, the next one compares what moved", async () => {
  const noHost = await runCli(["sync", "--poll"], dir);
  assert.equal(noHost.code, 1);
  assert.match(noHost.stderr, /^omniqa sync: no changelog configured in omniqa\.config\.ts \(changelog\.host, changelog\.repo\); --poll has nothing to ask\n/);
  await writeFile(join(dir, "omniqa.config.ts"), `import { defineConfig } from "omniqa";
export default defineConfig({ models: { default: { provider: "openai-compatible", model: "fake", baseUrl: ${JSON.stringify(models.url)}, apiKeyEnv: "OPENAI_API_KEY" } }, changelog: { host: "github", repo: "o/${name}", branch: "main", mode: "poll" }, gitHosts: { github: { url: ${JSON.stringify(github.url)}, tokenEnv: "FAKE_TOKEN" } } });
`);
  const noToken = await runCli(["sync", "--poll"], dir);
  assert.equal(noToken.code, 1);
  assert.match(noToken.stderr, /FAKE_TOKEN is not set/);
  const env = { FAKE_TOKEN: "t" };
  const first = await runCli(["sync", "--poll", "--dry-run"], dir, env);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.equal(first.stdout, `poll: o/${name} main at ${c2.slice(0, 7)}: first poll, recorded the head; nothing to compare\n`);
  assert.equal((await readState(dir)).changelog?.lastSeen[name], c2);
  await writeFile(join(repo, "src", "server", "routes.ts"), (await readFile(join(repo, "src", "server", "routes.ts"), "utf8")).replace('app.get("/api/items", listItems);', 'app.get("/api/items", listItems); // paged'));
  const c3 = await commitAll("feat(api): page the items");
  github.merged.push({ number: 4, title: "Page the items", merged_at: new Date().toISOString(), merge_commit_sha: c3, base: "main" });
  const second = await runCli(["sync", "--poll", "--dry-run"], dir, env);
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.match(second.stdout, new RegExp(`^poll: o/${name} main moved ${c2.slice(0, 7)}\\.\\.${c3.slice(0, 7)}: 1 merged request \\(#4 Page the items\\), 0 releases\\nsync: poll on o/${name} \\(${c2.slice(0, 7)}\\.\\.${c3.slice(0, 7)}\\): 1 commit, 1 file — Page the items\\n  ${c3.slice(0, 7)} feat\\(api\\): page the items\\n`));
  assert.ok(github.requests.some((p) => p.startsWith(`GET /api/v3/repos/o/${name}/compare/${c2}...${c3}`)), "the change set came from the host's compare");
  assert.equal((await readState(dir)).changelog?.lastSeen[name], c2, "a dry run does not move lastSeen");
  assert.match(second.stdout, /\nimpact: 2 sections, 0 routes, 0 pages, 0 endpoints, 0 cases; 0 unmapped files → /, "the handler's line is exact for API endpoints; the file's middleware fact makes Auth a pattern");
});

test("omniqa sync is in the usage and has its own help", async () => {
  assert.match((await runCli(["--help"])).stdout, /\n  sync\s+The changelog pipeline: a product change \(a deploy's --to <sha>, a webhook, a poll of the git host or --from <sha>\): the tests run first \(the impacted cases, or the suite with --suite\), failures are fixed, the knowledge rewritten where the change lands, what changed in the tests persisted, the channel told how it ended \(see omniqa sync --help\)\n/);
  const help = await runCli(["sync", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^omniqa sync \[--suite\] \[--to <sha>\] \[--env <name>\] \[--from <sha>\] \[--repo <name>\] \[--poll\] \[--dry-run\] \[--budget N\] \[--persist\|--no-persist\]\n/);
  assert.equal((await runCli(["sync", "--bogus"], dir)).code, 1);
  assert.equal(existsSync(join(dir, ".omniqa", "runs")), true);
});

// ---- the tests stage: impacted cases run, heal, are fixed, skipped or planned ----

const pc = (title: string, routes: string[], status: "written" | "planned" = "written") => ({ title, type: "e2e" as const, priority: "P1" as const, tier: "dev", tags: [], mutating: true, preconditions: "", knowledge: ["crawl/home.md › Page"], routes, status });
const click = (label: string) => ({ verb: "click", targets: [{ kind: "role", role: "button", name: label }], fingerprint: { tag: "button", text: label } });

test("the impacted written cases run on the dev tier: a renamed candidate heals as test rot, a behaviour change goes to the fixer, a vanished route is proposed as skipped and the plan pass proposes a case for the route the change added", async () => {
  const { buildPlan, writePlan, parsePlan, readState: state } = await import("@omniqa/core");
  const { renderE2eTest, upsertTest } = await import("../src/writer.ts");
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [pc("A guest adds a widget to the cart", ["/"]), pc("A guest opens the shop", ["/"], "planned"), pc("A guest reads about", ["/about"]), pc("A guest checks out", ["/"]), pc("A guest logs in", ["/login"], "planned")] }] }, { product: "Shop", date: "2026-10-22" });
  for (const c of plan.suites[0]!.cases) {
    const wanted = ["shop-1", "shop-3", "shop-4"].includes(c.id);
    c.status = wanted ? "written" : "planned";
    if (wanted) c.file = "tests/shop.e2e.ts";
  }
  await writePlan(join(dir, "tests", "plan.md"), plan);
  const cases = plan.suites[0]!.cases;
  let source: string | undefined;
  source = upsertTest(source, "shop-1", renderE2eTest(cases[0]!, [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }]), "e2e");
  source = upsertTest(source, "shop-3", renderE2eTest(cases[2]!, [{ kind: "goto", value: "/about" }, { kind: "expectTitle", value: "About" }]), "e2e");
  source = upsertTest(source, "shop-4", renderE2eTest(cases[3]!, [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Checkout"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "expectTitle", value: "Shop" }]), "e2e");
  await writeFile(join(dir, "tests", "shop.e2e.ts"), source);
  const { stepKey } = await import("@omniqa/core");
  await mkdir(join(dir, "tests", "__recordings__"), { recursive: true });
  await writeFile(join(dir, "tests", "__recordings__", "shop.json"), `${JSON.stringify({
    "shop-1: A guest adds a widget to the cart": { [stepKey(0, 'click "Add to cart"')]: { intent: 'click "Add to cart"', actions: [click("Add to basket")] }, [stepKey(1, "the cart shows one item")]: { claim: "the cart shows one item", evidence: "Cart: 1 item" } },
    "shop-4: A guest checks out": { [stepKey(0, 'click "Checkout"')]: { intent: 'click "Checkout"', actions: [click("Checkout")] }, [stepKey(1, "the cart shows one item")]: { claim: "the cart shows one item", evidence: "Cart: 1 item" } },
  }, null, 2)}\n`);
  await mkdir(join(dir, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n<!-- knowledge: ${name} ${c1.slice(0, 7)} 2026-10-22T00:00:00.000Z -->\n\n### Page\n\n- route: /\n- url: ${site.url}/\n- title: Shop\n\n### Elements\n\ne1 | link | About\ne2 | button | Add to cart\n`);
  await writeFile(join(dir, ".omniqa", "knowledge", "xref.md"), `# Cross-reference\n\n## Pages to routes\n\n| page (crawl) | route (code) | confidence | evidence |\n|---|---|---|---|\n| / | / | exact | src/app/routes.tsx:7 |\n`);
  const c3 = await gitIn(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "src", "app", "routes.tsx"), (await readFile(join(repo, "src", "app", "routes.tsx"), "utf8")).replace('const paths = ["/", "/login"];', 'const paths = ["/", "/wishlist"];'));
  const c4 = await commitAll("feat(cart): rename Checkout to Add to cart on purpose; the login page is a modal now, the wishlist is a page");
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "expectTitle", value: "Shop" }] }]);
  models.script("review-tests", [{ verdict: "approve", feedback: "", evidence: "the step follows the commit" }]);
  models.script("planner", [{ cases: [{ suite: "shop", suiteTitle: "", title: "A guest opens the wishlist", type: "e2e", priority: "P2", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: [`repos/${name}/map.md › Routes`], routes: ["/wishlist"] }] }]);
  const r = await runCli(["sync", "--from", c3, "--to", c4, "--no-persist"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = r.stdout;
  assert.match(out, /\nimpact: 1 section, 6 routes, 1 page, 0 endpoints, 5 cases; 0 unmapped files → [^\n]+\n  cases: shop-1 \(exact\), shop-2 \(exact\), shop-3 \(exact\), shop-4 \(exact\), shop-5 \(exact\); exact 5, pattern 0, guess 0\n/, "every case cites the home page or the home route");
  assert.match(out, /\ntests: 5 impacted cases; running 3 written on staging \(desktop\): shop-1, shop-3, shop-4; not run: shop-2 \(planned\), shop-5 \(planned\)\n  shop-1: healed — omniqa: healed step 1 \("click \\"Add to cart\\""\) on desktop after \d+ model calls \(test rot: same flow, new label\)\n  shop-3: pass\n  shop-4: behaviour changed — behavior changed at step 1 \("click \\"Checkout\\""\) on desktop: the flow is gone\n/);
  assert.match(out, /\nfix: 1 failed case: shop-4\n  shop-4 round 1: intended — the commit renames Checkout to Add to cart; test rewritten \(4 steps\)\n  shop-4 round 1: re-run passed \(2 model calls\); reviewer approve — the step follows the commit\n  shop-4: fixed tests\/shop\.e2e\.ts \(4 model calls, [\d.]+ s\)\n/);
  assert.match(out, /\nplan: shop-5 skipped \(route \/login is no longer declared\); 1 case proposed for the change: shop-6 A guest opens the wishlist; 1 model call\n/);
  assert.match(models.lastPrompt("planner"), /\nThe change:\n[^\n]+ — feat\(cart\): rename Checkout to Add to cart on purpose; the login page is a modal now, the wishlist is a page\n[\s\S]*\n--- src\/app\/routes\.tsx\n@@ [\s\S]*\nRoutes and pages the change touches: [^\n]*\nRoutes added: \/wishlist\nHandlers added: none\n/, "the planner reads the change's hunks, what it touches and what the map gained");
  assert.ok(!models.lastPrompt("planner").includes("The change is live on"), "a sync without an environment leaves the tiers to the planner");
  assert.match(models.lastPrompt("planner"), /\nHandlers added: none\nWhat the tests found on this change \([^\n]+\):\n- shop-4 A guest checks out: fixed — [^\n]+\nKnowledge files /, "the planner is told which failed test was rewritten to follow the change, and of no test that passed or healed");
  assert.match(out, /\ntests: ran 3: passed 1, healed 1, fixed 1, regressions 0, needs a human 0, failed 0; skipped 1, planned 1; \d+ model calls\n/);
  const recording = JSON.parse(await readFile(join(dir, "tests", "__recordings__", "shop.json"), "utf8")) as Record<string, Record<string, { actions?: { targets: { name: string }[] }[]; intent?: string }>>;
  assert.equal(Object.values(recording["shop-1: A guest adds a widget to the cart"]!)[0]!.actions![0]!.targets[0]!.name, "Add to cart", "the heal restored the candidate");
  assert.deepEqual(Object.values(recording["shop-4: A guest checks out"]!).map((e) => e.intent).filter((x) => x !== undefined), ['click "Add to cart"'], "the fixed step was recorded on the re-run");
  assert.match(await readFile(join(dir, "tests", "shop.e2e.ts"), "utf8"), /test\("shop-4: A guest checks out"[^\n]*\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Add to cart\\""\);/);
  const planAfter = parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8"));
  assert.deepEqual(planAfter.suites[0]!.cases.map((c) => [c.id, c.status]), [["shop-1", "written"], ["shop-2", "planned"], ["shop-3", "written"], ["shop-4", "written"], ["shop-5", "skipped"], ["shop-6", "planned"]]);
  assert.deepEqual(planAfter.suites[0]!.cases[5]!.routes, ["/wishlist"]);
  const s = (await state(dir)).changelog?.syncs.at(-1);
  assert.deepEqual([s?.tests, s?.planned, s?.impact.cases], [{ ran: 3, passed: 1, healed: 1, fixed: 1, regressions: 0, needsHuman: 0, skipped: 1, failed: 0 }, 1, 5]);
});

// ---- persistence, the report, the budget, status ----

const routesFile = () => join(repo, "src", "app", "routes.tsx");
const editRoutes = async (from: string, to: string) => writeFile(routesFile(), (await readFile(routesFile(), "utf8")).replace(from, to));

test("--persist commits everything the sync changed in one commit on the branch under test, with the summary as the body; the log and the impact stay in the report", async () => {
  const remote = await gitProject(dir);
  const ours = "# Our QA notes\n\nDraft: nothing OmniQA should commit.\n";
  await writeFile(join(dir, "README.md"), ours);
  const c4 = await gitIn(repo, "rev-parse", "HEAD");
  await editRoutes('const paths = ["/", "/wishlist"];', 'const paths = ["/", "/wishlist", "/gifts"];');
  const c5 = await commitAll("feat(gifts): the gifts page");
  models.script("planner", [{ cases: [{ suite: "shop", suiteTitle: "", title: "A guest opens the gifts page", type: "e2e", priority: "P2", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: [`repos/${name}/map.md › Routes`], routes: ["/gifts"] }] }]);
  // A project an older OmniQA set up for its security tests: the config still says scope.security and state.json still holds what that OmniQA kept. Both load, and the sync says nothing of either.
  const config = join(dir, "omniqa.config.ts");
  const plain = await readFile(config, "utf8");
  await writeFile(config, plain.replace("export default defineConfig({", "export default defineConfig({\n  scope: { security: true },"));
  const stateFile = join(dir, ".omniqa", "state.json");
  await writeFile(stateFile, JSON.stringify({ ...JSON.parse(await readFile(stateFile, "utf8")), security: { considered: ["headers", "cookies"] } }));
  const r = await runCli(["sync", "--from", c4, "--to", c5, "--persist"], dir).finally(() => writeFile(config, plain));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\ntests: ran 3: passed 3, healed 0, fixed 0, regressions 0, needs a human 0, failed 0; skipped 0, planned 1; 1 model call\ncoverage: wrote tests\/coverage\.md \([^)]*\)\nomniqa persist: committed [0-9a-f]{7} on feature\nproposed: omniqa write --case shop-7 writes the proposed test\n$/, "no pull request, no choice to tick: the log says how the proposed test gets written");
  assert.doesNotMatch(r.stdout, /security/);
  const body = await gitIn(remote, "log", "-1", "--format=%B", "feature");
  assert.match(body, new RegExp(`^sync: manual on ${name} \\(${c4.slice(0, 7)}\\.\\.${c5.slice(0, 7)}\\): 1 commit, 1 file\\n\\n## ✅ 3 tests passed on staging after ${name} \`${c5.slice(0, 7)}\`\\n\\nfeat\\(gifts\\): the gifts page · 1 commit, 1 file \\(\`src/app/routes\\.tsx\`\\)\\n\\n\\| ✅ Passed \\| Not run \\|\\n`), "the result first, then the change and the counts");
  assert.match(body, /\n<details><summary><b>✅ Passed \(3\)<\/b><\/summary>\n\n- `shop-1` A guest adds a widget to the cart\n/);
  assert.match(body, /\n<details><summary><b>Not run \(\d+\)<\/b><\/summary>\n\n- `shop-2` A guest opens the shop: planned\n/);
  assert.match(body, /\n### 💡 Proposed tests\n\n- `shop-7` A guest opens the gifts page\n/, "the summary names what was proposed");
  assert.match(body, /\n### What the sync changed\n\n- Adds 1 proposed case to the plan, written once it is chosen\n[\s\S]*\n<sub>\d+ model calls?<\/sub>$/);
  for (const gone of ["## Log", "## Impact", "| case |"]) assert.ok(!body.includes(gone), `a commit's message carries no ${gone}`);
  assert.ok(!body.includes("omniqa:proposals"), "the choice belongs to a pull request's description, never to a commit");
  const files = (await gitIn(remote, "ls-tree", "--name-only", "-r", "feature")).split("\n");
  for (const f of [".omniqa/state.json", "tests/plan.md", `.omniqa/knowledge/repos/${name}/map.md`, ".omniqa/knowledge/xref.md"]) assert.ok(files.includes(f), `${f} is in the commit`);
  assert.ok(!files.some((f) => f.startsWith(".omniqa/runs/")), "the runs directory is ignored");
  assert.doesNotMatch(await gitIn(remote, "show", "--name-only", "--format=", "feature"), /^README\.md$/m, "a README without the markers is the user's: the sync never commits it");
  assert.equal(await readFile(join(dir, "README.md"), "utf8"), ours, "and never rewrites it");
  const report = await readFile(join(dir, ".omniqa", "runs", (await runs("-sync.md")).at(-1) as string), "utf8");
  const summary = body.slice(body.indexOf("## ")).trim();
  assert.equal(report.slice(0, summary.length), summary, "the commit's message is the head of the report");
  assert.match(report, /\n## Log\n\n[\s\S]*\nplan: 1 case proposed for the change: shop-7 A guest opens the gifts page; 1 model call\n/);
  assert.match(report, /\n## Impact\n\n[\s\S]*\| shop-1 \| A guest adds a widget to the cart \| written \| tests\/shop\.e2e\.ts \| exact \|/);
  assert.match(report, /\n## Persisted\n\ncommitted [0-9a-f]{7} on feature\n$/);
  const s = (await readState(dir)).changelog?.syncs.at(-1);
  assert.deepEqual([s?.persisted.kind, s?.persisted.branch, s?.persisted.sha?.length], ["commit", "feature", 40]);
  assert.match(s?.report ?? "", /^\.omniqa\/runs\/[\w-]+-sync\.md$/);
});

test("on a protected branch a sync that changed a test opens a pull request from the branch's own omniqa/sync branch through the git host, the report as its body, the branch untouched; one that changed none opens nothing", async () => {
  await gitIn(dir, "checkout", "-q", "-f", "main");
  const bare = await gitIn(dir, "remote", "get-url", "origin");
  await gitIn(dir, "remote", "set-url", "origin", `https://github.com/o/${name}.git`);
  await gitIn(dir, "remote", "set-url", "--push", "origin", bare);
  const mainBefore = await gitIn(bare, "rev-parse", "main");
  const c5 = await gitIn(repo, "rev-parse", "HEAD");
  await editRoutes('const paths = ["/", "/wishlist", "/gifts"];', 'const paths = ["/", "/wishlist", "/gifts"]; // the landings');
  const c6 = await commitAll("chore(routes): comment the landings");
  const proposed = { suite: "shop", suiteTitle: "", title: "A guest opens the gifts page from the landings", type: "e2e", priority: "P2", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: [`repos/${name}/map.md › Routes`], routes: ["/gifts"] };
  models.script("planner", [{ cases: [] }, { cases: [proposed] }]);
  // The sync changed nothing a reviewer would look at: the state file, the knowledge's date and the last results are no pull request.
  const quiet = await runCli(["sync", "--from", c5, "--to", c6, "--persist"], dir, { FAKE_TOKEN: "t" });
  assert.equal(quiet.code, 0, quiet.stdout + quiet.stderr);
  assert.match(quiet.stdout, /\nplan: nothing to propose \(the change adds no functionality a case would cover\); 1 model call\n/, "a comment adds nothing a user can do");
  assert.match(quiet.stdout, /\nomniqa persist: nothing to commit\n$/);
  assert.equal(github.opened.length, 0);
  assert.equal((await readState(dir)).changelog?.syncs.at(-1)?.persisted.kind, "nothing");
  // This time the planner proposes a case, so the sync changes the plan: a change to the tests, which goes to the protected branch
  // through a pull request.
  const r = await runCli(["sync", "--from", c5, "--to", c6, "--persist"], dir, { FAKE_TOKEN: "t" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`\\nomniqa persist: opened http://x/o/${name}/pull/1 from omniqa/sync/main/top into main\\n$`));
  assert.equal(github.opened.length, 1);
  const pr = github.opened[0]!;
  assert.deepEqual([pr.base, pr.title], ["main", `sync: manual on ${name} (${c5.slice(0, 7)}..${c6.slice(0, 7)}): 1 commit, 1 file`]);
  assert.equal(pr.head, "omniqa/sync/main/top", "one branch for the request of every sync of main: no time and no commit in its name");
  assert.match(pr.body, new RegExp(`^<!-- omniqa:proposals -->\\n[\\s\\S]*\\n- \`shop-7\` A guest opens the gifts page from the landings\\n<!-- /omniqa:proposals -->\\n\\n## ✅ 3 tests passed on staging after ${name} `), "what the sync proposed, then how it ended");
  assert.match(pr.body, /\n### What merging does\n\n- Adds 1 proposed case to the plan, written once it is chosen\n/);
  assert.ok(!pr.body.includes("## Log") && !pr.body.includes("### 💡 Proposed tests"), "no log, and the choice once");
  assert.equal(await gitIn(bare, "rev-parse", "main"), mainBefore, "main is untouched");
  assert.equal(await gitIn(bare, "rev-parse", pr.head), (await readState(dir)).changelog?.syncs.at(-1)?.persisted.sha);
  assert.deepEqual([(await readState(dir)).changelog?.syncs.at(-1)?.persisted.kind, (await readState(dir)).changelog?.syncs.at(-1)?.persisted.url], ["pull-request", `http://x/o/${name}/pull/1`]);
});

test("the run is outside the budget: a budget of one lets the heal through and the planner's one call; omniqa status shows the last sync", async () => {
  await gitIn(dir, "checkout", "-q", "-f", "feature");
  const recordingFile = join(dir, "tests", "__recordings__", "shop.json");
  const recorded = JSON.parse(await readFile(recordingFile, "utf8")) as Record<string, Record<string, { actions?: { targets: { name?: string }[] }[] }>>;
  const first = Object.values(recorded["shop-1: A guest adds a widget to the cart"]!).find((e) => e.actions !== undefined)!;
  first.actions![0]!.targets = [{ kind: "role", role: "button", name: "Add to basket" } as { name?: string }];
  await writeFile(recordingFile, `${JSON.stringify(recorded, null, 2)}\n`);
  models.script("planner", [{ cases: [{ suite: "shop", suiteTitle: "", title: "A guest opens my gifts", type: "e2e", priority: "P2", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: [`repos/${name}/map.md › Routes`], routes: ["/gifts/mine"] }] }]);
  const c6 = await gitIn(repo, "rev-parse", "HEAD");
  await editRoutes('"/gifts"]; // the landings', '"/gifts", "/gifts/mine"]; // the landings');
  const c7 = await commitAll("feat(gifts): my gifts");
  const r = await runCli(["sync", "--from", c6, "--to", c7, "--budget", "1", "--no-persist"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  shop-1: healed — omniqa: healed step 1/, "the heal's model calls are the run's, not the budget's");
  assert.match(r.stdout, /\nplan: 1 case proposed for the change: shop-8 A guest opens my gifts; 1 model call\n/);
  assert.match(r.stdout, /\ntests: ran 3: passed 2, healed 1, fixed 0, regressions 0, needs a human 0, failed 0; skipped 0, planned 1; \d+ model calls\n/);
  const s = (await readState(dir)).changelog?.syncs.at(-1);
  assert.deepEqual([s?.stopped, s?.persisted.kind, s?.budget], [undefined, "off", 1]);
  assert.ok((s?.modelCalls ?? 0) > (s?.runCalls ?? 0) && (s?.runCalls ?? 0) > 0, "the total counts the run's calls, which the budget does not");
  const status = await runCli(["status"], dir);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, new RegExp(`\\nLast sync: \\d{4}-[^ ]+ manual on ${name} \\(${c6.slice(0, 7)}\\.\\.${c7.slice(0, 7)}\\): impact 1 section, \\d+ routes, 0 endpoints, \\d+ cases, 0 unmapped; knowledge 1 map, \\d+ pages?, scheme unchanged; tests ran 3: passed 2, healed 1, fixed 0, regressions 0, needs a human 0, failed 0; skipped 0, planned 1; \\d+ model calls? of 1, \\d+ model calls? in the test runs; not persisted\\nPending changes: 1 [^\\n]*\\n`), "the pending change the dry run left is still there");
  const json = JSON.parse((await runCli(["status", "--json"], dir)).stdout) as { lastSync?: { budget: number; repo: string } };
  assert.deepEqual([json.lastSync?.budget, json.lastSync?.repo], [1, name]);
});

test("an impacted prod case runs on the production-tier environment, heals there because it explores, and the sync persists through a pull request", async () => {
  const { parsePlan, writePlan, stepKey } = await import("@omniqa/core");
  const { renderE2eTest, upsertTest } = await import("../src/writer.ts");
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: true }\n  live: { url: ${site.url}, tier: production, replay: true }\nrepos: [${JSON.stringify(repo)}]\n`);
  const planFile = join(dir, "tests", "plan.md");
  const plan = parsePlan(await readFile(planFile, "utf8"));
  const suite = plan.suites[0]!;
  const id = `shop-${suite.cases.length + 1}`;
  const c = { ...pc("A guest adds a widget on production", ["/"]), id, tiers: ["prod" as const], file: "tests/shop.e2e.ts" };
  suite.tiers = ["dev", "prod"];
  suite.cases.push(c);
  await writePlan(planFile, plan);
  const testFile = join(dir, "tests", "shop.e2e.ts");
  await writeFile(testFile, upsertTest(await readFile(testFile, "utf8"), id, renderE2eTest(c, [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }]), "e2e"));
  const recordingFile = join(dir, "tests", "__recordings__", "shop.json");
  const recorded = JSON.parse(await readFile(recordingFile, "utf8")) as Record<string, unknown>;
  recorded[`${id}: ${c.title}`] = { [stepKey(0, 'click "Add to cart"')]: { intent: 'click "Add to cart"', actions: [click("Add to basket")] }, [stepKey(1, "the cart shows one item")]: { claim: "the cart shows one item", evidence: "Cart: 1 item" } };
  await writeFile(recordingFile, `${JSON.stringify(recorded, null, 2)}\n`);
  models.script("planner", [{ cases: [] }]);
  const c7 = await gitIn(repo, "rev-parse", "HEAD");
  await editRoutes('"/gifts/mine"]; // the landings', '"/gifts/mine", "/gifts/sent"]; // the landings');
  const c8 = await commitAll("feat(gifts): sent gifts");
  const r = await runCli(["sync", "--from", c7, "--to", c8, "--persist"], dir, { FAKE_TOKEN: "t" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`\\ntests: \\d+ impacted cases; running \\d+ written on staging \\(desktop\\): [^;\\n]+; 1 prod on live: ${id}[;\\n]`));
  assert.match(r.stdout, new RegExp(`\\n  ${id}: healed — omniqa: healed step 1 \\("click \\\\"Add to cart\\\\""\\) on desktop after \\d+ model calls \\(test rot: same flow, new label\\)\\n`));
  assert.match(r.stdout, new RegExp(`\\nomniqa persist: opened http://x/o/${name}/pull/2 from omniqa/sync/feature/top into feature\\n$`), "a sync that ran on production persists through a pull request, on a branch that is not protected too");
  assert.equal(github.opened.length, 2);
  assert.equal((await readState(dir)).lastRuns?.at(-1)?.environment, "live", "the production run is recorded");
  assert.match(github.opened[1]!.body, new RegExp(`\\n### 🩹 Healed: the product works, the test was updated\\n\\n[\\s\\S]*- \`${id}\` \\*\\*A guest adds a widget on production\\*\\*\\n  - \\*\\*Step 1\\*\\*, \\*click "Add to cart"\\*: same flow, new label\\n`));
  const line = `omniqa: explored on production (live): step 1 ${JSON.stringify('click "Add to cart"')}`;
  assert.ok(r.stdout.includes(`\n  ${line}\n`), `the heal on production prints its line: ${r.stdout}`);
  assert.match(github.opened[1]!.body, /\n<sub>\d+ model calls · 1 step planned on production<\/sub>\n$/, "the pull request counts them: the log names each");
  assert.deepEqual((await readState(dir)).lastRuns?.at(-1)?.productionSteps, [line]);
});

test("a sync runs a case on the first of its devices: one that runs on the phone alone is run, fixed and run again on the phone, where the config's first project has no test of it", async () => {
  const { buildPlan, writePlan, stepKey } = await import("@omniqa/core");
  const { renderE2eTest, upsertTest } = await import("../src/writer.ts");
  const own = await fakeProject(site.url, models);
  const config = join(own, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace('// { name: "mobile", device: "iPhone 17" }', '{ name: "mobile", device: "iPhone 17" }'));
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: { desktop: true, mobile: true } }\nrepos: [${JSON.stringify(repo)}]\n`);
  assert.equal((await runCli(["ingest", repo], own)).code, 0);
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [pc("A guest checks out", ["/"]), pc("A guest reads about", ["/"])] }] }, { product: "Shop", date: "2026-12-13" }, ["desktop", "mobile"]);
  const [phone, both] = plan.suites[0]!.cases as [(typeof plan.suites)[0]["cases"][0], (typeof plan.suites)[0]["cases"][0]];
  phone.devices = ["mobile"];
  for (const c of [phone, both]) Object.assign(c, { status: "written", file: "tests/shop.e2e.ts" });
  await writePlan(join(own, "tests", "plan.md"), plan);
  let source = upsertTest(undefined, phone.id, renderE2eTest(phone, [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Checkout"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "expectTitle", value: "Shop" }]), "e2e");
  source = upsertTest(source, both.id, renderE2eTest(both, [{ kind: "goto", value: "/about" }, { kind: "expectTitle", value: "About" }]), "e2e");
  assert.match(source, /test\("shop-1: A guest checks out", \{ tag: \["\*mobile"\] \}, [\s\S]*test\("shop-2: A guest reads about", \{ tag: \["\*desktop", "\*mobile"\] \}, /);
  await writeFile(join(own, "tests", "shop.e2e.ts"), source);
  await mkdir(join(own, "tests", "__recordings__"), { recursive: true });
  const recordingFile = join(own, "tests", "__recordings__", "shop.json");
  await writeFile(recordingFile, `${JSON.stringify({ "shop-1: A guest checks out": { [stepKey(0, 'click "Checkout"')]: { intent: 'click "Checkout"', projects: { mobile: [click("Checkout")] } }, [stepKey(1, "the cart shows one item")]: { claim: "the cart shows one item", projects: { mobile: "Cart: 1 item" } } } }, null, 2)}\n`);
  await mkdir(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true });
  const head = await gitIn(repo, "rev-parse", "HEAD");
  await writeFile(join(own, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n<!-- knowledge: ${name} ${head.slice(0, 7)} 2026-10-22T00:00:00.000Z -->\n\n### Page\n\n- route: /\n- url: ${site.url}/\n- title: Shop\n\n### Elements\n\ne1 | link | About\ne2 | button | Add to cart\n`);
  await writeFile(join(own, ".omniqa", "knowledge", "xref.md"), `# Cross-reference\n\n## Pages to routes\n\n| page (crawl) | route (code) | confidence | evidence |\n|---|---|---|---|\n| / | / | exact | src/app/routes.tsx:7 |\n`);
  await editRoutes("; // the landings", "; // the landing pages");
  const next = await commitAll("feat(cart): rename Checkout to Add to cart on purpose");
  models.script("fix-test", [{ decision: "intended", reasoning: "the commit renames Checkout to Add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "expectTitle", value: "Shop" }] }]);
  models.script("review-tests", [{ verdict: "approve", feedback: "", evidence: "the step follows the commit" }]);
  models.script("planner", [{ cases: [] }]);
  const r = await runCli(["sync", "--from", head, "--to", next, "--no-persist"], own);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\ntests: 2 impacted cases; running 2 written on staging \(mobile, desktop\): shop-1, shop-2\n  shop-1: behaviour changed — behavior changed at step 1 \("click \\"Checkout\\""\) on mobile: the flow is gone\nreport: report\/index\.html\n  shop-2: pass\n/, "a run per project: the phone's first, whose failed test leaves the failure page");
  assert.match(r.stdout, /\nfix: 1 failed case: shop-1\n  shop-1 round 1: intended — the commit renames Checkout to Add to cart; test rewritten \(4 steps\)\n  shop-1 round 1: re-run passed \(2 model calls\); reviewer approve — the step follows the commit\n  shop-1: fixed tests\/shop\.e2e\.ts /);
  assert.match(await readFile(join(own, "tests", "shop.e2e.ts"), "utf8"), /test\("shop-1: A guest checks out", \{ tag: \["\*mobile"\] \}, [^\n]*\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Add to cart\\""\);/, "the rewritten test keeps its mark");
  const recording = JSON.parse(await readFile(recordingFile, "utf8")) as Record<string, Record<string, { intent?: string; actions?: unknown; projects?: Record<string, unknown> }>>;
  assert.deepEqual(Object.values(recording["shop-1: A guest checks out"]!).filter((e) => e.intent !== undefined).map((e) => [e.intent, e.actions, Object.keys(e.projects ?? {})]), [['click "Add to cart"', undefined, ["mobile"]]], "the fixed step is the phone's own");
});
