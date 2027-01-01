import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { buildPlan, readPlan, readState, writePlan } from "@omniqa/core";
import { annotations, dotenv, environmentTier, healLines, healedTests, parseTestArgs, runBody, runEnv, runLines, runReport, summarizeRun, writtenByHand } from "../src/commands/test.ts";
import { persistTitle } from "../src/commands/write.ts";
import { linkOmniqa, runCli } from "./helpers.ts";

const version = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

test("--version prints the package version", async () => {
  const r = await runCli(["--version"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), version);
});

test("--help prints usage and exits 0", async () => {
  const r = await runCli(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /omniqa <command>/);
});

test("no command prints usage and exits 1", async () => {
  const r = await runCli([]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /omniqa <command>/);
});

test("unknown command exits 1 and names it", async () => {
  const r = await runCli(["bogus"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Unknown command "bogus"/);
});

test("every command answers --help with its own usage, exit 0, and does nothing else: omniqa test and omniqa index too", async () => {
  // A folder with a knowledge base and no index: a command that took --help for nothing would rebuild it, or run.
  const dir = await mkdtemp(join(tmpdir(), "omniqa-help-"));
  await mkdir(join(dir, ".omniqa", "knowledge"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "notes.md"), "# Notes\n\nA line.\n");
  const runs = ["init", "add", "plan", "knowledge", "write", "test", "ingest", "crawl", "generate", "index", "status", "coverage", "scheme", "install", "doctor", "migrate", "ask", "chat", "sync", "serve", "mcp"].flatMap((command) => ["--help", "-h"].map((flag) => ({ command, flag })));
  // Six at a time: one after another, 42 starts of the CLI beside the rest of the suite took longer than a test may.
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let run = runs.shift(); run !== undefined; run = runs.shift()) {
        const { command, flag } = run;
        const r = await runCli([command, flag], dir);
        assert.equal(r.code, 0, `omniqa ${command} ${flag}: ${r.stdout}${r.stderr}`);
        assert.match(r.stdout, new RegExp(`^omniqa ${command}\\b`), `omniqa ${command} ${flag}`);
        assert.equal(r.stderr, "", `omniqa ${command} ${flag}`);
      }
    }),
  );
  assert.equal(existsSync(join(dir, ".omniqa", "index.sqlite")), false, "omniqa index --help indexed nothing");
  assert.equal(existsSync(join(dir, "test-results")), false, "omniqa test --help ran nothing");
  // What omniqa test's own help names: its flags, then the runner's.
  const help = (await runCli(["test", "--help"], dir)).stdout;
  for (const flag of ["--env", "--tier", "--heal", "--allow-explore", "--rerecord", "--replay", "--no-replay", "--max-calls", "--persist", "--no-persist", "--scheduled", "--project", "--grep", "--grep-invert", "--workers", "--retries", "--repeat-each", "--timeout", "--reporter", "--shard", "--max-failures", "-x", "--screenshot", "--headed", "--debug", "--list"]) assert.ok(help.includes(flag), `omniqa test --help names ${flag}`);
  // omniqa index takes no argument: a mistyped flag is said, not ignored.
  const bogus = await runCli(["index", "--bogus"], dir);
  assert.deepEqual([bogus.code, bogus.stderr], [1, "omniqa index: takes no argument (--bogus); omniqa index --help\n"]);
});

test("every package asks for the Bun the install script checks for", async () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  const floor = async (file: string) => (JSON.parse(await readFile(join(root, file), "utf8")) as { engines?: { bun?: string } }).engines?.bun;
  for (const file of ["package.json", ...["browser", "core", "device", "github", "gitlab", "omniqa", "web"].map((name) => join("packages", name, "package.json"))]) assert.equal(await floor(file), ">=1.4.5", file);
  assert.match(await readFile(join(root, "install.sh"), "utf8"), /OmniQA needs Bun 1\.4\.5 or later/);
});

test("nothing of OmniQA goes to npm: every package is private and no script publishes one; changesets keeps the seven on one version with their changelogs, and tags none", async () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  for (const name of ["browser", "core", "device", "github", "gitlab", "omniqa", "web"]) {
    const file = join("packages", name, "package.json");
    const manifest = JSON.parse(await readFile(join(root, file), "utf8")) as { private?: boolean; publishConfig?: unknown };
    assert.deepEqual([manifest.private, manifest.publishConfig], [true, undefined], file);
  }
  assert.doesNotMatch(await readFile(join(root, "package.json"), "utf8"), /changeset publish/);
  // Without the setting changesets 3 leaves a private package out of a version bump, and a changeset that names one stays unread.
  const config = JSON.parse(await readFile(join(root, ".changeset", "config.json"), "utf8")) as { privatePackages?: unknown; fixed?: unknown };
  assert.deepEqual(config.privatePackages, { version: true, tag: false });
  // A release is a version of omniqa that has no tag yet: a changeset that names another package alone has to move omniqa's too.
  assert.deepEqual(config.fixed, [["omniqa", "@omniqa/*"]]);
});

test("the release job, which writes to this repository, runs no action of another publisher by a name that can move: each is named by its commit", async () => {
  const release = await readFile(join(import.meta.dirname, "..", "..", "..", ".github", "workflows", "release.yml"), "utf8");
  // A step's uses is its first line or, under an if, a line of its own.
  const used = [...release.matchAll(/^\s*(?:- )?uses: (\S+)@(\S+)/gm)].map((m) => [m[1] as string, m[2] as string]);
  assert.ok(used.length >= 4, release);
  // GitHub's own actions come with the runner's publisher; a tag or a branch of anybody else's is whatever its owner last pushed.
  for (const [action, ref] of used.filter(([name]) => !(name as string).startsWith("actions/"))) assert.match(ref as string, /^[0-9a-f]{40}$/, `${action}@${ref}`);
});

test("a flag a command would read and do nothing with is refused, with why: knowledge review with a flag of the build", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-idle-flags-"));
  const refused = async (...args: string[]) => {
    const r = await runCli(args, dir);
    return [r.code, r.stdout, r.stderr];
  };
  for (const flag of [["--budget", "5"], ["--skip-crawl"], ["--skip-static"], ["--env", "staging"]]) {
    assert.deepEqual(await refused("knowledge", "review", ...flag), [1, "", `omniqa knowledge review: ${flag[0]} is a flag of the build; the review is the reviewer once more on the scheme as it is, and takes none\n`]);
  }
});

test("the security commands are gone: what a CI job of an older project still calls is refused by name, and nothing runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-gone-"));
  for (const args of [["security", "--env", "prod"], ["remove", "sec-scan"]]) {
    const r = await runCli(args, dir);
    assert.equal(r.code, 1, args.join(" "));
    assert.ok(r.stderr.startsWith(`Unknown command "${args[0]}"\n\nomniqa <command> [options]\n`), r.stderr);
  }
  // A flag of the scan is no flag of a test run: said before a test starts.
  const scan = await runCli(["test", "--no-scan"], dir);
  assert.equal(scan.code, 1);
  assert.match(scan.stderr, /^omniqa test: unknown flag --no-scan; /);
});

test("a state.json that is not JSON is one line that names the file and what to do, from every command: omniqa test ended on a stack trace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  assert.equal((await runCli(["init", "--yes", "--url", "http://127.0.0.1:9"], dir)).code, 0);
  await writeFile(join(dir, ".omniqa", "state.json"), '{"version": 1, "onboard');
  const line = /^omniqa (status|test): \.omniqa\/state\.json is not JSON \(.*Unterminated string.*\): a write of it was cut short, or it was edited by hand\. Take the last good one from git \(git checkout -- \.omniqa\/state\.json\), or remove the file: OmniQA then starts from what the project's other files say\.$/m;
  for (const command of ["status", "test"]) {
    const r = await runCli([command], dir);
    assert.equal(r.code, 1, command);
    assert.match(r.stderr, line, command);
    assert.doesNotMatch(r.stdout + r.stderr, /\n {4}at /, `${command}: no stack`);
  }
});

test("omniqa write --case with an id the plan does not have says so and exits 1: it printed 'written 0' and exited 0", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  assert.equal((await runCli(["init", "--yes", "--url", "http://127.0.0.1:9"], dir)).code, 0);
  await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md"], routes: ["/"] }] }] }, { product: "Shop", date: "2026-11-18" }));
  const r = await runCli(["write", "--dry-run", "--case", "nope"], dir);
  assert.deepEqual([r.code, r.stdout, r.stderr], [1, "", "omniqa write: no case nope in the plan (omniqa plan review shows the ids)\n"]);
  assert.equal((await runCli(["write", "--dry-run", "--case", "shop-1"], dir)).code, 0);
});

test("the tier and --grep both narrow a run: a test must be in the tier's folder and match the pattern, in either order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes", "--url", "http://127.0.0.1:9", "--prod-url", "http://127.0.0.1:9/live"], dir)).code, 0);
  for (const tier of ["dev", "prod"]) await mkdir(join(dir, "tests", tier, "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "e2e", "a.e2e.ts"), 'import { test } from "omniqa/test";\ntest("a-1: one", async () => {});\ntest("a-2: two", async () => {});\n');
  await writeFile(join(dir, "tests", "prod", "e2e", "a.e2e.ts"), 'import { test } from "omniqa/test";\ntest("a-3: live", async () => {});\n');
  const listed = async (...flags: string[]): Promise<string[]> => [...(await runCli(["test", "--list", ...flags], dir)).stdout.matchAll(/› (a-\d): /g)].map((m) => m[1] as string);
  assert.deepEqual(await listed("--tier", "dev"), ["a-1", "a-2"]);
  assert.deepEqual(await listed("dev", "--grep", "a-1|a-3"), ["a-1"]);
  assert.deepEqual(await listed("--grep", "a-1|a-3", "dev"), ["a-1"], "in either order");
  assert.deepEqual(await listed("--grep", "a-1|a-3"), ["a-1"], "no tier named: the default environment's, a dev one");
  assert.deepEqual(await listed("prod", "--grep", "a-1|a-3"), ["a-3"]);
});

test("a run in which no test ran says so, and why: no test file, a pattern nothing matches, test.only( somewhere; a file or a pattern that was named and matched nothing fails the run unless --pass-with-no-tests says that is fine; a test.only( in a comment is none", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes", "--url", "http://127.0.0.1:9"], dir)).code, 0);
  const none = await runCli(["test"], dir);
  assert.deepEqual([none.code, none.stderr.split("\n").filter((l) => l.includes("no test ran"))], [0, ["omniqa test: no test ran: there is no test file under tests/ yet (omniqa write writes the planned cases)"]]);
  // A comment that names test.only( is no test marked so: every test of the run still runs.
  await writeFile(join(dir, "tests", "a.e2e.ts"), 'import { test } from "omniqa/test";\n// test.only("a-0: once", async () => {});\n/* test.only( */\ntest("a-1: one", async () => {});\ntest("a-2: two", async () => {});\n');
  await writeFile(join(dir, "tests", "b.e2e.ts"), 'import { test } from "omniqa/test";\ntest("b-1: one", async () => {});\n');
  const all = await runCli(["test"], dir);
  assert.match(all.stdout, /\n  Tests {8}3 passed\n/, all.stdout + all.stderr);
  assert.doesNotMatch(all.stderr, /test\.only|no test ran/);
  // A pattern nothing matches (a typo), and a file that is not there: somebody named them, so a run of nothing is no pass.
  const FAILS = " (a file or a pattern that was named and matched nothing fails the run; --pass-with-no-tests lets it pass)";
  const typo = await runCli(["test", "--grep", "a-9"], dir);
  assert.deepEqual([typo.code, typo.stderr.split("\n").filter((l) => l.includes("no test ran"))], [1, [`omniqa test: no test ran: no test of the 2 files matches --grep a-9${FAILS}`]]);
  const missing = await runCli(["test", "tests/nope.e2e.ts"], dir);
  assert.deepEqual([missing.code, missing.stderr.split("\n").filter((l) => l.includes("no test ran"))], [1, [`omniqa test: no test ran: no test file matches tests/nope.e2e.ts${FAILS}`]]);
  const left = await runCli(["test", "--grep-invert", "a-|b-"], dir);
  assert.deepEqual([left.code, left.stderr.split("\n").filter((l) => l.includes("no test ran"))], [1, [`omniqa test: no test ran: no test of the 2 files matches --grep-invert a-|b-${FAILS}`]]);
  // What a CI job says, whose tier may have no test yet: no test is fine.
  const fine = await runCli(["test", "--grep", "a-9", "--pass-with-no-tests"], dir);
  assert.deepEqual([fine.code, fine.stderr.split("\n").filter((l) => l.includes("no test ran"))], [0, ["omniqa test: no test ran: no test of the 2 files matches --grep a-9"]]);
  // test.only( for real: the run says which file holds it, since every other test is left out.
  await writeFile(join(dir, "tests", "b.e2e.ts"), 'import { test } from "omniqa/test";\ntest.only("b-1: one", async () => {});\ntest("b-2: two", async () => {});\n');
  const only = await runCli(["test"], dir);
  assert.match(only.stderr, /^omniqa test: test\.only\( is in b\.e2e\.ts: only the tests marked so run, in every file$/m);
  assert.match(only.stdout, /\n  Tests {8}1 passed\n/, only.stdout + only.stderr);
});

test("what a writer's run persists is named by what it did: the cases it wrote, and the ones their owner accepted and it left out (a run of leave-outs alone persisted nothing)", () => {
  assert.equal(persistTitle(["shop-1", "shop-2"], []), "test: write 2 cases (shop-1, shop-2)");
  assert.equal(persistTitle([], ["access-4"]), "test: leave out 1 accepted case (access-4)");
  assert.equal(persistTitle(["access-1"], ["access-4", "access-5"]), "test: write 1 case (access-1); leave out 2 accepted cases (access-4, access-5)");
});

test("parseTestArgs picks the omniqa flags and passes the rest through", () => {
  assert.deepEqual(parseTestArgs(["--env", "prod", "--heal", "--allow-explore=prod", "--project", "mobile", "tests/x.e2e.ts"]), {
    env: "prod",
    heal: true,
    allowExplore: "prod",
    scheduled: false,
    visual: false,
    rest: ["--project=mobile", "tests/x.e2e.ts"],
  });
  // Playwright's --project is variadic: a file after a bare name would be read as another project name.
  assert.deepEqual(parseTestArgs(["--project=mobile", "--project", "desktop"]).rest, ["--project=mobile", "--project=desktop"]);
  assert.deepEqual(parseTestArgs([]), { heal: false, scheduled: false, visual: false, rest: [] });
  assert.deepEqual(parseTestArgs(["--persist", "--scheduled"]), { heal: false, persist: true, scheduled: true, visual: false, rest: [] });
  assert.equal(parseTestArgs(["--no-persist"]).persist, false);
  assert.throws(() => parseTestArgs(["--env"]), /--env needs a value/);
  assert.deepEqual(parseTestArgs(["--tier", "prod", "tests/x.e2e.ts"]), { heal: false, scheduled: false, visual: false, tier: "prod", rest: ["tests/x.e2e.ts"] }, "the tier picks the environment, whose folder the run takes: nothing of it is the runner's to read");
  assert.deepEqual(parseTestArgs(["--tier=dev"]).rest, []);
  assert.throws(() => parseTestArgs(["--tier", "staging"]), /--tier must be dev or prod/);
  assert.equal(parseTestArgs(["--replay"]).replay, true, "--replay: the cached mode for one run");
  assert.equal(parseTestArgs(["--no-replay", "tests/x.e2e.ts"]).replay, false, "--no-replay: agentic for one run");
  assert.deepEqual(parseTestArgs(["--no-replay", "tests/x.e2e.ts"]).rest, ["tests/x.e2e.ts"]);
  assert.equal(parseTestArgs([]).replay, undefined, "product.yaml decides");
  assert.equal(runEnv(tmpdir(), { heal: false, replay: true }).OMNIQA_REPLAY, "1");
  assert.equal(runEnv(tmpdir(), { heal: false, replay: false }).OMNIQA_REPLAY, "0");
  assert.equal(parseTestArgs(["--max-calls", "120", "tests/x.e2e.ts"]).maxCalls, 120);
  assert.equal(parseTestArgs(["--max-calls=0"]).maxCalls, 0, "0: nothing may call a model");
  assert.throws(() => parseTestArgs(["--max-calls", "lots"]), /--max-calls needs a whole number of model calls/);
});

test("omniqa test --env nope fails naming the environment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes"], dir)).code, 0);
  const r = await runCli(["test", "--env", "nope"], dir);
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /unknown environment "nope"/);
});

/** A case as a plan's draft has it. */
const planRow = (title: string) => ({ title, type: "e2e" as const, priority: "P0" as const, tier: "dev" as const, tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md"], routes: ["/"] });

test("a run in which the test of a case that needs a human passes, a test.fixme no more, marks the case written: its plan row with the test's file, the state's last outcome of it and a row of the run's summary; a test that failed or was skipped leaves its case as it is, and so does a run in CI", async () => {
  // Seen on a real product: two cases a person finished by hand passed on every run, and the plan and omniqa status went on saying that they needed a human.
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  const planFile = join(dir, "tests", "plan.md");
  await mkdir(join(dir, "tests"), { recursive: true });
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: ["A guest pays", "A guest saves", "A guest leaves", "A guest returns"].map(planRow) }] }, { product: "Shop", date: "2027-01-01" });
  const drafts = "tests/dev/e2e/drafts.e2e.ts";
  plan.suites[0]!.cases.forEach((c, i) => Object.assign(c, i < 3 ? { status: "needs-human", file: drafts } : {}));
  await writePlan(planFile, plan);
  const rows = async () => (await readPlan(planFile))!.suites[0]!.cases.map((c) => [c.id, c.status, c.file]);
  // How each test of the run ended, its devices taken together: the first passed, in the file a person moved it to.
  const outcomes = { "dev/e2e/shop.e2e.ts › shop-1: A guest pays": "passed", "dev/e2e/drafts.e2e.ts › shop-2: A guest saves": "failed", "dev/e2e/drafts.e2e.ts › shop-3: A guest leaves": "skipped", "dev/e2e/shop.e2e.ts › shop-4: A guest returns": "passed", "dev/e2e/shop.e2e.ts › admin-shop-2: An admin saves": "passed" } as const;
  assert.deepEqual([await writtenByHand(dir, "tests", outcomes, { CI: "true" }), await rows()], [[], [["shop-1", "needs-human", drafts], ["shop-2", "needs-human", drafts], ["shop-3", "needs-human", drafts], ["shop-4", "planned", undefined]]], "a job's checkout is gone with the job: nothing is marked there");
  assert.deepEqual(await writtenByHand(dir, "tests", outcomes, {}), ["shop-1"]);
  assert.deepEqual(await rows(), [["shop-1", "written", "tests/dev/e2e/shop.e2e.ts"], ["shop-2", "needs-human", drafts], ["shop-3", "needs-human", drafts], ["shop-4", "planned", undefined]]);
  const kept = (await readState(dir)).tests;
  assert.deepEqual([kept?.cases?.["shop-1"]?.status, kept?.cases?.["shop-1"]?.file, Object.keys(kept?.cases ?? {}), kept?.written, kept?.needsHuman], ["written", "tests/dev/e2e/shop.e2e.ts", ["shop-1"], 0, 0], "the case's last outcome; the writer's own counts are the writer's");
  // The next run has nothing to mark.
  assert.deepEqual(await writtenByHand(dir, "tests", outcomes, {}), []);
  const summary = summarizeRun({ stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0, duration: 1200 }, suites: [] }, { at: "2027-01-01T10:00:00.000Z", exitCode: 0 });
  assert.match(stripVTControlCharacters(runLines(summary, 120, undefined, ["shop-1", "shop-9"]).join("\n")), /\n  Written {6}shop-1: its test is no test\.fixme any more and passed, so the plan says written \(it said needs-human\)\n {15}shop-9: its test is [^\n]+\n/);
  assert.equal(runLines(summary, 100).some((line) => line.includes("Written")), false);
});

test("omniqa test --rerecord takes the numbers of the steps to record anew, as a failure says them, and the run's test processes are told", () => {
  assert.deepEqual(parseTestArgs(["tests/x.e2e.ts", "--rerecord", "15"]), { heal: false, scheduled: false, visual: false, rerecord: [15], rest: ["tests/x.e2e.ts"] });
  assert.deepEqual(parseTestArgs(["--rerecord=15,17", "tests/x.e2e.ts"]).rerecord, [15, 17]);
  for (const bad of ["0", "x", "1.5", "-2", "15,", "", "addToCart", "addToCart:0", ":2", "2:addToCart", "add to:2", "addToCart:2:3"]) assert.throws(() => parseTestArgs(["--rerecord", bad]), /^Error: --rerecord needs the number of a step as a failure says it, as in --rerecord 15 \(several: 15,17; a step of a steps function: finishWizard:2\)$/, bad);
  // A step of a steps function is named by its function and its number there.
  assert.deepEqual([parseTestArgs(["--rerecord", "finishWizard:2"]).rerecord, parseTestArgs(["--rerecord=15,finishWizard:2,$_a1:10"]).rerecord], [["finishWizard:2"], [15, "finishWizard:2", "$_a1:10"]]);
  assert.equal(runEnv(tmpdir(), { heal: false, rerecord: [15, "finishWizard:2"] }).OMNIQA_RERECORD, "15,finishWizard:2");
  assert.throws(() => parseTestArgs(["--rerecord"]), /--rerecord needs the number of a step/);
  assert.equal(runEnv(tmpdir(), { heal: false, rerecord: [15, 17] }).OMNIQA_RERECORD, "15,17");
  assert.equal(parseTestArgs(["tests/x.e2e.ts"]).rerecord, undefined);
});

test("omniqa test --allow-explore logs the override and --heal passes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes"], dir)).code, 0);
  const r = await runCli(["test", "--allow-explore", "staging", "--heal"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /exploration enabled on "staging" for this run/);
});

test("dotenv reads .env next to the project and ignores a missing file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  assert.deepEqual(dotenv(dir), {});
  await writeFile(join(dir, ".env"), '# keys\nOMNIQA_X=1\nQUOTED="a b"\n');
  assert.deepEqual({ ...dotenv(dir) }, { OMNIQA_X: "1", QUOTED: "a b" }, "spread as every caller does: parseEnv may return a null-prototype object");
});

test("omniqa test reads .env, with the real environment winning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes"], dir)).code, 0);
  await writeFile(join(dir, ".env"), "OMNIQA_ENV=nope\n");
  const r = await runCli(["test"], dir);
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /unknown environment "nope"/);
  const real = await runCli(["test", "--env", "staging"], dir);
  assert.equal(real.code, 0, real.stdout + real.stderr);
});

test("omniqa test refreshes tests/coverage.md and the README block after the run, so a pushed test edit updates them through CI", async () => {
  const dir = await project();
  assert.ok(!existsSync(join(dir, "tests", "coverage.md")));
  const r = await runCli(["test", "--env", "staging"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(await readFile(join(dir, "tests", "coverage.md"), "utf8"), /^# Coverage: [^\n]+\n\n- date: \d{4}-\d\d-\d\d\n- plan cases: 0\n- tests on disk: 0\n/);
  assert.match(await readFile(join(dir, "README.md"), "utf8"), /\n## Working here\n\n- No tests yet: /);
  assert.doesNotMatch(r.stdout, /coverage:/, "the summary stays as it was; the refresh is silent");
});

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes"], dir)).code, 0);
  return dir;
}

async function knowledgeFile(dir: string): Promise<void> {
  await mkdir(join(dir, ".omniqa", "knowledge"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "x.md"), "## A\n\nhello\n");
}

test("omniqa index needs a knowledge folder, then reports what it indexed", async () => {
  const dir = await project();
  const none = await runCli(["index"], dir);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /no \.omniqa\/knowledge/);
  await knowledgeFile(dir);
  const r = await runCli(["index"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /indexed 1 chunks from 1 files/);
  assert.ok(existsSync(join(dir, ".omniqa", "index.sqlite")));
});

test("omniqa ingest maps each repo and rebuilds the index", async () => {
  const dir = await project();
  const none = await runCli(["ingest"], dir);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /omniqa ingest/);
  const repo = await mkdtemp(join(tmpdir(), "omniqa-src-"));
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "package.json"), '{ "name": "shop", "dependencies": { "react": "19.3.0" } }');
  await writeFile(join(repo, "src", "routes.tsx"), "export const paths = ['/chips'];\n");
  await writeFile(join(repo, "README.md"), "# Shop\n\n## What it does\n\nSells chips.\n");
  await mkdir(join(repo, "docs"));
  await writeFile(join(repo, "docs", "guide.md"), "# Guide\n\nHow to buy chips.\n");
  const r = await runCli(["ingest", repo], dir);
  assert.equal(r.code, 0, r.stderr);
  const docsName = basename(repo).toLowerCase();
  assert.match(r.stdout, new RegExp(`ingested ${basename(repo)}: .*map\\.md \\(written, 4 files\\)\\ndocs ${docsName}: 2 files \\(2 written, 0 unchanged\\) → \\.omniqa/knowledge/docs/${docsName}/\\n`), "the README.md and the markdown under docs/ are read with the map");
  assert.match(r.stdout, /indexed \d+ chunks from 3 files/);
  assert.ok(existsSync(join(dir, ".omniqa", "knowledge", "repos", basename(repo), "map.md")));
  assert.match(await readFile(join(dir, ".omniqa", "knowledge", "docs", docsName, "readme.md"), "utf8"), /\n## What it does\n\nSells chips\.\n$/);
  assert.ok(existsSync(join(dir, ".omniqa", "knowledge", "docs", docsName, "docs__guide.md")));
});

test("omniqa test rebuilds the index when a knowledge folder exists", async () => {
  const dir = await project();
  await knowledgeFile(dir);
  const r = await runCli(["test"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /omniqa test: indexed 1 chunks/);
  assert.ok(existsSync(join(dir, ".omniqa", "index.sqlite")));
});

test("omniqa index and omniqa test print no ExperimentalWarning for node:sqlite", async () => {
  const dir = await project();
  await knowledgeFile(dir);
  const indexed = await runCli(["index"], dir);
  assert.equal(indexed.code, 0, indexed.stderr);
  assert.doesNotMatch(indexed.stderr, /ExperimentalWarning/);
  const ran = await runCli(["test"], dir);
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.doesNotMatch(ran.stdout + ran.stderr, /ExperimentalWarning/);
});

test("omniqa generate needs one input, an existing ticket file, and is listed in the usage", async () => {
  const dir = await project();
  const none = await runCli(["generate"], dir);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /omniqa generate/);
  const two = await runCli(["generate", "--from-crawl", "something"], dir);
  assert.equal(two.code, 1);
  assert.match(two.stderr, /one of/);
  const missing = await runCli(["generate", "--from-ticket", "nope.md"], dir);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /nope\.md/);
  assert.match((await runCli(["--help"])).stdout, /generate/);
});

test("omniqa scheme is in the usage, has its own help, and without a scheme says what writes one", async () => {
  assert.match((await runCli(["--help"])).stdout, /\n  scheme\s+The product scheme as a page in your browser/);
  const help = await runCli(["scheme", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^omniqa scheme \[--no-open\]\n/);
  const none = await runCli(["scheme", "--no-open"], await project());
  assert.equal(none.code, 1);
  assert.equal(none.stderr, "omniqa scheme: no scheme yet; omniqa knowledge build writes .omniqa/knowledge/scheme.md\n");
  const extra = await runCli(["scheme", "--port", "1"]);
  assert.equal(extra.code, 1);
  assert.match(extra.stderr, /^omniqa scheme: Unknown option/);
});

test("omniqa mcp is in the usage, has its own help and takes no arguments", async () => {
  assert.match((await runCli(["--help"])).stdout, /\n  mcp\s+Serve the same tools to Claude Code, Cursor and friends over stdio/);
  const help = await runCli(["mcp", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /"mcpServers": \{ "omniqa": \{ "command": "omniqa", "args": \["mcp"\] \} \}/);
  const extra = await runCli(["mcp", "--port", "1"]);
  assert.equal(extra.code, 1);
  assert.match(extra.stderr, /omniqa mcp: takes no arguments/);
});

test("environmentTier reads the selected environment's tier and is dev without a product", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cli-"));
  assert.equal(await environmentTier(dir, {}), "dev");
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, ".omniqa", "product.yaml"), "name: D\nenvironments:\n  staging: { url: https://s, explore: true }\n  production: { url: https://p, tier: production }\n");
  assert.equal(await environmentTier(dir, {}), "dev");
  assert.equal(await environmentTier(dir, { OMNIQA_ENV: "production" }), "prod");
});

/** A heal as the fixture notes it on a test: the heal line, then what the replay missed and the action as it was and as it is. */
const healed = (n: number, words: string, device: string, why: string): { type: string; description: string } => ({ type: "omniqa", description: `omniqa: healed step ${n} (${JSON.stringify(words)}) on ${device} after 3 model calls (test rot: ${why})\n  replay missed action 1: no candidate matched\n  - click role button "Place order"\n  + click role button "Pay now"` });

test("healedTests reads the tests that healed out of the report: each with its healed steps in the test's words and the reviewer's reason, a check verified again among them, a step healed in two attempts once, each device's own", () => {
  const report = { suites: [{ specs: [
    { title: "buyer can check out", file: "shop.e2e.ts", ok: true, tests: [
      { projectName: "desktop", results: [{ status: "passed" }], annotations: [
        healed(3, 'click "Pay now"', "desktop", 'the same flow, the button was "Place order"'),
        { type: "omniqa", description: 'omniqa: re-verified step 5 ("the order number is shown") on desktop: evidence "#12" -> "Order 12" (the number has a new prefix; 1 model call)' },
        { type: "omniqa", description: 'omniqa: recorded step 6 ("x"): 3 model calls' },
        // The third step of a steps function is another step than the test's third.
        { type: "omniqa", description: 'omniqa: healed step 3 of finishWizard ("click \\"Next\\"") on desktop after 2 model calls (test rot: the button reads Continue now)\n  - click button "Next"' },
      ] },
      { projectName: "mobile", results: [{ status: "failed", annotations: [healed(3, 'click "Pay now"', "mobile", "a first reading")] }, { status: "passed", annotations: [healed(3, 'click "Pay now"', "mobile", "the same button")] }] },
    ] },
    { title: "replayed", file: "shop.e2e.ts", ok: true, tests: [{ projectName: "desktop", results: [{ status: "passed" }], annotations: [] }] },
  ] }] };
  assert.deepEqual(healedTests(report), [{ title: "buyer can check out", steps: [
    { n: "3", words: 'click "Pay now"', why: 'the same flow, the button was "Place order"', project: "desktop" },
    { n: "5", words: "the order number is shown", why: "the number has a new prefix", project: "desktop" },
    { n: "3 of finishWizard", words: 'click "Next"', why: "the button reads Continue now", project: "desktop" },
    { n: "3", words: 'click "Pay now"', why: "the same button", project: "mobile" },
  ] }]);
});

const convertedLine = (n: number) => `omniqa: converted step ${n} ("x") on desktop: its elements are kept by what a user sees of them`;

test("summarizeRun reads counts, files, projects, failures, heal lines and model calls from the JSON report", () => {
  const report = { stats: { duration: 1234.5, expected: 1, unexpected: 1, flaky: 0, skipped: 0 }, suites: [{ specs: [
    { title: "ok", file: "a.e2e.ts", ok: true, tests: [{ projectName: "desktop", results: [{ status: "passed" }], annotations: [{ type: "omniqa", description: "omniqa: recorded step 1 (\"x\"): 3 model calls" }, { type: "omniqa", description: "omniqa: healed step 2 (\"y\") on desktop after 4 model calls (test rot: new label)" }] }] },
    { title: "bad", file: "b.e2e.ts", ok: false, tests: [{ projectName: "mobile", results: [{ status: "failed", error: { message: "\u001b[31mboom\u001b[0m\n  at x" } }], annotations: [] }] },
  ] }] };
  const run = summarizeRun(report, { at: "2026-10-17T10:00:00.000Z", environment: "staging", exitCode: 1, report: "test-results/omniqa-run.json" });
  assert.deepEqual(run, { at: "2026-10-17T10:00:00.000Z", projects: ["desktop", "mobile"], environment: "staging", files: ["a.e2e.ts", "b.e2e.ts"], passed: 1, failed: 1, flaky: 0, skipped: 0, failures: [{ title: "b.e2e.ts › bad", error: "boom" }], heals: ["omniqa: healed step 2 (\"y\") on desktop after 4 model calls (test rot: new label)"], outcomes: { "a.e2e.ts › ok": "passed", "b.e2e.ts › bad": "failed" }, modelCalls: 7, testCalls: { "a.e2e.ts › ok": 7 }, durationMs: 1235, exitCode: 1, report: "test-results/omniqa-run.json" });
  assert.deepEqual(runLines(run, 100), ["", "Summary", "─".repeat(100), "  Failed       b.e2e.ts › bad", "                 boom", "", "  Tests        1 passed · 1 failed", "  Time         1.2 s", "  Model calls  7"], "each failure with its reason, then the counts last");
  assert.deepEqual(annotations(run, (f) => `qa/tests/${f}`), ["::error file=qa/tests/b.e2e.ts,title=bad::boom"]);
  assert.deepEqual(annotations({ ...run, failures: [{ title: "b.e2e.ts › bad: a, b", error: "line 1\nline 2: 100%" }] }, (f) => f), ["::error file=b.e2e.ts,title=bad%3A a%2C b::line 1%0Aline 2: 100%25"], "GitHub's workflow-command escaping");
  assert.equal(runReport(run, "opened https://host/pr/1 from omniqa/x into main"), "### omniqa test: 1 passed, 1 failed, 0 flaky, 0 skipped in 1.2 s\n\n| failed | why |\n|---|---|\n| b.e2e.ts › bad | boom |\n\nHeals:\n\n- omniqa: healed step 2 (\"y\") on desktop after 4 model calls (test rot: new label)\n\nPersisted: opened https://host/pr/1 from omniqa/x into main\n");
  assert.equal(runBody(run, 'omniqa: healed step 2 ("y") on desktop after 4 model calls (test rot: new label)'), "omniqa test: 1 passed, 1 failed, 0 flaky, 0 skipped in 1.2 s\nfailed: b.e2e.ts › bad: boom\n\nomniqa: healed step 2 (\"y\") on desktop after 4 model calls (test rot: new label)", "the body leads with the outcome, the heal lines follow");
  assert.equal(runBody(undefined, ""), "first-run recordings");
  // The steps a run converted from an earlier version's recordings are one line of a commit's message, however many they are, after what healed.
  const said = "omniqa: converted 3 steps of earlier recordings: each element was found once more by its recorded locators and is kept by what a user sees of it (its role, its words, where it stands), with no css path and no test id. No model was asked.";
  assert.deepEqual(healLines(`${convertedLine(1)}\nomniqa: healed step 2 ("y") on desktop after 4 model calls (test rot: new label)\n  - click button "Pay"\n  + click button "Pay now"\n${convertedLine(3)}\n${convertedLine(4)}\n`), { heals: `omniqa: healed step 2 ("y") on desktop after 4 model calls (test rot: new label)\n  - click button "Pay"\n  + click button "Pay now"\n${said}`, converted: 3 });
  assert.deepEqual([healLines(`${convertedLine(1)}\n`).heals, healLines(""), healLines('omniqa: explored on production (live): step 1 "x"\n')], [said.replace("3 steps", "1 step"), { heals: "", converted: 0 }, { heals: 'omniqa: explored on production (live): step 1 "x"', converted: 0 }]);
  assert.equal(runBody({ ...run, failed: 0, failures: [] }, ""), "omniqa test: 1 passed, 0 failed, 0 flaky, 0 skipped in 1.2 s");
  const line = 'omniqa: explored on production (live): step 1 "x"';
  const live = summarizeRun({ stats: { duration: 10, expected: 1, unexpected: 0, flaky: 0, skipped: 0 }, suites: [{ specs: [{ title: "ok", file: "a.e2e.ts", ok: true, tests: [{ projectName: "desktop", results: [{ status: "passed" }], annotations: [{ type: "omniqa", description: "omniqa: recorded step 1 (\"x\"): 3 model calls" }, { type: "omniqa", description: line }] }] }] }] }, { at: "2026-10-23T10:00:00.000Z", environment: "live", exitCode: 0 });
  assert.deepEqual([live.productionSteps, live.modelCalls, live.heals], [[line], 3, []], "the steps explored on production are kept, apart from the heals");
  assert.deepEqual(runLines({ ...live, durationMs: 107_400 }, 100).slice(3), ["  Tests        1 passed", "  Time         1 min 47 s", "  Model calls  3", "  Explored     1 step on live, a production-tier environment"], "what the model explored on production is one line of the summary");
  assert.deepEqual(runLines(run, 100, { page: "report/index.html" }).slice(-2), ["  Model calls  7", "  Report       report/index.html"], "the report of a run with a failed test is the summary's last row");
  assert.deepEqual(runLines(run, 100, { none: "not written on a public repository's CI, where a job's artifact is anyone's to download" }).slice(-2), ["  Report       not written on a public repository's CI, where a job's artifact is anyone's to", "               download"]);
  assert.match(runReport(run, undefined, { page: "report/index.html", oneFiles: [] }), /\n\nReport: `report\/index\.html`, in the artifact of this run\n$/);
  assert.match(runReport(run, undefined, { page: "report/index.html", oneFiles: ["omniqa-prod-e2e-report.html", "omniqa-prod-api-report.html"] }), /\n\nReport: `report\/index\.html`, in the artifact of this run\n\nOpens in the browser: `omniqa-prod-e2e-report\.html`, `omniqa-prod-api-report\.html`, among the artifacts of this run\n$/, "each kind's page in one file is an artifact of its own");
});

/** The fixture's per-attempt total of a test's model calls. */
const total = (n: number) => ({ type: "omniqa-calls", description: String(n) });

test("summarizeRun counts every attempt's model calls (the fixture's per-test total, else the calls its step lines name), per test and in all, and keeps the flaky tests and the tests a call limit stopped; runLines prints them in the summary", () => {
  const step = { type: "omniqa", description: 'omniqa: planned step 1 ("x") on desktop: 2 model calls' };
  const limit = { type: "skip", description: "omniqa: the model call limit of 16 was reached (--max-calls)" };
  const report = { stats: { duration: 9000, expected: 1, unexpected: 0, flaky: 1, skipped: 1 }, suites: [{ specs: [
    { title: "steady", file: "a.e2e.ts", ok: true, tests: [{ projectName: "desktop", status: "expected", results: [{ status: "passed", annotations: [step, total(5)] }], annotations: [step, total(5)] }] },
    { title: "wobbly", file: "a.e2e.ts", ok: true, tests: [{ projectName: "desktop", status: "flaky", results: [{ status: "failed", error: { message: "behavior changed at step 3" }, annotations: [total(4)] }, { status: "passed", annotations: [step, total(6)] }], annotations: [step, total(6)] }] },
    { title: "late", file: "b.e2e.ts", ok: true, tests: [{ projectName: "desktop", status: "skipped", results: [{ status: "skipped", annotations: [limit, total(1)] }], annotations: [limit, total(1)] }] },
    { title: "pure api", file: "api/c.api.ts", ok: true, tests: [{ projectName: "desktop", status: "expected", results: [{ status: "passed", annotations: [] }], annotations: [] }] },
  ] }] };
  const run = summarizeRun(report, { at: "2026-10-23T10:00:00.000Z", exitCode: 0 });
  assert.equal(run.modelCalls, 16, "both attempts of the flaky test count, and the total wins over the step lines");
  assert.deepEqual(run.testCalls, { "a.e2e.ts › steady": 5, "a.e2e.ts › wobbly": 10, "b.e2e.ts › late": 1 });
  assert.deepEqual(run.flakyTests, ["a.e2e.ts › wobbly"]);
  assert.deepEqual(run.callLimit, { max: 16, notRun: ["b.e2e.ts › late"] });
  assert.equal(run.exitCode, 1, "a run the limit cut short did not test everything it was asked to: it exits 1 though Playwright passed");
  assert.deepEqual(runLines(run, 100).slice(3), [
    "  Flaky        a.e2e.ts › wobbly (passed on a retry)",
    "  Call limit   the model call limit of 16 was reached (--max-calls); not run to the end:",
    "               b.e2e.ts › late",
    "",
    "  Tests        1 passed · 1 flaky · 1 skipped",
    "  Time         9 s",
    "  Model calls  16",
  ]);
  const quiet = summarizeRun({ stats: { duration: 400, expected: 1, unexpected: 0, flaky: 0, skipped: 0 }, suites: [{ specs: [{ title: "replayed", file: "a.e2e.ts", ok: true, tests: [{ projectName: "desktop", status: "expected", results: [{ status: "passed", annotations: [] }], annotations: [] }] }] }] }, { at: "2026-10-23T10:00:00.000Z", exitCode: 0 });
  assert.deepEqual([quiet.testCalls, quiet.flakyTests, quiet.callLimit], [undefined, undefined, undefined]);
  assert.deepEqual(runLines(quiet, 100).slice(3), ["  Tests        1 passed", "  Time         0.4 s", "  Model calls  0"], "a replay costs nothing and says so");
});

test("omniqa test records a run summary in state.json and index records the knowledge section", async () => {
  const dir = await project();
  await knowledgeFile(dir);
  const r = await runCli(["test"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const state = await readState(dir);
  assert.equal(state.lastRuns?.length, 1);
  assert.deepEqual([state.lastRuns?.[0]?.passed, state.lastRuns?.[0]?.failed, state.lastRuns?.[0]?.environment, state.lastRuns?.[0]?.exitCode, state.lastRuns?.[0]?.report], [0, 0, "staging", 0, "test-results/omniqa-run.json"]);
  assert.equal(state.knowledge?.chunks, 1);
  assert.match(state.knowledge?.lastIndex ?? "", /^\d{4}-/);
});

test("--tier takes prod, and production as it was written before", () => {
  assert.equal(parseTestArgs(["--tier", "prod"]).tier, "prod");
  assert.equal(parseTestArgs(["--tier=production"]).tier, "prod");
  assert.throws(() => parseTestArgs(["--tier", "stage"]), /--tier must be dev or prod/);
});

test("the tier is a word of omniqa test, and a flag's value is never one", () => {
  assert.deepEqual(parseTestArgs(["prod", "api", "@auth"]), { heal: false, scheduled: false, visual: false, tier: "prod", rest: ["api", "@auth"] });
  assert.equal(parseTestArgs(["--grep", "prod"]).tier, undefined);
  assert.deepEqual(parseTestArgs(["--grep", "prod"]).rest, ["--grep", "prod"]);
  assert.deepEqual(parseTestArgs(["--grep=prod", "dev"]).rest, ["--grep=prod"]);
  assert.equal(parseTestArgs(["--workers=2", "dev"]).tier, "dev");
  assert.equal(parseTestArgs(["dev", "--tier", "dev"]).tier, "dev");
  assert.throws(() => parseTestArgs(["dev", "prod"]), /a run is on one tier: omniqa test dev, then omniqa test prod/);
  assert.throws(() => parseTestArgs(["dev", "--tier", "prod"]), /a run is on one tier/);
});
