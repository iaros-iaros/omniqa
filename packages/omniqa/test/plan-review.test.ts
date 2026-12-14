import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { addCases, buildPlan, parsePlan, recordPlan, recordTests, writePlan, type Plan } from "@omniqa/core";
import { launchBrowser } from "@omniqa/browser";
import { renderPlanPage } from "../src/plan-page.ts";
import { openInBrowser, selectionLine, startReviewServer, writeSelection, type ReviewServer } from "../src/commands/plan-review.ts";
import { fakeModelServer, fakeProject, runCli, runCliLive, shopSite, type FakeModelServer } from "./helpers.ts";

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });
const CASES = [
  { title: "A guest sees the shop", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] },
  { title: "A member adds a widget | 2 pack", type: "e2e", priority: "P2", tier: "dev", tags: [], mutating: true, preconditions: "account free (member)", knowledge: ["crawl/home.md › Page"], routes: ["/"] },
  { title: "A guest reads about", type: "e2e", priority: "P1", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/about"] },
] as const;
const makePlan = (): Plan => {
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop & cart", cases: [...CASES] }, { slug: "about", title: "About", cases: [{ title: "A guest opens the about page", type: "e2e", priority: "P1", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/about"] }] }] }, { product: "Shop <Test>", date: "2026-10-22", knowledgeCommit: "shop-web abc1234" });
  plan.suites[0]!.cases[2]!.status = "skipped";
  return plan;
};

let site: { url: string; close(): void };
let models: FakeModelServer;
let dir: string;

before(async () => {
  site = await shopSite();
  models = await fakeModelServer();
  dir = await fakeProject(site.url, models);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n  prod: { url: ${site.url}/never, tier: production, explore: false, mutations: false }\n`);
  await writeFile(join(dir, ".omniqa", "knowledge", "crawl", "home.md"), "# / — Shop\n\n### Page\n\n- route: /\n").catch(async () => {
    await mkdir(join(dir, ".omniqa", "knowledge", "crawl"), { recursive: true });
    await writeFile(join(dir, ".omniqa", "knowledge", "crawl", "home.md"), "# / — Shop\n\n### Page\n\n- route: /\n");
  });
});
after(async () => {
  site.close();
  await models.close();
});

test("renderPlanPage is one self-contained dark page: the summary, the cases where their tests stand, a level at a time (a card a tier, a card a kind of it, a group as a panel that folds), every case as a row with its fields as labels, a checkbox per case and group, skipped cases unchecked, no external asset", () => {
  const html = renderPlanPage(makePlan(), { interactive: true });
  assert.match(html, /^<!doctype html>\n<html lang="en">/);
  assert.match(html, /<title>Test plan: Shop &lt;Test&gt;<\/title>/);
  assert.ok(html.includes('<header class="top"><span class="eyebrow">Test plan</span><h1>Shop &lt;Test&gt;</h1><span class="stamp">2026-10-22 · knowledge commit shop-web abc1234</span></header>'), "the product, the plan's date and its commits");
  assert.ok(html.includes('<div class="big"><b data-on>0</b><span class="muted">of 4 cases selected</span></div>'), "the selection, filled in by the script");
  assert.ok(html.includes('<span class="pair">dev <b id="tier-dev">2</b> of 2</span><span class="pair">prod <b id="tier-prod">2</b> of 2</span>'), "the cases per tier");
  assert.ok(html.includes('<span class="pair">P0 <b id="prio-P0">1</b> of 1</span><span class="pair">P1 <b id="prio-P1">2</b> of 2</span><span class="pair">P2 <b id="prio-P2">1</b> of 1</span>'), "the cases per priority");
  assert.ok(html.includes('<span class="pair"><span class="status planned">planned</span> <b>3</b></span><span class="pair"><span class="status skipped">skipped</span> <b>1</b></span>'), "what is still to be written");
  // A level at a time: a card a tier, which opens the cards of its kinds, which open a kind's groups; here a group is the suite, since no case carries a tag.
  assert.ok(html.includes(['<nav class="cards tiers" aria-label="Tiers">', '<a class="card" href="#dev" data-open="dev"><h2>dev<span class="n">2 cases</span></h2><div class="meta" data-tally="dev"></div><div class="meta">e2e 2</div></a>', '<a class="card" href="#prod" data-open="prod"><h2>prod<span class="n">2 cases</span></h2><div class="meta" data-tally="prod"></div><div class="meta">e2e 2</div></a>', "</nav>"].join("\n")), "a card a tier, with its cases and its kinds");
  assert.ok(html.includes(['<div class="tray" data-in="dev" hidden>', '<nav class="cards kinds" aria-label="Kinds of dev cases">', '<a class="card" href="#dev/e2e" data-open="dev/e2e"><h2>e2e<span class="n">2 cases</span></h2><div class="meta" data-tally="dev e2e"></div></a>', "</nav>", '<section class="leaf" data-in="dev/e2e" aria-label="dev e2e cases" hidden>', '<details class="group" data-group="g0" open>', '<summary><input type="checkbox" class="group" data-group="g0" aria-label="The cases of Shop &amp; cart" checked><span class="name">Shop &amp; cart</span><span class="tally" id="tally-g0"></span></summary>', '<table><colgroup><col class="c-check"><col class="c-id"><col><col class="c-prio"><col class="c-mode"><col class="c-status"></colgroup><thead><tr><th><span class="sr">Covered</span></th><th>Id</th><th>Case</th><th>Priority</th><th>Mode</th><th>Status</th></tr></thead><tbody>'].join("\n")), "what a tier's card opens is one box, shut until then: the cards of its kinds and, once a kind is open, its groups; a kind's one group is open inside it");
  assert.match(html, /<section class="leaf" data-in="prod\/e2e" aria-label="prod e2e cases" hidden>\n<details class="group" data-group="g1">\n[\s\S]*<span class="name">Shop &amp; cart<\/span>[\s\S]*<details class="group" data-group="g2">\n[\s\S]*<span class="name">About<\/span>[\s\S]*<\/details>\n<\/section>\n<\/div>\n/, "a suite with cases on both tiers has a group under each, and the groups of a kind that has several are shut");
  assert.match(html, /<script>[\s\S]*function place\(\) \{[\s\S]*addEventListener\("hashchange", place\);/, "the cards' script");
  const row = (group: string, id: string, checked: boolean, cells: string[]): string => [`<tr data-group="${group}">`, `<td class="check"><input type="checkbox" class="case" id="c-${id}" data-id="${id}" ${cells[0]}${checked ? " checked" : ""}></td>`, `<td class="id mono">${id}</td>`, ...cells.slice(1), "</tr>"].join("\n");
  assert.ok(html.includes(row("g1", "shop-1", true, ['data-tier="prod" data-type="e2e" data-tags="" data-priority="P0"', '<td class="case"><label for="c-shop-1">A guest sees the shop</label></td>', '<td class="meta"><span class="chip p0">P0</span></td>', '<td class="meta"><span class="plain">read-only</span></td>', '<td class="meta"><span class="status planned">planned</span></td>'])), "shop-1: its tier and its kind are where it stands");
  assert.ok(html.includes(row("g0", "shop-2", true, ['data-tier="dev" data-type="e2e" data-tags="" data-priority="P2"', '<td class="case"><label for="c-shop-2">A member adds a widget | 2 pack</label><div class="pre"><b>Needs</b>account free (member)</div></td>', '<td class="meta"><span class="chip p2">P2</span></td>', '<td class="meta"><span class="chip mut">mutating</span></td>', '<td class="meta"><span class="status planned">planned</span></td>'])), "shop-2: its preconditions under the title, mutating as a label");
  assert.ok(html.includes(row("g0", "shop-3", false, ['data-tier="dev" data-type="e2e" data-tags="" data-priority="P1"', '<td class="case"><label for="c-shop-3">A guest reads about</label></td>', '<td class="meta"><span class="chip p1">P1</span></td>', '<td class="meta"><span class="plain">read-only</span></td>', '<td class="meta"><span class="status skipped">skipped</span></td>'])), "shop-3: a skipped case is unchecked");
  assert.match(html, /<input type="checkbox" class="case" id="c-about-1" data-id="about-1" data-tier="prod" data-type="e2e" data-tags="" data-priority="P1" checked>/);
  assert.doesNotMatch(html, /<th>Tier|<th>Type|<th>Tags|class="slug mono">shop</, "no column says a tier, a kind or a tag, and no suite's slug stands where a tag would");
  const live = makePlan();
  live.suites[0]!.cases[1]!.tiers = ["dev", "prod"];
  live.suites[0]!.cases[1]!.status = "needs-human";
  const flagged = renderPlanPage(live, { interactive: true });
  assert.ok(flagged.includes('<td class="meta"><span class="chip mut live" title="This case changes data on production">mutating</span></td>\n<td class="meta"><span class="status needs-human">needs a human</span></td>'), "a case that changes data on production is flagged");
  assert.match(html, /<p id="counts" class="sr" aria-live="polite"><\/p>/);
  assert.match(html, /<textarea id="feedback"/);
  assert.ok(html.includes('<span class="actions"><button id="cancel" type="button">Cancel</button><button id="apply" type="button">Apply</button></span>'), "the actions stay in the bar at the bottom");
  assert.match(html, /<style>:root\{color-scheme:dark;[\s\S]*<\/style>/, "dark, whatever the system's scheme");
  assert.match(html, /<script>[\s\S]*fetch\([\s\S]*"\/apply"[\s\S]*<\/script>/);
  assert.doesNotMatch(html, /https?:\/\/|<link|src=|@import/, "no external asset");
  const flat = renderPlanPage(makePlan(), { interactive: false, message: "Static view" });
  assert.doesNotMatch(flat, /<button id="apply"|<textarea|class="bar"/);
  assert.match(flat, /<p id="message" role="status">Static view<\/p>/);
});

test("renderPlanPage at the approval stage: the Approve button, its note and the reviewer's verdict in a block of its own, folded once approved; the Apply page is unchanged", () => {
  const html = renderPlanPage(makePlan(), { interactive: true, approval: true, reviewer: "approved after 2 rounds (18 model calls); evidence: Facts: 'Scope: e2e'. All cited." });
  assert.match(html, /<button id="cancel" type="button">Cancel<\/button><button id="apply" type="button">Approve<\/button>/);
  assert.ok(html.includes('<details class="reviewer ok">\n<summary><span class="eyebrow">Reviewer</span><span class="verdict">approved after 2 rounds (18 model calls)</span></summary>\n<p>evidence: Facts: &#39;Scope: e2e&#39;. All cited.</p>\n</details>'), "an approval's evidence is folded");
  assert.match(html, /Approve writes them as <code>skipped<\/code> to tests\/plan\.md and approves the plan; with feedback, one planner round comes first and the page reopens with the revised plan\./);
  assert.match(html, /<script>const APPROVAL = true;/);
  const open = renderPlanPage(makePlan(), { interactive: true, approval: true, reviewer: "needs a human: not approved after 3 rounds (9 model calls); last feedback: a mutating case on production; move it to dev" });
  assert.ok(open.includes('<details class="reviewer" open>\n<summary><span class="eyebrow">Reviewer</span><span class="verdict">needs a human: not approved after 3 rounds (9 model calls)</span></summary>\n<p>last feedback: a mutating case on production; move it to dev</p>\n</details>'), "what a human has to read is open, the whole feedback kept");
  const plain = renderPlanPage(makePlan(), { interactive: true });
  assert.match(plain, /<button id="apply" type="button">Apply<\/button>/);
  assert.match(plain, /<script>const APPROVAL = false;/);
  assert.match(plain, /Apply writes them as <code>skipped<\/code> to tests\/plan\.md\./);
  assert.doesNotMatch(plain, /class="reviewer/);
  const flat = renderPlanPage(makePlan(), { interactive: false, reviewer: "no review recorded (a hand-written or edited plan)" });
  assert.ok(flat.includes('<div class="reviewer none"><span class="eyebrow">Reviewer</span><span class="verdict">no review recorded (a hand-written or edited plan)</span></div>'), "a verdict without a text has nothing to fold");
});

test("renderPlanPage shows what the planner left out in a block of its own under the reviewer's, a numbered line each; a plan that leaves nothing out has no such block", () => {
  const leftOut = ["Member orders: the login takes a password & the project has no test account. An account in .omniqa/test-accounts.yaml would allow it.", "Checkout on prod: prod is read-only. mutations: true on prod in .omniqa/product.yaml would allow it."];
  const html = renderPlanPage(makePlan(), { interactive: true, approval: true, reviewer: "approved after 1 round (3 model calls); evidence: every case is anchored", leftOut });
  assert.ok(html.includes(['<p>evidence: every case is anchored</p>', "</details>", '<section class="leftout" aria-label="Left out">', '<span class="eyebrow">Left out</span>', "<ol>", "<li>Member orders: the login takes a password &amp; the project has no test account. An account in .omniqa/test-accounts.yaml would allow it.</li>", "<li>Checkout on prod: prod is read-only. mutations: true on prod in .omniqa/product.yaml would allow it.</li>", "</ol>", "</section>", '<p class="help">'].join("\n")), html);
  // The block is the reviewer's shape, in the page's own colours.
  assert.match(html, /\.reviewer,\.leftout,\.round\{margin-top:16px;padding:14px 18px;border:1px solid var\(--line\);border-left:3px solid var\(--warn\);border-radius:10px;background:var\(--panel\)\}/);
  // Without a reviewer's line (the page the QA agent opens) the block stands where that one would.
  assert.match(renderPlanPage(makePlan(), { interactive: false, leftOut }), /<p id="counts" class="sr" aria-live="polite"><\/p>\n<section class="leftout" aria-label="Left out">/);
  for (const none of [{}, { leftOut: [] }]) assert.doesNotMatch(renderPlanPage(makePlan(), { interactive: true, reviewer: "approved after 1 round", ...none }), /class="leftout"|Left out/);
});

/** makePlan with tags: @shop on two cases, @cart on one, @about on the skipped case and on the other suite's. */
const taggedPlan = (): Plan => {
  const plan = makePlan();
  plan.suites[0]!.cases[0]!.tags = ["@shop"];
  plan.suites[0]!.cases[1]!.tags = ["@shop", "@cart"];
  plan.suites[0]!.cases[2]!.tags = ["@about"];
  plan.suites[1]!.cases[0]!.tags = ["@about"];
  return plan;
};

test("renderPlanPage after a round with feedback: a block names the cases the round added, each a link to its row, and the titles of the ones it dropped; an added case's row is marked, its group stands open, and the cards and the group that lead to it say how many; a page of no round has none of it", () => {
  // dev e2e: shop-2 under @shop (g0), shop-3 under @about (g1); prod e2e: shop-1 under @shop (g2), about-1 under @about (g3).
  const html = renderPlanPage(taggedPlan(), { interactive: true, approval: true, reviewer: "approved after 1 round", leftOut: ["Orders: no account."], round: { added: ["shop-2"], dropped: ["A guest <pays> twice", "A guest opens the terms"] } });
  assert.ok(html.includes(["</ol>", "</section>", '<section class="round" aria-label="Last round">', '<span class="eyebrow">Last round</span>', '<div class="lines">', '<div><b>1 case added</b><a class="mono" href="#" data-case="shop-2">shop-2</a></div>', "<div><b>2 cases dropped</b>A guest &lt;pays&gt; twice; A guest opens the terms</div>", "</div>", "</section>", '<section class="tags" aria-label="Tags">'].join("\n")), "under what the plan leaves out, above the tags");
  assert.match(html, /<a class="card" href="#dev" data-open="dev"><h2>dev<span class="chip new">1 new<\/span><span class="n">2 cases<\/span><\/h2>/, "the tier's card says how many");
  assert.match(html, /<a class="card" href="#dev\/e2e" data-open="dev\/e2e"><h2>e2e<span class="chip new">1 new<\/span><span class="n">2 cases<\/span><\/h2>/, "and so does the kind's");
  assert.match(html, /<a class="card" href="#prod" data-open="prod"><h2>prod<span class="n">2 cases<\/span><\/h2>/, "a tier the round added nothing to says nothing");
  assert.match(html, /<details class="group" data-group="g0" open>\n<summary>[^\n]*<span class="name">Shop &amp; cart<\/span><span class="chip new">1 new<\/span><span class="tally" id="tally-g0"><\/span><\/summary>/, "the group of a new case stands open and says how many");
  assert.match(html, /<details class="group" data-group="g1">\n/, "the other groups stay shut");
  assert.match(html, /<tr data-group="g0" class="new">\n<td class="check"><input type="checkbox" class="case" id="c-shop-2"[^\n]*\n<td class="id mono">shop-2<\/td>\n<td class="case"><label for="c-shop-2"><span class="chip new">new<\/span>A member adds a widget \| 2 pack<\/label>/);
  assert.equal(html.split('class="new"').length - 1, 1, "one row is new");
  assert.match(html, /\n\.round\{border-left-color:var\(--open\)\}\n/, "the block is the reviewer's shape, edged in the pale purple of what is open");
  // No round, or a round that added and dropped nothing: no block, no mark, the groups shut.
  for (const none of [{}, { round: { added: [], dropped: [] } }]) assert.doesNotMatch(renderPlanPage(taggedPlan(), { interactive: true, approval: true, ...none }), /<section class="round"|class="chip new"|class="new"|data-group="g0" open/);
  // A round that only dropped: the block alone.
  const dropped = renderPlanPage(taggedPlan(), { interactive: true, round: { added: [], dropped: ["A guest opens the terms"] } });
  assert.match(dropped, /<div class="lines">\n<div><b>1 case dropped<\/b>A guest opens the terms<\/div>\n<\/div>/);
  assert.doesNotMatch(dropped, /class="chip new"/);
});

test("renderPlanPage shows the plan's tags: above the cases a field for each, with its pencil and the cases it groups, and a tag heads the group of the cases that carry it first, under each tier and kind; a static page names them without a field, and a plan without tags has no such block", () => {
  const html = renderPlanPage(taggedPlan(), { interactive: true });
  const field = (tag: string, count: number): string => `<label class="pill"><input class="tagname mono" data-tag="${tag}" value="${tag}" style="width:${tag.length}ch" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="Rename ${tag}"><svg class="pen" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M11.5 2.5l2 2-8 8-3 1 1-3z"/></svg><b data-count="${tag}">${count}</b></label>`;
  assert.ok(html.includes([
    '<section class="tags" aria-label="Tags">',
    '<span class="eyebrow">Tags</span>',
    field("@shop", 2),
    field("@cart", 1),
    field("@about", 1),
    '<span class="note" id="tagnote">Click a name to rename the tag on every case. A tag is a group of tests: <code>omniqa test <span data-tag="@shop">@shop</span></code> runs the ones that carry it.</span>',
    '<span class="note bad" id="tagform" hidden>A tag is @ and lowercase letters, digits and dashes: @auth, @check-out.</span>',
    "</section>",
    '<p class="help">',
  ].join("\n")), "the tags in the plan's order, each a field that says it can be written in, a skipped case not counted");
  // A group is the tag its cases carry first, with the suites they come from: the same tag heads a group under each tier it has cases on.
  assert.ok(html.includes('<details class="group" data-group="g0">\n<summary><input type="checkbox" class="group" data-group="g0" aria-label="The cases of @shop" checked><span class="slug mono" data-tag="@shop">@shop</span><span class="name">Shop &amp; cart</span><span class="tally" id="tally-g0"></span></summary>'), "the tag beside a group's title is the tag: a rename reaches it");
  assert.match(html, /data-in="prod\/e2e"[\s\S]*data-group="g2" aria-label="The cases of @shop" checked><span class="slug mono" data-tag="@shop">@shop<\/span><span class="name">Shop &amp; cart<\/span>[\s\S]*data-group="g3" aria-label="The cases of @about" checked><span class="slug mono" data-tag="@about">@about<\/span><span class="name">About<\/span>/);
  assert.ok(html.includes('<a class="card" href="#dev/e2e" data-open="dev/e2e"><h2>e2e<span class="n">2 cases</span></h2><div class="meta" data-tally="dev e2e"></div><div class="meta taglist"><span class="tag mono" data-tag="@shop">@shop</span><span class="tag mono" data-tag="@about">@about</span></div></a>'), "a kind's card names the tags that head its groups");
  assert.ok(html.includes('<input type="checkbox" class="group" data-group="g1" aria-label="The cases of @about"><span class="slug mono" data-tag="@about">@about</span><span class="name">Shop &amp; cart</span>'), "a group whose cases are all skipped is unchecked");
  assert.ok(html.includes('data-id="shop-2" data-tier="dev" data-type="e2e" data-tags="@shop @cart" data-priority="P2" checked>'), "a case's box knows its tags, for the counts");
  assert.ok(html.includes('<td class="case"><label for="c-shop-2">A member adds a widget | 2 pack</label><div class="pre also" data-own="@shop"><b>Also</b><span class="tag mono" data-tag="@cart">@cart</span></div><div class="pre"><b>Needs</b>account free (member)</div></td>'), "a tag a case carries besides its group's is said under its title");
  assert.match(html, /<script>[\s\S]*TAG = \/\^@\[a-z0-9\]\[a-z0-9-\]\*\$\/;[\s\S]*post\("\/apply", \{ unchecked, feedback, renames: to, devices: on \}\)/, "the form of a tag is core's, and Apply posts the renames, with the devices that changed");
  const flat = renderPlanPage(taggedPlan(), { interactive: false });
  assert.ok(flat.includes('<span class="pill"><span class="tag mono">@shop</span><b data-count="@shop">2</b></span>'), "a static page names the tags");
  assert.ok(flat.includes('<span class="note" id="tagnote">A tag is a group of tests: <code>omniqa test <span data-tag="@shop">@shop</span></code> runs the ones that carry it.</span>\n</section>'));
  assert.doesNotMatch(flat, /class="tagname|id="tagform"|class="pen"/);
  assert.doesNotMatch(renderPlanPage(makePlan(), { interactive: true }), /<section class="tags"/);
});

/** The markup of a case's toggle, of its `Runs on` line and of a group's toggles, as the page writes them. */
const toggleOf = (id: string, group: string, device: string, on: boolean): string => `<label class="toggle dv"><input type="checkbox" class="dev" data-case="${id}" data-group="${group}" data-device="${device}" aria-label="${id} on ${device}"${on ? " checked" : ""}>${device}</label>`;
const runsOn = (id: string, group: string, desktop: boolean, mobile: boolean): string => `<div class="pre runs"><b>Runs on</b>${toggleOf(id, group, "desktop", desktop)}${toggleOf(id, group, "mobile", mobile)}</div>`;
const groupToggles = (group: string): string => `<span class="devs">${["desktop", "mobile"].map((d) => `<label class="toggle dv"><input type="checkbox" class="devall" data-group="${group}" data-device="${d}" aria-label="Every case of the group on ${d}">${d}</label>`).join("")}</span>`;
test("renderPlanPage in a project with two devices: under an e2e case's title a Runs on line with a toggle a device and no box to tick, on for the devices its row names and for every device where it names none; its group's header has a toggle a device for its cases, and the summary counts the e2e cases of each; an API case has none, and the page of a project with one device is as it was", () => {
  const plan = makePlan();
  plan.suites[0]!.cases[0]!.devices = ["mobile"];
  plan.suites[0]!.cases.push({ ...plan.suites[0]!.cases[1]!, id: "shop-4", title: "GET /api/cart lists the cart", type: "api", mutating: false, preconditions: "" });
  const html = renderPlanPage(plan, { interactive: true, devices: ["desktop", "mobile"] });
  // dev: g0 the e2e cases (shop-2, shop-3) and g1 the API case; prod: g2 (shop-1) and g3 (about-1).
  assert.ok(html.includes(`<td class="case"><label for="c-shop-1">A guest sees the shop</label>${runsOn("shop-1", "g2", false, true)}</td>`), "a case runs on the devices its row names");
  assert.ok(html.includes(`<div class="pre"><b>Needs</b>account free (member)</div>${runsOn("shop-2", "g0", true, true)}</td>`), "and on every device where its row names none; the line stands under what the case needs");
  assert.ok(html.includes(`<span class="name">Shop &amp; cart</span>${groupToggles("g0")}<span class="tally" id="tally-g0"></span></summary>`), "a group's header: a toggle a device, for its cases");
  assert.ok(html.includes('<section class="summary five" aria-label="Summary">'), "the summary has one block more");
  assert.ok(html.includes('<div><span class="eyebrow">Device</span><div class="pairs"><span class="pair">desktop <b data-dev="desktop">2</b> of 4 e2e</span><span class="pair">mobile <b data-dev="mobile">3</b> of 4 e2e</span></div></div>'), "the selected e2e cases of each device: shop-3 is skipped, shop-1 is the phone's alone");
  assert.ok(html.includes('<td class="case"><label for="c-shop-4">GET /api/cart lists the cart</label></td>') && html.includes('<span class="name">Shop &amp; cart</span><span class="tally" id="tally-g1"></span></summary>'), "an API case has no device, and neither has its group");
  assert.match(html, /Apply writes them as <code>skipped<\/code> to tests\/plan\.md\. An e2e case runs on the devices that are lit under its title \(desktop, mobile\): click one to take it off or to put it back, and one in a group's header for the group's cases\.<\/p>/);
  assert.doesNotMatch(html, /<th[^>]*>(<label>)?(desktop|mobile)|<td class="dev"/, "no column a device");
  // One device, or none said: the page as it was.
  assert.equal(renderPlanPage(plan, { interactive: true, devices: ["desktop"] }), renderPlanPage(plan, { interactive: true }));
  assert.doesNotMatch(renderPlanPage(plan, { interactive: true }), /class="toggle dv"|class="devs"|Runs on|summary five|>Device<|runs on the devices/);
});

test("Apply writes the selection into the plan as it is now, not as the page showed it: what omniqa write and omniqa plan add did while the page was open stays", async () => {
  const file = join(dir, "tests", "plan.md");
  const shown = makePlan();
  await writePlan(file, shown);
  // While the page is open: a case is written, one is added, and one the page shows is dropped by a re-plan.
  const now = addCases(makePlan(), [{ suite: "shop", title: "A guest searches", type: "e2e", priority: "P1", tiers: ["dev"] }]).plan;
  now.suites[0]!.cases[0]!.status = "written";
  now.suites[1]!.cases = [];
  await writePlan(file, now);
  const applied = await writeSelection(dir, file, shown, ["shop-2", "about-1"], () => undefined);
  const after = parsePlan(await readFile(file, "utf8"));
  assert.deepEqual(after.suites[0]!.cases.map((c) => [c.id, c.status]), [["shop-1", "written"], ["shop-2", "skipped"], ["shop-3", "planned"], ["shop-4", "planned"]], "the written case stays written, the added one stays, the selection is applied");
  assert.deepEqual(after.suites[1]!.cases, [], "a case the plan no longer has is not brought back");
  assert.deepEqual([applied.skipped, applied.restored], [["shop-2"], ["shop-3"]]);
  // A case that has its test and is ticked again is what it was, written or in need of a human: made planned, omniqa write
  // wrote it a second time.
  now.suites[0]!.cases[0]!.file = "tests/shop.e2e.ts";
  now.suites[0]!.cases[1] = { ...now.suites[0]!.cases[1]!, status: "needs-human", file: "tests/shop.e2e.ts" };
  await writePlan(file, now);
  await recordTests(dir, { needsHuman: 1, case: { id: "shop-2", status: "needs-human", file: "tests/shop.e2e.ts", reason: "the reviewer did not approve it" } });
  await writeSelection(dir, file, shown, ["shop-1", "shop-2"], () => undefined);
  assert.deepEqual(parsePlan(await readFile(file, "utf8")).suites[0]!.cases.slice(0, 2).map((c) => [c.status, c.file]), [["skipped", "tests/shop.e2e.ts"], ["skipped", "tests/shop.e2e.ts"]]);
  const back = await writeSelection(dir, file, shown, [], () => undefined);
  assert.deepEqual(parsePlan(await readFile(file, "utf8")).suites[0]!.cases.slice(0, 2).map((c) => [c.status, c.file]), [["written", "tests/shop.e2e.ts"], ["needs-human", "tests/shop.e2e.ts"]]);
  assert.deepEqual(back.restored.slice(0, 2), ["shop-1", "shop-2"]);
  // A case the page did not show is no part of its selection: skipped meanwhile, it stays skipped.
  now.suites[0]!.cases[3]!.status = "skipped";
  await writePlan(file, now);
  await writeSelection(dir, file, shown, [], () => undefined);
  assert.equal(parsePlan(await readFile(file, "utf8")).suites[0]!.cases[3]!.status, "skipped");
});

test("Apply renames a tag on every case that carries it, in the plan and in the test of a case that is written; two tags given one name become one", async () => {
  const file = join(dir, "tests", "plan.md");
  const spec = join("tests", "prod", "e2e", "shop.e2e.ts");
  const shown = makePlan();
  shown.suites[0]!.cases[0] = { ...shown.suites[0]!.cases[0]!, tags: ["@shop"], status: "written", file: spec };
  shown.suites[0]!.cases[1]!.tags = ["@shop", "@cart"];
  shown.suites[1]!.cases[0]!.tags = ["@about"];
  await writePlan(file, shown);
  const source = 'import { test } from "omniqa/test";\n\ntest("shop-1: A guest sees the shop", { tag: ["@shop"] }, async ({ page }) => {\n  await page.goto("/");\n});\n';
  await mkdir(dirname(join(dir, spec)), { recursive: true });
  await writeFile(join(dir, spec), source);
  try {
    const applied = await writeSelection(dir, file, shown, ["shop-2"], () => undefined, { "@shop": "@store", "@cart": "@store", "@gone": "@x", "@about": "@about" });
    assert.deepEqual(parsePlan(await readFile(file, "utf8")).suites.flatMap((s) => s.cases.map((c) => [c.id, c.status, c.tags])), [["shop-1", "written", ["@store"]], ["shop-2", "skipped", ["@store"]], ["shop-3", "planned", undefined], ["about-1", "planned", ["@about"]]]);
    assert.equal(await readFile(join(dir, spec), "utf8"), source.replace('"@shop"', '"@store"'), "a run reads the tag in the test");
    assert.equal(selectionLine(applied), "skipped shop-2; restored shop-3; renamed @shop to @store on 2 cases; renamed @cart to @store on 1 case");
    // Without a rename the files are as they were.
    assert.equal(selectionLine(await writeSelection(dir, file, shown, ["shop-2"], () => undefined)), "no change");
    assert.equal(await readFile(join(dir, spec), "utf8"), source.replace('"@shop"', '"@store"'));
  } finally {
    await rm(join(dir, "tests", "prod"), { recursive: true, force: true });
  }
});

test("Apply sets the devices a case runs on, in the plan and as the marks of the test of a case that is written; a case the plan no longer has is left out", async () => {
  const file = join(dir, "tests", "plan.md");
  const spec = join("tests", "dev", "e2e", "shop.e2e.ts");
  const shown = buildPlan({ suites: [{ slug: "shop", title: "Shop & cart", cases: [...CASES] }] }, { product: "Shop", date: "2026-12-13" }, ["desktop", "mobile"]);
  shown.suites[0]!.cases[1] = { ...shown.suites[0]!.cases[1]!, tags: ["@cart"], status: "written", file: spec };
  await writePlan(file, shown);
  const source = 'import { test } from "omniqa/test";\n\ntest("shop-2: A member adds a widget | 2 pack", { tag: ["@cart", "*desktop", "*mobile"] }, async ({ page }) => {\n  await page.goto("/");\n});\n';
  await mkdir(dirname(join(dir, spec)), { recursive: true });
  await writeFile(join(dir, spec), source);
  try {
    // While the page is open a re-plan drops shop-3.
    const now = parsePlan(await readFile(file, "utf8"));
    now.suites[0]!.cases.pop();
    await writePlan(file, now);
    const applied = await writeSelection(dir, file, shown, [], () => undefined, {}, { "shop-1": ["desktop", "mobile"], "shop-2": ["mobile"], "shop-3": ["desktop"] });
    assert.deepEqual(parsePlan(await readFile(file, "utf8")).suites[0]!.cases.map((c) => [c.id, c.devices]), [["shop-1", ["desktop", "mobile"]], ["shop-2", ["mobile"]]]);
    assert.equal(await readFile(join(dir, spec), "utf8"), source.replace('"*desktop", "*mobile"', '"*mobile"'), "a run reads the mark in the test");
    assert.equal(selectionLine(applied), "the devices of 1 case changed", "shop-1 runs where it ran");
    assert.equal(selectionLine(await writeSelection(dir, file, shown, [], () => undefined, {}, { "shop-2": ["mobile"] })), "no change");
    assert.equal(selectionLine({ skipped: ["a-1"], restored: [], renamed: [], devices: ["a-2", "a-3"] }), "skipped a-1; the devices of 2 cases changed");
  } finally {
    await rm(join(dir, "tests", "dev"), { recursive: true, force: true });
  }
});

/** An Apply that says the devices of cases and nothing else. */
const sendDevices = (server: ReviewServer, devices: unknown) => fetch(`${server.url}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unchecked: [], feedback: "", devices }) });
test("the review server serves the page on 127.0.0.1 and resolves on Apply, Cancel or the timeout; a bad body is refused", async () => {
  const applied = await startReviewServer(makePlan());
  assert.match(applied.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const page = await fetch(applied.url);
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await page.text(), /data-id="shop-1"/);
  assert.equal((await fetch(`${applied.url}nope`)).status, 404);
  assert.equal((await fetch(`${applied.url}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status, 400);
  assert.equal((await fetch(`${applied.url}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unchecked: "x", feedback: "" }) })).status, 400);
  // A tag's new name is a tag: another would leave a plan the next command cannot read.
  for (const renames of [{ "@shop": "Store" }, { "@shop": 1 }, ["@shop"], "@shop"]) assert.equal((await fetch(`${applied.url}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unchecked: [], feedback: "", renames }) })).status, 400, JSON.stringify(renames));
  const ok = await fetch(`${applied.url}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unchecked: ["shop-2"], feedback: "keep", renames: { "@shop": "@store" } }) });
  assert.deepEqual(await ok.json(), { ok: true });
  assert.deepEqual(await applied.outcome, { kind: "applied", unchecked: ["shop-2"], feedback: "keep", renames: { "@shop": "@store" }, devices: {} });
  await applied.close();
  // The devices of a case: each a project the page shows, one at least, on a case the page shows. A page of one device takes none.
  const two = await startReviewServer(makePlan(), { devices: ["desktop", "mobile"] });
  for (const devices of [{ "shop-1": [] }, { "shop-1": ["tablet"] }, { "shop-9": ["mobile"] }, { "shop-1": "mobile" }, ["mobile"], "mobile"]) assert.equal((await sendDevices(two, devices)).status, 400, JSON.stringify(devices));
  assert.deepEqual(await (await sendDevices(two, { "shop-9": ["mobile"] })).json(), { message: "expected devices: for a case of the page the devices it runs on, one at least, among desktop, mobile" });
  assert.equal((await sendDevices(two, { "shop-2": ["mobile"], "shop-1": ["mobile", "desktop", "mobile"] })).status, 200);
  assert.deepEqual(await two.outcome, { kind: "applied", unchecked: [], feedback: "", renames: {}, devices: { "shop-2": ["mobile"], "shop-1": ["desktop", "mobile"] } }, "each case's devices once, in the page's order");
  await two.close();
  const one = await startReviewServer(makePlan());
  assert.equal((await sendDevices(one, { "shop-1": ["desktop"] })).status, 400, "a page that shows no device takes none");
  await one.close();
  const cancelled = await startReviewServer(makePlan());
  assert.equal((await fetch(`${cancelled.url}cancel`, { method: "POST", headers: { "content-type": "application/json" } })).status, 200);
  assert.deepEqual(await cancelled.outcome, { kind: "cancelled" });
  await cancelled.close();
  const timed = await startReviewServer(makePlan(), { timeoutMs: 30 });
  assert.deepEqual(await timed.outcome, { kind: "timeout" });
  await timed.close();
  assert.equal(openInBrowser("http://127.0.0.1:1/", "sunos"), false, "no opener on an unknown platform");
});

test("the page's server answers its own page alone: what a script of another website can send it (a body not declared JSON, another site's Origin, a name that only resolves here) is refused and applies nothing", async () => {
  const review = await startReviewServer(makePlan());
  const { port } = new URL(review.url);
  const body = JSON.stringify({ unchecked: ["shop-1"], feedback: "" });
  /** A request with the headers as given: fetch sets Host itself. */
  const send = (method: string, path: string, headers: Record<string, string>, text = ""): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end(text);
    });
  const own = { host: `127.0.0.1:${port}`, "content-type": "application/json" };
  try {
    // The types a page of any site may post without the browser asking this server first.
    assert.equal(await send("POST", "/apply", { host: own.host, "content-type": "text/plain;charset=UTF-8" }, body), 415);
    assert.equal(await send("POST", "/apply", { host: own.host, "content-type": "application/x-www-form-urlencoded" }, body), 415);
    assert.equal(await send("POST", "/apply", { host: own.host }, body), 415);
    // Declared JSON by another site's page: the browser asks first and gets no leave; one that came anyway is refused.
    assert.equal(await send("POST", "/apply", { ...own, origin: "https://elsewhere.example" }, body), 403);
    assert.equal(await send("POST", "/cancel", { ...own, origin: "null" }), 403);
    // A domain made to resolve to this machine: its pages would read the plan and post as the page does.
    assert.equal(await send("GET", "/", { host: `elsewhere.example:${port}` }), 403);
    assert.equal(await send("POST", "/apply", { ...own, host: `elsewhere.example:${port}`, origin: `http://elsewhere.example:${port}` }, body), 403);
    assert.equal(await Promise.race([review.outcome.then(() => "settled"), sleep(100).then(() => "open")]), "open", "none of them applied or cancelled");
    // The page's own requests, by either name of this machine.
    assert.equal(await send("GET", "/", { host: `localhost:${port}` }), 200);
    assert.equal(await send("POST", "/apply", { ...own, origin: `http://127.0.0.1:${port}` }, body), 200);
    assert.deepEqual(await review.outcome, { kind: "applied", unchecked: ["shop-1"], feedback: "", renames: {}, devices: {} });
  } finally {
    await review.close();
  }
});

test("omniqa plan review --static writes tests/plan.html; the server flow skips the unchecked cases, runs one planner round with the feedback and prints the summary; the timeout leaves the plan alone", async () => {
  await writePlan(join(dir, "tests", "plan.md"), makePlan());
  const flat = await runCli(["plan", "review", "--static"], dir);
  assert.equal(flat.code, 0, flat.stdout + flat.stderr);
  assert.equal(flat.stdout, "Plan review: wrote tests/plan.html (a static view: run omniqa plan review without --static to change the selection)\n");
  assert.match(await readFile(join(dir, "tests", "plan.html"), "utf8"), /data-id="about-1"/);
  // A planner that follows the exclusion: it writes the cases that stay checked (shop-2 and the restored shop-3) and drops the excluded ones, which carryStatuses re-appends as skipped.
  const kept = makePlan().suites[0]!.cases.slice(1).map(({ id: _id, status: _status, tiers, ...c }) => ({ ...c, tier: tiers[0], tags: ["@shop"] }));
  models.script("planner", [decide("write_plan", { suites: [{ slug: "shop", title: "Shop & cart", cases: kept }] }), done("kept")]);
  models.script("review-plan", [{ verdict: "approve", feedback: "", evidence: "unchanged" }]);
  const live = runCliLive(["plan", "review", "--port", "0"], dir, { OMNIQA_NO_OPEN: "1" });
  const [, url] = await live.waitFor(/^Plan review: open (http:\/\/127\.0\.0\.1:\d+\/) \(Apply writes the selection to tests\/plan\.md; Cancel or 30 minutes leave it as it is\)$/m);
  assert.match(await (await fetch(url!)).text(), /<div class="reviewer none"><span class="eyebrow">Reviewer<\/span><span class="verdict">no review recorded \(a hand-written or edited plan\)<\/span><\/div>[\s\S]*<button id="apply" type="button">Apply<\/button>/, "the page shows the reviewer line from state.json and keeps Apply");
  const r = await fetch(`${url}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unchecked: ["shop-1", "about-1"], feedback: "keep the plan as is otherwise" }) });
  assert.equal(r.status, 200);
  const out = await live.done;
  assert.equal(out.code, 0, out.stdout + out.stderr);
  // The round's row, then the plan as a table: what is skipped is a row of its own once there is something to say.
  assert.ok(out.stdout.endsWith(["", "Plan review: skipped shop-1, about-1; restored shop-3", "", "  Planning  planner: fake (writer) · reviewer: fake · 1 round with your feedback", `    round 1  ${"2 suites, 4 cases in 2 calls".padEnd(31)}  ✔ approve  unchanged`, "", "  Plan  tests/plan.md", "    suites    2", "    cases     4", "    tiers     dev 2 · prod 2", "    priority  P0 1 · P1 2 · P2 1", "    status    0 of 4 written · 2 skipped", "    reviewer  approved after 1 round (3 model calls); evidence: unchanged", ""].join("\n")), out.stdout);
  assert.match(models.lastPrompt("planner"), /Feedback on your previous plan: keep the plan as is otherwise\n\nExcluded by the user on the plan review page \(do not plan these again\):\n- A guest sees the shop\n- A guest opens the about page\n/);
  const plan = parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8"));
  assert.deepEqual(plan.suites.flatMap((s) => s.cases.map((c) => [c.id, c.title, c.status])), [["shop-2", "A member adds a widget | 2 pack", "planned"], ["shop-3", "A guest reads about", "planned"], ["shop-1", "A guest sees the shop", "skipped"], ["about-1", "A guest opens the about page", "skipped"]], "the excluded cases stay in the plan as skipped, the about suite re-created from the previous plan; every case under the id the page showed it with");
  assert.match(await readFile(join(dir, "tests", "coverage.md"), "utf8"), /– `about-1` A guest opens the about page — skipped · P1/, "Apply refreshes the coverage");
  const calls = models.calls.length;
  const timed = await runCli(["plan", "review", "--port", "0", "--timeout", "0.001"], dir, { OMNIQA_NO_OPEN: "1" });
  assert.equal(timed.code, 0, timed.stdout + timed.stderr);
  assert.match(timed.stdout, /\(Apply writes the selection to tests\/plan\.md; Cancel or 0\.001 minutes leave it as it is\)\nPlan review: no selection applied \(timed out\)\n$/);
  assert.equal(models.calls.length, calls);
  assert.deepEqual(parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")), plan);
  // Apply without feedback, the common path: the selection is written and the README refreshed, with no planner round; the cases already skipped are sent unchecked again, so they stay skipped.
  const plain = runCliLive(["plan", "review", "--port", "0"], dir, { OMNIQA_NO_OPEN: "1" });
  const [, plainUrl] = await plain.waitFor(/^Plan review: open (http:\/\/127\.0\.0\.1:\d+\/) \(Apply writes the selection to tests\/plan\.md; Cancel or 30 minutes leave it as it is\)$/m);
  const callsBefore = models.calls.length;
  assert.equal((await fetch(`${plainUrl}apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unchecked: ["shop-3", "shop-1", "about-1"], feedback: "" }) })).status, 200);
  const plainOut = await plain.done;
  assert.equal(plainOut.code, 0, plainOut.stdout + plainOut.stderr);
  assert.match(await readFile(join(dir, "tests", "coverage.md"), "utf8"), /– `shop-3` A guest reads about — skipped · P1/, "Apply without feedback refreshes the coverage");
  assert.equal(models.calls.length, callsBefore, "no planner round without feedback");
  assert.ok(existsSync(join(dir, "tests", "plan.html")));
  assert.match((await runCli(["plan", "--help"], dir)).stdout, /omniqa plan review/);
  // What the planner left out is read from state.json for the page, the static one too.
  await recordPlan(dir, { verdict: "approve", rounds: 1, needsHuman: false, feedback: "", evidence: "unchanged", leftOut: ["Member orders: the login takes a password and the project has no test account. An account in .omniqa/test-accounts.yaml would allow it."] });
  assert.equal((await runCli(["plan", "review", "--static"], dir)).code, 0);
  assert.match(await readFile(join(dir, "tests", "plan.html"), "utf8"), /<\/details>\n<section class="leftout" aria-label="Left out">\n<span class="eyebrow">Left out<\/span>\n<ol>\n<li>Member orders: the login takes a password and the project has no test account\. An account in \.omniqa\/test-accounts\.yaml would allow it\.<\/li>\n<\/ol>\n<\/section>\n/);
});

test("in a browser, the id column is as wide as the page's longest id: the id of a suite with a long slug ends before its case's title begins, and the columns still line up from group to group", async () => {
  const plan = makePlan();
  plan.suites[1]!.cases[0]!.id = "landing-navigation-12";
  const html = renderPlanPage(plan, { interactive: true });
  assert.match(html, /\ncol\.c-id\{width:max\(104px,21ch \+ 20px\)\}\n/);
  assert.match(renderPlanPage(makePlan(), { interactive: true }), /\ncol\.c-id\{width:max\(104px,7ch \+ 20px\)\}\n/, "short ids keep the width the column had");
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    // Every level open: a row has a place once its tier, its kind and its group are.
    const seen = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-in]")].map((el) => (el.hidden = false)) && [...document.querySelectorAll("details")].map((d) => (d.open = true)) && [...document.querySelectorAll("tbody tr")].map((tr) => {
      const text = document.createRange();
      text.selectNodeContents(tr.querySelector("td.id") as Element);
      return { id: text.toString(), spare: Math.floor((tr.querySelector("td.case label") as Element).getBoundingClientRect().left - text.getBoundingClientRect().right), column: Math.round((tr.querySelector("td.id") as Element).getBoundingClientRect().width) };
    }));
    assert.deepEqual(seen.map((s) => s.id), ["shop-2", "shop-3", "shop-1", "landing-navigation-12"]);
    for (const s of seen) assert.ok(s.spare >= 16, `${s.id} ends ${s.spare}px before its title`);
    assert.equal(new Set(seen.map((s) => s.column)).size, 1, "one width for the id column of every group");
  } finally {
    await browser.close();
  }
});

/** `p`, or an error after `ms`. */
const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(what)), ms).unref())]);

test("in a browser, a tag's field renames it on every case as it is typed: a name that is no tag is marked and not kept, Escape drops what was typed, two tags given one name are one group, and Apply posts the renames", async () => {
  const review = await startReviewServer(taggedPlan());
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(review.url);
    /** What a hand does to a tag's field, then what the page shows: the fields, the tags on the cards of the kinds, the tag that heads each group, the tags a case says besides its group's, the hint. */
    const act = (tag: string, steps: { type?: string; key?: string; blur?: true }[]) => page.evaluate((hand: { tag: string; steps: { type?: string; key?: string; blur?: true }[] }) => {
      const input = [...document.querySelectorAll<HTMLInputElement>("input.tagname")].find((i) => i.dataset.tag === hand.tag) as HTMLInputElement;
      input.focus();
      for (const step of hand.steps) {
        if (step.type !== undefined) {
          input.value = step.type;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        if (step.key !== undefined) input.dispatchEvent(new KeyboardEvent("keydown", { key: step.key, bubbles: true }));
        if (step.blur === true) input.blur();
      }
      return {
        fields: [...document.querySelectorAll<HTMLElement>(".pill")].map((p) => `${(p.querySelector("input") as HTMLInputElement).value} ${p.querySelector("b")?.textContent}${["bad", "renamed", "same"].filter((c) => p.classList.contains(c)).map((c) => ` ${c}`).join("")}`),
        cards: [...document.querySelectorAll<HTMLElement>(".card .taglist")].map((line) => [...line.querySelectorAll<HTMLElement>(".tag")].filter((el) => !el.hidden).map((el) => el.textContent).join(" ")),
        groups: [...document.querySelectorAll<HTMLElement>("details.group summary .slug")].map((el) => el.textContent),
        also: [...document.querySelectorAll<HTMLElement>(".also")].map((line) => (line.hidden ? "" : [...line.querySelectorAll<HTMLElement>(".tag")].filter((el) => !el.hidden).map((el) => el.textContent).join(" "))),
        hint: document.getElementById("hint")?.textContent,
        note: [...document.querySelectorAll<HTMLElement>(".tags .note")].filter((el) => !el.hidden).map((el) => el.textContent).join(""),
      };
    }, { tag, steps });
    // A name of the form heads its groups at once, under every tier, on the cards too, and the example of the note follows it.
    const typed = await act("@shop", [{ type: "@store" }]);
    assert.deepEqual(typed.fields, ["@store 2 renamed", "@cart 1", "@about 1"]);
    assert.deepEqual([typed.groups, typed.also, typed.cards], [["@store", "@about", "@store", "@about"], ["@cart"], ["@store @about", "@store @about"]]);
    assert.match(typed.hint ?? "", /^1 unchecked case will be marked skipped\. 1 tag renamed\. /);
    assert.equal(typed.note, "Click a name to rename the tag on every case. A tag is a group of tests: omniqa test @store runs the ones that carry it.");
    // A name that is no tag is marked, said why, and not kept: the groups keep the last good name, and the field has it again once it is left.
    const bad = await act("@shop", [{ type: "Store Front" }]);
    assert.deepEqual([bad.fields[0], bad.groups[0], bad.note], ["Store Front 2 bad renamed", "@store", "A tag is @ and lowercase letters, digits and dashes: @auth, @check-out."]);
    assert.deepEqual((await act("@shop", [{ type: "Store Front" }, { blur: true }])).fields, ["@store 2 renamed", "@cart 1", "@about 1"]);
    // Escape drops what was typed since the field was entered.
    const dropped = await act("@about", [{ type: "@info" }, { key: "Escape" }]);
    assert.deepEqual([dropped.fields[2], dropped.groups[3]], ["@about 1", "@about"]);
    // Two tags given one name are one group: a case no longer says it besides its group's, both fields count the group, and the one that took the name is dimmed.
    const merged = await act("@cart", [{ type: "@store" }, { key: "Enter" }]);
    assert.deepEqual(merged.fields, ["@store 2 renamed", "@store 2 renamed same", "@about 1"]);
    assert.deepEqual([merged.groups, merged.also], [["@store", "@about", "@store", "@about"], [""]]);
    assert.match(merged.hint ?? "", /2 tags renamed\. /);
    await page.evaluate(() => (document.getElementById("apply") as HTMLElement).click());
    assert.deepEqual(await withTimeout(review.outcome, 5000, "Apply did not reach the server"), { kind: "applied", unchecked: ["shop-3"], feedback: "", renames: { "@shop": "@store", "@cart": "@store" }, devices: {} });
  } finally {
    await browser.close();
    await review.close();
  }
});

test("in a browser, a device's toggle under a case takes the device off the case and puts it back, in the accent's colour while it is on and with no box in it; a group's toggle sets the device for the group's cases without folding the group; a case whose last device is taken off is unchecked, and checked again it runs on every device; the Space key does what a click does; Apply posts the devices of the cases that changed", async () => {
  const plan = makePlan();
  plan.suites[0]!.cases[2]!.status = "planned";
  const review = await startReviewServer(plan, { devices: ["desktop", "mobile"] });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(`${review.url}#dev/e2e`);
    /** The dev group (g0: shop-2 and shop-3) as the page shows it: each case's toggles, the group's own (`some` where only some of its cases run on the device), the summary's counts, the cases' boxes, whether the group is unfolded, the hint. */
    const seen = () => page.evaluate(() => {
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- the page runs this function: its scope is all it has there
      const state = (i: HTMLInputElement): string => (i.checked ? (i.indeterminate ? "some" : "on") : "off") + (i.disabled ? " disabled" : "");
      return {
        cases: [...document.querySelectorAll<HTMLInputElement>('input.dev[data-group="g0"]')].map((i) => `${i.dataset.case} ${i.dataset.device} ${state(i)}`),
        group: [...document.querySelectorAll<HTMLInputElement>('input.devall[data-group="g0"]')].map(state),
        counts: [...document.querySelectorAll<HTMLElement>("[data-dev]")].map((el) => el.textContent),
        boxes: [...document.querySelectorAll<HTMLInputElement>('tr[data-group="g0"] input.case')].map((b) => b.checked),
        open: (document.querySelector('details.group[data-group="g0"]') as HTMLDetailsElement).open,
        hint: document.getElementById("hint")?.textContent,
      };
    });
    const tap = (id: string, device: string): Promise<void> => page.locator(`label.dv:has(input.dev[data-case="${id}"][data-device="${device}"])`).click();
    const tapGroup = (device: string): Promise<void> => page.locator(`details[data-group="g0"] summary label.dv:has(input[data-device="${device}"])`).click();
    await page.locator('tr[data-group="g0"] label.dv').first().waitFor();
    assert.deepEqual(await seen(), { cases: ["shop-2 desktop on", "shop-2 mobile on", "shop-3 desktop on", "shop-3 mobile on"], group: ["on", "on"], counts: ["4", "4"], boxes: [true, true], open: true, hint: "" }, "a row that names no device runs on both");
    await tap("shop-2", "mobile");
    assert.deepEqual(await seen(), { cases: ["shop-2 desktop on", "shop-2 mobile off", "shop-3 desktop on", "shop-3 mobile on"], group: ["on", "some"], counts: ["4", "3"], boxes: [true, true], open: true, hint: "The devices of 1 case changed. " }, "a click on a device's name takes it off the case");
    // The name is the toggle: its colour says whether the case runs there, and the box it stands for is not drawn.
    const look = await page.evaluate(() => [...document.querySelectorAll<HTMLInputElement>('input.dev[data-case="shop-2"]')].map((i) => [getComputedStyle(i.parentElement as HTMLElement).color, getComputedStyle(i).opacity]));
    assert.deepEqual(look, [["rgb(96, 165, 250)", "0"], ["rgb(139, 149, 165)", "0"]], "on in the accent's colour, off in the muted one");
    await tapGroup("mobile");
    assert.deepEqual(await seen(), { cases: ["shop-2 desktop on", "shop-2 mobile on", "shop-3 desktop on", "shop-3 mobile on"], group: ["on", "on"], counts: ["4", "4"], boxes: [true, true], open: true, hint: "" }, "a group's toggle that some of its cases have puts the device on all of them, and the group stays unfolded");
    await tapGroup("mobile");
    assert.deepEqual(await seen(), { cases: ["shop-2 desktop on", "shop-2 mobile off", "shop-3 desktop on", "shop-3 mobile off"], group: ["on", "off"], counts: ["4", "2"], boxes: [true, true], open: true, hint: "The devices of 2 cases changed. " }, "and once more takes it off them");
    await tapGroup("desktop");
    assert.deepEqual((await seen()).cases, ["shop-2 desktop on", "shop-2 mobile off", "shop-3 desktop on", "shop-3 mobile off"], "a group's toggle drops no case: the device stays on the cases that run on it alone");
    await tap("shop-3", "desktop");
    assert.deepEqual(await seen(), { cases: ["shop-2 desktop on", "shop-2 mobile off", "shop-3 desktop off disabled", "shop-3 mobile off disabled"], group: ["on", "off"], counts: ["3", "2"], boxes: [true, false], open: true, hint: "1 unchecked case will be marked skipped. The devices of 1 case changed. " }, "a case whose last device is taken off is unchecked, and an unchecked case's toggles rest");
    await page.locator("#c-shop-3").check();
    assert.deepEqual(await seen(), { cases: ["shop-2 desktop on", "shop-2 mobile off", "shop-3 desktop on", "shop-3 mobile on"], group: ["on", "some"], counts: ["4", "3"], boxes: [true, true], open: true, hint: "The devices of 1 case changed. " }, "checked again with no device, it runs on every device");
    // The keyboard reaches a toggle as it reaches a box.
    await page.evaluate(() => (document.querySelector('input.dev[data-case="shop-3"][data-device="desktop"]') as HTMLElement).focus());
    await page.keyboard.press("Space");
    assert.deepEqual((await seen()).cases, ["shop-2 desktop on", "shop-2 mobile off", "shop-3 desktop off", "shop-3 mobile on"]);
    await page.evaluate(() => (document.getElementById("apply") as HTMLElement).click());
    assert.deepEqual(await withTimeout(review.outcome, 5000, "Apply did not reach the server"), { kind: "applied", unchecked: [], feedback: "", renames: {}, devices: { "shop-2": ["desktop"], "shop-3": ["mobile"] } });
    await page.getByText("Applied: 0 cases unchecked, the devices of 2 cases changed; omniqa goes on in the terminal. You can close this tab.").waitFor();
  } finally {
    await browser.close();
    await review.close();
  }
});

test("in a browser, the page of a round with feedback opens where its new cases are when they stand under one kind, and a case named in the round's block opens the way to its row; new cases under two kinds leave the page at its cards", async () => {
  const review = await startReviewServer(taggedPlan(), { page: { round: { added: ["shop-2"], dropped: ["A guest opens the terms"] } } });
  const two = await startReviewServer(taggedPlan(), { page: { round: { added: ["shop-2", "about-1"], dropped: [] } } });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const seen = () => page.evaluate(() => ({
      shown: [...document.querySelectorAll<HTMLElement>("[data-in]")].filter((el) => !el.hidden).map((el) => el.dataset.in),
      open: [...document.querySelectorAll<HTMLDetailsElement>(".leaf:not([hidden]) details.group")].map((d) => d.open),
      hash: location.hash,
    }));
    const shows = async (want: Awaited<ReturnType<typeof seen>>, why: string): Promise<void> => {
      for (let i = 0; i < 100 && JSON.stringify(await seen()) !== JSON.stringify(want); i++) await sleep(20);
      assert.deepEqual(await seen(), want, why);
    };
    await page.goto(review.url);
    await shows({ shown: ["dev", "dev/e2e"], open: [true, false], hash: "#dev/e2e" }, "two tiers, and the page opens the one kind the new case stands under, its group open");
    // Somewhere else, with the case's group shut: its link in the block brings the page back to its row.
    await page.locator('details.group[data-group="g0"] summary .name').click();
    await page.locator('a.card[data-open="prod"]').click();
    await shows({ shown: ["prod", "prod/e2e"], open: [false, false], hash: "#prod" }, "the reader went elsewhere");
    await page.locator('a[data-case="shop-2"]').click();
    await shows({ shown: ["dev", "dev/e2e"], open: [true, false], hash: "#dev/e2e" }, "the link opens the tier, the kind and the group of its case");
    assert.equal(await page.evaluate(() => document.getElementById("c-shop-2")!.closest("tr")!.classList.contains("flash")), true, "and the row is pointed out");
    await page.goto(two.url);
    await shows({ shown: [], open: [], hash: "" }, "new cases under two kinds: the cards say where they are, and the page opens neither");
  } finally {
    await browser.close();
    await review.close();
    await two.close();
  }
});

test("in a browser, a tier's card opens the cards of its kinds and a kind's card its groups, each pointing up at the card that opened it; a group unfolds its cases on a click, and its box selects them without folding it; one tier is open by itself, and the address keeps the place", async () => {
  // dev with two kinds (two groups of e2e cases, one of api), prod with one.
  const plan = taggedPlan();
  plan.suites[0]!.cases.push({ ...plan.suites[0]!.cases[1]!, id: "shop-4", title: "GET /api/cart lists the cart", type: "api", tags: ["@shop"], mutating: false });
  const review = await startReviewServer(plan);
  const dev = makePlan();
  const one = await startReviewServer({ ...dev, suites: [{ ...dev.suites[0]!, tiers: ["dev"], cases: dev.suites[0]!.cases.slice(1) }] });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(review.url);
    interface Seen { on: (string | undefined)[]; shown: (string | undefined)[]; open: boolean[]; hash: string }
    const seen = (): Promise<Seen> => page.evaluate(() => ({
      on: [...document.querySelectorAll<HTMLElement>(".card.on")].map((a) => a.dataset.open),
      shown: [...document.querySelectorAll<HTMLElement>("[data-in]")].filter((el) => !el.hidden).map((el) => el.dataset.in),
      open: [...document.querySelectorAll<HTMLDetailsElement>(".leaf:not([hidden]) details.group")].map((d) => d.open),
      hash: location.hash,
    }));
    /** The page once it shows `want`: a click on a card changes the address, and the page follows in its own turn. */
    const settled = async (want: Seen): Promise<Seen> => {
      for (let i = 0; i < 100 && JSON.stringify(await seen()) !== JSON.stringify(want); i++) await sleep(20);
      return seen();
    };
    const shows = async (want: Seen, why: string): Promise<void> => assert.deepEqual(await settled(want), want, why);
    await shows({ on: [], shown: [], open: [], hash: "" }, "two tiers: their cards alone at first");
    await page.locator('a.card[data-open="dev"]').click();
    await shows({ on: ["dev"], shown: ["dev"], open: [], hash: "#dev" }, "a tier's card opens the cards of its kinds, and no cases yet where it has two");
    const pointer = (where: string): Promise<string> => page.evaluate((w: string) => (document.querySelector(`[data-in="${w}"]`) as HTMLElement).style.getPropertyValue("--at"), where);
    assert.match(await pointer("dev"), /^\d+(\.\d+)?px$/, "what a tier's card opened knows where the card's middle is, to point up at it");
    await page.locator('a.card[data-open="dev/e2e"]').click();
    await shows({ on: ["dev", "dev/e2e"], shown: ["dev", "dev/e2e"], open: [false, false], hash: "#dev/e2e" }, "a kind's card opens its groups, shut");
    assert.match(await pointer("dev/e2e"), /^\d+(\.\d+)?px$/, "and so do a kind's groups");
    const group = page.locator('details.group[data-group="g0"]');
    await group.locator("summary .name").click();
    await group.locator("summary input").uncheck();
    assert.deepEqual([await group.evaluate((d: HTMLDetailsElement) => d.open), await group.locator("summary .tally").innerText(), await group.locator("tbody tr").count()], [true, "0 of 1 selected", 1], "a click on a group's line unfolds its cases, and its box unchecks them without folding it");
    await page.locator('a.card[data-open="prod"]').click();
    await shows({ on: ["prod", "prod/e2e"], shown: ["prod", "prod/e2e"], open: [false, false], hash: "#prod" }, "the other tier's card closes this one; its one kind is open by itself");
    await page.goto(`${review.url}#dev/api`);
    await shows({ on: ["dev", "dev/api"], shown: ["dev", "dev/api"], open: [true], hash: "#dev/api" }, "the address opens a tier and a kind, and a kind's one group is open");
    await page.goto(one.url);
    await shows({ on: ["dev", "dev/e2e"], shown: ["dev", "dev/e2e"], open: [true], hash: "" }, "one tier is open by itself, down to its one kind and its one group");
  } finally {
    await browser.close();
    await review.close();
    await one.close();
  }
});

test("in a browser, Approve and Cancel post the selection and close the tab the opener made; a tab with history, which the browser will not close, keeps the done message", async () => {
  const browser = await launchBrowser();
  const servers: ReviewServer[] = [];
  const start = async (o?: Parameters<typeof startReviewServer>[1]) => {
    const s = await startReviewServer(makePlan(), o);
    servers.push(s);
    return s;
  };
  try {
    const context = await browser.newContext();
    // The opener's tab: a target created on the url holds one history entry, which lets the page's script close it (the driver's own pages start on about:blank, which adds one), so it is driven over its session; a click through the DOM carries the user gesture Runtime.evaluate grants.
    const openTab = async (url: string) => {
      const { targetId } = await browser.connection.send("Target.createTarget", { url, browserContextId: context.id });
      const { sessionId } = await browser.connection.send("Target.attachToTarget", { targetId, flatten: true });
      const session = browser.connection.session(sessionId);
      const run = async (expression: string): Promise<unknown> => {
        const { result, exceptionDetails } = await session.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
        if (exceptionDetails !== undefined) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      };
      // Target.createTarget answers before the navigation commits, and the initial about:blank is already "complete": wait for the url's own document.
      while ((await run(`document.readyState === "complete" && location.href.startsWith(${JSON.stringify(url)})`)) !== true) await sleep(20);
      const closed = new Promise<void>((resolve) => {
        const off = browser.connection.on("Target.targetDestroyed", (e) => {
          if (e.targetId !== targetId) return;
          off();
          resolve();
        });
      });
      const click = (selector: string, text?: string): Promise<unknown> => run(`[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => ${text === undefined ? "true" : `e.textContent.trim() === ${JSON.stringify(text)}`}).click()`);
      return { click, closed: withTimeout(closed, 5_000, `the tab ${url} did not close`) };
    };
    const approve = await start({ page: { approval: true } });
    const tab = await openTab(approve.url);
    await tab.click('input.case[data-id="shop-2"]');
    await tab.click("button", "Approve");
    assert.deepEqual(await approve.outcome, { kind: "applied", unchecked: ["shop-2", "shop-3"], feedback: "", renames: {}, devices: {} });
    await tab.closed;
    const cancel = await start();
    const second = await openTab(cancel.url);
    await second.click("button", "Cancel");
    assert.deepEqual(await cancel.outcome, { kind: "cancelled" });
    await second.closed;
    // The url pasted into a tab with history: scripts may not close it, so the message stays and the controls are disabled.
    const kept = await start();
    const third = await context.newPage();
    await third.goto(kept.url);
    await third.goto(`${kept.url}?again`);
    await third.getByRole("button", { name: "Apply" }).click();
    assert.deepEqual(await kept.outcome, { kind: "applied", unchecked: ["shop-3"], feedback: "", renames: {}, devices: {} });
    await third.getByText("Applied: 1 case unchecked; omniqa goes on in the terminal. You can close this tab.").waitFor();
    assert.equal(await third.getByRole("button", { name: "Apply" }).evaluate((b: HTMLButtonElement) => b.disabled), true);
    assert.equal(third.isClosed(), false);
    // The summary and the tallies of a tier, a kind and a group follow the boxes, a group's box toggles its cases, and the button says what a click does once feedback is typed.
    const live = await start({ page: { approval: true } });
    const fourth = await context.newPage();
    await fourth.goto(`${live.url}#prod/e2e`);
    const read = (selector: string): Promise<string> => fourth.locator(selector).innerText();
    assert.deepEqual([await read(".bar .sel"), await read("#tally-g0"), await read("#tier-prod"), await read("#prio-P1")], ["3 of 4 cases selected", "1 of 2 selected", "2", "1"]);
    assert.deepEqual([await read('[data-tally="dev"]'), await read('[data-tally="dev e2e"]'), await read('[data-tally="prod"]')], ["1 of 2 selected", "1 of 2 selected", "2 of 2 selected"]);
    assert.equal(await fourth.locator("#counts").textContent(), "3 of 4 cases checked — dev 1 of 2, prod 2 of 2; P0 1 of 1, P1 1 of 2, P2 1 of 1");
    await fourth.locator('input.group[data-group="g2"]').uncheck();
    assert.deepEqual([await read(".bar .sel"), await read("#tally-g2"), await read('[data-tally="prod"]'), await read("#tier-prod"), await read("#hint")], ["2 of 4 cases selected", "0 of 1 selected", "1 of 2 selected", "1", "2 unchecked cases will be marked skipped. Approving lets omniqa go on in the terminal."]);
    assert.equal(await fourth.locator('tr[data-group="g2"]').evaluate((r: HTMLElement) => r.classList.contains("off")), true);
    await fourth.locator("#feedback").fill("add a case for the cart");
    assert.deepEqual([await read("#apply"), await read("#hint")], ["Send feedback", "2 unchecked cases will be marked skipped. The planner revises the plan with your feedback and it opens here again."]);
    await fourth.locator("#feedback").fill("");
    assert.equal(await read("#apply"), "Approve");
  } finally {
    await Promise.all(servers.map((s) => s.close()));
    await browser.close();
  }
});
