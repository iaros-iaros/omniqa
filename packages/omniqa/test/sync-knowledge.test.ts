import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { readKnowledgeStamp, readState, type Scheme } from "@omniqa/core";
import { fixtureRepo } from "../../core/test/dissect-fixture.ts";
import { catalogSite, type CatalogSite } from "../../web/test/catalog-site.ts";
import { fakeModelServer, fakeProject, gitIn, runCli, type FakeModelServer } from "./helpers.ts";

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });
const approve = { verdict: "approve", feedback: "", evidence: "web cites crawl/account.md › Requests" };

let site: CatalogSite;
let models: FakeModelServer;
let dir: string;
let repo: string;
let name: string;
let c1: string;

const scheme = (): Scheme => ({
  overview: "A catalog: a web frontend over a small api. (source: crawl/home.md › Page)",
  parts: [
    { name: "web", kind: "frontend", responsibilities: "Renders the catalog, the items and the account page.", citations: ["crawl/home.md › Page", "crawl/account.md › Requests"] },
    { name: "api", kind: "backend", responsibilities: "Serves the items and the member's orders.", citations: [`repos/${name}/map.md › API endpoints`] },
  ],
  connections: [{ from: "web", to: "api", how: "Every page fetches the items; the account page fetches the orders with the session cookie.", endpoints: ["GET /api/items", "GET /api/orders"], citations: ["api/endpoints.md › /api", "api/auth.md › Pages guests do not reach"] }],
  entryPoints: [{ actor: "guest", routes: ["/", "/login"], description: "A guest browses the catalog and may log in.", citations: ["crawl/guest/home.md"] }, { actor: "free", routes: ["/account"], description: "A member sees the account page and its orders.", citations: ["api/auth.md › Login as free"] }],
  entities: [{ name: "Item", description: "What the catalog lists.", citations: [`repos/${name}/map.md › Models`] }],
  limitations: ["The production environment was not crawled."],
});
const knowledgeFile = (rel: string) => readFile(join(dir, ".omniqa", "knowledge", rel), "utf8");
const stampOf = async (rel: string) => readKnowledgeStamp(await knowledgeFile(rel));
const commitAll = async (message: string): Promise<string> => {
  await gitIn(repo, "add", "-A");
  await gitIn(repo, "commit", "-q", "-m", message);
  return gitIn(repo, "rev-parse", "HEAD");
};

before(async () => {
  site = await catalogSite();
  models = await fakeModelServer();
  dir = await fakeProject(site.url, models);
  repo = await fixtureRepo();
  await gitIn(repo, "init", "-q", "-b", "main");
  await gitIn(repo, "config", "user.name", "T");
  await gitIn(repo, "config", "user.email", "t@t.test");
  c1 = await commitAll("init");
  name = basename(repo);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n  prod: { url: ${site.url}/never, tier: production, explore: false, mutations: false }\naccounts:\n  free: { email: $OMNIQA_FREE_EMAIL, password: $OMNIQA_FREE_PASSWORD }\nroles: [member]\nrepos: [${JSON.stringify(repo)}]\ncrawl: { max_pages: 10 }\n`);
  await writeFile(join(dir, ".env"), "OPENAI_API_KEY=fake\nOMNIQA_FREE_EMAIL=member@example.test\nOMNIQA_FREE_PASSWORD=hunter22\n");
  models.script("knowledge", [decide("write_scheme", scheme()), done("written")]);
  models.script("review-knowledge", [approve]);
  const build = await runCli(["knowledge", "build"], dir);
  assert.equal(build.code, 0, build.stdout + build.stderr);
});
after(async () => {
  site.close();
  await models.close();
});

test("a change on a route's line rewrites the map, re-crawls that page as every actor, merges its endpoint rows, rebuilds xref, revises the scheme's impacted statements behind the reviewer and moves the knowledge commit", async () => {
  const untouched = await stampOf("crawl/signup.md");
  await writeFile(join(repo, "src", "app", "routes.tsx"), (await readFile(join(repo, "src", "app", "routes.tsx"), "utf8")).replace('<Route path="/account" component={Account} />', '<Route path="/account" component={AccountPage} />'));
  const c2 = await commitAll("feat(account): the account page component");
  models.script("knowledge", [decide("read_knowledge", { path: "crawl/account.md" }), decide("write_scheme", { ...scheme(), overview: "A catalog: a web frontend over a small api; the account page is AccountPage. (source: crawl/home.md › Page)" }), done("revised the web part")]);
  models.script("review-knowledge", [approve]);
  // The deploy also made the account page link to a partner's site: a host the build did not see.
  site.partner = "https://partner.test/offers";
  const r = await runCli(["sync", "--from", c1, "--to", c2, "--no-persist"], dir).finally(() => delete site.partner);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = r.stdout;
  assert.match(out, new RegExp(`^sync: manual on ${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, 1 file — feat\\(account\\): the account page component\\n`));
  assert.match(out, /\nhosts: 1 new in \.omniqa\/approved-hosts\.yaml, switched off: partner\.test \(there, tests: true lets a test open a host\)\n/, "the sync keeps the linked hosts up");
  assert.match(await readFile(join(dir, ".omniqa", "approved-hosts.yaml"), "utf8"), /\npartner\.test:\n  tests: false\n$/);
  assert.match(out, /\nimpact: 1 section, 6 routes, 4 pages, 0 endpoints, 0 cases; 0 unmapped files → \.omniqa\/runs\/[\w-]+-impact\.md\n/, "the account route exact, the file's other routes pattern, through xref to the crawled pages");
  assert.match(out, new RegExp(`\\nstatic: ${name} \\d+ files \\(written\\): routes \\d+, handlers \\d+, models \\d+, auth \\d+, flags \\d+, integrations \\d+, env \\d+, pipeline \\d+, tests \\d+; skipped: nothing; 0 model calls\\n`));
  assert.match(out, /\ncrawl staging as guest, free: 4 pages \(\/account, \/, \/items\/\{n\}, \/login\): \d+ requests, \d+ endpoint rows merged\n/, "the exact page first; a placeholder route is opened at the path the crawl used");
  assert.match(out, /\nxref: exact \d+, pattern \d+, guess \d+; unmatched endpoints \d+, handlers \d+, pages \d+\n/);
  assert.match(out, /\nscheme: revising part web \(exact\), entry point guest \(pattern\), entry point free \(exact\)\nscheme: round 1: creator wrote 2 parts, 1 connection in 3 model calls; reviewer: approve — web cites[^\n]*\nscheme: revised after 1 round \(2 parts, 1 connection, 2 entry points, 1 entity\); 4 model calls\n/);
  assert.match(out, /\nindex: \d+ chunks from \d+ files\n/);
  assert.match(out, new RegExp(`\\nknowledge commit: ${name} ${c2.slice(0, 7)}[0-9a-f]* built \\d{4}-[^\\n]+; 4 model calls of 150\\n`));
  const stamp = await stampOf(`repos/${name}/map.md`);
  assert.match(stamp?.commit ?? "", new RegExp(`^${name} ${c2.slice(0, 7)}`));
  assert.match(await knowledgeFile(`repos/${name}/map.md`), /\n## Overview\n\nunscripted overview\n/, "the overview was kept, not asked again");
  for (const rel of ["crawl/account.md", "api/endpoints.md", "xref.md", "scheme.md", "review.md"]) assert.equal((await stampOf(rel))?.commit, stamp?.commit, `${rel} carries the new stamp`);
  assert.deepEqual(await stampOf("crawl/signup.md"), untouched, "a page the change did not touch keeps its stamp");
  const endpoints = await knowledgeFile("api/endpoints.md");
  assert.match(endpoints, /- `GET \/api\/items` — pages: \/, \/account, \/items\/\{n\};/, "the rows of the other pages survived the merge");
  assert.match(endpoints, /- `GET \/api\/orders` — pages: \/account; free: 200 ×1; auth: cookie/);
  assert.match(await knowledgeFile("scheme.md"), /the account page is AccountPage/);
  assert.match(await knowledgeFile("review.md"), /\n- verdict: approve\n- rounds: 1\n/);
  const k = (await readState(dir)).knowledge ?? {};
  assert.deepEqual([k.scheme, k.modelCalls, typeof k.builtAt], ["approved", 4, "string"]);
  assert.match(k.commit ?? "", new RegExp(`^${name} ${c2.slice(0, 7)}`));
  assert.doesNotMatch(await knowledgeFile("crawl/account.md"), /hunter22|member@example/);
  const runs = (await readdir(join(dir, ".omniqa", "runs"))).filter((f) => f.endsWith("-sync.jsonl"));
  assert.equal(runs.length, 1, "one transcript per sync");
});

test("a change nobody maps still moves the map and the commit but asks no model and crawls nothing", async () => {
  const c2 = await gitIn(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "README.md"), "# fixture\n\nnotes\n");
  const c3 = await commitAll("docs: readme");
  const r = await runCli(["sync", "--from", c2, "--to", c3, "--no-persist"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\nimpact: 0 sections, 0 routes, 0 pages, 0 endpoints, 0 cases; 1 unmapped file → /);
  assert.match(r.stdout, /\ncrawl: skipped \(no impacted page\)\n/);
  assert.match(r.stdout, /\nscheme: unchanged \(no statement cites the change\)\n/);
  assert.match(r.stdout, new RegExp(`\\nknowledge commit: ${name} ${c3.slice(0, 7)}[0-9a-f]* built [^\\n]+; 0 model calls of 150\\n`));
  assert.match((await stampOf(`repos/${name}/map.md`))?.commit ?? "", new RegExp(`${c3.slice(0, 7)}`));
});

/** The item route's line of the fixture repository, rewritten: a change whose first impacted page is the item page. */
const touchItems = async (element: string, message: string): Promise<[string, string]> => {
  const from = await gitIn(repo, "rev-parse", "HEAD");
  const file = join(repo, "src", "app", "routes.tsx");
  await writeFile(file, (await readFile(file, "utf8")).replace(/\{ path: "\/items\/:id", element: <\w+ \/> \}/, `{ path: "/items/:id", element: <${element} /> }`));
  return [from, await commitAll(message)];
};
const reviseNothing = () => {
  models.script("knowledge", [decide("write_scheme", scheme()), done("nothing to revise")]);
  models.script("review-knowledge", [approve]);
};

test("a sync re-crawls its impacted pages when the first of them answers an error: the page is written as what it answers, and the others are walked", async () => {
  // A deploy removes the item page: the first of the impacted pages answers a 404 to everyone.
  const [from, to] = await touchItems("ItemGone", "feat(items): the item page is gone");
  site.gone.push("/items/1");
  reviseNothing();
  try {
    const r = await runCli(["sync", "--from", from, "--to", to, "--no-persist"], dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\ncrawl staging as guest, free: 4 pages \(\/items\/\{n\}, [^)\n]*\): \d+ requests, \d+ endpoint rows? merged\n/, r.stdout);
    const stamp = await stampOf(`repos/${name}/map.md`);
    for (const rel of ["crawl/items__n.md", "crawl/guest/items__n.md"]) assert.match(await knowledgeFile(rel), /\n- status: 404\n/, `${rel} says what the page now answers`);
    for (const rel of ["crawl/home.md", "crawl/guest/home.md", "crawl/account.md"]) assert.equal((await stampOf(rel))?.commit, stamp?.commit, `${rel} was walked too`);
  } finally {
    site.gone.length = 0;
  }
});

test("a sync whose crawl cannot be made as one of its actors rewrites nothing of the crawl, says who and why, and goes on; the pages are owed, and the next sync crawls them though its own change touches none", async () => {
  // The member's password was changed since the build. What the guest alone sees of the impacted pages would replace the
  // rows of the endpoints only the member's walk gave.
  const [from, to] = await touchItems("ItemPage", "feat(items): the item page is back");
  const envFile = join(dir, ".env");
  const env = await readFile(envFile, "utf8");
  await writeFile(envFile, env.replace("hunter22", "changed-since"));
  reviseNothing();
  const kept = ["api/endpoints.md", "crawl/home.md", "crawl/guest/home.md", "crawl/items__n.md", "crawl/account.md"];
  const earlier = await Promise.all(kept.map(knowledgeFile));
  assert.match(earlier[0] as string, /- `GET \/api\/orders` — pages: \/account; free: 200/);
  let owed: string[] = [];
  try {
    const r = await runCli(["sync", "--from", from, "--to", to, "--no-persist"], dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const said = /\ncrawl staging: not made: free \(could not sign in as free \(Wrong email or password\)\); the pages and the endpoints of the last crawl stay, and the next sync crawls ([^\n]+)\nxref: /.exec(r.stdout);
    assert.ok(said !== null, r.stdout);
    owed = (said[1] as string).split(", ");
    assert.deepEqual(owed.toSorted(), ["/", "/account", "/items/1", "/login"], "the pages this sync meant to crawl, at the paths the crawl opens them at");
    assert.deepEqual((await readState(dir)).changelog?.owedCrawl, owed);
    assert.deepEqual(await Promise.all(kept.map(knowledgeFile)), earlier, "the crawl is as the last one left it");
    assert.match(r.stdout, /\nscheme: revised after 1 round /, "the rest of the sync is made");
    assert.doesNotMatch(r.stdout + r.stderr, /changed-since|hunter22/);
  } finally {
    await writeFile(envFile, env);
  }
  // The member signs in again. The next change touches no page: the pages the last sync owed are crawled with it, and owed no more.
  await writeFile(join(repo, "README.md"), "# fixture\n\nmore notes\n");
  const next = await commitAll("docs: more notes");
  const after = await runCli(["sync", "--from", to, "--to", next, "--no-persist"], dir);
  assert.equal(after.code, 0, after.stdout + after.stderr);
  assert.match(after.stdout, /\nimpact: 0 sections, 0 routes, 0 pages, /);
  assert.ok(after.stdout.includes(`\ncrawl: 4 pages an earlier sync could not crawl: ${owed.join(", ")}\ncrawl staging as guest, free: 4 pages (`), after.stdout);
  assert.equal((await readState(dir)).changelog?.owedCrawl, undefined);
  assert.equal((await stampOf("crawl/account.md"))?.commit, (await stampOf(`repos/${name}/map.md`))?.commit, "the member's page is as this sync crawled it");
});
