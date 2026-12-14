import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildPlan, loadConfig, parseYaml, planPath, readState, recordOnboarding, recordPlan, writePlan, writeState } from "@omniqa/core";
import { isFault, jobOf, withProject, withScope } from "../src/commands/add.ts";
import { ciFiles, HOOKS_NOTE, render, scheduleToDos, secretNamesOf, type Answers } from "../src/commands/init.ts";
import { gitIn, linkOmniqa, runCli, runCliWith } from "./helpers.ts";

test("withScope sets api in the scope line init wrote, commented or not, keeps the other keys and their order, and takes the live line before a commented one; no scope line is undefined", () => {
  assert.equal(withScope("  // scope: { e2e: true, api: false },\n});\n"), "  scope: { e2e: true, api: true },\n});\n");
  assert.equal(withScope("  scope: { e2e: true, api: false },\n"), "  scope: { e2e: true, api: true },\n");
  assert.equal(withScope("  scope: { e2e: true },\n"), "  scope: { e2e: true, api: true },\n");
  // A key an older version wrote is its owner's to delete: it stays where it was.
  assert.equal(withScope("  scope: { e2e: true, api: false, security: true },\n"), "  scope: { e2e: true, api: true, security: true },\n");
  assert.equal(withScope("  scope: { e2e: false },\n  // scope: { e2e: true, api: false },\n"), "  scope: { e2e: false, api: true },\n  // scope: { e2e: true, api: false },\n");
  assert.equal(withScope("export default defineConfig({ models });\n"), undefined);
});

test("jobOf cuts the api job out of a CI file as init writes it, to the next job: under jobs: on GitHub, at the top of a tier's file on GitLab", () => {
  const github = "jobs:\n  e2e:\n    steps:\n      - run: omniqa test prod e2e --pass-with-no-tests\n  api:\n    runs-on: ubuntu-latest\n    steps:\n      - run: omniqa test prod api --pass-with-no-tests\n\n  pages:\n    runs-on: ubuntu-latest\n";
  assert.equal(jobOf(github), "  api:\n    runs-on: ubuntu-latest\n    steps:\n      - run: omniqa test prod api --pass-with-no-tests");
  assert.equal(jobOf("e2e:\n  script:\n    - omniqa test prod e2e\n\napi:\n  image: node:26\n  script:\n    - omniqa test prod api\n\npages:\n  image: alpine\n"), "api:\n  image: node:26\n  script:\n    - omniqa test prod api");
  // The last job of a file ends with the file.
  assert.equal(jobOf("e2e:\n  script:\n    - omniqa test dev e2e\n\napi:\n  script:\n    - omniqa test dev api\n"), "api:\n  script:\n    - omniqa test dev api");
  // A job that only has the word in its name is another job.
  assert.deepEqual([jobOf("jobs:\n  e2e:\n    steps: []\n"), jobOf("jobs:\n  api-docs:\n    steps: []\n"), jobOf("omniqa api:\n  script: []\n")], ["", "", ""]);
});

test("withScope leaves a live scope in another shape to its owner, and finds a key written with quotes", () => {
  assert.equal(withScope("  scope: {\n    e2e: true,\n  },\n  // scope: { e2e: true, api: false },\n});\n"), undefined);
  assert.equal(withScope("  scope,\n  // scope: { e2e: true, api: false },\n"), undefined);
  assert.equal(withScope('  scope: { "e2e": true, "api": false },\n'), '  scope: { "e2e": true, api: true },\n');
});

test("only a fault of the program is thrown on to cli.ts for its stack: core's own errors, a subclass of Error, are a line for the user like a plain one", () => {
  class ProductError extends Error {}
  const thrown = [new Error("a line"), new ProductError("product.yaml: a line"), new TypeError("x is undefined"), new ReferenceError("x is not defined"), new RangeError("too deep"), "a string"];
  assert.deepEqual(thrown.map(isFault), [false, false, true, true, true, true]);
});

const PLACE = { root: "", dir: "" };
const ciOf = (a: Answers): Record<string, string> => ciFiles(a, PLACE, secretNamesOf(a));
/** The workflow that starts a workflow per tier, and the tiers' own: each holds an api job where the kind is on. */
const MAIN = ".github/workflows/omniqa.yml";
const DEV = ".github/workflows/omniqa-dev.yml";
const PROD = ".github/workflows/omniqa-prod.yml";
const DEPLOY = ".github/workflows/omniqa-deploy.yml";
/** A product whose deploys start the tests: init writes a deploy workflow and the job that writes chosen tests for it. */
const SHIPPED: Partial<Answers> = { changelog: { host: "github", repo: "shop/web" }, deployFrom: "github" };
/** The answers of a Shop whose two environments are deployed (a tier has jobs where a runner reaches it), as init's interview gives them. */
const SHOP: Answers = {
  name: "Shop",
  environments: [{ name: "staging", url: "https://staging.shop.example", tier: "dev", explore: true, mutations: true }, { name: "production", url: "https://shop.example", tier: "prod", explore: true, mutations: false }],
  repos: [], docs: [], api: false, apps: {}, accounts: [], provider: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", keyEnv: "OPENAI_API_KEY",
  models: { default: { model: "fake" } }, testId: "data-testid", ci: "github", pages: false, notes: [],
};

test("jobOf reads the CI files init renders: each tier's api job on GitHub and on GitLab, and none in the file that starts the tiers or in the deploy's", () => {
  const a: Answers = { ...SHOP, ...SHIPPED, api: true };
  const files = ciOf(a);
  const job = jobOf(files[PROD] as string);
  assert.match(job, /^ {2}api:\n[\s\S]*\n {6}- run: omniqa test prod api --pass-with-no-tests\n[\s\S]*if-no-files-found: ignore$/);
  assert.ok((files[PROD] as string).includes(job));
  assert.deepEqual(job.split("\n").filter((line) => /^ {2}[a-z-]+:$/.test(line)), ["  api:"], job);
  assert.match(jobOf(files[DEV] as string), /\n {6}- run: omniqa test dev api --pass-with-no-tests\n/);
  assert.ok(files[DEPLOY]?.includes("\n  deploy:\n"), "the fixture has a deploy workflow");
  assert.equal(jobOf(files[MAIN] as string) + jobOf(files[DEPLOY] as string), "", "the workflow that starts the tiers holds no job of a kind, and neither does the deploy's");
  assert.equal(jobOf(ciOf({ ...a, api: false })[DEV] as string), "", "without the kind a tier has no api job");
  const lab = ciOf({ ...a, ci: "gitlab" });
  const gitlab = lab[".omniqa/ci/gitlab-ci.yml"] as string;
  assert.ok(gitlab.includes("\nomniqa deploy:\n"), "the fixture's main file holds the deploy job");
  assert.equal(jobOf(gitlab), "", "the file that starts the tiers' pipelines holds no api job");
  const child = jobOf(lab[".omniqa/ci/prod.yml"] as string);
  assert.ok(child.startsWith("api:\n") && child.includes("\n    - omniqa test prod api --pass-with-no-tests\n"), child);
  assert.deepEqual(child.split("\n").filter((line) => /^\S/.test(line)), ["api:"], child);
  assert.match(jobOf(lab[".omniqa/ci/dev.yml"] as string), /\n {4}- omniqa test dev api --pass-with-no-tests\n/);
});

/**
 * A finished project as init writes it for `over`, its answers stored, everything committed. It has no plan: `apiPlanned`
 * gives it one that leaves the api steps of omniqa add nothing to do.
 */
async function doneProject(over: Partial<Answers> = {}, stage: "done" | "plan" = "done"): Promise<{ dir: string; answers: Answers }> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-add-"));
  await linkOmniqa(dir);
  const answers: Answers = { ...SHOP, ...over };
  for (const [rel, content] of Object.entries(render(answers, PLACE))) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  await writeFile(join(dir, "package.json"), '{ "name": "fake-tests", "private": true, "type": "module" }\n');
  await writeFile(join(dir, ".env"), "OPENAI_API_KEY=fake\n");
  await writeFile(join(dir, ".gitignore"), "node_modules/\n.env\n.omniqa/runs/\n");
  await recordOnboarding(dir, stage, answers as unknown as Record<string, unknown>);
  await gitIn(dir, "init", "-q", "-b", "main");
  await gitIn(dir, "config", "user.name", "Tester");
  await gitIn(dir, "config", "user.email", "tester@example.test");
  await gitIn(dir, "add", "-A");
  await gitIn(dir, "commit", "-q", "-m", "chore: project");
  return { dir, answers };
}

/** Everything in `dir` committed, as a user's edit of the CI file would be. */
const commit = async (dir: string): Promise<void> => {
  await gitIn(dir, "add", "-A");
  await gitIn(dir, "commit", "-q", "-m", "ci: mine");
};

/** A plan whose api case is written and approved: the api steps of omniqa add have nothing left to do, and no model is asked. Everything committed. */
const apiPlanned = async (dir: string): Promise<void> => {
  const plan = buildPlan({ suites: [{ slug: "shop-api", title: "Shop API", cases: [{ title: "GET /api/items lists the items", type: "api", priority: "P1", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["api/endpoints.md › /api"], routes: [] }] }] }, { product: "Shop", date: "2026-11-26" });
  for (const suite of plan.suites) suite.cases[0]!.status = "written";
  await writePlan(planPath(join(dir, "tests")), plan);
  await recordPlan(dir, { approvedAt: "2026-11-20T00:00:00.000Z" });
  await commit(dir);
};

/** The prod tier's workflow of the project in `dir` with a line of the user's own; what the file then holds. */
const editWorkflow = async (dir: string): Promise<string> => {
  const mine = `${await readFile(join(dir, PROD), "utf8")}# a line of my own\n`;
  await writeFile(join(dir, PROD), mine);
  return mine;
};

/** A finished project with its api plan, and a line of the user's own in the prod tier's workflow, not committed yet. */
const editedProject = async (): Promise<{ dir: string; answers: Answers; mine: string }> => {
  const p = await doneProject();
  await apiPlanned(p.dir);
  return { ...p, mine: await editWorkflow(p.dir) };
};

/** The project's config with the scope written by hand, as the docs said to before the command. */
const scopeByHand = async (dir: string, line: string): Promise<void> => {
  const config = join(dir, "omniqa.config.ts");
  const text = await readFile(config, "utf8");
  assert.ok(text.includes("  // scope: { e2e: true, api: false },\n"), "the fixture's config holds init's commented scope line");
  await writeFile(config, text.replace("  // scope: { e2e: true, api: false },\n", line));
};

/** The answers state.json keeps, any key an older version stored among them. */
const storedIn = async (dir: string): Promise<Record<string, unknown> | undefined> => (await readState(dir)).onboarding?.answers;

// A note is wrapped at the terminal's width: read with the wrapping taken out.
const flat = (text: string): string => text.replace(/\s+/g, " ");
const ASKED = "was changed since OmniQA wrote it.";
/** The question about the prod tier's workflow, whole. */
const QUESTION = "\n  .github/workflows/omniqa-prod.yml was changed since OmniQA wrote it.\n    1  replace it with OmniQA's file (git keeps yours: git diff shows what to put back)\n    2  leave it, and print the job to paste\n";
const NOTHING = "omniqa add: nothing to do: api is set up\n";
const TO_DO = "\n  To do\n    1  commit and push what changed (git status shows it)\n\n";
const NO_SCOPE = "omniqa add: could not set api in the scope of omniqa.config.ts: write scope: { api: true } there, then run omniqa add api again\n";

test("omniqa add api writes the api job of each tier's file as init writes it, beside the e2e job and unable to push; a second run has nothing to do, and a tier's file changed by hand is asked about with the job to paste", async () => {
  const { dir, answers } = await doneProject();
  await apiPlanned(dir);
  const before = await readFile(join(dir, MAIN), "utf8");
  assert.equal(jobOf(await readFile(join(dir, DEV), "utf8")), "", "without the kind a tier has its e2e job alone");
  const r = await runCliWith(["add", "api"], dir, []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const want = ciOf({ ...answers, api: true });
  for (const rel of [MAIN, DEV, PROD]) assert.equal(await readFile(join(dir, rel), "utf8"), want[rel], rel);
  assert.equal(want[MAIN], before, "the workflow that starts the tiers does not change with a kind");
  assert.match(jobOf(want[DEV] as string), /^ {2}api:\n {4}runs-on: ubuntu-latest\n {4}permissions:\n {6}contents: read {7}# [^\n]*\n[\s\S]*\n {6}- run: omniqa test dev api --pass-with-no-tests\n/);
  assert.match(await readFile(join(dir, "omniqa.config.ts"), "utf8"), /\n {2}scope: \{ e2e: true, api: true \},\n/);
  assert.ok(r.stdout.includes("\n  Changed\n    omniqa.config.ts                   scope: api: true\n    .github/workflows/omniqa-dev.yml   an api job\n    .github/workflows/omniqa-prod.yml  an api job\n"), r.stdout);
  assert.doesNotMatch(r.stdout, /reads the secret/, "an api job reads what the e2e job beside it reads");
  assert.ok(r.stdout.endsWith(TO_DO), r.stdout);
  assert.equal((await storedIn(dir))?.api, true);
  await commit(dir);
  const again = await runCliWith(["add", "api"], dir, []);
  assert.deepEqual([again.code, again.stdout], [0, NOTHING], again.stderr);

  const edited = await doneProject();
  await apiPlanned(edited.dir);
  const mine = `${await readFile(join(edited.dir, DEV), "utf8")}# a line of my own\n`;
  await writeFile(join(edited.dir, DEV), mine);
  await commit(edited.dir);
  const kept = await runCliWith(["add", "api"], edited.dir, []);
  assert.equal(kept.code, 0, kept.stdout + kept.stderr);
  assert.ok(kept.stdout.includes("\n  .github/workflows/omniqa-dev.yml was changed since OmniQA wrote it.\n"), kept.stdout);
  assert.equal(await readFile(join(edited.dir, DEV), "utf8"), mine);
  assert.ok(kept.stdout.includes(`\n  ! .github/workflows/omniqa-dev.yml is left as it is. Its api job, as OmniQA writes it:\n${jobOf(want[DEV] as string)}\n`), kept.stdout);
  assert.equal(await readFile(join(edited.dir, PROD), "utf8"), want[PROD], "the other tier's file, OmniQA's own, is written");
});

test("the security kinds are gone: omniqa add sec and omniqa add sec-scan are refused as words that are no kind, beside api too, with nothing changed; omniqa remove is no command", async () => {
  const { dir } = await doneProject();
  for (const kind of ["sec", "sec-scan"]) {
    const r = await runCli(["add", kind], dir);
    assert.deepEqual([r.code, r.stdout, r.stderr], [1, "", `omniqa add: unknown kind "${kind}": api and visual are the kinds it takes\n`]);
  }
  const beside = await runCli(["add", "api", "sec"], dir);
  assert.deepEqual([beside.code, beside.stdout, beside.stderr], [1, "", 'omniqa add: unknown kind "sec": api and visual are the kinds it takes\n']);
  assert.equal(await gitIn(dir, "status", "--porcelain"), "", "nothing was changed");
  const help = await runCli(["add", "--help"], dir);
  assert.equal(help.code, 0);
  assert.doesNotMatch(help.stdout, /\bsec\b|scan|security/i);
  const remove = await runCli(["remove", "sec-scan"], dir);
  assert.deepEqual([remove.code, remove.stdout], [1, ""]);
  assert.match(remove.stderr, /^Unknown command "remove"\n\nomniqa <command> \[options\]\n/);
  assert.equal(await gitIn(dir, "status", "--porcelain"), "");
});

test("a project of before the security tests were removed, with its scope key, its stored answers, its environment's scan line and a sec job in the prod tier's file: omniqa add api keeps the old key, asks about the file with the sec job, which is no file of OmniQA's now, and replaces it only at 1", async () => {
  const SEC_JOB = "  sec:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm install -g omniqa@latest\n          omniqa install --with-deps\n          omniqa install interceptor\n      - run: omniqa security --env production\n";
  const older = async (): Promise<{ dir: string; answers: Answers; mine: string }> => {
    const p = await doneProject();
    await apiPlanned(p.dir);
    await scopeByHand(p.dir, "  scope: { e2e: true, api: false, security: true },\n");
    const yaml = join(p.dir, ".omniqa", "product.yaml");
    const scanning = (await readFile(yaml, "utf8")).replace(/(\n {2}production:\n {4}url: [^\n]*\n)/, "$1    securityScan: on\n");
    assert.match(scanning, /\n {4}securityScan: on\n/);
    await writeFile(yaml, scanning);
    const mine = `${await readFile(join(p.dir, PROD), "utf8")}${SEC_JOB}`;
    await writeFile(join(p.dir, PROD), mine);
    await recordOnboarding(p.dir, "done", { ...p.answers, security: true, securityActive: true } as unknown as Record<string, unknown>);
    await commit(p.dir);
    return { ...p, mine };
  };
  const left = await older();
  const want = ciOf({ ...left.answers, api: true });
  const kept = await runCliWith(["add", "api"], left.dir, []);
  assert.equal(kept.code, 0, kept.stdout + kept.stderr);
  assert.match(await readFile(join(left.dir, "omniqa.config.ts"), "utf8"), /\n {2}scope: \{ e2e: true, api: true, security: true \},\n/);
  assert.ok(kept.stdout.includes(QUESTION), kept.stdout);
  assert.equal(await readFile(join(left.dir, PROD), "utf8"), left.mine, "the file is its owner's: the sec job is theirs to delete");
  assert.ok(kept.stdout.includes(`\n  ! .github/workflows/omniqa-prod.yml is left as it is. Its api job, as OmniQA writes it:\n${jobOf(want[PROD] as string)}\n`), kept.stdout);
  assert.equal(await readFile(join(left.dir, DEV), "utf8"), want[DEV], "the dev tier's file, OmniQA's own, is written");
  assert.ok(kept.stdout.includes("\n  Changed\n    omniqa.config.ts                  scope: api: true\n    .github/workflows/omniqa-dev.yml  an api job\n"), kept.stdout);
  const stored = await storedIn(left.dir);
  assert.deepEqual([stored?.api, stored?.security, stored?.securityActive], [true, true, true], "the answers gain api and keep what an older version stored");

  const replaced = await older();
  const one = await runCliWith(["add", "api"], replaced.dir, ["1"]);
  assert.equal(one.code, 0, one.stdout + one.stderr);
  assert.ok(one.stdout.includes(QUESTION), one.stdout);
  const now = await readFile(join(replaced.dir, PROD), "utf8");
  assert.equal(now, want[PROD]);
  assert.doesNotMatch(now, /sec:|omniqa security|interceptor/, "OmniQA's file has no sec job");
  assert.ok(one.stdout.includes("    .github/workflows/omniqa-prod.yml  an api job\n"), one.stdout);
});

test("omniqa add api where the scope was set by hand still writes the CI files, and names no line of the config", async () => {
  // The docs' manual step of before: scope set by hand, the CI files as init wrote them without the kind.
  const { dir, answers } = await doneProject();
  await apiPlanned(dir);
  await scopeByHand(dir, "  scope: { e2e: true, api: true },\n");
  await commit(dir);
  assert.equal(jobOf(await readFile(join(dir, PROD), "utf8")), "");
  const r = await runCliWith(["add", "api"], dir, []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const want = ciOf({ ...answers, api: true });
  for (const rel of [DEV, PROD]) assert.equal(await readFile(join(dir, rel), "utf8"), want[rel], rel);
  assert.match(want[PROD] as string, /\n {6}- run: omniqa test prod e2e --group "\$OMNIQA_GROUP" --pass-with-no-tests\n/, "the e2e job beside it names its tier and its type, as it did");
  assert.ok(r.stdout.includes("\n  Changed\n    .github/workflows/omniqa-dev.yml   an api job\n    .github/workflows/omniqa-prod.yml  an api job\n"), r.stdout);
  assert.doesNotMatch(r.stdout, /omniqa\.config\.ts/, "the file said so already");
});

test("a CI file changed since OmniQA wrote it: Enter or ended input leaves it and prints the api job, which pasted in leaves nothing to do; 1 replaces it, and no note names a secret GitHub provides; uncommitted changes leave it without a question", async () => {
  const left = await editedProject();
  await commit(left.dir);
  const kept = await runCliWith(["add", "api"], left.dir, []);
  assert.equal(kept.code, 0, kept.stdout + kept.stderr);
  assert.ok(kept.stdout.includes(QUESTION), kept.stdout);
  assert.equal(await readFile(join(left.dir, PROD), "utf8"), left.mine);
  const want = ciOf({ ...left.answers, api: true })[PROD] as string;
  assert.ok(kept.stdout.includes(`\n  ! .github/workflows/omniqa-prod.yml is left as it is. Its api job, as OmniQA writes it:\n${jobOf(want)}\n`), kept.stdout);
  assert.match(await readFile(join(left.dir, "omniqa.config.ts"), "utf8"), /\n {2}scope: \{ e2e: true, api: true \},\n/, "the setting is made all the same");
  // The run went through the CI files: the answers say api, and the file that was left is asked about again.
  assert.equal((await storedIn(left.dir))?.api, true);
  await commit(left.dir);
  const again = await runCliWith(["add", "api"], left.dir, []);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.ok(again.stdout.includes(QUESTION), again.stdout);
  assert.equal(await readFile(join(left.dir, PROD), "utf8"), left.mine);
  // The printed job pasted in under the file's e2e job: the file holds what OmniQA writes, and a run again asks nothing.
  await writeFile(join(left.dir, PROD), left.mine.replace("# a line of my own\n", `${jobOf(want)}\n# a line of my own\n`));
  await commit(left.dir);
  const pasted = await runCliWith(["add", "api"], left.dir, []);
  assert.deepEqual([pasted.code, pasted.stdout], [0, NOTHING], pasted.stderr);

  const replaced = await editedProject();
  // Both tiers' files have lost the line that passes GITHUB_TOKEN, which GitHub provides: a note names what a user sets alone.
  for (const rel of [DEV, PROD]) {
    const text = await readFile(join(replaced.dir, rel), "utf8");
    assert.match(text, /\n {10}GITHUB_TOKEN: .*\n/, rel);
    await writeFile(join(replaced.dir, rel), text.replace(/\n {10}GITHUB_TOKEN: .*\n/, "\n"));
  }
  await commit(replaced.dir);
  const one = await runCliWith(["add", "api"], replaced.dir, ["1", "1"]);
  assert.equal(one.code, 0, one.stdout + one.stderr);
  for (const rel of [DEV, PROD]) assert.equal(await readFile(join(replaced.dir, rel), "utf8"), ciOf({ ...replaced.answers, api: true })[rel], rel);
  assert.ok(one.stdout.includes(QUESTION) && one.stdout.includes(`\n  ${DEV} ${ASKED}\n`), one.stdout);
  assert.doesNotMatch(one.stdout, /GITHUB_TOKEN|reads the secret/);

  const dirty = await editedProject();
  const asked = await runCliWith(["add", "api"], dirty.dir, ["1"]);
  assert.equal(asked.code, 0, asked.stdout + asked.stderr);
  assert.ok(!asked.stdout.includes(ASKED), asked.stdout);
  assert.equal(await readFile(join(dirty.dir, PROD), "utf8"), dirty.mine);
  assert.ok(flat(asked.stdout).includes(" ! .github/workflows/omniqa-prod.yml has changes that are not committed, so it is left as it is. Its api job, as OmniQA writes it: api: "), asked.stdout);
});

test("omniqa add refuses what it cannot do: no word, a word that is no kind, a project short of done", async () => {
  const { dir } = await doneProject();
  const none = await runCli(["add"], dir);
  assert.equal(none.code, 1);
  assert.match(none.stdout, /^omniqa add <kind>\n\n {2}Turns a testing kind on in a project omniqa init has finished/);
  assert.match(none.stdout, /\n {2}api {8}deterministic API tests: /);
  const help = await runCli(["add", "--help"], dir);
  assert.deepEqual([help.code, help.stdout], [0, none.stdout]);
  const unknown = await runCli(["add", "scan"], dir);
  assert.deepEqual([unknown.code, unknown.stdout, unknown.stderr], [1, "", 'omniqa add: unknown kind "scan": api and visual are the kinds it takes\n']);

  const early = await doneProject({}, "plan");
  const short = await runCli(["add", "api"], early.dir);
  assert.deepEqual([short.code, short.stderr], [1, "omniqa add: this project's setup is not finished (stage plan): run omniqa init\n"]);
  assert.equal(await gitIn(early.dir, "status", "--porcelain"), "");
});

test("a scope omniqa add cannot set stops it before any file is written, with the line to write: a config with no scope line, a scope line that would override more than its key", async () => {
  const plain = await doneProject();
  const config = join(plain.dir, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace("  // scope: { e2e: true, api: false },\n", ""));
  const files = ["omniqa.config.ts", DEV, PROD, ".omniqa/state.json"].map((rel) => join(plain.dir, rel));
  const before = await Promise.all(files.map((file) => readFile(file, "utf8")));
  const noScope = await runCli(["add", "api"], plain.dir);
  assert.deepEqual([noScope.code, noScope.stdout, noScope.stderr], [1, "", NO_SCOPE]);
  assert.deepEqual(await Promise.all(files.map((file) => readFile(file, "utf8"))), before);

  // A scope spread in before init's commented line: uncommented, that line would set api and turn the e2e tests back on.
  const spread = await doneProject();
  const spreadConfig = join(spread.dir, "omniqa.config.ts");
  const text = (await readFile(spreadConfig, "utf8")).replace("export default defineConfig({\n", "const shared = { scope: { e2e: false } };\n\nexport default defineConfig({\n  ...shared,\n");
  assert.ok(text.includes("\n  ...shared,\n"));
  await writeFile(spreadConfig, text);
  const over = await runCli(["add", "api"], spread.dir);
  assert.deepEqual([over.code, over.stdout, over.stderr], [1, "", NO_SCOPE]);
  assert.equal(await readFile(spreadConfig, "utf8"), text);
});

test("a config or a product.yaml that does not load stops omniqa add with the file named, in core's own words where they name it already", async () => {
  const { dir } = await doneProject();
  const config = join(dir, "omniqa.config.ts");
  const text = await readFile(config, "utf8");
  await writeFile(config, text.replace("export default defineConfig({", 'throw new Error("the config is broken");\nexport default defineConfig({'));
  const broken = await runCli(["add", "api"], dir);
  assert.deepEqual([broken.code, broken.stderr], [1, "omniqa add: omniqa.config.ts: the config is broken\n"]);
  await writeFile(config, text);

  const accounts = join(dir, ".omniqa", "test-accounts.yaml");
  await mkdir(accounts);
  const folder = await runCli(["add", "api"], dir);
  assert.deepEqual([folder.code, folder.stderr], [1, "omniqa add: .omniqa/product.yaml: EISDIR: illegal operation on a directory, read\n"]);
  await rm(accounts, { recursive: true });

  // An account whose variable is not set: core's line names product.yaml already.
  await writeFile(accounts, "demo: { email: $OMNIQA_GONE_EMAIL }   # role member\n");
  const unset = await runCli(["add", "api"], dir);
  assert.equal(unset.code, 1);
  assert.match(unset.stderr, /^omniqa add: product\.yaml: [^\n]*OMNIQA_GONE_EMAIL[^\n]*\n$/);
  assert.equal(await readFile(config, "utf8"), text, "nothing was set: the files are loaded first");
});

test("a CI file git does not keep is left without the question, since git could not give the user's edits back: a project in no repository, a file git ignores", async () => {
  const gone = await doneProject();
  await apiPlanned(gone.dir);
  await rm(join(gone.dir, ".git"), { recursive: true, force: true });
  const ignored = await doneProject();
  await apiPlanned(ignored.dir);
  await writeFile(join(ignored.dir, ".gitignore"), `${await readFile(join(ignored.dir, ".gitignore"), "utf8")}.github/\n`);
  await gitIn(ignored.dir, "rm", "-r", "-q", "--cached", ".github");
  await commit(ignored.dir);
  for (const { dir } of [gone, ignored]) {
    const mine = await editWorkflow(dir);
    const r = await runCliWith(["add", "api"], dir, ["1"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(!r.stdout.includes(ASKED), r.stdout);
    assert.equal(await readFile(join(dir, PROD), "utf8"), mine);
    assert.ok(flat(r.stdout).includes(" ! .github/workflows/omniqa-prod.yml is not kept by git, so it is left as it is. Its api job, as OmniQA writes it: api: "), r.stdout);
  }
});

test("omniqa add api on a finished project with no plan sets the scope and stops with the line that says to plan, before any model is asked", async () => {
  const { dir } = await doneProject();
  const r = await runCliWith(["add", "api"], dir, []);
  assert.deepEqual([r.code, r.stderr], [1, "omniqa add: no plan at tests/plan.md; run omniqa plan\n"], r.stdout);
  assert.match(await readFile(join(dir, "omniqa.config.ts"), "utf8"), /\n {2}scope: \{ e2e: true, api: true \},\n/);
});

test("an api job its owner deleted is not written back without a question: the file is not what init writes for the stored answers, though it is what init writes without the kind", async () => {
  const { dir, answers } = await doneProject({ api: true });
  await apiPlanned(dir);
  const mine = ciOf({ ...answers, api: false })[PROD] as string;
  assert.ok(jobOf(await readFile(join(dir, PROD), "utf8")) !== "" && jobOf(mine) === "", "init wrote the job, and the file now reads as init's own without API tests");
  await writeFile(join(dir, PROD), mine);
  await commit(dir);
  const r = await runCliWith(["add", "api"], dir, ["2"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(`\n  ${PROD} ${ASKED}\n`), r.stdout);
  assert.equal(await readFile(join(dir, PROD), "utf8"), mine);
  assert.ok(r.stdout.includes(`\n  ! ${PROD} is left as it is. Its api job, as OmniQA writes it:\n${jobOf(ciOf(answers)[PROD] as string)}\n`), r.stdout);
  assert.doesNotMatch(r.stdout, /Changed|To do/, "nothing was the run's to change");
});

test("omniqa add api on a project with a deploy workflow writes the tiers' files and leaves the deploy workflow and the job that writes chosen tests as they were, one changed by hand included: the kind changes neither", async () => {
  const { dir, answers } = await doneProject(SHIPPED);
  await apiPlanned(dir);
  const others = [DEPLOY, ".github/workflows/omniqa-write.yml"];
  await writeFile(join(dir, DEPLOY), `${await readFile(join(dir, DEPLOY), "utf8")}# a line of my own\n`);
  await commit(dir);
  const before = await Promise.all(others.map((rel) => readFile(join(dir, rel), "utf8")));
  const r = await runCliWith(["add", "api"], dir, []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const want = ciOf({ ...answers, api: true });
  for (const rel of [DEV, PROD]) assert.equal(await readFile(join(dir, rel), "utf8"), want[rel], rel);
  assert.deepEqual(await Promise.all(others.map((rel) => readFile(join(dir, rel), "utf8"))), before);
  assert.ok(!r.stdout.includes(ASKED), r.stdout);
  assert.ok(r.stdout.includes("\n  Changed\n    omniqa.config.ts                   scope: api: true\n    .github/workflows/omniqa-dev.yml   an api job\n    .github/workflows/omniqa-prod.yml  an api job\n\n  To do\n"), r.stdout);
});

test("the CI files pass the variables of the test accounts the plan stage added after init: in the file written again, in its secrets note, and in the job printed for a file that is left", async () => {
  const accounts = "demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }   # role member\n";
  const env = { OMNIQA_DEMO_EMAIL: "d@example.test", OMNIQA_DEMO_PASSWORD: "pw-secret" };
  const names = ["OPENAI_API_KEY", "OMNIQA_DEMO_EMAIL", "OMNIQA_DEMO_PASSWORD"];
  const passed = ["          OMNIQA_DEMO_EMAIL: ${{ secrets.OMNIQA_DEMO_EMAIL }}\n", "          OMNIQA_DEMO_PASSWORD: ${{ secrets.OMNIQA_DEMO_PASSWORD }}\n"];

  const own = await doneProject();
  await writeFile(join(own.dir, ".omniqa", "test-accounts.yaml"), accounts);
  await apiPlanned(own.dir);
  const r = await runCliWith(["add", "api"], own.dir, [], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(!r.stdout.includes(ASKED), r.stdout);
  const want = ciFiles({ ...own.answers, api: true }, PLACE, names);
  const workflow = await readFile(join(own.dir, PROD), "utf8");
  assert.equal(workflow, want[PROD]);
  const job = jobOf(workflow);
  for (const line of passed) {
    assert.ok(job.includes(line), job);
    assert.ok(workflow.slice(0, workflow.indexOf(job)).includes(line), "the e2e job passes it too");
  }
  // Each secret is named once, under the first file written that reads it.
  assert.ok(flat(r.stdout).includes(" ! .github/workflows/omniqa-dev.yml reads the secrets OMNIQA_DEMO_EMAIL, OMNIQA_DEMO_PASSWORD: Settings → Secrets and variables → Actions "), r.stdout);
  assert.equal(r.stdout.split("reads the secret").length, 2, r.stdout);
  assert.equal(await readFile(join(own.dir, DEV), "utf8"), want[DEV], "a tier's jobs are not left without a variable the other tier's were given");
  assert.doesNotMatch(r.stdout + r.stderr, /pw-secret|d@example\.test/);

  const left = await doneProject();
  await writeFile(join(left.dir, ".omniqa", "test-accounts.yaml"), accounts);
  await apiPlanned(left.dir);
  await editWorkflow(left.dir);
  await commit(left.dir);
  const kept = await runCliWith(["add", "api"], left.dir, ["2"], env);
  assert.equal(kept.code, 0, kept.stdout + kept.stderr);
  const printed = jobOf(ciFiles({ ...left.answers, api: true }, PLACE, names)[PROD] as string);
  for (const line of passed) assert.ok(printed.includes(line), printed);
  assert.ok(kept.stdout.includes(`Its api job, as OmniQA writes it:\n${printed}\n`), kept.stdout);
});

/** A Shop whose dev tier's first environment runs on this machine: the tier's jobs name the deployed one (--env staging). */
const LOCAL_FIRST: Answers["environments"] = [
  { name: "local", url: "http://localhost:3000", tier: "dev", explore: true, mutations: true },
  { name: "staging", url: "https://staging.shop.example", tier: "dev", explore: true, mutations: true },
  { name: "production", url: "https://shop.example", tier: "prod", explore: true, mutations: false },
];

test("the CI files are written for the environments of product.yaml as they are now: an environment a tier's jobs name, renamed since init, is named by its new name in the e2e job and in the api job, the stored answers keep theirs, and a second run has nothing to do", async () => {
  const { dir, answers } = await doneProject({ environments: LOCAL_FIRST });
  await apiPlanned(dir);
  assert.match(await readFile(join(dir, DEV), "utf8"), /\n {6}- run: omniqa test dev e2e --group "\$OMNIQA_GROUP" --env staging --pass-with-no-tests\n/, "the fixture's dev jobs name the deployed environment");
  const yaml = join(dir, ".omniqa", "product.yaml");
  await writeFile(yaml, (await readFile(yaml, "utf8")).replace("\n  staging:\n", "\n  stage:\n"));
  const r = await runCliWith(["add", "api"], dir, []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const dev = await readFile(join(dir, DEV), "utf8");
  assert.match(jobOf(dev), /\n {6}- run: omniqa test dev api --env stage --pass-with-no-tests\n/);
  assert.match(dev, /\n {8}run: omniqa test dev e2e --env stage --groups\n[^]*\n {6}- run: omniqa test dev e2e --group "\$OMNIQA_GROUP" --env stage --pass-with-no-tests\n/, "the job that lists the groups and the job of each group");
  const environments = LOCAL_FIRST.map((e) => (e.name === "staging" ? { ...e, name: "stage" } : e));
  assert.equal(dev, ciOf({ ...answers, environments, api: true })[DEV]);
  assert.doesNotMatch(r.stdout, /environments of/);
  const stored = await storedIn(dir);
  assert.deepEqual([stored?.api, stored?.environments], [true, answers.environments], "state.json keeps the environments init was answered with");
  const again = await runCliWith(["add", "api"], dir, []);
  assert.deepEqual([again.code, again.stdout], [0, NOTHING], again.stderr);
});

test("an environment name a CI job cannot take (stage eu) never reaches a CI file: they are written for the environments omniqa init was answered with, with a note", async () => {
  const { dir, answers } = await doneProject({ environments: LOCAL_FIRST });
  await apiPlanned(dir);
  const yaml = join(dir, ".omniqa", "product.yaml");
  await writeFile(yaml, (await readFile(yaml, "utf8")).replace("\n  staging:\n", "\n  stage eu:\n"));
  const r = await runCliWith(["add", "api"], dir, []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const dev = await readFile(join(dir, DEV), "utf8");
  assert.ok(!dev.includes("stage eu"), dev);
  assert.match(jobOf(dev), /\n {6}- run: omniqa test dev api --env staging --pass-with-no-tests\n/);
  assert.equal(dev, ciOf({ ...answers, api: true })[DEV]);
  assert.ok(flat(r.stdout).includes(" ! An environment of .omniqa/product.yaml has a name a CI job cannot take (letters, digits, ., _ and - only), so the CI files are written for the environments omniqa init was answered with. "), r.stdout);
});

test("the CI files follow the environments as they are now: a dev environment added since init changes no job, and a production deployed since init gets the tier's file init could not write, started by the workflow that starts the tiers; a second run has nothing to do", async () => {
  const added = await doneProject();
  await apiPlanned(added.dir);
  const yaml = join(added.dir, ".omniqa", "product.yaml");
  await writeFile(yaml, (await readFile(yaml, "utf8")).replace("\n  production:\n", "\n  preview:\n    url: https://preview.shop.example\n    tier: dev\n  production:\n"));
  const r = await runCliWith(["add", "api"], added.dir, []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  for (const rel of [MAIN, DEV, PROD]) assert.equal(await readFile(join(added.dir, rel), "utf8"), ciOf({ ...added.answers, api: true })[rel], rel);
  assert.doesNotMatch(r.stdout, /environments of/);

  const local: Answers["environments"] = [{ name: "staging", url: "https://staging.shop.example", tier: "dev", explore: true, mutations: true }, { name: "production", url: "http://localhost:3000", tier: "prod", explore: true, mutations: false }];
  const moved = await doneProject({ environments: local });
  await apiPlanned(moved.dir);
  assert.equal(existsSync(join(moved.dir, PROD)), false, "init wrote no file for a production on this machine");
  assert.doesNotMatch(await readFile(join(moved.dir, MAIN), "utf8"), /\n {2}prod:/, "and the workflow that starts the tiers starts dev alone");
  const movedYaml = join(moved.dir, ".omniqa", "product.yaml");
  await writeFile(movedYaml, (await readFile(movedYaml, "utf8")).replace("    url: http://localhost:3000\n", "    url: https://shop.example\n"));
  await commit(moved.dir);
  const deployed = await runCliWith(["add", "api"], moved.dir, []);
  assert.equal(deployed.code, 0, deployed.stdout + deployed.stderr);
  const want = ciOf({ ...moved.answers, environments: SHOP.environments, api: true });
  for (const rel of [MAIN, DEV, PROD]) assert.equal(await readFile(join(moved.dir, rel), "utf8"), want[rel], rel);
  assert.match(want[MAIN] as string, /\n {2}prod:\n {4}uses: \.\/\.github\/workflows\/omniqa-prod\.yml\n/, "the workflow that starts the tiers, OmniQA's own, now starts prod");
  assert.ok(deployed.stdout.includes("    omniqa.config.ts                   scope: api: true\n    .github/workflows/omniqa.yml       a job per tier, which starts the tier's file\n    .github/workflows/omniqa-dev.yml   an api job\n    .github/workflows/omniqa-prod.yml  the prod tier's jobs: e2e, api\n"), deployed.stdout);
  const again = await runCliWith(["add", "api"], moved.dir, []);
  assert.deepEqual([again.code, again.stdout], [0, NOTHING], again.stderr);
});

test("on GitLab the file of what a group's job runs is its tier's: omniqa add api writes it where a project has none (one of before the groups), since the tier's file leads to it, and not where nothing starts the tier", async () => {
  const GROUPS = [".omniqa/ci/dev-e2e.yml", ".omniqa/ci/prod-e2e.yml"];
  const { dir, answers } = await doneProject({ ci: "gitlab" });
  await apiPlanned(dir);
  await gitIn(dir, "rm", "-q", ...GROUPS);
  await commit(dir);
  const r = await runCliWith(["add", "api"], dir, []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const want = ciOf({ ...answers, api: true });
  assert.deepEqual(Object.keys(want), [".omniqa/ci/gitlab-ci.yml", ".omniqa/ci/dev.yml", GROUPS[0], ".omniqa/ci/prod.yml", GROUPS[1]]);
  for (const rel of Object.keys(want)) assert.equal(await readFile(join(dir, rel), "utf8"), want[rel], rel);
  assert.ok(flat(r.stdout).includes(" .omniqa/ci/dev.yml an api job .omniqa/ci/dev-e2e.yml what the job of a group of the dev tier's e2e tests runs .omniqa/ci/prod.yml an api job .omniqa/ci/prod-e2e.yml what the job of a group of the prod tier's e2e tests runs "), r.stdout);
  assert.doesNotMatch(r.stdout, /was changed since/);
  await commit(dir);
  const again = await runCliWith(["add", "api"], dir, []);
  assert.deepEqual([again.code, again.stdout], [0, NOTHING], again.stderr);

  // The file that starts the tiers is gone: the project moved off this CI, and no file of a tier is written back.
  const moved = await doneProject({ ci: "gitlab" });
  await apiPlanned(moved.dir);
  await gitIn(moved.dir, "rm", "-q", ".omniqa/ci/gitlab-ci.yml", ".omniqa/ci/dev.yml", ".omniqa/ci/prod.yml", ...GROUPS);
  await commit(moved.dir);
  const left = await runCliWith(["add", "api"], moved.dir, []);
  assert.equal(left.code, 0, left.stdout + left.stderr);
  assert.ok(!existsSync(join(moved.dir, ".omniqa", "ci")), left.stdout);
});

/** A GitLab tier's file as an earlier version wrote it: one job for all of the tier's e2e tests. */
const oneJobTier = (tier: string): string => `e2e:\n  image: buildpack-deps:resolute-scm\n  rules:\n    - if: $CI_PIPELINE_SOURCE == "parent_pipeline"\n  script:\n    - omniqa test ${tier} e2e --pass-with-no-tests\n`;

test("a GitLab tier's file of before the groups: left as it is at the question, it gets no file of a group's job beside it, which nothing in it would lead to; replaced, it gets one", async () => {
  const GROUPS = [".omniqa/ci/dev-e2e.yml", ".omniqa/ci/prod-e2e.yml"];
  const TIERS = [".omniqa/ci/dev.yml", ".omniqa/ci/prod.yml"];
  const old = async (): Promise<{ dir: string; answers: Answers }> => {
    const p = await doneProject({ ci: "gitlab" });
    await apiPlanned(p.dir);
    await gitIn(p.dir, "rm", "-q", ...GROUPS);
    await writeFile(join(p.dir, TIERS[0] as string), oneJobTier("dev"));
    await writeFile(join(p.dir, TIERS[1] as string), oneJobTier("prod"));
    await commit(p.dir);
    return p;
  };
  const left = await old();
  const kept = await runCliWith(["add", "api"], left.dir, []);
  assert.equal(kept.code, 0, kept.stdout + kept.stderr);
  assert.ok(kept.stdout.includes("\n  .omniqa/ci/dev.yml was changed since OmniQA wrote it.\n") && kept.stdout.includes("\n  .omniqa/ci/prod.yml was changed since OmniQA wrote it.\n"), kept.stdout);
  assert.deepEqual([await readFile(join(left.dir, TIERS[0] as string), "utf8"), await readFile(join(left.dir, TIERS[1] as string), "utf8")], [oneJobTier("dev"), oneJobTier("prod")]);
  for (const rel of GROUPS) assert.equal(existsSync(join(left.dir, rel)), false, `${rel}: the tier's file lists no groups, so nothing leads to it`);
  assert.doesNotMatch(kept.stdout, /-e2e\.yml/, kept.stdout);

  const replaced = await old();
  const one = await runCliWith(["add", "api"], replaced.dir, ["1", "1"]);
  assert.equal(one.code, 0, one.stdout + one.stderr);
  const want = ciOf({ ...replaced.answers, api: true });
  for (const rel of [...TIERS, ...GROUPS]) assert.equal(await readFile(join(replaced.dir, rel), "utf8"), want[rel], rel);
  assert.ok(flat(one.stdout).includes(" .omniqa/ci/dev-e2e.yml what the job of a group of the dev tier's e2e tests runs ") && flat(one.stdout).includes(" .omniqa/ci/prod-e2e.yml what the job of a group of the prod tier's e2e tests runs "), one.stdout);
});

test("a run that only records the stored answers changed state.json, which git keeps: with the scope and the CI files set by hand, omniqa add api ends with the To do, and a second run has nothing to do", async () => {
  const { dir, answers } = await doneProject();
  await apiPlanned(dir);
  await scopeByHand(dir, "  scope: { e2e: true, api: true },\n");
  for (const [rel, content] of Object.entries(ciOf({ ...answers, api: true }))) await writeFile(join(dir, rel), content);
  await commit(dir);
  assert.equal((await storedIn(dir))?.api, false, "the stored answers still say the kind is off");
  const r = await runCli(["add", "api"], dir);
  assert.deepEqual([r.code, r.stdout], [0, TO_DO], r.stderr);
  assert.equal((await storedIn(dir))?.api, true);
  const again = await runCli(["add", "api"], dir);
  assert.deepEqual([again.code, again.stdout], [0, NOTHING], again.stderr);
});

test("the workflows of a project that moved off this CI are not written back: the note names the tiers' files nothing would start, and no job, since each tier has its own; a tier's file alone gone, with the workflow that starts it still there, is written again", async () => {
  const { dir } = await doneProject();
  await apiPlanned(dir);
  for (const rel of [MAIN, DEV, PROD]) await gitIn(dir, "rm", "-q", rel);
  await commit(dir);
  const r = await runCliWith(["add", "api"], dir, []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  for (const rel of [MAIN, DEV, PROD]) assert.equal(existsSync(join(dir, rel)), false, rel);
  assert.ok(flat(r.stdout).includes(" ! .github/workflows/omniqa.yml is not there, so it is not written. .github/workflows/omniqa-dev.yml, .github/workflows/omniqa-prod.yml are not written either: nothing would start them. "), r.stdout);
  assert.doesNotMatch(r.stdout, /Its api job|was changed since/);

  // The file that starts the tier is there and names the tier's file: without it the workflow does not start at all.
  const one = await doneProject();
  await apiPlanned(one.dir);
  await gitIn(one.dir, "rm", "-q", PROD);
  await commit(one.dir);
  const back = await runCliWith(["add", "api"], one.dir, []);
  assert.equal(back.code, 0, back.stdout + back.stderr);
  assert.equal(await readFile(join(one.dir, PROD), "utf8"), ciOf({ ...one.answers, api: true })[PROD]);
  assert.ok(back.stdout.includes("    .github/workflows/omniqa-dev.yml   an api job\n    .github/workflows/omniqa-prod.yml  the prod tier's jobs: e2e, api\n"), back.stdout);
});

test("a project whose workflow is of before the tiers: omniqa add api asks about it, leaves it, writes no tier's file and names the files it does not start; 1 writes the workflow that starts the tiers and each tier's file", async () => {
  const OLD = "name: omniqa\non:\n  push:\n    paths:\n      - tests/**/*.ts\njobs:\n  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: omniqa test e2e --pass-with-no-tests\n";
  const old = async (): Promise<{ dir: string; answers: Answers }> => {
    const p = await doneProject();
    await apiPlanned(p.dir);
    for (const rel of [DEV, PROD]) await gitIn(p.dir, "rm", "-q", rel);
    await writeFile(join(p.dir, MAIN), OLD);
    await commit(p.dir);
    return p;
  };
  const left = await old();
  const want = ciOf({ ...left.answers, api: true });
  const kept = await runCliWith(["add", "api"], left.dir, []);
  assert.equal(kept.code, 0, kept.stdout + kept.stderr);
  assert.ok(kept.stdout.includes("\n  .github/workflows/omniqa.yml was changed since OmniQA wrote it.\n"), kept.stdout);
  assert.equal(await readFile(join(left.dir, MAIN), "utf8"), OLD);
  for (const rel of [DEV, PROD]) assert.equal(existsSync(join(left.dir, rel)), false, `${rel}: nothing would start it`);
  assert.ok(flat(kept.stdout).includes(" ! .github/workflows/omniqa.yml is left as it is. .github/workflows/omniqa-dev.yml, .github/workflows/omniqa-prod.yml are not written: that file does not start them. "), kept.stdout);
  assert.doesNotMatch(kept.stdout, /Its api job/, "a tier has an api job each: none is printed under the file that starts neither");

  const replaced = await old();
  const one = await runCliWith(["add", "api"], replaced.dir, ["1"]);
  assert.equal(one.code, 0, one.stdout + one.stderr);
  for (const rel of [MAIN, DEV, PROD]) assert.equal(await readFile(join(replaced.dir, rel), "utf8"), want[rel], rel);
  assert.ok(one.stdout.includes("    .github/workflows/omniqa.yml       a job per tier, which starts the tier's file\n    .github/workflows/omniqa-dev.yml   the dev tier's jobs: e2e, api\n    .github/workflows/omniqa-prod.yml  the prod tier's jobs: e2e, api\n"), one.stdout);
});

test("a project that keeps no answers of omniqa init has its setting made and its CI files left, with a note; a run with nothing to change prints the note and no To do", async () => {
  const { dir } = await doneProject();
  await apiPlanned(dir);
  const state = await readState(dir);
  await writeState(dir, { ...state, onboarding: { stage: "done", updatedAt: state.onboarding?.updatedAt ?? new Date().toISOString() } });
  const workflows = await Promise.all([MAIN, DEV, PROD].map((rel) => readFile(join(dir, rel), "utf8")));
  const note = " ! This project keeps no answers of omniqa init, so its CI files are left as they are: an api job runs omniqa test <tier> api --pass-with-no-tests beside the tier's e2e job, and needs no token to push (docs/reference.md describes the jobs omniqa init writes). ";
  const first = await runCliWith(["add", "api"], dir, []);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.match(await readFile(join(dir, "omniqa.config.ts"), "utf8"), /\n {2}scope: \{ e2e: true, api: true \},\n/);
  assert.deepEqual(await Promise.all([MAIN, DEV, PROD].map((rel) => readFile(join(dir, rel), "utf8"))), workflows);
  assert.ok(flat(first.stdout).includes(note), first.stdout);
  assert.ok(first.stdout.endsWith(TO_DO), first.stdout);
  const again = await runCliWith(["add", "api"], dir, []);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.ok(flat(again.stdout).includes(note), again.stdout);
  assert.doesNotMatch(again.stdout, /To do/);
});

test("withScope sets visual as it sets api: on the line init wrote, the other keys kept", () => {
  assert.equal(withScope("  // scope: { e2e: true, api: false },\n", "visual"), "  scope: { e2e: true, api: false, visual: true },\n");
  assert.equal(withScope("  scope: { e2e: true, api: true },\n", "visual"), "  scope: { e2e: true, api: true, visual: true },\n");
  assert.equal(withScope("  scope: { e2e: true, visual: false },\n", "visual"), "  scope: { e2e: true, visual: true },\n");
});

test("the schedule's To do: the times where the pages file has none, the webhook where the environment lacks it, and omniqa serve", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-schedule-"));
  const serve = "omniqa serve   # keep it running on this machine: it runs the schedule and serves the reports with Accept";
  assert.deepEqual(await scheduleToDos(dir, "OMNIQA_TEST_HOOK"), ["set when the visual tests run: schedule: in .omniqa/visual-pages.yaml, each project's times of day, as desktop: [10:30]", "add OMNIQA_TEST_HOOK=<url> to .env: a Slack message after each scheduled run; api.slack.com/apps → Create New App → Incoming Webhooks → Activate → Add New Webhook to Workspace → pick the channel → copy the URL", serve]);
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, ".omniqa", "visual-pages.yaml"), "schedule:\n  desktop: []\n");
  await writeFile(join(dir, ".env"), "OMNIQA_TEST_HOOK=https://hooks.example/T/B/x\n");
  assert.equal((await scheduleToDos(dir, "OMNIQA_TEST_HOOK")).length, 2, "a project without times is no schedule");
  await writeFile(join(dir, ".omniqa", "visual-pages.yaml"), "schedule:\n  desktop: [10:30]\n");
  assert.deepEqual(await scheduleToDos(dir, "OMNIQA_TEST_HOOK"), [serve]);
  // In Docker: Docker, the project on another machine, and compose up in place of omniqa serve.
  const docker = ["Docker on the machine that runs the visual tests, this one or another: Docker Desktop on a Mac or Windows, Docker Engine on Linux (docs.docker.com/get-started/get-docker)", "another machine: git clone this project's repository there, and copy .env to its folder", "docker compose -f .omniqa/serve/compose.yaml up -d   # in the project's folder there: it runs the schedule, starts again with Docker and serves the reports on http://127.0.0.1:8788 (docs/install.md: Visual tests in Docker)"];
  assert.deepEqual(await scheduleToDos(dir, "OMNIQA_TEST_HOOK", true), docker);
  await mkdir(join(dir, ".omniqa", "visual", "staging", "desktop", "baseline"), { recursive: true });
  assert.deepEqual(await scheduleToDos(dir, "OMNIQA_TEST_HOOK", true), [...docker.slice(0, 2), "rm -rf .omniqa/visual   # with Docker on this machine: the baselines taken here outside it do not match its Chrome, and its first run takes its own", ...docker.slice(2)]);
});

test("init with visual tests writes the scope, the pages file of the answer and .omniqa/visual/ among the lines git ignores", async () => {
  const files = render({ ...SHOP, visual: { sitemap: false } }, PLACE);
  assert.ok(files["omniqa.config.ts"]?.includes("  scope: { e2e: true, api: false, visual: true },\n"));
  assert.match(files[".omniqa/visual-pages.yaml"] ?? "", /\nsitemap: false {7}# only the pages below\npages:\n {2}- \/\n/);
  assert.equal(render(SHOP, PLACE)[".omniqa/visual-pages.yaml"], undefined, "no visual tests, no pages file");
  assert.ok(files[".omniqa/visual-pages.yaml"]?.includes(`\ntimezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`), "the schedule keeps the zone of the machine that wrote it");
  const { dir } = await doneProject({ visual: { sitemap: true } });
  assert.equal((await loadConfig(dir)).scope.visual, true);
});

/** The compose file init writes for `a`, read. */
const compose = (a: Answers) => parseYaml(render(a, PLACE)[".omniqa/serve/compose.yaml"] ?? "") as { name: string; services: { omniqa: { ports: string[] } } };

test(".omniqa/serve/compose.yaml is named after the product, publishes the reports on 127.0.0.1 alone, and the webhooks' port where the project has a changelog", () => {
  assert.deepEqual([compose(SHOP).name, compose(SHOP).services.omniqa.ports], ["omniqa-shop", ["127.0.0.1:8788:8788"]]);
  assert.deepEqual(compose({ ...SHOP, ...SHIPPED }).services.omniqa.ports, ["127.0.0.1:8788:8788", "8787:8787"]);
  assert.equal(compose({ ...SHOP, name: "Shop & Co. (EU)" }).name, "omniqa-shop-co-eu", "a name compose takes: lowercase letters, digits and dashes");
});

test("omniqa add visual sets the scope, writes the pages file of the answer, keeps .omniqa/visual/ out of git and says what code closes; a second run has nothing to do", async () => {
  const { dir } = await doneProject();
  const r = await runCliWith(["add", "visual"], dir, ["3", "2"], { SLACK_WEBHOOK_URL: "" });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("Pages of the visual tests") && r.stdout.includes("please answer 1 for the sitemap or 2 for a list"), r.stdout);
  assert.ok((await readFile(join(dir, "omniqa.config.ts"), "utf8")).includes("  scope: { e2e: true, api: false, visual: true },\n"));
  assert.match(await readFile(join(dir, ".omniqa", "visual-pages.yaml"), "utf8"), /\nsitemap: false /);
  assert.ok((await readFile(join(dir, ".gitignore"), "utf8")).split("\n").includes(".omniqa/visual/"));
  assert.ok(flat(r.stdout).includes(HOOKS_NOTE), "the note on .omniqa/visual-hooks.ts");
  assert.ok(flat(r.stdout).includes("1 list the pages visual tests capture under pages: in .omniqa/visual-pages.yaml 2 add OPENROUTER_API_KEY=<your key> to .env: the visual tests' models; a key is made at openrouter.ai/keys"), r.stdout);
  assert.ok(r.stdout.includes("Where will the visual tests run?"), r.stdout);
  assert.ok(flat(r.stdout).includes("4 set when the visual tests run: schedule: in .omniqa/visual-pages.yaml, each project's times of day, as desktop: [10:30] 5 add SLACK_WEBHOOK_URL=<url> to .env: a Slack message after each scheduled run; api.slack.com/apps → Create New App → Incoming Webhooks → Activate → Add New Webhook to Workspace → pick the channel → copy the URL 6 omniqa serve # keep it running on this machine: it runs the schedule and serves the reports with Accept 7 commit and push what changed"), r.stdout);
  const config = await loadConfig(dir);
  assert.deepEqual(config.models.visual, { provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", model: "deepseek/deepseek-v4.1-flash-1017", effort: "low", hosts: ["inference-net/fp8", "pareto-inference/fp8", "primalabs"], deadline: 125, fallback: [{ model: "deepseek/deepseek-v4.1-flash-1017", effort: "none", hosts: ["deepinfra"], deadline: 95 }, { model: "~moonshotai/kimi-latest", effort: "low", hosts: ["parasail", "atlas-cloud", "streamlake"], deadline: 125 }] }, "the visual roles on their own models, as init writes them");
  assert.deepEqual([config.models.visualProber?.model, config.models.visualProber?.effort, config.models.visualConfirmer?.model, config.models.default.model], ["~deepseek/deepseek-flash-latest", "none", "~moonshotai/kimi-latest", SHOP.models.default.model]);
  assert.ok(flat(r.stdout).includes("omniqa.config.ts models: visual, visualProber and visualConfirmer on their own models, on OpenRouter"), r.stdout);
  assert.deepEqual((await readState(dir)).onboarding?.answers?.visual, { sitemap: false, devices: ["desktop"], docker: false }, "omniqa init --force asks with visual on");
  assert.ok(r.stdout.includes("Devices of the visual tests"), r.stdout);
  assert.match(await readFile(join(dir, ".omniqa", "visual-pages.yaml"), "utf8"), /\ndevices: \[desktop\] /, "Enter keeps desktop");
  await commit(dir);
  const again = await runCli(["add", "visual"], dir);
  assert.deepEqual([again.code, again.stdout], [0, "omniqa add: nothing to do: visual is set up\n"]);

  // A models block on one line is not where init writes the roles: they are printed to paste.
  const other = await doneProject();
  const file = join(other.dir, "omniqa.config.ts");
  await writeFile(file, (await readFile(file, "utf8")).replace(/ {2}models: \{\n[\s\S]*?\n {2}\},\n/, '  models: { default: { provider: "openai-compatible", model: "fake", baseUrl: "http://127.0.0.1:1/v1" } },\n'));
  const enter = await runCliWith(["add", "visual"], other.dir, [""]);
  assert.equal(enter.code, 0, enter.stderr);
  assert.match(await readFile(join(other.dir, ".omniqa", "visual-pages.yaml"), "utf8"), /\nsitemap: true /, "Enter takes the sitemap");
  assert.ok(!flat(enter.stdout).includes("list the pages"), "a sitemap needs no list");
  assert.equal((await loadConfig(other.dir)).models.visual, undefined);
  assert.ok(flat(enter.stdout).includes(`omniqa.config.ts could not be edited there; the visual tests' models, as omniqa init writes them:`) && enter.stdout.includes('    visual: { provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", model: "deepseek/deepseek-v4.1-flash-1017"'), enter.stdout);
  assert.ok(flat(enter.stdout).includes("1 paste the visual roles above into models: in omniqa.config.ts 2 add OPENROUTER_API_KEY=<your key> to .env"), enter.stdout);

  // In Docker, on a project of an OmniQA that wrote no compose file: it is written, and its steps replace this machine's.
  const older = await doneProject();
  await rm(join(older.dir, ".omniqa", "serve", "compose.yaml"));
  const docker = await runCliWith(["add", "visual"], older.dir, ["", "", "2"], { SLACK_WEBHOOK_URL: "" });
  assert.equal(docker.code, 0, docker.stderr);
  assert.equal((parseYaml(await readFile(join(older.dir, ".omniqa", "serve", "compose.yaml"), "utf8")) as { name: string }).name, "omniqa-shop");
  assert.ok(flat(docker.stdout).includes(".omniqa/serve/compose.yaml omniqa serve in Docker"), docker.stdout);
  assert.match(flat(docker.stdout), / \d+ Docker on the machine that runs the visual tests, this one or another: .*? \d+ docker compose -f \.omniqa\/serve\/compose\.yaml up -d # in the project's folder there: .*? \d+ commit and push what changed/, docker.stdout);
  assert.ok(!flat(docker.stdout).includes("omniqa test visual # the first run on this machine") && !flat(docker.stdout).includes("omniqa serve # keep it running"), "not this machine's steps");
  assert.deepEqual((await readState(older.dir)).onboarding?.answers?.visual, { sitemap: true, devices: ["desktop"], docker: true });
});

test("withProject turns on the project line init wrote for a device, and is undefined where the file has no such line", () => {
  const lines = '  projects: [\n    { name: "desktop" },\n    // { name: "mobile", device: "iPhone 17" },   // any vendored device descriptor\n  ],\n';
  assert.equal(withProject(lines, "mobile"), '  projects: [\n    { name: "desktop" },\n    { name: "mobile", device: "iPhone 17" },   // any vendored device descriptor\n  ],\n');
  assert.equal(withProject('    // { name: "desktop" },\n', "desktop"), '    { name: "desktop" },\n');
  assert.equal(withProject(lines, "desktop"), undefined, "a live line is no line to turn on");
  assert.equal(withProject('    // { name: "mobile-web", android: {} },\n', "mobile"), undefined, "another project whose name starts alike");
});

test("omniqa add visual asks the devices of the visual tests: the pages file names them, the project of one the config has commented is turned on, the answer is stored; a config without the line gets the line to write", async () => {
  const { dir } = await doneProject();
  const r = await runCliWith(["add", "visual"], dir, ["", "4", "both", ""], { SLACK_WEBHOOK_URL: "" });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(flat(r.stdout).includes("Devices of the visual tests 1 desktop every page in a desktop browser window 2 mobile every page on the phone: the iPhone 17, emulated on the pinned Chrome 3 both every page on each"), r.stdout);
  assert.ok(r.stdout.includes("please answer 1 for desktop, 2 for mobile or 3 for both"), r.stdout);
  assert.match(await readFile(join(dir, ".omniqa", "visual-pages.yaml"), "utf8"), /\ndevices: \[desktop, mobile\] +# the projects of omniqa\.config\.ts the pages are captured on\n/);
  assert.deepEqual((await loadConfig(dir)).projects, [{ name: "desktop" }, { name: "mobile", device: "iPhone 17" }]);
  assert.ok(flat(r.stdout).includes("omniqa.config.ts projects: mobile on, for the visual tests' pages; an e2e test runs on it once it carries *mobile (the plan's page turns it on for a case)"), r.stdout);
  assert.deepEqual((await readState(dir)).onboarding?.answers?.visual, { sitemap: true, devices: ["desktop", "mobile"], docker: false });
  assert.ok(flat(r.stdout).includes("each project's times of day, as desktop: [10:30]"), r.stdout);

  // The phone alone, in a config whose owner removed init's line: nothing is guessed, the line to write is a To do, and the schedule's example names the phone.
  const other = await doneProject();
  const file = join(other.dir, "omniqa.config.ts");
  const before = (await readFile(file, "utf8")).replace(/^ *\/\/ \{ name: "mobile", device: "iPhone 17" \}[^\n]*\n/m, "");
  await writeFile(file, before);
  const phone = await runCliWith(["add", "visual"], other.dir, ["", "2", ""], { SLACK_WEBHOOK_URL: "" });
  assert.equal(phone.code, 0, phone.stderr);
  assert.match(await readFile(join(other.dir, ".omniqa", "visual-pages.yaml"), "utf8"), /\ndevices: \[mobile\] /);
  assert.deepEqual((await loadConfig(other.dir)).projects, [{ name: "desktop" }]);
  assert.ok(flat(phone.stdout).includes('1 add { name: "mobile", device: "iPhone 17" } to projects: in omniqa.config.ts: the phone the visual tests\' pages are captured on'), phone.stdout);
  assert.ok(flat(phone.stdout).includes("each project's times of day, as mobile: [10:30]"), phone.stdout);
  assert.deepEqual((await readState(other.dir)).onboarding?.answers?.visual, { sitemap: true, devices: ["mobile"], docker: false });
});
