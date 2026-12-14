import { toolLine } from "../src/commands/chat.ts";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildPlan, parsePlan, readState, recordKnowledge, recordPlan, writePlan } from "@omniqa/core";
import { createQaAgent } from "../src/qa.ts";
import { cleanEnv, cliPath, fakeModelServer, fakeProject, runCli, runCliWith, shopSite, type FakeModelServer } from "./helpers.ts";

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });
const MAP = "# shop\n\n## Routes\n\n- `/chips` (src/routes.tsx)\n";
const PLAIN = 'import { test, expect } from "omniqa/test";\n\ntest("home loads", async ({ page }) => {\n  await page.goto("/");\n  await expect(page).toHaveTitle("Shop");\n});\n';

let site: { url: string; close(): void };
let models: FakeModelServer;
let dir: string;

before(async () => {
  site = await shopSite();
  models = await fakeModelServer();
  dir = await fakeProject(site.url, models);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n  production: { url: ${site.url}, tier: production, explore: false }\n`);
  await mkdir(join(dir, ".omniqa", "knowledge", "repos", "shop"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "repos", "shop", "map.md"), MAP);
  await writeFile(join(dir, "tests", "plain.e2e.ts"), PLAIN);
});
after(async () => {
  site.close();
  await models.close();
});

/** The newest chat transcript's lines (propose_plan leaves a plan transcript of its own next to it). */
async function lastTranscript(): Promise<Record<string, unknown>[]> {
  const runs = join(dir, ".omniqa", "runs");
  const newest = (await readdir(runs)).filter((f) => f.endsWith("-chat.jsonl")).toSorted().at(-1) as string;
  return (await readFile(join(runs, newest), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
}

test("omniqa ask answers from the knowledge base, refuses reads outside it, and prints the tools and the model calls", async () => {
  models.script("chat", [decide("search_knowledge", { query: "buy chips" }), decide("read_knowledge", { path: "repos/shop/map.md" }), decide("read_knowledge", { path: "../../omniqa.config.ts" }), done("Open /chips and press Buy.")]);
  const r = await runCli(["ask", "how does a user buy chips?"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^Open \/chips and press Buy\.\n\ntools: search_knowledge, read_knowledge · 4 model calls · transcript \.omniqa\/runs\/[\w-]+-chat\.jsonl\n$/);
  const lines = await lastTranscript();
  assert.equal(lines[0]!.kind, "start");
  assert.match(String(lines[1]!.result), /1 hit for "buy chips"\n### repos\/shop\/map\.md › Routes/);
  assert.match(String(lines[2]!.result), /^# shop/);
  assert.equal(lines[3]!.error, "read_knowledge failed: path leaves .omniqa/knowledge");
  assert.equal((lines[4]!.decision as { done: boolean }).done, true);
  assert.equal(lines[5]!.kind, "end");
  assert.match((await runCli(["--help"])).stdout, /\n  ask\s+[^\n]*\n  chat\s+/);
});

test("run_tests refuses heal on a production-tier environment outside chat and otherwise runs the files and returns the summary", async () => {
  // A file name that is a flag would switch on what the confirmation above is there for: files are files.
  models.script("chat", [decide("run_tests", { env: "production", heal: true }), decide("run_tests", { env: "staging", files: ["tests/plain.e2e.ts"] }), decide("run_tests", { env: "staging", files: ["tests/plain.e2e.ts", "--heal", "--allow-explore", "production", "--env", "production", "--persist"] }), decide("run_tests", { env: "staging", files: ["tests/plain.e2e.ts"] }), decide("run_tests", { env: "staging", files: ["node_modules/omniqa/x.e2e.ts"] }), done("ran")]);
  const r = await runCli(["ask", "run the plain test"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const lines = await lastTranscript();
  assert.equal(lines[1]!.error, 'run_tests failed: refused: --heal on the production-tier environment "production" needs your confirmation in omniqa chat');
  assert.equal(lines[3]!.error, 'run_tests failed: refused: files takes test files and directories under tests/, and "--heal" is a flag');
  // A file of the project that is no test of its own (a package's, the product's clone under .omniqa) is not run either.
  assert.equal(lines[5]!.error, 'run_tests failed: refused: files takes test files and directories under tests/, and "node_modules/omniqa/x.e2e.ts" is outside it');
  assert.match(String(lines[2]!.result), /^[^\n]+ desktop on staging: 1 passed, 0 failed, 0 skipped in [\d.]+ s \(plain\.e2e\.ts\); 0 model calls; exit 0$/);
  const state = JSON.parse(await readFile(join(dir, ".omniqa", "state.json"), "utf8")) as { lastRuns: unknown[] };
  assert.equal(state.lastRuns.length, 2);
});

test("run_tests returns the run it made when the kept runs are full: the new one is told by its time, not by a longer list", async () => {
  const file = join(dir, ".omniqa", "state.json");
  const original = await readFile(file, "utf8");
  const earlier = { projects: ["desktop"], environment: "staging", files: ["tests/plain.e2e.ts"], passed: 1, failed: 0, flaky: 0, skipped: 0, failures: [], heals: [], durationMs: 1, exitCode: 0 };
  // state.json keeps 20 runs: the twenty-first takes the place of the oldest, and the list is as long as it was.
  await writeFile(file, JSON.stringify({ ...(JSON.parse(original) as Record<string, unknown>), lastRuns: Array.from({ length: 20 }, (_, i) => ({ ...earlier, at: `2026-10-01T00:00:${String(i).padStart(2, "0")}.000Z` })) }, null, 2));
  try {
    models.script("chat", [decide("run_tests", { env: "staging", files: ["tests/plain.e2e.ts"] }), done("ran")]);
    const r = await runCli(["ask", "run the plain test"], dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const step = (await lastTranscript())[1]!;
    assert.equal(step.error, undefined);
    assert.match(String(step.result), /^[^\n]+ desktop on staging: 1 passed, 0 failed, 0 skipped in [\d.]+ s \(plain\.e2e\.ts\); 0 model calls; exit 0$/);
    assert.equal((JSON.parse(await readFile(file, "utf8")) as { lastRuns: unknown[] }).lastRuns.length, 20);
  } finally {
    await writeFile(file, original);
  }
});

test("explain_run goes through the review-answer reviewer and the transcript shows the round trip with the feedback carried", async () => {
  models.script("chat", [decide("explain_run", {}), done("explained")]);
  models.script("explain", [{ explanation: "Everything passed." }, { explanation: "plain.e2e.ts: home loads passed on desktop; 1 passed, 0 failed." }]);
  models.script("review-answer", [{ verdict: "revise", feedback: "name the file and the test", evidence: "files: plain.e2e.ts" }, { verdict: "approve", feedback: "", evidence: "1 passed, 0 failed" }]);
  const r = await runCli(["ask", "explain the last run"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /tools: explain_run · 6 model calls/);
  const lines = await lastTranscript();
  const reviews = lines.filter((l) => l.kind === "review");
  assert.deepEqual(reviews.map((l) => [l.label, l.round, (l.verdict as { verdict: string }).verdict, l.draft]), [["explain_run", 1, "revise", "Everything passed."], ["explain_run", 2, "approve", "plain.e2e.ts: home loads passed on desktop; 1 passed, 0 failed."]]);
  assert.equal(lines.find((l) => l.tool === "explain_run")!.result, "plain.e2e.ts: home loads passed on desktop; 1 passed, 0 failed.\n(reviewer approved after 2 rounds)");
  assert.match(models.lastPrompt("explain"), /Reviewer feedback on your previous draft: name the file and the test/);
  assert.match(models.lastPrompt("review-answer"), /^Facts:\nRun summary:\n[^\n]+ desktop on staging: 1 passed[\s\S]*Tests in the report:\n- plain\.e2e\.ts › home loads \[desktop\]: passed[\s\S]*Explanation to review:\nplain\.e2e\.ts: home loads passed/);
});

test("explain_run of an earlier run is given that run's summary alone: the report file and the heal log are the last run's, which wrote its own over them, and were read as the earlier run's", async () => {
  const file = join(dir, ".omniqa", "state.json");
  const original = await readFile(file, "utf8");
  try {
    const state = JSON.parse(original) as { lastRuns: { at: string; passed: number; report?: string }[] };
    const last = state.lastRuns.at(-1)!;
    assert.ok(last.report !== undefined && existsSync(join(dir, last.report)), "the last run's report is on disk");
    // The run before it wrote to the same file.
    state.lastRuns.splice(-1, 0, { ...last, at: "2026-10-01T00:00:00.000Z", passed: 7 });
    await writeFile(file, JSON.stringify(state));
    await writeFile(join(dir, "test-results", "omniqa-heals.log"), "omniqa: healed step 1 of the last run\n");
    models.script("chat", [decide("explain_run", { index: 1 }), done("explained")]);
    models.script("explain", [{ explanation: "Seven tests passed." }]);
    models.script("review-answer", [{ verdict: "approve", feedback: "", evidence: "7 passed" }]);
    const r = await runCli(["ask", "explain the run before the last"], dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const facts = models.lastPrompt("review-answer");
    assert.match(facts, /^Facts:\nRun summary:\n2026-10-01[^\n]+: 7 passed[^\n]*\nThe JSON report and the heal log on disk are a later run's, which wrote its own over this one's: the summary is all there is of this run\.\n/);
    assert.doesNotMatch(facts, /Tests in the report:|Heal log:|healed step 1/);
    // The last run still gets both.
    models.script("chat", [decide("explain_run", {}), done("explained")]);
    models.script("explain", [{ explanation: "One test passed." }]);
    models.script("review-answer", [{ verdict: "approve", feedback: "", evidence: "1 passed" }]);
    assert.equal((await runCli(["ask", "explain the last run"], dir)).code, 0);
    assert.match(models.lastPrompt("review-answer"), /Tests in the report:\n- plain\.e2e\.ts › home loads[^]*\nHeal log:\nomniqa: healed step 1 of the last run\n/);
  } finally {
    await writeFile(file, original);
    await rm(join(dir, "test-results", "omniqa-heals.log"), { force: true });
  }
});

test("omniqa chat answers each line with its tools line, supports /status, /runs and /quit, and writes the conversation", async () => {
  models.script("chat", [decide("status", {}), done("The suite has 1 test.")]);
  const child = spawn(process.execPath, ["--no-env-file", cliPath, "chat"], { cwd: dir, env: cleanEnv, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout!.on("data", (c: Buffer) => (out += c.toString()));
  child.stderr!.on("data", (c: Buffer) => (err += c.toString()));
  child.stdin!.end("/status\nwhat is covered?\n/runs\n/quit\n");
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  assert.equal(code, 0, out + err);
  assert.match(out, /^omniqa chat — Shop; \/status, \/runs, \/quit\n> /);
  assert.match(out, /Tests \(tests\/, 1 file, 1 test, 0 recorded steps\)/);
  assert.match(out, />\s+⚙ status\nThe suite has 1 test\.\n  tools: status · 2 model calls\n/, "each tool prints as it starts, indented under the question (a pipe echoes no input after the prompt); the answer follows plain");
  assert.match(err, /omniqa chat: thinking\nomniqa chat: status\nomniqa chat: thinking\n/, "in a pipe the status line's text is a log line: thinking, the tool that runs, thinking again");
  assert.doesNotMatch(err, /status: ok in \d+ ms/, "the kernel's step line feeds the status line, not the log");
  assert.match(out, /> [^\n]* desktop on staging: 1 passed, 0 failed/);
  assert.match(out, /conversation saved to \.omniqa\/runs\/chat-[\w-]+\.jsonl\n$/);
  const files = (await readdir(join(dir, ".omniqa", "runs"))).filter((f) => f.startsWith("chat-"));
  assert.equal(files.length, 1);
  const lines = (await readFile(join(dir, ".omniqa", "runs", files[0] as string), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(lines.filter((l) => l.kind === "turn").map((l) => [l.question, l.answer, l.tools, l.calls]), [["what is covered?", "The suite has 1 test.", ["status"], 2]]);
  assert.equal(lines.filter((l) => l.kind === "start").length, 1);
});

test("toolLine shows a tool as it starts with its arguments on one line, cut at 100 characters; no arguments, the name alone", () => {
  assert.equal(toolLine("status", {}), "  ⚙ status");
  assert.equal(toolLine("search_knowledge", { query: "buy chips" }), '  ⚙ search_knowledge query: "buy chips"');
  assert.equal(toolLine("run_tests", { env: "staging", files: ["tests/a.e2e.ts"], heal: true }), '  ⚙ run_tests env: "staging", files: ["tests/a.e2e.ts"], heal: true');
  const long = toolLine("read_knowledge", { path: `${"a".repeat(120)}\nb` });
  assert.equal(long.length, "  ⚙ read_knowledge ".length + 100);
  assert.match(long, /…$/);
  assert.doesNotMatch(long, /\n/);
});

test("read_plan returns the plan with its state, and propose_plan refuses to overwrite an approved plan outside chat but drafts a new one otherwise", async () => {
  models.script("chat", [decide("read_plan", {}), done("none")]);
  const none = await runCli(["ask", "what is planned?"], dir);
  assert.equal(none.code, 0, none.stdout + none.stderr);
  assert.equal((await lastTranscript()).find((l) => l.tool === "read_plan")!.result, "no plan at tests/plan.md yet: run omniqa plan, or propose_plan here");
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest opens the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["repos/shop/map.md › Routes"], routes: ["/"] }] }] }, { product: "Shop", date: "2026-10-17" });
  await writePlan(join(dir, "tests", "plan.md"), plan);
  await recordPlan(dir, { verdict: "approve", rounds: 1, needsHuman: false, evidence: "e", modelCalls: 3, approvedAt: "2026-10-17T12:00:00.000Z" });
  models.script("chat", [decide("read_plan", {}), decide("propose_plan", { feedback: "add checkout" }), done("read")]);
  const r = await runCli(["ask", "what is planned?"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const lines = await lastTranscript();
  assert.match(String(lines.find((l) => l.tool === "read_plan")!.result), /^Plan: 1 suite, 1 case \(dev 1, prod 0; P0 1, P1 0, P2 0; e2e 1, api 0\); 0 of 1 written; approved 2026-10-17T12:00:00\.000Z\n\n# Test plan: Shop\n/);
  assert.equal(lines.find((l) => l.tool === "propose_plan")!.error, "propose_plan failed: refused: the plan in tests/plan.md is approved; overwriting it with a new draft needs your confirmation in omniqa chat");
  await recordPlan(dir, { verdict: "approve", rounds: 1, needsHuman: false });
  models.script("chat", [decide("propose_plan", { feedback: "add checkout" }), done("proposed")]);
  models.script("planner", [decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest reaches checkout", type: "e2e", priority: "P0", tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: ["crawl/home.md"], routes: ["/"] }] }] }), done("w")]);
  models.script("review-plan", [{ verdict: "approve", feedback: "", evidence: "home" }]);
  const proposed = await runCli(["ask", "propose a plan with checkout"], dir);
  assert.equal(proposed.code, 0, proposed.stdout + proposed.stderr);
  const result = String((await lastTranscript()).find((l) => l.tool === "propose_plan")!.result);
  assert.match(result, /Stage 1\/5  Plan\n─+\n\n  Groundwork\n[\s\S]*1 round with your feedback\n    round 1  1 suite, 1 case in 2 calls +✔ approve  home\n\n  Plan  tests\/plan\.md\n    suites    1\n    cases     1\n[\s\S]*\n    reviewer  approved after 1 round \(3 model calls\); evidence: home\n\nStage 2\/5  Approval\n─+\n\n  › Approve this plan\? \[y\/N\/feedback\]   Plan left as a draft in tests\/plan\.md; omniqa plan --approve, or omniqa init, approves it later\.$/);
  assert.match(models.lastPrompt("planner"), /Feedback on your previous plan: add checkout/);
  assert.equal((await readState(dir)).plan?.approvedAt, undefined, "the new draft is not approved");
  assert.match(await readFile(join(dir, "tests", "plan.md"), "utf8"), /A guest reaches checkout/);
  await rm(join(dir, "tests", "plan.md"));
});

test("read_scheme returns the scheme with its state line and read_endpoints the groups under a prefix", async () => {
  models.script("chat", [decide("read_scheme", {}), decide("read_endpoints", { prefix: "/api" }), done("none")]);
  const none = await runCli(["ask", "how does it work?"], dir);
  assert.equal(none.code, 0, none.stdout + none.stderr);
  let lines = await lastTranscript();
  assert.equal(lines.find((l) => l.tool === "read_scheme")!.result, "no scheme yet: run omniqa knowledge build");
  assert.equal(lines.find((l) => l.tool === "read_endpoints")!.result, "no api/endpoints.md yet: run omniqa knowledge build (it crawls the dev environment with network capture)");
  await writeFile(join(dir, ".omniqa", "knowledge", "scheme.md"), "# Product scheme: Shop\n<!-- knowledge: shop abc1234 2026-10-17T18:00:00.000Z -->\n\n## Overview\n\nA shop.\n\n## Parts\n\n- **web** (frontend): pages (source: crawl/home.md › Page)\n");
  await mkdir(join(dir, ".omniqa", "knowledge", "api"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "api", "endpoints.md"), "# API endpoints\n\n## /api\n\n- `GET /api/items` — pages: /; guest: 200 ×1; auth: none\n\n## /other\n\n- `GET /other/x` — pages: /; guest: 200 ×1; auth: none\n");
  await recordKnowledge(dir, { commit: "shop abc1234", builtAt: "2026-10-17T18:00:00.000Z", scheme: "approved" });
  models.script("chat", [decide("read_scheme", {}), decide("read_endpoints", { prefix: "/api" }), decide("read_endpoints", {}), done("A shop.")]);
  const r = await runCli(["ask", "how does it work?"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  lines = await lastTranscript();
  assert.match(String(lines.find((l) => l.tool === "read_scheme")!.result), /^Scheme: approved \(knowledge commit shop abc1234, built 2026-10-17T18:00:00\.000Z\)\n\n# Product scheme: Shop\n/);
  const endpoints = lines.filter((l) => l.tool === "read_endpoints").map((l) => String(l.result));
  assert.match(endpoints[0]!, /^## \/api\n\n- `GET \/api\/items`[^\n]*\n$/);
  assert.match(endpoints[1]!, /^# API endpoints\n[\s\S]*## \/other\n/);
});

test("review_plan_page starts the review server and returns its url; Apply on the page writes the skipped cases in the background", async () => {
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest opens the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["repos/shop/map.md › Routes"], routes: ["/"] }, { title: "A guest reads the about page", type: "e2e", priority: "P2", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["repos/shop/map.md › Routes"], routes: ["/about"] }] }] }, { product: "Shop", date: "2026-10-22" });
  await writePlan(join(dir, "tests", "plan.md"), plan);
  models.script("chat", [decide("review_plan_page", {}), done("Open the page.")]);
  const agent = await createQaAgent({ cwd: dir, env: { ...cleanEnv, OPENAI_API_KEY: "fake", OMNIQA_NO_OPEN: "1" } });
  try {
    const a = await agent.ask("let me review the plan");
    assert.equal(a.answer, "Open the page.");
    const lines = (await readFile(agent.transcript.file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const result = String(lines.find((l) => l.tool === "review_plan_page")!.result);
    const url = /^Plan review page: open (http:\/\/127\.0\.0\.1:\d+\/) \(Apply writes the selection to tests\/plan\.md and, with feedback, one planner round follows; Cancel or 30 minutes leave it as it is\)$/.exec(result)?.[1];
    assert.ok(url !== undefined, result);
    assert.match(await (await fetch(url)).text(), /data-id="shop-2"/);
    assert.equal((await fetch(`${url}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unchecked: ["shop-2"], feedback: "" }) })).status, 200);
    for (let i = 0; i < 50 && !/\| skipped \|/.test(await readFile(join(dir, "tests", "plan.md"), "utf8")); i++) await new Promise((r) => setTimeout(r, 40));
    assert.match(await readFile(join(dir, "tests", "plan.md"), "utf8"), /\| shop-2 \|[^\n]*\| skipped \| none \|\n/);
    for (let i = 0; i < 50 && !/– `shop-2` /.test(await readFile(join(dir, "tests", "coverage.md"), "utf8").catch(() => "")); i++) await new Promise((r) => setTimeout(r, 40));
    assert.match(await readFile(join(dir, "tests", "coverage.md"), "utf8"), /– `shop-2` A guest reads the about page — skipped · P2/, "the review page's Apply refreshes the coverage");
  } finally {
    agent.close();
  }
  await rm(join(dir, "tests", "plan.md"));
});

test("read_sync returns the last sync's report, and run_sync runs omniqa sync only after a confirmation in omniqa chat", async () => {
  const { recordSync } = await import("@omniqa/core");
  models.script("chat", [decide("read_sync", {}), decide("run_sync", {}), done("no sync")]);
  const r = await runCli(["ask", "what did the last sync change?"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  let lines = await lastTranscript();
  assert.equal(lines[1]!.result, "no sync recorded in .omniqa/state.json yet: run omniqa sync, or run_sync here");
  assert.equal(lines[2]!.error, "run_sync failed: refused: a sync makes model calls and rewrites the knowledge, the tests and the plan on disk; confirm it in omniqa chat");
  await mkdir(join(dir, ".omniqa", "runs"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "runs", "2026-10-22T12-00-00-000Z-sync.md"), "# Sync: manual on shop (aaaaaaa..bbbbbbb): 1 commit, 1 file\n\n## Log\n\nsync: manual on shop\n");
  await recordSync(dir, { at: "2026-10-22T12:00:00.000Z", host: "local", repo: "shop", kind: "manual", before: "a".repeat(40), after: "b".repeat(40), files: 1, commits: 1, impact: { sections: 1, routes: 0, endpoints: 0, cases: 1, unmapped: 0 }, knowledge: { maps: 1, pages: 0, scheme: "unchanged" }, tests: { ran: 1, passed: 1, healed: 0, fixed: 0, regressions: 0, needsHuman: 0, skipped: 0, failed: 0 }, planned: 0, modelCalls: 2, budget: 150, persisted: { kind: "off" }, report: ".omniqa/runs/2026-10-22T12-00-00-000Z-sync.md" });
  models.script("chat", [decide("read_sync", { index: 0 }), decide("run_sync", {}), done("Synced.")]);
  const chat = await runCliWith(["chat"], dir, ["sync now", "y", "/quit"]);
  assert.equal(chat.code, 0, chat.stdout + chat.stderr);
  assert.match(chat.stdout, /\n  ⚙ run_sync\nRun omniqa sync on the pending changes \(model calls, minutes; the knowledge, the tests and the plan change on disk\)\? \[y\/N\] Synced\.\n/, "the tool prints as it starts, then its confirmation question");
  // The question clears the status line, and the tool then runs for minutes with no line of its own (a pipe shows a status as a log line).
  assert.equal(chat.stderr.split("omniqa chat: run_sync\n").length - 1, 2, "the tool's status is back after the yes");
  const newest =(await readdir(join(dir, ".omniqa", "runs"))).filter((f) => f.startsWith("chat-")).toSorted().at(-1) as string;
  lines = (await readFile(join(dir, ".omniqa", "runs", newest), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.match(String(lines.find((l) => l.tool === "read_sync")!.result), /^Sync 2026-10-22T12:00:00\.000Z manual on shop \(aaaaaaa\.\.bbbbbbb\): impact 1 section[^\n]+\n\n# Sync: manual on shop/);
  assert.match(String(lines.find((l) => l.tool === "run_sync")!.result), /^nothing to sync: no pending changes/);
});

test("read_coverage returns the tree (a feature narrows it) and propose_plan with add appends cases without re-planning or a confirmation, the plan staying approved", async () => {
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest opens the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["repos/shop/map.md › Routes"], routes: ["/"] }] }] }, { product: "Shop", date: "2026-10-17" });
  await writePlan(join(dir, "tests", "plan.md"), plan);
  await recordPlan(dir, { verdict: "approve", rounds: 1, needsHuman: false, evidence: "e", modelCalls: 3, approvedAt: "2026-10-17T12:00:00.000Z" });
  models.script("chat", [decide("read_coverage", { feature: "shop" }), decide("read_coverage", { tier: "qa" }), decide("propose_plan", { add: [{ suite: "shop", title: "A guest sees the footer", tier: "dev", priority: "P2", note: "scroll down" }] }), done("added")]);
  models.script("planner", [decide("anchor_cases", { cases: [{ id: "shop-2", knowledge: ["repos/shop/map.md › Routes"], routes: ["/"] }] }), done("ok")]);
  const r = await runCli(["ask", "add a test for the footer"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const lines = await lastTranscript();
  assert.match(String(lines.find((l) => l.tool === "read_coverage")!.result), /^Coverage: Shop · 1 plan case, \d+ tests? on disk\n[\s\S]*└── shop — Shop \(1 case: 1 planned\)\n\s+└── tests\/dev\/e2e\/shop\.e2e\.ts\n\s+└── ○ shop-1: A guest opens the shop · planned · P0 · dev · 0 steps · never ran\n\nCounts: /);
  assert.equal(lines.filter((l) => l.tool === "read_coverage")[1]!.error, "read_coverage failed: tier must be dev or prod");
  assert.equal(lines.find((l) => l.tool === "propose_plan")!.result, 'Plan: added shop-2 "A guest sees the footer" (e2e, P2, dev) to tests/plan.md\nAnchored shop-2: repos/shop/map.md › Routes; / (2 model calls)\nCoverage: wrote tests/coverage.md (2 plan cases, 1 test on disk)\nNext: omniqa write --case shop-2', "a plan change leaves the README as it is: the coverage is not in it");
  assert.deepEqual(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites[0]!.cases.map((c) => [c.id, c.knowledge, c.status]), [["shop-1", ["repos/shop/map.md › Routes"], "planned"], ["shop-2", ["repos/shop/map.md › Routes"], "planned"]]);
  assert.equal((await readState(dir)).plan?.approvedAt, "2026-10-17T12:00:00.000Z", "an addition keeps the approval");
  await rm(join(dir, "tests", "plan.md"));
  await rm(join(dir, "tests", "coverage.md"));
});

test("run_tests heals on a production-tier environment whose explore is on without a confirmation; only explore off still asks", async () => {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const productYaml = await readFile(yaml, "utf8");
  try {
    await writeFile(yaml, productYaml.replace("tier: production, explore: false }", "tier: production }"));
    models.script("chat", [decide("run_tests", { env: "production", heal: true, files: ["tests/plain.e2e.ts"] }), done("ran")]);
    const r = await runCli(["ask", "heal the plain test on production"], dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const lines = await lastTranscript();
    assert.equal(lines[1]!.error, undefined, "no confirmation asked: production explores here");
    assert.match(String(lines[1]!.result), /^[^\n]+ desktop on production: 1 passed, 0 failed, 0 skipped/);
  } finally {
    await writeFile(yaml, productYaml);
  }
});

test("omniqa chat's visual tools: read_visual reads both files, write_visual writes the hooks file once the change it shows gets a yes, try_visual captures a page with it", { timeout: 180_000 }, async () => {
  const hooks = 'import type { VisualHooks } from "omniqa/test";\n\nexport default {\n  async afterLoad(page, ctx) {\n    await ctx.dismiss("#cookie-accept");\n  },\n} satisfies VisualHooks;\n';
  models.script("chat", [decide("read_visual", {}), decide("write_visual", { file: "hooks", text: hooks }), decide("try_visual", { page: "/" }), done("Done.")]);
  const chat = await runCliWith(["chat"], dir, ["close the cookie bar", "y", "/quit"]);
  try {
    assert.equal(chat.code, 0, chat.stdout + chat.stderr);
    assert.ok(chat.stdout.includes('\n+ import type { VisualHooks } from "omniqa/test";\n+ \n+ export default {\n'), chat.stdout);
    assert.ok(chat.stdout.includes("\n+ } satisfies VisualHooks;\nCreate .omniqa/visual-hooks.ts with this change? [y/N] "), "the change, then the question");
    assert.equal(await readFile(join(dir, ".omniqa", "visual-hooks.ts"), "utf8"), hooks);
    const runs = join(dir, ".omniqa", "runs");
    const session = (await readdir(runs)).filter((f) => f.startsWith("chat-")).toSorted().at(-1) as string;
    const lines = (await readFile(join(runs, session), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines.find((l) => l.tool === "read_visual")!.result, ".omniqa/visual-pages.yaml: none yet\n\n.omniqa/visual-hooks.ts: none yet");
    assert.match(String(lines.find((l) => l.tool === "try_visual")!.result), /^desktop on staging: http:\/\/127\.0\.0\.1:\d+\/, 1280 px wide at 1×, with \.omniqa\/visual-hooks\.ts\.\nCaptured: 1,280 × [\d,]+ px\.\nNo baseline yet/);
  } finally {
    await rm(join(dir, ".omniqa", "visual-hooks.ts"), { force: true });
  }
});
