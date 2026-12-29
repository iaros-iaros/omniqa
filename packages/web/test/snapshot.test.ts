import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { launchBrowser } from "./helpers.ts";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { takeSnapshot } from "../src/snapshot.ts";

let browser: BrowserLike;
let page: PageLike;
before(async () => {
  browser = await launchBrowser();
  page = await browser.newPage();
});
after(async () => browser.close());

const FIXTURE = `<!doctype html><title>Shop</title>
<nav><a href="/">Home</a><a href="/x" style="display:none">Hidden link</a></nav>
<main>
  <label for="email">Email</label><input id="email" type="email">
  <input type="password" placeholder="Password">
  <input aria-label="Search" type="search" value="shoes">
  <span id="lbl">Country</span><select aria-labelledby="lbl"><option value="us">United States</option><option value="de" selected>Germany</option></select>
  <label><input type="checkbox" checked> Agree</label>
  <button disabled>Disabled</button>
  <div aria-hidden="true"><button>Ghost</button></div>
  <button>Add to cart</button>
  <input type="text" placeholder="Nickname">
  <label>Avatar <input type="file"></label>
  <x-host></x-host>
  <iframe name="pay" srcdoc="<button>Pay now</button>"></iframe>
  <p>Visible paragraph</p>
  <div style="height: 3000px"></div>
  <button>Below the fold</button>
  <script>document.querySelector('x-host').attachShadow({mode:'open'}).innerHTML='<button>Inner</button>'; var hiddenInScript = "script text";</script>
</main>`;

test("numbers visible interactive elements in document order with roles and names", async () => {
  await page.setContent(FIXTURE);
  const snap = await takeSnapshot(page);
  assert.equal(snap.title, "Shop");
  assert.deepEqual(
    snap.elements.map((e) => [e.ref, e.role, e.name]),
    [
      ["e1", "link", "Home"],
      ["e2", "textbox", "Email"],
      ["e3", "searchbox", "Search"],
      ["e4", "combobox", "Country"],
      ["e5", "checkbox", "Agree"],
      ["e6", "button", "Disabled"],
      ["e7", "button", "Add to cart"],
      ["e8", "textbox", "Nickname"],
      ["e9", "file", "Avatar"],
      ["e10", "button", "Inner"],
      ["e11", "button", "Pay now"],
    ],
  );
});

test("rows carry tag, value, checked state and select options", async () => {
  await page.setContent(FIXTURE);
  const snap = await takeSnapshot(page);
  const by = (ref: string) => snap.elements.find((e) => e.ref === ref)!;
  assert.equal(by("e2").tag, "input");
  assert.equal(by("e2").value, "");
  assert.equal(by("e3").value, "shoes");
  assert.deepEqual(by("e4").options, ["United States", "Germany"]);
  assert.equal(by("e4").value, "Germany");
  assert.equal(by("e5").checked, true);
  assert.equal(by("e7").tag, "button");
  assert.equal(by("e7").value, undefined);
});

test("a control the page has disabled is a row that says so, by its own attribute or by what it stands in; a row that is not leaves it unsaid", async () => {
  // A wizard's button is on screen, disabled, for as long as the page works: without a row the executor saw it in the screenshot and found nothing to name it by.
  await page.setContent(`<button disabled>Continue</button>
    <a href="/next" aria-disabled="true">Next page</a>
    <fieldset disabled><input aria-label="Coupon" value="SAVE"></fieldset>
    <div aria-disabled="true"><button>Pay</button></div>
    <button aria-disabled="false">Back</button>
    <button>Cancel</button>`);
  const snap = await takeSnapshot(page);
  assert.deepEqual(snap.elements.map((e) => [e.role, e.name, e.enabled]), [
    ["button", "Continue", false],
    ["link", "Next page", false],
    ["textbox", "Coupon", false],
    ["button", "Pay", false],
    ["button", "Back", undefined],
    ["button", "Cancel", undefined],
  ]);
  assert.equal(snap.elements[2]?.value, "SAVE", "with what any row of its kind says");
  assert.equal("enabled" in snap.elements[5]!, false);
});

/** A map of `n` seats, one in ten free, with Continue after it: how many rows its table has, how many of them take an action, and the last one. */
async function seatMap(n: number) {
  const seats = Array.from({ length: n }, (_, i) => `<button${i % 10 === 0 ? "" : " disabled"} style="width:20px;height:16px;padding:0;font-size:8px">${i + 1}</button>`);
  await page.setContent(`<main>${seats.join("")}<button>Continue</button></main>`);
  const { elements } = await takeSnapshot(page);
  return [elements.length, elements.filter((e) => e.enabled === undefined).length, elements.at(-1)?.name, elements.at(-1)?.ref];
}

test("a screen with more controls than the table holds keeps those that take an action: a seat map's taken seats do not push out the button after it", async () => {
  assert.deepEqual(await seatMap(300), [250, 31, "Continue", "e250"]);
  assert.deepEqual(await seatMap(100), [101, 11, "Continue", "e101"], "all of them where they fit");
});

test("elements in open shadow roots and same-origin iframes carry their node and frame path", async () => {
  await page.setContent(FIXTURE);
  const snap = await takeSnapshot(page);
  const inner = snap.elements.find((e) => e.name === "Inner")!;
  const pay = snap.elements.find((e) => e.name === "Pay now")!;
  assert.deepEqual(inner.frame, []);
  assert.ok(inner.node > 0);
  assert.equal(pay.frame.length, 1);
  const hostId = pay.frame[0]!;
  assert.equal(await page.evaluate((id) => window.__omniqa.nodes.get(id)?.getAttribute("name"), hostId), "pay");
  assert.equal(await page.frameLocator('iframe[name="pay"]').locator("body").evaluate((_, id) => window.__omniqa.nodes.get(id)?.textContent, pay.node), "Pay now");
});

test("a frame of another site is read by its own script, to any depth: its rows where the iframe stands, with the hosts that lead to them, and its words in the text", async (t) => {
  // The page is on 127.0.0.1, the frame in it on localhost, and the frame in that one on 127.0.0.1 again: each is another origin's to the one around it.
  const server = createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    res.setHeader("content-type", "text/html");
    if (req.url === "/pay") res.end(`<button>Pay now</button><p>Card details</p><iframe id="in" src="http://127.0.0.1:${port}/inner"></iframe>`);
    else if (req.url === "/inner") res.end("<button>Confirm</button>");
    else res.end(`<title>Checkout</title><button>Before</button><p>Order</p><iframe id="pay" src="http://localhost:${port}/pay" style="width:500px;height:400px"></iframe><p>Thanks</p><button>After</button>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await page.frameLocator("#pay").frameLocator("#in").getByRole("button", { name: "Confirm" }).waitFor();
  const snap = await takeSnapshot(page);
  assert.deepEqual(snap.elements.map((e) => [e.ref, e.name, e.frame.length]), [["e1", "Before", 0], ["e2", "Pay now", 1], ["e3", "Confirm", 2], ["e4", "After", 0]]);
  assert.equal(snap.text, "Before\nOrder\nPay now\nCard details\nConfirm\nThanks\nAfter");
  assert.equal(snap.title, "Checkout");
  assert.equal("holes" in snap, false, "what the script said of the frames is the driver's alone");
});

test("a frame of another site whose script is busy for good does not hold the snapshot: after a moment the page is read without it", async (t) => {
  const server = createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    res.setHeader("content-type", "text/html");
    // The frame says that it is there, then never yields again.
    if (req.url === "/busy") res.end(`<button>Stuck</button><script>parent.postMessage("here", "*"); setTimeout(() => { for (;;); }, 50)</script>`);
    else res.end(`<title>Shop</title><script>addEventListener("message", () => document.body.insertAdjacentHTML("beforeend", "<p id=framed>framed</p>"))</script><button>Before</button><iframe id="busy" src="http://localhost:${port}/busy" style="width:300px;height:100px"></iframe><button>After</button>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  // Asked of the page's own script, not of a locator: beside a frame that is busy already (a slow machine gets here after it),
  // Firefox answers no locator, and this wait would be the thing that hangs.
  while (!(await page.evaluate(() => document.querySelector("#framed") !== null))) await page.waitForTimeout(20);
  await page.waitForTimeout(200);
  const started = Date.now();
  const snap = await takeSnapshot(page);
  assert.deepEqual(snap.elements.map((e) => e.name), ["Before", "After"]);
  assert.ok(Date.now() - started < 10_000, "within the frame's wait, not a test's own limit");
  // Away from the frame, so that the tests after this one have a page that answers at once.
  await page.setContent("<p>done</p>");
});

test("a page on its way to another document is read once that one is there: a look the navigation cut off, or one before the body came, is no answer; a document that gets no body fails at once", async (t) => {
  const server = createServer((req, res) => {
    if (req.url === "/picture") return void res.setHeader("content-type", "image/svg+xml").end('<svg xmlns="http://www.w3.org/2000/svg"/>');
    res.setHeader("content-type", "text/html");
    // The head is there, and the body half a second later: what a server that streams its page does while it makes the rest.
    res.write(`<!doctype html><title>Result</title>${" ".repeat(2048)}`);
    setTimeout(() => res.end("<body><button>Download</button></body>"), 500);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await page.goto(`${origin}/result`, { waitUntil: "commit" });
  assert.deepEqual((await takeSnapshot(page)).elements.map((e) => e.name), ["Download"]);
  // The driver's words for a read whose document went under it: here once, on a page that is there when it is asked again.
  let asked = 0;
  const main = page.mainFrame();
  const leaving = { mainFrame: () => ({ evaluate: (fn: () => unknown) => (asked++ === 0 ? Promise.reject(new Error("Execution context was destroyed, most likely because of a navigation.")) : main.evaluate(fn)) }), evaluate: page.evaluate.bind(page), waitForTimeout: page.waitForTimeout.bind(page) } as unknown as PageLike;
  assert.deepEqual((await takeSnapshot(leaving)).elements.map((e) => e.name), ["Download"]);
  assert.equal(asked, 2);
  await page.goto(`${origin}/picture`);
  const started = Date.now();
  await assert.rejects(takeSnapshot(page), /^Error: omniqa: the page has no document body; is it still navigating\?$/);
  assert.ok(Date.now() - started < 2_000, "nothing more is coming of a document that is complete");
  await page.goto("about:blank");
});

test("visible text skips scripts and hidden content and the scroll flags reflect the page", async () => {
  await page.setContent(FIXTURE);
  const snap = await takeSnapshot(page);
  assert.match(snap.text, /Visible paragraph/);
  assert.match(snap.text, /Pay now/);
  assert.doesNotMatch(snap.text, /script text|Ghost|Hidden link|Below the fold/);
  assert.equal(snap.canScrollDown, true);
  assert.equal(snap.canScrollUp, false);
  await page.mouse.wheel(0, 3000);
  await page.waitForTimeout(50);
  const scrolled = await takeSnapshot(page);
  assert.equal(scrolled.canScrollUp, true);
  assert.ok(scrolled.elements.some((e) => e.name === "Below the fold"));
});

// An app's shell: the page holds its own scroll still and a pane in the middle of the screen scrolls, as a chat's messages do over its box.
const SHELL = `<!doctype html><title>Chat</title><style>html,body{height:100%;margin:0;overflow:hidden} header,footer{height:60px} main{height:calc(100% - 120px);overflow-y:auto} p{height:400px;margin:0}</style>
<header><a href="#home">Home</a></header><main><p>First message</p><p>Second message</p><p>Third message</p></main><footer><button>Send</button></footer>`;

/** A page that holds its own scroll still around one component, whose shadow tree is `shadow` and whose own content is `light`. */
const component = (shadow: string, light: string): string =>
  `<!doctype html><style>html,body{height:100%;margin:0;overflow:hidden} x-pane{display:block;height:100%}</style><x-pane>${light}</x-pane><script>document.querySelector('x-pane').attachShadow({mode:'open'}).innerHTML=${JSON.stringify(shadow)}</script>`;

test("the scroll flags say what a wheel can move: the pane in the middle of the screen where the page holds its own scroll still", async () => {
  await page.setContent(SHELL);
  const snap = await takeSnapshot(page);
  assert.deepEqual([snap.canScrollDown, snap.canScrollUp], [true, false], "the pane has more below");
  await page.evaluate(() => {
    document.querySelector("main")!.scrollTop = 100_000;
  });
  const end = await takeSnapshot(page);
  assert.deepEqual([end.canScrollDown, end.canScrollUp], [false, true], "the pane is at its end");
  // A page taller than the screen that holds its scroll still, with no pane: a wheel moves nothing, and the flags say so.
  await page.setContent(`<!doctype html><style>html{overflow:hidden} body{margin:0}</style><div style="height:5000px">Tall</div>`);
  const held = await takeSnapshot(page);
  assert.deepEqual([held.canScrollDown, held.canScrollUp], [false, false], "a held page has nothing to scroll");
  // A list whose items are laid out from its end (a chat that starts at its last message) counts its place from there.
  await page.setContent(`<!doctype html><style>html,body{height:100%;margin:0;overflow:hidden} main{height:100%;overflow-y:auto;display:flex;flex-direction:column-reverse} p{height:500px;margin:0;flex:none}</style><main><p>Last</p><p>Middle</p><p>First</p></main>`);
  const reversed = await takeSnapshot(page);
  assert.deepEqual([reversed.canScrollDown, reversed.canScrollUp], [false, true], "a list that starts at its end has more above");
  // A component keeps its pane in a shadow tree: around what the page gives it (a slot), or around its own content.
  const long = '<p style="height:3000px;margin:0">Long</p>';
  for (const [name, html] of [["slotted", component('<div style="height:100%;overflow-y:auto"><slot></slot></div>', long)], ["its own", component(`<div style="height:100%;overflow-y:auto">${long}</div>`, "")]] as const) {
    await page.setContent(html);
    const inside = await takeSnapshot(page);
    assert.deepEqual([inside.canScrollDown, inside.canScrollUp], [true, false], `a pane in a shadow tree, its content ${name}`);
  }
});

test("node ids are stable across snapshots of an unchanged page", async () => {
  await page.setContent(FIXTURE);
  const first = await takeSnapshot(page);
  const second = await takeSnapshot(page);
  assert.deepEqual(second.elements.map((e) => [e.ref, e.node]), first.elements.map((e) => [e.ref, e.node]));
});

test("links carry their absolute href; other elements do not", async () => {
  await page.setContent('<a href="https://app.test/billing">Bills</a><button>Go</button>');
  const snap = await takeSnapshot(page);
  assert.equal(snap.elements.find((e) => e.name === "Bills")?.href, "https://app.test/billing");
  assert.equal(snap.elements.find((e) => e.name === "Go")?.href, undefined);
});

/** Controls that are none by their markup: only the hand cursor says a click on them does something. */
const HANDS = `<!doctype html><title>Shop</title>
<style>.hand, label { cursor: pointer }</style>
<main>
  <div class="hand"><span>Blue widget</span></div>
  <div class="hand"><span>Red widget</span> <a href="/details">Details</a></div>
  <div class="hand">All widgets</div>
  <div class="hand"><div class="hand">Nested</div></div>
  <div class="hand"><b>Review</b> <i>${"Works as described and came on time. ".repeat(5)}</i></div>
  <button class="hand">Play</button>
  <label><input type="checkbox"> Remember me</label>
  <label><input type="checkbox" style="display:none"> Dark mode</label>
  <div class="hand"><img alt="Pause" width="16" height="16"></div>
  <div class="hand" style="width:17px;height:17px"></div>
  <div class="hand" style="display:none">Hidden</div>
  <div class="hand" aria-disabled="true">Locked</div>
  <p>Plain text</p>
  <iframe srcdoc="<div style='cursor:pointer'>In a frame</div>"></iframe>
</main>`;

test("a plain element the page shows the hand cursor on is a row, clickable: the outermost one, once, beside the rows inside it; not where the markup says the control already", async () => {
  await page.setContent(HANDS);
  const snap = await takeSnapshot(page);
  const rows = snap.elements.map((e) => [e.role, e.name]);
  const card = rows[5]?.[1] ?? "";
  assert.deepEqual(rows, [
    ["clickable", "Blue widget"],
    // What a click on the control does and what its link does are two things: both are rows.
    ["clickable", "Red widget Details"],
    ["link", "Details"],
    ["clickable", "All widgets"],
    ["clickable", "Nested"],
    ["clickable", card],
    // A button with the hand is a button, and a label is its box: the box is the row.
    ["button", "Play"],
    ["checkbox", "Remember me"],
    // A label whose box the page hides is what a user clicks.
    ["clickable", "Dark mode"],
    ["clickable", "Pause"],
    // One without a word (the 17 pixel square) is no row: nothing would name it to the executor, and nothing but its place would find it again.
    ["clickable", "Locked"],
    ["clickable", "In a frame"],
  ]);
  assert.deepEqual(snap.elements.filter((e) => e.enabled === false).map((e) => e.name), ["Locked"], "one the page has disabled says so, as a button does");
  assert.ok(card.startsWith("Review Works as described and came on time. Works") && card.length <= 80, `a card's words are cut: ${card.length} characters`);
  // Under a wrapper that shows the hand (a backdrop that closes on a click), what puts the arrow back starts anew: the controls inside it are rows.
  // A control's words are what it shows: a menu it hides and a style sheet inside it are none of them.
  await page.setContent(`<style>.hand { cursor: pointer }</style><main>
    <div class="hand"><div style="cursor: default"><p>Pick a plan</p><div class="hand">Monthly</div><div class="hand">Yearly</div></div></div>
    <div class="hand"><style>.x { color: red }</style><span>Green widget</span><ul style="display: none"><li>Edit</li><li>Delete</li></ul></div>
  </main>`);
  assert.deepEqual((await takeSnapshot(page)).elements.map((e) => [e.role, e.name]), [["clickable", "Pick a plan Monthly Yearly"], ["clickable", "Monthly"], ["clickable", "Yearly"], ["clickable", "Green widget"]]);
  assert.deepEqual(snap.elements.filter((e) => e.role === "clickable").map((e) => e.tag), ["div", "div", "div", "div", "div", "label", "div", "div", "div"]);
  assert.equal(snap.elements.at(-1)!.frame.length, 1);
  // A page that shows the hand everywhere (a body rule, as some do for touch screens) marks no control by it.
  await page.setContent(`<!doctype html><body style="cursor:pointer"><div>Text</div><div><span>More</span></div><button>Go</button></body>`);
  assert.deepEqual((await takeSnapshot(page)).elements.map((e) => [e.role, e.name]), [["button", "Go"]]);
});
