import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "../src/context.ts";
import type { Browser as FirefoxBrowser } from "../src/bidi/page.ts";
import { TimeoutError } from "../src/errors.ts";
import type { PageBase } from "../src/model.ts";
import { devices } from "../src/descriptors.ts";
import { isFirefox, launchBrowser } from "./helpers.ts";
import { startSite, type Site } from "./site.ts";

// The suite runs on both drivers (OMNIQA_DRIVER=firefox picks the second); what only Chrome does is guarded by isFirefox.
let site: Site;
let browser: Browser | FirefoxBrowser;
let page: PageBase;
before(async () => {
  site = await startSite();
  browser = await launchBrowser();
  page = await browser.newPage({ baseURL: site.url });
});
after(async () => {
  await browser.close();
  site.close();
});

const first = (err: Error) => err.message.split("\n")[0];

const FORM = `<form onsubmit="event.preventDefault(); document.title = 'submitted ' + [...new FormData(this)].map(([k, v]) => k + '=' + (v.name ?? v)).join('&')">
  <label>Name <input name="name" id="name"></label>
  <label>Email <input type="email" name="email" placeholder="you@x"></label>
  <label>Age <input type="number" name="age"></label>
  <label>Born <input type="date" name="born"></label>
  <label for="bio">Bio</label><textarea name="bio" id="bio">old</textarea>
  <label for="country">Country</label><select name="country" id="country"><option>United States</option><option value="de">Germany</option></select>
  <label><input type="checkbox" name="agree"> Agree</label>
  <label>Avatar <input type="file" name="avatar"></label>
  <button type="submit" data-testid="save">Save</button>
  <button type="button" id="hidden" style="display:none">Hidden</button>
  <button type="button" id="off" disabled>Off</button>
  <button type="button" id="late" style="display:none">Late</button>
  <p id="out"></p>
</form>
<script>
  document.querySelector("#name").addEventListener("beforeinput", (e) => { document.querySelector("#out").textContent = "beforeinput " + e.data; });
  setTimeout(() => { document.querySelector("#late").style.display = ""; }, 400);
</script>`;

test("count, first, nth, last, getAttribute, allInnerTexts, textContent, innerText, evaluate, evaluateHandle, boundingBox, isVisible, isChecked", async () => {
  await page.setContent(FORM);
  const buttons = page.locator("button");
  assert.equal(await buttons.count(), 4);
  assert.equal(await page.locator("button:visible").count(), 2);
  assert.equal(await buttons.first().getAttribute("data-testid"), "save");
  assert.equal(await buttons.nth(1).getAttribute("id"), "hidden");
  assert.equal(await buttons.last().getAttribute("id"), "late");
  assert.deepEqual(await page.locator("button:visible").allInnerTexts(), ["Save", "Off"]);
  assert.equal(await page.getByTestId("save").textContent(), "Save");
  assert.equal(await page.getByRole("button", { name: "Save", exact: true }).innerText(), "Save");
  assert.equal(await page.getByLabel("Name", { exact: true }).evaluate((el: HTMLInputElement, s: string) => el.name + s, "!"), "name!");
  assert.equal((await page.getByPlaceholder("you@x", { exact: true }).evaluateHandle((el: HTMLInputElement) => el)).asElement() !== null, true);
  const box = await page.getByText("Save", { exact: true }).boundingBox();
  assert.ok(box && box.width > 10 && box.height > 10);
  assert.equal(await page.locator("#hidden").isVisible(), false);
  assert.equal(await page.locator("#nope").isVisible(), false);
  assert.equal(await page.getByTestId("save").isVisible(), true);
  assert.equal(await page.locator("input[name=agree]").isChecked(), false);
  assert.equal(await page.locator("form").locator("label").locator("input").count(), 6, "chained locators scope each other");
  assert.equal(await page.locator("#nope").count(), 0);
});

test("strict mode: two matches are refused at once, none is waited for; waitFor waits for a late element and names its state on a timeout", async () => {
  await page.setContent(FORM);
  await assert.rejects(page.locator("button").getAttribute("id"), (e: Error) => first(e) === "locator.getAttribute: Error: strict mode violation: locator('button') resolved to 4 elements: <button>, <button id=\"hidden\">, <button id=\"off\">");
  // Five seconds, of which a refusal takes none: on a busy machine the first look alone outlasted a short limit, and the timeout came in its place.
  await assert.rejects(page.locator("button").click({ timeout: 5_000 }), /locator\.click: Error: strict mode violation: locator\('button'\) resolved to 4 elements/);
  await assert.rejects(page.locator("#nope").textContent({ timeout: 200 }), (e: Error) => e instanceof TimeoutError && first(e) === "locator.textContent: Timeout 200ms exceeded." && e.message.includes("waiting for locator('#nope')"));
  // A fresh window: document.open() keeps the timers of the content before, whose 400 ms would reveal the button early.
  await page.goto("/second");
  // Timed from before the page is set: its 400 ms run from then, and a slow machine's way back from setContent took a part of them.
  const started = Date.now();
  await page.setContent(FORM);
  await page.locator("#late").waitFor();
  assert.ok(Date.now() - started >= 300, "the button appears after 400 ms");
  await page.locator("#nope").waitFor({ state: "detached" });
  await page.locator("#hidden").waitFor({ state: "hidden" });
  await page.locator("#hidden").waitFor({ state: "attached" });
  await assert.rejects(page.locator("#hidden").waitFor({ timeout: 200 }), (e: Error) => e instanceof TimeoutError && first(e) === "locator.waitFor: Timeout 200ms exceeded." && e.message.includes("waiting for locator('#hidden') to be visible"));
  await assert.rejects(page.locator("button").waitFor({ timeout: 5_000 }), /strict mode violation/);
});

test("frameLocator enters an iframe, of the page's own origin or of another site", async () => {
  // On a page of the site: Chrome gives a frame of another site a process of its own only under a document that has a site.
  await page.goto("/");
  await page.setContent(`<iframe id="same" srcdoc="<button onclick=&quot;document.title='paid'&quot;>Pay now</button>"></iframe><iframe id="other" src="http://localhost:${new URL(site.url).port}/second"></iframe>`);
  await page.locator("#other").waitFor();
  await page.waitForLoadState("networkidle");
  assert.equal(await page.frameLocator("#same").getByRole("button", { name: "Pay now", exact: true }).count(), 1);
  await page.frameLocator("#same").getByRole("button", { name: "Pay now", exact: true }).click();
  assert.equal(await page.frameLocator("#same").locator("body").evaluate(() => document.title), "paid", "a click inside an iframe passes the interceptor's check in the frame's own coordinates");
  assert.equal(await page.frameLocator("#same").locator("body").evaluate((el: Element) => el.textContent), "Pay now");
  // A frame in another process is entered like any other (P11's upgrade path, taken).
  assert.equal(await page.frameLocator("#other").locator("p").count(), 1);
  assert.equal(page.frames().some((f) => f.url() === `http://localhost:${new URL(site.url).port}/second`), true, "the frame is one of the page's");
  assert.equal(await page.frameLocator("#nope").locator("p").count(), 0);
  await assert.rejects(page.frameLocator("iframe").locator("body").count(), /strict mode violation: locator\('iframe'\) resolved to 2 elements/);
});

test("a frame of another site takes a click, a fill and a key: the mouse and the keyboard go where the frame is", async () => {
  const port = new URL(site.url).port;
  // The page is on 127.0.0.1 and the frame on localhost: two sites, so two processes. Off the corner, so a point of the top viewport is none of the frame's.
  await page.goto("/");
  await page.setContent(`<iframe id="other" src="http://localhost:${port}/form" style="margin:40px;border:5px solid black;width:400px;height:200px"></iframe>`);
  const frame = page.frameLocator("#other");
  await frame.locator("#q").click();
  assert.equal(await frame.locator("body").evaluate(() => document.activeElement?.id), "q", "the click focused the field in the frame");
  await frame.locator("#q").fill("tea");
  assert.equal(await frame.locator("#q").evaluate((el: HTMLInputElement) => el.value), "tea");
  await frame.locator("#q").press("Enter");
  assert.equal(await frame.locator("body").evaluate(() => document.title), "submitted tea", "Enter went to the frame's form");
  // The page itself still takes input after the frame did.
  await page.setContent(`<button id="b" onclick="document.title = 'top'">B</button><iframe id="other" src="http://localhost:${port}/form"></iframe>`);
  await page.frameLocator("#other").locator("#q").click();
  await page.locator("#b").click();
  assert.equal(await page.title(), "top");
  // To any depth: a frame of this site inside the frame of the other one (a payment provider's own inner frame).
  await page.setContent(`<iframe id="other" src="http://localhost:${port}/nest?src=${encodeURIComponent(`${site.url}/form`)}" style="margin:40px;border:5px solid black;width:500px;height:300px"></iframe>`);
  const inner = page.frameLocator("#other").frameLocator("#in");
  await inner.locator("#q").fill("mint");
  await inner.locator("#q").press("Enter");
  assert.equal(await inner.locator("body").evaluate(() => document.title), "submitted mint");
});

test("the first click into a frame of another site lands every time: one the browser gave to the page around a frame that had only just come is made again, and is no input that is held", async () => {
  const port = new URL(site.url).port;
  // A frame of another site is another process, and the browser sends a pointer there once that process has said where the frame is.
  // In a tab that had only just opened, about one first click in thirteen came sooner on an idle machine, went to the frame's
  // element in the page around it, and was reported as an input that is held.
  for (let i = 1; i <= 40; i++) {
    const fresh = await browser.newPage({ baseURL: site.url });
    try {
      await fresh.goto("/");
      await fresh.setContent(`<iframe id="other" src="http://localhost:${port}/form" style="margin:40px;border:5px solid black;width:400px;height:200px"></iframe>`);
      const frame = fresh.frameLocator("#other");
      await frame.locator("#q").click();
      assert.equal(await frame.locator("body").evaluate(() => document.activeElement?.id), "q", `click ${i} focused the field in the frame`);
    } finally {
      await fresh.close();
    }
  }
});

test("the actions: click, fill on every kind of input, clear, press, check and uncheck, selectOption, setInputFiles; the submitted form", async () => {
  await page.setContent(FORM);
  const dir = await mkdtemp(join(tmpdir(), "omniqa-upload-"));
  await writeFile(join(dir, "avatar.png"), "png");
  after(() => rm(dir, { recursive: true, force: true }));
  await page.getByLabel("Name", { exact: true }).fill("Alice");
  assert.equal(await page.locator("#out").textContent(), isFirefox ? "beforeinput e" : "beforeinput Alice", "a controlled input sees the typed value: the whole text as an input method's commit on Chrome, key by key on Firefox");
  await page.getByLabel("Email", { exact: true }).fill("a@b.c");
  await page.getByLabel("Age", { exact: true }).fill("42");
  await page.getByLabel("Born", { exact: true }).fill("2026-11-05");
  await page.getByLabel("Bio", { exact: true }).fill("new");
  assert.deepEqual(await page.getByLabel("Country", { exact: true }).selectOption({ label: "Germany" }), ["de"]);
  await page.getByLabel("Agree", { exact: true }).check();
  assert.equal(await page.locator("input[name=agree]").isChecked(), true);
  await page.getByLabel("Agree", { exact: true }).check();
  await page.getByLabel("Avatar", { exact: true }).setInputFiles(join(dir, "avatar.png"));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  assert.equal(await page.title(), "submitted name=Alice&email=a@b.c&age=42&born=2026-11-05&bio=new&country=de&agree=on&avatar=avatar.png");
  await page.getByLabel("Agree", { exact: true }).uncheck();
  assert.equal(await page.locator("input[name=agree]").isChecked(), false);
  await page.getByLabel("Name", { exact: true }).clear();
  await page.getByLabel("Name", { exact: true }).press("Enter");
  assert.match(await page.title(), /^submitted name=&email=a@b\.c/);
  await assert.rejects(page.getByLabel("Age", { exact: true }).fill("x"), /Cannot type text into input\[type=number\]/);
  await assert.rejects(page.getByLabel("Country", { exact: true }).selectOption({ label: "Nowhere" }, { timeout: 300 }), (e: Error) => e instanceof TimeoutError && e.message.includes("did not find some options"));
});

test("a hidden or disabled element is waited for with Playwright's cadence and the timeout's call log names the state and the attempts", async () => {
  await page.setContent(FORM);
  await assert.rejects(page.locator("#hidden").click({ timeout: 300 }), (e: Error) => e instanceof TimeoutError && first(e) === "locator.click: Timeout 300ms exceeded." && e.message.includes("- element is not visible") && e.message.includes("- attempting click action") && e.message.includes("- retrying click action") && e.message.includes("- waiting for element to be visible, enabled and stable"));
  await assert.rejects(page.locator("#off").click({ timeout: 300 }), (e: Error) => e instanceof TimeoutError && e.message.includes("- element is not enabled"));
  await assert.rejects(page.locator("#nope").click({ timeout: 300 }), (e: Error) => e instanceof TimeoutError && e.message === "locator.click: Timeout 300ms exceeded.\nCall log:\n  - waiting for locator('#nope')\n");
  await assert.rejects(page.locator("#off").fill("x", { timeout: 300 }), (e: Error) => e.message.includes("- element is not enabled") && e.message.includes("- waiting for element to be visible, enabled and editable"));
  await page.setContent('<input id="ro" readonly value="r">');
  await assert.rejects(page.locator("#ro").fill("x", { timeout: 300 }), (e: Error) => e.message.includes("- element is not editable"));
  // Playwright's schedule: a retry after 0, 20, 100, 100, then 500 ms; a late element is found by the fourth or fifth attempt.
  await page.goto("/second");
  // Not sooner than the page's 400 ms, which run from before it is set; not later than the schedule allows once it is there.
  const set = Date.now();
  await page.setContent(FORM);
  const started = Date.now();
  await page.locator("#late").click();
  assert.ok(Date.now() - set >= 300 && Date.now() - started < 1_500, `clicked ${Date.now() - set} ms after the page was set, ${Date.now() - started} ms after it was there`);
});

test("a beforeunload dialog is accepted after a click, so the navigation goes on", async () => {
  await page.goto("/beforeunload");
  await page.locator("#b").click();
  await page.goto("/second");
  assert.equal(await page.title(), "Second");
});

test("ariaSnapshot answers Playwright's first line: the role and the accessible name the vendored functions compute, the name quoted as JSON", async () => {
  await page.setContent(`<nav><a href="/p"><span class="avatar"><svg viewBox="0 0 20 20" width="20" height="20"><text x="10" y="10">s</text></svg></span> <span>someone</span> <span>Go to profile</span></a></nav><button>Say "hi"</button><div id="plain">text</div>`);
  assert.equal(await page.locator("a").ariaSnapshot(), '- link "someone Go to profile"', "svg text is not part of the name, as Playwright computes it");
  assert.equal(await page.locator("button").ariaSnapshot(), '- button "Say \\"hi\\""');
  assert.equal(await page.locator("nav").ariaSnapshot(), "- navigation");
  assert.equal(await page.locator("#plain").ariaSnapshot(), "", "an element without a role has no line of its own (Playwright renders its children)");
  await assert.rejects(page.locator("#nope").ariaSnapshot({ timeout: 200 }), (e: Error) => e instanceof TimeoutError && first(e) === "locator.ariaSnapshot: Timeout 200ms exceeded.");
});

test("a click under an overlay is refused with Playwright's line, nothing is clicked, and it goes through once the overlay leaves", async () => {
  await page.goto("/overlay");
  await assert.rejects(page.locator("#b").click({ timeout: 500 }), (e: Error) => e instanceof TimeoutError && first(e) === "locator.click: Timeout 500ms exceeded." && e.message.includes('\n  - <p>We use cookies</p> from <div id="banner">…</div> subtree intercepts pointer events\n') && e.message.includes("- scrolling into view if needed") && e.message.includes("- done scrolling") && e.message.includes("- retrying click action"));
  assert.equal(await page.title(), "Overlay", "nothing was clicked");
  await page.goto("/overlay?gone=300");
  await page.locator("#b").click();
  assert.equal(await page.title(), "clicked");
});

test("`before` runs once the element takes the action and before the page hears of it, again on every attempt, and nothing acts once the time ran out under it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-before-"));
  await writeFile(join(dir, "photo.png"), "png");
  after(() => rm(dir, { recursive: true, force: true }));
  await page.goto("/second");
  await page.setContent(`<button id="go">Go</button><input id="name"><select id="size"><option>S</option><option>M</option></select><input type="checkbox" id="gift" checked><input type="file" id="photo">
<script>window.heard = []; for (const type of ["mousedown", "keydown", "input", "change"]) addEventListener(type, () => window.heard.push(type), true);</script>`);
  const heard = () => page.evaluate(() => (window as unknown as { heard: string[] }).heard);
  type Options = { timeout?: number; before: () => Promise<unknown> };
  for (const [id, shut, act] of [
    ["go", true, (o: Options) => page.locator("#go").click(o)],
    ["name", true, (o: Options) => page.locator("#name").fill("Ann", o)],
    ["size", true, (o: Options) => page.locator("#size").selectOption("M", o)],
    ["gift", true, (o: Options) => page.locator("#gift").uncheck(o)],
    // A key and a file wait for no state of their element, only for the element.
    ["name", false, (o: Options) => page.locator("#name").press("a", o)],
    ["photo", false, (o: Options) => page.locator("#photo").setInputFiles(join(dir, "photo.png"), o)],
  ] as const) {
    // Disabled for a while, as the field of a chat is until the assistant has said hello.
    await page.evaluate(([name, disabled]: [string, boolean]) => {
      const control = document.getElementById(name) as HTMLInputElement;
      control.disabled = disabled;
      setTimeout(() => { control.disabled = false; }, 300);
      (window as unknown as { heard: string[] }).heard = [];
    }, [id, shut]);
    const seen: unknown[] = [];
    await act({ before: async () => seen.push([await page.locator(`#${id}`).evaluate((el: HTMLInputElement) => el.disabled), await heard()]) });
    assert.deepEqual(seen, [[false, []]], `${id}: called once, on an enabled element, before any event`);
    assert.notDeepEqual(await heard(), [], `${id}: the action was made after it`);
  }
  // A covered element is tried again, and so is the call: the last one is the one the click followed.
  await page.goto("/overlay");
  let calls = 0;
  await page.locator("#b").click({ before: async () => ++calls === 2 && page.evaluate(() => document.getElementById("banner")?.remove()) });
  assert.deepEqual([calls, await page.title()], [2, "clicked"]);
  // The time runs out while the caller is still at it.
  await page.setContent('<select id="size"><option>S</option><option>M</option></select>');
  const waiting: (() => void)[] = [];
  await assert.rejects(page.locator("#size").selectOption("M", { timeout: 500, before: () => new Promise<void>((resolve) => waiting.push(resolve)) }), (e: Error) => e instanceof TimeoutError && first(e) === "locator.selectOption: Timeout 500ms exceeded.");
  for (const goOn of waiting) goOn();
  await page.waitForTimeout(500);
  assert.equal(await page.locator("#size").evaluate((el: HTMLSelectElement) => el.value), "S", "nothing was chosen after the timeout");
});

/** An item of a list with a button that writes down which one it is. */
const openItem = (is: string): string => `<li><button data-is="${is}" onclick="document.title = this.dataset.is">Open</button></li>`;

test("`before` is given the very element the action is about to be done on: one that moves meanwhile stays the one, and where the page has put another in its place that one is found and given", async () => {
  await page.goto("/second");
  await page.setContent(`<ul>${openItem("one")}</ul>`);
  const given: unknown[] = [];
  /** Clicks the first button, where `then` is what the page does to its list between the first call and the click. */
  const clickFirst = async (then: () => Promise<unknown>) => {
    given.length = 0;
    await page.locator("li:first-child button").click({ before: async (element) => given.push(await element.evaluate((el: HTMLElement) => el.dataset.is)) === 1 && then() });
    return [...given, await page.title()];
  };
  assert.deepEqual(await clickFirst(() => page.evaluate((html: string) => document.querySelector("ul")?.insertAdjacentHTML("afterbegin", html), openItem("two"))), ["one", "one"]);
  assert.deepEqual(await clickFirst(() => page.evaluate((html: string) => void ((document.querySelector("ul") as HTMLElement).innerHTML = html), openItem("three"))), ["two", "three", "three"]);
});

test("an element the page replaces while its caller's `before` runs is not the one acted on, whichever the action: the one in its place is found and given, and nothing goes to another field", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-replaced-"));
  await writeFile(join(dir, "photo.png"), "png");
  after(() => rm(dir, { recursive: true, force: true }));
  await page.goto("/second");
  type Options = { before: () => Promise<unknown> };
  const control = page.locator("li > *");
  for (const [what, html, act, then] of [
    ["fill", "<input>", (o: Options) => control.fill("7", o), "7"],
    ["selectOption", "<select><option>S</option><option>M</option></select>", (o: Options) => control.selectOption("M", o), "M"],
    ["setInputFiles", '<input type="file">', (o: Options) => control.setInputFiles(join(dir, "photo.png"), o), "photo.png"],
    ["press", "<input>", (o: Options) => control.press("7", o), "7"],
    ["uncheck", '<input type="checkbox" checked>', (o: Options) => control.uncheck(o), "off"],
    ["click", `<button onclick="this.value = 'clicked'">Go</button>`, (o: Options) => control.click(o), "clicked"],
  ] as const) {
    await page.setContent(`<input id="search" autofocus><ul><li>${html}</li></ul>`);
    await page.locator("#search").evaluate((el: HTMLElement) => el.focus());
    let calls = 0;
    await act({ before: async () => ++calls === 1 && page.evaluate((again: string) => void ((document.querySelector("li") as HTMLElement).innerHTML = again), html) });
    const state = await page.evaluate(() => {
      const el = document.querySelector("li > *") as HTMLInputElement;
      return [el.type === "file" ? el.files?.[0]?.name : el.type === "checkbox" ? (el.checked ? "on" : "off") : el.value, (document.getElementById("search") as HTMLInputElement).value];
    });
    assert.deepEqual([calls, ...state], [2, then, ""], what);
  }
});

test("the call log of an action nobody asked anything before is Playwright's, line by line", async () => {
  await page.goto("/overlay");
  const message = await page.locator("#b").click({ timeout: 1_000 }).then(() => "clicked", (err: Error) => err.message);
  // Each line once: how often a second fits the attempts is the machine's.
  assert.deepEqual([...new Set(message.split("\n"))], [
    "locator.click: Timeout 1000ms exceeded.",
    "Call log:",
    "  - waiting for locator('#b')",
    "  - attempting click action",
    "  - waiting for element to be visible, enabled and stable",
    "  - element is visible, enabled and stable",
    "  - scrolling into view if needed",
    "  - done scrolling",
    '  - <p>We use cookies</p> from <div id="banner">…</div> subtree intercepts pointer events',
    "  - retrying click action",
    "",
  ]);
});

test("a moving element is waited for until it is stable; one that never settles names the state", async () => {
  await page.goto("/moving");
  await page.locator("#m").click();
  assert.match(await page.title(), /^clicked at (29\d|30\d)$/, "clicked where the transition ended");
  await page.goto("/moving?ms=5000");
  await assert.rejects(page.locator("#m").click({ timeout: 400 }), (e: Error) => e instanceof TimeoutError && e.message.includes("- element is not stable"));
});

test("an element under a sticky header is scrolled out from under it by the alternating alignments", async () => {
  await page.goto("/sticky");
  assert.equal(await page.evaluate(() => scrollY), 960);
  await page.locator("#t").click();
  assert.equal(await page.title(), "tapped");
  assert.notEqual(await page.evaluate(() => scrollY), 960, "the second attempt's scrollIntoView moved the page");
});

test("a click that navigates returns once the new document committed, so does Enter in a form; a click that does not navigate returns at once", async () => {
  await page.goto("/navclick");
  await page.locator("#go").click();
  assert.equal(page.url(), `${site.url}/second`, "the click waited for the navigation it requested to commit");
  await page.goto("/login");
  await page.locator("input[name=u]").fill("x");
  await page.locator("input[name=u]").press("Enter");
  assert.equal(page.url(), `${site.url}/`, "Enter submitted the form; the press waited for the redirect's end to commit");
  await page.goto("/form");
  const started = Date.now();
  await page.locator("#q").press("Enter");
  assert.ok(Date.now() - started < 1_000, "no navigation requested, nothing to wait for");
});

test("a key whose document takes longer than the press's own time: the timeout's call log says the key was being pressed, as a click's does", async () => {
  // The browser may hold the key's own answer until that document is there: without the line, nothing told a press that was made from one that was not.
  await page.setContent(`<form action="${site.url}/slow?ms=1500" method="post"><input id="q" name="q"></form>`);
  await assert.rejects(page.locator("#q").press("Enter", { timeout: 500 }), (e: Error) => e instanceof TimeoutError && first(e) === "locator.press: Timeout 500ms exceeded." && e.message.includes("- attempting press action\n  - performing press action\n"));
  await page.goto("/second");
});

test("a click whose navigation is answered 204 No Content returns at once and is sent once: no document comes of it, and nothing failed", async () => {
  await page.goto("/saves");
  const sent = () => site.requests.filter((path) => path === "/nocontent").length;
  const before = sent();
  for (const [selector, n] of [["#save", 1], ["#quiet", 2]] as const) {
    const started = Date.now();
    await page.locator(selector).click({ timeout: 5_000 });
    assert.ok(Date.now() - started < 2_000, `${selector} took ${Date.now() - started} ms`);
    assert.equal(sent(), before + n, `${selector} was sent once`);
    assert.equal(await page.title(), "Saves", "the page stayed");
  }
  // Asked for as a page, it is no page: the navigation ends, with the browser's own word for it.
  const started = Date.now();
  await assert.rejects(page.goto("/nocontent", { timeout: 5_000 }), (err: Error) => /^page\.goto: (net::ERR_ABORTED|NS_BINDING_ABORTED|Navigation aborted)/.test(first(err) ?? "") && !/Timeout/.test(err.message));
  assert.ok(Date.now() - started < 2_000, `goto took ${Date.now() - started} ms`);
});

test("a query of every match is asked again when the page navigates under it: count and the texts answer for the next document, as a single element's wait does", async () => {
  // What a replay does while a page redirects: it counts a recorded element's matches until there is one.
  for (let round = 0; round < 3; round++) {
    await page.goto("/bounce?n=12");
    const deadline = Date.now() + 10_000;
    let counted = 0;
    while (Date.now() < deadline && (counted = await page.locator("#end").count()) !== 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(counted, 1, `round ${round}: the element of the page it ends on`);
    assert.deepEqual([await page.locator(".row").allInnerTexts(), await page.locator(".row").allTextContents()], [["a", "b"], ["a", "b"]]);
  }
});

test("a click on a mailto link returns at once: the navigation Chrome cancels releases the wait", async () => {
  await page.goto("/mailto");
  const started = Date.now();
  await page.locator("#m").click({ timeout: 5_000 });
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
  assert.equal(await page.title(), "Mail", "the page stayed");
});

test("a click on a link to a data: address returns at once where the browser will not follow it, and waits for the document where it will", async () => {
  // No browser lets a page send its own tab to a data: page. Chrome says so; Firefox starts the navigation and says nothing
  // more, and the click waited for it until its timeout.
  await page.goto("/datalinks");
  const started = Date.now();
  await page.locator("#html").click({ timeout: 5_000 });
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
  assert.equal(await page.title(), "Data links", "the page stayed");
  // An image is the exception Firefox makes: there the click is over once its document is.
  await page.locator("#img").click({ timeout: 5_000 });
  assert.equal(page.url().startsWith("data:image/gif"), isFirefox);
});

test("fill puts a tab and a newline into the field as text, on both browsers: the tab does not move the focus, the newline does not submit a one-line input", async () => {
  // Firefox's fill types key by key: a Tab key moved the focus, and what followed landed in the next field; Enter submitted the form.
  await page.setContent(`<input id="a"><input id="b"><textarea id="t"></textarea><form onsubmit="document.title = 'submitted'; return false"><input id="one"></form>`);
  const value = (id: string) => page.locator(id).evaluate((el: HTMLInputElement) => el.value);
  await page.locator("#a").fill("x\ty");
  assert.deepEqual([await value("#a"), await value("#b")], ["x\ty", ""]);
  await page.locator("#t").fill("first\nsecond");
  assert.equal(await value("#t"), "first\nsecond");
  // A carriage return with its line feed is one line break, in a field and in an editable element alike.
  await page.locator("#t").fill("first\r\nsecond");
  assert.equal(await value("#t"), "first\nsecond");
  await page.locator("#one").fill("a\nb");
  assert.deepEqual([(await value("#one")).replace(/\s/g, ""), await page.title()], ["ab", ""], "the newline is the field's to keep or drop, and submits nothing");
});

test("a count on a frame that is gone says so at once, whatever the timeout is, and one on a page that never stops navigating is given up after a few seconds: a test's own wait is never held by a read that does not come back", async () => {
  // The SDK sets no default timeout on a test's context (0): asked again for as long as that allows, such a read never returned.
  const context = await browser.newContext({ baseURL: site.url });
  context.setDefaultTimeout(0);
  try {
    const own = await context.newPage();
    await own.goto("/embeds");
    const frame = await (await own.locator("#f").elementHandle())!.contentFrame();
    assert.ok(frame !== null);
    await frame.locator("button").waitFor();
    await own.locator("#f").evaluate((el) => el.remove());
    const started = Date.now();
    await assert.rejects(frame.locator("button").count(), /Frame was detached/);
    await assert.rejects(frame.locator("button").isVisible(), /Frame was detached/);
    assert.ok(Date.now() - started < 2_000, `said after ${Date.now() - started} ms`);
    // A page that sends itself on again and again: every count is cut off by the next navigation.
    await own.setContent(`<script>setInterval(() => { location.href = "data:text/html," + Date.now(); }, 5);</script>`).catch(() => undefined);
    const begun = Date.now();
    const answer = await own.locator("button").count().then((n) => `counted ${n}`, (err: Error) => err.message.split("\n")[0]);
    assert.ok(Date.now() - begun < 15_000, `ended after ${Date.now() - begun} ms with ${answer}`);
  } finally {
    await context.close();
  }
});

test("a link to another application (tel:) is not followed: its own click handler runs, the click returns, and the page takes clicks and keys after it as before", async () => {
  // Chrome asks in a prompt of its own, which nobody can answer and which holds the tab's mouse and keyboard for good; Firefox waited for a navigation that never came.
  await page.goto("/external");
  await page.locator("#t").click({ timeout: 5_000 });
  assert.equal(await page.locator("#t").getAttribute("data-clicks"), "1", "the page's own handler saw the click");
  await page.locator("#b").click({ timeout: 5_000 });
  assert.equal(await page.title(), "clicked", "a click after it arrives");
  await page.locator("#i").click({ timeout: 5_000 });
  await page.keyboard.type("ab");
  assert.equal(await page.locator("#i").evaluate((input: HTMLInputElement) => input.value), "ab", "and so do keys");
});

test("a link to another application is not followed in a document no locator has touched, by a key or a bare mouse click; in SVG by xlink:href; where the page stops the click at its window; and in a frame clicked from outside", async () => {
  /** Whether the page still takes a click: a bare mouse click on the button, read without the driver's in-page code. */
  const takesInput = async (): Promise<string> => {
    const [x, y] = await page.evaluate(() => {
      const r = (document.getElementById("b") as HTMLElement).getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    });
    await page.mouse.click(x as number, y as number);
    await page.waitForTimeout(200);
    return page.evaluate(() => document.title);
  };
  // By Enter on the focused link, which is what a press without an element is.
  await page.goto("/external2");
  await page.evaluate(() => (document.getElementById("t") as HTMLElement).focus());
  await page.keyboard.press("Enter");
  assert.equal(await takesInput(), "clicked", "after Enter on the link");
  // By a bare mouse click on it.
  await page.goto("/external2");
  const [x, y] = await page.evaluate(() => {
    const r = (document.getElementById("t") as HTMLElement).getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  });
  await page.mouse.click(x as number, y as number);
  assert.equal(await takesInput(), "clicked", "after a mouse click on the link");
  for (const link of ["#s", "#stop"]) {
    await page.goto("/external2");
    await page.locator(link).click({ timeout: 5_000 });
    assert.equal(await takesInput(), "clicked", `after ${link}`);
  }
  await page.goto("/telframe");
  await page.frameLocator("#f").locator("a").waitFor();
  await page.locator("#f").click({ timeout: 5_000 });
  assert.equal(await takesInput(), "clicked", "after the frame's link, clicked from outside");
});

test("a click none of whose events reach the page is not a click done, and is not made again: it fails at once, saying the page's input is held", { skip: isFirefox && "holding a tab's input is a DevTools command" }, async () => {
  await page.goto("/external");
  const session = (page as unknown as { session: { send(method: string, params: unknown): Promise<unknown> } }).session;
  // What a prompt of the browser's own does to its tab (a script that sends it to another application): its input is ignored.
  await session.send("Input.setIgnoreInputEvents", { ignore: true });
  const started = Date.now();
  try {
    await assert.rejects(page.locator("#b").click({ timeout: 10_000 }), /^Error: locator\.click: the click's events did not reach the page: its input is held \(/);
    assert.ok(Date.now() - started < 3_000, `said after ${Date.now() - started} ms, not at the end of the timeout`);
  } finally {
    await session.send("Input.setIgnoreInputEvents", { ignore: false });
  }
  await page.locator("#b").click({ timeout: 5_000 });
  assert.equal(await page.title(), "clicked");
});

test("a key press that does not reach the page is not a press made: on an element, on whatever has the focus and as the key that empties a field, it fails saying the page's input is held", { skip: isFirefox && "holding a tab's input is a DevTools command" }, async () => {
  await page.goto("/external");
  const session = (page as unknown as { session: { send(method: string, params: unknown): Promise<unknown> } }).session;
  const value = () => page.locator("#i").evaluate((input: HTMLInputElement) => input.value);
  await page.locator("#i").fill("kept");
  // What a prompt of the browser's own does to its tab: reported done, each of these was lost in silence.
  await session.send("Input.setIgnoreInputEvents", { ignore: true });
  try {
    await assert.rejects(page.locator("#i").press("a", { timeout: 10_000 }), /^Error: locator\.press: the key press did not reach the page: its input is held \(/);
    await assert.rejects(page.keyboard.press("a"), /^Error: the key press did not reach the page: its input is held \(/);
    await assert.rejects(page.locator("#i").clear({ timeout: 10_000 }), /^Error: locator\.fill: the key press did not reach the page: its input is held \(/);
    assert.equal(await value(), "kept");
  } finally {
    await session.send("Input.setIgnoreInputEvents", { ignore: false });
  }
  // (The clear that failed left the field's text selected: the key takes its place.)
  await page.locator("#i").press("a");
  assert.equal(await value(), "a", "a press after it arrives");
  // A key for a frame's document is counted there, and is no press lost.
  await page.goto("/embeds");
  await page.frameLocator("#f").locator("button").press("a", { timeout: 5_000 });
  await page.keyboard.press("b");
});

test("a click whose events go where this document's listener does not hear them is one click, done: on a frame, on an element that holds one, on a media element's own controls, and on a page that stops every event at its window", async () => {
  // Taken for a click that never came, each of these was made again every half second until the timeout: nine clicks for one.
  await page.goto("/embeds");
  await page.frameLocator("#f").locator("button").waitFor();
  const counted = async (what: "clicks" | "media") => {
    await page.waitForTimeout(300);
    return page.evaluate((name) => (window as unknown as Record<string, number>)[name], what);
  };
  await page.locator("#f").click({ timeout: 5_000 });
  assert.equal(await counted("clicks"), 1, "the frame's button, once");
  await page.locator("#card").click({ timeout: 5_000 });
  assert.equal(await counted("clicks"), 2, "the button of the frame the card holds, once");
  await page.locator("#tone").click({ timeout: 5_000 });
  assert.ok((await counted("media")) <= 1, "the media element's controls took one click at most");
  await page.goto("/stopper");
  await page.locator("#b").click({ timeout: 5_000 });
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => (window as unknown as { handled: number }).handled), 1, "the page that stops its events handled one click");
});

test("the hit-target interceptor survives setContent in a context whose bundle was already evaluated", async () => {
  await page.goto("/second");
  await page.locator("body").count();
  await page.setContent(`<button id="b" onclick="document.title = 'clicked'">B</button><script>addEventListener('mousemove', () => { const o = document.createElement('div'); o.id = 'o'; o.style.cssText = 'position:fixed;inset:0'; o.onclick = () => { document.title = 'overlay clicked'; }; document.body.append(o); }, { once: true });</script>`);
  await assert.rejects(page.locator("#b").click({ timeout: 500 }), (e: Error) => e instanceof TimeoutError && e.message.includes('- <div id="o"></div> intercepts pointer events'));
  assert.equal(await page.title(), "", "neither the button nor the overlay was clicked");
});

test("nothing is clicked once the caller got the timeout, even when the hit test itself is slow", async () => {
  await page.goto("/slowhit");
  await assert.rejects(page.locator("#b").click({ timeout: 100 }), (e: Error) => e instanceof TimeoutError);
  await page.waitForTimeout(500);
  assert.equal(await page.title(), "Slow hit", "no click after the timeout");
});

test("check and uncheck time out under their own name and budget; a checked radio cannot be unchecked", async () => {
  await page.setContent('<input id="c" type="checkbox" disabled><input id="r" type="radio" checked>');
  await assert.rejects(page.locator("#c").check({ timeout: 400 }), (e: Error) => e instanceof TimeoutError && first(e) === "locator.check: Timeout 400ms exceeded." && e.message.includes("- element is not enabled"));
  await assert.rejects(page.locator("#r").uncheck(), (e: Error) => first(e) === "locator.uncheck: Cannot uncheck radio button. Radio buttons can only be unchecked by selecting another radio button in the same group.");
  assert.equal(await page.locator("#r").isChecked(), true);
});

test("a tick and an untick are judged on the box they were made on, and made only where that one needs it: a page may move an item with its tick, take it away with it, or have put another in its place by then", async () => {
  await page.goto("/second");
  for (const on of [true, false]) {
    /** The boxes `a`, `b` and `c`, the last one alone as the action wants it, on a page that does `answer` to the item of a box that changes. */
    const show = (answer: string) => page.setContent(`<ul>${["a", "b", "c"].map((name) => `<li><input type="checkbox" name="${name}" ${(name === "c") === on ? "checked" : ""}></li>`).join("")}</ul>
<script>document.querySelector("ul").addEventListener("change", ({ target }) => { const item = target.closest("li"); ${answer} });</script>`);
    /** The boxes in order, one that is not as the action wants it with a question mark. */
    const boxes = () => page.evaluate((wanted: boolean) => [...document.querySelectorAll("input")].map((box) => box.name + (box.checked === wanted ? "" : "?")).join(" "), on);
    const what = on ? "check" : "uncheck";
    const [top, named] = [page.locator("li:first-child input"), page.locator("input[name=a]")];
    const refused = (e: Error) => e.message === `locator.${what}: Clicking the checkbox did not change its state`;
    await show("item.parentElement.append(item);");
    await top[what]({ timeout: 5_000 });
    assert.equal(await boxes(), "b? c a", `${what}: moved to the end`);
    await show("target.checked = !target.checked; item.parentElement.append(item);");
    await assert.rejects(top[what]({ timeout: 5_000 }), refused);
    assert.equal(await boxes(), "b? c a?", `${what}: refused, and moved to the end`);
    await show("item.remove();");
    const started = Date.now();
    await named[what]({ timeout: 5_000 });
    assert.equal(await boxes(), "b? c", `${what}: taken away`);
    assert.ok(Date.now() - started < 3_000, `${what}: no wait for a box that is gone`);
    // Drawn anew as the page keeps them: `a` is another element then, and as it was before the click.
    await show("const list = item.parentElement, html = list.innerHTML; list.innerHTML = html;");
    await assert.rejects(named[what]({ timeout: 5_000 }), refused);
    // The page puts `c` in the place of `a` once `a` was found: it is as it should be, and a click would turn it round.
    await show("");
    let calls = 0;
    await top[what]({ timeout: 5_000, before: async () => ++calls === 1 && page.evaluate(() => document.querySelector("li")?.replaceWith(document.querySelector("li:last-child") as Element)) });
    assert.deepEqual([calls, await boxes()], [2, "c b?"], `${what}: another in its place`);
  }
});

test("a radio or checkbox the page hides under its own label is clicked through that label; a link of the label and an overlay still intercept", async () => {
  // Tailwind's sr-only: the input keeps a 1px box where the label's content starts, and the label is what a user clicks.
  const hidden = "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);border-width:0";
  // A card that is the label of the radio inside it, and a card whose empty label lies over it (for=).
  await page.setContent(`<label style="display:flex;min-height:44px;align-items:center;padding:0 16px"><input type="radio" name="kind" style="${hidden}">Salon</label>
<div style="position:relative;padding:12px"><input type="radio" id="cut" name="service" aria-labelledby="t" style="${hidden}"><label for="cut" style="position:absolute;inset:0"></label><b id="t">Haircut</b></div>
<label style="display:block;position:relative"><a href="#terms" style="display:block">Terms</a><input type="checkbox" id="terms" style="position:absolute;left:4px;top:4px;width:1px;height:1px;opacity:0;pointer-events:none"></label>`);
  await page.getByRole("radio", { name: "Salon" }).check();
  assert.equal(await page.getByRole("radio", { name: "Salon" }).isChecked(), true, "the click landed on the label, which checked its radio");
  await page.locator("#cut").click();
  assert.equal(await page.locator("#cut").isChecked(), true, "the label laid over the card checked the radio it is for");
  await assert.rejects(page.locator("#terms").check({ timeout: 500 }), (e: Error) => e instanceof TimeoutError && e.message.includes('- <a href="#terms">Terms</a> intercepts pointer events'));
  assert.equal(await page.locator("#terms").isChecked(), false, "a click on the label's link would follow the link, not check the box");
  await page.setContent(`<label style="display:flex;padding:16px"><input type="radio" id="r" style="${hidden}">Salon</label><div id="o" style="position:fixed;inset:0"></div>`);
  await assert.rejects(page.locator("#r").check({ timeout: 500 }), (e: Error) => e instanceof TimeoutError && e.message.includes('- <div id="o"></div> intercepts pointer events'));
});

test("an element that takes no pointer events itself is clicked where it stands: the click is the element's around it, which takes them; what lies over it still intercepts", async () => {
  // Seen on a switch that gives the option that is selected no pointer events: every point of it is the switch's to the browser,
  // and a click on it waited out its time on "<div …> intercepts pointer events". Here neither item takes pointer events and the
  // switch reads which half was clicked, so that the test sees where the click went.
  const PILL = `<div id="pill" style="display:flex;width:400px" onclick="this.dataset.picked = event.clientX < this.getBoundingClientRect().left + 200 ? 'Female' : 'Male'"><div id="f" style="flex:1;pointer-events:none;cursor:pointer">Female</div><div id="m" style="flex:1;pointer-events:none;cursor:pointer">Male</div></div>`;
  await page.setContent(PILL);
  await page.locator("#m").click({ timeout: 2_000 });
  assert.equal(await page.locator("#pill").getAttribute("data-picked"), "Male");
  await page.locator("#f").click({ timeout: 2_000 });
  assert.equal(await page.locator("#pill").getAttribute("data-picked"), "Female");
  await page.setContent(`${PILL}<div id="o" style="position:fixed;inset:0"></div>`);
  await assert.rejects(page.locator("#m").click({ timeout: 500 }), (e: Error) => e instanceof TimeoutError && e.message.includes('- <div id="o"></div> intercepts pointer events'));
  assert.equal(await page.locator("#pill").getAttribute("data-picked"), null, "nothing was clicked under the layer");
});

test("an overlay in the page over an iframe is named when clicking inside the iframe", async () => {
  await page.setContent('<iframe id="f" srcdoc="<button id=b onclick=&quot;document.title=\'in\'&quot;>In</button>"></iframe><div id="o" style="position:fixed;inset:0"></div>');
  await assert.rejects(page.frameLocator("#f").locator("#b").click({ timeout: 500 }), (e: Error) => e instanceof TimeoutError && e.message.includes('- <div id="o"></div> intercepts pointer events'));
  assert.equal(await page.frameLocator("#f").locator("body").evaluate(() => document.title), "", "the button in the iframe was not clicked");
});

test("an overlay in the page over a frame of another site is named when clicking inside the frame", async () => {
  await page.goto("/");
  await page.setContent(`<iframe id="f" src="http://localhost:${new URL(site.url).port}/form"></iframe><div id="o" style="position:fixed;inset:0"></div>`);
  await assert.rejects(page.frameLocator("#f").locator("#q").click({ timeout: 500 }), (e: Error) => e instanceof TimeoutError && e.message.includes('- <div id="o"></div> intercepts pointer events'));
  assert.equal(await page.frameLocator("#f").locator("body").evaluate(() => document.activeElement?.id ?? ""), "", "the field in the frame was not clicked");
});

// A phone's page with one row wider than the screen. Chrome lays such a page out in a viewport as large as the screen shows of it once
// zoomed out all the way (461 pixels wide here, and the bar at the bottom of that), and shows the screen's part of it: 402 × 681.
const WIDER = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<style>body{margin:0} header{display:flex;width:461px;height:56px} main{height:2000px} nav{position:fixed;left:0;right:0;bottom:0;height:56px;display:flex} nav a{flex:1}</style></head>
<body><header><a href="#home">Home</a><button id="balance" style="margin-left:auto;width:50px;padding:0;overflow:hidden" onclick="document.title += ' balance'">12,500 points</button></header>
<main><button id="mid" onclick="document.title += ' mid'">Middle</button></main>
<nav><a id="orders" href="#orders" onclick="document.title += ' orders'" onmouseenter="document.title += ' over'">Orders</a><a href="#account">Account</a></nav></body></html>`;

test("on a phone whose page is wider than its screen, a click and a hover land on what the screen had to be moved to: the browser takes a pointer's place on the screen, which is not the page's viewport there", { skip: isFirefox && "mobile emulation is Chrome's" }, async () => {
  const phone = await browser.newPage({ ...devices["iPhone 16 Pro"] });
  try {
    await phone.setContent(WIDER);
    const screen = () => phone.evaluate(() => ({ wider: window.innerWidth > window.visualViewport!.width, taller: window.innerHeight > window.visualViewport!.height, at: [window.visualViewport!.offsetLeft, window.visualViewport!.offsetTop] }));
    assert.deepEqual(await screen(), { wider: true, taller: true, at: [0, 0] }, "the page's viewport is larger than the screen");
    await phone.locator("#mid").click({ timeout: 3000 });
    // The bar is below the screen and the balance right of it: the browser moves the screen there, and the pointer goes where the element is on the screen.
    await phone.locator("#orders").click({ timeout: 3000 });
    assert.equal((await screen()).at[1]! > 0, true, "the screen moved down to the bar");
    await phone.locator("#balance").click({ timeout: 3000 });
    assert.equal((await screen()).at[0]! > 0, true, "the screen moved right to the balance");
    assert.equal(await phone.title(), "mid over orders balance");
    await phone.evaluate(() => (document.title = ""));
    await phone.locator("#mid").hover({ timeout: 3000 });
    await phone.locator("#orders").hover({ timeout: 3000 });
    assert.equal(await phone.title(), "over");
  } finally {
    await phone.close();
  }
});
