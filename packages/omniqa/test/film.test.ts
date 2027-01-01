import { test } from "node:test";
import assert from "node:assert/strict";
import type { Act, Agent, Picture } from "@omniqa/core";
import { caption, createFilm, reasonOf } from "../src/film.ts";

const picture = (name: string): Picture => ({ data: name, type: "image/jpeg", scale: 1 });
const redact = (text: string): string => text.replaceAll("hunter2", "[redacted]");

const act = (verb: Act["verb"], name?: string, value?: string): Act => ({ verb, ...(name === undefined ? {} : { name }), ...(value === undefined ? {} : { value }) });

test("caption words an action as a person would say it: the verb, the element's name, the value; a refused attempt ends with its reason", () => {
  assert.deepEqual(
    [act("click", "Add to cart"), act("fill", "Coupon", "WELCOME10"), act("select", "Colour", "Blue"), act("check", "Remember me"), act("check", "Remember me", "off"), act("upload", "Attachment", "fixtures/report.pdf"), act("press", "Search", "Enter"), act("navigate", undefined, "/cart"), act("navigate"), act("scroll", undefined, "down"), act("wait")].map(caption),
    ['Click "Add to cart"', 'Fill "Coupon" with "WELCOME10"', 'Choose "Blue" in "Colour"', 'Check "Remember me"', 'Uncheck "Remember me"', 'Upload "report.pdf" to "Attachment"', "Press Enter", "Go to /cart", "Open it again", "Scroll down", "Wait for the page"],
  );
  assert.equal(caption(act("click")), "Click", "an element without a name");
  assert.equal(caption({ verb: "click", name: "Add to cart", refused: 'it is covered by div "We use cookies…"' }), 'Click "Add to cart": it is covered by div "We use cookies…"');
});

test("reasonOf says why a step failed without the step it names: the step's row has its number and its words already", () => {
  assert.equal(reasonOf('Error: assertion failed at step 5 ("the total is 80") on desktop: the cart shows Total: 90, not 80'), "the cart shows Total: 90, not 80");
  assert.equal(reasonOf('recording stale at step 1 ("click \\"Checkout\\"") on mobile: action 2 click role link "Checkout" did not match (no candidate matched); run with --heal'), 'recording stale: action 2 click role link "Checkout" did not match (no candidate matched); run with --heal');
  assert.equal(reasonOf('Error: step budget of 2 exhausted at step 1 ("add the product"); last error: click e1 failed'), "step budget of 2 exhausted: last error: click e1 failed");
  assert.equal(reasonOf('Error: behavior changed at step 3 ("click \\"Checkout\\""): the flow is gone\n    at x'), "behavior changed: the flow is gone");
  assert.equal(reasonOf('Error: Test timeout of 6000ms exceeded at step 1 ("click \\"Menu\\"") on mobile, 12 model calls into it; last error: point (22, 111) is not on e9 "Menu"'), 'Test timeout of 6000ms exceeded: last error: point (22, 111) is not on e9 "Menu"');
  assert.equal(reasonOf('Error: Test timeout of 6000ms exceeded at step 1 ("click \\"Menu\\"") on mobile, 4 model calls into it; a model had not answered for 9 s'), "Test timeout of 6000ms exceeded: a model had not answered for 9 s");
  assert.equal(reasonOf("Error: expect(received).toBe(expected)\n\nExpected: 2"), "expect(received).toBe(expected)", "any other error: its first line");
  assert.equal(reasonOf('Error: assertion failed at step 2 of addToCart ("the cart shows one item") on desktop: the cart is empty'), "the cart is empty", "a step of a steps function");
  assert.equal(reasonOf('recording stale at step 1 of addToCart ("click \\"Add\\""): action 1 click role button "Add" did not match (no candidate matched)'), 'recording stale: action 1 click role button "Add" did not match (no candidate matched)');
});

/** An agent whose steps do what the test says: film the acts given, report the notes given, fail where told. */
function scripted(film: ReturnType<typeof createFilm>, script: Record<string, { acts?: Act[]; notes?: string[]; fail?: string }>): Agent {
  const run = async (sentence: string): Promise<void> => {
    const step = script[sentence] ?? {};
    for (const done of step.acts ?? []) film.frame(done);
    for (const note of step.notes ?? []) film.noted(note);
    if (step.fail !== undefined) throw new Error(step.fail);
  };
  return { do: run, assert: run, ask: async () => "" };
}

test("a film keeps an attempt's steps as the test worded them, with how each was done, its model calls and its time, and a frame for each action and each assert; the step that failed is the red frame, with its reason", async () => {
  let calls = 0;
  let clock = 0;
  let shots = 0;
  const film = createFilm({ redact, calls: () => calls, now: () => clock, snap: async () => picture(`shot ${++shots}`) });
  const agent = film.agent(scripted(film, {
    "log in as the demo member": { acts: [{ verb: "fill", name: "Password", value: "hunter2", picture: picture("a"), point: { x: 10, y: 20 } }, { verb: "click", name: "Log in", picture: picture("b") }], notes: ['omniqa: converted step 1 ("log in as the demo member") on desktop: its elements are kept by what a user sees of them'] },
    "add the Widget to the cart": { acts: [{ verb: "click", name: "Add to cart", picture: picture("c") }], notes: ['omniqa: recorded the reactions of step 2 ("add the Widget to the cart")', 'omniqa: planned step 2 ("add the Widget to the cart") on desktop: 2 model calls'] },
    "the cart shows one item": { notes: ['omniqa: verified step 3 ("the cart shows one item") on desktop: "Cart: 1 item" (1 model call)'] },
    "the total is 80": { fail: 'assertion failed at step 4 ("the total is 80") on desktop: the cart shows Total: 90, not 80; the password hunter2 is on the page' },
  }));
  await agent.do("log in as the demo member");
  calls += 2;
  clock += 3000;
  await agent.do("add the Widget to the cart");
  calls += 1;
  clock += 1200;
  await agent.assert("the cart shows one item");
  await assert.rejects(agent.assert("the total is 80"), /assertion failed at step 4/, "the step's own error goes on to the test");
  const { steps, frames } = film.film();
  assert.deepEqual(steps, [
    { n: 1, kind: "do", sentence: "log in as the demo member", how: "replayed", calls: 0, ms: 0, ok: true },
    { n: 2, kind: "do", sentence: "add the Widget to the cart", how: "planned", calls: 0, ms: 0, ok: true },
    { n: 3, kind: "assert", sentence: "the cart shows one item", how: "verified", calls: 0, ms: 0, ok: true },
    { n: 4, kind: "assert", sentence: "the total is 80", how: "replayed", calls: 0, ms: 0, ok: false, reason: "the cart shows Total: 90, not 80; the password [redacted] is on the page" },
  ], "a step's calls and time are what passed inside it: here nothing did");
  assert.deepEqual(frames, [
    { step: 1, caption: 'Fill "Password" with "[redacted]"', point: { x: 10, y: 20 }, picture: picture("a") },
    { step: 1, caption: 'Click "Log in"', picture: picture("b") },
    { step: 2, caption: 'Click "Add to cart"', picture: picture("c") },
    { step: 3, caption: "✓ The cart shows one item", picture: picture("shot 1") },
    { step: 4, caption: "✗ The cart shows Total: 90, not 80; the password [redacted] is on the page", picture: picture("shot 2"), failed: true },
  ], "a secret is in no caption; an assert's frame is the page when it ended");
});

test("the steps of a steps function are on film by the numbers the run says: each by its number in its function, under the function's name, and a step of the test after the call by its number in the test, the call being one of its steps", async () => {
  const film = createFilm({ redact, calls: () => 0, now: () => 0, snap: async () => picture("shot") });
  const agent = film.agent(scripted(film, {
    "add the product": { acts: [{ verb: "click", name: "Add to cart" }], notes: ['omniqa: planned step 1 of addToCart ("add the product") on desktop: 2 model calls'] },
    "the cart shows one item": { fail: 'assertion failed at step 2 of addToCart ("the cart shows one item") on desktop: the cart is empty' },
    "go to the checkout": { acts: [{ verb: "click", name: "Checkout" }] },
  }));
  await agent.do("open the shop");
  await assert.rejects(film.within("addToCart", async () => { await agent.do("add the product"); await agent.assert("the cart shows one item"); }), /assertion failed at step 2 of addToCart/, "a step's error goes on through the call");
  await agent.do("go to the checkout");
  assert.equal(await film.within("pay", async () => { await agent.do("pay"); return "paid"; }), "paid", "what a steps function returns");
  await agent.assert("the order is there");
  const { steps, frames } = film.film();
  assert.deepEqual(steps.map(({ n, at, of, sentence, how, reason }) => ({ n, at, of, sentence, how, reason })), [
    { n: 1, at: undefined, of: undefined, sentence: "open the shop", how: "replayed", reason: undefined },
    { n: 2, at: 1, of: "addToCart", sentence: "add the product", how: "planned", reason: undefined },
    { n: 3, at: 2, of: "addToCart", sentence: "the cart shows one item", how: "replayed", reason: "the cart is empty" },
    { n: 4, at: 3, of: undefined, sentence: "go to the checkout", how: "replayed", reason: undefined },
    { n: 5, at: 1, of: "pay", sentence: "pay", how: "replayed", reason: undefined },
    { n: 6, at: 5, of: undefined, sentence: "the order is there", how: "replayed", reason: undefined },
  ]);
  assert.deepEqual(Object.keys(steps[0]!), ["n", "kind", "sentence", "how", "calls", "ms", "ok"], "a step of a test that calls no steps function is as it was");
  // A frame is its step's by the step's place in the film, which is one step's alone.
  assert.deepEqual(frames.map((f) => [f.step, f.caption]), [[2, 'Click "Add to cart"'], [3, "✗ The cart is empty"], [4, 'Click "Checkout"'], [6, "✓ The order is there"]]);
});

test("a step's model calls and time are counted while it runs; a step that fails in a do ends with the page as it was left; a failure outside any step is the film's last frame", async () => {
  let calls = 0;
  let clock = 0;
  const film = createFilm({ redact, calls: () => calls, now: () => clock, snap: async () => picture("left") });
  const agent = film.agent({
    do: async () => {
      calls += 3;
      clock += 4100;
      film.frame({ verb: "click", name: "Pay", refused: "it is covered by div \"Sale\"", picture: picture("p") });
      throw new Error('blocked at step 1 ("pay") on desktop: the Pay button is covered');
    },
    assert: async () => undefined,
    ask: async () => "",
  });
  await assert.rejects(agent.do("pay"));
  assert.deepEqual(film.film().steps, [{ n: 1, kind: "do", sentence: "pay", how: "", calls: 3, ms: 4100, ok: false, reason: "blocked: the Pay button is covered" }], "a step that asked the model and failed was not replayed, and nothing says how it was done");
  assert.deepEqual(film.film().frames.map((f) => [f.caption, f.failed]), [['Click "Pay": it is covered by div "Sale"', true], ["✗ Blocked: the Pay button is covered", true]]);
  // The test's own code fails after its steps: one more frame, the page as the test ended.
  const plain = createFilm({ redact, calls: () => 0, snap: async () => picture("end") });
  await plain.ended("Error: expect(received).toBe(expected)\n\nExpected: 2\n    at tests/shop.e2e.ts:9:3");
  assert.deepEqual(plain.film().frames, [{ caption: "✗ expect(received).toBe(expected)", picture: picture("end"), failed: true }]);
  await film.ended("Error: blocked at step 1");
  assert.equal(film.film().frames.length, 2, "a film that ends on its red frame gets no second one");
});

test("a film keeps its last forty frames, and the last lines of the console, the network and the requests, each without a secret", async () => {
  const film = createFilm({ redact, calls: () => 0, snap: async () => undefined });
  for (let i = 1; i <= 45; i++) film.frame({ verb: "click", name: `Row ${i}` });
  assert.deepEqual([film.film().frames.length, film.film().frames[0]?.caption, film.film().frames.at(-1)?.caption], [40, 'Click "Row 6"', 'Click "Row 45"']);
  for (let i = 1; i <= 60; i++) film.console("log", `line ${i} hunter2`);
  for (let i = 1; i <= 110; i++) film.network("GET", `/api/items?page=${i}&key=hunter2`, 200);
  film.network("POST", "/api/cart", undefined, "net::ERR_FAILED");
  film.request("GET", "/api/me?token=hunter2", 401);
  film.request("POST", "/login", 200, "csrf: without the token");
  const { console: lines, network, requests } = film.film();
  assert.deepEqual([lines.length, lines[0], lines.at(-1)], [50, { type: "log", text: "line 11 [redacted]" }, { type: "log", text: "line 60 [redacted]" }]);
  assert.deepEqual([network.length, network[0], network.at(-1)], [100, { method: "GET", url: "/api/items?page=12&key=[redacted]", status: 200 }, { method: "POST", url: "/api/cart", failure: "net::ERR_FAILED" }]);
  assert.deepEqual(requests, [{ method: "GET", path: "/api/me?token=[redacted]", status: 401 }, { method: "POST", path: "/login", status: 200, label: "csrf: without the token" }]);
});

test("a secret written into a step's own words is in no step and no caption of the film; the agent gets the words as they were written", async () => {
  const film = createFilm({ redact, calls: () => 0, snap: async () => picture("end") });
  const got: string[] = [];
  const said = async (words: string): Promise<void> => void got.push(words);
  const agent = film.agent({ do: said, assert: said, ask: async () => "" });
  await agent.do('fill "Password" with hunter2');
  await agent.assert("the page does not show hunter2");
  assert.deepEqual(got, ['fill "Password" with hunter2', "the page does not show hunter2"]);
  const { steps, frames } = film.film();
  assert.deepEqual(steps.map((s) => s.sentence), ['fill "Password" with [redacted]', "the page does not show [redacted]"]);
  assert.deepEqual(frames.map((f) => f.caption), ["✓ The page does not show [redacted]"]);
});

test("an assert's timeout goes through the film to the agent", async () => {
  const film = createFilm({ redact, calls: () => 0, snap: async () => picture("end") });
  const got: unknown[] = [];
  const agent = film.agent({ do: async () => undefined, assert: async (claim, options) => void got.push(claim, options), ask: async () => "" });
  await agent.assert("the generated image is displayed", { timeout: 180_000 });
  await agent.assert("its caption is shown");
  assert.deepEqual(got, ["the generated image is displayed", { timeout: 180_000 }, "its caption is shown", undefined]);
  assert.deepEqual(film.film().steps.map((s) => [s.kind, s.sentence]), [["assert", "the generated image is displayed"], ["assert", "its caption is shown"]]);
});
