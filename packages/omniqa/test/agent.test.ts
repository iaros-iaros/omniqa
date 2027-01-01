import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { firefoxExecutablePath } from "@omniqa/browser";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlan, readPlan, readState, stepKey, writePlan } from "@omniqa/core";
import { fakeGitHub, flat, gitIn, gitProject, linkOmniqa, pkgDir, runCli, runNotes, shopSite, withMarkers } from "./helpers.ts";

const SHOP = `<!doctype html><title>Shop</title>
<main>
  <h1>Shop</h1>
  <ul><li>Widget <button>Add to cart</button></li></ul>
  <p id="cart">Cart: 0 items</p>
  <a href="#checkout" id="go">Checkout</a>
  <section id="checkout" hidden><h2>Checkout</h2></section>
  <script>
    let n = 0;
    document.querySelector('button').onclick = () => { n++; document.getElementById('cart').textContent = 'Cart: ' + n + ' item' + (n === 1 ? '' : 's'); };
    document.getElementById('go').onclick = (e) => { e.preventDefault(); document.getElementById('checkout').hidden = false; };
  </script>
</main>`;

/** A model stand-in: picks the table row sharing the most words with the quoted label and reads its point off the screenshot's marker when the schema asks for one, waits while that row is disabled, quotes page text as evidence (its point is the last row that shares a word with the claim), judges re-plans by their outcome. Logs every call. */
const FAKE_MODELS = `import { appendFileSync } from "node:fs";
import { markerPoint } from ${JSON.stringify(join(pkgDir, "..", "core", "test", "png.ts"))};
const LOG = new URL("../model-calls.log", import.meta.url);
const pointed = (request, d) => {
  if (!("x" in (request.schema.properties ?? {}))) return d;
  const at = d.ref === "" || request.images?.[0] === undefined ? undefined : markerPoint(Buffer.from(request.images[0], "base64"), Number(d.ref.slice(1)));
  return { ...d, x: at?.x ?? -1, y: at?.y ?? -1 };
};
const words = (s) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
export const models = {
  async complete(role, request) {
    appendFileSync(LOG, role + "\\n");
    const p = request.prompt;
    if (role === "reviewer") {
      return /^Re-plan outcome: done$/m.test(p)
        ? { verdict: "test-rot", reasoning: "same flow, new label" }
        : { verdict: "behavior-changed", reasoning: "the flow is gone" };
    }
    const lines = p.split("\\n");
    if (lines[0].startsWith("Claim: ")) {
      const want = words(lines[0].slice("Claim: ".length)).filter((w) => w.length > 2);
      const scored = lines.slice(lines.indexOf("Visible text:") + 1).map((l) => ({ l, score: words(l).filter((w) => want.includes(w)).length }));
      const evidence = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score)[0]?.l ?? "";
      const ref = [...p.matchAll(/^(e\\d+) \\| \\w+ \\| ([^|\\n]+)/gm)].findLast((m) => words(m[2]).some((w) => want.includes(w)))?.[1] ?? "";
      return pointed(request, { ref, holds: evidence !== "", pending: p.includes("Working on it"), evidence, reasoning: evidence ? "quoted" : "nothing on the page mentions it" });
    }
    const [, verb, label, value] = /^Step: (\\w+) "([^"]+)"(?: with "([^"]*)")?/.exec(p) ?? [];
    const want = words(label ?? "");
    // The line of the last action names what it took off the screen and put on it: none of that was acted on.
    const taken = p.slice(p.indexOf("Actions taken so far in this step:"), p.indexOf("\\nPage: ")).replace(/^Last action: .*$/m, "");
    const acted = [...taken.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    if (acted.some((n) => words(n).some((w) => want.includes(w)))) return pointed(request, { verb: "done", ref: "", value: "", reason: "did it" });
    const rows = [...p.matchAll(/^(e\\d+) \\| \\w+ \\| ([^|\\n]+)(.*)/gm)].map((m) => ({ ref: m[1], name: m[2].trim(), disabled: m[3].includes("| disabled") }));
    const best = rows.map((r) => ({ r, score: words(r.name).filter((w) => want.includes(w)).length })).filter((x) => x.score > 0).sort((a, b) => b.score - a.score)[0];
    if (best === undefined) {
      const menu = rows.find((r) => r.name === "Menu");
      if (menu && !taken.includes('"Menu"')) return pointed(request, { verb: "click", ref: menu.ref, value: "", reason: "open the menu" });
      return pointed(request, { verb: "blocked", ref: "", value: "", reason: "nothing on the page matches " + label });
    }
    if (best.r.disabled) return pointed(request, { verb: "wait", ref: "", value: "", reason: label + " is disabled" });
    return pointed(request, { verb, ref: best.r.ref, value: value ?? "", reason: "best match" });
  },
};
`;

/** A nav that renders a Checkout link on wide screens and a Menu button that reveals it on narrow ones. */
const RESPONSIVE = `<!doctype html><title>Shop</title><meta name="viewport" content="width=device-width, initial-scale=1">
<main>
  <h1>Shop</h1>
  <nav></nav>
  <section id="checkout" hidden><h2>Checkout</h2></section>
  <script>
    const nav = document.querySelector("nav");
    const link = '<a href="#checkout">LINK</a>';
    const wire = () => { nav.querySelector("a").onclick = (e) => { e.preventDefault(); document.getElementById("checkout").hidden = false; }; };
    if (matchMedia("(max-width: 500px)").matches) {
      nav.innerHTML = "<button>Menu</button>";
      nav.querySelector("button").onclick = () => { nav.insertAdjacentHTML("beforeend", link); wire(); };
    } else { nav.innerHTML = link; wire(); }
  </script>
</main>`;
const NAV_SPEC = `import { test, expect } from "omniqa/test";
import { models } from "./fake-models.ts";

test.use({ models });

test("buyer can reach the checkout", async ({ page, agent }) => {
  await page.goto("/nav");
  await agent.do('click "Checkout"');
  await expect(page.getByRole("heading", { name: "Checkout" })).toBeVisible();
});
`;

const SPEC = `import { test, expect } from "omniqa/test";
import { models } from "./fake-models.ts";

test.use({ models });

test("buyer can check out", async ({ page, agent }) => {
  await page.goto("/");
  await agent.do('click "Add to cart"');
  await agent.assert("the cart shows one item");
  await agent.do('click "Checkout"');
  await expect(page.getByRole("heading", { name: "Checkout" })).toBeVisible();
});
`;

/** A page whose result takes `ms` to come. */
const slow = (ms: number) => `<!doctype html><title>Studio</title>
<main>
  <h1>Studio</h1>
  <p id="state">Working on it: 25%</p>
  <script>setTimeout(() => { document.getElementById("state").textContent = "Your result is ready"; }, ${ms});</script>
</main>`;
const SLOW_SPEC = `import { test } from "omniqa/test";
import { models } from "./fake-models.ts";

test.use({ models });

test("the studio shows its result", async ({ page, agent }) => {
  await page.goto("/slow");
  await agent.assert("the result is ready", { timeout: 20_000 });
});
`;
const SLOWER_SPEC = `import { test } from "omniqa/test";
import { models } from "./fake-models.ts";

test.use({ models });

test("the studio shows its result", async ({ page, agent }) => {
  await page.goto("/slower");
  await agent.do("give the page a moment");
  await agent.assert("the result is ready", { timeout: 15_000 });
});
`;

/** A chat that answers a message with `reply` a second and a half later, with a button to copy it, or not at all; its greeting is there with the page, or half a second `late`. */
const chat = (reply?: string, late = false) => `<!doctype html><title>Chat</title>
<main>
  <h1>Chat</h1>
  <section id="log"></section>
  <button id="send">Send message</button>
  <script>
    const log = document.getElementById("log");
    const greet = () => log.insertAdjacentHTML("afterbegin", '<div role="article" class="bubble left">Hello from the shop</div>');
    ${late ? "setTimeout(greet, 500);" : "greet();"}
    document.getElementById("send").onclick = () => {
      log.insertAdjacentHTML("beforeend", '<div role="article" class="bubble right">Do you ship on Sundays?</div><i class="typing">Working on it</i>');
      ${reply === undefined ? "" : `setTimeout(() => { log.querySelector(".typing").remove(); log.insertAdjacentHTML("beforeend", '<div role="article" class="bubble left">${reply} <button>Copy reply</button></div>'); }, 1500);`}
    };
  </script>
</main>`;
const REPLY_SPEC = `import { test } from "omniqa/test";
import { models } from "./fake-models.ts";

test.use({ models });

test("a visitor gets a reply", async ({ page, agent }) => {
  await page.goto("/chat");
  await agent.do('click "Send message"');
  await agent.assert("a reply appeared", { timeout: 6_000 });
});
`;

/** A wizard whose last button is on screen and disabled while the page works: eight seconds, more than its test has. */
const WIZARD = `<!doctype html><title>Studio</title>
<main>
  <h1>Studio</h1>
  <p id="state">One question left</p>
  <button id="next">Next</button> <button id="on" disabled>Continue</button>
  <script>
    const state = document.getElementById("state"), on = document.getElementById("on");
    document.getElementById("next").onclick = () => { state.textContent = "Making your picture"; setTimeout(() => { state.textContent = "Your picture is ready"; on.disabled = false; }, 8000); };
    on.onclick = () => { state.textContent = "The gallery is open"; };
  </script>
</main>`;
const WIZARD_SPEC = `import { test } from "omniqa/test";
import { models } from "./fake-models.ts";

test.use({ models });

test("the wizard goes on once its picture is made", async ({ page, agent }) => {
  await page.goto("/wizard");
  await agent.do('click "Next"');
  await agent.do('click "Continue"');
  await agent.assert("the gallery is open");
});
`;

/** A model that takes a second and a half over each answer. The first test asks it five times; the second has used three seconds of its time when it asks it twice, and hangs after that. */
const THINKING_SPEC = `import { test, expect } from "omniqa/test";
import { models } from "./fake-models.ts";

const seconds = (n) => new Promise((resolve) => setTimeout(resolve, n * 1_000));
test.use({ models: {
  async complete(role, request) {
    await seconds(1.5);
    return models.complete(role, request);
  },
} });

test("buyer can check out", async ({ page, agent }) => {
  await page.goto("/");
  await agent.do('click "Add to cart"');
  await agent.assert("the cart shows one item");
  await agent.do('click "Checkout"');
  await expect(page.getByRole("heading", { name: "Checkout" })).toBeVisible();
});

test("the product hangs", async ({ page, agent }) => {
  await page.goto("/");
  await seconds(3);
  await agent.do('click "Checkout"');
  await new Promise(() => {});
});
`;

/**
 * Three tests that hang, one after its step, one in it and one in an assert with a second of its own: the model's third answer names a
 * point beside the button, and none comes after it. The one that hangs in its step has used two seconds before it, and its last model
 * call ends, without an answer, in the hook that runs after it and takes four.
 */
const HANGING_SPEC = `import { test } from "omniqa/test";
import { models } from "./fake-models.ts";

const seconds = (n) => new Promise((resolve) => setTimeout(resolve, n * 1_000));
let asked = 0;
let giveUp = () => {};
test.use({ models: {
  async complete(role, request) {
    if (++asked >= 4) return new Promise((_, reject) => { giveUp = () => reject(new Error("no answer")); });
    const answer = await models.complete(role, request);
    return asked === 3 ? { ...answer, x: 1, y: 1 } : answer;
  },
} });

test.afterEach(async ({}, info) => {
  if (info.title !== "hangs in its step") return;
  giveUp();
  await seconds(4);
  info.annotations.push({ type: "hook", description: "ran to its end" });
});

test("hangs after its step", async ({ page, agent }) => {
  await page.goto("/wizard");
  await agent.do('click "Next"');
  await new Promise(() => {});
});

test("hangs in its step", async ({ page, agent }) => {
  await page.goto("/wizard");
  await seconds(2);
  await agent.do('click "Next"');
});

test("hangs in its assert", async ({ page, agent }) => {
  await page.goto("/wizard");
  await agent.assert("the gallery is open", { timeout: 1_000 });
});
`;

/** A chat that words its reply anew every time it is asked. */
const CHAT = `<!doctype html><title>Chat</title>
<main>
  <h1>Chat</h1>
  <button>Ask about delivery</button>
  <p id="reply"></p>
  <script>document.querySelector("button").onclick = () => { document.getElementById("reply").textContent = "Delivery takes " + Math.random() + " days"; };</script>
</main>`;
const CHAT_SPEC = `import { test } from "omniqa/test";
import { models } from "./fake-models.ts";

test.use({ models });

test("the reply answers the question", { tag: ["@chat"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.do('click "Ask about delivery"');
  await agent.assert("the reply says how long delivery takes");
});

test("a visitor can ask", { tag: ["@smoke", "@chat"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.do('click "Ask about delivery"');
});
`;

let server: Server;
let html = SHOP;
/** Pages served once each to the next requests of "/", before html: a page that differs on one load. */
const once: string[] = [];
let navHtml = RESPONSIVE;
let chatHtml = "";
let dir: string;

before(async () => {
  server = createServer(withMarkers((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(req.url === "/nav" ? navHtml : req.url === "/slow" ? slow(8_000) : req.url === "/slower" ? slow(13_000) : req.url === "/wizard" ? WIZARD : req.url === "/chat" ? chatHtml : (req.url === "/" ? once.shift() : undefined) ?? html);
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  dir = await mkdtemp(join(tmpdir(), "omniqa-e2e-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Shop", "--url", url, "--prod-url", url], dir);
  assert.equal(init.code, 0, init.stderr);
  // These tests replay on production: explore: false is the per-environment switch (both tiers explore by default).
  // They are the cached mode's tests: both environments replay on every project, as init wrote them (--no-replay below).
  const yaml = join(dir, ".omniqa", "product.yaml");
  await writeFile(yaml, (await readFile(yaml, "utf8")).replace(/(tier: prod[^\n]*\n)/, "$1    explore: false\n"));
  await writeFile(join(dir, "package.json"), '{ "name": "shop-tests", "private": true, "type": "module" }\n');
  await writeFile(join(dir, "tests", "fake-models.ts"), FAKE_MODELS);
  await writeFile(join(dir, "tests", "shop.e2e.ts"), SPEC);
});
after(() => server.close());

const calls = async () => (await readFile(join(dir, "model-calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
const recording = () => readFile(join(dir, "tests", "__recordings__", "shop.json"), "utf8");
const run = (...args: string[]) => runCli(["test", "--reporter=list", ...args], dir);
/** The last run's attempts as its JSON report has them, in the order they ran. */
const attempts = async () => {
  const report = JSON.parse(await readFile(join(dir, "test-results", "omniqa-run.json"), "utf8")) as { suites: { specs: { title: string; tests: { results: { status: string; duration: number; error?: { message: string }; annotations: { type: string }[] }[] }[] }[] }[] };
  return report.suites.flatMap((suite) => suite.specs.flatMap((spec) => spec.tests.flatMap((t) => t.results.map((x) => ({ title: spec.title, status: x.status, error: x.error?.message, ms: x.duration, annotations: x.annotations.map((a) => a.type) })))));
};

test("first run plans with the model and writes the recording", async () => {
  const r = await run();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(await calls(), ["executor", "executor", "executor", "executor", "executor"]);
  const rec = JSON.parse(await recording()) as Record<string, Record<string, { intent?: string; claim?: string; evidence?: string; actions?: Record<string, unknown>[] }>>;
  const steps = Object.values(rec["buyer can check out"]!);
  assert.equal(steps.length, 3);
  assert.equal(steps[0]!.actions?.[0]?.verb, "click");
  // The button as a user sees it: no css path, no test id, no locator candidates.
  assert.deepEqual(steps[0]!.actions?.[0], { verb: "click", seen: { role: "button", name: "Add to cart", under: "Shop", in: "main", after: "", before: "link Checkout" }, reaction: "screen" });
  assert.doesNotMatch(await recording(), /"targets"|"fingerprint"|"css"|nth-child/);
  assert.equal(steps[1]!.evidence, "Cart: 1 item");
  assert.equal(steps[2]!.actions?.[0]?.verb, "click");
});

test("second run replays with zero model calls", async () => {
  const r = await run();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal((await calls()).length, 5);
});

test("a renamed button triggers a reviewer-approved heal that updates the recording", async () => {
  html = SHOP.replace("Add to cart", "Add to basket");
  const r = await run();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // The button is where it was recorded, under another name: clicked there, the step is done, and the executor is not asked what is left.
  assert.deepEqual((await calls()).slice(5), ["executor", "reviewer"]);
  assert.match(await recording(), /Add to basket/);
  assert.match(r.stdout, /\n {9}healed {2}step 1 on desktop after 2 model calls \(test rot: same flow, new label\)\n/);
  assert.match(r.stdout, /- click button "Add to cart"/);
  assert.match(r.stdout, /\+ click button "Add to basket"/);
});

test("a removed flow goes red with the reviewer's verdict", async () => {
  html = SHOP.replace("Add to cart", "Add to basket").replace('<a href="#checkout" id="go">Checkout</a>', "");
  const r = await run();
  assert.equal(r.code, 1);
  assert.deepEqual((await calls()).slice(7), ["executor", "reviewer"]);
  assert.match(r.stdout, /behavior changed at step 3 \("click \\"Checkout\\""\) on desktop: the flow is gone/);
  // The run wrote its report: a page over the kinds, the e2e page with the test's steps and the one that failed, a frame for each action and assert, and their animation.
  assert.match(r.stdout, /\n  Report {7}report\/index\.html\n$/, "the summary's last row names the entry");
  const report = join(dir, "report");
  assert.deepEqual((await readdir(report, { recursive: true })).toSorted(), [".gitignore", "e2e", "e2e.html", "e2e/01-buyer-can-check-out", "e2e/01-buyer-can-check-out/01.webp", "e2e/01-buyer-can-check-out/02.webp", "e2e/01-buyer-can-check-out/03.webp", "e2e/01-buyer-can-check-out/steps.webp", "index.html"]);
  assert.match(await readFile(join(report, "index.html"), "utf8"), /<a class="panel kind" href="e2e\.html">[^]*buyer can check out/);
  const page = await readFile(join(report, "e2e.html"), "utf8");
  assert.match(page, /<span class="say">Click &quot;Add to cart&quot;<\/span><span class="cost">replayed · [\d.]+ s<\/span>[^]*?<button class="act" data-frame="0">Click &quot;Add to basket&quot;<\/button>/, "a step in the test's words, how it was done, and what was done in it");
  assert.match(page, /<li class="failed">[^]*?<span class="say">Click &quot;Checkout&quot;<\/span><span class="cost">2 model calls · [\d.]+ s<\/span>[^]*?<p class="why">Behavior changed: the flow is gone<\/p>[^]*?<button class="act failed" data-frame="2">The page when it failed<\/button>/, "the step that failed, with its reason and the page as it was left");
  assert.match(page, /<img alt="[^"]+" src="e2e\/01-buyer-can-check-out\/01\.webp" loading="lazy">/);
  const animation = await readFile(join(report, "e2e", "01-buyer-can-check-out", "steps.webp"));
  assert.deepEqual([animation.toString("latin1", 0, 4), animation.toString("latin1", 8, 16), animation.readUIntLE(24, 3) + 1], ["RIFF", "WEBPVP8X", 1280], "an animated WebP as wide as the window the test ran in");
  assert.deepEqual(await readdir(join(dir, "test-results")).then((names) => names.filter((n) => n.startsWith(".film"))), [], "the films the report was drawn from are gone");
});

test("a miss on an explore-off environment fails as stale without a model call", async () => {
  html = SHOP;
  const r = await run("--env", "production");
  assert.equal(r.code, 1);
  assert.equal((await calls()).length, 9);
  assert.match(r.stdout, /recording stale at step 1/);
  assert.match(r.stdout, /--allow-explore production/);
});

test("omniqa test --persist commits a heal on the branch under test; without the flag nothing is committed", async () => {
  const remote = await gitProject(dir);
  const refs = () => gitIn(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads");
  html = SHOP.replace("Add to cart", "Add to bag");
  const plain = await run("--env", "staging");
  assert.equal(plain.code, 0, plain.stdout + plain.stderr);
  assert.match(await recording(), /Add to bag/);
  assert.equal(await refs(), "main");
  html = SHOP.replace("Add to cart", "Add to crate");
  const persisted = await run("--env", "staging", "--persist");
  assert.equal(persisted.code, 0, persisted.stdout + persisted.stderr);
  assert.match(persisted.stdout + persisted.stderr, /omniqa persist: committed [0-9a-f]{7} on feature/);
  assert.equal(await refs(), "feature\nmain");
  const message = await gitIn(remote, "log", "-1", "--format=%B", "feature");
  assert.match(message, /^test: heal 1 step\n\nomniqa test: 1 passed, 0 failed, 0 flaky, 0 skipped in [\d.]+ s\n\nomniqa: healed step 1 \("click \\"Add to cart\\""\) on desktop after 2 model calls \(test rot: same flow, new label\)\n/);
  assert.match(message, /\n  - click button "Add to bag"\n  \+ click button "Add to crate"$/);
  assert.equal(await gitIn(remote, "ls-tree", "--name-only", "-r", "feature", "--", "tests/__recordings__"), "tests/__recordings__/shop.json");
  assert.ok((await gitIn(remote, "diff", "--name-only", "main", "feature")).split("\n").includes("tests/coverage.md"), "the refreshed coverage (the last results) goes with the heal");
});

test("omniqa test --persist commits nothing when the run healed and recorded nothing: the last results in the coverage are no change of the tests", async () => {
  // What a failed run, or a run on another day, finds: a committed coverage that differs from the fresh one in its results and date only.
  const coverage = join(dir, "tests", "coverage.md");
  await writeFile(coverage, (await readFile(coverage, "utf8")).replace(/^- date: .*$/m, "- date: 2000-01-01"));
  await gitIn(dir, "add", "tests/coverage.md");
  await gitIn(dir, "commit", "-q", "-m", "chore: the coverage of an earlier run");
  await gitIn(dir, "push", "-q", "origin", "feature");
  const head = await gitIn(dir, "rev-parse", "HEAD");
  const r = await run("--env", "staging", "--persist");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(await readFile(coverage, "utf8"), /2000-01-01/, "the file on disk is refreshed as after every run");
  assert.match(r.stdout + r.stderr, /omniqa persist: nothing to commit\n/);
  assert.equal(await gitIn(dir, "rev-parse", "HEAD"), head, "no commit, so no push and no pull request");
});

test("a recording an earlier version made by locators is converted by the run that replays it: its element found once more by them and kept by what a user sees, no model asked, and the run that persists commits it as that", async () => {
  // The step as an earlier version recorded it: locator candidates, a css path among them, and a fingerprint.
  const rec = JSON.parse(await recording()) as Record<string, Record<string, { actions?: Record<string, unknown>[] }>>;
  const step = Object.values(rec["buyer can check out"]!)[0]!;
  const seen = step.actions![0]!.seen;
  step.actions = [{ verb: "click", targets: [{ kind: "role", role: "button", name: "Add to crate" }, { kind: "css", value: "main > ul:nth-child(2) > li:nth-child(1) > button:nth-child(1)" }], fingerprint: { tag: "button", text: "Add to crate" }, reaction: "screen" }];
  await writeFile(join(dir, "tests", "__recordings__", "shop.json"), `${JSON.stringify(rec, null, 2)}\n`);
  await gitIn(dir, "add", "-A");
  await gitIn(dir, "commit", "-q", "-m", "chore: a recording as an earlier version made it");
  await gitIn(dir, "push", "-q", "origin", "feature");
  const asked = (await calls()).length;
  const r = await run("--env", "staging", "--persist");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal((await calls()).length, asked, "the step was replayed: no model was asked");
  assert.match(r.stdout, /\n {9}converted {2}step 1: elements kept by what a user sees, no css path or test id\n/);
  assert.deepEqual(Object.values((JSON.parse(await recording()) as typeof rec)["buyer can check out"]!)[0]!.actions, [{ verb: "click", seen, reaction: "screen" }]);
  assert.doesNotMatch(await recording(), /"targets"|"fingerprint"|nth-child/);
  assert.match(r.stdout + r.stderr, /omniqa persist: committed [0-9a-f]{7} on feature/);
  assert.match(await gitIn(dir, "log", "-1", "--format=%B"), /^test: convert 1 recording\n\nomniqa test: 1 passed, 0 failed, 0 flaky, 0 skipped in [\d.]+ s\n\nomniqa: converted 1 step of earlier recordings: each element was found once more by its recorded locators and is kept by what a user sees of it \(its role, its words, where it stands\), with no css path and no test id\. No model was asked\.$/);
  // Converted once: the next run replays what was kept and has nothing to say or to commit.
  const again = await run("--env", "staging", "--persist");
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.doesNotMatch(again.stdout, /converted/);
  assert.match(again.stdout + again.stderr, /omniqa persist: nothing to commit\n/);
  // The tests below find a committed coverage of an earlier day, as the test above left it.
  const coverage = join(dir, "tests", "coverage.md");
  await writeFile(coverage, (await readFile(coverage, "utf8")).replace(/^- date: .*$/m, "- date: 2000-01-01"));
  await gitIn(dir, "commit", "-q", "-m", "chore: the coverage of an earlier run", "tests/coverage.md");
  await gitIn(dir, "push", "-q", "origin", "feature");
});

test("a step taken out of a test by hand, and put back, costs no model call and needs no exploring: the step after it finds its recording a place away, the run says so, and a run that persists commits the file with that line", async () => {
  const spec = join(dir, "tests", "shop.e2e.ts");
  const [asked, kept] = [(await calls()).length, await recording()];
  const edited = async (source: string, why: string): Promise<void> => {
    await writeFile(spec, source);
    await gitIn(dir, "commit", "-q", "-m", why, "tests/shop.e2e.ts");
    await gitIn(dir, "push", "-q", "origin", "feature");
  };
  // The check of the cart is taken out: the click on Checkout is the test's second step now, and was recorded as its third.
  await edited(SPEC.replace('  await agent.assert("the cart shows one item");\n', ""), "test: the cart is not checked");
  const out = await run("--env", "staging", "--persist");
  assert.equal(out.code, 0, out.stdout + out.stderr);
  assert.equal((await calls()).length, asked, "a model may be asked on staging, and none was");
  assert.match(out.stdout, /\n {9}note {2}moved step 2 \("click \\"Checkout\\""\) on desktop: it was recorded as step 3; no model\n {15}was asked\n/);
  const steps = Object.entries((JSON.parse(await recording()) as Record<string, Record<string, { claim?: string }>>)["buyer can check out"]!);
  assert.deepEqual(steps.map(([key, step]) => `${key.slice(0, 2)}${step.claim ?? " a step"}`), ["0: a step", "1:the cart shows one item", "1: a step"], "the recording of the step that is gone stays");
  assert.match(await gitIn(dir, "log", "-1", "--format=%B"), /^test: record 1 recording\n\nomniqa test: 1 passed, 0 failed, 0 flaky, 0 skipped in [\d.]+ s\n\nomniqa: moved step 2 \("click \\"Checkout\\""\) on desktop: it was recorded as step 3; no model was asked\n?$/);
  // Put back, the check finds its recording where it stayed, and the click moves on again: the file is as it was. On production, where nothing is explored.
  await edited(SPEC, "test: the cart is checked again");
  const back = await run("--env", "production");
  assert.equal(back.code, 0, back.stdout + back.stderr);
  assert.equal((await calls()).length, asked);
  assert.match(back.stdout, /\n {9}note {2}moved step 3 \("click \\"Checkout\\""\) on desktop: it was recorded as step 2; no model\n {15}was asked\n/);
  assert.equal(await recording(), kept);
  // Moved once: the next run has nothing to say, and commits the file the run before it left.
  const again = await run("--env", "staging", "--persist");
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.doesNotMatch(again.stdout, /moved/);
  assert.match(again.stdout + again.stderr, /omniqa persist: committed [0-9a-f]{7} on feature/);
  // The tests below find a committed coverage of an earlier day, as the test above left it.
  const coverage = join(dir, "tests", "coverage.md");
  await writeFile(coverage, (await readFile(coverage, "utf8")).replace(/^- date: .*$/m, "- date: 2000-01-01"));
  await gitIn(dir, "commit", "-q", "-m", "chore: the coverage of an earlier run", "tests/coverage.md");
  await gitIn(dir, "push", "-q", "origin", "feature");
});

test("a group's run (omniqa test --group) commits what it healed with the refreshed coverage, under a title that names the group; in CI, where another group's job pushed first, its commit is made again on that one with the coverage written again", async () => {
  const [head, kept] = [await gitIn(dir, "rev-parse", "HEAD"), await recording()];
  const remote = await gitIn(dir, "remote", "get-url", "origin");
  const coverage = join("tests", "coverage.md");
  const dated = async (folder: string, day: string): Promise<void> => writeFile(join(folder, coverage), (await readFile(join(folder, coverage), "utf8")).replace(/^- date: .*$/m, `- date: ${day}`));
  await dated(dir, "2000-01-02");
  html = SHOP.replace("Add to cart", "Add to box");
  try {
    const r = await run("--env", "staging", "--persist", "--group", "untagged");
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /omniqa persist: committed [0-9a-f]{7} on feature/);
    assert.equal(await gitIn(dir, "log", "-1", "--format=%s"), "test: heal 1 step of untagged");
    assert.equal(await gitIn(dir, "diff", "--name-only", head, "HEAD"), "tests/__recordings__/shop.json\ntests/coverage.md", "the coverage goes with the heal, as in a run of every group");
    assert.equal(await gitIn(remote, "rev-parse", "feature"), await gitIn(dir, "rev-parse", "HEAD"));
    // A pipeline of two groups starts on a commit whose coverage is an earlier day's.
    await dated(dir, "2000-01-02");
    await gitIn(dir, "commit", "-q", "-m", "chore: the coverage of an earlier run", coverage);
    await gitIn(dir, "push", "-q", "origin", "feature");
    // The other group's job pushed first: its commit holds the coverage as it wrote it, with a result this run's state does not have.
    const other = await mkdtemp(join(tmpdir(), "omniqa-other-"));
    await gitIn(other, "clone", "-q", "-b", "feature", remote, ".");
    await writeFile(join(other, coverage), (await readFile(join(other, coverage), "utf8")).replace(/^- date: .*$/m, "- date: 2000-01-03").replace(/last: passed \d{4}-\d{2}-\d{2}/, "last: passed 2999-01-01"));
    await gitIn(other, "-c", "user.name=T", "-c", "user.email=t@t.test", "commit", "-q", "-a", "-m", "test: heal 1 step of @other");
    await gitIn(other, "push", "-q", "origin", "feature");
    const theirs = await gitIn(other, "rev-parse", "HEAD");
    html = SHOP.replace("Add to cart", "Add to tin");
    const ci = await runCli(["test", "--reporter=list", "--env", "staging", "--group", "untagged"], dir, { CI: "true" });
    assert.equal(ci.code, 0, ci.stdout + ci.stderr);
    const pushed = await gitIn(remote, "rev-parse", "feature");
    assert.match(ci.stdout + ci.stderr, new RegExp(`omniqa persist: committed ${pushed.slice(0, 7)} on feature`));
    assert.equal(await gitIn(remote, "rev-parse", "feature^"), theirs, "on the other job's commit");
    assert.equal(await gitIn(remote, "diff", "--name-only", theirs, "feature"), "tests/__recordings__/shop.json\ntests/coverage.md");
    assert.match(await gitIn(remote, "show", "feature:tests/__recordings__/shop.json"), /Add to tin/);
    const both = await gitIn(remote, "show", "feature:tests/coverage.md");
    assert.match(both, new RegExp(`^- date: ${new Date().toISOString().slice(0, 4)}`, "m"), "written again by this run");
    assert.match(both, /last: passed 2999-01-01/, "on the file the branch had: a result there that is newer than this run's stays");
  } finally {
    // The tests below find the shop and its recording as the tests above left them.
    html = SHOP.replace("Add to cart", "Add to crate");
    await writeFile(join(dir, "tests", "__recordings__", "shop.json"), kept);
  }
});

test("in CI, where the branch takes no push, the groups' jobs of one run put what they healed into one pull request: the first job opens it under the run's name, the next adds its commit and its lines to it", async () => {
  const [head, kept, config] = [await gitIn(dir, "rev-parse", "HEAD"), await recording(), await readFile(join(dir, "omniqa.config.ts"), "utf8")];
  const bare = await gitIn(dir, "remote", "get-url", "origin");
  const under = await gitIn(bare, "rev-parse", "feature");
  const github = await fakeGitHub(dir);
  // A job of a GitHub Actions run, on a schedule: a pull request whatever the branch.
  const job = () => runCli(["test", "--reporter=list", "--env", "staging", "--scheduled", "--group", "untagged"], dir, { CI: "true", GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "77", FAKE_TOKEN: "t" });
  try {
    await writeFile(join(dir, "omniqa.config.ts"), config.replace(/\/\/ gitHosts: [^\n]*/, `gitHosts: { github: { url: ${JSON.stringify(github.url)}, tokenEnv: "FAKE_TOKEN" } },`));
    await gitIn(dir, "remote", "set-url", "origin", "https://github.com/o/shop.git");
    await gitIn(dir, "remote", "set-url", "--push", "origin", bare);
    html = SHOP.replace("Add to cart", "Add to sack");
    const first = await job();
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.match(first.stdout + first.stderr, /omniqa persist: opened http:\/\/x\/o\/shop\/pull\/1 from omniqa\/heals-dev-e2e-77 into feature\n/);
    assert.deepEqual(github.opened.map((pr) => [pr.title, pr.head, pr.base]), [["test: heals of the dev e2e tests", "omniqa/heals-dev-e2e-77", "feature"]]);
    // The request says what was healed and why, a row a step; the commit keeps the run's own lines.
    assert.match(github.opened[0]!.body, /^## Healed: the product works, the tests were updated\n\nEach test below passed again[^\n]*\*\*Files changed\*\* shows each step as it was and as it is\.\n\n\| Group \| Test \| Healed step \| Why \|\n\|---\|---\|---\|---\|\n\| `untagged` \| buyer can check out \| \*\*\d\*\* · [^|\n]+ \| [^|\n]+ \|\n$/);
    assert.match(await gitIn(bare, "log", "-1", "--format=%b", "omniqa/heals-dev-e2e-77"), /^omniqa test: 1 passed[^\n]*\n\nomniqa: healed step \d /);
    const opened = await gitIn(bare, "rev-parse", "omniqa/heals-dev-e2e-77");
    assert.deepEqual([await gitIn(bare, "log", "-1", "--format=%s", opened), await gitIn(bare, "rev-parse", `${opened}^`), await gitIn(bare, "rev-parse", "feature")], ["test: heal 1 step of untagged", head, under], "the job's own commit, on the commit the run started on; the branch under test is untouched");
    // Another job of the same run heals too: its commit goes on top of the first one's, and the request has both jobs' lines.
    html = SHOP.replace("Add to cart", "Add to tub");
    const next = await job();
    assert.equal(next.code, 0, next.stdout + next.stderr);
    const added = await gitIn(bare, "rev-parse", "omniqa/heals-dev-e2e-77");
    assert.match(next.stdout + next.stderr, new RegExp(`omniqa persist: added ${added.slice(0, 7)} to http://x/o/shop/pull/1 \\(from omniqa/heals-dev-e2e-77 into feature\\)\\n`));
    assert.equal(await gitIn(bare, "rev-parse", `${added}^`), opened);
    assert.match(await gitIn(bare, "show", `${added}:tests/__recordings__/shop.json`), /Add to tub/);
    assert.equal(github.opened.length, 1);
    const table = github.opened[0]!.body.split("\n").filter((line) => line.startsWith("|"));
    assert.deepEqual([table.length, table.slice(2).every((line) => line.startsWith("| `untagged` | buyer can check out | **")), github.opened[0]!.body.endsWith(`${table.at(-1)}\n`)], [4, true, true], "the next job's row under the first one's, in the one table");
  } finally {
    // The tests below find the project, the shop and its recording as the tests above left them.
    await github.close();
    await gitIn(dir, "remote", "set-url", "origin", bare);
    await gitIn(dir, "config", "--unset", "remote.origin.pushurl").catch(() => undefined);
    await writeFile(join(dir, "omniqa.config.ts"), config);
    html = SHOP.replace("Add to cart", "Add to crate");
    await writeFile(join(dir, "tests", "__recordings__", "shop.json"), kept);
  }
});

const navRecording = async () => JSON.parse(await readFile(join(dir, "tests", "__recordings__", "nav.json"), "utf8")) as Record<string, Record<string, { actions?: unknown[]; projects?: Record<string, { seen: { name?: string } }[]> }>>;
const navStep = async () => Object.values((await navRecording())["buyer can reach the checkout"]!)[0]!;

test("a mobile project heals into its own layer and leaves the desktop actions alone", async () => {
  navHtml = RESPONSIVE.replace("LINK", "Checkout");
  await writeFile(join(dir, "tests", "nav.e2e.ts"), NAV_SPEC);
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace(/\/\/ \{ name: "mobile", device: "iPhone 17" \}[^\n]*/, '{ name: "mobile", device: "Pixel 7" },'));
  const desktop = await run("--env", "staging", "--project", "desktop", "tests/nav.e2e.ts");
  assert.equal(desktop.code, 0, desktop.stdout + desktop.stderr);
  assert.match((await runNotes(dir)).join("\n"), /^omniqa: recorded step 1 \("click \\"Checkout\\""\) on desktop: 2 model calls$/m);
  assert.match(desktop.stdout, /\n {9}recorded {2}step 1\n/, "a step that was recorded is a line under its test");
  const recordedBefore = await navStep();
  assert.equal(recordedBefore.actions?.length, 1);
  assert.equal(recordedBefore.projects, undefined);
  const mobile = await run("--env", "staging", "--project", "mobile", "tests/nav.e2e.ts");
  assert.equal(mobile.code, 0, mobile.stdout + mobile.stderr);
  assert.match(mobile.stdout, /\n {9}healed {2}step 1 on mobile after 4 model calls \(test rot: same flow, new label\)\n\s+replay missed action 1/);
  assert.match(mobile.stdout, /\+ click button "Menu"\n\s+\+ click link "Checkout"/);
  const recordedAfter = await navStep();
  assert.deepEqual(recordedAfter.actions, recordedBefore.actions, "the desktop actions are untouched");
  assert.deepEqual(recordedAfter.projects?.mobile?.map((a) => a.seen.name), ["Menu", "Checkout"]);
});

test("both projects then replay with zero model calls", async () => {
  const n = (await calls()).length;
  const r = await run("--env", "staging", "tests/nav.e2e.ts");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /2 passed/);
  assert.equal((await calls()).length, n);
});

test("a desktop heal leaves the mobile layer alone, and the mobile layer misses on its own", async () => {
  navHtml = RESPONSIVE.replace("LINK", "Checkout now");
  const layer = JSON.stringify((await navStep()).projects);
  const desktop = await run("--env", "staging", "--project", "desktop", "tests/nav.e2e.ts");
  assert.equal(desktop.code, 0, desktop.stdout + desktop.stderr);
  assert.match(desktop.stdout, /\n {9}healed {2}step 1 on desktop after/);
  const step = await navStep();
  assert.match(JSON.stringify(step.actions), /Checkout now/);
  assert.equal(JSON.stringify(step.projects), layer);
  const n = (await calls()).length;
  const mobile = await run("--env", "production", "--project", "mobile", "tests/nav.e2e.ts");
  assert.equal(mobile.code, 1);
  assert.match(flat(mobile.stdout), /recording stale at step 1 \("click \\"Checkout\\""\) on mobile: action 2 click link "Checkout" did not match/);
  assert.equal((await calls()).length, n);
});

test("--no-replay plans every step and verifies every assert through the models on every run, leaving a matching recording alone; --replay replays it with zero model calls", async () => {
  html = SHOP.replace("Add to cart", "Add to crate");
  const kept = await recording();
  for (const round of [1, 2]) {
    const n = (await calls()).length;
    const r = await run("--env", "staging", "--no-replay", "--project", "desktop", "tests/shop.e2e.ts");
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual((await calls()).slice(n), ["executor", "executor", "executor"], `round ${round}: the executor plans both steps, each done once its one recorded action is repeated, and the verifier checks the assert`);
    const notes = (await runNotes(dir)).join("\n");
    assert.match(notes, /^omniqa: planned step 1 \("click \\"Add to cart\\""\) on desktop: 1 model call$/m);
    assert.match(notes, /^omniqa: verified step 2 \("the cart shows one item"\) on desktop: "Cart: 1 item" \(1 model call\)$/m);
    assert.doesNotMatch(r.stdout, /planned|verified/, "a step planned or verified again is every run's routine: the report keeps it, the run's lines do not say it");
  }
  assert.equal(await recording(), kept, "the recording stays the reference");
  const n = (await calls()).length;
  const cached = await run("--env", "staging", "--replay", "--project", "desktop", "tests/shop.e2e.ts");
  assert.equal(cached.code, 0, cached.stdout + cached.stderr);
  assert.equal((await calls()).length, n, "switching back costs nothing");
});

test("--no-replay sends a step whose fresh plan differs from the recording to the reviewer: test rot rewrites it and --replay then replays it with zero model calls; a removed flow goes red", async () => {
  html = SHOP.replace("Add to cart", "Add to sack");
  const n = (await calls()).length;
  const r = await run("--env", "staging", "--no-replay", "--project", "desktop", "tests/shop.e2e.ts");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual((await calls()).slice(n), ["executor", "reviewer", "executor", "executor"], "the step whose button reads other words is done on the recorded button and reviewed, with no question in between; the matching one costs its one action");
  assert.match(r.stdout, /\n {9}healed {2}step 1 on desktop after 2 model calls \(test rot: same flow, new label\)\n\s+this run planned the step afresh and differs from the recording at action 1: click button "Add to sack" instead of click button "Add to crate"\n/);
  assert.match(await recording(), /Add to sack/);
  const m = (await calls()).length;
  const cached = await run("--env", "staging", "--replay", "--project", "desktop", "tests/shop.e2e.ts");
  assert.equal(cached.code, 0, cached.stdout + cached.stderr);
  assert.equal((await calls()).length, m);
  html = SHOP.replace("Add to cart", "Add to sack").replace('<a href="#checkout" id="go">Checkout</a>', "");
  const gone = await run("--env", "staging", "--no-replay", "--project", "desktop", "tests/shop.e2e.ts");
  assert.equal(gone.code, 1);
  assert.match(gone.stdout, /behavior changed at step 3 \("click \\"Checkout\\""\) on desktop: the flow is gone/);
});

test("a test whose group is in the environment's noReplay is walked by the model on every run, and a reply worded anew changes no recording; a test that has the tag second replays, and --replay is every group's for the run", async () => {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const saved = await readFile(yaml, "utf8");
  const recordings = join(dir, "tests", "__recordings__", "chat.json");
  const args = ["--env", "staging", "--project", "desktop", "tests/chat.e2e.ts"];
  html = CHAT;
  await writeFile(join(dir, "tests", "chat.e2e.ts"), CHAT_SPEC);
  await writeFile(yaml, saved.replace(/\n {4}replay: [^\n]*\n/, (line) => `${line}    noReplay: ["@chat"]\n`));
  try {
    const first = await run(...args);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const recorded = await readFile(recordings, "utf8");
    assert.match(recorded, /"evidence": "Delivery takes 0\.\d+ days"/, "the first walk is recorded, as every test's");
    await gitIn(dir, "add", "-A");
    await gitIn(dir, "commit", "-q", "-m", "test: ask the chat");
    const n = (await calls()).length;
    const second = await run(...args, "--persist");
    assert.equal(second.code, 0, second.stdout + second.stderr);
    assert.deepEqual((await calls()).slice(n), ["executor", "executor"], "the group's test: its step planned, its reply judged; the other test asked nothing");
    assert.match((await runNotes(dir)).join("\n"), /^omniqa: planned step 1 \("click \\"Ask about delivery\\""\) on desktop: 1 model call\nomniqa: verified step 2 \("the reply says how long delivery takes"\) on desktop: "Delivery takes 0\.\d+ days" \(1 model call\)$/);
    assert.equal(await readFile(recordings, "utf8"), recorded, "nothing of another reply is kept");
    assert.match(second.stdout + second.stderr, /omniqa persist: nothing to commit\n/);
    const m = (await calls()).length;
    const cached = await run(...args, "--replay");
    assert.equal(cached.code, 0, cached.stdout + cached.stderr);
    assert.deepEqual((await calls()).slice(m), ["executor"], "the step replays; the model is asked about the reply alone, whose recorded words are not on the page");
    assert.match((await runNotes(dir)).join("\n"), /^omniqa: re-verified step 2 /m);
    // In CI a failed test of the group is tried once more, as one that replays is not, unless --retries says how often.
    const ci = (...more: string[]) => runCli(["test", "--reporter=list", "--no-persist", ...args, ...more], dir, { CI: "true" });
    const down = CHAT.replace("<button>", "<button hidden>");
    once.push(down, CHAT, down);
    const tried = await ci();
    assert.equal(tried.code, 1, tried.stdout + tried.stderr);
    assert.match(tried.stdout, /\n  Failed {7}chat\.e2e\.ts › a visitor can ask\n[^]*\n  Flaky {8}chat\.e2e\.ts › the reply answers the question \(passed on a retry\)\n\n  Tests {8}0 passed · 1 failed · 1 flaky\n/);
    once.push(down);
    const single = await ci("--retries=0");
    assert.match(single.stdout, /\n  Failed {7}chat\.e2e\.ts › the reply answers the question\n[^]*\n  Tests {8}1 passed · 1 failed\n/, single.stdout + single.stderr);
  } finally {
    once.length = 0;
    await writeFile(yaml, saved);
    await rm(join(dir, "tests", "chat.e2e.ts"), { force: true });
    await rm(recordings, { force: true });
  }
});

test("omniqa test prints a test's model calls on its line and the run's in the summary; --max-calls stops the run cleanly at the limit, names what did not run to the end and exits 1", async () => {
  html = SHOP.replace("Add to cart", "Add to sack");
  const full = await run("--env", "staging", "--no-replay", "--project", "desktop", "tests/shop.e2e.ts");
  assert.equal(full.code, 0, full.stdout + full.stderr);
  assert.match(full.stdout, /\n  shop\.e2e\.ts\n {4}✓ {2}buyer can check out +[\d.]+s {4}3 calls\n[^]*\n  Tests {8}1 passed\n  Time {9}[\d.]+ s\n  Model calls {2}3\n$/);
  assert.equal(existsSync(join(dir, "report")), false, "a run in which every test passed writes no report and removes the one an earlier run left");
  const n = (await calls()).length;
  const cut = await run("--env", "staging", "--no-replay", "--project", "desktop", "--max-calls", "2", "tests/shop.e2e.ts");
  assert.equal(cut.code, 1, cut.stdout + cut.stderr);
  assert.equal((await calls()).length - n, 2, "no call past the limit");
  assert.match(cut.stdout, /\n {4}- {2}buyer can check out\n {9}the model call limit of 2 was reached \(--max-calls\) at step 3 \("click \\"Checkout\\""\) on\n {9}desktop\n/, "the test's own line says which step asked for the call that was not made");
  assert.match(cut.stdout, /\n  Call limit {3}the model call limit of 2 was reached \(--max-calls\); not run to the end:\n {15}shop\.e2e\.ts › buyer can check out\n\n  Tests {8}0 passed · 1 skipped\n  Time {9}[\d.]+ s\n  Model calls {2}2\n/);
  const last = (await readState(dir)).lastRuns?.at(-1);
  assert.deepEqual([last?.callLimit, last?.exitCode], [{ max: 2, notRun: ["shop.e2e.ts › buyer can check out"] }, 1]);
});

test("a test that fails on one load and passes on its retry is listed as flaky, and both attempts' model calls count, the failed attempt's review included", async () => {
  html = SHOP.replace("Add to cart", "Add to sack");
  once.push(html.replace('<a href="#checkout" id="go">Checkout</a>', ""));
  const n = (await calls()).length;
  const r = await run("--env", "staging", "--no-replay", "--project", "desktop", "--retries=1", "tests/shop.e2e.ts");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual((await calls()).slice(n), ["executor", "executor", "executor", "reviewer", "executor", "executor", "executor"]);
  assert.match(r.stdout, /\n  Flaky {8}shop\.e2e\.ts › buyer can check out \(passed on a retry\)\n\n  Tests {8}0 passed · 1 flaky\n  Time {9}[\d.]+ s\n  Model calls {2}7\n/);
  assert.deepEqual((await readState(dir)).lastRuns?.at(-1)?.flakyTests, ["shop.e2e.ts › buyer can check out"]);
});

const SAMPLE_SPEC = `import { test, expect } from "omniqa/test";
import { models } from "./fake-models.ts";

test.use({ models });

test("visitor can read about the shop", async ({ page, agent }) => {
  await page.goto("/");
  await agent.do('click "About"');
  await expect(page.getByText("About us")).toBeVisible();
});
`;

test("the sample shop on a Firefox project (the gecko tier): the About link records on Firefox and replays keyless", { skip: existsSync(firefoxExecutablePath()) ? false : "the pinned Firefox is not installed: run bin/omniqa install firefox" }, async () => {
  const shop = await shopSite();
  const yaml = join(dir, ".omniqa", "product.yaml");
  const saved = await readFile(yaml, "utf8");
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  try {
    await writeFile(yaml, saved.replaceAll(/url: http:\/\/127\.0\.0\.1:\d+/g, `url: ${shop.url}`));
    await writeFile(join(dir, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "desktop" },\n    { name: "firefox", device: "Desktop Firefox" },'));
    await writeFile(join(dir, "tests", "sample.e2e.ts"), SAMPLE_SPEC);
    const n = (await calls()).length;
    const first = await run("--env", "staging", "--no-replay", "--project", "firefox", "tests/sample.e2e.ts");
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.match((await runNotes(dir)).join("\n"), /^omniqa: recorded step 1 \("click \\"About\\""\) on firefox: 2 model calls$/m);
    const replay = await run("--env", "staging", "--replay", "--project", "firefox", "tests/sample.e2e.ts");
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    assert.match(replay.stdout, /1 passed/);
    assert.equal((await calls()).length - n, 2, "the replay made no model call");
  } finally {
    await writeFile(yaml, saved);
    await writeFile(join(dir, "omniqa.config.ts"), config);
    await rm(join(dir, "tests", "sample.e2e.ts"), { force: true });
    await rm(join(dir, "tests", "__recordings__", "sample.json"), { force: true });
    shop.close();
  }
});

test("the sample shop on the mobile project (the emulation tier): desktop records the About link, the phone's Menu heals into the mobile layer, both replay keyless", async () => {
  const shop = await shopSite();
  const yaml = join(dir, ".omniqa", "product.yaml");
  const saved = await readFile(yaml, "utf8");
  try {
    await writeFile(yaml, saved.replaceAll(/url: http:\/\/127\.0\.0\.1:\d+/g, `url: ${shop.url}`));
    await writeFile(join(dir, "tests", "sample.e2e.ts"), SAMPLE_SPEC);
    const n = (await calls()).length;
    const desktop = await run("--env", "staging", "--no-replay", "--project", "desktop", "tests/sample.e2e.ts");
    assert.equal(desktop.code, 0, desktop.stdout + desktop.stderr);
    assert.match((await runNotes(dir)).join("\n"), /^omniqa: recorded step 1 \("click \\"About\\""\) on desktop: 2 model calls$/m);
    const mobile = await run("--env", "staging", "--project", "mobile", "tests/sample.e2e.ts");
    assert.equal(mobile.code, 0, mobile.stdout + mobile.stderr);
    assert.match(mobile.stdout, /\n {9}healed {2}step 1 on mobile after 4 model calls \(test rot: same flow, new label\)\n\s+replay missed action 1/);
    assert.match(mobile.stdout, /\+ click button "Menu"\n\s+\+ click link "About"/);
    assert.equal((await calls()).length - n, 6);
    const recorded = JSON.parse(await readFile(join(dir, "tests", "__recordings__", "sample.json"), "utf8")) as Record<string, Record<string, { actions?: { seen: { name?: string } }[]; projects?: Record<string, { seen: { name?: string } }[]> }>>;
    const step = Object.values(recorded["visitor can read about the shop"]!)[0]!;
    assert.deepEqual([step.actions?.map((a) => a.seen.name), step.projects?.mobile?.map((a) => a.seen.name)], [["About"], ["Menu", "About"]]);
    const replay = await run("--env", "staging", "--replay", "tests/sample.e2e.ts");
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    assert.match(replay.stdout, /2 passed/);
    assert.equal((await calls()).length - n, 6, "both projects replayed their layers without a model call");
  } finally {
    await writeFile(yaml, saved);
    await rm(join(dir, "tests", "sample.e2e.ts"), { force: true });
    await rm(join(dir, "tests", "__recordings__", "sample.json"), { force: true });
    shop.close();
  }
});

test("an assert with a timeout waits for a result the product is still making, and the wait is not the test's time: a first run looks again until the result is there, a replay waits for its recorded evidence without a model call", async () => {
  await writeFile(join(dir, "tests", "slow.e2e.ts"), SLOW_SPEC);
  try {
    const n = (await calls()).length;
    // The test has six seconds, which a slow machine's browser start fits in, and the result takes eight.
    const first = await run("--env", "staging", "--project", "desktop", "--timeout=6000", "tests/slow.e2e.ts");
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const looks = (await calls()).length - n;
    assert.ok(looks >= 2 && looks <= 10, `${looks} looks`);
    const rec = JSON.parse(await readFile(join(dir, "tests", "__recordings__", "slow.json"), "utf8")) as Record<string, Record<string, { evidence?: string }>>;
    assert.deepEqual(Object.values(rec["the studio shows its result"]!).map((step) => step.evidence), ["Your result is ready"]);
    const replay = await run("--env", "staging", "--project", "desktop", "--timeout=6000", "tests/slow.e2e.ts");
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    assert.equal((await calls()).length - n, looks, "the replay made no model call");
  } finally {
    await rm(join(dir, "tests", "slow.e2e.ts"), { force: true });
    await rm(join(dir, "tests", "__recordings__", "slow.json"), { force: true });
  }
});

test("a wait inside an assert's own time does not end that time: on a phone's first run the desktop's evidence has five seconds of it after a recorded wait, and the test, which has six, still sees a result that takes thirteen", async () => {
  const file = join(dir, "tests", "__recordings__", "slower.json");
  const [intent, claim] = ["give the page a moment", "the result is ready"];
  await writeFile(join(dir, "tests", "slower.e2e.ts"), SLOWER_SPEC);
  // As the desktop recorded it: its page says so in words the phone's never shows.
  const desktop = { [stepKey(0, intent)]: { intent, actions: [{ verb: "wait" }] }, [stepKey(1, claim)]: { claim, evidence: "Ready to open in the gallery" } };
  await writeFile(file, JSON.stringify({ "the studio shows its result": desktop }));
  try {
    const first = await runCli(["test", "--reporter=list", "--env", "staging", "--project", "mobile", "--timeout=6000", "tests/slower.e2e.ts"], dir, { OMNIQA_FIRST_RUN: "1" });
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const recorded = Object.values((JSON.parse(await readFile(file, "utf8")) as Record<string, Record<string, { evidence?: string; projects?: Record<string, unknown> }>>)["the studio shows its result"]!);
    assert.deepEqual([recorded[1]?.evidence, recorded[1]?.projects], ["Ready to open in the gallery", { mobile: "Your result is ready" }]);
  } finally {
    await rm(join(dir, "tests", "slower.e2e.ts"), { force: true });
    await rm(file, { force: true });
  }
});

test("a result that is another one on every run (a chat's reply) is recorded by the fact that it came: a run with another reply passes with no model call, though the chat's greeting comes late, and a run without a reply fails", async () => {
  const file = join(dir, "tests", "__recordings__", "reply.json");
  await writeFile(join(dir, "tests", "reply.e2e.ts"), REPLY_SPEC);
  try {
    chatHtml = chat("We do, every Sunday");
    const first = await run("--env", "staging", "--project", "desktop", "tests/reply.e2e.ts");
    assert.equal(first.code, 0, first.stdout + first.stderr);
    // The page gives its bubbles no side: the sent message is one more block of the reply's kind, so the reply is the second.
    const evidence = 'appeared: 2 × div[role="article"] words, 1 before';
    const recorded = await readFile(file, "utf8");
    assert.deepEqual(Object.values((JSON.parse(recorded) as Record<string, Record<string, { evidence?: string }>>)["a visitor gets a reply"]!).map((step) => step.evidence), [undefined, evidence]);
    assert.doesNotMatch(recorded, /every Sunday/);
    assert.ok((await runNotes(dir)).some((note) => note.startsWith(`omniqa: verified step 2 ("a reply appeared") on desktop: ${evidence} (`)), (await runNotes(dir)).join("\n"));
    const n = (await calls()).length;
    chatHtml = chat("Sorry, we are closed", true);
    const replay = await run("--env", "staging", "--project", "desktop", "tests/reply.e2e.ts");
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    chatHtml = chat(undefined, true);
    const silent = await run("--env", "production", "--project", "desktop", "tests/reply.e2e.ts");
    assert.equal(silent.code, 1, silent.stdout + silent.stderr);
    assert.match(flat(silent.stdout), /recording stale at step 2 \("a reply appeared"\) on desktop: 1 of 2 new div\[role="article"\] words came within 6 s; run with --heal or --allow-explore production/);
    assert.equal((await calls()).length, n, "neither run made a model call");
    assert.equal(await readFile(file, "utf8"), recorded);
  } finally {
    await rm(join(dir, "tests", "reply.e2e.ts"), { force: true });
    await rm(file, { force: true });
  }
});

test("a step whose control is disabled while the page works waits for it, its replay does so without a model call, and neither wait is the test's time", async () => {
  await writeFile(join(dir, "tests", "wizard.e2e.ts"), WIZARD_SPEC);
  try {
    const first = await run("--env", "staging", "--project", "desktop", "--timeout=6000", "tests/wizard.e2e.ts");
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const rec = JSON.parse(await readFile(join(dir, "tests", "__recordings__", "wizard.json"), "utf8")) as Record<string, Record<string, { actions?: { verb: string }[] }>>;
    assert.deepEqual(Object.values(rec["the wizard goes on once its picture is made"]!).map((step) => step.actions?.map((a) => a.verb)), [["click"], ["wait", "click"], undefined], "one wait, not one for every look at the page");
    const n = (await calls()).length;
    const replay = await run("--env", "staging", "--project", "desktop", "--timeout=6000", "tests/wizard.e2e.ts");
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    assert.equal((await calls()).length, n, "the replay made no model call");
  } finally {
    await rm(join(dir, "tests", "wizard.e2e.ts"), { force: true });
    await rm(join(dir, "tests", "__recordings__", "wizard.json"), { force: true });
  }
});

test("a model's answers are not the test's time: a test whose model calls take longer in all than its timeout passes, and one whose product hangs after them ends once the product and the browser have had that time", async () => {
  html = SHOP;
  await writeFile(join(dir, "tests", "thinking.e2e.ts"), THINKING_SPEC);
  try {
    const n = (await calls()).length;
    // The answers take the first test seven and a half seconds, more than the six it has. The browser's start and the shop take it little more than one here, so a slower machine has over four to spare.
    const r = await run("--env", "staging", "--project", "desktop", "--timeout=6000", "tests/thinking.e2e.ts");
    const [through, hung] = await attempts();
    assert.deepEqual([through?.title, through?.status, through?.error], ["buyer can check out", "passed", undefined], r.stdout + r.stderr);
    assert.deepEqual([hung?.title, hung?.status, hung?.error], ["the product hangs", "timedOut", "Error: Test timeout of 6000ms exceeded."]);
    assert.equal((await calls()).length - n, 7);
    // The second ends after its own six seconds and the three of its two answers, nine in all. With its whole time again after an answer, as after a wait for a letter, the three it had used before would be on top: twelve at the least. What the attempt itself takes to end (a screenshot, its context closed) has those three on a slower machine.
    const ms = hung?.ms ?? 0;
    assert.ok(ms > 8_500 && ms < 12_000, `${ms} ms`);
  } finally {
    await rm(join(dir, "tests", "thinking.e2e.ts"), { force: true });
    await rm(join(dir, "tests", "__recordings__", "thinking.json"), { force: true });
  }
});

test("a test whose time is up in a step says which step it was in, on which device, its model calls so far and what failed last there; one whose time is up outside a step says its time alone, and an assert's own time is on top of the test's; a model that never answers ends the test too, which says so, and the hook after it has its whole time", async () => {
  await writeFile(join(dir, "tests", "hanging.e2e.ts"), HANGING_SPEC);
  try {
    const r = await run("--env", "staging", "--project", "desktop", "--timeout=6000", "tests/hanging.e2e.ts");
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const [outside, inside, asserting] = await attempts();
    assert.deepEqual([outside?.title, outside?.status, outside?.error], ["hangs after its step", "timedOut", "Error: Test timeout of 6000ms exceeded."]);
    assert.deepEqual([inside?.title, inside?.status], ["hangs in its step", "timedOut"]);
    const [, silent] = /^Error: Test timeout of 6000ms exceeded at step 1 \("click \\"Next\\""\) on desktop, 2 model calls into it; last error: point \(1, 1\) is not on e1 "Next": [^\n]+; a model had not answered for (\d+) s$/.exec(inside?.error ?? "") ?? [];
    // The clock stood still for six seconds, as long as the test's own time, and went on with what was left of that, under four: with all of it again they would be twelve.
    assert.ok(Number(silent) >= 6 && Number(silent) < 12, inside?.error);
    // The call ends within the hook, which has six seconds of its own: with what the body had left it would be cut short.
    assert.ok(inside?.annotations.includes("hook"), "the hook ran to its end");
    assert.deepEqual([asserting?.title, asserting?.status], ["hangs in its assert", "timedOut"]);
    assert.match(asserting?.error ?? "", /^Error: Test timeout of 7000ms exceeded at step 1 \("the gallery is open"\) on desktop, 1 model call into it; a model had not answered for \d+ s$/);
  } finally {
    await rm(join(dir, "tests", "hanging.e2e.ts"), { force: true });
    await rm(join(dir, "tests", "__recordings__", "hanging.json"), { force: true });
  }
});

/** The suite's model with a reviewer that cannot say whether the product changed. */
const UNSURE_MODELS = `import { appendFileSync } from "node:fs";
import { models as base } from "./fake-models.ts";
export const models = {
  complete(role, request) {
    if (role !== "reviewer") return base.complete(role, request);
    appendFileSync(new URL("../model-calls.log", import.meta.url), "reviewer\\n");
    return { verdict: "unsure", reasoning: "could be either" };
  },
};
`;
const RERECORD_SPEC = `import { test } from "omniqa/test";
import { models } from "./unsure-models.ts";

test.use({ models });

test("shop-1: a buyer adds a product", async ({ page, agent }) => {
  await page.goto("/");
  await agent.do('click "Add to cart"');
});

test("shop-2: a buyer opens the checkout", async ({ page, agent }) => {
  await page.goto("/");
  await agent.do('click "Checkout"');
});
`;

test("omniqa test --rerecord: a step whose reviewer was unsure fails with the command that records it anew; that command plans the step and records it with no reviewer asked, in the one test it names; the flag is refused for a run of several tests, and says so of a step the test does not have", async () => {
  const spec = "tests/rerecord.e2e.ts";
  const recorded = () => readFile(join(dir, "tests", "__recordings__", "rerecord.json"), "utf8");
  await writeFile(join(dir, "tests", "unsure-models.ts"), UNSURE_MODELS);
  await writeFile(join(dir, spec), RERECORD_SPEC);
  try {
    html = SHOP;
    const first = await run(spec);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    // The button reads otherwise now, and the reviewer cannot say whether the product changed: a person decides.
    html = SHOP.replace("Add to cart", "Add to basket");
    const unsure = await run(spec);
    assert.equal(unsure.code, 1, unsure.stdout + unsure.stderr);
    assert.match(flat(unsure.stdout), /needs human review at step 1 \("click \\"Add to cart\\""\) on desktop: could be either/);
    assert.match(flat(unsure.stdout), / note where step 1 did what its words say, this records it as it is done now, with no reviewer asked: omniqa test /);
    // The command on a line of its own, as it is copied: the test's file, its environment, its device and its title.
    const command = /\n +(omniqa test tests\/rerecord\.e2e\.ts --env \w+ --project desktop --grep ' shop-1: ' --rerecord 1)\n/.exec(unsure.stdout)?.[1];
    assert.ok(command !== undefined, unsure.stdout);
    const [asked, kept] = [(await calls()).length, await recorded()];
    // Refused for more than one test, before anything runs: the step of every test the run takes would be recorded unjudged.
    const two = await run(spec, "--rerecord", "1");
    assert.equal(two.code, 1, two.stdout + two.stderr);
    assert.match(flat(two.stdout), /Error: --rerecord records a step of one test, and this run takes 2 of tests\/rerecord\.e2e\.ts: name the one with --grep, as in --grep ' shop-1: ' /);
    assert.doesNotMatch(two.stderr, /\n\s+at /, "a refusal, with no stack of OmniQA's own");
    const many = await run("--rerecord", "1");
    assert.equal(many.code, 1, many.stdout + many.stderr);
    assert.match(many.stderr, /^omniqa test: --rerecord records a step of one test, and this run takes \d+ files: name the test's file, and the test with --grep where its file has several\n/m);
    assert.deepEqual([(await calls()).length, await recorded()], [asked, kept], "neither asked a model or wrote a recording");
    // The command as it was printed.
    const again = await run(...[...command.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? (m[2] as string)).slice(2));
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.deepEqual((await calls()).slice(asked), ["executor", "executor"], "the step is planned as on a first run, and no reviewer is asked");
    assert.match(flat(again.stdout), / re-recorded step 1 on desktop after 2 model calls \(--rerecord: no reviewer was asked\) - click button "Add to cart" \+ click button "Add to basket" /);
    assert.match(again.stdout, /Tests +1 passed\n/, "the other test of the file did not run");
    assert.match(await recorded(), /Add to basket/);
    // Every run after it replays, the other test's recording as it was.
    const replayed = await run(spec);
    assert.equal(replayed.code, 0, replayed.stdout + replayed.stderr);
    assert.equal((await calls()).length, asked + 2);
    // A number the test has no step for records nothing, and the run says so.
    const none = await run(spec, "--grep", " shop-2: ", "--rerecord", "9");
    assert.equal(none.code, 0, none.stdout + none.stderr);
    assert.match(flat(none.stdout), / note --rerecord 9: the test has no step 9, so nothing was recorded anew /);
    assert.equal((await calls()).length, asked + 2);
  } finally {
    html = SHOP;
    for (const name of ["rerecord.e2e.ts", "unsure-models.ts", "__recordings__/rerecord.json"]) await rm(join(dir, "tests", name), { force: true });
  }
});

/** Steps two tests share, in a steps file: each function is handed what a test is handed, and after that the values of its call. */
const STEPS_FILE = `export async function addToCart({ agent }) {
  await agent.do('click "Add to cart"');
  await agent.assert("the cart shows 1 item");
}

export async function open({ agent }, what) {
  await agent.do('click "' + what + '"');
  return what + " is open";
}

export const NOTE = "no steps function";
`;
const STEPS_SPEC = `import { test, expect } from "omniqa/test";
import { models } from "./unsure-models.ts";

test.use({ models });

test("shop-1: a buyer adds a product", async ({ page, agent }) => {
  await page.goto("/");
  await agent.steps.addToCart();
});

test("shop-2: a buyer adds a product and checks out", async ({ page, agent }) => {
  await page.goto("/");
  await agent.steps.addToCart();
  expect(await agent.steps.open("Checkout")).toBe("Checkout is open");
  await agent.assert("the checkout is open");
});
`;

test("a steps file: two tests call its function as agent.steps.<name>(), the first records the function's steps once, under its name beside the tier's recordings, and the second replays them with no model; a step of it that fails says its function, and the command that records it anew names it; a name no steps file has, and one two files have, are said", async () => {
  const spec = "tests/stepsfile.e2e.ts";
  const json = async (...path: string[]) => JSON.parse(await readFile(join(dir, "tests", "__recordings__", ...path), "utf8")) as Record<string, Record<string, { steps?: string; intent?: string; claim?: string }>>;
  await mkdir(join(dir, "tests", "steps"), { recursive: true });
  await writeFile(join(dir, "tests", "unsure-models.ts"), UNSURE_MODELS);
  await writeFile(join(dir, "tests", "steps", "cart.ts"), STEPS_FILE);
  await writeFile(join(dir, spec), STEPS_SPEC);
  try {
    html = SHOP;
    const start = (await calls()).length;
    const first = await run(spec);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    // The first test plans the function's two steps, the second only its own: the function's are recorded.
    assert.deepEqual((await calls()).slice(start), ["executor", "executor", "executor", "executor", "executor", "executor"]);
    // An assert that was verified is a run's routine, as in any test: the lines under a test say what it recorded.
    assert.match(flat(first.stdout), / shop-1: a buyer adds a product [\d.]+s 3 calls recorded step 1 of addToCart /);
    assert.match(flat(first.stdout), / shop-2: a buyer adds a product and checks out [\d.]+s 3 calls recorded step 1 of open /);
    // A test's recording has the call at its place; the function's steps are under its name, in the file of its steps file.
    const [ADD, OPEN, CHECK] = ['click "Add to cart"', 'click "Checkout"', "the checkout is open"];
    const tests = await json("stepsfile.json");
    assert.deepEqual(tests["shop-1: a buyer adds a product"], { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" } });
    assert.deepEqual(Object.entries(tests["shop-2: a buyer adds a product and checks out"]!).map(([key, entry]) => [key, entry.steps ?? entry.claim]), [[stepKey(0, "agent.steps.addToCart"), "addToCart"], [stepKey(1, "agent.steps.open"), "open"], [stepKey(2, CHECK), CHECK]]);
    const shared = await json("dev", "steps", "cart.json");
    assert.deepEqual(Object.fromEntries(Object.entries(shared).map(([name, steps]) => [name, Object.entries(steps).map(([key, entry]) => [key, entry.intent ?? entry.claim])])), { addToCart: [[stepKey(0, ADD), ADD], [stepKey(1, "the cart shows 1 item"), "the cart shows 1 item"]], open: [[stepKey(0, OPEN), OPEN]] });
    const asked = (await calls()).length;
    const replayed = await run(spec);
    assert.equal(replayed.code, 0, replayed.stdout + replayed.stderr);
    assert.equal((await calls()).length, asked, "every step replays, the function's in both tests");

    // The button reads otherwise now, and the reviewer cannot say whether the product changed: the step that fails is the function's.
    html = SHOP.replace("Add to cart", "Add to basket");
    const unsure = await run(spec);
    assert.equal(unsure.code, 1, unsure.stdout + unsure.stderr);
    assert.match(flat(unsure.stdout), /needs human review at step 1 of addToCart \("click \\"Add to cart\\""\) on desktop: could be either/);
    assert.match(flat(unsure.stdout), / note where step 1 of addToCart did what its words say, this records it as it is done now, for every test that calls agent\.steps\.addToCart\(\), with no reviewer asked: omniqa test /);
    const command = /\n +(omniqa test tests\/stepsfile\.e2e\.ts --env \w+ --project desktop --grep ' shop-1: ' --rerecord addToCart:1)\n/.exec(unsure.stdout)?.[1];
    assert.ok(command !== undefined, unsure.stdout);
    // The failure report has the function's step by its number in the function, under the function's name.
    assert.match(await readFile(join(dir, "report", "e2e.html"), "utf8"), /<span class="n mono">1<\/span>.{0,400}?<span class="say">Click &quot;Add to cart&quot;<span class="tag">addToCart<\/span><\/span>/s);
    const then = (await calls()).length;
    const again = await run(...[...command.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? (m[2] as string)).slice(2));
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.match(again.stderr, /^omniqa test: step 1 of addToCart of the run's test is planned and recorded anew, with no reviewer asked \(--rerecord\)\n/m);
    assert.deepEqual((await calls()).slice(then), ["executor", "executor"], "the step is planned as on a first run, and no reviewer is asked");
    assert.doesNotMatch(again.stdout, /has no step/, "the step it names is there");
    assert.match(flat(again.stdout), / re-recorded step 1 of addToCart on desktop after 2 model calls \(--rerecord: no reviewer was asked\) - click button "Add to cart" \+ click button "Add to basket" /);
    // The other test calls the same function: it replays what the first one's run recorded anew.
    const both = await run(spec);
    assert.equal(both.code, 0, both.stdout + both.stderr);
    assert.equal((await calls()).length, then + 2);
    // A number the function has no step for records nothing, and the run says so.
    const none = await run(spec, "--grep", " shop-1: ", "--rerecord", "addToCart:9");
    assert.equal(none.code, 0, none.stdout + none.stderr);
    assert.match(flat(none.stdout), / note --rerecord addToCart:9: the test has no step 9 of addToCart, so nothing was recorded anew /);

    // A name no steps file has is said with the names there are, and a name two files have with both files.
    await writeFile(join(dir, spec), STEPS_SPEC.replace("agent.steps.open(", "agent.steps.opens("));
    const unknown = await run(spec, "--grep", " shop-2: ");
    assert.equal(unknown.code, 1, unknown.stdout + unknown.stderr);
    assert.match(flat(unknown.stdout), /Error: omniqa: agent\.steps\.opens: no steps file of tests\/steps has a function of that name; they have addToCart and open /);
    // A steps function takes what a test takes first, and the values of its call after that.
    await writeFile(join(dir, "tests", "steps", "checkout.ts"), "export async function opens(agent, what) {}\n");
    const unhanded = await run(spec, "--grep", " shop-2: ");
    assert.equal(unhanded.code, 1, unhanded.stdout + unhanded.stderr);
    assert.match(flat(unhanded.stdout), /Error: omniqa: agent\.steps\.opens \(tests\/steps\/checkout\.ts\): a steps function's first argument is what a test's is, an object destructuring pattern as in \{ agent \}; the values of its call come after it /);
    await writeFile(join(dir, "tests", "steps", "checkout.ts"), "export async function open() {}\n");
    const twice = await run(spec, "--grep", " shop-1: ");
    assert.equal(twice.code, 1, twice.stdout + twice.stderr);
    assert.match(flat(twice.stdout), /Error: omniqa: two steps functions are named open, in tests\/steps\/cart\.ts and in tests\/steps\/checkout\.ts: agent\.steps\.open\(\) would be either, so one of them takes another name /);
    assert.equal((await calls()).length, then + 2, "neither asked a model");
  } finally {
    html = SHOP;
    await rm(join(dir, "tests", "steps"), { recursive: true, force: true });
    await rm(join(dir, "tests", "__recordings__", "dev"), { recursive: true, force: true });
    await rm(join(dir, "report"), { recursive: true, force: true });
    for (const name of ["stepsfile.e2e.ts", "unsure-models.ts", "__recordings__/stepsfile.json"]) await rm(join(dir, "tests", name), { force: true });
  }
});

/** A case's test as the writer left it (`test.fixme`) and as a person made it (`test`). */
const draft = (mark: string) => `import { test, expect } from "omniqa/test";\n\n${mark}("shop-1: A guest sees the shop", async ({ page }) => {\n  await page.goto("/");\n  await expect(page.getByRole("heading", { name: "Shop" })).toBeVisible();\n});\n`;

test("a case that needs a human is marked written by the run in which its test passes: the plan's row, omniqa status and a row of the run's summary; a test.fixme leaves it as it is", async () => {
  const planFile = join(dir, "tests", "plan.md");
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md"], routes: ["/"] }] }] }, { product: "Shop", date: "2027-01-01" });
  Object.assign(plan.suites[0]!.cases[0]!, { status: "needs-human", file: "tests/byhand.e2e.ts" });
  const status = async () => (await readPlan(planFile))?.suites[0]?.cases[0]?.status;
  try {
    html = SHOP;
    await writePlan(planFile, plan);
    // The writer's draft, as it left it.
    await writeFile(join(dir, "tests", "byhand.e2e.ts"), draft("test.fixme"));
    const left = await run("tests/byhand.e2e.ts");
    assert.equal(left.code, 0, left.stdout + left.stderr);
    assert.deepEqual([await status(), /Written/.test(left.stdout)], ["needs-human", false]);
    // A person made it a test, and it passes.
    await writeFile(join(dir, "tests", "byhand.e2e.ts"), draft("test"));
    const passed = await run("tests/byhand.e2e.ts");
    assert.equal(passed.code, 0, passed.stdout + passed.stderr);
    assert.match(flat(passed.stdout), / Written shop-1: its test is no test\.fixme any more and passed, so the plan says written \(it said needs-human\) /);
    assert.equal(await status(), "written");
    assert.deepEqual((await readState(dir)).tests?.cases?.["shop-1"]?.status, "written");
    // Said once: the next run has nothing to mark.
    assert.doesNotMatch((await run("tests/byhand.e2e.ts")).stdout, /Written/);
  } finally {
    for (const name of ["byhand.e2e.ts", "plan.md"]) await rm(join(dir, "tests", name), { force: true });
  }
});
