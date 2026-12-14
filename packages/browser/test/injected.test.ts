import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { injectedSource } from "../src/injected.ts";
import { launch, type LaunchedBrowser } from "../src/launch.ts";
import { ensureChrome, evaluate, openPage, type TestPage } from "./helpers.ts";

let browser: LaunchedBrowser;
let page: TestPage;
before(async () => {
  ensureChrome();
  browser = await launch();
  page = await openPage(browser.connection);
  await page.navigate(`data:text/html,${encodeURIComponent('<style>.new::before { content: "New " } .q::after { content: attr(data-x) }</style><button id="add">Add to cart</button><button class="new">Buy</button><label>Email <input id="email"></label><span class="q" data-x="Q">Ask</span><p id="hidden" style="display:none">gone</p><div role="button" aria-label="Menu">≡</div><input type="checkbox" id="cb" checked><button id="off" disabled>Off</button><h2 id="h">Head</h2><button id="toggle" aria-pressed="true">T</button><button id="exp" aria-expanded="false">E</button><select id="sel"><option selected>One</option></select><input id="ro" readonly><span id="desc" aria-describedby="d">x</span><p id="d">The description</p><style>.hex::before { content: "a\\201C b" } .cnt::before { content: counter(x) } .alt::before { content: "x" / "alt" }</style><span class="hex" id="hex"></span><span class="cnt" id="cnt"></span><span class="alt" id="alt"></span>')}`);
  await evaluate(page, `window.__pw = ${injectedSource()}; typeof window.__pw.getAriaRole`);
});
after(async () => browser.close());

test("the bundle evaluates in a page and answers roles, accessible names and hiddenness as Playwright does", async () => {
  assert.equal(await evaluate(page, '__pw.getAriaRole(document.querySelector("#add"))'), "button");
  assert.equal(await evaluate(page, '__pw.getAriaRole(document.querySelector("#email"))'), "textbox");
  assert.equal(await evaluate(page, '__pw.getElementAccessibleNameText(document.querySelector("#email"), false)'), "Email");
  assert.equal(await evaluate(page, '__pw.getElementAccessibleNameText(document.querySelector("[role=button]"), false)'), "Menu");
  assert.equal(await evaluate(page, '__pw.isElementHiddenForAria(document.querySelector("#hidden"))'), true);
  assert.equal(await evaluate(page, '__pw.isElementHiddenForAria(document.querySelector("#add"))'), false);
});

test("CSS content reaches the name through OmniQA's tokenizer: a string before, an attr() after", async () => {
  assert.equal(await evaluate(page, '__pw.getElementAccessibleNameText(document.querySelector(".new"), false)'), "New Buy");
  assert.equal(await evaluate(page, '__pw.getCSSContent(document.querySelector(".q"), "::after")'), "Q");
});

test("queryRole finds by role and exact name, the way getByRole({ exact: true }) did", async () => {
  assert.deepEqual(await evaluate(page, '__pw.queryRole(document, { role: "button", name: "Add to cart", nameExact: true }, true).map((e) => e.id)'), ["add"]);
  assert.equal(await evaluate(page, '__pw.queryRole(document, { role: "button", name: "add to cart", nameExact: true }, true).length'), 0);
  assert.equal(await evaluate(page, '__pw.queryRole(document, { role: "button" }, true).length'), 6);
  assert.equal(await evaluate(page, '__pw.queryRole(document, { role: "paragraph", includeHidden: true }, true).length'), 2);
});

test("the state getters, visibility and the description answer, between beginAriaCaches and endAriaCaches as Playwright calls them", async () => {
  await evaluate(page, "__pw.beginAriaCaches()");
  assert.equal(await evaluate(page, '__pw.getAriaChecked(document.querySelector("#cb"))'), true);
  assert.equal(await evaluate(page, '__pw.getAriaDisabled(document.querySelector("#off"))'), true);
  assert.equal(await evaluate(page, '__pw.getAriaDisabled(document.querySelector("#add"))'), false);
  assert.equal(await evaluate(page, '__pw.getAriaLevel(document.querySelector("#h"))'), 2);
  assert.equal(await evaluate(page, '__pw.getAriaPressed(document.querySelector("#toggle"))'), true);
  assert.equal(await evaluate(page, '__pw.getAriaExpanded(document.querySelector("#exp"))'), false);
  assert.equal(await evaluate(page, '__pw.getAriaSelected(document.querySelector("#sel option"))'), true);
  assert.equal(await evaluate(page, '__pw.getReadonly(document.querySelector("#ro"))'), true);
  assert.equal(await evaluate(page, '__pw.receivesPointerEvents(document.querySelector("#add"))'), true);
  assert.equal(await evaluate(page, '__pw.isElementVisible(document.querySelector("#hidden"))'), false);
  assert.equal(await evaluate(page, '__pw.isElementVisible(document.querySelector("#add"))'), true);
  assert.match(String(await evaluate(page, 'JSON.stringify(__pw.getElementAccessibleDescription(document.querySelector("#desc"), false))')), /The description/);
  await evaluate(page, "__pw.endAriaCaches()");
});

test("the content tokenizer's edges: a hex escape, an alternative after the slash, a counter that is not plain text", async () => {
  assert.equal(await evaluate(page, '__pw.getCSSContent(document.querySelector("#hex"), "::before")'), "a\u201Cb");
  assert.equal(await evaluate(page, '__pw.getCSSContent(document.querySelector("#alt"), "::before")'), "alt");
  assert.equal(await evaluate(page, '__pw.getCSSContent(document.querySelector("#cnt"), "::before")'), undefined);
});

test("text and labels", async () => {
  assert.deepEqual(await evaluate(page, '(() => { const cache = new Map(); return __pw.getElementLabels(cache, document.querySelector("#email")).map((t) => t.normalized); })()'), ["Email"]);
  assert.equal(await evaluate(page, '__pw.elementText(new Map(), document.querySelector("#add")).normalized'), "Add to cart");
  assert.equal(await evaluate(page, '__pw.elementMatchesText(new Map(), document.querySelector("#add"), (t) => t.normalized.includes("cart"))'), "self");
  assert.equal(await evaluate(page, '__pw.elementMatchesText(new Map(), document.querySelector("#add"), (t) => t.normalized.includes("nope"))'), "none");
});

const QUERY_FIXTURE = `<main>
  <label for="email">Email</label><input id="email" placeholder="you@x">
  <input type="password" id="pw">
  <input id="hid" style="display:none">
  <button id="add" data-testid="add">Add to cart</button>
  <button id="add2" disabled>Add to cart</button>
  <p id="p"><span id="span">Add</span> to <b>cart</b> now</p>
  <div class="Error-box" id="err">Wrong password</div>
  <div class="invalid" id="inv" style="visibility:hidden">bad</div>
  <x-host id="host"></x-host>
  <iframe id="fr" srcdoc="<button>Pay now</button>"></iframe>
  <select id="sel"><option>One</option><option>Two</option></select>
  <input type="checkbox" id="cb"> <label id="agree"><input type="checkbox" id="cb2"> Agree</label>
  <input type="date" id="date">
  <textarea id="ta">hello</textarea>
  <input id="ro" readonly>
  <div id="ce" contenteditable="true">edit</div>
</main>
<script>document.querySelector('#host').attachShadow({mode:'open'}).innerHTML='<div><button id="inner">Inner</button></div>'</script>`;

/** Ids (or tag names) of `__pw.query(root, steps)`. */
const ids = (steps: unknown, root = "document") => evaluate(page, `__pw.query(${root}, ${JSON.stringify(steps)}).map((e) => e.id || e.tagName.toLowerCase())`);

test("query: css with :visible, comma lists and shadow-piercing descendant chunks", async () => {
  await page.navigate(`data:text/html,${encodeURIComponent(QUERY_FIXTURE)}`);
  await evaluate(page, `window.__pw = ${injectedSource()}; 0`);
  assert.deepEqual(await ids([{ kind: "css", selector: "input:visible" }]), ["email", "pw", "cb", "cb2", "date", "ro"]);
  assert.deepEqual(await ids([{ kind: "css", selector: '[class*="error" i]:visible, [class*="invalid" i]:visible' }]), ["err"]);
  assert.deepEqual(await ids([{ kind: "css", selector: "x-host div > button" }]), ["inner"], "a space descends into the shadow root");
  assert.deepEqual(await ids([{ kind: "css", selector: "x-host > div" }]), [], "a child combinator does not");
  assert.deepEqual(await ids([{ kind: "css", selector: "body > main:nth-child(1) > x-host:nth-child(10) div:nth-child(1) > button:nth-child(1)" }]), ["inner"], "the recorded path");
  assert.deepEqual(await ids([{ kind: "css", selector: "button, #add" }]), ["add", "add2", "inner"], "no duplicates, light tree first, shadow roots pierced");
  assert.deepEqual(await ids([{ kind: "css", selector: "button" }], 'document.querySelector("main")'), ["add", "add2", "inner"], "an element root");
  assert.deepEqual(await ids([{ kind: "css", selector: "button" }, { kind: "nth", index: 1 }]), ["add2"]);
  assert.deepEqual(await ids([{ kind: "css", selector: "button" }, { kind: "nth", index: 5 }]), []);
});

test("query: role, label, placeholder, test id and text, exact and lax, a regexp carried as source and flags", async () => {
  assert.deepEqual(await ids([{ kind: "role", role: "button", name: "Add to cart", exact: true }]), ["add", "add2"]);
  assert.deepEqual(await ids([{ kind: "role", role: "button", name: "add to", exact: false }]), ["add", "add2"]);
  assert.deepEqual(await ids([{ kind: "role", role: "button", name: { source: "^Add", flags: "" } }]), ["add", "add2"]);
  assert.deepEqual(await ids([{ kind: "role", role: "button", name: "Pay now", exact: true }]), [], "an iframe is not entered");
  assert.deepEqual(await ids([{ kind: "label", text: "Email", exact: true }]), ["email"]);
  assert.deepEqual(await ids([{ kind: "label", text: "agr", exact: false }]), ["cb2"]);
  assert.deepEqual(await ids([{ kind: "placeholder", text: "you@x", exact: true }]), ["email"]);
  assert.deepEqual(await ids([{ kind: "placeholder", text: "YOU", exact: false }]), ["email"]);
  assert.deepEqual(await ids([{ kind: "placeholder", text: "you", exact: true }]), []);
  assert.deepEqual(await ids([{ kind: "testid", attribute: "data-testid", value: "add" }]), ["add"]);
  assert.deepEqual(await ids([{ kind: "text", text: "Add to cart", exact: true }]), ["add", "add2"]);
  assert.deepEqual(await ids([{ kind: "text", text: "add to cart", exact: false }]), ["add", "add2", "p"], "lax: the paragraph holds it, no child alone does");
  assert.deepEqual(await ids([{ kind: "text", text: "Add", exact: true }]), ["span"]);
  assert.deepEqual(await ids([{ kind: "text", text: { source: "cart$", flags: "i" } }]), ["add", "add2", "b"]);
});

test("element states, fill, select, focus and checked answer as Playwright's injected script does", async () => {
  const state = (id: string, s: string) => evaluate(page, `__pw.elementState(document.querySelector("#${id}"), "${s}")`);
  assert.equal(await state("hid", "visible"), false);
  assert.equal(await state("add", "visible"), true);
  assert.equal(await state("add2", "enabled"), false);
  assert.equal(await state("add", "enabled"), true);
  assert.equal(await state("ro", "editable"), false);
  assert.equal(await state("email", "editable"), true);
  assert.equal(await state("sel", "editable"), true);
  assert.equal(await state("cb", "checked"), false);
  await evaluate(page, 'document.querySelector("#cb").checked = true');
  assert.equal(await state("cb", "checked"), true);
  await evaluate(page, 'document.querySelector("#cb2").checked = true');
  assert.equal(await state("agree", "checked"), true, "a label stands for its control");
  assert.equal(await evaluate(page, '__pw.fill(document.querySelector("#email"), "a@b")'), "needsinput");
  assert.equal(await evaluate(page, "document.activeElement.id"), "email");
  assert.equal(await evaluate(page, '__pw.fill(document.querySelector("#date"), "2026-11-05")'), "done");
  assert.equal(await evaluate(page, 'document.querySelector("#date").value'), "2026-11-05");
  await assert.rejects(evaluate(page, '__pw.fill(document.querySelector("#sel"), "x")'), /Element is not an <input>, <textarea> or \[contenteditable\] element/);
  await assert.rejects(evaluate(page, '__pw.fill(document.querySelector("#cb"), "x")'), /Input of type "checkbox" cannot be filled/);
  assert.equal(await evaluate(page, '__pw.fill(document.querySelector("#ce"), "x")'), "needsinput");
  assert.deepEqual(await evaluate(page, '__pw.selectOptions(document.querySelector("#sel"), [{ label: "Two" }])'), ["Two"]);
  assert.equal(await evaluate(page, 'document.querySelector("#sel").value'), "Two");
  assert.equal(await evaluate(page, '__pw.selectOptions(document.querySelector("#sel"), [{ label: "Nope" }])'), "error:optionsnotfound");
  assert.equal(await evaluate(page, '__pw.focusNode(document.querySelector("#ta"), true)'), "done");
  assert.equal(await evaluate(page, "document.activeElement.id"), "ta");
});

test("previewNode prints an element as Playwright's call log does: attributes by length, style skipped, children as an ellipsis", async () => {
  await evaluate(page, `document.body.insertAdjacentHTML("beforeend", '<div id="pv"><div class="cookie-banner" style="top:0" id="b"><p>a</p><button>b</button></div><input type="checkbox" checked><p id="nl">hi\\nthere</p><span></span><b>short text</b></div>')`);
  assert.equal(await evaluate(page, '__pw.previewNode(document.querySelector("#b"))'), '<div id="b" class="cookie-banner">…</div>');
  assert.equal(await evaluate(page, '__pw.previewNode(document.querySelector("#pv input"))'), '<input checked type="checkbox"/>');
  assert.equal(await evaluate(page, '__pw.previewNode(document.querySelector("#nl"))'), "<p id=\"nl\">hi↵there</p>");
  assert.equal(await evaluate(page, '__pw.previewNode(document.querySelector("#pv span"))'), "<span></span>");
  assert.equal(await evaluate(page, '__pw.previewNode(document.querySelector("#pv b"))'), "<b>short text</b>");
  assert.equal(await evaluate(page, '__pw.previewNode(document.querySelector("#pv b").firstChild)'), "#text=short text");
});

test("expectHitTarget and the interceptor: the element or a descendant at the point is done, an overlay is named, and the interceptor blocks events that would land on it", async () => {
  await evaluate(page, `document.body.insertAdjacentHTML("beforeend", '<div id="ht"><button id="under" style="position:fixed;left:0;top:0;width:200px;height:40px;padding:0;border:0"><span id="inner" style="display:inline-block;width:200px;height:40px">Under</span></button><div id="over" style="position:fixed;left:0;top:0;width:100px;height:100px"></div></div>')`);
  assert.equal(await evaluate(page, '__pw.expectHitTarget({ x: 150, y: 20 }, document.querySelector("#under"))'), "done", "the span at the point is inside the target");
  assert.deepEqual(await evaluate(page, '__pw.expectHitTarget({ x: 50, y: 20 }, document.querySelector("#under"))'), { hitTargetDescription: '<div id="over"></div>' });
  assert.equal(await evaluate(page, '__pw.expectHitTarget({ x: 150, y: 20 }, document.querySelector("#inner"))'), "done");
  assert.equal(await evaluate(page, '__pw.setupHitTargetInterceptor(document.querySelector("#under"), "mouse", { x: 50, y: 20 })'), '<div id="over"></div>', "the preliminary check answers the overlay's preview");
  assert.equal(await evaluate(page, '__pw.setupHitTargetInterceptor(document.querySelector("#under"), "mouse", null).stop()'), "error:noevents", "none of a click's events came: the page's input is held, and the caller is told (Playwright answers done)");
  assert.equal(await evaluate(page, '__pw.setupHitTargetInterceptor(document.querySelector("#under"), "hover", null).stop()'), "done", "a hover that moved nothing is done");
  assert.equal(await evaluate(page, 'document.body.insertAdjacentHTML("beforeend", "<div id=holder><iframe></iframe></div>"); [__pw.setupHitTargetInterceptor(document.querySelector("#holder iframe"), "mouse", null).stop(), __pw.setupHitTargetInterceptor(document.querySelector("#holder"), "mouse", null).stop()].join()'), "done,done", "a frame, and what holds one: its events go to another document");
  assert.equal(await evaluate(page, '__pw.setupHitTargetInterceptor(document.createElement("button"), "mouse", null)'), "error:notconnected");
});

test("checkElementStates: every state holds, the first missing one is named, a moving element is not stable, a detached one is not connected", async () => {
  await evaluate(page, `document.body.insertAdjacentHTML("beforeend", '<div id="st"><button id="ok">ok</button><button id="hid" style="display:none">hid</button><button id="dis" disabled>dis</button><button id="mv" style="position:relative;left:0;transition:left 5s linear">mv</button></div>'); document.querySelector("#mv").offsetWidth; document.querySelector("#mv").style.left = "300px";`);
  assert.equal(await evaluate(page, '__pw.checkElementStates(document.querySelector("#ok"), ["visible", "enabled", "stable"])'), undefined);
  assert.deepEqual(await evaluate(page, '__pw.checkElementStates(document.querySelector("#hid"), ["visible", "enabled", "stable"])'), { missingState: "visible" });
  assert.deepEqual(await evaluate(page, '__pw.checkElementStates(document.querySelector("#dis"), ["visible", "enabled"])'), { missingState: "enabled" });
  assert.deepEqual(await evaluate(page, '__pw.checkElementStates(document.querySelector("#mv"), ["visible", "stable"])'), { missingState: "stable" });
  assert.equal(await evaluate(page, '__pw.checkElementStates(document.createElement("button"), ["visible"])'), "error:notconnected");
  assert.equal(await evaluate(page, '__pw.retarget(document.querySelector("#inner"), "button-link").id'), "under");
  assert.equal(await evaluate(page, '__pw.retarget(document.querySelector("#inner"), "no-follow-label").id'), "under");
});
