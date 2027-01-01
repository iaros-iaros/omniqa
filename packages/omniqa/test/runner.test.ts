import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CaseType } from "@omniqa/core";
import { attemptLines, buildReport, discoverFiles, fileGroups, parseRunFlags, stepText, type AttemptRecord } from "../src/runner.ts";
import { groupJobName, groupSlug, groupsPipeline, runRequest } from "../src/jobs.ts";
import { flat, linkOmniqa, runCli } from "./helpers.ts";

test("parseRunFlags reads the runner's flags, refuses Playwright-only ones and names the rest", () => {
  assert.deepEqual(parseRunFlags(["--project=mobile", "--project", "desktop", "--grep", "shop-1: ", "--retries=1", "--reporter=list,json", "tests/x.e2e.ts"]), {
    projects: ["mobile", "desktop"],
    files: ["tests/x.e2e.ts"],
    grep: "shop-1: ",
    retries: 1,
    repeatEach: 1,
    reporters: ["list", "json"],
    headed: false,
    debug: false,
    list: false,
    kinds: [],
    tags: [],
  });
  assert.deepEqual(parseRunFlags(["--shard=2/3", "--headed", "--pass-with-no-tests"]).shard, { index: 2, total: 3 });
  assert.equal(parseRunFlags(["-x"]).maxFailures, 1);
  // A second --grep is a second condition (--tier is one: --grep @<tier>), not a replacement of the first.
  assert.deepEqual(parseRunFlags(["--grep", "@prod", "-g", "checkout"]).grep, ["@prod", "checkout"]);
  assert.equal(parseRunFlags(["--debug"]).debug, true);
  assert.throws(() => parseRunFlags(["--ui"]), /--ui is not supported: UI mode is Playwright's/);
  assert.throws(() => parseRunFlags(["--reporter=html"]), /the html reporter is Playwright's/);
  assert.throws(() => parseRunFlags(["--workers", "half"]), /--workers needs a whole number/);
  assert.throws(() => parseRunFlags(["--bogus"]), /unknown flag --bogus; omniqa test takes --project, --grep/);
  assert.throws(() => parseRunFlags(["--trace", "on"]), /--trace is not supported: traces are not recorded/);
  assert.throws(() => parseRunFlags(["--video", "on"]), /--video is not supported: video is not recorded/);
  assert.throws(() => parseRunFlags(["--grep"]), /--grep needs a value/);
  assert.throws(() => parseRunFlags(["--workers", "0"]), /--workers needs a whole number of at least 1/);
  assert.throws(() => parseRunFlags(["--shard", "0/1"]), /--shard needs <index>\/<total>/);
  assert.throws(() => parseRunFlags(["--reporter=junit"]), /--reporter must be list, line, dot or json/);
});

test("discoverFiles finds *.e2e.ts and *.api.ts under testDir, skipping recordings, node_modules and the *.security.ts an older OmniQA wrote, and narrows by file, directory or pattern", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runner-"));
  const testDir = join(dir, "tests");
  for (const f of ["a.e2e.ts", "api/b.api.ts", "security/s.security.ts", "helper.ts", "__recordings__/c.e2e.ts", "node_modules/d.e2e.ts"]) {
    await mkdir(dirname(join(testDir, f)), { recursive: true });
    await writeFile(join(testDir, f), "");
  }
  assert.deepEqual(discoverFiles(testDir, dir, []), [join(testDir, "a.e2e.ts"), join(testDir, "api", "b.api.ts")]);
  assert.deepEqual(discoverFiles(testDir, dir, ["\\.security\\.ts$"]), []);
  assert.deepEqual(discoverFiles(testDir, dir, ["tests/security/s.security.ts"]), [], "named by its path too");
  assert.deepEqual(discoverFiles(testDir, dir, ["tests/api"]), [join(testDir, "api", "b.api.ts")]);
  assert.deepEqual(discoverFiles(testDir, dir, ["tests/a.e2e.ts", "tests/helper.ts"]), [join(testDir, "a.e2e.ts")]);
  assert.deepEqual(discoverFiles(testDir, dir, ["b\\.api"]), [join(testDir, "api", "b.api.ts")]);
  assert.deepEqual(discoverFiles(join(dir, "none"), dir, []), []);
});

const attempt = (over: Partial<AttemptRecord>): AttemptRecord => ({ file: "/p/tests/shop.e2e.ts", title: "buys", titlePath: ["buys"], project: "desktop", retry: 0, status: "passed", durationMs: 10, annotations: [], attachments: [], ...over });

test("buildReport gives Playwright's shape: a spec per file and title, a test per project with expected, unexpected, flaky or skipped, a result per attempt, and the counts", () => {
  const report = buildReport([
    { file: "/p/tests/shop.e2e.ts", title: "buys", project: "desktop", attempts: [attempt({})] },
    { file: "/p/tests/shop.e2e.ts", title: "buys", project: "mobile", attempts: [attempt({ project: "mobile", status: "failed", error: "Error: boom\n    at x" }), attempt({ project: "mobile", retry: 1 })] },
    { file: "/p/tests/api/me.api.ts", title: "me", project: "desktop", attempts: [attempt({ file: "/p/tests/api/me.api.ts", title: "me", status: "timedOut", error: "Error: Test timeout of 5ms exceeded." })] },
    { file: "/p/tests/shop.e2e.ts", title: "later", project: "desktop", attempts: [attempt({ title: "later", status: "skipped", annotations: [{ type: "skip", description: "omniqa: the model call limit of 1 was reached (--max-calls)" }] })] },
  ], "/p/tests", 1234.5);
  assert.deepEqual(report.stats, { duration: 1234.5, expected: 1, unexpected: 1, flaky: 1, skipped: 1 });
  const specs = report.suites?.[0]?.specs ?? [];
  assert.deepEqual(specs.map((s) => [s.file, s.title, s.ok]), [["shop.e2e.ts", "buys", true], ["api/me.api.ts", "me", false], ["shop.e2e.ts", "later", true]]);
  assert.deepEqual(specs[0]?.tests?.map((t) => [t.projectName, t.status, t.results?.map((r) => r.status)]), [["desktop", "expected", ["passed"]], ["mobile", "flaky", ["failed", "passed"]]]);
  assert.equal(specs[1]?.tests?.[0]?.results?.[0]?.error?.message, "Error: Test timeout of 5ms exceeded.");
  assert.deepEqual(specs[2]?.tests?.[0]?.annotations, [{ type: "skip", description: "omniqa: the model call limit of 1 was reached (--max-calls)" }]);
  assert.deepEqual(buildReport([], "/p/tests", 3).stats, { duration: 3, expected: 0, unexpected: 0, flaky: 0, skipped: 0 });
});

const noted = (description: string) => ({ type: "omniqa", description });

test("attemptLines draws a test as its mark, its title wrapped under itself, its time and its model calls in two columns; under it only what changed its recording or was noted", () => {
  const lines = attemptLines(attempt({ titlePath: ["shop-1: A guest adds a widget to the cart"], durationMs: 17_840, annotations: [
    noted('omniqa: planned step 1 ("open the shop") on desktop: 2 model calls'),
    noted('omniqa: explored on production (live): step 1 "open the shop"'),
    noted('omniqa: search "cart" -> 1 hits (shop.md › Cart)'),
    noted('omniqa: recorded step 2 ("click \\"Add to cart\\"") on desktop: 2 model calls'),
    noted('omniqa: recorded step 3 ("open the cart") on desktop: 3 model calls'),
    noted('omniqa: recorded the reactions of step 1 ("open the shop") on desktop'),
    noted('omniqa: verified step 4 ("the cart shows one item") on desktop: "Cart: 1 item" (1 model call)'),
    noted('omniqa: re-verified step 5 ("the total is \\"$5\\" (with tax)") on desktop: evidence "Total: $4" -> "Total: $5 (tax \\"in\\")" (the total line shows $5; the old one is gone; 1 model call)'),
    noted('omniqa: healed step 6 ("click \\"Pay\\"") on desktop after 3 model calls (test rot: same flow, new label)\n  replay missed action 1: no button reads "Pay"\n  - click button "Pay"\n  + click button "Pay now"'),
    noted("omniqa: no longer seen: server-version 127.0.0.1:server; delete it"),
    { type: "omniqa-calls", description: "12" },
  ] }), "/p", 100);
  assert.deepEqual(lines, [
    `    ✓  ${"shop-1: A guest adds a widget to the cart".padEnd(74)}   17.8s   12 calls`,
    "         recorded     steps 2 and 3",
    "         recorded     the reactions of step 1",
    "         re-verified  step 5: the total line shows $5; the old one is gone",
    "         healed       step 6 on desktop after 3 model calls (test rot: same flow, new label)",
    '                        replay missed action 1: no button reads "Pay"',
    '                        - click button "Pay"',
    '                        + click button "Pay now"',
    "         note         no longer seen: server-version 127.0.0.1:server; delete it",
  ]);
  // A planned or a verified step is an agentic run's routine: the line of what is running says it, the test's lines do not.
  assert.deepEqual(attemptLines(attempt({ durationMs: 2_940, annotations: [noted('omniqa: planned step 1 ("x") on desktop: 2 model calls'), { type: "omniqa-calls", description: "1" }] }), "/p", 100), [`    ✓  ${"buys".padEnd(74)}    2.9s    1 call`]);
  assert.deepEqual(attemptLines(attempt({ durationMs: 6_000, retry: 1 }), "/p", 100), [`    ✓  ${"buys (retry #1)".padEnd(74)}    6.0s`], "no model call, no number");
  assert.equal(stepText('omniqa: planned step 2 ("click \\"Add to cart\\"") on desktop: 2 model calls'), 'planned step 2: click "Add to cart"', "a step in the line of what is running");
  assert.equal(stepText("omniqa: no longer seen: server-version 127.0.0.1:server; delete it\nmore"), "no longer seen: server-version 127.0.0.1:server; delete it");
  assert.deepEqual(attemptLines(attempt({ annotations: [...[1, 2, 3, 5].map((n) => noted(`omniqa: recorded step ${n} ("x"): 2 model calls`)), ...[2, 3, 4].map((n) => noted(`omniqa: recorded the reactions of step ${n} ("x")`))] }), "/p", 100).slice(1), ["         recorded  steps 1, 2, 3 and 5", "         recorded  the reactions of steps 2 to 4"]);
  // The steps of an earlier version's recording that this run kept by what a user sees: one line, whatever their number, beside what else the run recorded.
  const kept = (n: number) => noted(`omniqa: converted step ${n} ("x") on desktop: its elements are kept by what a user sees of them`);
  assert.deepEqual(attemptLines(attempt({ annotations: [...[1, 2, 3, 4].map(kept), noted('omniqa: recorded the reactions of step 2 ("x")')] }), "/p", 100).slice(1), ["         recorded   the reactions of step 2", "         converted  steps 1 to 4: elements kept by what a user sees, no css path or test id"]);
  assert.equal(stepText('omniqa: converted step 2 ("click \\"Add to cart\\"") on desktop: its elements are kept by what a user sees of them'), 'converted step 2: click "Add to cart"');
  // A step of a steps function says its function, in the line of what is running and under its test.
  assert.equal(stepText('omniqa: planned step 2 of addToCart ("click \\"Add to cart\\"") on desktop: 2 model calls'), 'planned step 2 of addToCart: click "Add to cart"');
  const inside = (verb: string, n: number, of: string, rest = "") => noted(`omniqa: ${verb} step ${n} of ${of} ("x")${rest}`);
  assert.deepEqual(attemptLines(attempt({ annotations: [noted('omniqa: recorded step 1 ("x"): 2 model calls'), inside("recorded", 1, "addToCart"), inside("recorded", 2, "addToCart"), noted('omniqa: recorded step 3 ("x"): 2 model calls'), inside("recorded", 1, "pay"), inside("recorded the reactions of", 2, "addToCart"), inside("healed", 2, "addToCart", ' on desktop after 2 model calls (test rot: same flow, new label)\n  - click button "Add"\n  + click button "Add to cart"')] }), "/p", 140).slice(1), [
    "         recorded  steps 1 and 3, steps 1 and 2 of addToCart, step 1 of pay",
    "         recorded  the reactions of step 2 of addToCart",
    "         healed    step 2 of addToCart on desktop after 2 model calls (test rot: same flow, new label)",
    '                     - click button "Add"',
    '                     + click button "Add to cart"',
  ]);
});

test("attemptLines puts a failed test's error, the stack's frames in the project's own files and where its screenshot is under it, and a skipped test's reason", () => {
  const title = "A guest submits the trial request without a phone number and is asked to correct the form instead of seeing a confirmation";
  const failed = attemptLines(attempt({ status: "failed", titlePath: ["trial", title], durationMs: 31_020, error: 'Error: assertion failed at step 5 ("the empty phone field shows a validation message, and no confirmation is shown") on desktop: the request was accepted\n\n  expected  no confirmation in /p/tests/trial.e2e.ts\n    at Object.assert (file:///p/node_modules/@omniqa/core/dist/agent.js:836:25)\n    at async file:///p/tests/trial.e2e.ts:24:3\n    at async attempts (file:///opt/omniqa/dist/test.js:876:13)\n    at async Test.run (node:internal/test_runner/test:1409:7)', attachments: [{ name: "screenshot", path: "/p/test-results/trial-desktop/test-failed-1.png", contentType: "image/png" }], annotations: [{ type: "omniqa-calls", description: "9" }] }), "/p", 100);
  assert.deepEqual(failed, [
    `    ✘  ${"trial › A guest submits the trial request without a phone number and is".padEnd(74)}   31.0s    9 calls`,
    "       asked to correct the form instead of seeing a confirmation",
    '         Error: assertion failed at step 5 ("the empty phone field shows a validation message, and',
    '         no confirmation is shown") on desktop: the request was accepted',
    "",
    "           expected  no confirmation in tests/trial.e2e.ts",
    "             at async tests/trial.e2e.ts:24:3",
    "         screenshot  test-results/trial-desktop/test-failed-1.png",
  ]);
  assert.deepEqual(attemptLines(attempt({ status: "timedOut", durationMs: 500, error: "Error: Test timeout of 500ms exceeded." }), "/p", 100), [`    ✘  ${"buys".padEnd(74)}    0.5s`, "         Error: Test timeout of 500ms exceeded."]);
  assert.deepEqual(attemptLines(attempt({ status: "skipped", durationMs: 0, annotations: [{ type: "skip", description: "planned for the dev tier alone: not run on live, a production-tier environment" }] }), "/p", 100), ["    -  buys", "         planned for the dev tier alone: not run on live, a production-tier environment"]);
  // A narrow terminal keeps the columns: the title gives way.
  assert.deepEqual(attemptLines(attempt({ titlePath: ["shop-1: A guest adds a widget to the cart and sees it there"], durationMs: 1_000 }), "/p", 60), [`    ✓  ${"shop-1: A guest adds a widget to".padEnd(34)}    1.0s`, "       the cart and sees it there"]);
});

test("fileGroups keeps a file's tests under its name though files end side by side: one file prints as it goes, the others wait their turn", () => {
  const out: string[] = [];
  const groups = fileGroups((lines) => out.push(...lines), (file) => file);
  groups.show("a", ["a1"]);
  groups.show("b", ["b1"]);
  groups.show("c", ["c1"]);
  groups.show("a", ["a2"]);
  assert.deepEqual(out, ["", "  a", "a1", "a2"], "the first file prints as its tests end");
  groups.end("c");
  groups.show("b", ["b2"]);
  groups.end("a");
  assert.deepEqual(out.slice(4), ["", "  c", "c1", "", "  b", "b1", "b2"], "a file that ended meanwhile is printed whole, then the next one takes the place");
  groups.show("b", ["b3"]);
  groups.end("b");
  // node hands over what a file's tests printed once the files before it are through: after the file ended.
  groups.show("c", ["c printed"]);
  groups.show("c", ["and more"]);
  groups.show("d", ["d1"]);
  groups.show("c", ["and later"]);
  groups.show("e", ["e1"]);
  groups.end("d");
  assert.deepEqual(out.slice(11), ["b3", "", "  c", "c printed", "and more", "", "  d", "d1", "", "  c", "and later", "", "  e", "e1"], "what a file says after it ended is under its name again, and never holds the place of a file that runs");
  groups.show("f", ["f1"]);
  groups.flush();
  assert.deepEqual(out.slice(25), ["", "  f", "f1"], "what still waits when the run is over is printed");
});

const SPEC = `import { existsSync, writeFileSync } from "node:fs";
import { test, expect } from "omniqa/test";

const flag = new URL("../wobbly.flag", import.meta.url);

test.beforeEach(async ({ omniqa }) => {
  console.log("before " + omniqa.defaultProject);
});

test.afterEach(async () => {
  console.log("after " + test.info().status);
});

test("passes", async () => {
  console.log("hello from the test");
});

test("fails", async () => {
  expect(1).toBe(2);
});

test.fixme("later", async () => {});

test("stops", async () => {
  test.skip(true, "omniqa: the model call limit of 1 was reached (--max-calls)");
});

test("wobbly", async () => {
  if (!existsSync(flag)) {
    writeFileSync(flag, "");
    throw new Error("first load");
  }
});

test("slow", async () => {
  test.setTimeout(500);
  await new Promise((resolve) => setTimeout(resolve, 5000));
});

test.describe("group", () => {
  test.beforeEach(async () => {
    console.log("group hook");
  });
  test("nested", { tag: ["@smoke"] }, async () => {});
});

test.describe("tagged", { tag: "@tagged" }, () => {
  test("inside", async ({ page }, info) => {
    console.log("info " + info.title + " " + typeof page);
  });
});
`;

async function plainProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runner-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Plain", "--url", "http://127.0.0.1:9"], dir);
  assert.equal(init.code, 0, init.stderr);
  await writeFile(join(dir, "tests", "plain.e2e.ts"), SPEC);
  return dir;
}

test("omniqa test runs the files, a process each: stdout, retries, skips, fixme, timeouts and describe blocks land under the file's name, in the summary and in Playwright's JSON report", async () => {
  const dir = await plainProject();
  const r = await runCli(["test", "--retries=1", "--reporter=list"], dir, { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: join(dir, "summary.md") });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /hello from the test/);
  assert.match(r.stdout, /before desktop/, "beforeEach gets the fixtures it destructures");
  for (const status of ["passed", "failed", "timedOut", "skipped"]) assert.match(r.stdout, new RegExp(`after ${status}`), `afterEach runs after a ${status} body and sees the status`);
  assert.match(r.stdout, /^\nTests  desktop on staging\n─{100}\n\n  plain\.e2e\.ts\n/, "the project and its environment once, as a heading; the file once, over its tests");
  assert.match(r.stdout, /\n {4}✓ {2}passes +[\d.]+s\n/);
  assert.match(r.stdout, /\n {4}✘ {2}fails +[\d.]+s\n {9}Error: expect\(received\)\.toBe\(expected\)\n[^]*?\n {13}at tests\/plain\.e2e\.ts:\d+:\d+\n {4}\S/, "the error under the test, and of its stack the line in the project's own file");
  assert.match(r.stdout, /\n {4}✘ {2}wobbly +[\d.]+s\n {9}Error: first load\n/);
  assert.match(r.stdout, /\n {4}✓ {2}wobbly \(retry #1\) +[\d.]+s\n/);
  assert.match(r.stdout, /\n {4}✘ {2}slow +[\d.]+s\n {9}Error: Test timeout of 500ms exceeded\.\n/);
  assert.match(r.stdout, /\n {4}✓ {2}group › nested +[\d.]+s\n/);
  assert.match(r.stdout, /\n {4}- {2}later\n {9}fixme\n/, "a skipped test with its reason");
  assert.match(r.stdout, /\n {4}- {2}stops\n {9}the model call limit of 1 was reached \(--max-calls\)\n/);
  assert.doesNotMatch(r.stdout, /\[desktop\]/, "the project is the heading's to say, not every line's");
  assert.equal(r.stdout.match(/group hook/g)?.length, 1, "a hook declared in a describe block runs for that block's tests only");
  assert.match(r.stdout, /info inside object/, "a body gets the fixtures and the test info");
  assert.match(r.stdout, /\n\nSummary\n─{100}\n  Failed {7}plain\.e2e\.ts › fails\n {17}[^\n]*expect\(received\)\.toBe\(expected\)[^\n]*\n {15}plain\.e2e\.ts › slow\n {17}[^\n]*Test timeout of 500ms exceeded[^\n]*\n  Flaky {8}plain\.e2e\.ts › wobbly \(passed on a retry\)\n  Call limit {3}the model call limit of 1 was reached \(--max-calls\); not run to the end:\n {15}plain\.e2e\.ts › stops\n\n  Tests {8}3 passed · 2 failed · 1 flaky · 2 skipped\n  Time {9}[\d.]+ s\n  Model calls  0\n  Report {7}report\/index\.html\n::error file=tests\/plain\.e2e\.ts,title=fails::[^\n]*expect\(received\)\.toBe\(expected\)[^\n]*\n::error file=tests\/plain\.e2e\.ts,title=slow::[^\n]*Test timeout of 500ms exceeded[^\n]*\n/, "each failure with its reason, the counts last, then one GitHub annotation per failure on its file");
  const summary = await readFile(join(dir, "summary.md"), "utf8");
  assert.match(summary, /^### omniqa test: 3 passed, 2 failed, 1 flaky, 2 skipped in [\d.]+ s\n\n\| failed \| why \|\n\|---\|---\|\n\| plain\.e2e\.ts › fails \| [^\n]*expect\(received\)[^\n]* \|\n\| plain\.e2e\.ts › slow \| [^\n]*Test timeout of 500ms exceeded[^\n]* \|\n\nFlaky \(passed on retry\): plain\.e2e\.ts › wobbly\n\nThe model call limit of 1 was reached \(--max-calls\); not run to the end: plain\.e2e\.ts › stops\n\nReport: `report\/index\.html`, in the artifact of this run\n\nOpens in the browser: `omniqa-dev-e2e-report\.html`, among the artifacts of this run\n$/, "the job summary GitHub shows on the run's page");
  // The run's report: the page of its one kind has the two failed tests in full, the one that passed on its retry with the attempt that failed, the rest as a list.
  const pages = join(dir, "report");
  assert.deepEqual((await readdir(pages)).toSorted(), [".gitignore", "e2e.html", "index.html", "omniqa-dev-e2e-report.html"], "tests that open no page have no picture; the folder keeps itself out of git; in GitHub Actions the e2e page is also one file, for the job to keep");
  const e2e = await readFile(join(pages, "e2e.html"), "utf8");
  assert.match(e2e, /<h2 class="part">Failed<span class="n">2<\/span><\/h2>[^]*<h3>[^]*?fails<\/h3>[^]*<h3>[^]*?slow<\/h3>[^]*<h2 class="part">Flaky<span class="n">1 · passed on a retry<\/span><\/h2>[^]*<h3>[^]*?wobbly<\/h3>[^]*<pre>first load<\/pre>[^]*<h2 class="part">The rest<span class="n">5<\/span><\/h2>/);
  assert.match(e2e, /<pre>expect\(received\)\.toBe\(expected\)[^]*?<\/pre><pre class="at mono">at tests\/plain\.e2e\.ts:\d+:\d+<\/pre>/);
  const report = JSON.parse(await readFile(join(dir, "test-results", "omniqa-run.json"), "utf8")) as { stats: Record<string, number>; suites: { specs: { title: string; ok: boolean; tests: { status: string; results: { status: string; error?: { message: string } }[] }[] }[] }[] };
  assert.deepEqual([report.stats.expected, report.stats.unexpected, report.stats.flaky, report.stats.skipped], [3, 2, 1, 2]);
  const spec = (title: string) => report.suites[0]!.specs.find((s) => s.title === title)!;
  assert.deepEqual(spec("wobbly").tests[0]!.results.map((x) => x.status), ["failed", "passed"]);
  assert.equal(spec("slow").tests[0]!.results[0]!.status, "timedOut");
  assert.equal(spec("later").tests[0]!.status, "skipped");
  assert.equal(spec("stops").tests[0]!.results[0]!.status, "skipped");
});

test("a failed test's reason is kept without the account value it quotes: in the run's summary lines, the annotation, the job summary and state.json, which a commit carries", async () => {
  const dir = await plainProject();
  await writeFile(join(dir, ".omniqa", "test-accounts.yaml"), "demo: { email: $SHOP_EMAIL, password: $SHOP_PASSWORD }\n");
  // What an API test's failed expectation reads like: the answer it got, the account's address in it.
  await writeFile(join(dir, "tests", "plain.e2e.ts"), `import { test } from "omniqa/test";\ntest("answers", async () => {\n  throw new Error('expected 200, got 401: {"email":"demo@shop.test","hint":"hunter2-pass"}');\n});\n`);
  const r = await runCli(["test", "--reporter=list"], dir, { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: join(dir, "summary.md"), SHOP_EMAIL: "demo@shop.test", SHOP_PASSWORD: "hunter2-pass" });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const reason = 'expected 200, got 401: {"email":"[redacted]","hint":"[redacted]"}';
  assert.ok(r.stdout.includes(`\n  Failed       plain.e2e.ts › answers\n                 Error: ${reason}\n`), r.stdout);
  assert.ok(r.stdout.includes(`title=answers::Error%3A ${reason}`) || r.stdout.includes(`title=answers::Error: ${reason}`), r.stdout);
  const kept = [await readFile(join(dir, "summary.md"), "utf8"), await readFile(join(dir, ".omniqa", "state.json"), "utf8")];
  for (const text of kept) assert.ok(text.includes("[redacted]") && !/demo@shop\.test|hunter2-pass/.test(text), text);
});

test("on an environment that says it sits behind HTTP authentication a test's page and its api fixture are let in, and so is a crawl; on the same site without the word they meet the 401, and the password is in no output", async (t) => {
  const dir = await plainProject();
  const product = createServer((req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from("preview:stage-pass-1").toString("base64")}`) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="staging"', "content-type": "text/html" });
      return void res.end("<!doctype html><title>Sign in</title>");
    }
    res.setHeader("content-type", req.url?.startsWith("/api/") ? "application/json" : "text/html");
    res.end(req.url?.startsWith("/api/") ? '{"items":2}' : '<!doctype html><title>Inside</title><a href="/about">About</a>');
  });
  t.after(() => {
    product.closeAllConnections();
    product.close();
  });
  await new Promise<void>((resolve) => product.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(product.address() as { port: number }).port}`;
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Plain\nenvironments:\n  staging: { url: ${url}, explore: true, replay: true, httpAuth: { username: preview, password: $STAGE_PASSWORD } }\n  open: { url: ${url}, explore: true, replay: true }\n`);
  await writeFile(join(dir, "tests", "plain.e2e.ts"), `import { test, expect } from "omniqa/test";
test("the page is let in", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("Inside");
});
test("the api fixture is let in", async ({ api }) => {
  expect((await api.get("/api/items")).status()).toBe(200);
});
`);
  const env = { STAGE_PASSWORD: "stage-pass-1" };
  const inside = await runCli(["test", "--env", "staging", "--reporter=list"], dir, env);
  assert.equal(inside.code, 0, inside.stdout + inside.stderr);
  assert.match(inside.stdout, /\n  Tests {8}2 passed\n/);
  const outside = await runCli(["test", "--env", "open", "--reporter=list"], dir, env);
  assert.equal(outside.code, 1, outside.stdout + outside.stderr);
  assert.match(outside.stdout, /\n  Tests {8}0 passed · 2 failed\n/);
  const crawl = await runCli(["crawl", "--env", "staging", "--max-pages", "2"], dir, env);
  assert.equal(crawl.code, 0, crawl.stdout + crawl.stderr);
  assert.match(await readFile(join(dir, ".omniqa", "knowledge", "crawl", "home.md"), "utf8"), /^# \/ — Inside\n/);
  for (const run of [inside, outside, crawl]) assert.doesNotMatch(run.stdout + run.stderr, /stage-pass-1/);
});

test("a run takes the tests of its environment's tier: the dev folder is not walked on production, a file named alone runs on its folder's tier, a path of the other tier is refused; and on a read-only production the api fixture sends nothing that would change it but the sign-in of its own helper", async () => {
  const dir = await plainProject();
  /** What the product was asked: the method and the path of every request. */
  const asked: string[] = [];
  const product = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", req.url?.startsWith("/api/") ? "application/json" : "text/html");
    res.end(req.url?.startsWith("/api/") ? "{}" : "<!doctype html><title>Plain</title>");
  });
  await new Promise<void>((resolve) => product.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(product.address() as { port: number }).port}`;
  try {
    await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Plain\nenvironments:\n  staging: { url: ${url}, explore: true }\n  live: { url: ${url}, tier: prod, mutations: false }\n`);
    for (const folder of ["dev/e2e", "prod/e2e", "prod/api"]) await mkdir(join(dir, "tests", folder), { recursive: true });
    // The helper omniqa write leaves beside the tier's API tests: its sign-in is the one request a read-only environment lets a test post.
    await writeFile(join(dir, "tests", "prod", "api", "_auth.ts"), `// omniqa login: {"method":"POST","path":"/api/login","body":"json","fields":{"email":"email","password":"password"},"sessionCookie":"user"}\nexport const apiLogIn = (api) => api.fetch("/api/login", { method: "POST", data: {} });\n`);
    await writeFile(join(dir, "tests", "plain.e2e.ts"), `import { test } from "omniqa/test";\ntest("no tier", async () => { console.log("ran no tier"); });\n`);
    await writeFile(join(dir, "tests", "dev", "e2e", "shop.e2e.ts"), `import { test } from "omniqa/test";
test("dev only", { tag: ["@cart"] }, async () => { console.log("ran dev only"); });
test("changes data on dev", async ({ api }) => {
  await api.post("/api/orders", { data: { item: 1 } });
});
`);
    await writeFile(join(dir, "tests", "prod", "e2e", "shop.e2e.ts"), `import { test } from "omniqa/test";
import { apiLogIn } from "../api/_auth.ts";
test("reads and signs in", async ({ api }) => {
  await api.get("/api/items");
  await apiLogIn(api);
});
test("changes data", async ({ api }) => {
  await api.post("/api/orders", { data: { item: 1 } });
});
test("changes data by fetch", async ({ api }) => {
  await api.fetch("/api/orders/1", { method: "DELETE" });
});
`);
    const live = await runCli(["test", "--env", "live", "--reporter=list"], dir);
    assert.equal(live.code, 1, live.stdout + live.stderr);
    assert.doesNotMatch(live.stdout, /dev only|changes data on dev/, "the dev folder is no part of a run on production: not run, and not listed as skipped");
    assert.match(live.stdout, /^\nTests  desktop on live \(production tier\)\n/, "a production-tier environment is named as one in the heading");
    assert.ok(live.stdout.includes("ran no tier"), `a file outside both tier folders runs on every environment: ${live.stdout}`);
    assert.match(live.stdout, /\n {4}✓ {2}reads and signs in +[\d.]+s\n/);
    assert.ok(flat(live.stdout).includes(`Failed prod/e2e/shop.e2e.ts › changes data Error: api: POST /api/orders would change environment "live", which is read-only (mutations: false in product.yaml) prod/e2e/shop.e2e.ts › changes data by fetch Error: api: DELETE /api/orders/1 would change environment "live", which is read-only (mutations: false in product.yaml)`), live.stdout);
    assert.deepEqual(asked.filter((line) => line.includes("/api/")), ["GET /api/items", "POST /api/login"], "what reads and the sign-in left; nothing that changes data did");
    // On the dev tier the dev folder runs, and a request that changes data leaves; the prod folder is no part of it.
    asked.length = 0;
    const staging = await runCli(["test", "--reporter=list"], dir);
    assert.equal(staging.code, 0, staging.stdout + staging.stderr);
    assert.match(staging.stdout, /^\nTests  desktop on staging\n/, "no word and no --env: the first dev-tier environment");
    for (const ran of ["ran dev only", "ran no tier"]) assert.ok(staging.stdout.includes(ran), staging.stdout);
    assert.doesNotMatch(staging.stdout, /reads and signs in|changes data\n/);
    assert.deepEqual(asked.filter((line) => line.includes("/api/")), ["POST /api/orders"]);
    // The environment of a run: --env, the tier word, the folder of the files named, then the default.
    const on = async (...args: string[]): Promise<string | undefined> => /^\nTests  desktop on (\w+)/.exec((await runCli(["test", "--reporter=list", "--grep", "reads and signs in|dev only|no tier", ...args], dir)).stdout)?.[1];
    assert.deepEqual([await on("prod"), await on("dev"), await on("--tier", "prod"), await on("tests/prod/e2e/shop.e2e.ts"), await on("tests/dev/e2e/shop.e2e.ts"), await on("tests/plain.e2e.ts")], ["live", "staging", "live", "live", "staging", "staging"]);
    assert.deepEqual((await runCli(["test", "--list", "prod", "@cart"], dir)).stdout.split("\n").filter((l) => l.startsWith("[desktop]")), [], "a tag of the dev folder's tests names nothing on prod");
    assert.deepEqual((await runCli(["test", "--list", "dev", "@cart"], dir)).stdout.split("\n").filter((l) => l.startsWith("[desktop]")), ["[desktop] › dev/e2e/shop.e2e.ts › dev only"]);
    const clash = await runCli(["test", "prod", "--env", "staging"], dir);
    assert.deepEqual([clash.code, clash.stderr], [1, "omniqa test: staging is a dev-tier environment: omniqa test dev --env staging, or omniqa test prod\n"]);
    const other = await runCli(["test", "--env", "staging", "tests/prod/e2e/shop.e2e.ts"], dir);
    assert.deepEqual([other.code, other.stderr], [1, "omniqa test: tests/prod/e2e/shop.e2e.ts is a prod test and this run is on the dev tier: omniqa test prod\n"]);
    const both = await runCli(["test", "tests/prod", "tests/dev"], dir);
    assert.deepEqual([both.code, both.stderr], [1, "omniqa test: tests/prod is a prod test and this run is on the dev tier: omniqa test prod\n"], "files of both tiers name no one environment: the default's, which refuses the other tier's");
  } finally {
    product.close();
  }
});

test("--grep narrows by title and tag, --list prints the titles and runs nothing, an unknown project and a refused flag fail at once, and a file that fails to load is a failure of its own", async () => {
  const dir = await plainProject();
  const grep = await runCli(["test", "--grep", "@smoke"], dir);
  assert.equal(grep.code, 0, grep.stdout + grep.stderr);
  assert.match(grep.stdout, /\n  Tests {8}1 passed\n/);
  assert.doesNotMatch(grep.stdout, /✓ {2}passes/);
  const loud = await runCli(["test", "--grep", "NESTED"], dir);
  assert.match(loud.stdout, /\n  Tests {8}1 passed\n/, "a bare pattern matches case-insensitively, as Playwright's did");
  const block = await runCli(["test", "--grep", "@tagged"], dir);
  assert.match(block.stdout, /✓ {2}tagged › inside[\s\S]*\n  Tests {8}1 passed\n/, "a describe block's tag reaches its tests");
  const list = await runCli(["test", "--list"], dir);
  assert.equal(list.code, 0, list.stdout + list.stderr);
  assert.match(list.stdout, /^\[desktop\] › plain\.e2e\.ts › passes$/m);
  assert.match(list.stdout, /^\[desktop\] › plain\.e2e\.ts › group › nested$/m);
  assert.match(list.stdout, /^Total: 8 tests in 1 file$/m);
  assert.doesNotMatch(list.stdout, /hello from the test/);
  assert.ok(!existsSync(join(dir, "test-results", "omniqa-run.json")), "--list leaves no report, so no run is recorded");
  const nope = await runCli(["test", "--project", "nope"], dir);
  assert.equal(nope.code, 1);
  assert.match(nope.stderr, /unknown project "nope"; omniqa\.config\.ts has desktop/);
  const ui = await runCli(["test", "--ui"], dir);
  assert.equal(ui.code, 1);
  assert.match(ui.stderr, /--ui is not supported/);
  await writeFile(join(dir, "tests", "broken.e2e.ts"), 'throw new Error("load failure");\n');
  const broken = await runCli(["test", "tests/broken.e2e.ts"], dir);
  assert.equal(broken.code, 1);
  assert.match(broken.stdout, /\n  broken\.e2e\.ts\n {4}✘ {2}\(load\) +[\d.]+s\n {9}Error: load failure\n/, "the load error itself");
  const loadReport = JSON.parse(await readFile(join(dir, "test-results", "omniqa-run.json"), "utf8")) as { suites: { specs: { title: string; tests: { results: { error?: { message: string } }[] }[] }[] }[] };
  assert.match(loadReport.suites[0]!.specs.find((s) => s.title === "(load)")!.tests[0]!.results[0]!.error!.message, /^Error: load failure$/);
  await writeFile(join(dir, "tests", "crash.e2e.ts"), 'import { test } from "omniqa/test";\n\ntest("a", async () => {});\n\ntest("b", async () => {\n  setTimeout(() => process.exit(3), 300);\n  await new Promise((resolve) => setTimeout(resolve, 5000));\n});\n');
  const crash = await runCli(["test", "tests/crash.e2e.ts"], dir);
  assert.equal(crash.code, 1);
  assert.match(crash.stdout, /\n  crash\.e2e\.ts\n {4}✓ {2}a +[\d.]+s\n {4}✘ {2}\(crashed\) +[\d.]+s\n/, "a process that died mid-file is a failure of its own, not a silent pass, and stays under its file");
  await writeFile(join(dir, "tests", "x.e2e.ts"), 'import { test } from "omniqa/test";\n\ntest("one fails", async () => {\n  throw new Error("first");\n});\n\ntest("two sleeps", async () => {\n  await new Promise((resolve) => setTimeout(resolve, 3000));\n});\n');
  const stopped = await runCli(["test", "-x", "tests/x.e2e.ts"], dir);
  assert.equal(stopped.code, 1);
  assert.match(stopped.stdout, /\n  Failed {7}x\.e2e\.ts › one fails\n[^]*\n  Tests {8}0 passed · 1 failed\n/, "-x stops at the first failure");
  assert.doesNotMatch(stopped.stdout, /two sleeps|\(load\)|\(crashed\)/, "the test the stop cut short is neither a failure nor a load error");
});

test("--group runs the tests of one group, which is a test's first tag (a describe's come first, a device's mark is none) or untagged; --groups lists the groups with their tests and runs nothing; a group no test is in fails the run unless --pass-with-no-tests, and a file that does not load fails the list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runner-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes", "--name", "Groups", "--url", "http://127.0.0.1:9"], dir)).code, 0);
  await writeFile(join(dir, "tests", "a.e2e.ts"), [
    'import { test } from "omniqa/test";',
    'test("a-1: signs in", { tag: ["@auth", "@paywall"] }, async () => {});',
    'test("a-2: pays", { tag: ["@paywall"] }, async () => {});',
    'test("a-3: reads", { tag: ["*desktop", "@auth"] }, async () => {});',
    'test("a-4: plain", async () => {});',
    "",
  ].join("\n"));
  await writeFile(join(dir, "tests", "b.e2e.ts"), 'import { test } from "omniqa/test";\nconsole.log("b loads");\ntest.describe("checkout", { tag: "@paywall" }, () => {\n  test("b-1: buys", { tag: ["@auth"] }, async () => {});\n});\n');
  const listed = async (...flags: string[]): Promise<string[]> => [...(await runCli(["test", "--list", ...flags], dir)).stdout.matchAll(/› ([ab]-\d): /g)].map((m) => m[1] as string).toSorted();
  assert.deepEqual(await listed("--group", "@auth"), ["a-1", "a-3"], "the first tag, whatever stands before it that is a device's mark");
  assert.deepEqual(await listed("--group", "@paywall"), ["a-2", "b-1"], "a test in a describe block is of the block's group");
  assert.deepEqual(await listed("--group", "untagged"), ["a-4"]);
  assert.deepEqual(await listed("@paywall"), ["a-1", "a-2", "b-1"], "a tag word still takes every test that carries the tag");
  const groups = await runCli(["test", "--groups"], dir);
  assert.deepEqual([groups.code, groups.stdout], [0, "@auth      2 tests\n@paywall   2 tests\nuntagged   1 test\n"], groups.stderr);
  assert.ok(!existsSync(join(dir, "test-results", "omniqa-run.json")), "nothing ran: no report, so no run is recorded");
  const run = await runCli(["test", "--group", "@auth"], dir);
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /\n  Tests {8}2 passed\n/);
  const none = await runCli(["test", "--group", "@nope"], dir);
  assert.deepEqual([none.code, none.stderr.split("\n").filter((l) => l.includes("no test ran"))], [1, ["omniqa test: no test ran: no test of the 2 files matches --group @nope (a file or a pattern that was named and matched nothing fails the run; --pass-with-no-tests lets it pass)"]]);
  assert.equal((await runCli(["test", "--group", "@nope", "--pass-with-no-tests"], dir)).code, 0);
  await writeFile(join(dir, "tests", "broken.e2e.ts"), 'throw new Error("load failure");\n');
  const broken = await runCli(["test", "--groups"], dir);
  assert.equal(broken.code, 1, "a file whose tests cannot be read is in no group: the list fails, and no job is started from it");
  assert.match(broken.stderr, /^omniqa test: broken\.e2e\.ts did not load, so its tests are in no group: Error: load failure$/m);
  assert.equal(broken.stdout, "", "no list that leaves a file's tests out");
});

test("the pull request the groups' jobs of one CI run share is named by the tier and the run: a GitLab pipeline's number, a GitHub Actions run's; outside CI there is none", () => {
  assert.deepEqual(runRequest({ GITLAB_CI: "true", CI_PIPELINE_ID: "5974" }, "dev"), { branch: "omniqa/heals-dev-e2e-5974", title: "test: heals of the dev e2e tests" });
  assert.deepEqual(runRequest({ GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "77" }, "prod"), { branch: "omniqa/heals-prod-e2e-77", title: "test: heals of the prod e2e tests" });
  assert.equal(runRequest({ CI: "true" }, "dev"), undefined);
  assert.equal(runRequest({ CI_PIPELINE_ID: "5974", GITHUB_RUN_ID: "77" }, "dev"), undefined, "a number without its host");
});

test("in CI --groups hands the list to the host, which starts a job for each group: a line of JSON for a GitHub matrix, the pipeline of the groups' jobs for a GitLab trigger; a run without a test has one group, since neither starts jobs from an empty list; a group's failed run names its page in one file by the group", async () => {
  // A group in a file's name and a job's: a planner's tag as it is; any other first tag, which a test written by hand may carry, by its words and a hash.
  assert.deepEqual(["@auth", "untagged", "@untagged", "Smoke test", ".hidden", "pages", "@A"].map(groupSlug), ["auth", "untagged", "untagged-b33d7d0d", "smoke-test-340128dd", "hidden-16924190", "pages-bfa062de", "a-4c677795"]);
  assert.deepEqual(["@auth", "@check-out", "untagged", "@Auth_2", "Smoke test", ".hidden", "pages", "@a b"].map(groupJobName), ["@auth", "@check-out", "untagged", "@Auth_2", "group smoke-test-340128dd", "group hidden-16924190", "group pages-bfa062de", "group a-b-ed71131f"], "a job's name is a key of the pipeline's file: one that starts with a dot is no job there, and pages is another job");
  assert.equal(
    groupsPipeline("dev", "qa/", ["@auth", 'a "$HOME" tag', "untagged"]),
    `# Written by omniqa test dev e2e --groups: a job for each group of the dev tier's e2e tests, each running what qa/.omniqa/ci/dev-e2e.yml says.
include:
  - local: "/qa/.omniqa/ci/dev-e2e.yml"

"@auth":
  extends: .e2e
  variables:
    OMNIQA_GROUP: "@auth"

"group a-home-tag-b0ec695f":
  extends: .e2e
  variables:
    OMNIQA_GROUP: "a \\"$$HOME\\" tag"

"untagged":
  extends: .e2e
  variables:
    OMNIQA_GROUP: "untagged"
`,
    "a group's name reaches its job as it is: GitLab would read a $ in a variable's value as another variable",
  );

  const dir = await mkdtemp(join(tmpdir(), "omniqa-runner-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes", "--name", "Groups", "--url", "http://127.0.0.1:9", "--prod-url", "http://127.0.0.1:9"], dir)).code, 0);
  await mkdir(join(dir, "tests", "dev", "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "e2e", "a.e2e.ts"), 'import { test } from "omniqa/test";\ntest("a-1: signs in", { tag: ["@auth"] }, async () => {});\ntest("a-2: pays", { tag: ["@cart", "@auth"] }, async () => {});\ntest("a-3: fails", async () => {\n  throw new Error("no");\n});\n');
  const output = join(dir, "github-output");
  // The job that lists has OmniQA without its browser: no test runs in it.
  const hub = await runCli(["test", "dev", "e2e", "--groups"], dir, { GITHUB_ACTIONS: "true", GITHUB_OUTPUT: output, OMNIQA_BROWSERS_PATH: join(dir, "no-browser") });
  assert.deepEqual([hub.code, hub.stdout], [0, "@auth      1 test\n@cart      1 test\nuntagged   1 test\n"], hub.stderr);
  assert.equal(await readFile(output, "utf8"), 'groups=[{"name":"@auth","slug":"auth"},{"name":"@cart","slug":"cart"},{"name":"untagged","slug":"untagged"}]\n', "what the matrix of the e2e job reads");
  assert.ok(!existsSync(join(dir, "test-results", "omniqa-dev-e2e-groups.yml")), "GitLab's file is a GitLab job's");
  const lab = await runCli(["test", "dev", "e2e", "--groups"], dir, { GITLAB_CI: "true", CI_PROJECT_DIR: dirname(dir) });
  assert.equal(lab.code, 0, lab.stdout + lab.stderr);
  assert.equal(await readFile(join(dir, "test-results", "omniqa-dev-e2e-groups.yml"), "utf8"), groupsPipeline("dev", `${basename(dir)}/`, ["@auth", "@cart", "untagged"]), "the pipeline the e2e job starts, with the project's folder in the repository in the path of the file it includes");
  // The prod tier has no test yet.
  await rm(output);
  const none = await runCli(["test", "prod", "e2e", "--groups"], dir, { GITHUB_ACTIONS: "true", GITHUB_OUTPUT: output, GITLAB_CI: "true", CI_PROJECT_DIR: dir });
  assert.deepEqual([none.code, none.stdout], [0, ""], none.stderr);
  assert.equal(await readFile(output, "utf8"), 'groups=[{"name":"untagged","slug":"untagged"}]\n');
  assert.equal(await readFile(join(dir, "test-results", "omniqa-prod-e2e-groups.yml"), "utf8"), groupsPipeline("prod", "", ["untagged"]));
  // A group's run that failed: the page in one file is the group's, as its job's artifacts are.
  const job = { GITLAB_CI: "true", CI_PROJECT_VISIBILITY: "private", CI_JOB_URL: "https://gitlab.example.com/acme/qa/-/jobs/9", CI_PROJECT_DIR: dir };
  const failed = await runCli(["test", "dev", "e2e", "--group", "untagged"], dir, job);
  assert.equal(failed.code, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /\nomniqa test: the report in one file: https:\/\/gitlab\.example\.com\/acme\/qa\/-\/jobs\/9\/artifacts\/file\/report\/omniqa-dev-e2e-untagged-report\.html\n$/);
  assert.deepEqual((await readdir(join(dir, "report"))).toSorted(), [".gitignore", "e2e.html", "index.html", "omniqa-dev-e2e-untagged-report.html"]);
});

test("a test that throws outside what it awaits fails with that error and the tests after it run; a file that leaves a timer running does not hold the run", async () => {
  const dir = await plainProject();
  await writeFile(join(dir, "tests", "stray.e2e.ts"), `import { test } from "omniqa/test";

setInterval(() => undefined, 1000);

test("throws later", async () => {
  setTimeout(() => {
    throw new Error("late throw");
  }, 50);
  await new Promise((resolve) => setTimeout(resolve, 2000));
});

test("rejects unheard", async () => {
  void Promise.reject(new Error("nobody awaits this"));
  await new Promise((resolve) => setTimeout(resolve, 2000));
});

test("the next one", async () => {});
`);
  const r = await runCli(["test", "tests/stray.e2e.ts"], dir);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\n {4}✘ {2}throws later +[\d.]+s\n {9}Error: late throw\n/, "the error itself, not a cancellation");
  assert.match(r.stdout, /\n {4}✘ {2}rejects unheard +[\d.]+s\n {9}Error: nobody awaits this\n/);
  assert.match(r.stdout, /\n {4}✓ {2}the next one +[\d.]+s\n/);
  assert.match(r.stdout, /\n  Tests {8}1 passed · 2 failed\n/);
});

/** A spec file that waits for the other's mark: the two pass only where they run at the same time. */
const meets = (own: string, other: string): string => `import { existsSync, writeFileSync } from "node:fs";
import { test } from "omniqa/test";

test("meets ${other}", async ({}, info) => {
  writeFileSync(new URL("../${own}.mark", import.meta.url), "");
  while (!existsSync(new URL("../${other}.mark", import.meta.url))) await new Promise((resolve) => setTimeout(resolve, 20));
  console.log("slot " + info.parallelIndex);
});
`;

test("as many files run side by side as there are workers, each in a slot of its own; a shard takes every n-th file; --max-failures ends the run at that many failed tests", async () => {
  const dir = await plainProject();
  await rm(join(dir, "tests", "plain.e2e.ts"));
  await writeFile(join(dir, "tests", "a.e2e.ts"), meets("a", "b"));
  await writeFile(join(dir, "tests", "b.e2e.ts"), meets("b", "a"));
  const both = await runCli(["test", "--workers=2", "--timeout=20000"], dir);
  assert.equal(both.code, 0, both.stdout + both.stderr);
  assert.deepEqual(both.stdout.match(/slot \d/g)?.toSorted(), ["slot 0", "slot 1"]);
  // The marks are there now: each file passes alone.
  const second = await runCli(["test", "--shard=2/2"], dir);
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /\n  b\.e2e\.ts\n[^]*\n  Tests {8}1 passed\n/);
  assert.doesNotMatch(second.stdout, /a\.e2e\.ts/);
  await mkdir(join(dir, "tests", "stop"));
  for (const name of ["one", "two", "three"]) await writeFile(join(dir, "tests", "stop", `${name === "three" ? "z" : name}.e2e.ts`), `import { test } from "omniqa/test";\n\ntest("${name} fails", async () => {\n  throw new Error("${name}");\n});\n`);
  const stopped = await runCli(["test", "--max-failures=2", "--workers=1", "tests/stop"], dir);
  assert.equal(stopped.code, 1);
  assert.match(stopped.stdout, /\n  Tests {8}0 passed · 2 failed\n/);
  assert.doesNotMatch(stopped.stdout, /three fails/, "the file after the limit never starts");
  const retried = await runCli(["test", "--max-failures=2", "--retries=1", "--workers=1", "tests/stop"], dir);
  assert.match(retried.stdout, /\n  Tests {8}0 passed · 2 failed\n/);
  assert.equal(retried.stdout.match(/ fails \(retry #1\)/g)?.length, 2, "a test counts once its retries are spent, not at its first failed attempt");
});

test("a failed test that had a page open has the page as it was left in the report; --screenshot off leaves the report without pictures; on a public repository's CI no report is written, and the summary says so", async () => {
  const dir = await plainProject();
  // Nothing listens where the project's environment is: the test fails on its first line, with a page open.
  await writeFile(join(dir, "tests", "plain.e2e.ts"), 'import { test } from "omniqa/test";\ntest("opens the shop", async ({ page }) => {\n  await page.goto("/");\n});\n');
  const r = await runCli(["test"], dir);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  Report {7}report\/index\.html\n$/);
  const pages = join(dir, "report");
  assert.deepEqual((await readdir(pages, { recursive: true })).toSorted(), [".gitignore", "e2e", "e2e.html", "e2e/01-opens-the-shop", "e2e/01-opens-the-shop/01.webp", "index.html"], "one frame: a picture, no animation; on this machine no page in one file");
  const still = await readFile(join(pages, "e2e", "01-opens-the-shop", "01.webp"));
  assert.equal(`${still.toString("latin1", 0, 4)} ${still.toString("latin1", 8, 12)}`, "RIFF WEBP", "drawn in the pinned Chrome, as a WebP");
  assert.match(await readFile(join(pages, "e2e.html"), "utf8"), /<img alt="[^"]+" src="e2e\/01-opens-the-shop\/01\.webp" loading="lazy">/);
  const off = await runCli(["test", "--screenshot", "off"], dir);
  assert.equal(off.code, 1, off.stdout + off.stderr);
  assert.deepEqual((await readdir(pages)).toSorted(), [".gitignore", "e2e.html", "index.html"], "the report is the last run's: the older pictures are gone");
  assert.match(await readFile(join(pages, "e2e.html"), "utf8"), /This attempt has no pictures: the run was started with --screenshot off, or the screen could not be read\./);
  // A public repository's job artifact is anyone's to download: no report there, on GitHub or on GitLab.
  const event = join(dir, "event.json");
  await writeFile(event, JSON.stringify({ repository: { private: false } }));
  for (const env of [{ GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: event }, { GITLAB_CI: "true", CI_PROJECT_VISIBILITY: "public" }]) {
    const open = await runCli(["test"], dir, env);
    assert.equal(open.code, 1, open.stdout + open.stderr);
    assert.ok(flat(open.stdout).includes("Report not written on a public repository's CI, where a job's artifact is anyone's to download"), open.stdout);
    assert.equal(existsSync(pages), false, "and the one of the run before is gone");
    assert.deepEqual((await readdir(join(dir, "test-results"))).filter((n) => n.startsWith(".film")), [], "nothing was filmed");
  }
  await writeFile(event, JSON.stringify({ repository: { private: true } }));
  const closed = await runCli(["test"], dir, { GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: event });
  assert.match(closed.stdout, /\n  Report {7}report\/index\.html\n/, "a private repository's run keeps its report");
  // In GitHub Actions the e2e page is also one file with its picture in it, named for the environment's tier and the kind.
  const one = await readFile(join(pages, "omniqa-dev-e2e-report.html"), "utf8");
  assert.match(one, /<img alt="[^"]+" src="data:image\/webp;base64,[\w+/=]+" loading="lazy">/);
});

test("in a GitLab job the report's page is also one file, and a failed run ends with its address among the job's artifacts; a run that passed on a retry, whose job keeps nothing, names no address", async () => {
  const dir = await plainProject();
  const job = { GITLAB_CI: "true", CI_PROJECT_VISIBILITY: "private", CI_JOB_URL: "https://gitlab.example.com/acme/qa/-/jobs/9", CI_PROJECT_DIR: dir };
  const wobbly = 'test("wobbly", async () => {\n  if (!existsSync(flag)) {\n    writeFileSync(flag, "");\n    throw new Error("first load");\n  }\n});\n';
  await writeFile(join(dir, "tests", "plain.e2e.ts"), `import { existsSync, writeFileSync } from "node:fs";\nimport { test } from "omniqa/test";\nconst flag = new URL("../wobbly.flag", import.meta.url);\n${wobbly}test("fails", async () => {\n  throw new Error("no");\n});\n`);
  const r = await runCli(["test", "--retries=1"], dir, job);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  Report {7}report\/index\.html\nomniqa test: the report in one file: https:\/\/gitlab\.example\.com\/acme\/qa\/-\/jobs\/9\/artifacts\/file\/report\/omniqa-dev-e2e-report\.html\n$/, "the run's last line: the page among the artifacts the failed job keeps");
  assert.deepEqual((await readdir(join(dir, "report"))).toSorted(), [".gitignore", "e2e.html", "index.html", "omniqa-dev-e2e-report.html"]);
  assert.match(await readFile(join(dir, "report", "omniqa-dev-e2e-report.html"), "utf8"), /<h2 class="part">Failed<span class="n">1<\/span><\/h2>[^]*<h2 class="part">Flaky<span class="n">1 · passed on a retry<\/span><\/h2>/);
  // The run passes: the report is written all the same, and the job, which keeps its files only when it failed, has no file at that address.
  await rm(join(dir, "wobbly.flag"));
  await writeFile(join(dir, "tests", "plain.e2e.ts"), `import { existsSync, writeFileSync } from "node:fs";\nimport { test } from "omniqa/test";\nconst flag = new URL("../wobbly.flag", import.meta.url);\n${wobbly}`);
  const flaky = await runCli(["test", "--retries=1"], dir, job);
  assert.equal(flaky.code, 0, flaky.stdout + flaky.stderr);
  assert.match(flaky.stdout, /\n  Report {7}report\/index\.html\n$/);
  assert.equal(existsSync(join(dir, "report", "omniqa-dev-e2e-report.html")), true);
  // On a machine of one's own nothing changes: the summary's row is the last line, and the folder has no page in one file.
  await rm(join(dir, "wobbly.flag"));
  const own = await runCli(["test"], dir);
  assert.equal(own.code, 1, own.stdout + own.stderr);
  assert.match(own.stdout, /\n  Report {7}report\/index\.html\n$/);
  assert.deepEqual((await readdir(join(dir, "report"))).toSorted(), [".gitignore", "e2e.html", "index.html"]);
});

test("a report/ folder of the project's own is left as it is: a run neither removes it nor writes its report into it, and the summary says so", async () => {
  const dir = await plainProject();
  await writeFile(join(dir, "tests", "plain.e2e.ts"), 'import { test } from "omniqa/test";\ntest("fails", async () => {\n  throw new Error("no");\n});\n');
  await mkdir(join(dir, "report"));
  await writeFile(join(dir, "report", "q3.pdf"), "theirs");
  const r = await runCli(["test"], dir);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  Report {7}not written: report\/ holds files that are not an OmniQA report \(move the folder away\)\n$/);
  assert.deepEqual(await readdir(join(dir, "report")), ["q3.pdf"]);
});

/** A spec file of one empty test, with the options given (`{ tag: [...] }, `). */
const spec = (title: string, options = ""): string => `import { test } from "omniqa/test";\n\ntest(${JSON.stringify(title)}, ${options}async () => {});\n`;

test("no tag says a kind or a tier: a pattern on @api, @e2e or @dev matches only a test that carries such a tag of its own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runner-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Kinds", "--url", "http://127.0.0.1:9"], dir);
  assert.equal(init.code, 0, init.stderr);
  for (const folder of ["dev/e2e", "dev/api"]) await mkdir(join(dir, "tests", folder), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "e2e", "a.e2e.ts"), spec("walks"));
  await writeFile(join(dir, "tests", "dev", "api", "b.api.ts"), spec("asks", '{ tag: ["@api"] }, '));
  const listed = async (...args: string[]): Promise<string[]> => (await runCli(["test", "--list", ...args], dir)).stdout.split("\n").filter((l) => l.startsWith("[desktop]")).toSorted();
  assert.deepEqual(await listed("--grep", "@e2e"), [], "the kind of a file is its suffix: omniqa test e2e");
  assert.deepEqual(await listed("--grep", "@dev"), []);
  assert.deepEqual(await listed("--grep", "@api"), ["[desktop] › dev/api/b.api.ts › asks"], "a tag a hand wrote is a tag like any other");
  assert.deepEqual(await listed("e2e"), ["[desktop] › dev/e2e/a.e2e.ts › walks"]);
});

test("a kind and a tag are words of the run, in any order, and the value of a flag is never one", () => {
  const flags = parseRunFlags(["@paywall", "tests/cart.e2e.ts", "api", "--grep", "e2e", "@auth"]);
  assert.deepEqual(flags.kinds, ["api"]);
  assert.deepEqual(flags.tags, ["@paywall", "@auth"]);
  assert.deepEqual(flags.files, ["tests/cart.e2e.ts"]);
  assert.equal(flags.grep, "e2e");
  assert.deepEqual(parseRunFlags(["./api"]).files, ["./api"], "a folder called like a word is written as a path");
  assert.deepEqual(parseRunFlags(["e2e", "e2e"]).kinds, ["e2e"]);
  assert.deepEqual(parseRunFlags(["sec"]), { ...parseRunFlags([]), files: ["sec"] }, "sec named a kind once: a word like any other now, a file or a pattern");
});

test("the kinds narrow the files of a run to any of them", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-kinds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const f of ["tests/cart.e2e.ts", "tests/api/orders.api.ts", "tests/api/users.api.ts"]) {
    await mkdir(dirname(join(dir, f)), { recursive: true });
    await writeFile(join(dir, f), "");
  }
  const found = (kinds: CaseType[], args: string[] = []) => discoverFiles(join(dir, "tests"), dir, args, { kinds }).map((f) => f.slice(dir.length + 1));
  assert.deepEqual(found(["api"]), ["tests/api/orders.api.ts", "tests/api/users.api.ts"]);
  assert.deepEqual(found(["e2e"]), ["tests/cart.e2e.ts"]);
  assert.equal(found(["e2e", "api"]).length, 3);
  assert.equal(found([]).length, 3);
  assert.deepEqual(found(["e2e"], ["tests/api"]), [], "a kind and a path both narrow");
});

test("a tag word runs the tests that carry the tag, a describe block's included; several tags any of them; a kind word the files of that kind; a word nothing matches is a run in which nothing ran", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runner-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Words", "--url", "http://127.0.0.1:9"], dir);
  assert.equal(init.code, 0, init.stderr);
  await mkdir(join(dir, "tests", "api"), { recursive: true });
  await writeFile(join(dir, "tests", "cart.e2e.ts"), `import { test } from "omniqa/test";\ntest("one", { tag: ["@paywall"] }, async () => {});\ntest("two", { tag: "@auth" }, async () => {});\ntest("three", async () => {});\ntest.describe("block", { tag: "@paywall" }, () => { test("four", async () => {}); });\ntest("five", { tag: ["@paywalls"] }, async () => {});\n`);
  await writeFile(join(dir, "tests", "api", "orders.api.ts"), spec("asks", '{ tag: ["@auth"] }, '));
  const listed = async (...args: string[]): Promise<string[]> => (await runCli(["test", "--list", ...args], dir)).stdout.split("\n").filter((l) => l.startsWith("[desktop]")).map((l) => l.split(" › ").slice(1).join(" › ")).toSorted();
  assert.deepEqual(await listed("@paywall"), ["cart.e2e.ts › block › four", "cart.e2e.ts › one"], "the tag letter for letter: @paywalls is another");
  assert.deepEqual(await listed("@paywall", "@auth"), ["api/orders.api.ts › asks", "cart.e2e.ts › block › four", "cart.e2e.ts › one", "cart.e2e.ts › two"]);
  assert.deepEqual(await listed("@auth", "api"), ["api/orders.api.ts › asks"], "a kind and a tag both narrow");
  assert.deepEqual(await listed("e2e", "api", "@auth"), ["api/orders.api.ts › asks", "cart.e2e.ts › two"]);
  assert.deepEqual(await listed("api"), ["api/orders.api.ts › asks"]);
  const none = await runCli(["test", "@paywal"], dir);
  assert.equal(none.code, 1, none.stdout + none.stderr);
  assert.match(none.stderr, /omniqa test: no test ran: no test of the 2 files matches @paywal \(a file or a pattern that was named and matched nothing fails the run; --pass-with-no-tests lets it pass\)/);
  // sec named the security tests once: the job of an older project that still says it runs nothing, and fails.
  const noKind = await runCli(["test", "sec"], dir);
  assert.equal(noKind.code, 1, noKind.stdout + noKind.stderr);
  assert.match(noKind.stderr, /omniqa test: no test ran: no test file matches sec /);
  assert.equal((await runCli(["test", "sec", "--pass-with-no-tests"], dir)).code, 0);
});

test("a device's mark says where a test runs: one marked *mobile is the mobile project's alone, one with both marks runs on both, one without a mark on every project, and a block's mark reaches its tests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runner-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Marks", "--url", "http://127.0.0.1:9"], dir);
  assert.equal(init.code, 0, init.stderr);
  const config = join(dir, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace(/^    \{ name: "desktop" \},\n/m, '    { name: "desktop" },\n    { name: "mobile", device: "iPhone 17" },\n'));
  await mkdir(join(dir, "tests"), { recursive: true });
  await writeFile(join(dir, "tests", "menu.e2e.ts"), `import { test } from "omniqa/test";\ntest("header", { tag: ["@menu", "*desktop"] }, async () => {});\ntest("burger", { tag: ["@menu", "*mobile"] }, async () => {});\ntest("both", { tag: ["*desktop", "*mobile"] }, async () => {});\ntest("unmarked", { tag: "@menu" }, async () => {});\ntest.describe("phone", { tag: "*mobile" }, () => { test("swipes", async () => {}); });\n`);
  const listed = async (...args: string[]): Promise<string[]> => (await runCli(["test", "--list", ...args], dir)).stdout.split("\n").filter((l) => l.startsWith("[")).map((l) => l.replace("menu.e2e.ts › ", "")).toSorted();
  assert.deepEqual(await listed(), ["[desktop] › both", "[desktop] › header", "[desktop] › unmarked", "[mobile] › both", "[mobile] › burger", "[mobile] › phone › swipes", "[mobile] › unmarked"]);
  assert.deepEqual(await listed("--project", "mobile", "@menu"), ["[mobile] › burger", "[mobile] › unmarked"], "a tag word and a mark both narrow");
});

test("an API test has no device: where the config has two projects its file runs once a run, with the first of the run's projects, whatever mark a hand gave one of its tests, and an e2e file runs on each", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runner-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Once", "--url", "http://127.0.0.1:9"], dir);
  assert.equal(init.code, 0, init.stderr);
  const config = join(dir, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace(/^    \{ name: "desktop" \},\n/m, '    { name: "desktop" },\n    { name: "mobile", device: "iPhone 17" },\n'));
  await mkdir(join(dir, "tests"), { recursive: true });
  await writeFile(join(dir, "tests", "items.api.ts"), `import { test } from "omniqa/test";\ntest("lists the items", async () => {});\ntest("counts the items", { tag: "*mobile" }, async () => {});\n`);
  await writeFile(join(dir, "tests", "menu.e2e.ts"), `import { test } from "omniqa/test";\ntest("opens the menu", async () => {});\n`);
  const listed = async (...args: string[]): Promise<string[]> => (await runCli(["test", "--list", ...args], dir)).stdout.split("\n").filter((l) => l.startsWith("[")).toSorted();
  assert.deepEqual(await listed(), ["[desktop] › items.api.ts › counts the items", "[desktop] › items.api.ts › lists the items", "[desktop] › menu.e2e.ts › opens the menu", "[mobile] › menu.e2e.ts › opens the menu"]);
  assert.deepEqual(await listed("--project", "mobile"), ["[mobile] › items.api.ts › counts the items", "[mobile] › items.api.ts › lists the items", "[mobile] › menu.e2e.ts › opens the menu"], "a run of the phone alone has the API tests too");
  assert.deepEqual(await listed("api"), ["[desktop] › items.api.ts › counts the items", "[desktop] › items.api.ts › lists the items"]);
  const run = await runCli(["test"], dir);
  assert.equal(run.code, 0, run.stdout + run.stderr);
  const report = JSON.parse(await readFile(join(dir, "test-results", "omniqa-run.json"), "utf8")) as { suites: { specs: { title: string; tests: { projectName: string; status: string }[] }[] }[] };
  assert.deepEqual(report.suites.flatMap((suite) => suite.specs.map((one) => `${one.title}: ${one.tests.map((t) => `${t.projectName} ${t.status}`).join(", ")}`)).toSorted(), ["counts the items: desktop expected", "lists the items: desktop expected", "opens the menu: desktop expected, mobile expected"]);
});

test("a run on a tier walks its folder and the files outside both, and never the other tier's", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-tiers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const f of ["tests/dev/e2e/cart.e2e.ts", "tests/prod/e2e/landing.e2e.ts", "tests/prod/api/orders.api.ts", "tests/smoke.e2e.ts"]) {
    await mkdir(dirname(join(dir, f)), { recursive: true });
    await writeFile(join(dir, f), "");
  }
  const found = (tier: "dev" | "prod" | undefined, args: string[] = [], kinds: CaseType[] = []) => discoverFiles(join(dir, "tests"), dir, args, { ...(tier === undefined ? {} : { tier }), kinds }).map((f) => f.slice(dir.length + 1));
  assert.deepEqual(found("dev"), ["tests/dev/e2e/cart.e2e.ts", "tests/smoke.e2e.ts"]);
  assert.deepEqual(found("prod"), ["tests/prod/api/orders.api.ts", "tests/prod/e2e/landing.e2e.ts", "tests/smoke.e2e.ts"]);
  assert.deepEqual(found("prod", [], ["api"]), ["tests/prod/api/orders.api.ts"]);
  assert.deepEqual(found("prod", ["landing"]), ["tests/prod/e2e/landing.e2e.ts"], "a pattern narrows within the tier");
  assert.deepEqual(found("dev", ["landing"]), []);
  assert.equal(found(undefined).length, 4, "no tier, as a caller that only looks for files asks: every folder");
  assert.throws(() => found("dev", ["tests/prod/e2e/landing.e2e.ts"]), /^Error: tests\/prod\/e2e\/landing\.e2e\.ts is a prod test and this run is on the dev tier: omniqa test prod$/);
  assert.throws(() => found("dev", ["tests/prod"]), /tests\/prod is a prod test/);
  assert.deepEqual(found("dev", ["tests"]), ["tests/dev/e2e/cart.e2e.ts", "tests/smoke.e2e.ts"], "the folder over both is no tier's");
});

test("a run stops on a file outside the tier folders that carries the tags of the layout before: its folder says where a test runs now", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runner-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Before", "--url", "http://127.0.0.1:9"], dir);
  assert.equal(init.code, 0, init.stderr);
  await mkdir(join(dir, "tests", "dev", "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "cart.e2e.ts"), spec("cart-1: A guest adds a widget", '{ tag: ["@dev", "@e2e"] }, '));
  await writeFile(join(dir, "tests", "dev", "e2e", "cart.e2e.ts"), spec("cart-2: fine", '{ tag: ["@dev"] }, '));
  const one = await runCli(["test"], dir);
  assert.deepEqual([one.code, one.stderr], [1, "omniqa test: tests/cart.e2e.ts carries @dev or @production, the tags that said where a test ran in earlier versions of OmniQA. Its folder says it now (tests/dev, tests/prod): set the project up again with omniqa init, or move this file and take those tags out.\n"]);
  assert.doesNotMatch(one.stdout, /cart-2/, "nothing ran");
  await writeFile(join(dir, "tests", "landing.e2e.ts"), spec("landing-1: A guest opens the pricing page", '{ tag: ["@production", "@e2e"] }, '));
  assert.match((await runCli(["test", "--list"], dir)).stderr, /^omniqa test: tests\/cart\.e2e\.ts and 1 more file carry @dev or @production, [^\n]*or move these files and take those tags out\.\n$/);
  // A run that names what is in a tier's folder has none of those files to take.
  assert.deepEqual((await runCli(["test", "--list", "tests/dev"], dir)).stdout.split("\n").filter((l) => l.startsWith("[desktop]")), ["[desktop] › dev/e2e/cart.e2e.ts › cart-2: fine"], "inside a tier's folder @dev is a tag like any other");
});
