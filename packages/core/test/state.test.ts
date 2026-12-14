import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_RUNS, ONBOARDING_STAGES, readState, recordKnowledge, recordLastSeen, recordOwedCrawl, recordOnboarding, recordPendingChange, recordPlan, recordRun, recordSync, recordTests, recordFirstRun, recordStop, removePendingChange, STATE_FILE, writeState, type RunSummary, type SyncSummary } from "../src/state.ts";
import { buildPlan, writePlan } from "../src/plan.ts";

const push = { host: "github" as const, repo: "o/r", kind: "push" as const, ref: "refs/heads/main", after: "b".repeat(40) };

test("state.json starts as version 1 with no pending changes and is created on the first write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  assert.deepEqual(await readState(dir), { version: 1, pendingChanges: [] });
  const now = new Date("2026-10-16T12:00:00Z");
  const state = await recordPendingChange(dir, push, "d-1", now);
  assert.deepEqual(state, { version: 1, pendingChanges: [{ ...push, eventId: "d-1", receivedAt: "2026-10-16T12:00:00.000Z" }] });
  assert.deepEqual(JSON.parse(await readFile(join(dir, STATE_FILE), "utf8")), state);
  assert.equal((await recordPendingChange(dir, { ...push, kind: "release" }, "d-2", now)).pendingChanges.length, 2);
});

test("state.json and plan.md are written whole: a new file takes the old one's place, so a run stopped while it writes leaves the earlier file and never half of the new one; a state.json that is not JSON is named, with what to do", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  await recordOnboarding(dir, "plan");
  const file = join(dir, ".omniqa", "state.json");
  const first = (await stat(file)).ino;
  await recordOnboarding(dir, "keys");
  // Written in place, the file is the same one, emptied and then filled: a run stopped between the two left it cut short.
  assert.notEqual((await stat(file)).ino, first, "another file took its place");
  assert.deepEqual(await readdir(join(dir, ".omniqa")), ["state.json"], "and nothing is left beside it");
  const plan = join(dir, "tests", "plan.md");
  await writePlan(plan, buildPlan({ suites: [] }, { product: "Shop", date: "2026-11-18" }));
  const firstPlan = (await stat(plan)).ino;
  await writePlan(plan, buildPlan({ suites: [] }, { product: "Shop", date: "2026-11-19" }));
  assert.notEqual((await stat(plan)).ino, firstPlan);
  assert.deepEqual(await readdir(join(dir, "tests")), ["plan.md"]);
  // What an older version left cut short: a syntax error of JSON's own, with no file to look at.
  await writeFile(file, '{"version": 1, "onboard');
  await assert.rejects(readState(dir), (err: Error) => {
    assert.match(err.message, /^\.omniqa\/state\.json is not JSON \(.*Unterminated string.*\): a write of it was cut short, or it was edited by hand\. Take the last good one from git \(git checkout -- \.omniqa\/state\.json\), or remove the file: OmniQA then starts from what the project's other files say\.$/);
    assert.equal(err.constructor, Error, "an error written for the user, not a SyntaxError with a stack");
    return true;
  });
});

test("other sections of state.json survive a pending change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, STATE_FILE), JSON.stringify({ version: 1, onboarding: { stage: "plan" } }));
  const state = await recordPendingChange(dir, push, "d-1");
  assert.deepEqual(state.onboarding, { stage: "plan" });
  assert.equal(state.pendingChanges.length, 1);
  await writeState(dir, { ...state, pendingChanges: [] });
  assert.deepEqual((await readState(dir)).pendingChanges, []);
});

const run = (n: number): RunSummary => ({ at: `2026-10-17T00:00:${String(n).padStart(2, "0")}.000Z`, projects: ["desktop"], environment: "staging", files: ["tests/a.e2e.ts"], passed: n, failed: 0, flaky: 0, skipped: 0, failures: [], heals: [], modelCalls: 0, durationMs: 10, exitCode: 0 });

test("recordRun appends to lastRuns, newest last, capped at 20, and keeps the other sections", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  await recordPendingChange(dir, push, "d-1");
  for (let i = 1; i <= 22; i++) await recordRun(dir, run(i));
  const state = await readState(dir);
  assert.equal(state.lastRuns?.length, MAX_RUNS);
  assert.equal(state.lastRuns?.[0]?.passed, 3);
  assert.equal(state.lastRuns?.at(-1)?.passed, 22);
  assert.equal(state.pendingChanges.length, 1);
});

test("recordRun keeps each test's last outcome by its title, once (results), and none in the list of runs: a pass or a failure replaces what was there, a skip never does, and a file that did not load fails the tests it was known to hold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  const run = (at: string, outcomes: RunSummary["outcomes"], environment = "staging"): RunSummary => ({ at, projects: ["desktop"], environment, files: ["a.e2e.ts"], passed: 0, failed: 0, flaky: 0, skipped: 0, failures: [], heals: [], durationMs: 1, exitCode: 0, ...(outcomes === undefined ? {} : { outcomes }) });
  await recordRun(dir, run("2026-11-01T00:00:00.000Z", { "a.e2e.ts › a-1: runs": "passed", "a.e2e.ts › a-3: skipped by hand": "skipped", "a.e2e.ts › a-4: fails": "failed" }));
  let state = await readState(dir);
  assert.deepEqual(state.results, { "a.e2e.ts › a-1: runs": { result: "passed", at: "2026-11-01T00:00:00.000Z", environment: "staging" }, "a.e2e.ts › a-3: skipped by hand": { result: "skipped", at: "2026-11-01T00:00:00.000Z", environment: "staging" }, "a.e2e.ts › a-4: fails": { result: "failed", at: "2026-11-01T00:00:00.000Z", environment: "staging" } });
  assert.deepEqual([state.lastRuns?.[0]?.outcomes, state.lastRuns?.[0]?.perTest], [undefined, true], "the run keeps the mark, not the list: twenty runs would hold it twenty times");
  // The next run, on production: a-1 is skipped there (a test of the dev tier), a-4 passes, a-2 runs for the first time.
  await recordRun(dir, run("2026-11-02T00:00:00.000Z", { "a.e2e.ts › a-1: runs": "skipped", "a.e2e.ts › a-2: other": "passed", "a.e2e.ts › a-4: fails": "passed" }, "production"));
  state = await readState(dir);
  assert.deepEqual(Object.entries(state.results ?? {}).map(([title, r]) => [title.slice(11, 14), r.result, r.environment]), [["a-1", "passed", "staging"], ["a-3", "skipped", "staging"], ["a-4", "passed", "production"], ["a-2", "passed", "production"]]);
  // A file that does not load ran none of its tests: the ones it was known to hold failed with it.
  await recordRun(dir, run("2026-11-03T00:00:00.000Z", { "a.e2e.ts › (load)": "failed" }));
  state = await readState(dir);
  assert.deepEqual(Object.values(state.results ?? {}).map((r) => [r.result, r.at.slice(8, 10)]), [["failed", "03"], ["failed", "03"], ["failed", "03"], ["failed", "03"]]);
  // A run that says nothing per test (an earlier build's summary) changes none of it.
  await recordRun(dir, run("2026-11-04T00:00:00.000Z", undefined));
  assert.deepEqual([(await readState(dir)).results, (await readState(dir)).lastRuns?.at(-1)?.perTest], [state.results, undefined]);
});

test("recordKnowledge merges into the knowledge section", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  await recordKnowledge(dir, { lastIngest: "2026-10-17T00:00:00.000Z", repos: ["web"] });
  const state = await recordKnowledge(dir, { lastIndex: "2026-10-17T00:01:00.000Z", chunks: 7 });
  assert.deepEqual(state.knowledge, { lastIngest: "2026-10-17T00:00:00.000Z", repos: ["web"], lastIndex: "2026-10-17T00:01:00.000Z", chunks: 7 });
  await recordKnowledge(dir, { commit: "web 9d7af12", builtAt: "2026-10-17T18:00:00.000Z", scheme: "approved", modelCalls: 31, counts: { parts: 7, endpoints: 120 } });
  const versioned = (await readState(dir)).knowledge;
  assert.deepEqual([versioned?.commit, versioned?.builtAt, versioned?.scheme, versioned?.modelCalls, versioned?.counts, versioned?.chunks], ["web 9d7af12", "2026-10-17T18:00:00.000Z", "approved", 31, { parts: 7, endpoints: 120 }, 7]);
});

test("recordOnboarding keeps the answers across stages; recordPlan replaces the plan section", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  const now = new Date("2026-10-17T12:00:00Z");
  await recordOnboarding(dir, "plan", { name: "Shop" }, now);
  const s = await recordOnboarding(dir, "approval", undefined, now);
  assert.deepEqual(s.onboarding, { stage: "approval", answers: { name: "Shop" }, updatedAt: "2026-10-17T12:00:00.000Z" });
  await recordPlan(dir, { verdict: "approve", rounds: 2, needsHuman: false, approvedAt: "x" }, now);
  const replaced = await recordPlan(dir, { verdict: "revise", rounds: 3, needsHuman: true, feedback: "no" }, now);
  assert.deepEqual(replaced.plan, { updatedAt: "2026-10-17T12:00:00.000Z", verdict: "revise", rounds: 3, needsHuman: true, feedback: "no" });
  assert.deepEqual(replaced.onboarding?.stage, "approval");
  assert.deepEqual(ONBOARDING_STAGES, ["interview", "plan", "review", "approval", "keys", "knowledge", "tests", "done"]);
});

test("the plan section keeps what the planner left out, a line each; a plan recorded without any has none, and a state an older version wrote loads without the key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  const leftOut = ["Member orders: the login takes a password and the project has no test account. An account in .omniqa/test-accounts.yaml would allow it."];
  await recordPlan(dir, { verdict: "approve", rounds: 1, needsHuman: false, leftOut });
  assert.deepEqual((await readState(dir)).plan?.leftOut, leftOut);
  assert.deepEqual((JSON.parse(await readFile(join(dir, STATE_FILE), "utf8")) as { plan: { leftOut: string[] } }).plan.leftOut, leftOut, "in state.json, as plan.leftOut");
  // The next plan leaves nothing out: its section replaces the earlier one, lines and all.
  const next = await recordPlan(dir, { verdict: "approve", rounds: 1, needsHuman: false });
  assert.equal("leftOut" in (next.plan ?? {}), false);
  await writeFile(join(dir, STATE_FILE), '{ "version": 1, "plan": { "updatedAt": "2026-10-17T12:00:00.000Z", "verdict": "approve", "rounds": 2, "needsHuman": false } }\n');
  const older = await readState(dir);
  assert.deepEqual([older.plan?.verdict, older.plan?.leftOut], ["approve", undefined]);
});

test("recordTests adds to the writer's counters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  const now = new Date("2026-10-22T12:00:00Z");
  await recordTests(dir, { written: 1, modelCalls: 12, ms: 3000 }, now);
  const s = await recordTests(dir, { needsHuman: 1, modelCalls: 30, ms: 5000, case: { id: "home-2", status: "needs-human", file: "tests/home.e2e.ts", reason: "prove the title" } }, new Date("2026-10-22T12:01:00Z"));
  assert.deepEqual(s.tests, { updatedAt: "2026-10-22T12:01:00.000Z", written: 1, needsHuman: 1, modelCalls: 42, ms: 8000, cases: { "home-2": { status: "needs-human", file: "tests/home.e2e.ts", reason: "prove the title", at: "2026-10-22T12:01:00.000Z" } } });
  const again = await recordTests(dir, { case: { id: "home-2", status: "written", file: "tests/home.e2e.ts" } }, new Date("2026-10-22T12:02:00Z"));
  assert.deepEqual(again.tests?.cases, { "home-2": { status: "written", file: "tests/home.e2e.ts", at: "2026-10-22T12:02:00.000Z" } }, "a later outcome of the case replaces the earlier one, counts untouched");
  assert.equal(again.tests?.written, 1);
});

test("recordFirstRun counts every first run and keeps the last result per case; recordStop notes where a run stopped; recordTests keeps both", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  const now = new Date("2026-10-23T09:00:00Z");
  await recordFirstRun(dir, "home-1", false, now);
  await recordFirstRun(dir, "home-1", true, now);
  const s = await recordFirstRun(dir, "home-2", true, now);
  assert.deepEqual(s.tests?.firstRuns, { passed: 2, failed: 1, byCase: { "home-1": "passed", "home-2": "passed" } });
  const stopped = await recordStop(dir, "home-3", "model call budget of 3 reached (used 3)", now);
  assert.deepEqual(stopped.tests?.lastStop, { case: "home-3", reason: "model call budget of 3 reached (used 3)", at: "2026-10-23T09:00:00.000Z" });
  const added = await recordTests(dir, { written: 1, modelCalls: 5, ms: 10 }, now);
  assert.deepEqual([added.tests?.written, added.tests?.firstRuns?.passed, added.tests?.lastStop?.case], [1, 2, "home-3"]);
});

test("the pages a sync could not crawl are noted for the next one, and gone from the file once they are crawled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  assert.deepEqual((await recordOwedCrawl(dir, ["/account", "/items/1"])).changelog?.owedCrawl, ["/account", "/items/1"]);
  assert.deepEqual((await readState(dir)).changelog, { lastSeen: {}, syncs: [], owedCrawl: ["/account", "/items/1"] });
  assert.deepEqual((await recordOwedCrawl(dir, [])).changelog, { lastSeen: {}, syncs: [] });
  // Nothing owed and no changelog yet: the file gains no section for it.
  const fresh = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  assert.equal((await recordOwedCrawl(fresh, [])).changelog, undefined);
});

const summary = (after: string): SyncSummary => ({ at: "2026-10-22T11:59:00.000Z", host: "local", repo: "web", kind: "manual", before: "a".repeat(40), after, files: 1, commits: 1, impact: { sections: 1, routes: 0, endpoints: 0, cases: 1, unmapped: 0 }, knowledge: { maps: 1, pages: 0, scheme: "unchanged" }, tests: { ran: 1, passed: 1, healed: 0, fixed: 0, regressions: 0, needsHuman: 0, skipped: 0, failed: 0 }, planned: 0, modelCalls: 2, budget: 150, persisted: { kind: "off" } });

test("recordSync appends the sync and moves lastSeen; recordLastSeen; pending changes are unique by event id and removable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-state-"));
  const now = new Date("2026-10-22T12:00:00Z");
  const s = await recordSync(dir, summary("b".repeat(40)), now);
  assert.deepEqual(s.changelog, { lastSeen: { web: "b".repeat(40) }, seenAt: { web: "2026-10-22T12:00:00.000Z" }, lastSyncAt: "2026-10-22T12:00:00.000Z", syncs: [summary("b".repeat(40))] });
  for (let i = 0; i < 22; i++) await recordSync(dir, summary(String(i).padStart(40, "0")), now);
  const state = await readState(dir);
  assert.equal(state.changelog?.syncs.length, MAX_RUNS);
  assert.equal(state.changelog?.lastSeen.web, "21".padStart(40, "0"));
  // A sync its budget stopped has not synced to its end: recorded, it leaves the commit the next one starts from where
  // it was, or the run the stop itself advises would compare nothing.
  const later = new Date("2026-10-22T13:00:00Z");
  const cut = await recordSync(dir, { ...summary("e".repeat(40)), stopped: "model call budget of 1 reached (used 1); raise it with --budget" }, later);
  assert.deepEqual([cut.changelog?.lastSeen.web, cut.changelog?.syncs.at(-1)?.after], ["21".padStart(40, "0"), "e".repeat(40)]);
  // When a repository's commit was noted is its own time: the file's last sync moved, the commit and its time did not.
  assert.deepEqual([cut.changelog?.lastSyncAt, cut.changelog?.seenAt], ["2026-10-22T13:00:00.000Z", { web: "2026-10-22T12:00:00.000Z" }]);
  const polled = await recordLastSeen(dir, "api", "c".repeat(40), later);
  assert.deepEqual(polled.changelog?.lastSeen, { web: "21".padStart(40, "0"), api: "c".repeat(40) });
  assert.deepEqual([polled.changelog?.lastPollAt, polled.changelog?.seenAt], ["2026-10-22T13:00:00.000Z", { web: "2026-10-22T12:00:00.000Z", api: "2026-10-22T13:00:00.000Z" }]);
  await recordPendingChange(dir, push, "d-1", now);
  await recordPendingChange(dir, push, "d-1", now);
  assert.equal((await readState(dir)).pendingChanges.length, 1);
  assert.deepEqual((await removePendingChange(dir, "d-1")).pendingChanges, []);
  assert.equal((await readState(dir)).changelog?.syncs.length, MAX_RUNS);
});
