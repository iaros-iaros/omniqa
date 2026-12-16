import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { readKnowledgeStamp, readState, recordOnboarding, type Scheme } from "@omniqa/core";
import type { CrawlResult } from "@omniqa/web";
import { fixtureRepo } from "../../core/test/dissect-fixture.ts";
import { catalogSite, type CatalogSite } from "../../web/test/catalog-site.ts";
import { fakeModelServer, fakeProject, gitIn, runCli, runCliWith, shopSite, type FakeModelServer } from "./helpers.ts";
import { crawlTarget, gatherHosts, noCrawl } from "../src/commands/knowledge.ts";
import { stageStopped } from "../src/commands/plan.ts";
import { parseProduct } from "@omniqa/core";

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });

let site: CatalogSite;
let models: FakeModelServer;
let dir: string;
let repo: string;
let repoName: string;

const scheme = (): Scheme => ({
  overview: "A catalog: a web frontend over a small api. (source: crawl/home.md › Page)",
  parts: [
    { name: "web", kind: "frontend", responsibilities: "Renders the catalog, the items and the account page.", citations: ["crawl/home.md › Page", "crawl/account.md › Requests"] },
    { name: "api", kind: "backend", responsibilities: "Serves the items and the member's orders.", citations: [`repos/${repoName}/map.md › API endpoints`] },
  ],
  connections: [{ from: "web", to: "api", how: "Every page fetches the items; the account page fetches the orders with the session cookie.", endpoints: ["GET /api/items", "GET /api/orders"], citations: ["api/endpoints.md › /api", "api/auth.md › Pages guests do not reach"] }],
  entryPoints: [{ actor: "guest", routes: ["/", "/login"], description: "A guest browses the catalog and may log in.", citations: ["crawl/guest/home.md", "crawl/navigation.md"] }, { actor: "free", routes: ["/account"], description: "A member sees the account page and its orders.", citations: ["api/auth.md › Login as free"] }],
  entities: [{ name: "Item", description: "What the catalog lists.", citations: [`repos/${repoName}/map.md › Models`] }],
  limitations: ["The production environment was not crawled.", "Checkout is never performed by the crawl."],
});

const state = async () => (await readState(dir)).knowledge ?? {};
const knowledgeFile = (rel: string) => readFile(join(dir, ".omniqa", "knowledge", rel), "utf8");

before(async () => {
  site = await catalogSite();
  models = await fakeModelServer();
  dir = await fakeProject(site.url, models);
  repo = await fixtureRepo();
  await gitIn(repo, "init", "-q");
  await gitIn(repo, "config", "user.name", "T");
  await gitIn(repo, "config", "user.email", "t@t.test");
  await gitIn(repo, "add", "-A");
  await gitIn(repo, "commit", "-q", "-m", "init");
  repoName = basename(repo);
  await mkdir(join(dir, "handbook"));
  await writeFile(join(dir, "handbook", "a.md"), "# Catalog handbook\n\n## Buying\n\nPick an item.\n");
  await writeFile(join(dir, "handbook", "b.html"), "<title>Accounts</title><h1>Accounts</h1><p>Log in to see orders.</p>");
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n  prod: { url: ${site.url}/never, tier: production, explore: false, mutations: false }\naccounts:\n  free: { email: $OMNIQA_FREE_EMAIL, password: $OMNIQA_FREE_PASSWORD }\nroles: [member]\nrepos: [${JSON.stringify(repo)}]\ndocs: [handbook]\ncrawl: { max_pages: 10 }\n`);
  await writeFile(join(dir, ".env"), "OPENAI_API_KEY=fake\nOMNIQA_FREE_EMAIL=member@example.test\nOMNIQA_FREE_PASSWORD=hunter22\n");
});
after(async () => {
  site.close();
  await models.close();
});

test("the hosts walks saw beside the product's own are gathered once: one line names the new ones, ten at most and how many more; nothing is said where the file names them all, and a file that cannot be read is said and left as it is", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "omniqa-gather-"));
  const file = join(cwd, ".omniqa", "approved-hosts.yaml");
  const shop = "https://www.shop.example";
  const walk = (asked: string[], outbound: string[]): CrawlResult => ({ pages: 1, as: "guest", added: [], removed: [], changed: [], seen: { asked, outbound } });
  assert.equal(await gatherHosts(cwd, shop, [walk([shop, "https://api.shop.example"], ["blog.shop.example"])]), undefined, "the product's own hosts are none of them");
  assert.equal(existsSync(file), false, "no file for nothing");
  const partners = Array.from({ length: 12 }, (_, i) => `h${String(i).padStart(2, "0")}.partner.test`);
  // Every pass's walk counts, and a pass that was not made saw nothing.
  const walks = [walk(["https://auth.id.test"], partners.slice(0, 6)), walk([], partners.slice(6)), { pages: 0, as: "free", unreachable: "it did not sign in", added: [], removed: [], changed: [] }];
  assert.equal(await gatherHosts(cwd, shop, walks), `hosts: 13 new in .omniqa/approved-hosts.yaml, switched off: auth.id.test, ${partners.slice(0, 9).join(", ")} and 3 more (there, tests: true lets a test open a host)`);
  assert.equal(await gatherHosts(cwd, shop, walks), undefined, "all of them are in the file by now");
  // A file its owner broke stops no build after its crawl: it is said, and nothing is written over it.
  await writeFile(file, "- not a map\n");
  assert.equal(await gatherHosts(cwd, shop, [walk(["https://new.id.test"], [])]), "hosts: .omniqa/approved-hosts.yaml was not read, so no host was added to it: approved-hosts.yaml: each host has tests: true or false");
  assert.equal(await readFile(file, "utf8"), "- not a map\n");
});

test("omniqa knowledge build runs the docs, static, crawl, xref and scheme passes behind the budget and records the knowledge version", async () => {
  models.script("knowledge", [decide("list_knowledge", {}), decide("read_endpoints", { prefix: "/api" }), decide("write_scheme", scheme()), done("written")]);
  models.script("review-knowledge", [{ verdict: "approve", feedback: "", evidence: "web → api cites api/endpoints.md › /api" }]);
  const r = await runCli(["knowledge", "build"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = r.stdout;
  assert.match(out, /^static: [^\n]+ \d+ files \(written\): routes \d+, handlers \d+, models \d+, auth \d+, flags \d+, integrations \d+, env \d+, pipeline \d+, tests \d+; skipped: nothing; 1 model call\n/);
  assert.match(out, /\ndocs: handbook 2 files \(2 written, 0 unchanged\)\n/);
  assert.match(out, /\ncrawl staging as guest, free: \d+ pages, \d+ requests, 4 endpoints, 2 scripts \(2 source maps\), \d+ forms, \d+ links\n/);
  assert.match(out, /\nxref: exact \d+, pattern \d+, guess \d+; unmatched endpoints \d+, handlers \d+, pages \d+\n/);
  assert.match(out, /\nscheme: round 1: creator wrote 2 parts, 1 connection in 4 model calls; reviewer: approve — web → api cites[^\n]*\nscheme: approved after 1 round \(2 parts, 1 connection, 2 entry points, 1 entity\); 5 model calls\n/);
  assert.match(out, /\nindex: \d+ chunks from \d+ files\n/);
  assert.match(out, /\nknowledge commit: [^\n]+ [0-9a-f]{7,} built \d{4}-[^\n]+; 6 model calls of 80\n$/);
  for (const rel of ["scheme.md", "review.md", "xref.md", "api/endpoints.md", "api/auth.md", "crawl/scripts.md", "crawl/navigation.md", "crawl/forms.md", "crawl/account.md", "crawl/guest/home.md", "docs/handbook/a.md", `repos/${repoName}/map.md`]) {
    const text = await knowledgeFile(rel);
    const stamp = readKnowledgeStamp(text);
    assert.ok(stamp !== undefined, `${rel} is stamped`);
    assert.match(stamp.commit, new RegExp(`^${repoName} [0-9a-f]{7,}$`), rel);
    assert.doesNotMatch(text, /hunter22|member@example/, rel);
  }
  const k = await state();
  assert.deepEqual([k.scheme, k.modelCalls, k.counts?.endpoints, k.counts?.docs, k.counts?.parts, typeof k.builtAt], ["approved", 6, 4, 2, 2, "string"]);
  assert.match(k.commit ?? "", new RegExp(`^${repoName} [0-9a-f]{7,}$`));
  assert.deepEqual(k.accounts, ["free"], "the accounts the build had to walk as: one added later is one its walks lack");
  assert.ok((k.counts?.xref ?? 0) > 0 && (k.counts?.pages ?? 0) > 0);
  assert.equal(site.requests.some((p) => p.startsWith("/never")), false, "the production environment is never requested");
  assert.match(await knowledgeFile("review.md"), /\n- verdict: approve\n- rounds: 1\n- needs human: no\n/);
  const transcripts = (await readdir(join(dir, ".omniqa", "runs"))).filter((f) => f.endsWith("-knowledge.jsonl"));
  assert.equal(transcripts.length, 1);
  assert.doesNotMatch(await readFile(join(dir, ".omniqa", "runs", transcripts[0] as string), "utf8"), /hunter22|member@example/);
  const readme = await readFile(join(dir, "README.md"), "utf8");
  assert.match(readme, /\n## What Shop is\n\nA catalog: a web frontend over a small api\.\n\n## Environments\n/);
  assert.ok(readme.includes(["## How the parts connect", "", "![How the parts of Shop connect](.omniqa/knowledge/scheme.svg)", "", "- **web** · frontend — Renders the catalog, the items and the account page.", "- **api** · backend — Serves the items and the member's orders."].join("\n")), readme);
  const picture = await readFile(join(dir, ".omniqa", "knowledge", "scheme.svg"), "utf8");
  assert.match(picture, /^<svg [^\n]*aria-label="How the parts connect">\n/);
  assert.match(picture, /<text class="head accent" [^>]*>FRONTEND<\/text>[\s\S]*<text class="name" [^>]*>web<\/text>[\s\S]*<text class="head accent" [^>]*>BACKEND<\/text>[\s\S]*<text class="name" [^>]*>api<\/text>/);
  assert.equal(picture.match(/<path class="edge"/g)?.length, 1, "one arrow, web to api");
  const page = await readFile(join(dir, ".omniqa", "knowledge", "scheme.html"), "utf8");
  assert.match(page, /<title>Scheme: Shop<\/title>/, "the scheme page is written with the README");
  assert.match(page, /"parts":\[\{"name":"web","kind":"frontend"/);
  const opened = await runCli(["scheme"], dir, { OMNIQA_NO_OPEN: "1" });
  assert.equal(opened.code, 0, opened.stdout + opened.stderr);
  assert.equal(opened.stdout, "Scheme: wrote .omniqa/knowledge/scheme.html (the tiers and their parts, how they connect, each part's pages, endpoints and tests; refreshed with README.md)\n");
});

test("the budget stops the build with a clear message and the review command re-runs the reviewer on the scheme on disk", async () => {
  models.script("knowledge", [decide("list_knowledge", {}), decide("read_xref", {}), decide("write_scheme", scheme()), done("w")]);
  const stopped = await runCli(["knowledge", "build", "--skip-crawl", "--skip-static", "--budget", "1"], dir);
  assert.equal(stopped.code, 1, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout, /^static: skipped\ndocs: handbook 2 files \(0 written, 2 unchanged\)\ncrawl: skipped\nxref: [^\n]+\nomniqa knowledge build: stopped: model call budget of 1 reached \(used 1\); raise it with --budget\nomniqa knowledge build: go on with omniqa knowledge build --skip-static --skip-crawl --budget 2: what this build made stays, so no page is opened again\n$/);
  assert.deepEqual([(await state()).modelCalls, (await state()).scheme], [1, "approved"], "the scheme on disk is the approved one; the stopped build recorded its calls");
  models.script("review-knowledge", [{ verdict: "revise", feedback: "name the data store", evidence: "no datastore part" }]);
  const revise = await runCli(["knowledge", "review"], dir);
  assert.equal(revise.code, 0, revise.stdout + revise.stderr);
  assert.match(revise.stdout, /^scheme: revise — name the data store; 1 model call\n$/);
  assert.match(await knowledgeFile("review.md"), /\n- verdict: revise\n- rounds: 1\n- needs human: no\n\n## Feedback\n\nname the data store\n/);
  assert.equal((await state()).scheme, "draft");
  assert.match(await readFile(join(dir, "README.md"), "utf8"), /\n_Draft: the reviewer has not approved the scheme yet\._\n/);
  models.script("review-knowledge", [{ verdict: "approve", feedback: "", evidence: "fine" }]);
  const approve = await runCli(["knowledge", "review"], dir);
  assert.match(approve.stdout, /^scheme: approve — fine; 1 model call\n$/);
  assert.equal((await state()).scheme, "approved");
  assert.doesNotMatch(await readFile(join(dir, "README.md"), "utf8"), /_Draft:/);
});

test("a build the budget stops after the analyst rewrote scheme.md records the scheme as a draft", async () => {
  assert.equal((await state()).scheme, "approved");
  models.script("knowledge", [decide("write_scheme", scheme()), done("w")]);
  const stopped = await runCli(["knowledge", "build", "--skip-crawl", "--skip-static", "--budget", "1"], dir);
  assert.equal(stopped.code, 1, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout, /\nomniqa knowledge build: stopped: model call budget of 1 reached \(used 1\); raise it with --budget\nomniqa knowledge build: go on with omniqa knowledge build --skip-static --skip-crawl --budget 2: what this build made stays, so no page is opened again\n$/);
  assert.deepEqual([(await state()).modelCalls, (await state()).scheme], [1, "draft"], "the reviewer never judged the scheme on disk");
});

test("a knowledge stage its budget stopped names the command that goes on from what the build made, and init takes the build that command finished for the stage's own: no page is opened and no model asked a second time", async () => {
  // init has no --budget: its hint named one, and run again it made the whole build once more, the crawl included.
  await recordOnboarding(dir, "knowledge");
  models.script("knowledge", Array.from({ length: 90 }, () => decide("list_knowledge", {})));
  const stopped = await runCliWith(["init"], dir, []);
  assert.equal(stopped.code, 1, stopped.stdout + stopped.stderr);
  // The analyst ran out of its steps: a failure past the walks, which named "run omniqa init again" too.
  assert.match(stopped.stdout, /\n {2}xref: [^\n]+\nomniqa init: stage knowledge failed: the knowledge creator finished without writing a scheme \(budget\): no output; fix it and go on with omniqa knowledge build --skip-static --skip-crawl \(what this build made stays, so no page is opened again\), then omniqa init again\n$/);
  // The build's own budget: past the walks the same command with twice the budget, before them the whole build with it.
  assert.equal(stageStopped("omniqa init", { stopped: "model call budget of 80 reached (used 80); raise it with --budget", goOn: { command: "omniqa knowledge build --skip-static --skip-crawl --budget 160", walked: true } }), "omniqa init: stage knowledge stopped: model call budget of 80 reached (used 80); go on with omniqa knowledge build --skip-static --skip-crawl --budget 160 (what this build made stays, so no page is opened again), then omniqa init again");
  assert.equal(stageStopped("omniqa init", { stopped: "model call budget of 80 reached (used 80); raise it with --budget", goOn: { command: "omniqa knowledge build --budget 160", walked: false } }), "omniqa init: stage knowledge stopped: model call budget of 80 reached (used 80); go on with omniqa knowledge build --budget 160 (the build had not reached the crawl: no page was opened yet), then omniqa init again");
  assert.equal((await readState(dir)).onboarding?.stage, "knowledge");
  // The command of that line: the static maps and the crawl stay, and their counts with them.
  const stoppedAt = await state();
  models.script("knowledge", [decide("write_scheme", scheme()), done("w")]);
  models.script("review-knowledge", [{ verdict: "approve", feedback: "", evidence: "ok" }]);
  const opened = site.requests.length;
  const built = await runCli(["knowledge", "build", "--skip-static", "--skip-crawl"], dir);
  assert.equal(built.code, 0, built.stdout + built.stderr);
  assert.deepEqual([(await state()).counts?.routes, (await state()).counts?.handlers], [stoppedAt.counts?.routes, stoppedAt.counts?.handlers], "the counts of a pass that was skipped stay");
  assert.ok((stoppedAt.counts?.routes ?? 0) > 0, JSON.stringify(stoppedAt.counts));
  const calls = models.calls.length;
  const r = await runCliWith(["init"], dir, []);
  assert.match(r.stdout, /^omniqa init: resuming at stage knowledge\n\nStage 4\/5  Knowledge\n─{100}\n  built since by omniqa knowledge build \(knowledge commit [^)\n]+\); nothing is built again\nomniqa init: no plan at tests\/plan\.md; run omniqa plan\n$/, r.stdout + r.stderr);
  assert.deepEqual([models.calls.length, site.requests.length], [calls, opened], "no model call and no request to the product");
  assert.equal((await readState(dir)).onboarding?.stage, "tests");
});

test("omniqa init runs the build at stage knowledge and moves to stage tests; the knowledge command validates its arguments", async () => {
  models.script("knowledge", [decide("write_scheme", scheme()), done("w")]);
  models.script("review-knowledge", [{ verdict: "approve", feedback: "", evidence: "ok" }]);
  await recordOnboarding(dir, "knowledge");
  const r = await runCliWith(["init"], dir, []);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^omniqa init: resuming at stage knowledge\n\nStage 4\/5  Knowledge  omniqa knowledge build\n─{100}\n  static: [^\n]+\n  docs: [^\n]+\n  crawl staging as guest, free: [^\n]+\n  xref: [^\n]+\n  scheme: round 1[^\n]+\n  scheme: approved after 1 round[^\n]+\n  index: [^\n]+\n  knowledge commit: [^\n]+\nomniqa init: no plan at tests\/plan\.md; run omniqa plan\n$/, "init goes on into the tests stage, which needs a plan");
  assert.equal((await readState(dir)).onboarding?.stage, "tests");
  const again = await runCliWith(["init"], dir, []);
  assert.match(again.stdout, /^omniqa init: resuming at stage tests\nomniqa init: no plan at tests\/plan\.md; run omniqa plan\n$/);
  assert.match((await runCli(["--help"])).stdout, /\n  knowledge\s+/);
  assert.match((await runCli(["knowledge", "--help"], dir)).stdout, /^omniqa knowledge build \[--skip-crawl\] \[--skip-static\] \[--budget N\] \[--env <name>\] \| review\n/);
  assert.equal((await runCli(["knowledge", "nope"], dir)).code, 1);
  // The flag of the security walk went with the walk: a command an older build's hint named is refused, not run without it.
  const gone = await runCli(["knowledge", "build", "--skip-static", "--skip-crawl", "--skip-security"], dir);
  assert.deepEqual([gone.code, gone.stdout, gone.stderr.split("\n")[0]?.startsWith("Unknown option '--skip-security'")], [1, "", true], gone.stderr);
  const unknown = await runCli(["knowledge", "build", "--skip-static", "--env", "nope"], dir);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown environment "nope"; known: staging, prod/);
  assert.ok(existsSync(join(dir, ".omniqa", "knowledge", "scheme.md")));
});

test("crawlTarget: the named environment, else the first dev one, else the first production one, whether or not it explores", () => {
  const both = parseProduct("name: D\nenvironments:\n  live: { url: https://l, tier: production }\n  stage: { url: https://s }\n  frozen: { url: https://f, tier: production, explore: false }\n", {});
  assert.equal(crawlTarget(both)?.name, "stage");
  assert.equal(crawlTarget(both, "live")?.name, "live");
  assert.equal(crawlTarget(both, "frozen")?.name, "frozen", "explore says whether a model may plan a step there, not whether the crawl walks it");
  assert.equal(crawlTarget(parseProduct("name: D\nenvironments:\n  live: { url: https://l, tier: production }\n", {}))?.name, "live", "a product without a dev tier crawls its production");
  assert.equal(crawlTarget(parseProduct("name: D\nenvironments:\n  frozen: { url: https://f, tier: production, explore: false }\n", {}))?.name, "frozen");
});

test("omniqa knowledge build --env crawls a production-tier environment that explores, as a guest and as each account, behind its deny list", async () => {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const productYaml = await readFile(yaml, "utf8");
  try {
    await writeFile(yaml, productYaml.replace("  prod: {", `  live: { url: ${site.url}, tier: production, mutations: false }\n  prod: {`));
    models.script("knowledge", [decide("write_scheme", scheme()), done("w")]);
    models.script("review-knowledge", [{ verdict: "approve", feedback: "", evidence: "ok" }]);
    const live = await runCli(["knowledge", "build", "--skip-static", "--env", "live"], dir);
    assert.equal(live.code, 0, live.stdout + live.stderr);
    assert.match(live.stdout, /(^|\n)crawl live as guest, free: \d+ pages/);
    assert.match(live.stderr, /crawl live as guest: /, "the progress lines name the production environment");
  } finally {
    await writeFile(yaml, productYaml);
  }
});

test("an account that exists on other environments only is not walked as where the build crawls, and the crawl's line says so", async () => {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const productYaml = await readFile(yaml, "utf8");
  try {
    await writeFile(yaml, productYaml.replace("\naccounts:\n", '\naccounts:\n  pro: { email: "pro@example.test", password: $OMNIQA_FREE_PASSWORD, environments: [prod] }\n'));
    models.script("knowledge", [decide("write_scheme", scheme()), done("w")]);
    models.script("review-knowledge", [{ verdict: "approve", feedback: "", evidence: "ok" }]);
    const r = await runCli(["knowledge", "build", "--skip-static"], dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /(^|\n)crawl staging as guest, free: \d+ pages, [^\n]* links; not walked as pro \(on prod only\)\n/, r.stdout);
    assert.ok(!existsSync(join(dir, ".omniqa", "knowledge", "crawl", "free", "home.md")), "free, the first account staging has, owns crawl/");
  } finally {
    await writeFile(yaml, productYaml);
  }
});

const scriptScheme = (): void => {
  models.script("knowledge", [decide("write_scheme", scheme()), done("w")]);
  models.script("review-knowledge", [{ verdict: "approve", feedback: "", evidence: "ok" }]);
};

test("a project an older OmniQA set up for security tests still builds its knowledge: scope.security, securityScan and phone under an environment and security under a host are read past, and no line of the build is about security", async () => {
  const [config, yaml, hosts] = [join(dir, "omniqa.config.ts"), join(dir, ".omniqa", "product.yaml"), join(dir, ".omniqa", "approved-hosts.yaml")];
  const [configText, productYaml] = [await readFile(config, "utf8"), await readFile(yaml, "utf8")];
  const staging = `staging: { url: ${site.url}, explore: true }`;
  assert.ok(configText.includes("  // scope: { e2e: true, api: false },\n") && productYaml.includes(staging) && !existsSync(hosts));
  // What that version wrote for a host: the switch for its checks beside the one for tests.
  const older = "partner.test:\n  tests: true\n  security: true\n";
  try {
    await writeFile(config, configText.replace("  // scope: { e2e: true, api: false },\n", "  scope: { e2e: true, api: false, security: true },\n"));
    await writeFile(yaml, productYaml.replace(staging, `staging: { url: ${site.url}, explore: true, securityScan: on, phone: "+15550100" }`));
    await writeFile(hosts, older);
    scriptScheme();
    const r = await runCli(["knowledge", "build", "--skip-static"], dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /(^|\n)crawl staging as guest, free: \d+ pages, [^\n]+\nxref: [^\n]+\nscheme: round 1/, "the crawl, then the cross-reference: no walk in between");
    assert.doesNotMatch(r.stdout + r.stderr, /secur|interceptor/i);
    assert.equal(existsSync(join(dir, ".omniqa", "knowledge", "security.md")), false);
    assert.equal(await readFile(hosts, "utf8"), older, "the file is its owner's: what an older version wrote there stays, unread");
  } finally {
    await writeFile(config, configText);
    await writeFile(yaml, productYaml);
    await rm(hosts, { force: true });
  }
});

test("the build's crawl follows links and sends no form, where the environment allows a change too: the sample shop's contact page and a member's account page are read with their forms, and the shop is sent nothing but the sign-in", async () => {
  const shop = await shopSite();
  try {
    const own = await fakeProject(shop.url, models);
    // No link leads to the shop's contact page, nor to a member's account page: each is a seed. mutations is not set, so the environment allows a change.
    await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${shop.url}, explore: true }\naccounts:\n  free: { email: $OMNIQA_FREE_EMAIL, password: $OMNIQA_FREE_PASSWORD }\ncrawl: { max_pages: 10, seeds: [/contact, /account] }\n`);
    await writeFile(join(own, ".env"), "OPENAI_API_KEY=fake\nOMNIQA_FREE_EMAIL=member@example.test\nOMNIQA_FREE_PASSWORD=hunter22\n");
    const r = await runCli(["knowledge", "build", "--skip-static", "--budget", "1"], own);
    assert.match(r.stdout, /(^|\n)crawl staging as guest, free: \d+ pages, /, r.stdout + r.stderr);
    // Both pages were opened and their forms read ...
    const forms = await readFile(join(own, ".omniqa", "knowledge", "crawl", "forms.md"), "utf8");
    assert.match(forms, /\n\| \/contact \| guest \| form 1 \(POST \/contact\) \| [^\n]+ \| Send \| not submitted \|\n/, forms);
    assert.match(forms, /\n\| \/account \| free \| form 1 \(POST \/account\/delete\) \| none \| Delete my account \| not submitted \|\n/, forms);
    // ... and neither was sent: no message is kept and no account is gone. What the shop was asked that changes something is the
    // sign-in, and what its own page sends when it loads.
    assert.deepEqual([shop.messages, [...shop.deleted]], [[], []]);
    assert.deepEqual([...new Set(shop.requests.filter((line) => line.startsWith("POST ")))].toSorted(), ["POST /api/orders/seen", "POST /login"]);
  } finally {
    shop.close();
  }
});

/** Every file of the knowledge base with what it holds. */
async function knowledgeFiles(): Promise<Record<string, string>> {
  const root = join(dir, ".omniqa", "knowledge");
  const entries = (await readdir(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && !e.name.endsWith(".sqlite"));
  return Object.fromEntries(await Promise.all(entries.map(async (e) => [join(e.parentPath, e.name).slice(root.length + 1), await readFile(join(e.parentPath, e.name), "utf8")] as const)));
}

/** A walk that was made, one that was not (as whom it ended: a guest, unless an account signed in), and the passes they are the results of: what noCrawl reads. */
const made = { pages: 3, as: "", added: [], removed: [], changed: [] };
const not = (unreachable: string, cause: "no-answer" | "sign-in" | "status" | "elsewhere" | "excluded", status?: number, as = "guest") => ({ ...made, pages: 0, as, unreachable, cause, ...(status === undefined ? {} : { status }) });
const guest = { as: "guest", outDir: "crawl/guest" };
const account = (name: string, fields: Record<string, string> = { email: "e", password: "p" }) => ({ as: name, outDir: `crawl/${name}`, account: { name, fields, loginPath: "/login" } });

test("noCrawl: a guest the product keeps out stops nothing, nor does an account that walks as one; a product that fails, an account that does not sign in and a product that lets no visitor in each say what they are, with what to do", () => {
  const url = "https://staging.shop.example";
  const refused = not("its start page answered HTTP 401", "status", 401);
  const wrong = not("could not sign in as free (Wrong email or password)", "sign-in");
  const again = "run omniqa knowledge build again";
  assert.equal(noCrawl("staging", url, [guest, account("free")], [made, made]), undefined);
  assert.equal(noCrawl("staging", url, [guest, account("free")], [refused, made]), undefined, "a guest alone kept out: the members' walks are the crawl");
  // An account with nothing to type walks as a guest, and is kept out as one: it stops nothing either.
  assert.equal(noCrawl("staging", url, [guest, account("free"), account("vip", { phone: "+15550100" })], [refused, made, refused]), undefined);

  // The product fails: nothing answers, or a 5xx. That comes first, whoever met it and whatever else went wrong on the way.
  const refusedConnection = not("net::ERR_CONNECTION_REFUSED at https://staging.shop.example/", "no-answer");
  assert.deepEqual(noCrawl("staging", url, [guest, account("free")], [refusedConnection, not("could not sign in as free (net::ERR_CONNECTION_REFUSED at https://staging.shop.example/login)", "sign-in")]), {
    why: "environment staging at https://staging.shop.example did not load (is the product running there?): net::ERR_CONNECTION_REFUSED at https://staging.shop.example/",
    fix: `${again} once it answers`,
  });
  // The login page is the gateway's 502 too: the sign-in that could not be made is not what is wrong.
  assert.match(noCrawl("staging", url, [guest, account("free")], [not("its start page answered HTTP 502", "status", 502), not("could not sign in as free (locator.waitFor: Timeout 10000ms exceeded.)", "sign-in")])?.why ?? "", /did not load \(is the product running there\?\): its start page answered HTTP 502$/);
  assert.match(noCrawl("staging", url, [guest], [not("its start page answered HTTP 502", "status", 502)])?.why ?? "", /did not load \(is the product running there\?\): its start page answered HTTP 502$/);
  // One actor alone met it (a cold start, a member's page that throws): no crawl either, since a file written without that
  // actor reads as if the actor never asked. The actor is named.
  assert.deepEqual(noCrawl("staging", url, [guest, account("free")], [refusedConnection, made]), {
    why: "environment staging at https://staging.shop.example did not load for guest (is the product running there?): net::ERR_CONNECTION_REFUSED at https://staging.shop.example/",
    fix: `${again} once it answers`,
  });
  assert.deepEqual(noCrawl("staging", url, [guest, account("free"), account("pro")], [made, made, not("its start page answered HTTP 500", "status", 500, "pro")]), {
    why: "environment staging at https://staging.shop.example did not load for pro (is the product running there?): its start page answered HTTP 500",
    fix: `${again} once it answers`,
  });

  // A guest kept out by design, and a member's wrong password: the password is what a user fixes.
  assert.deepEqual(noCrawl("staging", url, [guest, account("free")], [refused, wrong]), {
    why: "could not sign in as free on staging (Wrong email or password)",
    fix: `check the account's values in .env and crawl.login_path in .omniqa/product.yaml, then ${again}`,
  });
  // A member who signs in and is refused the start page: the account and the environment are named, not a sign-in.
  assert.deepEqual(noCrawl("staging", url, [guest, account("free")], [made, not("its start page answered HTTP 403", "status", 403, "free")]), {
    why: "environment staging at https://staging.shop.example gave free no page to crawl: its start page answered HTTP 403",
    fix: `${again} once it does`,
  });

  // No pass at all, and the product answers: what would let the crawl in depends on what kept it out.
  const way = `give the crawl a way in (an account that signs in, with a password or a one-time code, in .omniqa/test-accounts.yaml, or the environment's cookies: in .omniqa/product.yaml), then ${again}`;
  for (const [kept, fix] of [
    [refused, way],
    [not("its start page sends a visitor to https://id.example", "elsewhere"), way],
    [not("its start page answered HTTP 404", "status", 404), `check the environment's url in .omniqa/product.yaml, then ${again}`],
    [not("crawl.exclude or the environment's deny list keeps the crawl from its start page", "excluded"), `take the entry that matches the start page out of crawl.exclude or the environment's deny list in .omniqa/product.yaml, then ${again}`],
  ] as const) {
    assert.deepEqual(noCrawl("staging", url, [guest], [kept]), { why: `environment staging at https://staging.shop.example gives no visitor a page to crawl: ${kept.unreachable}`, fix }, kept.unreachable);
  }
  // The same where every account walks as a guest.
  assert.equal(noCrawl("staging", url, [guest, account("vip", { phone: "+15550100" })], [refused, refused])?.fix, way);
});

test("a product that keeps a guest out of its start page is still crawled: as the members, and the crawl's line says who was not walked as", async () => {
  site.guestsKeptOut = true;
  try {
    scriptScheme();
    const r = await runCli(["knowledge", "build", "--skip-static"], dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /(^|\n)crawl staging as free: \d+ pages, [^\n]* links; not walked as guest \(its start page answered HTTP 401\)\n/, r.stdout);
  } finally {
    site.guestsKeptOut = false;
  }
  // What the later tests start from: the knowledge of a walk as a guest and as the member.
  scriptScheme();
  const back = await runCli(["knowledge", "build", "--skip-static"], dir);
  assert.equal(back.code, 0, back.stdout + back.stderr);
});

test("the look before a build and the walk agree on what there is to open: a start page that sends a guest to another site stops nothing where the product lists a page for the crawl (crawl.seeds)", async () => {
  const provider = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Sign in</title><p>Sign in to go on</p>"));
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const gated = createServer((req, res) => (req.url === "/public" ? res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Public</title><h1>Public</h1>") : res.writeHead(302, { location: `http://127.0.0.1:${(provider.address() as { port: number }).port}/login` }).end()));
  await new Promise<void>((resolve) => gated.listen(0, "127.0.0.1", resolve));
  const gatedUrl = `http://127.0.0.1:${(gated.address() as { port: number }).port}`;
  try {
    const own = await fakeProject(gatedUrl, models);
    const yaml = join(own, ".omniqa", "product.yaml");
    // Without a page of its own to open, there is no site to crawl as a guest, and the build says what would give it one.
    const none = await runCli(["knowledge", "build", "--skip-static", "--budget", "1"], own);
    assert.equal(none.code, 1, none.stdout + none.stderr);
    assert.match(none.stderr, new RegExp(`\\nomniqa knowledge build: environment staging at ${gatedUrl} gives no visitor a page to crawl: its start page sends a visitor to http://127\\.0\\.0\\.1:\\d+\\. Nothing was rewritten; give the crawl a way in `), none.stderr);
    // With one, the look before finds what the walk will open.
    await writeFile(yaml, `${await readFile(yaml, "utf8")}crawl: { seeds: [/public] }\n`);
    const seeded = await runCli(["knowledge", "build", "--skip-static", "--budget", "1"], own);
    assert.match(seeded.stdout, /(^|\n)crawl staging as guest: 1 pages, /, seeded.stdout + seeded.stderr);
    assert.doesNotMatch(seeded.stderr, /gives no visitor a page to crawl/);
  } finally {
    provider.close();
    gated.close();
  }
});

test("a build gathers the hosts the product's pages link to or ask beside its own into .omniqa/approved-hosts.yaml, each switched off, and says which are new; a later build adds nothing to what is there and keeps what the owner switched on", async () => {
  let port = 0;
  const linking = createServer((req, res) => {
    if (req.url === "/pixel.gif") return void res.writeHead(200, { "content-type": "image/gif" }).end(Buffer.from("R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", "base64"));
    // A partner's site is linked and never opened; the same machine under its other name is asked for a picture.
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Home</title><h1>Home</h1><a href="https://partner.test/offers">Partner</a><img src="http://localhost:${port}/pixel.gif" alt="">`);
  });
  await new Promise<void>((resolve) => linking.listen(0, "127.0.0.1", resolve));
  port = (linking.address() as { port: number }).port;
  try {
    const own = await fakeProject(`http://127.0.0.1:${port}`, models);
    const file = join(own, ".omniqa", "approved-hosts.yaml");
    const built = await runCli(["knowledge", "build", "--skip-static", "--budget", "1"], own);
    assert.match(built.stdout, new RegExp(`\\nhosts: 2 new in \\.omniqa/approved-hosts\\.yaml, switched off: localhost:${port}, partner\\.test \\(there, tests: true lets a test open a host\\)\\n`), built.stdout + built.stderr);
    assert.match(await readFile(file, "utf8"), new RegExp(`^# The hosts this product links to or asks beside its own[^]*\\nlocalhost:${port}:\\n  tests: false\\npartner\\.test:\\n  tests: false\\n$`));
    // The partner's site is the owner's to test on, they say.
    await writeFile(file, (await readFile(file, "utf8")).replace("partner.test:\n  tests: false", "partner.test:\n  tests: true # ours since the merger"));
    const again = await runCli(["knowledge", "build", "--skip-static", "--budget", "1"], own);
    assert.doesNotMatch(again.stdout, /(^|\n)hosts: /, again.stdout);
    assert.match(await readFile(file, "utf8"), /\npartner\.test:\n  tests: true # ours since the merger\n$/);
  } finally {
    linking.close();
  }
});

test("the build stops before it rewrites or pays for anything when the crawl cannot be made: a site that is down, an account that does not sign in; omniqa init stays at the knowledge stage", async () => {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const original = await readFile(yaml, "utf8");
  const dotenv = await readFile(join(dir, ".env"), "utf8");
  // The knowledge an earlier build left, the pages only the member saw among them.
  const before = await knowledgeFiles();
  assert.ok(Object.keys(before).some((file) => file.startsWith("crawl/") && !file.startsWith("crawl/guest/")) && before["scheme.md"] !== undefined, Object.keys(before).join(", "));
  const calls = models.calls.length;
  const dead = createServer((req) => req.socket.destroy());
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
  const deadUrl = `http://127.0.0.1:${(dead.address() as { port: number }).port}`;
  try {
    // The site is down: nothing is ingested, crawled or asked of a model, and what is on disk stays.
    await writeFile(yaml, original.replace(`staging: { url: ${site.url},`, `staging: { url: ${deadUrl},`));
    const down = await runCli(["knowledge", "build"], dir);
    assert.equal(down.code, 1, down.stdout + down.stderr);
    assert.match(down.stderr, new RegExp(`\\nomniqa knowledge build: environment staging at ${deadUrl} did not load \\(is the product running there\\?\\): net::ERR_[A-Z_]+ at ${deadUrl}/\\. Nothing was rewritten; run omniqa knowledge build again once it answers \\(--skip-crawl builds from the crawl on disk\\)\\n$`), down.stderr);
    assert.doesNotMatch(down.stdout, /static: |docs: |crawl staging|scheme: /);
    assert.equal(models.calls.length, calls, "no model is asked");
    assert.deepEqual(await knowledgeFiles(), before);
    // omniqa init does not go on to write tests from a crawl that did not happen.
    await recordOnboarding(dir, "knowledge");
    const init = await runCliWith(["init"], dir, []);
    assert.equal(init.code, 1, init.stdout + init.stderr);
    assert.match(init.stdout, new RegExp(`^omniqa init: resuming at stage knowledge\\n\\nStage 4/5  Knowledge  omniqa knowledge build\\n─{100}\\nomniqa init: stage knowledge failed: environment staging at ${deadUrl} did not load [^\\n]+; fix it and run omniqa init again\\n$`));
    assert.equal((await readState(dir)).onboarding?.stage, "knowledge");
  } finally {
    dead.close();
    await writeFile(yaml, original);
  }
  try {
    // The member's password is wrong: a walk as a guest in the member's place would remove the pages only the member saw.
    await writeFile(join(dir, ".env"), dotenv.replace("OMNIQA_FREE_PASSWORD=hunter22", "OMNIQA_FREE_PASSWORD=wrong-one"));
    const wrong = await runCli(["knowledge", "build"], dir);
    assert.equal(wrong.code, 1, wrong.stdout + wrong.stderr);
    assert.match(wrong.stderr, /\nomniqa knowledge build: could not sign in as free on staging[^\n]*\. Nothing was rewritten; check the account's values in \.env and crawl\.login_path in \.omniqa\/product\.yaml, then run omniqa knowledge build again \(--skip-crawl builds from the crawl on disk\)\n$/, wrong.stderr);
    assert.doesNotMatch(wrong.stderr + wrong.stdout, /wrong-one|member@example\.test/, "no account value in what is said");
    assert.equal(models.calls.length, calls);
    assert.deepEqual(await knowledgeFiles(), before);
  } finally {
    await writeFile(join(dir, ".env"), dotenv);
    await recordOnboarding(dir, "tests");
  }
});
