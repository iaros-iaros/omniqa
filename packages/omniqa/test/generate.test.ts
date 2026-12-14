import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeModelServer, fakeProject, filesHolding, gitIn, gitProject, runCli, withMarkers, type FakeModelServer } from "./helpers.ts";

const PAGES: Record<string, [number, string]> = {
  "/": [200, `<!doctype html><title>Shop</title>
<nav><a href="/about">About</a> <a href="/missing">Missing</a></nav>
<form action="/search"><input name="q" placeholder="Search"><button>Go</button></form>
<button id="add">Add to cart</button>
<p id="cart">Cart: 0 items</p>
<script>let n = 0; document.getElementById('add').onclick = () => { n++; document.getElementById('cart').textContent = 'Cart: ' + n + ' item' + (n === 1 ? '' : 's'); };</script>`],
  "/about": [200, '<!doctype html><title>About</title><p>About us</p><script>console.error("boom")</script>'],
  "/search": [200, "<!doctype html><title>Search</title><p>Results for anime</p>"],
};

const FLOW = { file: "flows", title: "guest can add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] };
const FORM = { file: "forms", title: "guest can search", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'fill "Search" with "anime"' }, { kind: "do", value: 'click "Go"' }, { kind: "assert", value: "results for anime are shown" }] };

let site: Server;
let models: FakeModelServer;
let dir: string;

before(async () => {
  site = createServer(withMarkers((req, res) => {
    const [status, body] = PAGES[new URL(req.url ?? "/", "http://x").pathname] ?? [404, "<!doctype html><title>404</title><p>Not here</p>"];
    res.statusCode = status;
    res.setHeader("content-type", "text/html");
    res.end(body);
  }));
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  models = await fakeModelServer();
  dir = await fakeProject(`http://127.0.0.1:${(site.address() as { port: number }).port}`, models);
  // A cap under the desktop viewport's 1280 px: the first runs' screenshots come scaled down.
  const config = join(dir, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace('model: "fake",', 'model: "fake", maxImageEdge: 1000,'));
});
after(async () => {
  site.close();
  await models.close();
});

const file = (rel: string) => readFile(join(dir, "tests", rel), "utf8");
const count = (role: string) => models.calls.filter((r) => r === role).length;

test("generate --from-crawl writes the smoke suite, runs it once, drops what failed and leaves recordings", async () => {
  const crawled = await runCli(["crawl"], dir);
  assert.equal(crawled.code, 0, crawled.stdout + crawled.stderr);
  models.writerAnswer = { tests: [FLOW, FORM] };
  const r = await runCli(["generate", "--from-crawl"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /generated 5 tests in 3 files on staging; 4 kept, 1 dropped:\n  - smoke\/routes: \/missing loads[^\n]* — [^\n]*404/);
  assert.match(r.stdout, /\n  tests\/smoke\/routes\.e2e\.ts \(2 tests\)\n  tests\/smoke\/flows\.e2e\.ts \(1 test\)\n  tests\/smoke\/forms\.e2e\.ts \(1 test\)\n/);
  const routes = await file("smoke/routes.e2e.ts");
  assert.match(routes, /test\("\/ loads without console errors"/);
  assert.match(routes, /test\("\/about loads", async \(\{ page \}\) => \{\n  await opens\(page, "\/about"\);/);
  assert.doesNotMatch(routes, /missing/);
  assert.match(await file("smoke/flows.e2e.ts"), /await agent\.do\("click \\"Add to cart\\""\);/);
  assert.match(await file("__recordings__/smoke/flows.json"), /"Add to cart"/);
  assert.match(await file("__recordings__/smoke/forms.json"), /"anime"/);
  assert.equal(count("writer"), 1);
  assert.ok(count("executor") >= 5, models.calls.join(","));
  assert.equal(count("verifier"), 2);
  assert.ok(models.calls.every((role, i) => (role !== "executor" && role !== "verifier") || models.images[i] === 1), "every executor and verifier call carried the screenshot");
  const shot = models.lastImage("executor")!;
  assert.deepEqual([shot.readUInt32BE(16), shot.readUInt32BE(20)], [1000, 563], "scaled to the model's maxImageEdge");
  assert.deepEqual(await filesHolding(dir, "iVBORw0KGgo"), [], "no screenshot (a base64 PNG starts iVBORw0KGgo) reaches a run log, a recording or a report");
});

test("the generated suite replays with zero model calls", async () => {
  const callsBefore = models.calls.length;
  const r = await runCli(["test", "tests/smoke"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /4 passed/);
  assert.equal(models.calls.length, callsBefore);
});

test("generate refuses to overwrite generated files unless --force", async () => {
  const refused = await runCli(["generate", "--from-crawl"], dir);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /tests\/smoke\/routes\.e2e\.ts, tests\/smoke\/flows\.e2e\.ts, tests\/smoke\/forms\.e2e\.ts already exist; re-run with --force/);
  models.writerAnswer = { tests: [FLOW] };
  const forced = await runCli(["generate", "--from-crawl", "--force"], dir);
  assert.equal(forced.code, 0, forced.stdout + forced.stderr);
  assert.match(forced.stdout, /generated 4 tests in 2 files on staging; 3 kept, 1 dropped/);
  assert.ok(existsSync(join(dir, "tests", "smoke", "forms.e2e.ts")), "files the run did not write are left alone");
});

test("generate --from-ticket writes one test per acceptance criterion under tickets/", async () => {
  await writeFile(join(dir, "SHOP-1.md"), "# Cart starts empty\n\nA guest sees an empty cart.\n\n## Acceptance criteria\n\n- the cart shows zero items\n- adding a product counts it\n");
  models.writerAnswer = {
    tests: [
      { file: "ignored", title: "the cart shows zero items", steps: [{ kind: "goto", value: "/" }, { kind: "assert", value: "the cart shows zero items" }] },
      { file: "ignored", title: "adding a product counts it", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] },
    ],
  };
  const r = await runCli(["generate", "--from-ticket", "SHOP-1.md"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /generated 2 tests in 1 file on staging; 2 kept, 0 dropped/);
  const text = await file("tickets/shop-1.e2e.ts");
  assert.match(text, /tests for ticket SHOP-1/);
  assert.match(text, /test\("the cart shows zero items"/);
  assert.match(text, /test\("adding a product counts it"/);
  assert.ok(existsSync(join(dir, "tests", "__recordings__", "tickets", "shop-1.json")));
});

test("generate with a scenario writes under generated/, and --persist commits the files on the branch under test", async () => {
  const remote = await gitProject(dir);
  models.writerAnswer = { tests: [{ file: "x", title: "guest sees an empty cart", steps: [{ kind: "goto", value: "/" }, { kind: "assert", value: "the cart shows zero items" }] }] };
  const r = await runCli(["generate", "a guest sees the cart", "--persist"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /omniqa persist: committed [0-9a-f]{7} on feature/);
  assert.ok(existsSync(join(dir, "tests", "generated", "a-guest-sees-the-cart.e2e.ts")));
  const message = await gitIn(remote, "log", "-1", "--format=%B", "feature");
  assert.match(message, /^test: generate "a guest sees the cart"\n\ngenerated 1 test in 1 file on staging; 1 kept, 0 dropped/);
  assert.equal(await gitIn(remote, "ls-tree", "--name-only", "-r", "feature", "--", "tests/generated", "tests/__recordings__/generated"), "tests/__recordings__/generated/a-guest-sees-the-cart.json\ntests/generated/a-guest-sees-the-cart.e2e.ts");
  await gitIn(dir, "checkout", "-q", "main");
  const onMain = await runCli(["generate", "a guest sees the cart", "--persist"], dir);
  assert.equal(onMain.code, 1);
  assert.match(onMain.stderr, /needs a git host/);
});

test("generate --project mobile records the first run in the mobile layer only", async () => {
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace(/\/\/ \{ name: "mobile", device: "iPhone 17" \}[^\n]*/, '{ name: "mobile", device: "Pixel 7" },'));
  models.writerAnswer = { tests: [{ file: "x", title: "mobile guest can add to cart", steps: FLOW.steps }] };
  const r = await runCli(["generate", "--project", "mobile", "--no-persist", "a mobile guest adds to the cart"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /generated 1 test in 1 file on staging \(mobile\); 1 kept, 0 dropped/);
  const recording = JSON.parse(await file("__recordings__/generated/a-mobile-guest-adds-to-the-cart.json")) as Record<string, Record<string, { actions?: unknown; projects?: Record<string, unknown> }>>;
  const steps = Object.values(recording["mobile guest can add to cart"]!);
  assert.equal(steps.length, 2);
  assert.ok(steps.every((s) => s.actions === undefined && s.projects?.mobile !== undefined), JSON.stringify(steps));
  const bad = await runCli(["generate", "--project", "tablet", "x"], dir);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--project "tablet" is not a configured project \(desktop, mobile\)/);
  await writeFile(join(dir, "omniqa.config.ts"), config);
});
