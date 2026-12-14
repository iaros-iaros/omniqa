import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Coverage } from "../src/coverage.ts";
import { parseSchemeDetails, renderScheme } from "../src/dissect/scheme.ts";
import { renderSchemePage, SCHEME_PAGE, schemeData, writeSchemePage } from "../src/scheme-page.ts";

const SCHEME = renderScheme({
  overview: "Shop sells items (source: crawl/home.md › Page).",
  parts: [
    { name: "pages", kind: "frontend", responsibilities: "Public pages at / and /items/{id}; the Login link goes to /app. Says <b>hi</b>.", citations: ["crawl/home.md › Page"] },
    { name: "cabinet", kind: "frontend", responsibilities: "The member area under /app.", citations: ["repos/web/map.md › Routes"] },
    { name: "api", kind: "backend", responsibilities: "Serves GET /api/items and POST /login.", citations: ["repos/web/map.md › API endpoints"] },
    { name: "pg", kind: "datastore", responsibilities: "The tables.", citations: ["repos/web/map.md › Models"] },
    { name: "stripe", kind: "thirdparty", responsibilities: "Payments.", citations: ["repos/web/map.md › Integrations"] },
  ],
  connections: [
    { from: "pages", to: "api", how: "Fetches the items.", endpoints: ["GET /api/items"], citations: ["api/endpoints.md › /api"] },
    { from: "api", to: "pg", how: "Reads the tables.", endpoints: [], citations: ["repos/web/map.md › Models"] },
    { from: "api", to: "stripe", how: "Charges the card.", endpoints: [], citations: ["repos/web/map.md › Integrations"] },
  ],
  entryPoints: [{ actor: "guest", description: "Starts at the home page.", routes: ["/", "/items/{id}"], citations: ["crawl/home.md › Page"] }],
  entities: [{ name: "Item", description: "A thing for sale.", citations: ["repos/web/map.md › Models"] }],
  limitations: ["No production crawl (api/endpoints.md › Third-party hosts)."],
}, "Shop", "<!-- knowledge: web abc1234 2026-10-26T00:00:00.000Z -->");
const MAP = "# Map: web\n\n## Routes\n\nPage routes.\n\n- `/` (src/app/page.tsx:1)\n- `/items/{id}` (src/app/items/[id]/page.tsx:1)\n- `/app` (src/app/app/page.tsx:1)\n- `/app/login` (src/app/app/login/page.tsx:1)\n- `/uploads/{path}` (src/app/uploads/route.ts:6)\n\n## API endpoints\n\nHandlers.\n\n- `GET /api/items` (src/app/api/items/route.ts:4)\n- `POST /login` (src/app/login/route.ts:2)\n- `GET /uploads/{path}` (src/app/uploads/route.ts:6)\n\n## Models\n\n- none\n";
const HOME = "# / — Shop\n\n### Page\n\n- route: /\n- url: https://staging.shop.test/\n- title: Shop\n- crawled: 2026-10-26T00:00:00.000Z as guest\n";
const written = (id: string, title: string) => ({ id, title, status: "written", type: "e2e", priority: "P1", tiers: ["dev"], tags: [], recordedSteps: 2, lastRun: { result: "passed", at: "2026-11-08T10:00:00.000Z" } });
const COVERAGE = {
  product: "Shop",
  parts: [],
  features: [
    { slug: "store", title: "The store", unplanned: false, routes: ["/items/3", "/"], suites: [{ file: "tests/store.e2e.ts", tests: [written("store-1", "A guest opens an item"), { id: "store-2", title: "A guest pays", status: "planned", type: "e2e", priority: "P0", tiers: ["dev"], tags: [], recordedSteps: 0 }] }] },
    { slug: "login", title: "Log in", unplanned: false, routes: [], suites: [{ file: "tests/login.e2e.ts", tests: [written("login-1", "A member logs in")] }] },
    { slug: "cabinet-home", title: "Cabinet home", unplanned: false, routes: [], suites: [] },
  ],
  uncovered: { parts: [{ name: "pg", kind: "datastore", reason: "datastore: no case reaches it directly" }], routes: [], endpoints: [] },
} as unknown as Coverage;

async function project(scheme = SCHEME): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "omniqa-scheme-page-"));
  await mkdir(join(cwd, ".omniqa", "knowledge", "repos", "web"), { recursive: true });
  await mkdir(join(cwd, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(cwd, ".omniqa", "product.yaml"), "name: Shop\nenvironments:\n  staging:\n    url: https://staging.shop.test\n");
  await writeFile(join(cwd, ".omniqa", "knowledge", "scheme.md"), scheme);
  await writeFile(join(cwd, ".omniqa", "knowledge", "repos", "web", "map.md"), MAP);
  await writeFile(join(cwd, ".omniqa", "knowledge", "crawl", "home.md"), HOME);
  return cwd;
}

test("parseSchemeDetails reads the entry points with their routes, the entities and the limitations back, sources apart", () => {
  assert.deepEqual(parseSchemeDetails(SCHEME), {
    entryPoints: [{ actor: "guest", description: "Starts at the home page.", routes: ["/", "/items/{id}"], citations: ["crawl/home.md › Page"] }],
    entities: [{ name: "Item", description: "A thing for sale.", citations: ["repos/web/map.md › Models"] }],
    limitations: ["No production crawl (api/endpoints.md › Third-party hosts)."],
  });
  assert.deepEqual(parseSchemeDetails(""), { entryPoints: [], entities: [], limitations: [] });
});

test("schemeData deals the maps' routes and handlers out to the parts by the paths they name, the plan's features by their routes or name, and carries the rest of the scheme", async () => {
  const d = await schemeData(await project(), COVERAGE);
  assert.ok(d !== undefined);
  assert.deepEqual([d.product, d.overview, d.commit], ["Shop", "Shop sells items.", "web abc1234"]);
  assert.deepEqual(d.parts.map((p) => [p.name, p.routes.map((r) => r.route), p.endpoints.map((e) => e.endpoint)]), [
    ["pages", ["/", "/items/{id}"], []],
    ["cabinet", ["/app", "/app/login"], []],
    ["api", [], ["GET /api/items", "POST /login"]],
    ["pg", [], []],
    ["stripe", [], []],
  ], "/app goes to the part about it, not to the one that also links to it; a handler nobody names stays off");
  assert.deepEqual(d.parts[0]!.routes[0], { route: "/", title: "Shop", file: "src/app/page.tsx:1" }, "a crawled page brings its title");
  assert.deepEqual(d.parts[0]!.citations, ["crawl/home.md › Page"]);
  assert.deepEqual(d.connections.map((c) => [c.from, c.to, c.how, c.endpoints]), [["pages", "api", "Fetches the items.", ["GET /api/items"]], ["api", "pg", "Reads the tables.", []], ["api", "stripe", "Charges the card.", []]]);
  assert.deepEqual(d.features.map((f) => [f.slug, f.part, f.cases.length]), [["store", "pages", 2], ["login", undefined, 1], ["cabinet-home", "cabinet", 0]], "by the routes' owner, else by the name, else unanchored");
  assert.deepEqual(d.features[0]!.cases[0], { id: "store-1", title: "A guest opens an item", status: "written", priority: "P1", lastRun: { result: "passed", at: "2026-11-08T10:00:00.000Z" } });
  assert.deepEqual(d.uncovered, [{ name: "pg", kind: "datastore", reason: "datastore: no case reaches it directly" }]);
  assert.equal(d.entities[0]!.name, "Item");
  assert.equal(await schemeData(await project("# Product scheme: Shop\n\n## Parts\n\n- none\n"), COVERAGE), undefined, "no parts, no page");
  const bare = await schemeData(await project());
  assert.deepEqual([bare?.features, bare?.uncovered, bare?.product], [[], [], "Shop"], "without coverage: no features; the name is product.yaml's");
  const unnamed = await mkdtemp(join(tmpdir(), "omniqa-scheme-page-"));
  await mkdir(join(unnamed, ".omniqa", "knowledge"), { recursive: true });
  await writeFile(join(unnamed, ".omniqa", "knowledge", "scheme.md"), SCHEME);
  assert.equal((await schemeData(unnamed))?.product.startsWith("omniqa-scheme-page-"), true, "without product.yaml: the folder's name");
});

test("the page is one self-contained document: the data embedded as JSON that cannot close its script, no external asset, the product in the title", async () => {
  const d = (await schemeData(await project(), COVERAGE)) as NonNullable<Awaited<ReturnType<typeof schemeData>>>;
  const html = renderSchemePage(d);
  assert.match(html, /^<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8">[^\n]*<title>Scheme: Shop<\/title><style>[\s\S]*?<\/style><\/head>\n<body>\n/);
  assert.match(html, /\n<header><h1>Shop <span class="stamp">· scheme · knowledge web abc1234<\/span><\/h1>/);
  assert.match(html, /\n<script>const D = \{"product":"Shop","overview":"Shop sells items\.","commit":"web abc1234","parts":\[\{"name":"pages"/);
  assert.ok(html.includes('Says \\u003cb>hi\\u003c/b>.'), "a < in the data is escaped");
  const data = html.split("\n").find((l) => l.startsWith("<script>const D = ")) as string;
  assert.equal(data.includes("</"), false, "nothing in the data can close the script");
  assert.doesNotMatch(html, /src="http|href="http|@import|url\(http/, "nothing is fetched from the network");
  assert.match(html, /<\/script>\n<\/body>\n<\/html>\n$/);
});

test("writeSchemePage writes the page next to the scheme, leaves it alone when nothing changed, and does nothing without a scheme", async () => {
  const cwd = await project();
  assert.equal(await writeSchemePage(cwd, COVERAGE), true);
  const file = join(cwd, SCHEME_PAGE);
  const before = await stat(file);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await writeSchemePage(cwd, COVERAGE), true);
  assert.equal((await stat(file)).mtimeMs, before.mtimeMs, "unchanged content is not rewritten");
  assert.match(await readFile(file, "utf8"), /<title>Scheme: Shop<\/title>/);
  const empty = await mkdtemp(join(tmpdir(), "omniqa-scheme-page-"));
  assert.equal(await writeSchemePage(empty), false);
});
