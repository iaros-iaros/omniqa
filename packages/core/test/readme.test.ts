import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderSchemeSvg } from "../src/diagram.ts";
import { parseSchemeOutline, renderScheme } from "../src/dissect/scheme.ts";
import { buildPlan, writePlan, type Plan } from "../src/plan.ts";
import { mergeReadme, readmeHasBlock, renderReadmeBlock, schemeSiteUrl, writeCoverageFile, writeReadme } from "../src/readme.ts";
import { recordKnowledge } from "../src/state.ts";

const PRODUCT = `name: Shop
environments:
  staging:
    url: https://qa:secret@staging.shop.test
    tier: dev
  production:
    url: https://shop.test
    tier: production
    explore: false
    replay: true
    mutations: false
accounts:
  demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }
roles: [member]
`;

const SCHEME = renderScheme({
  overview: "Shop is a small web store (source: crawl/home.md › Page): the storefront lists the items in stock, and a member logs in to keep a cart (source: api/endpoints.md › /api).",
  parts: [
    { name: "shop-pages", kind: "frontend", responsibilities: "The storefront and the login page. Both render on the server.", citations: ["crawl/home.md › Page"] },
    { name: "shop-api", kind: "backend", responsibilities: "Serves the items in stock and the session.", citations: ["api/endpoints.md › /api"] },
  ],
  connections: [
    { from: "shop-pages", to: "shop-api", how: "The storefront fetches the items.", endpoints: ["GET /api/items", "POST /login"], citations: ["api/endpoints.md › /api"] },
    { from: "shop-api", to: "shop-pages", how: "Redirects to the storefront after a login. Sets the session cookie.", endpoints: [], citations: ["api/auth.md"] },
  ],
  entryPoints: [],
  entities: [],
  limitations: ["No production crawl."],
}, "Shop", "<!-- knowledge: shop abc1234 2026-10-26T00:00:00.000Z -->");

const HOME = "# / — Shop\n\n### Page\n\n- route: /\n- url: https://staging.shop.test/\n- title: Shop\n- crawled: 2026-10-26T00:00:00.000Z as guest\n";

const makePlan = (): Plan => {
  const plan = buildPlan({ suites: [
    { slug: "storefront", title: "Shop page and navigation", cases: [
      { title: "A guest sees the items in stock", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] },
      { title: "A guest opens an item", type: "e2e", priority: "P1", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] },
    ] },
    { slug: "api-session", title: "Log in through the API", cases: [
      { title: "POST /login with the demo account answers 200", type: "api", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "account demo (member)", knowledge: ["api/endpoints.md › /api"], routes: [] },
    ] },
  ] }, { product: "Shop", date: "2026-10-26" });
  plan.suites[0]!.cases[0]!.status = "written";
  plan.suites[0]!.cases[0]!.file = "tests/storefront.e2e.ts";
  plan.suites[1]!.cases[0]!.status = "written";
  plan.suites[1]!.cases[0]!.file = "tests/api/api-session.api.ts";
  return plan;
};

/** A project with a config, product.yaml, a draft scheme, a crawl page and a plan; `bare` stops after the config and product.yaml. */
async function project(bare = false): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "omniqa-readme-"));
  await mkdir(join(cwd, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await mkdir(join(cwd, "tests"), { recursive: true });
  await writeFile(join(cwd, "omniqa.config.mjs"), 'export default { models: { default: { provider: "anthropic", model: "m" } } };\n');
  await writeFile(join(cwd, ".omniqa", "product.yaml"), PRODUCT);
  if (bare) return cwd;
  await writeFile(join(cwd, ".omniqa", "knowledge", "scheme.md"), SCHEME);
  await writeFile(join(cwd, ".omniqa", "knowledge", "crawl", "home.md"), HOME);
  await writeFile(join(cwd, ".omniqa", "knowledge", "crawl", "index.md"), "# Crawl\n\n## Pages\n\n- `/` — Shop\n");
  await recordKnowledge(cwd, { scheme: "draft" });
  await writePlan(join(cwd, "tests", "plan.md"), makePlan());
  await writeFile(join(cwd, "tests", "storefront.e2e.ts"), 'import { test } from "omniqa/test";\n\ntest("storefront-1: A guest sees the items in stock", { tag: ["@dev"] }, async ({ page }) => {\n  await page.goto("/");\n});\n');
  return cwd;
}

const INTRO = "# Shop\n\nQA project for Shop, tested with [OmniQA](https://github.com/iaros-iaros/omniqa). Write your own notes outside the generated block below; OmniQA rewrites only what is between its markers.\n";
const BLOCK = [
  "<!-- omniqa:begin: generated from .omniqa/product.yaml, the scheme and the plan; edits inside are replaced -->",
  "## What Shop is",
  "",
  "Shop is a small web store: the storefront lists the items in stock, and a member logs in to keep a cart.",
  "",
  "_Draft: the reviewer has not approved the scheme yet._",
  "",
  "## Environments",
  "",
  "| environment | url | tier | notes |",
  "|---|---|---|---|",
  "| staging | https://staging.shop.test | dev |  |",
  "| production | https://shop.test | prod | read-only, replay only |",
  "",
  "## How the parts connect",
  "",
  "![How the parts of Shop connect](.omniqa/knowledge/scheme.svg)",
  "",
  "- **shop-pages** · frontend — The storefront and the login page.",
  "- **shop-api** · backend — Serves the items in stock and the session.",
  "",
  "## Working here",
  "",
  "- `omniqa test` runs the tests, `omniqa coverage` shows what is covered, `omniqa scheme` opens the scheme as a page, `omniqa chat` answers questions about all three.",
  "- `omniqa write --priority P1` writes the next planned cases; `omniqa sync` applies a product change to the knowledge and the tests.",
  "- [tests/plan.md](tests/plan.md): the test plan · [.omniqa/knowledge/scheme.md](.omniqa/knowledge/scheme.md): the product scheme with its sources · [tests/coverage.md](tests/coverage.md): coverage and the last results · [.omniqa/product.yaml](.omniqa/product.yaml): environments and accounts · [.omniqa/instructions.md](.omniqa/instructions.md): notes for the agents",
  "<!-- omniqa:end -->",
].join("\n");

test("under the picture every part has a line with its kind in words, a kind outside the four included, whatever the names and connections", () => {
  const block = renderReadmeBlock({ name: "Shop", overview: "", environments: [], outline: {
    parts: [
      { name: 'web "app"', kind: "frontend", responsibilities: "The app. Served twice.", citations: [] },
      { name: "queue", kind: "broker", responsibilities: "Jobs.", citations: [] },
      { name: "pg", kind: "datastore", responsibilities: "Tables.", citations: [] },
      { name: "stripe", kind: "thirdparty", responsibilities: "Payments.", citations: [] },
    ],
    connections: [{ from: 'web "app"', to: "nowhere", how: "x", endpoints: [], citations: [] }],
  }, testDir: "tests", tests: 0 });
  assert.match(block, /\n## How the parts connect\n\n!\[How the parts of Shop connect\]\(\.omniqa\/knowledge\/scheme\.svg\)\n\n- \*\*web "app"\*\* · frontend — The app\.\n- \*\*queue\*\* · broker — Jobs\.\n- \*\*pg\*\* · datastore — Tables\.\n- \*\*stripe\*\* · third party — Payments\.\n\n## Working here\n/, "the first sentence of each part's responsibilities");
});

test("writeReadme creates README.md about the product from product.yaml and the scheme, without a $VAR value or a url's credentials, and draws the scheme next to it", async () => {
  const cwd = await project();
  assert.equal(await writeReadme(cwd), "written");
  const text = await readFile(join(cwd, "README.md"), "utf8");
  assert.equal(text, `${INTRO}\n${BLOCK}\n`);
  assert.doesNotMatch(text, /OMNIQA_DEMO|secret|\/\/qa[:@]/);
  const image = join(cwd, ".omniqa", "knowledge", "scheme.svg");
  assert.equal(await readFile(image, "utf8"), renderSchemeSvg(parseSchemeOutline(SCHEME)));
  assert.match(await readFile(image, "utf8"), /<text class="name"[^>]*>shop-pages<\/text>[\s\S]*<text class="name"[^>]*>shop-api<\/text>/);
  const page = await readFile(join(cwd, ".omniqa", "knowledge", "scheme.html"), "utf8");
  assert.match(page, /^<!doctype html>\n[\s\S]*<title>Scheme: Shop<\/title>/, "the scheme page is written with the README");
  assert.match(page, /"features":\[\{"slug":"storefront","title":"Shop page and navigation","part":"shop-pages","cases":\[\{"id":"storefront-1"/, "the plan's features and cases ride along, anchored to their part");
  await rm(image);
  assert.equal(await writeReadme(cwd), "unchanged");
  assert.match(await readFile(image, "utf8"), /^<svg /, "a missing picture comes back even while the block is current");
});

test("before the knowledge build the Overview and the parts name the command that fills them in, and there is no picture", async () => {
  const cwd = await project(true);
  assert.equal(await writeReadme(cwd), "written");
  const text = await readFile(join(cwd, "README.md"), "utf8");
  assert.match(text, /\n## What Shop is\n\nFilled in by `omniqa knowledge build`\.\n\n## Environments\n/);
  assert.match(text, /\n## How the parts connect\n\nFilled in by `omniqa knowledge build`\.\n\n## Working here\n/);
  assert.doesNotMatch(text, /Areas and flows|omniqa plan`/, "the coverage is not in the README");
  assert.equal(existsSync(join(cwd, ".omniqa", "knowledge", "scheme.svg")), false);
  assert.match(text, /\n## Working here\n\n- No tests yet: `omniqa write` writes the planned cases \(`--priority P0` for the P0 ones first\)\.\n- `omniqa test` runs the tests, /, "without a test on disk the first line says what writes them");
});

test("an environment url keeps no credentials (a raw @ or a space in the password included) and no query or fragment", async () => {
  const cwd = await project(true);
  await writeFile(join(cwd, ".omniqa", "product.yaml"), "name: Shop\nenvironments:\n  staging:\n    url: https://qa:p@ss@staging.shop.test/app\n  preview:\n    url: https://preview.shop.test?invite=a@b.test\n  review:\n    url: https://qa:p ss@review.shop.test/a//b@c\n  spaced:\n    url: \" https://qa:secret@spaced.shop.test\"\n  shared:\n    url: https://shared.shop.test/app#token=abc123\n");
  await writeReadme(cwd);
  const text = await readFile(join(cwd, "README.md"), "utf8");
  assert.match(text, /\n\| staging \| https:\/\/staging\.shop\.test\/app \| dev \| {2}\|\n\| preview \| https:\/\/preview\.shop\.test \| dev \| {2}\|\n\| review \| https:\/\/review\.shop\.test\/a\/\/b@c \| dev \| {2}\|\n\| spaced \| https:\/\/spaced\.shop\.test \| dev \| {2}\|\n\| shared \| https:\/\/shared\.shop\.test\/app \| dev \| {2}\|\n/);
  assert.doesNotMatch(text, /p@ss|ss@|p ss|secret|invite|abc123/);
});

test("mergeReadme replaces the block between its markers and keeps the text around it; a README without markers is the user's unless init appends; a begin without an end is left alone", () => {
  const block = "<!-- omniqa:begin: x -->\nnew\n<!-- omniqa:end -->";
  assert.deepEqual(mergeReadme("# Mine\n\nnotes\n\n<!-- omniqa:begin: x -->\nold\n<!-- omniqa:end -->\n\nmore notes\n", block, "Shop", false), { outcome: "written", text: "# Mine\n\nnotes\n\n<!-- omniqa:begin: x -->\nnew\n<!-- omniqa:end -->\n\nmore notes\n" });
  assert.deepEqual(mergeReadme(`a\n${block}\nb\n`, block, "Shop", false), { outcome: "unchanged" });
  assert.deepEqual(mergeReadme("# Mine\n", block, "Shop", false), { outcome: "no markers" });
  assert.deepEqual(mergeReadme("# Mine\n\n\n", block, "Shop", true), { outcome: "written", text: `# Mine\n\n${block}\n` });
  assert.deepEqual(mergeReadme("# Mine\n<!-- omniqa:begin: x -->\nold\n", block, "Shop", true), { outcome: "begin without end" });
  assert.deepEqual(mergeReadme(undefined, block, "Shop", false), { outcome: "written", text: `${INTRO}\n${block}\n` });
});

test("a refresh rewrites only the block: notes after it stay, and a scheme change shows in the parts and the picture", async () => {
  const cwd = await project();
  await writeReadme(cwd);
  const file = join(cwd, "README.md");
  await writeFile(file, `${await readFile(file, "utf8")}\n## Our notes\n\nAsk the team before touching checkout.\n`);
  await writeFile(join(cwd, ".omniqa", "knowledge", "scheme.md"), SCHEME.replace("## Connections", "- **search** (backend): Finds items. Fast. (source: api/endpoints.md › /api)\n\n## Connections"));
  assert.equal(await writeReadme(cwd), "written");
  const text = await readFile(file, "utf8");
  assert.match(text, /\n- \*\*shop-api\*\* · backend — Serves the items in stock and the session\.\n- \*\*search\*\* · backend — Finds items\.\n\n## Working here\n/);
  assert.match(await readFile(join(cwd, ".omniqa", "knowledge", "scheme.svg"), "utf8"), /<text class="name"[^>]*>search<\/text>/);
  assert.match(text, /<!-- omniqa:end -->\n\n## Our notes\n\nAsk the team before touching checkout\.\n$/);
  assert.equal(text.match(/<!-- omniqa:begin/g)?.length, 1);
});

test("writeReadme leaves a README of the user's alone unless init appends, never touches one with a begin line and no end, and fails on a README it cannot read", async () => {
  const cwd = await project();
  const file = join(cwd, "README.md");
  await writeFile(file, "# Shop QA\n\nOur notes.\n");
  assert.equal(await writeReadme(cwd), "no markers");
  assert.equal(await readFile(file, "utf8"), "# Shop QA\n\nOur notes.\n");
  assert.equal(existsSync(join(cwd, ".omniqa", "knowledge", "scheme.svg")), false, "no picture for a README of the user's");
  assert.equal(await writeReadme(cwd, undefined, { append: true }), "written");
  assert.equal(await readFile(file, "utf8"), `# Shop QA\n\nOur notes.\n\n${BLOCK}\n`);
  assert.equal(existsSync(join(cwd, ".omniqa", "knowledge", "scheme.svg")), true, "the picture comes with the block");
  await writeFile(file, "# Shop QA\n<!-- omniqa:begin: x -->\nhalf\n");
  assert.equal(await writeReadme(cwd, undefined, { append: true }), "begin without end");
  assert.equal(await readFile(file, "utf8"), "# Shop QA\n<!-- omniqa:begin: x -->\nhalf\n");
  const odd = await project(true);
  await mkdir(join(odd, "README.md"));
  await assert.rejects(writeReadme(odd), /EISDIR/);
});

test("a README that is not UTF-8 is refused and left byte for byte as it was", async () => {
  const cwd = await project();
  const latin1 = Buffer.from("# Caf\xe9 QA\n", "latin1");
  await writeFile(join(cwd, "README.md"), latin1);
  assert.equal(await writeReadme(cwd), "no markers", "a README of the user's without markers is left alone silently, whatever its encoding");
  await assert.rejects(writeReadme(cwd, undefined, { append: true }), /README\.md is not UTF-8; left as is/);
  assert.deepEqual(await readFile(join(cwd, "README.md")), latin1);
});

test("a README in another case (readme.md) is the user's: never appended to, never doubled by a README.md, never committed", async () => {
  const cwd = await project();
  await writeFile(join(cwd, "readme.md"), "# Shop QA\n");
  assert.equal(await writeReadme(cwd, undefined, { append: true }), "no markers");
  assert.equal(await readmeHasBlock(cwd), false);
  assert.deepEqual((await readdir(cwd)).filter((n) => n.toLowerCase() === "readme.md"), ["readme.md"]);
  assert.equal(await readFile(join(cwd, "readme.md"), "utf8"), "# Shop QA\n");
});

test("renderReadmeBlock flattens a cell's line breaks, notes a scheme that needs a human, shows an HTML comment of the Overview as text and says when product.yaml has no environment; links follow the config's testDir, and without a config they use tests/", async () => {
  const block = renderReadmeBlock({ name: "Shop", overview: "A shop.", scheme: "needsHuman", environments: [], outline: { parts: [], connections: [] }, testDir: "qa", tests: 1 });
  assert.match(block, /\nA shop\.\n\n_The reviewer did not approve the scheme; its feedback is in \.omniqa\/knowledge\/review\.md\._\n\n## Environments\n\nNone in \.omniqa\/product\.yaml yet\.\n/);
  assert.match(block, /\[qa\/plan\.md\]\(qa\/plan\.md\)/);
  assert.match(renderReadmeBlock({ name: "Shop", overview: "A shop.", environments: [], outline: { parts: [], connections: [] }, testDir: "tests", tests: 1 }), /\nA shop\.\n\n_Draft: the reviewer has not approved the scheme yet\._\n/, "a scheme with no recorded review reads as a draft, as omniqa status reads it");
  assert.match(renderReadmeBlock({ name: "Shop", overview: "", environments: [{ name: "staging", url: "https://a\nb", tier: "dev", notes: "" }], outline: { parts: [], connections: [] }, testDir: "tests", tests: 1 }), /\n\| staging \| https:\/\/a b \| dev \| {2}\|\n/);
  const marker = renderReadmeBlock({ name: "Shop", overview: "A shop.\n<!-- omniqa:end -->\nMore.", scheme: "approved", environments: [], outline: { parts: [], connections: [] }, testDir: "tests", tests: 1 });
  assert.equal(marker.match(/^<!-- omniqa:end -->$/gm)?.length, 1, "an HTML comment in the Overview can never close the block");
  assert.match(marker, /\n&lt;!-- omniqa:end -->\n/);
  const created = mergeReadme(undefined, marker, "Shop", false).text as string;
  assert.deepEqual(mergeReadme(created, marker, "Shop", false), { outcome: "unchanged" });
  const custom = await project(true);
  await writeFile(join(custom, "omniqa.config.mjs"), 'export default { models: { default: { provider: "anthropic", model: "m" } }, testDir: "qa/" };\n');
  await writeReadme(custom);
  assert.match(await readFile(join(custom, "README.md"), "utf8"), /\[qa\/plan\.md\]\(qa\/plan\.md\):/);
  const flat = await project(true);
  await writeFile(join(flat, "omniqa.config.mjs"), 'export default { models: { default: { provider: "anthropic", model: "m" } }, testDir: "." };\n');
  await writeReadme(flat);
  assert.match(await readFile(join(flat, "README.md"), "utf8"), /\[\.\/plan\.md\]\(\.\/plan\.md\):/);
  const cwd = await project();
  await rm(join(cwd, "omniqa.config.mjs"));
  assert.equal(await writeReadme(cwd), "written");
  const text = await readFile(join(cwd, "README.md"), "utf8");
  assert.match(text, /\n## How the parts connect\n\n!\[How the parts of Shop connect\]\(\.omniqa\/knowledge\/scheme\.svg\)\n/);
  assert.match(text, /\[tests\/plan\.md\]\(tests\/plan\.md\)/);
});

test("writeCoverageFile writes tests/coverage.md, refreshes README.md and says in its line what happened to the README", async () => {
  const cwd = await project();
  assert.equal((await writeCoverageFile(cwd)).line, "wrote tests/coverage.md (3 plan cases, 1 test on disk) and README.md");
  assert.match(await readFile(join(cwd, "tests", "coverage.md"), "utf8"), /^# Coverage: Shop\n[\s\S]*✓ `storefront-1` A guest sees the items in stock — written · P0/);
  assert.match(await readFile(join(cwd, ".omniqa", "knowledge", "scheme.svg"), "utf8"), /^<svg /, "the picture is written with the README");
  assert.equal((await writeCoverageFile(cwd)).line, "wrote tests/coverage.md (3 plan cases, 1 test on disk)");
  await writeFile(join(cwd, "README.md"), "# Shop\n<!-- omniqa:begin: x -->\n");
  assert.equal((await writeCoverageFile(cwd)).line, "wrote tests/coverage.md (3 plan cases, 1 test on disk); README.md left as is: an omniqa:begin line without omniqa:end");
  const odd = await project();
  await mkdir(join(odd, "README.md"));
  assert.match((await writeCoverageFile(odd)).line, /^wrote tests\/coverage\.md \(3 plan cases, 1 test on disk\); README\.md not refreshed: EISDIR/);
  const ours = await project();
  await writeFile(join(ours, "README.md"), "# Ours\n");
  assert.equal((await writeCoverageFile(ours)).line, "wrote tests/coverage.md (3 plan cases, 1 test on disk)", "a README of the user's adds nothing to the line");
  assert.equal(await readFile(join(ours, "README.md"), "utf8"), "# Ours\n");
});

test("schemeSiteUrl is the hosted Pages site of the origin remote once init wrote the deployment, and nothing for a self-hosted host, a missing remote or no deployment; the block links it", () => {
  assert.equal(schemeSiteUrl("https://github.com/Acme/Shop.git", { github: true, gitlab: false }), "https://acme.github.io/shop/");
  assert.equal(schemeSiteUrl("git@github.com:acme/acme.github.io.git", { github: true, gitlab: false }), "https://acme.github.io/", "the user site lives at the root");
  assert.equal(schemeSiteUrl("git@gitlab.com:acme/qa/shop.git", { github: false, gitlab: true }), "https://acme.gitlab.io/qa/shop/");
  assert.equal(schemeSiteUrl("https://github.com/acme/shop.git", { github: false, gitlab: false }), undefined);
  assert.equal(schemeSiteUrl("https://ghe.corp/acme/shop.git", { github: true, gitlab: false }), undefined, "a GitHub Enterprise site has a domain of its own");
  assert.equal(schemeSiteUrl(undefined, { github: true, gitlab: true }), undefined);
  const block = renderReadmeBlock({ name: "Shop", overview: "", environments: [], outline: { parts: [], connections: [] }, site: "https://acme.github.io/shop/", testDir: "tests", tests: 1 });
  assert.match(block, /\n- `omniqa test` runs the tests, `omniqa coverage` shows what is covered, `omniqa scheme` opens the scheme as a page \(published at https:\/\/acme\.github\.io\/shop\/\), `omniqa chat` answers questions about all three\.\n/);
});

test("readmeHasBlock is true only for a README with both markers, so OmniQA commits a README it manages and never one of the user's", async () => {
  const cwd = await project(true);
  assert.equal(await readmeHasBlock(cwd), false, "no README");
  await writeFile(join(cwd, "README.md"), "# Ours\n");
  assert.equal(await readmeHasBlock(cwd), false, "a README without markers");
  await writeFile(join(cwd, "README.md"), "# Ours\n<!-- omniqa:begin: x -->\n");
  await writeReadme(cwd, undefined, { append: true });
  assert.equal(await readmeHasBlock(cwd), false, "a begin line without an end, left alone");
  await writeFile(join(cwd, "README.md"), "# Ours\n");
  await writeReadme(cwd, undefined, { append: true });
  assert.equal(await readmeHasBlock(cwd), true, "the block appended");
});
