import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChangeSet } from "../src/adapters.ts";
import { crossReference, renderXref } from "../src/dissect/xref.ts";
import { renderScheme } from "../src/dissect/scheme.ts";
import { mapEvidence, mapImpact, renderImpact, routeFits, type ImpactInputs } from "../src/impact.ts";
import { renderMap, type RepoFacts } from "../src/ingest.ts";
import { buildPlan } from "../src/plan.ts";

const STAMP = "<!-- knowledge: web abc1234 2026-10-22T00:00:00.000Z -->";
const facts: RepoFacts = {
  name: "web", source: "/repo/web", commit: "abc1234", files: 9, manifests: [], languages: [["ts", 5]], layout: [], rootFiles: [], routes: [], endpoints: [], components: [{ dir: "src/pages", entries: ["Home", "Checkout"] }], testIds: [], auth: { files: [], paths: [] },
  static: {
    routes: [{ value: "/", file: "src/routes.ts", line: 3, detector: "react-router object", component: "Home" }, { value: "/items/{id}", file: "src/routes.ts", line: 4, detector: "react-router object", component: "ItemPage" }, { value: "/about", file: "src/about.ts", line: 2, detector: "path string" }],
    handlers: [{ value: "/api/items", method: "GET", file: "src/server/api.ts", line: 7, detector: "express", handler: "listItems", models: ["Item"] }],
    models: [{ value: "Item", kind: "prisma", file: "src/db.ts", line: 2, detector: "prisma" }],
    auth: [{ value: "src/auth.ts", file: "src/auth.ts", line: 1, detector: "auth file" }],
    flags: [], integrations: [], env: [], pipeline: [], tests: [], skipped: [], files: 9, read: 5, ms: 1,
  },
};
const map = renderMap(facts, new Date("2026-10-22T00:00:00Z"), undefined, STAMP);
const xref = renderXref(crossReference({ endpoints: [{ method: "GET", pattern: "/api/items", pages: ["/"], statuses: "guest: 200 ×1", auth: "none" }], handlers: facts.static!.handlers, pages: ["/", "/items/{n}", "/about"], routes: facts.static!.routes, forms: [], models: facts.static!.models }), STAMP);
const base = { type: "e2e" as const, priority: "P1" as const, tier: "dev", tags: [], mutating: false, preconditions: "" };
const plan = buildPlan({ suites: [
  { slug: "shop", title: "Shop", cases: [{ ...base, title: "A guest opens the home page", knowledge: ["repos/web/map.md › Routes"], routes: ["/"] }, { ...base, title: "A guest opens an item", knowledge: ["crawl/items__n.md › Page"], routes: ["/items/{n}"] }, { ...base, title: "A guest reads about", knowledge: ["crawl/about.md"], routes: ["/about"] }] },
  { slug: "api", title: "API", cases: [{ ...base, type: "api", title: "A guest lists the items", knowledge: ["api/endpoints.md › /api"], routes: [] }] },
  { slug: "auth", title: "Auth", cases: [{ ...base, title: "A member signs in", knowledge: ["repos/web/map.md › Auth"], routes: ["/login"] }] },
  { slug: "far", title: "Far", cases: [{ ...base, title: "A guest reads the help", knowledge: ["crawl/help.md"], routes: ["/help"] }] },
] }, { product: "Shop", date: "2026-10-22" });
const scheme = renderScheme({
  overview: "A shop.",
  parts: [{ name: "web", kind: "frontend", responsibilities: "Pages.", citations: ["src/routes.ts:3"] }, { name: "api", kind: "backend", responsibilities: "Items.", citations: ["repos/web/map.md › API endpoints"] }, { name: "cdn", kind: "thirdparty", responsibilities: "Assets.", citations: ["crawl/help.md"] }],
  connections: [{ from: "web", to: "api", how: "The home page lists the items.", endpoints: ["GET /api/items"], citations: ["api/endpoints.md › /api"] }],
  entryPoints: [{ actor: "guest", routes: ["/"], description: "Browses.", citations: ["crawl/home.md"] }],
  entities: [{ name: "Item", description: "What is sold.", citations: ["repos/web/map.md › Models"] }],
  limitations: ["Nothing else."],
}, "Shop", STAMP);
const crawl = [{ route: "/", file: "home.md" }, { route: "/items/{n}", file: "items__n.md" }, { route: "/about", file: "about.md" }, { route: "/help", file: "help.md" }];
const changed = (files: ChangeSet["files"]): ChangeSet => ({ host: "local", repo: "web", kind: "manual", before: "a".repeat(40), after: "b".repeat(40), files, commits: [{ sha: "b".repeat(40), title: "feat: x" }] });
const inputs = (files: ChangeSet["files"]): ImpactInputs => ({ changeSet: changed(files), repoName: "web", maps: { web: map }, xref, plan, crawl, scheme });
const names = <T>(rows: { name: T; confidence: string }[]) => rows.map((r) => [r.name, r.confidence]);

test("mapEvidence lists every path:line row of a map by section, whole-file facts at line 1", () => {
  const rows = mapEvidence(map);
  assert.deepEqual(rows.filter((r) => r.section === "Routes").map((r) => [r.file, r.line]), [["src/routes.ts", 3], ["src/routes.ts", 4], ["src/about.ts", 2]]);
  assert.deepEqual(rows.filter((r) => r.section === "API endpoints").map((r) => [r.file, r.line]), [["src/server/api.ts", 7]]);
  assert.deepEqual(rows.filter((r) => r.section === "Auth").map((r) => [r.file, r.line, r.row.startsWith("- `src/auth.ts`")]), [["src/auth.ts", 1, true]]);
  assert.deepEqual(rows.filter((r) => r.section === "Models").map((r) => r.file), ["src/db.ts"]);
  assert.ok(rows.every((r) => r.section !== "Components"), "a directory listing is no path:line evidence");
});

test("a hunk on a route's line is exact for that route and pattern for the file's other routes, through xref to the pages, the plan and the scheme", () => {
  const i = mapImpact(inputs([{ path: "src/routes.ts", status: "modified", patch: "@@ -3 +3 @@\n-x\n+y\n" }]));
  assert.deepEqual(i.files, [{ path: "src/routes.ts", status: "modified", confidence: "exact" }]);
  assert.deepEqual(names(i.sections), [["repos/web/map.md › Routes", "exact"]]);
  assert.deepEqual(names(i.routes), [["/", "exact"], ["/items/{id}", "pattern"]]);
  assert.deepEqual(names(i.pages), [[{ route: "/", file: "crawl/home.md" }, "exact"], [{ route: "/items/{n}", file: "crawl/items__n.md" }, "pattern"]]);
  assert.deepEqual(i.endpoints, []);
  assert.deepEqual(i.cases.map((c) => [c.id, c.confidence]), [["shop-1", "exact"], ["shop-2", "pattern"]]);
  assert.match(i.cases[0]!.via, /route \//);
  assert.match(i.cases[0]!.via, /repos\/web\/map\.md › Routes/);
  assert.deepEqual(names(i.scheme), [[{ kind: "part", name: "web" }, "exact"], [{ kind: "entry point", name: "guest" }, "exact"]]);
  assert.deepEqual(i.unmapped, []);
});

test("a whole-file fact (an auth file) is exact wherever the file changed; a handler's line reaches the endpoint, the api case and the scheme connection; a model reaches the endpoint at pattern", () => {
  const auth = mapImpact(inputs([{ path: "src/auth.ts", status: "modified", patch: "@@ -10 +10 @@\n-x\n+y\n" }]));
  assert.deepEqual(names(auth.sections), [["repos/web/map.md › Auth", "exact"]]);
  assert.deepEqual(auth.cases.map((c) => [c.id, c.confidence]), [["auth-1", "exact"]]);
  assert.deepEqual([auth.routes, auth.pages, auth.endpoints, auth.scheme, auth.unmapped], [[], [], [], [], []]);
  const api = mapImpact(inputs([{ path: "src/server/api.ts", status: "modified", patch: "@@ -7 +7 @@\n-x\n+y\n" }]));
  assert.deepEqual(names(api.sections), [["repos/web/map.md › API endpoints", "exact"]]);
  assert.deepEqual(names(api.endpoints), [["GET /api/items", "exact"]]);
  assert.deepEqual(api.cases.map((c) => [c.id, c.confidence]), [["api-1", "exact"]]);
  assert.deepEqual(names(api.scheme), [[{ kind: "part", name: "api" }, "exact"], [{ kind: "connection", name: "web → api" }, "exact"]]);
  const model = mapImpact(inputs([{ path: "src/db.ts", status: "modified", patch: "@@ -2 +2 @@\n-x\n+y\n" }]));
  assert.deepEqual(names(model.sections), [["repos/web/map.md › Models", "exact"]]);
  assert.deepEqual(names(model.endpoints), [["GET /api/items", "pattern"]]);
  assert.deepEqual(model.cases.map((c) => [c.id, c.confidence]), [["api-1", "pattern"]]);
  assert.deepEqual(names(model.scheme), [[{ kind: "connection", name: "web → api" }, "pattern"], [{ kind: "entity", name: "Item" }, "exact"]]);
});

test("files no fact cites are guesses by component stem, by a listed component directory or by a route path in their hunks, else unmapped", () => {
  const stem = mapImpact(inputs([{ path: "src/components/ItemPage.tsx", status: "modified", patch: "@@ -1 +1 @@\n-x\n+y\n" }]));
  assert.deepEqual(names(stem.routes), [["/items/{id}", "guess"]]);
  assert.deepEqual(stem.cases.map((c) => [c.id, c.confidence]), [["shop-2", "guess"]]);
  assert.deepEqual([stem.files[0]!.confidence, stem.unmapped], ["guess", []]);
  const dir = mapImpact(inputs([{ path: "src/pages/Checkout.tsx", status: "added", patch: "@@ -0,0 +1 @@\n+x\n" }]));
  assert.deepEqual(names(dir.sections), [["repos/web/map.md › Components", "guess"]]);
  assert.deepEqual([dir.cases, dir.unmapped], [[], []]);
  const hunk = mapImpact(inputs([{ path: "src/nav.ts", status: "modified", patch: "@@ -1 +1 @@\n-<a href='/about'>\n+<a href='/about'>About us</a>\n" }]));
  assert.deepEqual(names(hunk.pages), [[{ route: "/about", file: "crawl/about.md" }, "guess"]]);
  assert.deepEqual(hunk.cases.map((c) => [c.id, c.confidence]), [["shop-3", "guess"]]);
  const none = mapImpact(inputs([{ path: "docs/README.md", status: "modified", patch: "@@ -1 +1 @@\n-x\n+y\n" }, { path: "src/new.ts", status: "renamed", from: "src/old.ts" }]));
  assert.deepEqual(none.unmapped, ["docs/README.md", "src/new.ts"]);
  assert.deepEqual([none.sections, none.cases, none.scheme], [[], [], []]);
  assert.deepEqual(none.files.map((f) => f.confidence), [undefined, undefined]);
});

test("routeFits: a case's placeholder takes a page segment, a catch-all page takes no concrete case route, a page-object stem keeps its dots", () => {
  assert.equal(routeFits("/items/{n}", "/items/{n}"), "exact");
  assert.equal(routeFits("/items/{slug}", "/items/7"), "pattern");
  assert.equal(routeFits("/gift-cards", "/{n}"), undefined, "a catch-all page is not every page");
  assert.equal(routeFits("/items", "/items/{n}"), undefined);
  const catchAll = mapImpact({ ...inputs([{ path: "src/nav.ts", status: "modified", patch: "@@ -1 +1 @@\n-x\n+<a href='/wishlist'>\n" }]), crawl: [...crawl, { route: "/{n}", file: "n.md" }] });
  assert.deepEqual([catchAll.pages, catchAll.cases, catchAll.unmapped], [[], [], ["src/nav.ts"]], "a route path in a hunk is a guess only for the page it names exactly");
  const dotted = mapImpact({ ...inputs([{ path: "src/pages/Checkout.page.tsx", status: "modified", patch: "@@ -1 +1 @@\n-x\n+y\n" }]), maps: { web: map.replace("- `src/pages/`: Home, Checkout", "- `src/pages/`: Home, Checkout.page") } });
  assert.deepEqual(names(dotted.sections), [["repos/web/map.md › Components", "guess"]]);
});

test("renderImpact writes one table per kind and the unmapped list", () => {
  const text = renderImpact(mapImpact(inputs([{ path: "src/routes.ts", status: "modified", patch: "@@ -3 +3 @@\n-x\n+y\n" }, { path: "docs/README.md", status: "modified" }])));
  assert.match(text, /^# Impact: manual on web \(aaaaaaa\.\.bbbbbbb\): 1 commit, 2 files\n/);
  assert.match(text, /\n## Files\n\n\| file \| status \| confidence \|\n\|---\|---\|---\|\n\| src\/routes\.ts \| modified \| exact \|\n\| docs\/README\.md \| modified \| unmapped \|\n/);
  assert.match(text, /\n## Knowledge sections\n\n\| section \| confidence \| via \|\n\|---\|---\|---\|\n\| repos\/web\/map\.md › Routes \| exact \| src\/routes\.ts:3 \|\n/);
  assert.match(text, /\n## Cases\n\n\| case \| title \| status \| file \| confidence \| via \|\n\|---\|---\|---\|---\|---\|---\|\n\| shop-1 \| A guest opens the home page \| planned \| none \| exact \| [^|]+\|\n\| shop-2 \|/);
  assert.match(text, /\n## Unmapped files\n\n- docs\/README\.md\n/);
  assert.match(text, /\n## Endpoints\n\n- none\n/);
});
