import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { launchBrowser } from "./helpers.ts";
import { ReplayMiss, type Target } from "@omniqa/core";
import { describeElement, frameRoot, hitTest, locatorFor, resolveTarget } from "../src/locators.ts";
import { takeSnapshot } from "../src/snapshot.ts";

let browser: BrowserLike;
let page: PageLike;
before(async () => {
  browser = await launchBrowser();
  page = await browser.newPage();
});
after(async () => browser.close());

async function describeNamed(name: string, testIdAttribute = "data-testid") {
  const snap = await takeSnapshot(page);
  const row = snap.elements.find((e) => e.name === name);
  assert.ok(row, `no element named ${name}`);
  return describeElement(page.mainFrame(), row.node, row.role, row.name, testIdAttribute);
}

test("describeElement ranks testid, role, text and a structural css fallback", async () => {
  await page.setContent(`<main><button data-testid="add" aria-label="Add to cart">Add</button></main>`);
  const d = await describeNamed("Add to cart");
  assert.deepEqual(d.targets, [
    { kind: "testid", value: "add" },
    { kind: "role", role: "button", name: "Add to cart" },
    { kind: "text", value: "Add" },
    { kind: "css", value: "body > main:nth-child(1) > button:nth-child(1)" },
  ]);
  assert.deepEqual(d.fingerprint, { tag: "button", text: "Add" });
});

test("describeElement uses label and placeholder for fields and records key attributes", async () => {
  await page.setContent(`<form><label>Email <input name="email" placeholder="you@x"></label></form>`);
  const d = await describeNamed("Email");
  assert.deepEqual(d.targets, [
    { kind: "role", role: "textbox", name: "Email" },
    { kind: "label", value: "Email" },
    { kind: "placeholder", value: "you@x" },
    { kind: "css", value: "body > form:nth-child(1) > label:nth-child(1) > input:nth-child(1)" },
  ]);
  assert.deepEqual(d.fingerprint, { tag: "input", text: "Email", attrs: { name: "email", placeholder: "you@x" } });
});

test("describeElement honours the configured test id attribute", async () => {
  await page.setContent(`<button data-class="buy">Buy</button>`);
  const d = await describeNamed("Buy", "data-class");
  assert.deepEqual(d.targets[0], { kind: "testid", value: "buy" });
});

test("describeElement names the role candidate the way Playwright computes it, not the way the snapshot does", async () => {
  await page.setContent(`<nav><a href="/profile/someone"><span class="avatar"><svg viewBox="0 0 20 20" width="20" height="20"><text x="10" y="10">s</text></svg></span> <span>someone</span> <span>Go to profile</span></a></nav>`);
  const d = await describeNamed("s someone Go to profile");
  assert.deepEqual(d.targets[0], { kind: "role", role: "link", name: "someone Go to profile" });
  assert.equal(await locatorFor(page, d.targets[0]!, "data-testid").count(), 1);
});

test("candidates that are ambiguous now are dropped, leaving the css path", async () => {
  await page.setContent(`<ul><li>A <button>Add</button></li><li>B <button>Add</button></li></ul>`);
  const snap = await takeSnapshot(page);
  const first = snap.elements[0]!;
  const d = await describeElement(page.mainFrame(), first.node, first.role, first.name, "data-testid");
  assert.deepEqual(d.targets, [{ kind: "css", value: "body > ul:nth-child(1) > li:nth-child(1) > button:nth-child(1)" }]);
});

test("resolveTarget takes the first unique candidate whose fingerprint holds", async () => {
  await page.setContent(`<main><button data-testid="add">Add to basket</button><a href="/c">Checkout</a></main>`);
  const targets: Target[] = [
    { kind: "role", role: "button", name: "Add to cart" },
    { kind: "text", value: "Add to basket" },
    { kind: "css", value: "body > main:nth-child(1) > button:nth-child(1)" },
  ];
  const locator = await resolveTarget(page, targets, { tag: "button", text: "Add to basket" }, "data-testid");
  assert.equal(await locator.evaluate((el) => el.getAttribute("data-testid")), "add");
});

test("resolveTarget skips a unique match whose fingerprint changed and reports every candidate on a miss", async () => {
  await page.setContent(`<main><button data-testid="add">Add to basket</button></main>`);
  const targets: Target[] = [
    { kind: "testid", value: "add" },
    { kind: "role", role: "button", name: "Add to cart" },
    { kind: "css", value: "body > main:nth-child(1) > button:nth-child(1)" },
  ];
  await assert.rejects(resolveTarget(page, targets, { tag: "button", text: "Add to cart" }, "data-testid", 300), (e) => {
    assert.ok(e instanceof ReplayMiss);
    assert.match(e.message, /testid "add" matched a button "Add to basket"/);
    assert.match(e.message, /role button "Add to cart" matched 0/);
    return true;
  });
});

test("resolveTarget passes over a unique match the user cannot see and misses when every candidate is hidden", async () => {
  await page.setContent(`<nav><button>Menu</button><a href="/about" style="display: none">About</a></nav><p hidden>Hidden word</p><p>Hidden word</p>`);
  await assert.rejects(resolveTarget(page, [{ kind: "role", role: "link", name: "About" }, { kind: "text", value: "About" }, { kind: "css", value: "nav > a" }], { tag: "a", text: "About" }, "data-testid", 300), (e) => {
    assert.ok(e instanceof ReplayMiss);
    assert.equal(e.message, 'no candidate matched: role link "About" matched 0; text "About" matched a hidden element; css "nav > a" matched a hidden element');
    return true;
  });
  const visible = await resolveTarget(page, [{ kind: "css", value: "p[hidden]" }, { kind: "css", value: "p:not([hidden])" }], undefined, "data-testid", 300);
  assert.equal(await visible.evaluate((el) => el.hasAttribute("hidden")), false);
});

test("frameRoot and locatorFor reach elements inside same-origin iframes and shadow roots", async () => {
  await page.setContent(`<x-host></x-host><iframe name="pay" srcdoc="<button>Pay now</button>"></iframe>
    <script>document.querySelector('x-host').attachShadow({mode:'open'}).innerHTML='<div><button>Inner</button></div>'</script>`);
  const root = frameRoot(page, ['iframe[name="pay"]']);
  assert.equal(await locatorFor(root, { kind: "role", role: "button", name: "Pay now" }, "data-testid").count(), 1);
  const inner = await describeNamed("Inner");
  const css = inner.targets.find((t) => t.kind === "css")!;
  assert.equal(css.value, "body > x-host:nth-child(1) div:nth-child(1) > button:nth-child(1)");
  assert.equal(await locatorFor(page, css, "data-testid").count(), 1);
});

test("resolveTarget waits for an element that renders late instead of missing at once", async () => {
  await page.setContent(`<main><button>Loading</button><script>setTimeout(() => { document.querySelector("button").textContent = "Ready"; }, 400);</script></main>`);
  const started = Date.now();
  const targets: Target[] = [{ kind: "text", value: "Ready" }, { kind: "css", value: "body > main:nth-child(1) > button:nth-child(1)" }];
  const locator = await resolveTarget(page, targets, { tag: "button", text: "Ready" }, "data-testid");
  assert.equal(await locator.textContent(), "Ready");
  assert.ok(Date.now() - started >= 300, "resolved before the text changed");
});

test("an element that left once it was counted is a miss: the driver would wait for it to come back, in a test for as long as the test may take", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  context.setDefaultTimeout(0);
  const gone = (await context.newPage()).locator("#gone");
  const root = { getByText: () => ({ count: async () => 1, evaluate: gone.evaluate.bind(gone) }) } as unknown as PageLike;
  const late = sleep(10_000, undefined, { ref: false }).then(() => Promise.reject(new Error("still waiting for it")));
  await assert.rejects(Promise.race([resolveTarget(root, [{ kind: "text", value: "Continue" }], undefined, "data-testid", 300), late]), (e) => e instanceof ReplayMiss && e.message === 'no candidate matched: text "Continue" matched an element that did not stay');
});

test("a role candidate holds when its accessible name does, whatever the visible text; text and css candidates still need the recorded text", async () => {
  // Desktop recorded an icon-only sidebar entry (innerText ""); mobile shows the same link with its label in a bottom nav.
  await page.setContent(`<nav><a href="/discover" aria-label="Discover"><svg viewBox="0 0 10 10" width="10" height="10"></svg>Discover</a></nav>`);
  const recorded = { tag: "a", text: "" };
  const byRole = await resolveTarget(page, [{ kind: "role", role: "link", name: "Discover" }], recorded, "data-testid", 300);
  assert.equal(await byRole.getAttribute("href"), "/discover");
  await assert.rejects(resolveTarget(page, [{ kind: "text", value: "Discover" }], recorded, "data-testid", 300), (e) => e instanceof ReplayMiss && /text "Discover" matched a a "Discover"/.test(e.message));
  await assert.rejects(resolveTarget(page, [{ kind: "css", value: "body > nav:nth-child(1) > a:nth-child(1)" }], recorded, "data-testid", 300), ReplayMiss);
  // The tag and the recorded attributes still have to hold for a role candidate.
  await page.setContent(`<nav><button aria-label="Discover">Discover</button></nav>`);
  await assert.rejects(resolveTarget(page, [{ kind: "role", role: "button", name: "Discover" }], { tag: "a", text: "" }, "data-testid", 300), (e) => e instanceof ReplayMiss && /matched a button "Discover"/.test(e.message));
  await assert.rejects(resolveTarget(page, [{ kind: "role", role: "button", name: "Discover" }], { tag: "button", text: "", attrs: { type: "submit" } }, "data-testid", 300), ReplayMiss);
});

/** The hit test, in the page, of a point on the snapshot row named `name`: its centre, or `at` of its box (CSS pixels of the top viewport). */
async function hitAt(name: string, at?: (box: { x: number; y: number; width: number; height: number }) => { x: number; y: number }, on: PageLike = page) {
  const snap = await takeSnapshot(on);
  const row = snap.elements.find((e) => e.name === name);
  assert.ok(row, `no element named ${name}`);
  let frame = on.mainFrame();
  for (const id of row.frame) frame = (await (await frame.evaluateHandle((n) => window.__omniqa?.nodes.get(n) ?? null, id)).asElement()?.contentFrame()) ?? frame;
  const box = await (await frame.evaluateHandle((n) => window.__omniqa?.nodes.get(n) ?? null, row.node)).asElement()?.boundingBox();
  assert.ok(box, `${name} has no box`);
  const point = at?.(box) ?? { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  return on.evaluate(hitTest, { ...point, frame: row.frame, node: row.node });
}

test("hitTest passes a point on the element, on its child, through an open shadow root and a slot and inside a bordered, padded same-origin iframe, and names the iframe on its border", async () => {
  await page.setContent(`<main>
    <button style="margin:40px;padding:10px 30px"><span>Add to cart</span></button>
    <x-host></x-host>
    <iframe style="border:7px solid black;padding:5px;margin:10px" srcdoc="<button style='margin:20px'>Pay now</button>"></iframe>
  </main><script>document.querySelector("x-host").attachShadow({ mode: "open" }).innerHTML = "<button><b>Inner</b></button>";</script>`);
  await page.frameLocator("iframe").getByRole("button", { name: "Pay now" }).waitFor();
  assert.equal(await hitAt("Add to cart"), null, "the centre is on the span inside the button");
  assert.equal(await hitAt("Inner"), null);
  assert.equal(await hitAt("Pay now"), null);
  assert.equal(await hitAt("Pay now", (b) => ({ x: b.x - 3, y: b.y + b.height / 2 })), "body", "just left of the button, in the iframe's margin, is the iframe's body");
  const frameBox = (await page.locator("iframe").boundingBox())!;
  assert.equal(await hitAt("Pay now", () => ({ x: frameBox.x + 3, y: frameBox.y + frameBox.height / 2 })), "iframe", "on the iframe's border, the iframe is what is there");
  assert.equal(await hitAt("Pay now", () => ({ x: frameBox.x + 9, y: frameBox.y + frameBox.height / 2 })), "iframe", "and on its padding");
  await page.setContent(`<x-btn>Save changes</x-btn> <x-btn><span>Archive</span></x-btn> <x-chip role="button" aria-label="Chip" style="display:inline-block"></x-chip><script>
    for (const host of document.querySelectorAll("x-btn")) host.attachShadow({ mode: "open" }).innerHTML = "<button aria-label='" + host.textContent + "' style='padding:10px 30px'><slot></slot></button>";
    document.querySelector("x-chip").attachShadow({ mode: "open" }).innerHTML = "<span style='display:inline-block;padding:10px 30px'>Chip label</span>";
  </script>`);
  assert.equal(await hitAt("Save changes"), null, "text slotted into a shadow button hit-tests as its host, and is the button's label all the same");
  assert.equal(await hitAt("Archive"), null, "an element slotted into a shadow button reaches the button through the slot");
  assert.equal(await hitAt("Chip"), null, "a role=button host whose label is in its own shadow tree");
  // Text slotted through two shadow roots hit-tests as the outer host in both. On a page of its own and against a clock: page.evaluate
  // has no timeout, so a descent that went back and forth between the hosts would hang every later test of this file.
  const nested = await browser.newPage();
  try {
    await nested.setContent(`<x-outer>Save</x-outer><script>
      const outer = document.querySelector("x-outer").attachShadow({ mode: "open" });
      outer.innerHTML = "<x-inner><slot></slot></x-inner>";
      outer.querySelector("x-inner").attachShadow({ mode: "open" }).innerHTML = "<button aria-label='Save' style='padding:10px 30px'><slot></slot></button>";
    </script>`);
    const late = sleep(5_000, "no answer within 5 s", { ref: false });
    assert.equal(await Promise.race([hitAt("Save", undefined, nested), late]), null, "text slotted through two shadow roots reaches the inner button");
  } finally {
    await nested.close();
  }
});

test("hitTest passes a point on a checkbox's label, whether the label wraps the box or names it by for, but not one on a link inside the label", async () => {
  await page.setContent(`<label style="display:block;width:300px"><input type="checkbox"> Remember me</label><label for="e" style="display:block;width:300px">Email</label><input id="e">`);
  assert.equal(await hitAt("Remember me", (b) => ({ x: b.x + 200, y: b.y + b.height / 2 })), null, "on the label's text, right of the box");
  assert.equal(await hitAt("Email", (b) => ({ x: b.x + 10, y: b.y - 10 })), null, "on the label above the field");
  await page.setContent(`<label style="display:block;width:400px"><input type="checkbox"> I agree to the <a href="#terms">terms</a></label>`);
  const terms = (await page.locator("a").boundingBox())!;
  assert.equal(await hitAt("I agree to the terms", (b) => ({ x: b.x + 300, y: b.y + b.height / 2 })), null, "on the label, right of its link");
  assert.equal(await hitAt("I agree to the terms", () => ({ x: terms.x + terms.width / 2, y: terms.y + terms.height / 2 })), 'a "terms"', "on the link inside the label: the click follows the link and does not toggle the box");
});

test("hitTest names the topmost element at a point that is not on the element, and the page itself, and an iframe it cannot look into, and nothing outside the viewport", async () => {
  await page.setContent(`<button style="margin:40px">Add to cart</button><p id="far" style="margin-top:200px">Far away</p>`);
  const far = await page.locator("#far").boundingBox();
  assert.equal(await hitAt("Add to cart", () => ({ x: far!.x + 10, y: far!.y + far!.height / 2 })), 'p "Far away"');
  assert.equal(await hitAt("Add to cart", () => ({ x: 2, y: 2 })), "html");
  assert.equal(await hitAt("Add to cart", () => ({ x: 5000, y: 2 })), "");
  assert.equal(await hitAt("Add to cart", () => ({ x: Number.NaN, y: 2 })), "", "a point that is not a number lands nowhere");
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0;background:rgba(0,0,0,.3)">We use cookies to make the shop work and to count visitors. <button>Accept</button></div>'));
  assert.equal(await hitAt("Add to cart"), 'div "We use cookies to make the shop work and…"', "an overlay covers the button: named, its text cut at 40 characters");
  await page.setContent(`<a href="#demo" aria-label="Watch the demo" style="display:block;width:300px"><iframe sandbox style="display:block;width:300px;height:150px;border:0" srcdoc="<body>demo</body>"></iframe></a>`);
  assert.equal(await hitAt("Watch the demo"), "iframe", "an iframe the page cannot look into takes the click itself: the link around it is not followed");
});

test("a clickable that only its place in the page finds is described by the one element inside it that shows its words; words that two controls show leave the place", async () => {
  await page.setContent(`<style>.hand { cursor: pointer }</style><main><div class="hand"><span>Blue widget</span></div><div class="hand"><span>Red widget</span> <a href="/details">Details</a></div><div class="hand">All widgets</div><div class="hand"><span>Twin</span></div><div class="hand"><span>Twin</span></div></main>`);
  // A click on the words is a click on the control, and the words are found wherever the control moves.
  const one = await describeNamed("Blue widget");
  assert.deepEqual(one.targets.map((t) => (t.kind === "role" ? t.name : t.value).replace(/^.* > main:nth-child\(\d\)/, "main")), ["Blue widget", "main > div:nth-child(1) > span:nth-child(1)"]);
  assert.deepEqual(one.targets.map((t) => t.kind), ["text", "css"]);
  assert.deepEqual(one.fingerprint, { tag: "span", text: "Blue widget" });
  // A control whose words no element inside it shows alone is found by them itself.
  const two = await describeNamed("Red widget Details");
  assert.deepEqual(two.targets.map((t) => (t.kind === "role" ? t.name : t.value).replace(/^.* > main:nth-child\(\d\)/, "main")), ["Red widget Details", "main > div:nth-child(2)"]);
  assert.deepEqual(two.fingerprint, { tag: "div", text: "Red widget Details" });
  const own = await describeNamed("All widgets");
  assert.deepEqual([own.targets.map((t) => t.kind), own.fingerprint], [["text", "css"], { tag: "div", text: "All widgets" }]);
  const twin = await describeNamed("Twin");
  assert.deepEqual([twin.targets.map((t) => t.kind), twin.fingerprint], [["css"], { tag: "div", text: "Twin" }]);
});

