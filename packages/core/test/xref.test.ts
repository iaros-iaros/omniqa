import { test } from "node:test";
import assert from "node:assert/strict";
import { crossReference, matchPath, parseEndpoints, parseForms, renderXref, type XrefInputs } from "../src/dissect/xref.ts";

test("matchPath grades a runtime path against a declared one: exact, pattern, guess or nothing", () => {
  assert.equal(matchPath("/api/v1/users/{n}/photos", "/api/v1/users/{userId:number}/photos"), "exact");
  assert.equal(matchPath("/api/v1/sellers/username/nina/items", "/api/v1/sellers/username/{sellerName}/items"), "pattern");
  assert.equal(matchPath("/proxy-api/v1/users/{n}", "/api/v1/users/{userId}"), "guess", "a declared path that ends the runtime path: a proxy prefix");
  assert.equal(matchPath("/api/v1/auth/login", "/auth/login"), "guess", "the last two segments agree");
  assert.equal(matchPath("/api/items", "/api/items/{id}"), undefined);
  assert.equal(matchPath("/somebody", "/:username"), "pattern");
  assert.equal(matchPath("/items/{n}", "/items"), undefined);
});

const inputs: XrefInputs = {
  endpoints: [
    { method: "GET", pattern: "/api/items", pages: ["/", "/items/{n}"], statuses: "guest: 200 ×2; free: 200 ×2", auth: "cookie" },
    { method: "GET", pattern: "/api/items/{n}", pages: ["/items/{n}"], statuses: "guest: 200 ×1", auth: "none" },
    { method: "POST", pattern: "/api/v1/auth/login", pages: [], statuses: "free: 302 ×1", auth: "none" },
    { method: "GET", pattern: "/api/unknown", pages: ["/"], statuses: "guest: 404 ×1", auth: "none" },
  ],
  handlers: [
    { value: "/api/items", method: "GET", file: "src/server/routes.ts", line: 3, detector: "express", models: ["Item"] },
    { value: "/api/items/{id}", method: "GET", file: "src/server/routes.ts", line: 4, detector: "express" },
    { value: "/api/auth/login", method: "POST", file: "api/routes/AuthRoute.php", line: 5, detector: "league/route", handler: "AuthController::loginAction" },
    { value: "/api/items/{id}", method: "DELETE", file: "src/server/routes.ts", line: 6, detector: "express" },
  ],
  pages: ["/", "/items/{n}", "/account", "/somebody", "/help/faq"],
  routes: [
    { value: "/", file: "app/routes.tsx", line: 2, detector: "react-router object" },
    { value: "/items/{id}", file: "app/routes.tsx", line: 3, detector: "react-router object", component: "ItemPage" },
    { value: "/{username}", file: "app/routes.tsx", line: 9, detector: "react-router object", component: "Profile" },
  ],
  forms: [
    { page: "/login", method: "POST", action: "/login", submitted: "POST /login → 302 → /" },
    { page: "/", method: "GET", action: "/api/items" },
  ],
  models: [{ value: "Item", file: "prisma/schema.prisma", line: 1, detector: "prisma", kind: "prisma" }],
};

test("crossReference matches endpoints, pages, forms and models with the best confidence and lists what stayed unmatched", () => {
  const x = crossReference(inputs);
  assert.deepEqual(x.endpoints, [
    { left: "GET /api/items", right: "GET /api/items", confidence: "exact", evidence: "src/server/routes.ts:3; pages /, /items/{n}" },
    { left: "GET /api/items/{n}", right: "GET /api/items/{id}", confidence: "exact", evidence: "src/server/routes.ts:4; pages /items/{n}" },
    { left: "POST /api/v1/auth/login", right: "POST /api/auth/login → AuthController::loginAction", confidence: "guess", evidence: "api/routes/AuthRoute.php:5" },
  ]);
  assert.deepEqual(x.unmatchedEndpoints, ["GET /api/unknown (pages /)"]);
  assert.deepEqual(x.unmatchedHandlers, ["DELETE /api/items/{id} (src/server/routes.ts:6)"]);
  assert.deepEqual(x.pages, [
    { left: "/", right: "/", confidence: "exact", evidence: "app/routes.tsx:2" },
    { left: "/items/{n}", right: "/items/{id} → ItemPage", confidence: "exact", evidence: "app/routes.tsx:3" },
    { left: "/account", right: "/{username} → Profile", confidence: "pattern", evidence: "app/routes.tsx:9" },
    { left: "/somebody", right: "/{username} → Profile", confidence: "pattern", evidence: "app/routes.tsx:9" },
  ], "a catch-all route takes any single segment: paths alone cannot tell /account from a username");
  assert.deepEqual(x.unmatchedPages, ["/help/faq"]);
  assert.deepEqual(x.forms, [
    { left: "/login: POST /login", right: "POST /login", confidence: "exact", evidence: "submit observed: POST /login → 302 → /" },
    { left: "/: GET /api/items", right: "GET /api/items", confidence: "pattern", evidence: "form action /api/items; src/server/routes.ts:3" },
  ]);
  assert.deepEqual(x.models, [{ left: "Item", right: "GET /api/items", confidence: "exact", evidence: "prisma/schema.prisma:1; src/server/routes.ts:3" }]);
});

test("renderXref writes one table per section plus the unmatched lists, and the endpoint and form rows parse back", () => {
  const text = renderXref(crossReference(inputs), "<!-- knowledge: shop abc1234 2026-10-17T18:00:00.000Z -->");
  assert.match(text, /^# Cross-reference\n<!-- knowledge: shop abc1234 [^\n]+ -->\n\n/);
  assert.deepEqual(text.split("\n").filter((l) => l.startsWith("## ")), ["## Endpoints to handlers", "## Pages to routes", "## Forms to endpoints", "## Models to endpoints", "## Unmatched endpoints", "## Unmatched handlers", "## Unmatched pages"]);
  assert.match(text, /\n\| GET \/api\/items\/\{n\} \| GET \/api\/items\/\{id\} \| exact \| src\/server\/routes\.ts:4; pages \/items\/\{n\} \|\n/);
  assert.match(text, /\n## Unmatched endpoints\n\n[^\n]*\n\n- GET \/api\/unknown \(pages \/\)\n/);
  // What the agents read about why a handler was never called says what the crawl does send: the login form, and no other.
  assert.match(text, /\n## Unmatched handlers\n\nCode handlers the crawl never called \(\d+\): pages the crawl did not reach, actions it never performs \(it submits only the login form\), or dead code\.\n/);
  const endpointsFile = "# API endpoints\n\n## /api\n\n- `GET /api/me` — pages: /, /account; guest: 401 ×2; free: 200 ×3; auth: cookie\n- `GET /api/items` — pages: none; guest: 200 ×1; auth: none\n\n## Third-party hosts\n\n- none\n";
  assert.deepEqual(parseEndpoints(endpointsFile), [
    { method: "GET", pattern: "/api/me", pages: ["/", "/account"], statuses: "guest: 401 ×2; free: 200 ×3", auth: "cookie" },
    { method: "GET", pattern: "/api/items", pages: [], statuses: "guest: 200 ×1", auth: "none" },
  ]);
  const formsFile = "# Forms\n\n| page | as | form | fields | submit | submit observed |\n|---|---|---|---|---|---|\n| /login | free | form 1 (POST /login) | text \"Email\" (name=email) | Log in | POST /login → 302 → / |\n| /login | guest | form 1 (POST /login) | text \"Email\" (name=email) | Log in | not submitted |\n| / | guest | form 2 (GET /search) | search \"q\" (name=q) | Go | not submitted |\n";
  assert.deepEqual(parseForms(formsFile), [
    { page: "/login", method: "POST", action: "/login", submitted: "POST /login → 302 → /" },
    { page: "/", method: "GET", action: "/search" },
  ]);
});

test("at equal confidence a handler with the endpoint's own method beats an ANY one, and a framework handler beats a path string", () => {
  const x = crossReference({
    endpoints: [{ method: "POST", pattern: "/api/auth/login", pages: ["/login"], statuses: "free: 200 ×1", auth: "cookie" }],
    handlers: [
      { value: "/api/auth/login", method: "ANY", file: "api/controllers/AuthController.php", line: 159, detector: "path string" },
      { value: "/api/auth/login", method: "POST", file: "api/routes/AuthRoute.php", line: 41, detector: "league/route", handler: "AuthController::loginAction" },
    ],
    pages: [],
    routes: [],
    forms: [],
    models: [],
  });
  assert.deepEqual(x.endpoints, [{ left: "POST /api/auth/login", right: "POST /api/auth/login → AuthController::loginAction", confidence: "exact", evidence: "api/routes/AuthRoute.php:41; pages /login" }]);
  assert.deepEqual(x.unmatchedHandlers, ["ANY /api/auth/login (api/controllers/AuthController.php:159)"]);
});
