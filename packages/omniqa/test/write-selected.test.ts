import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildPlan, parsePlan, renderProposals, writePlan } from "@omniqa/core";
import { fakeGitHub, fakeModelServer, fakeProject, gitIn, gitProject, runCli, shopSite, type FakeGitHub, type FakeModelServer } from "./helpers.ts";

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });
const approve = { verdict: "approve", feedback: "", evidence: "fine" };
const pc = (title: string, tiers: ("dev" | "prod")[], mutating = false) => ({ title, type: "e2e" as const, priority: "P1" as const, tier: tiers.at(-1) as "dev" | "prod", tags: [], mutating, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] });
/** The writer's round for a flow of one step and one claim: the session, then the test. */
const round = (intent: string, claim: string) => [decide("open_session", {}), decide("do", { intent }), decide("assert", { claim }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "do", value: intent }, { kind: "assert", value: claim }] }), done("written")];
const BRANCH = "omniqa/sync-20261112-101500-abc1234";
const REPORT = "# Sync: push on o/web (abc1234..def5678): 1 commit, 1 file\n\n## Log\n";
const TOKEN = { FAKE_TOKEN: "t" };

let site: Awaited<ReturnType<typeof shopSite>>;
let models: FakeModelServer;
let github: FakeGitHub;
let project: string;
let remote: string;
const planCases = async () => parsePlan(await readFile(join(project, "tests", "plan.md"), "utf8")).suites[0]!.cases;
const head = () => gitIn(remote, "rev-parse", BRANCH);
/** The description as the sync wrote it for these cases, then as the user left it: `unticked` cleared, the last box ticked unless `submit` is false. */
const chosen = (ids: string[], o: { env: string; unticked?: string[]; submit?: boolean }, titles: Record<string, string>) => {
  let text = renderProposals({ cases: ids.map((id) => ({ id, title: titles[id] as string })), leftOut: [], request: "pull request", submit: "box", env: o.env });
  for (const id of o.unticked ?? []) text = text.replace(`- [x] \`${id}\``, `- [ ] \`${id}\``);
  if (o.submit !== false) text = text.replace("- [ ] **Write the selected tests**", "- [x] **Write the selected tests**");
  return `${text}\n\n${REPORT}`;
};
const TITLES = { "shop-1": "A guest adds a widget to the cart and sees it counted", "shop-2": "A guest opens the about page from the home page", "shop-3": "A guest reads the about page on the live site", "shop-4": "A guest adds two widgets to the cart" };

before(async () => {
  site = await shopSite();
  models = await fakeModelServer();
  project = await fakeProject(site.url, models);
  github = await fakeGitHub(project);
  await writeFile(join(project, "omniqa.config.ts"), `import { defineConfig } from "omniqa";
export default defineConfig({ models: { default: { provider: "openai-compatible", model: "fake", baseUrl: ${JSON.stringify(models.url)}, apiKeyEnv: "OPENAI_API_KEY" } }, gitHosts: { github: { url: ${JSON.stringify(github.url)}, tokenEnv: "FAKE_TOKEN" } } });
`);
  await writeFile(join(project, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: true }\n  live: { url: ${site.url}, tier: production, explore: true, replay: true }\n`);
  await mkdir(join(project, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(project, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n<!-- knowledge: no-repo 2026-11-12T00:00:00.000Z -->\n\n### Page\n\n- route: /\n- url: ${site.url}/\n- title: Shop\n\n### Elements\n\ne1 | link | About\ne2 | button | Add to cart\n`);
  await writePlan(join(project, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [pc(TITLES["shop-1"], ["dev"], true), pc(TITLES["shop-2"], ["dev"]), pc(TITLES["shop-3"], ["prod"]), pc(TITLES["shop-4"], ["dev"], true)] }] }, { product: "Shop", date: "2026-11-12" }));
  // the branch a sync opened its pull request from, checked out as the job checks it out
  remote = await gitProject(project);
  await gitIn(project, "checkout", "-q", "-b", BRANCH);
  await gitIn(project, "push", "-q", "origin", BRANCH);
  await gitIn(project, "remote", "set-url", "origin", "https://github.com/o/qa.git");
  await gitIn(project, "remote", "set-url", "--push", "origin", remote);
  github.opened.push({ title: "sync: push on o/web", head: BRANCH, base: "main", body: "" });
});
after(async () => {
  site.close();
  await models.close();
  await github.close();
});

test("omniqa write --selected writes the ticked case into the pull request's branch, marks the unticked one skipped, and the section says what became of each; no second pull request", async () => {
  github.opened[0]!.body = chosen(["shop-1", "shop-2"], { env: "staging", unticked: ["shop-2"] }, TITLES);
  models.script("write-tests", round('click "Add to cart"', "the cart shows one item"));
  models.script("review-tests", [approve]);
  const was = await head();
  const r = await runCli(["write", "--selected"], project, TOKEN);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^selected on http:\/\/x\/o\/qa\/pull\/1: write shop-1; decline shop-2\nwrite: 1 case on staging \(desktop\); budget 400 model calls\n/);
  assert.match(r.stdout, new RegExp(`\\nshop-1: written tests/dev/e2e/shop\\.e2e\\.ts [^\\n]+\\n[\\s\\S]*\\nomniqa persist: committed [0-9a-f]{7} on ${BRANCH}\\nhttp://x/o/qa/pull/1 says what became of each case\\n$`));
  assert.deepEqual((await planCases()).slice(0, 2).map((c) => [c.id, c.status]), [["shop-1", "written"], ["shop-2", "skipped"]]);
  assert.notEqual(await head(), was, "one commit on the branch the pull request comes from");
  assert.match(await gitIn(remote, "log", "-1", "--format=%B", BRANCH), /^test: write 1 proposed case \(shop-1\)\n\nwrite: 1 case on staging [\s\S]*\ndeclined on http:\/\/x\/o\/qa\/pull\/1: shop-2$/, "the commit says what was written and what was declined");
  assert.equal(await gitIn(remote, "ls-tree", "--name-only", "-r", BRANCH, "--", "tests/dev/e2e/shop.e2e.ts", "tests/__recordings__/dev/e2e/shop.json", "tests/plan.md"), "tests/__recordings__/dev/e2e/shop.json\ntests/dev/e2e/shop.e2e.ts\ntests/plan.md");
  assert.match(await gitIn(remote, "show", `${BRANCH}:tests/plan.md`), /\| shop-2 \|[^\n]*\| skipped \|/, "the declined case travels as skipped: it is not proposed again");
  assert.equal(github.opened.length, 1, "never a second pull request");
  assert.equal(github.opened[0]!.body, `<!-- omniqa:proposals done -->\n## Proposed tests\n\n- \`shop-1\` written: tests/dev/e2e/shop.e2e.ts, passed on staging\n- \`shop-2\` declined\n<!-- /omniqa:proposals -->\n\n${REPORT}`);
});

test("a section that is done, a last box that is not ticked and a dry run write nothing; the selection flags and --no-persist are refused", async () => {
  const was = await head();
  const calls = models.calls.length;
  const again = await runCli(["write", "--selected"], project, TOKEN);
  assert.deepEqual([again.code, again.stdout], [0, "nothing to write: this pull request has no open proposals\n"], again.stderr);
  github.opened[0]!.body = chosen(["shop-4"], { env: "staging", submit: false }, TITLES);
  const unticked = await runCli(["write", "--selected"], project, TOKEN);
  assert.deepEqual([unticked.code, unticked.stdout], [0, 'nothing to write: tick "Write the selected tests"\n'], unticked.stderr);
  github.opened[0]!.body = chosen(["shop-4", "shop-3"], { env: "staging", unticked: ["shop-3"] }, TITLES);
  const dry = await runCli(["write", "--selected", "--dry-run"], project, TOKEN);
  assert.deepEqual([dry.code, dry.stdout], [0, "selected on http://x/o/qa/pull/1: write shop-4; decline shop-3\ndry run: nothing written\n"], dry.stderr);
  assert.deepEqual([await head(), models.calls.length, (await planCases()).map((c) => c.status).join(" ")], [was, calls, "written skipped planned planned"], "nothing committed, no model call, the plan as it was");
  assert.ok(github.opened[0]!.body.startsWith("<!-- omniqa:proposals env=staging -->"), "the choice is still open");
  // A section whose list is gone (somebody tidied the description) with the last box ticked: nothing to write, and the
  // section is left as it is. It was replaced by a block that said the choice was made, of nothing.
  const listless = chosen(["shop-4"], { env: "staging" }, TITLES).split("\n").filter((line) => !line.includes("`shop-4`")).join("\n");
  assert.match(listless, /- \[x\] \*\*Write the selected tests\*\*/);
  github.opened[0]!.body = listless;
  const empty = await runCli(["write", "--selected"], project, TOKEN);
  assert.deepEqual([empty.code, empty.stdout], [0, "nothing to write: the section of this pull request lists no case\n"], empty.stderr);
  assert.equal(github.opened[0]!.body, listless, "the description is as it was");
  github.opened[0]!.body = chosen(["shop-4", "shop-3"], { env: "staging", unticked: ["shop-3"] }, TITLES);
  for (const flag of [["--case", "shop-4"], ["--suite", "shop"], ["--no-persist"]]) {
    const refused = await runCli(["write", "--selected", ...flag], project, TOKEN);
    assert.deepEqual([refused.code, refused.stderr], [1, `omniqa write: --selected takes the cases from the pull request and commits on its branch; drop ${flag[0]}\n`]);
  }
  const noToken = await runCli(["write", "--selected"], project);
  assert.deepEqual([noToken.code, noToken.stderr], [1, "omniqa write: FAKE_TOKEN is not set; the github git host needs it\n"]);
});

test("a case written on a production-tier environment still lands on the pull request's branch; a case the writer gave up on needs a human and says why; one that is no planned case any more is named, not rewritten", async () => {
  // shop-3 runs on production only and the section names live; the writer gives up on shop-4; shop-1 was written by the first run
  github.opened[0]!.body = chosen(["shop-1", "shop-3", "shop-4", "shop-9"], { env: "live" }, { ...TITLES, "shop-9": "A case the plan never had" });
  // the dev-tier case comes first in writing order
  models.script("write-tests", [done("the cart never counts two"), ...round('click "About"', "the page says About us")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--selected"], project, TOKEN);
  // shop-4 was chosen and its writer gave up: the commit and the description are made, and a case that needs a human fails no job.
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^selected on http:\/\/x\/o\/qa\/pull\/1: write shop-3, shop-4; decline none\nwrite: 2 cases on staging and live \(desktop\); /, "the dev-tier case is walked on the dev tier, the production-only one where the section says");
  assert.match(r.stdout, new RegExp(`\\nomniqa persist: committed [0-9a-f]{7} on ${BRANCH}\\n`), "a pull request's branch takes the commit, also after a run on production");
  assert.equal(github.opened.length, 1);
  assert.match(await gitIn(remote, "log", "-1", "--format=%s", BRANCH), /^test: write 1 proposed case \(shop-3\)$/);
  assert.equal(github.opened[0]!.body, [
    "<!-- omniqa:proposals done -->",
    "## Proposed tests",
    "",
    "- `shop-1` not written: it is written in tests/plan.md",
    "- `shop-3` written: tests/prod/e2e/shop.e2e.ts, passed on live",
    "- `shop-4` needs a human: the writer finished without writing a test (done): the cart never counts two",
    "- `shop-9` not written: tests/plan.md has no such case",
    "<!-- /omniqa:proposals -->",
    "",
    REPORT,
  ].join("\n"));
  assert.deepEqual((await planCases()).map((c) => [c.id, c.status]), [["shop-1", "written"], ["shop-2", "skipped"], ["shop-3", "written"], ["shop-4", "needs-human"]]);
});

test("without an open pull request from the branch --selected says so and writes nothing", async () => {
  github.opened[0]!.head = "omniqa/sync-another";
  const none = await runCli(["write", "--selected"], project, TOKEN);
  assert.deepEqual([none.code, none.stderr], [1, `omniqa write: no open pull request from ${BRANCH}\n`]);
  github.opened[0]!.head = BRANCH;
});
