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
      ["e6", "button", "Add to cart"],
      ["e7", "textbox", "Nickname"],
      ["e8", "file", "Avatar"],
      ["e9", "button", "Inner"],
      ["e10", "button", "Pay now"],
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
  assert.equal(by("e6").tag, "button");
  assert.equal(by("e6").value, undefined);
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
