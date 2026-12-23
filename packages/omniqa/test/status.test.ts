import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlan, recordFirstRun, recordKnowledge, recordPlan, recordRun, recordTests, writePlan } from "@omniqa/core";
import { linkOmniqa, runCli } from "./helpers.ts";

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-status-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes", "--name", "Shop", "--url", "https://s.test", "--prod-url", "https://p.test"], dir)).code, 0);
  await writeFile(join(dir, ".omniqa", "product.yaml"), "name: Shop\nenvironments:\n  staging: { url: https://s.test, explore: true, noReplay: [\"@chat\"] }\n  production: { url: https://p.test, tier: production, mutations: false, replay: false }\n");
  await mkdir(join(dir, "tests", "smoke"), { recursive: true });
  await writeFile(join(dir, "tests", "smoke", "a.e2e.ts"), 'import { test } from "omniqa/test";\n\ntest("guest can open the shop", async () => {});\ntest.skip(\'guest can "add" to cart\', async () => {});\ntest.describe("not a title", () => {});\n');
  await mkdir(join(dir, "tests", "__recordings__", "smoke"), { recursive: true });
  await writeFile(join(dir, "tests", "__recordings__", "smoke", "a.json"), JSON.stringify({ "guest can open the shop": { "0:aaaaaaaa": { intent: "x", actions: [] }, "1:bbbbbbbb": { claim: "y", evidence: "z" } } }));
  await mkdir(join(dir, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "crawl", "home.md"), "## Page\n\nhome\n");
  await writeFile(join(dir, ".omniqa", "knowledge", "crawl", "index.md"), "# index\n");
  assert.equal((await runCli(["index"], dir)).code, 0);
  await recordRun(dir, { at: "2026-10-17T10:00:00.000Z", projects: ["desktop"], environment: "staging", files: ["tests/b.e2e.ts"], passed: 1, failed: 1, flaky: 0, skipped: 0, failures: [{ title: "tests/b.e2e.ts › bad", error: "boom" }], heals: ['omniqa: healed step 1 ("x") on desktop after 2 model calls'], modelCalls: 2, durationMs: 37400, exitCode: 1 });
  return dir;
}

test("omniqa status lists tests with titles and recorded steps, knowledge, last runs, pending changes and environments", async () => {
  const dir = await project();
  const r = await runCli(["status"], dir);
  assert.equal(r.code, 0, r.stderr);
  const out = r.stdout;
  assert.match(out, /^Shop — environments: staging https:\/\/s\.test \(dev, explore on, replay on, @chat off\); production https:\/\/p\.test \(prod, read-only, explore on, replay off\)\nProjects: desktop\n/, "production explores by default; staging replays by default but for the group its noReplay names, production's line says it does not");
  assert.match(out, /Tests \(tests\/, 1 file, 2 tests, 2 recorded steps\):\n  tests\/smoke\/\n    a\.e2e\.ts: 2 tests, 2 recorded steps\n      - guest can open the shop\n      - guest can "add" to cart\n/);
  assert.match(out, /Knowledge: no repos, 1 crawled page, no memories; index: 1 chunk \(built \d{4}-[^)]+\); no scheme yet \(run omniqa knowledge build\)\nPlan: none yet \(run omniqa plan\)\n/);
  assert.match(out, /Last runs \(1 of 20\):\n  2026-10-17T10:00:00\.000Z desktop on staging: 1 passed, 1 failed, 0 skipped in 37\.4 s \(tests\/b\.e2e\.ts\); 2 model calls; exit 1\n    failed: tests\/b\.e2e\.ts › bad: boom\n    heal: omniqa: healed step 1/);
  assert.match(out, /Last sync: none yet \(run omniqa sync\)\nPending changes: none\nWriter: none yet \(run omniqa write\)\n$/);
  await recordFirstRun(dir, "a-1", true);
  await recordFirstRun(dir, "a-2", false);
  await recordFirstRun(dir, "a-2", true);
  await recordTests(dir, { written: 2, needsHuman: 1, modelCalls: 80, ms: 1000, case: { id: "a-3", status: "needs-human", file: "tests/a.e2e.ts", reason: "prove the title" } });
  await recordTests(dir, { case: { id: "a-1", status: "written", file: "tests/a.e2e.ts" } });
  await recordTests(dir, { case: { id: "a-4", status: "failed", reason: "the writer finished without writing a test" } });
  const writer = await runCli(["status"], dir);
  assert.match(writer.stdout, /\nWriter: 2 written, 1 needs a human; first runs 2 of 3 passed \(67%\); 80 model calls\n  needs a human: a-3: prove the title \(tests\/a\.e2e\.ts\)\n  failed: a-4: the writer finished without writing a test\n$/, "the cases that need a human or failed follow with their reasons; written ones are counted only");
  const t = (JSON.parse((await runCli(["status", "--json"], dir)).stdout) as { tests: { written: number; firstRuns: { passed: number; failed: number; byCase: Record<string, string> }; firstRunRate: number } }).tests;
  assert.deepEqual([t.written, t.firstRuns, Math.round(t.firstRunRate * 100)], [2, { passed: 2, failed: 1, byCase: { "a-1": "passed", "a-2": "passed" } }, 67]);
  const json = await runCli(["status", "--json"], dir);
  assert.equal(json.code, 0, json.stderr);
  const s = JSON.parse(json.stdout) as { suites: { dir: string; files: { file: string; titles: string[]; recordedSteps: number }[] }[]; knowledge: { chunks: number; pages: number; indexed: boolean }; lastRuns: unknown[]; product: { environments: { name: string; tier: string; noReplay: string[] }[] } };
  assert.deepEqual(s.suites, [{ dir: "smoke", files: [{ file: "tests/smoke/a.e2e.ts", titles: ["guest can open the shop", 'guest can "add" to cart'], recordedSteps: 2 }] }]);
  assert.deepEqual([s.knowledge.chunks, s.knowledge.pages, s.knowledge.indexed, s.lastRuns.length, s.product.environments[1]?.tier], [1, 1, true, 1, "prod"]);
  assert.deepEqual(s.product.environments.map((e) => e.noReplay), [["@chat"], []]);
});

test("omniqa status prints each step a run explored or healed on production under that run", async () => {
  const dir = await project();
  await recordRun(dir, { at: "2026-10-23T10:00:00.000Z", projects: ["desktop"], environment: "production", files: ["tests/b.e2e.ts"], passed: 1, failed: 0, flaky: 0, skipped: 0, failures: [], heals: [], productionSteps: ['omniqa: explored on production (production): step 2 "open the pricing page"'], modelCalls: 3, durationMs: 1000, exitCode: 0 });
  const r = await runCli(["status"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\n  2026-10-23T10:00:00\.000Z desktop on production: 1 passed, 0 failed, 0 skipped in 1 s \(tests\/b\.e2e\.ts\); 3 model calls; exit 0\n    omniqa: explored on production \(production\): step 2 "open the pricing page"\n/);
});

test("omniqa status lists a run's flaky tests and the tests its model call limit stopped", async () => {
  const dir = await project();
  await recordRun(dir, { at: "2026-10-23T11:00:00.000Z", projects: ["desktop"], environment: "staging", files: ["b.e2e.ts"], passed: 2, failed: 0, flaky: 1, skipped: 1, failures: [], heals: [], modelCalls: 16, testCalls: { "b.e2e.ts › wobbly": 10, "b.e2e.ts › late": 1 }, flakyTests: ["b.e2e.ts › wobbly"], callLimit: { max: 16, notRun: ["b.e2e.ts › late"] }, durationMs: 9000, exitCode: 1 });
  const r = await runCli(["status"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\n  2026-10-23T11:00:00\.000Z desktop on staging: 2 passed, 0 failed, 1 flaky, 1 skipped in 9 s \(b\.e2e\.ts\); 16 model calls; exit 1\n    flaky \(passed on retry\): b\.e2e\.ts › wobbly\n    not run to the end \(model call limit of 16\): b\.e2e\.ts › late\n/);
});

test("omniqa status reads .env for the product's $VAR accounts and names the product error otherwise", async () => {
  const dir = await project();
  await writeFile(join(dir, ".omniqa", "product.yaml"), "name: Shop\nenvironments:\n  staging: { url: https://s.test, explore: true }\naccounts:\n  free: { email: a@b.test, password: $OMNIQA_PW }\n");
  const missing = await runCli(["status"], dir);
  assert.equal(missing.code, 0, missing.stderr);
  assert.match(missing.stdout, /^No product: product\.yaml: accounts\.free\.password references OMNIQA_PW, which is not set in the environment\n/);
  await writeFile(join(dir, ".env"), "OMNIQA_PW=secret\n");
  const r = await runCli(["status"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Shop — environments: staging https:\/\/s\.test \(dev, explore on, replay on\)\n/);
  assert.doesNotMatch(r.stdout, /secret/);
});

test("omniqa status needs a config and says so", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-status-"));
  const r = await runCli(["status"], dir);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /omniqa status: omniqa\.config: no omniqa\.config\.ts/);
  assert.match((await runCli(["--help"])).stdout, /\n  status\s+/);
});

test("omniqa status shows the plan: suites, cases by tier, priority and type, written versus planned, approved or draft", async () => {
  const dir = await project();
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [
    { title: "A guest opens the shop", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md"], routes: ["/"] },
    { title: "A member adds to the cart", type: "e2e", priority: "P1", tier: "dev", tags: [], mutating: true, preconditions: "account free", knowledge: [], routes: ["/"] },
  ] }] }, { product: "Shop", date: "2026-10-17" });
  plan.suites.push({ slug: "about", title: "About", tiers: ["dev", "prod"], cases: [
    { id: "about-1", title: "A guest reads about", type: "e2e", priority: "P2", tiers: ["dev", "prod"], mutating: false, preconditions: "", knowledge: ["crawl/about.md"], routes: ["/about"], status: "written", file: "tests/about.e2e.ts" },
    { id: "about-2", title: "A guest reads the footer", type: "e2e", priority: "P2", tiers: ["dev"], mutating: false, preconditions: "", knowledge: ["crawl/about.md"], routes: ["/about"], status: "skipped" },
    { id: "about-3", title: "A guest reads the terms", type: "e2e", priority: "P2", tiers: ["dev"], mutating: false, preconditions: "", knowledge: ["crawl/about.md"], routes: ["/terms"], status: "needs-human", file: "tests/about.e2e.ts" },
  ] });
  await writePlan(join(dir, "tests", "plan.md"), plan);
  await recordPlan(dir, { verdict: "approve", rounds: 2, needsHuman: false, evidence: "e", modelCalls: 6 });
  const draft = await runCli(["status"], dir);
  assert.equal(draft.code, 0, draft.stderr);
  assert.match(draft.stdout, /\nPlan: 2 suites, 5 cases \(dev 4, prod 2; P0 1, P1 1, P2 3; e2e 5, api 0\); 1 of 5 written, 1 skipped, 1 needs a human; draft \(reviewer approved after 2 rounds\)\n  shop: 2 cases; written 0 \(dev 0, prod 0\), skipped 0, needs a human 0\n  about: 3 cases; written 1 \(dev 1, prod 1\), skipped 1, needs a human 1\n  tiers: dev 1 of 3 written, prod 1 of 2 written\nCoverage: 2 tests on disk for 5 plan cases: written 1, planned 2, skipped 1, needs a human 1, unplanned 2; last run: 0 passed, 0 failed, 0 skipped, 7 never ran; uncovered: 0 parts, 0 routes, 0 endpoints\nLast runs/);
  const json = JSON.parse((await runCli(["status", "--json"], dir)).stdout) as { plan: { suites: { slug: string; cases: number; written: number; skipped: number; needsHuman: number }[]; tiers: Record<string, { cases: number; written: number }> }; coverage: { line: string; counts: { tests: number; cases: number } } };
  assert.deepEqual(json.plan.suites[1], { slug: "about", cases: 3, written: 1, skipped: 1, needsHuman: 1, byTier: { dev: { cases: 2, written: 1 }, prod: { cases: 1, written: 1 } } });
  assert.deepEqual(json.plan.tiers, { dev: { cases: 3, written: 1 }, prod: { cases: 2, written: 1 } });
  assert.deepEqual([json.coverage.counts.tests, json.coverage.counts.cases], [2, 5]);
  plan.suites.pop();
  await writePlan(join(dir, "tests", "plan.md"), plan);
  await recordPlan(dir, { verdict: "revise", rounds: 3, needsHuman: true, feedback: "cover checkout" });
  assert.match((await runCli(["status"], dir)).stdout, /\nPlan: 1 suite, 2 cases[^\n]*; draft \(needs a human: cover checkout\)\n/);
  await recordPlan(dir, { verdict: "approve", rounds: 1, needsHuman: false, approvedAt: "2026-10-17T12:00:00.000Z" });
  const approved = await runCli(["status", "--json"], dir);
  assert.match((await runCli(["status"], dir)).stdout, /\nPlan: 1 suite, 2 cases[^\n]*; approved 2026-10-17T12:00:00\.000Z\n/);
  const s = JSON.parse(approved.stdout) as { plan: { file: string; summary: { suites: number; cases: number; byPriority: { P0: number } }; state: { approvedAt: string } } };
  assert.deepEqual([s.plan.file, s.plan.summary.suites, s.plan.summary.cases, s.plan.summary.byPriority.P0, s.plan.state.approvedAt], ["tests/plan.md", 1, 2, 1, "2026-10-17T12:00:00.000Z"]);
});

test("omniqa status shows the knowledge version: the commit, the scheme state and the section counts", async () => {
  const dir = await project();
  await recordKnowledge(dir, { commit: "shop-web abc1234", builtAt: "2026-10-17T18:00:00.000Z", scheme: "approved", modelCalls: 31, counts: { parts: 7, connections: 12, endpoints: 120, xref: 80, docs: 4, pages: 15 } });
  const r = await runCli(["status"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\nKnowledge: no repos, 1 crawled page, no memories; index: 1 chunk \(built [^)]+\); knowledge commit shop-web abc1234 built 2026-10-17T18:00:00\.000Z; scheme approved \(7 parts, 12 connections\); 120 endpoints, 80 xref rows, 4 docs files; 31 model calls\nPlan: /);
  await recordKnowledge(dir, { scheme: "needsHuman" });
  assert.match((await runCli(["status"], dir)).stdout, /; scheme needs a human \(7 parts, 12 connections\); /);
  const json = JSON.parse((await runCli(["status", "--json"], dir)).stdout) as { knowledge: { state: { commit: string; scheme: string; counts: { parts: number } } } };
  assert.deepEqual([json.knowledge.state.commit, json.knowledge.state.scheme, json.knowledge.state.counts.parts], ["shop-web abc1234", "needsHuman", 7]);
});

test("omniqa status says first which accounts were added since the plan was made, and to run omniqa init; nothing where the plan was made with them, or before the list was kept", async () => {
  const dir = await project();
  await writeFile(join(dir, ".omniqa", "test-accounts.yaml"), "pro: { email: $OMNIQA_PRO_EMAIL, password: $OMNIQA_PRO_PASSWORD }\nadmin: { email: $OMNIQA_ADMIN_EMAIL }\n");
  // A plan an older OmniQA made keeps no list: it is taken to be made with the accounts the project has.
  await recordPlan(dir, { verdict: "approve", rounds: 1 });
  assert.doesNotMatch((await runCli(["status"], dir)).stdout, /added since the plan/);
  await recordPlan(dir, { verdict: "approve", rounds: 1, accounts: [] });
  // The line needs no value: the accounts' variables are not set here, and the product's own line says so.
  const two = await runCli(["status"], dir);
  assert.match(two.stdout, /^2 accounts were added since the plan was made \(pro, admin\): run omniqa init\nNo product: product\.yaml: accounts\.pro\.email references OMNIQA_PRO_EMAIL, which is not set in the environment\n/);
  assert.deepEqual((JSON.parse((await runCli(["status", "--json"], dir)).stdout) as { addedAccounts?: string[] }).addedAccounts, ["pro", "admin"]);
  await recordPlan(dir, { verdict: "approve", rounds: 1, accounts: ["pro"] });
  assert.match((await runCli(["status"], dir)).stdout, /^1 account was added since the plan was made \(admin\): run omniqa init\n/);
  await recordPlan(dir, { verdict: "approve", rounds: 1, accounts: ["admin", "pro", "gone"] });
  const none = await runCli(["status"], dir);
  assert.doesNotMatch(none.stdout, /added since the plan/, "an account taken out of the file is not this line's");
  assert.equal("addedAccounts" in (JSON.parse((await runCli(["status", "--json"], dir)).stdout) as object), false);
});
