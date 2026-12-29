import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { launchBrowser } from "./helpers.ts";
import { ReplayMiss, type Seen, type Target } from "@omniqa/core";
import { describeElement, describeFrame, frameRoot, hitTest, locatorFor, resolveSeen, resolveTarget } from "../src/locators.ts";
import { takeSnapshot } from "../src/snapshot.ts";

let browser: BrowserLike;
let page: PageLike;
before(async () => {
  browser = await launchBrowser();
  page = await browser.newPage();
});
after(async () => browser.close());

/** What a recording keeps of the row named `name`, and the locator on its element. */
async function describeNamed(name: string, o: { by?: "place" | "end"; step?: string } = {}) {
  const snap = await takeSnapshot(page);
  const row = snap.elements.find((e) => e.name === name);
  assert.ok(row, `no element named ${name}`);
  return describeElement(page.mainFrame(), row.node, o);
}
/** The `data-is` of the element a description finds now, or why it finds none: at the first look, and for a place in the time its list takes to stand still. */
const found = (seen: Seen): Promise<string> => resolveSeen(page, seen, seen.by === "place" ? 5_000 : 0).then((locator) => locator.getAttribute("data-is").then((is) => `found ${is}`), (e: Error) => e.message);

test("describeElement keeps what a user sees of a row's element, its role, its words and where it stands, and holds the element itself: no test id, no id, no class name and no css path", async () => {
  await page.setContent(`<main><h1>Lamps</h1><button data-testid="add" id="add-1" class="btn btn-primary" aria-label="Add to cart" data-is="add">Add</button><a href="/cart" class="nav-link">Cart</a></main>`);
  const d = await describeNamed("Add to cart");
  assert.deepEqual(d.seen, { role: "button", name: "Add to cart", under: "Lamps", in: "main", after: "", before: "link Cart" });
  assert.doesNotMatch(JSON.stringify(d.seen), /testid|add-1|btn|nav-link|nth-child|>/);
  // The locator is the element, whatever the page calls it a moment later: the action is done on what the executor chose.
  await page.evaluate(() => document.querySelector("button")?.setAttribute("aria-label", "Adding…"));
  assert.equal(await d.locator.getAttribute("data-is"), "add");
  assert.equal(await found(d.seen), 'no button reads "Add to cart"');
});

test("describeElement names a field by its label, and by its placeholder where it has none; never by what it holds", async () => {
  await page.setContent(`<form><label>Email <input name="email" type="email" placeholder="you@x" data-is="email"></label><input placeholder="Search products" value="lamp" data-is="search"><button>Send</button></form>`);
  const email = await describeNamed("Email");
  assert.deepEqual(email.seen, { role: "textbox", type: "input:email", name: "Email", in: "form", after: "", before: "textbox Search products" });
  // The table names a filled field by its label or its placeholder too, and shows what it holds beside that.
  const search = await describeNamed("Search products");
  assert.deepEqual([search.seen.name, search.seen.type], ["Search products", undefined]);
  await page.locator("[data-is=search]").fill("desk");
  assert.deepEqual([await found(email.seen), await found(search.seen)], ["found email", "found search"]);
});

test("describeElement keeps an element by its place in its list where a step names a place, counted from the end where the step counts from there, and one that is in no list by its words", async () => {
  await page.setContent(`<main><h2>Projects</h2><ul><li><a href="/p/1" data-is="first">Apollo</a></li><li><a href="/p/2" data-is="second">Gemini</a></li></ul><button>New project</button></main>`);
  const [first, last] = [await describeNamed("Apollo", { by: "place" }), await describeNamed("Gemini", { by: "end" })];
  assert.deepEqual([first.seen.by, first.seen.item?.nth, first.seen.item?.of, first.seen.item?.from], ["place", 1, 2, undefined]);
  assert.deepEqual([last.seen.by, last.seen.item?.nth, last.seen.item?.of, last.seen.item?.from], ["place", 2, 2, "end"]);
  await page.evaluate(() => document.querySelector("ul")?.insertAdjacentHTML("afterbegin", '<li><a href="/p/0" data-is="newest">Skylab</a></li>'));
  assert.deepEqual([await found(first.seen), await found(last.seen)], ["found newest", "found second"]);
  await page.evaluate(() => document.querySelector("ul")?.insertAdjacentHTML("beforeend", '<li><a href="/p/3" data-is="added">Vostok</a></li>'));
  assert.deepEqual([await found(first.seen), await found(last.seen)], ["found newest", "found added"]);
  const lone = await describeNamed("New project", { by: "place" });
  assert.deepEqual([lone.seen.name, lone.seen.by, lone.seen.item], ["New project", undefined, undefined]);
});

test("what is kept names an element as the table the executor reads names it: a link by all it shows, a button by its label, a plain element with the hand cursor by its words", async () => {
  await page.setContent(`<style>.hand { cursor: pointer }</style><nav><a href="/profile/someone"><span class="avatar"><svg viewBox="0 0 20 20" width="20" height="20"><text x="10" y="10">s</text></svg></span> <span>someone</span> <span>Go to profile</span></a><button aria-label="Close"><svg width="10" height="10"></svg></button><div class="hand"><span>Blue widget</span></div></nav>`);
  const snap = await takeSnapshot(page);
  const kept = await Promise.all(snap.elements.map(async (row) => (await describeElement(page.mainFrame(), row.node)).seen));
  assert.deepEqual(kept.map((seen) => [seen.role, seen.name]), snap.elements.map((row) => [row.role, row.name]));
  assert.deepEqual(kept.map((seen) => seen.name), ["s someone Go to profile", "Close", "Blue widget"]);
});

test("one of several that read the same is kept with the words beside it, and resolveSeen finds each of them by those", async () => {
  await page.setContent(`<ul><li>Desk lamp <button data-is="desk">Add</button></li><li>Floor lamp <button data-is="floor">Add</button></li></ul>`);
  const snap = await takeSnapshot(page);
  const [desk, floor] = await Promise.all(snap.elements.map(async (row) => (await describeElement(page.mainFrame(), row.node)).seen));
  assert.deepEqual([desk?.twin?.beside, floor?.twin?.beside], [[{ words: "Desk lamp", apart: 0 }], [{ words: "Floor lamp", apart: 0 }]]);
  // The rows change places: each is the one beside its words, not the one at its old place.
  await page.evaluate(() => document.querySelector("ul")?.append(document.querySelector("li") as Element));
  assert.deepEqual([await found(desk as Seen), await found(floor as Seen)], ["found desk", "found floor"]);
});

test("resolveSeen waits for an element that renders late, and misses in the lookup's own words once the time is up", async () => {
  // Timed from before the page is set: its 400 ms run from then, and a slow machine's way back from setContent took a part of them.
  const started = Date.now();
  await page.setContent(`<main><button data-is="go">Loading</button><script>setTimeout(() => { document.querySelector("button").textContent = "Ready"; }, 400);</script></main>`);
  const locator = await resolveSeen(page, { role: "button", name: "Ready" });
  assert.equal(await locator.getAttribute("data-is"), "go");
  assert.ok(Date.now() - started >= 300, "resolved before the text changed");
  await assert.rejects(resolveSeen(page, { role: "button", name: "Pay now" }, 300), (e) => e instanceof ReplayMiss && e.message === 'no button reads "Pay now"');
  await page.setContent(`<button>Add</button><button>Add</button>`);
  await assert.rejects(resolveSeen(page, { role: "button", name: "Add" }, 0), (e) => e instanceof ReplayMiss && e.message === '2 read "Add", one when recorded');
  // A control the user cannot see is none.
  await page.setContent(`<button style="display: none">Menu</button>`);
  await assert.rejects(resolveSeen(page, { role: "button", name: "Menu" }, 0), (e) => e instanceof ReplayMiss && e.message === 'no button reads "Menu"');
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

test("frameRoot leads through the iframes a recording names, by what each is called or by an earlier version's css; an element in an open shadow root is found like any other", async () => {
  await page.setContent(`<x-host></x-host><iframe name="pay" title="Payment" srcdoc="<button data-is='pay'>Pay now</button>"></iframe><iframe title="Help" srcdoc="<button>Ask</button>"></iframe>
    <script>document.querySelector('x-host').attachShadow({mode:'open'}).innerHTML='<div><button data-is="inner">Inner</button></div>'</script>`);
  assert.equal(await locatorFor(frameRoot(page, ['iframe[name="pay"]']), { kind: "role", role: "button", name: "Pay now" }, "data-testid").count(), 1);
  const snap = await takeSnapshot(page);
  const pay = snap.elements.find((e) => e.name === "Pay now")!;
  const host = await describeFrame(page.mainFrame(), pay.frame[0] as number);
  assert.deepEqual(host, { name: "Payment", nth: 1, of: 2 });
  assert.equal(await (await resolveSeen(frameRoot(page, [host]), { role: "button", name: "Pay now" }, 0)).getAttribute("data-is"), "pay");
  await assert.rejects(resolveSeen(frameRoot(page, [{ name: "Checkout", nth: 1, of: 2 }]), { role: "button", name: "Pay now" }, 0), (e) => e instanceof ReplayMiss && e.message.startsWith("its frame: "));
  const inner = await describeNamed("Inner");
  assert.equal(await found(inner.seen), "found inner");
});

test("resolveTarget waits for an element that renders late instead of missing at once", async () => {
  const started = Date.now();
  await page.setContent(`<main><button>Loading</button><script>setTimeout(() => { document.querySelector("button").textContent = "Ready"; }, 400);</script></main>`);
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
  const hit = await on.evaluate(hitTest, { ...point, frame: row.frame, node: row.node });
  return hit !== null && "there" in hit ? hit.there : hit;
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

test("a plain element with the hand cursor is kept as a clickable by its words, and the action is done on it, not on a word inside it; two that read the same are told apart like any controls", async () => {
  await page.setContent(`<style>.hand { cursor: pointer }</style><main><div class="hand" data-is="blue"><span>Blue widget</span></div><div class="hand" data-is="red"><span>Red widget</span> <a href="/details">Details</a></div><div class="hand" data-is="twin-1"><span>Twin</span></div><div class="hand" data-is="twin-2"><span>Twin</span></div></main>`);
  const one = await describeNamed("Blue widget");
  assert.deepEqual([one.seen.role, one.seen.type, one.seen.name, await one.locator.getAttribute("data-is")], ["clickable", "div", "Blue widget", "blue"]);
  const two = await describeNamed("Red widget Details");
  assert.deepEqual([two.seen.role, two.seen.name], ["clickable", "Red widget Details"]);
  const snap = await takeSnapshot(page);
  const twins = await Promise.all(snap.elements.filter((e) => e.name === "Twin").map(async (row) => (await describeElement(page.mainFrame(), row.node)).seen));
  assert.deepEqual(twins.map((seen) => [seen.twin?.nth, seen.twin?.of]), [[1, 2], [2, 2]]);
  // The page moves them: each is found by its words where it stands now.
  await page.evaluate(() => document.querySelector("main")?.prepend(document.querySelector("[data-is=red]") as Element));
  assert.deepEqual([await found(one.seen), await found(two.seen), await found(twins[0] as Seen), await found(twins[1] as Seen)], ["found blue", "found red", "found twin-1", "found twin-2"]);
});
