import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listFiles } from "../src/ingest.ts";
import { dissectStatic, normalizeRoute, parseStaticSections, renderStaticSections, STATIC_CAPS, type Fact, type StaticFacts } from "../src/dissect/static.ts";
import { fixtureRepo } from "./dissect-fixture.ts";

const ev = (f: Fact) => `${f.file}:${f.line}`;
const by = <T extends Fact>(facts: T[], value: string): T | undefined => facts.find((f) => f.value === value);

test("normalizeRoute maps every placeholder syntax to {} and drops route groups and trailing slashes", () => {
  assert.equal(normalizeRoute("/users/{userId:number}/photos"), "/users/{}/photos");
  assert.equal(normalizeRoute("/chips/:type(subscription)"), "/chips/{}");
  assert.equal(normalizeRoute("/blog/[slug]"), "/blog/{}");
  assert.equal(normalizeRoute("/a/[...rest]"), "/a/{}");
  assert.equal(normalizeRoute("/(shop)/cart/"), "/cart");
  assert.equal(normalizeRoute("/x/<int:pk>"), "/x/{}");
  assert.equal(normalizeRoute("/files/*"), "/files/{}");
  assert.equal(normalizeRoute("/items/{n}"), "/items/{}");
  assert.equal(normalizeRoute(""), "/");
});

test("dissectStatic finds routes, handlers with group prefixes, models, auth, flags, integrations, env names, pipelines and tests with path:line evidence", async () => {
  const dir = await fixtureRepo();
  const { files } = await listFiles(dir);
  const s = await dissectStatic(dir, files);
  // handlers
  const h = (value: string, method: string) => s.handlers.find((f) => f.value === value && f.method === method);
  assert.deepEqual([ev(h("/api/items", "GET")!), h("/api/items", "GET")!.detector], ["src/server/routes.ts:4", "express"]);
  assert.deepEqual(h("/api/items", "GET")!.models, ["Item", "Order"], "models the route file's controller imports mention");
  assert.equal(ev(h("/api/items/{id}/buy", "POST")!), "src/server/routes.ts:5");
  assert.deepEqual([ev(h("/api/items/{id}", "DELETE")!), h("/api/items/{id}", "DELETE")!.detector], ["src/server/routes.ts:7", "fastify route"]);
  assert.deepEqual([ev(h("/api/health", "ANY")!), h("/api/health", "ANY")!.detector], ["pages/api/health.ts:1", "next api"]);
  assert.deepEqual([h("/api/orders", "GET")?.detector, h("/api/orders", "POST")?.detector], ["next app route", "next app route"]);
  assert.deepEqual([ev(h("/api/v1/auth/signup", "POST")!), h("/api/v1/auth/signup", "POST")!.detector, h("/api/v1/feed/item/{id}", "GET")?.detector], ["src/api/client.ts:2", "fetch call", "fetch call"], "template-literal fetch calls with a base url and placeholders");
  assert.equal(s.handlers.some((f) => /mailer|^\/db$/.test(f.value)), false, "DI container ->get('name') calls are not routes");
  const photos = h("/api/v1/users/{userId}/photos", "GET")!;
  assert.deepEqual([ev(photos), photos.detector, photos.handler, photos.models], ["api/routes/UserRoute.php:7", "league/route", "PhotosController::listAction", ["Album", "Photo"]]);
  assert.equal(ev(h("/api/v1/users/{userId}/photos", "POST")!), "api/routes/UserRoute.php:9");
  assert.deepEqual([ev(h("/api/auth/login", "POST")!), h("/api/auth/login", "POST")!.handler], ["api/routes/AuthRoute.php:4", "AuthController::loginAction"]);
  assert.equal(s.handlers.some((f) => f.value === "/api/admin"), false, "app.use mounts are not handlers");
  // routes
  const r = (value: string) => by(s.routes, value)!;
  assert.deepEqual([ev(r("/items/{id}")), r("/items/{id}").component, r("/items/{id}").detector], ["src/app/routes.tsx:3", "ItemPage", "react-router object"]);
  assert.deepEqual([r("/checkout").component, r("/checkout/{step}").component], ["Checkout", "Checkout"]);
  assert.deepEqual([ev(r("/account")), r("/account").component, r("/account").detector], ["src/app/routes.tsx:6", "Account", "react-router jsx"]);
  assert.deepEqual([r("/").detector, ev(r("/login"))], ["path string", "src/app/routes.tsx:7"]);
  assert.deepEqual([r("/blog/{slug}").detector, ev(r("/blog/{slug}")), r("/cart").detector, ev(r("/cart"))], ["next pages", "pages/blog/[slug].tsx:1", "next app", "app/(shop)/cart/page.tsx:1"]);
  assert.equal(s.routes.some((f) => f.value.includes("_app")), false);
  // models
  const m = (value: string) => by(s.models, value)!;
  assert.deepEqual([ev(m("Item")), m("Item").kind, ev(m("Order"))], ["prisma/schema.prisma:1", "prisma", "prisma/schema.prisma:4"]);
  assert.deepEqual([ev(m("carts")), m("carts").kind, m("carts").detector], ["src/db/migrations/001_init.sql:1", "migration", "sql"]);
  assert.deepEqual([ev(m("albums")), m("albums").detector], ["api/migrations/20241025_init.php:6", "phinx"]);
  assert.deepEqual([ev(m("Photo")), m("Photo").kind, ev(m("Album"))], ["api/modules/Users/Models/Photo.php:4", "model", "api/modules/Users/Models/Album.php:4"]);
  assert.deepEqual(s.models.filter((f) => /^(string|type|for)$/.test(f.value)), [], "docblock words are not models");
  assert.equal(m("UserFeature").detector, "php model");
  // auth
  assert.deepEqual([ev(by(s.auth, "CurrentUserAuth")!), by(s.auth, "CurrentUserAuth")!.detector], ["api/routes/UserRoute.php:8", "middleware"]);
  assert.equal(ev(by(s.auth, "requireAuth")!), "src/server/routes.ts:5");
  assert.deepEqual([ev(by(s.auth, "passport.authenticate")!), by(s.auth, "passport.authenticate")!.detector], ["src/auth/session.ts:2", "auth call"]);
  assert.deepEqual([ev(by(s.auth, "POST /api/auth/login")!), by(s.auth, "POST /api/auth/login")!.detector], ["api/routes/AuthRoute.php:4", "auth endpoint"]);
  // flags
  assert.deepEqual([ev(by(s.flags, "new-checkout")!), ev(by(s.flags, "dark_mode")!)], ["src/flags.ts:1", "src/flags.ts:2"]);
  assert.deepEqual([ev(by(s.flags, "Loyalty")!), by(s.flags, "Loyalty")!.detector], ["api/components/Feature/Features/LoyaltyFeature.php:2", "feature class"]);
  assert.equal(by(s.flags, "User"), undefined, "a model named *Feature outside a Features directory is not a flag");
  // integrations
  const kinds = Object.fromEntries(s.integrations.map((f) => [f.value, f.kind]));
  assert.deepEqual(kinds, { stripe: "payment", "stripe/stripe-php": "payment", "@segment/analytics-node": "analytics", "sentry/sentry": "analytics", nodemailer: "email", passport: "auth", ioredis: "storage", "@prisma/client": "storage", redis: "storage", postgres: "storage", Amplitude: "analytics" }, "directories four levels deep count, test directories do not");
  assert.equal(ev(by(s.integrations, "Amplitude")!), "api/app/components/Amplitude/Client.php:1");
  assert.match(ev(by(s.integrations, "stripe")!), /^package\.json:\d+$/);
  assert.equal(ev(by(s.integrations, "redis")!), "docker-compose.yml:6");
  // env names, never values
  const env = Object.fromEntries(s.env.map((f) => [f.value, [f.count, ev(f)]]));
  assert.deepEqual(env, { JWT_SECRET: [2, "src/auth/session.ts:3"], STRIPE_KEY: [2, "src/auth/session.ts:4"], API_BASE: [1, "src/api/client.ts:1"], DATABASE_URL: [1, ".env.example:3"], DB_HOST: [1, "api/.env.sample:1"] });
  // pipeline
  const p = (value: string) => by(s.pipeline, value)!;
  assert.deepEqual([p("CI").kind, ev(p("CI")), p("CI").detail], ["github-actions", ".github/workflows/ci.yml:1", "jobs: build, e2e"]);
  assert.deepEqual([p(".gitlab-ci.yml").kind, p(".gitlab-ci.yml").detail], ["gitlab-ci", "stages: build, test, deploy; jobs: build_api, test_api"]);
  assert.deepEqual([p("Dockerfile").kind, p("Dockerfile").detail, p("docker-compose.yml").detail, p("api").kind], ["dockerfile", "FROM node:24", "services: web, db, redis", "helm"]);
  // tests
  assert.deepEqual(s.tests.map((f) => [f.value, f.count, f.file]), [["codeception", 2, "api/codeception.yml"], ["playwright", 1, "playwright.config.ts"], ["vitest", 1, "package.json"]]);
  assert.deepEqual(s.skipped, []);
  assert.ok(s.read > 10 && s.ms >= 0);
  // rendering: the auth signals come before the auth-named files
  const text = `${renderStaticSections(s).join("\n")}\n`;
  const authRows = text.split("\n## Auth\n")[1]!.split("\n## ")[0]!.split("\n").filter((l) => l.startsWith("- "));
  assert.match(authRows[0]!, /middleware$/);
  assert.match(authRows.at(-1)!, /auth file$/);
  assert.doesNotMatch(text, /should-not-appear|real-secret/);
  assert.match(text, /\n- `GET \/api\/v1\/users\/\{userId\}\/photos` \(api\/routes\/UserRoute\.php:7\) → PhotosController::listAction \[models: Album, Photo\]\n/);
  assert.match(text, /\n- `\/items\/\{id\}` \(src\/app\/routes\.tsx:3\) → ItemPage\n/);
  assert.match(text, /\n- `Photo` \(api\/modules\/Users\/Models\/Photo\.php:4\) model\n/);
  assert.match(text, /\n## Config\n\n[^\n]*\n\n- `JWT_SECRET` ×2 \(src\/auth\/session\.ts:3\)\n/);
  assert.match(text, /\n## Dissection\n\n- files: \d+, read: \d+ in [\d.]+ s\n- format: \d+\n- skipped: nothing\n/);
  const back = parseStaticSections(`# x\n\n${text}`);
  assert.deepEqual(back.handlers.find((f) => f.value === "/api/v1/users/{userId}/photos" && f.method === "GET"), { value: "/api/v1/users/{userId}/photos", method: "GET", file: "api/routes/UserRoute.php", line: 7, detector: "map", handler: "PhotosController::listAction", models: ["Album", "Photo"] });
  assert.deepEqual(back.routes.find((f) => f.value === "/items/{id}"), { value: "/items/{id}", file: "src/app/routes.tsx", line: 3, detector: "map", component: "ItemPage" });
  assert.deepEqual(back.models.find((f) => f.value === "Photo"), { value: "Photo", file: "api/modules/Users/Models/Photo.php", line: 4, detector: "map", kind: "model" });
  // caps
  const capped = await dissectStatic(dir, files, { caps: { routeFiles: 1 } });
  assert.ok(capped.skipped.some((l) => /^routes: read 1 of \d+ candidate files \(cap routeFiles\)$/.test(l)), capped.skipped.join("\n"));
  assert.match(`${renderStaticSections(capped).join("\n")}\n`, /\n- skipped: routes: read 1 of \d+ candidate files \(cap routeFiles\)\n/);
  assert.equal(STATIC_CAPS.routeFiles, 300);
});

test("without a Next dependency a pages directory is not a router, and a Playwright-only repo counts its .test files as Playwright", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-dissect-"));
  for (const [rel, content] of Object.entries({ "package.json": '{ "name": "e2e", "devDependencies": { "@playwright/test": "1.64.1" } }', "playwright.config.ts": "export default {};\n", "pages/login.page.ts": "export class LoginPage {}\n", "tests/auth.test.ts": "test('a', () => {});\n", "tests/chat.test.ts": "test('b', () => {});\n" })) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  const s = await dissectStatic(dir, (await listFiles(dir)).files);
  assert.deepEqual(s.routes, []);
  assert.deepEqual(s.tests.map((f) => [f.value, f.count, f.file]), [["playwright", 2, "playwright.config.ts"]]);
});

test("a handler's models are the model names its code and its imports mention as whole words, the controller's own class left out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-dissect-"));
  for (const [rel, content] of Object.entries({
    "prisma/schema.prisma": ["Order", "Cart", "Item", "Tag"].map((name) => `model ${name} {\n  id Int @id\n}\n`).join(""),
    "src/routes.ts": ['import { load } from "./store";', 'app.get("/api/orders", (req, res) => res.json(new OrderList(reOrder, Order_2, PreOrder, load($Cart))));', ""].join("\n"),
    "src/store/index.ts": "export const load = (model) => Item.find(model); // Items, ItemTag\n",
    "routes/web.php": "<?php\nRoute::get('/api/photos', [Photo::class, 'list']);\n",
    "app/Models/Photo.php": "<?php\nclass Photo extends Model {\n  public function list() { return Album::all() + PhotoAlbum::all(); }\n}\n",
    "app/Models/Album.php": "<?php\nclass Album extends Model {}\n",
  })) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  const s = await dissectStatic(dir, (await listFiles(dir)).files);
  const models = (value: string) => s.handlers.find((h) => h.value === value)?.models;
  assert.deepEqual(models("/api/orders"), ["Cart", "Item"], "OrderList, reOrder, Order_2 and PreOrder are not Order; ItemTag is neither Item nor Tag; the import is the folder's index file");
  assert.deepEqual(models("/api/photos"), ["Album"], "Photo is the controller itself, PhotoAlbum another class");
});

test("a large API endpoints section is rendered per route file so the index searches it file by file, and parses back whole", () => {
  const handlers: StaticFacts["handlers"] = [];
  for (let i = 0; i < 120; i++) handlers.push({ value: `/api/${i % 2 === 0 ? "users" : "items"}/x${i}`, method: "GET", file: i % 2 === 0 ? "api/routes/UserRoute.php" : "api/routes/ItemRoute.php", line: i + 1, detector: "league/route", handler: `C${i}::a` });
  const facts: StaticFacts = { routes: [], handlers, models: [], auth: [], flags: [], integrations: [], env: [], pipeline: [], tests: [], skipped: [], files: 2, read: 2, ms: 1 };
  const text = `${renderStaticSections(facts).join("\n")}\n`;
  const headings = text.split("\n").filter((l) => l.startsWith("## "));
  assert.deepEqual(headings.slice(1, 4), ["## API endpoints", "## API endpoints: api/routes/ItemRoute.php", "## API endpoints: api/routes/UserRoute.php"]);
  assert.match(text, /\n## API endpoints\n\n[^\n]*120 handlers in 2 files[^\n]*\n\n- api\/routes\/ItemRoute\.php: 60 handlers\n- api\/routes\/UserRoute\.php: 60 handlers\n/);
  const back = parseStaticSections(`# x\n\n${text}`);
  assert.equal(back.handlers.length, 120);
  assert.deepEqual(back.handlers.find((h) => h.value === "/api/users/x0"), { value: "/api/users/x0", method: "GET", file: "api/routes/UserRoute.php", line: 1, detector: "map", handler: "C0::a" });
});
