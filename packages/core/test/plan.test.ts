import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "../src/schema.ts";
import { ACCEPTED_FILE, addCases, applyReview, buildPlan, readAccepted, carryStatuses, CASE_STATUSES, CASE_TYPES, caseTier, checkPlan, draftProblems, fileKind, fileTier, leftOutLines, markedDevices, MAX_LEFT_OUT, parsePlan, planDevices, setDevices, PLAN_SCHEMA, planPath, readPlan, renameTags, renderPlan, renderPlanSummary, suiteFile, summarizePlan, tagOption, testTitle, writePlan, type Plan, type PlanDraft } from "../src/plan.ts";

const draft: PlanDraft = {
  suites: [
    {
      slug: "discover",
      title: "Discover and browse",
      cases: [
        { title: "A guest sees characters on the discover page", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: false, preconditions: "none", knowledge: ["crawl/discover.md › Page", "repos/web/map.md › Routes"], routes: ["/discover"] },
        { title: "A member favourites a character", type: "e2e", priority: "P1", tier: "dev", tags: [], mutating: true, preconditions: "account free (member)", knowledge: ["crawl/characters.md"], routes: ["/characters", "/characters/{id}"] },
      ],
    },
    { slug: "api-chips", title: "Chips API", cases: [{ title: "GET /api/v1/chips lists the packages", type: "api", priority: "P2", tier: "dev", tags: [], mutating: false, preconditions: "none", knowledge: ["repos/web/map.md › API endpoints"], routes: [] }] },
  ],
};
const header = { product: "Shop", date: "2026-10-17", productCommit: "web 9d7af12" };
const ctx = { scope: { api: true }, environments: { staging: { tier: "dev" as const, mutations: true }, production: { tier: "prod" as const, mutations: false } } };

test("buildPlan assigns ids and status, renderPlan writes one table per suite, parsePlan reads it back", async () => {
  assert.deepEqual(validate(PLAN_SCHEMA, draft), []);
  // the title's example is an action and its reaction: a "sees" example invited presence checks
  assert.match(JSON.stringify(PLAN_SCHEMA), /naming the actor, the action and the outcome, e\.g\. A guest opens a product from the search page and lands on its page"/);
  assert.deepEqual(validate(PLAN_SCHEMA, { suites: [{ slug: "a", title: "A", cases: [{ title: "t", type: "ui", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: [], routes: [] }] }] }), ["$.suites[0].cases[0].type must be one of e2e, api"]);
  const plan = buildPlan(draft, header);
  assert.deepEqual(plan.suites.map((s) => s.cases.map((c) => [c.id, c.status])), [[["discover-1", "planned"], ["discover-2", "planned"]], [["api-chips-1", "planned"]]]);
  const text = renderPlan(plan);
  assert.match(text, /^# Test plan: Shop\n\n- product: Shop\n- date: 2026-10-17\n- product commit: web 9d7af12\n\n/);
  assert.match(text, /\n## discover — Discover and browse\n\nTiers: dev, prod\n\n\| id \| title \| type \| priority \| tiers \| tags \| devices \| mutates \| preconditions \| knowledge \| routes \| status \| file \|\n\|---\|---\|---\|---\|---\|---\|---\|---\|---\|---\|---\|---\|---\|\n\| discover-1 \| A guest sees characters on the discover page \| e2e \| P0 \| prod \| none \| none \| read-only \| none \| crawl\/discover\.md › Page; repos\/web\/map\.md › Routes \| \/discover \| planned \| none \|\n/);
  assert.match(text, /\n\| api-chips-1 \| GET \/api\/v1\/chips lists the packages \| api \| P2 \| dev \| none \| none \| read-only \| none \| repos\/web\/map\.md › API endpoints \| none \| planned \| none \|\n/);
  assert.deepEqual(parsePlan(text), plan);
  assert.deepEqual(checkPlan(plan, ctx), []);
  const dir = await mkdtemp(join(tmpdir(), "omniqa-plan-"));
  const file = planPath(join(dir, "tests"));
  assert.equal(await readPlan(file), undefined);
  await writePlan(file, plan);
  assert.deepEqual(await readPlan(file), plan);
});

test("a draft may say what it leaves out: a list of lines beside the suites, each kept as one line and eight at most; the plan's file does not carry them", () => {
  const leftOut = ["Member orders: the login takes a password and the project has no test account. An account in .omniqa/test-accounts.yaml would allow it."];
  assert.deepEqual(validate(PLAN_SCHEMA, { ...draft, leftOut }), []);
  assert.deepEqual(validate(PLAN_SCHEMA, { ...draft, leftOut: [] }), []);
  assert.deepEqual(PLAN_SCHEMA.required, ["suites"], "a draft that leaves nothing out says nothing of it");
  assert.deepEqual(validate(PLAN_SCHEMA, { ...draft, leftOut: "none" }), ["$.leftOut must be an array"]);
  assert.deepEqual(validate(PLAN_SCHEMA, { ...draft, leftOut: [{ what: "orders" }] }), ["$.leftOut[0] must be a string"]);
  assert.match(String(PLAN_SCHEMA.properties?.leftOut?.description), /^At most 8 lines/);
  assert.equal(MAX_LEFT_OUT, 8);
  assert.deepEqual(leftOutLines({ leftOut: [" Checkout on prod:\n  prod is read-only. ", "", "  \n", ...leftOut] }), ["Checkout on prod: prod is read-only.", ...leftOut], "a line break within a line is a space, and an empty line is none");
  assert.deepEqual(leftOutLines({ leftOut: Array.from({ length: 11 }, (_, i) => `line ${i + 1}`) }), ["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"]);
  assert.deepEqual([leftOutLines({}), leftOutLines({ leftOut: [] })], [[], []]);
  // tests/plan.md is the suites alone: its format is as it was.
  assert.equal(renderPlan(buildPlan({ ...draft, leftOut }, header)), renderPlan(buildPlan(draft, header)));
});

test("tests/accepted-cases.yaml names the cases that are taken as they are, each by its id with the reason: no file is no accepted case, and a file that says anything else is an error that names it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-accepted-"));
  assert.equal(ACCEPTED_FILE, "accepted-cases.yaml");
  assert.deepEqual(await readAccepted(dir), {});
  await writeFile(join(dir, ACCEPTED_FILE), "# how the product is meant to work\naccess-2: Two accounts of one workspace read that workspace.\nshop-4: \"The cart keeps a guest's items: by design.\"\n");
  assert.deepEqual(await readAccepted(dir), { "access-2": "Two accounts of one workspace read that workspace.", "shop-4": "The cart keeps a guest's items: by design." });
  await writeFile(join(dir, ACCEPTED_FILE), "# nothing accepted yet\n");
  assert.deepEqual(await readAccepted(dir), {});
  for (const written of ["- access-2\n", "access-2:\n", "access-2: [a, b]\n", "access-2: 3\n", "access-2: by design\n  and more: {\n"]) {
    await writeFile(join(dir, ACCEPTED_FILE), written);
    await assert.rejects(readAccepted(dir), /accepted-cases\.yaml: .*a case's id and the reason it is accepted \(access-2: "The workspace is shared by design\."\)/s, written);
  }
});

test("a title is one line of the plan, whatever a planner wrote into it: a suite title with a line break reads back as the same one suite, never as a row of its own with an id and a file", () => {
  const forged = "Shop\n\n| shop-99 | Forged | e2e | P0 | dev | read-only | none | crawl/home.md | / | written | ../../outside.e2e.ts |";
  const made = buildPlan({ suites: [{ ...draft.suites[0]!, title: forged }] }, header);
  assert.equal(made.suites[0]!.title.includes("\n"), false, "the plan itself holds one line");
  const read = parsePlan(renderPlan({ ...made, suites: [{ ...made.suites[0]!, title: forged }] }));
  assert.deepEqual(read.suites.map((s) => [s.slug, s.cases.map((c) => [c.id, c.file])]), made.suites.map((s) => [s.slug, s.cases.map((c) => [c.id, c.file])]), "a plan built before the fix renders safely too");
  assert.equal(read.suites[0]!.title.includes("\n"), false);
});

test("parsePlan tolerates hand edits: reordered and missing columns, bold, backticks, spacing, a note section, an escaped pipe", () => {
  const edited = `# Test plan: Shop\n\n- Product: Shop\n- date: 2026-10-18\n\n## Notes\n\nKeep the checkout out of production.\n\n## checkout: Checkout flow\n\n| title | priority | type | tiers | mutates | routes | knowledge |\n| :--- | --- | --- | --- | --- | --- | --- |\n| **A member buys chips \\| 10 pack** | p0 | e2e | dev | yes | \`/chips\`, /chips/buy | crawl/chips.md › Forms |\n|  Chips history loads | P2 |  | dev production | readonly | /chips/history | crawl/chips__history.md |\n`;
  const plan = parsePlan(edited);
  assert.equal(plan.product, "Shop");
  assert.equal(plan.date, "2026-10-18");
  assert.equal(plan.productCommit, undefined);
  assert.deepEqual(plan.suites.map((s) => [s.slug, s.title, s.tiers]), [["checkout", "Checkout flow", ["dev", "prod"]]]);
  assert.deepEqual(plan.suites[0]!.cases[0], { id: "checkout-1", title: "A member buys chips | 10 pack", type: "e2e", priority: "P0", tiers: ["dev"], mutating: true, preconditions: "", knowledge: ["crawl/chips.md › Forms"], routes: ["/chips", "/chips/buy"], status: "planned" });
  assert.deepEqual(plan.suites[0]!.cases[1], { id: "checkout-2", title: "Chips history loads", type: "e2e", priority: "P2", tiers: ["dev", "prod"], mutating: false, preconditions: "", knowledge: ["crawl/chips__history.md"], routes: ["/chips/history"], status: "planned" });
  assert.deepEqual(parsePlan(renderPlan(plan)), plan, "a hand-edited plan survives a rewrite");
  // A row added by hand without an id takes its suite's next free number, wherever it stands and wherever that suite's numbers sit:
  // after a re-plan the ids of a suite are no longer its rows counted, and a case that moved kept its id in another suite.
  const gaps = "# Test plan: Shop\n\n## checkout — Checkout\n\n| id | title | priority |\n|---|---|---|\n| cart-7 | A guest pays | P0 |\n| | A guest gets a receipt | P1 |\n\n## cart — Cart\n\n| id | title | priority |\n|---|---|---|\n| cart-1 | A guest adds a widget | P0 |\n| | A guest sees the total | P1 |\n| cart-3 | A guest empties the cart | P1 |\n| cart-4 | A guest saves the cart | P1 |\n| | A guest shares the cart | P2 |\n";
  assert.deepEqual(parsePlan(gaps).suites.map((s) => s.cases.map((c) => c.id)), [["cart-7", "checkout-1"], ["cart-1", "cart-8", "cart-3", "cart-4", "cart-9"]]);
  assert.deepEqual(parsePlan(renderPlan(parsePlan(gaps))), parsePlan(gaps));
  assert.throws(() => parsePlan("# Test plan: X\n\n## a — A\n\n| id | title | priority |\n|---|---|---|\n| a-1 | t | P9 |\n"), /^Error: plan\.md: suite "a", row 1: priority must be one of P0, P1, P2$/);
  assert.throws(() => parsePlan("# Test plan: X\n\n## a — A\n\n| id | title | priority |\n|---|---|---|\n| a-1 | t | P0 |\n| a-1 | u | P0 |\n"), /plan\.md: suite "a", row 2: duplicate id "a-1"/);
  assert.throws(() => parsePlan("# Test plan: X\n\n## a — A\n\n| id | title | priority | mutates |\n|---|---|---|---|\n| a-1 | t | P0 | maybe |\n"), /plan\.md: suite "a", row 1: mutates must be read-only or mutating/);
  assert.throws(() => parsePlan("nothing here"), /plan\.md: no "# Test plan: <product>" title/);
  // A file saved with Windows line ends is the same plan: it failed with "no title", a line's end not being part of it.
  assert.deepEqual(parsePlan(edited.replaceAll("\n", "\r\n")), plan);
});

test("a rewrite of plan.md keeps what a hand added to it: a note above the suites and in a suite, a column of one's own, a section that is no suite; the file says 'Edit by hand freely', and the next write deleted all of them", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "omniqa-plan-")), "tests", "plan.md");
  await writePlan(file, buildPlan({ suites: [{ slug: "checkout", title: "Checkout flow", cases: [{ title: "A member buys chips", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: true, preconditions: "", knowledge: ["crawl/chips.md"], routes: ["/chips"] }, { title: "Chips history loads", type: "e2e", priority: "P2", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/chips.md"], routes: ["/chips"] }] }] }, { product: "Shop", date: "2026-10-18" }));
  // By hand: a line under the intro, a section of notes, a line before and one after the suite's table, a column.
  const written = await readFile(file, "utf8");
  const edited = written
    .replace("\n## checkout", "\nOwner: the QA guild.\n\n## Notes\n\nKeep the checkout out of production.\n\n- [ ] ask about refunds\n\n## checkout")
    .replace("Tiers: dev\n", "Tiers: dev\n\nAsk Dana before changing these.\n")
    .replace(/(\| file \|)\n(\|[-|]+\|)\n([^\n]+\|)\n([^\n]+\|)\n/, "$1 owner |\n$2---|\n$3 dana \\| ops |\n$4 |\n\nSee the payments runbook.\n");
  assert.match(edited, /\| owner \|\n[^\n]+\n\| checkout-1 [^\n]+ dana \\\| ops \|\n/, "the fixture has its column");
  await writeFile(file, edited);
  // What omniqa write and omniqa plan add do: read, change, write.
  const plan = (await readPlan(file)) as Plan;
  plan.suites[0]!.cases[0]!.status = "written";
  const added = addCases(plan, [{ suite: "checkout", title: "A member gets a receipt", type: "e2e", priority: "P1", tier: "dev", tags: [] }]).plan;
  await writePlan(file, added);
  const text = await readFile(file, "utf8");
  assert.match(text, /\n\nOwner: the QA guild\.\n\n## checkout — Checkout flow\n\nTiers: dev\n\n\| id \|[^\n]+\| file \| owner \|\n[^\n]+\n\| checkout-1 \|[^\n]+\| written \| none \| dana \\\| ops \|\n\| checkout-2 \|[^\n]+\| {2}\|\n\| checkout-3 \|[^\n]+\| {2}\|\n\nAsk Dana before changing these\.\n\nSee the payments runbook\.\n\n## Notes\n\nKeep the checkout out of production\.\n\n- \[ \] ask about refunds\n$/);
  assert.deepEqual(parsePlan(text), added, "and it is the plan that was written");
  await writePlan(file, added);
  assert.equal(await readFile(file, "utf8"), text, "written again, the file is the same");
  // A plan written where there is no file, or over one of another plan, has nothing to keep and nothing to trip on.
  assert.equal(renderPlan(added), renderPlan(parsePlan(renderPlan(added))));
});

test("checkPlan names the structural problems: api without scope, a mutating production case, no reference, unknown tier, duplicate slug", () => {
  const plan = buildPlan(draft, header);
  assert.deepEqual(checkPlan(plan, { ...ctx, scope: { api: false } }), ["case api-chips-1 is an api case but scope.api is off in omniqa.config.ts"]);
  const bad: Plan = buildPlan({
    suites: [
      { slug: "discover", title: "A", cases: [{ title: "x", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: true, preconditions: "", knowledge: [], routes: ["/x"] }] },
      { slug: "discover", title: "B", cases: [{ title: "y", type: "e2e", priority: "P1", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: [], routes: [] }] },
      { slug: "Bad Slug", title: "C", cases: [{ title: "z", type: "e2e", priority: "P1", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["k"], routes: [] }] },
    ],
  }, header);
  // A Tiers line a hand wrote that leaves out the tier of one of its cases.
  bad.suites[2]!.tiers = ["dev"];
  assert.deepEqual(checkPlan(bad, { scope: { api: false }, environments: { staging: { tier: "dev", mutations: true }, production: { tier: "prod", mutations: false } } }), [
    "case discover-1 mutates on the production tier, whose environments are read-only (mutations: false); mark it read-only or drop prod from its tiers",
    'suite "discover" appears twice',
    "case discover-1 names no knowledge section or route",
    'suite "Bad Slug": slug must be lowercase letters, digits and dashes',
    "case Bad Slug-1: tier prod is not among the suite's tiers (dev)",
  ]);
  assert.deepEqual(checkPlan({ ...plan, suites: [] }, ctx), ["the plan has no suites"]);
  assert.deepEqual(checkPlan(plan, { ...ctx, environments: { staging: { tier: "dev", mutations: true } } }), ["case discover-1: no environment has tier prod"]);
  const allowed = buildPlan({ suites: [{ slug: "s", title: "S", cases: [{ title: "x", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: true, preconditions: "", knowledge: [], routes: ["/x"] }] }] }, header);
  assert.deepEqual(checkPlan(allowed, { scope: { api: false }, environments: { production: { tier: "prod", mutations: true } } }), []);
});

const signedIn = (tier: "dev" | "prod") => buildPlan({ suites: [{ slug: "s", title: "S", cases: [{ title: "x", type: "e2e", priority: "P0", tier, tags: [], mutating: false, preconditions: "account pro (member) with a subscription", knowledge: [], routes: ["/x"] }] }] }, header);

test("checkPlan refuses a case signed in as an account on a tier none of whose environments has it", () => {
  const where = { ...ctx, accounts: { pro: ["production"] } };
  assert.deepEqual(checkPlan(signedIn("dev"), where), ["case s-1 signs in as pro, which is on production only: no environment of the dev tier has it; plan it on a tier that has it, or with another account"]);
  assert.deepEqual(checkPlan(signedIn("prod"), where), []);
  assert.deepEqual(checkPlan(signedIn("dev"), ctx), [], "an account that names no environment is on every one");
});

test("summarizePlan counts by tier, priority, type and status; renderPlanSummary is one line", () => {
  const plan = buildPlan(draft, header);
  plan.suites[1]!.cases[0]!.status = "written";
  assert.deepEqual(summarizePlan(plan), { suites: 2, cases: 3, byTier: { dev: 2, prod: 1 }, byPriority: { P0: 1, P1: 1, P2: 1 }, byType: { e2e: 2, api: 1 }, byStatus: { planned: 2, written: 1, skipped: 0, "needs-human": 0 } });
  assert.equal(renderPlanSummary(plan), "2 suites, 3 cases (dev 2, prod 1; P0 1, P1 1, P2 1; e2e 2, api 1); 1 of 3 written");
});

test("statuses: a written case records its file in a file column, skipped and needs-human parse from hand edits, the summary counts them and checkPlan ignores a skipped case", async () => {
  assert.deepEqual(CASE_STATUSES, ["planned", "written", "skipped", "needs-human"]);
  const plan = buildPlan(draft, header);
  const [discover] = plan.suites as [Plan["suites"][number]];
  discover.cases[0]!.status = "written";
  discover.cases[0]!.file = "tests/discover.e2e.ts";
  discover.cases[1]!.status = "skipped";
  plan.suites[1]!.cases[0]!.status = "needs-human";
  plan.suites[1]!.cases[0]!.file = "tests/api/api-chips.api.ts";
  const text = renderPlan(plan);
  assert.match(text, /\| id \| title \| type \| priority \| tiers \| tags \| devices \| mutates \| preconditions \| knowledge \| routes \| status \| file \|\n/);
  assert.match(text, /\| discover-1 \| [^\n]* \| written \| tests\/discover\.e2e\.ts \|\n\| discover-2 \| [^\n]* \| skipped \| none \|\n/);
  assert.match(text, /\| api-chips-1 \| [^\n]* \| needs-human \| tests\/api\/api-chips\.api\.ts \|\n/);
  assert.deepEqual(parsePlan(text), plan);
  const edited = "# Test plan: Shop\n\n## a — A\n\n| id | title | priority | status | test file |\n|---|---|---|---|---|\n| a-1 | t | P0 | Needs-Human | `tests/a.e2e.ts` |\n| a-2 | u | P1 | skipped | |\n| a-3 | v | P1 | | |\n";
  assert.deepEqual(parsePlan(edited).suites[0]!.cases.map((c) => [c.status, c.file]), [["needs-human", "tests/a.e2e.ts"], ["skipped", undefined], ["planned", undefined]]);
  assert.throws(() => parsePlan("# Test plan: X\n\n## a — A\n\n| id | title | priority | status |\n|---|---|---|---|\n| a-1 | t | P0 | done |\n"), /status must be one of planned, written, skipped, needs-human/);
  assert.deepEqual(summarizePlan(plan).byStatus, { planned: 0, written: 1, skipped: 1, "needs-human": 1 });
  assert.equal(renderPlanSummary(plan), "2 suites, 3 cases (dev 2, prod 1; P0 1, P1 1, P2 1; e2e 2, api 1); 1 of 3 written, 1 skipped, 1 needs a human");
  plan.suites[1]!.cases[0]!.status = "planned";
  discover.cases[1]!.status = "needs-human";
  assert.equal(renderPlanSummary(plan), "2 suites, 3 cases (dev 2, prod 1; P0 1, P1 1, P2 1; e2e 2, api 1); 1 of 3 written, 1 needs a human");
  discover.cases[1]!.status = "written";
  assert.equal(renderPlanSummary(plan), "2 suites, 3 cases (dev 2, prod 1; P0 1, P1 1, P2 1; e2e 2, api 1); 2 of 3 written");
  const skippedBad = buildPlan({ suites: [{ slug: "s", title: "S", cases: [{ title: "x", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: true, preconditions: "", knowledge: [], routes: [] }] }] }, header);
  assert.equal(checkPlan(skippedBad, ctx).length, 2, "a planned case with two problems");
  skippedBad.suites[0]!.cases[0]!.status = "skipped";
  assert.deepEqual(checkPlan(skippedBad, ctx), [], "a skipped case is not checked");
  assert.equal(testTitle(discover.cases[0]!), "discover-1: A guest sees characters on the discover page");
  assert.equal(tagOption(discover.cases[0]!), "", "a case without tags has no option: its tier and kind are its folder's");
});

test("carryStatuses keeps the id, status and file of a case found again by its title, gives a new case the suite's next free number and re-appends a dropped skipped case to its suite; applyReview skips the unchecked and restores the re-checked", () => {
  const previous = buildPlan(draft, header);
  previous.suites[0]!.cases[0]!.status = "written";
  previous.suites[0]!.cases[0]!.file = "tests/discover.e2e.ts";
  previous.suites[0]!.cases[1]!.status = "skipped";
  previous.suites[1]!.cases[0]!.status = "skipped";
  const fresh = buildPlan({ suites: [{ slug: "discover", title: "Discover", cases: [
    { title: "A member browses", type: "e2e", priority: "P1", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/x.md"], routes: [] },
    { title: " a guest sees characters on the discover page ", type: "e2e", priority: "P0", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/discover.md › Page"], routes: ["/discover"] },
  ] }] }, header);
  const carried = carryStatuses(fresh, previous);
  // The planner put a new case first: it takes no other case's id, since tests/discover.e2e.ts holds a test titled "discover-1: A guest sees…".
  // The case it wrote again in another letter case is that case, under the title its test has: a run finds a test by its exact title.
  assert.deepEqual(carried.suites.map((s) => [s.slug, s.title, s.tiers, s.cases.map((c) => [c.id, c.title, c.status, c.file])]), [
    ["discover", "Discover", ["dev", "prod"], [["discover-3", "A member browses", "planned", undefined], ["discover-1", "A guest sees characters on the discover page", "written", "tests/discover.e2e.ts"], ["discover-2", "A member favourites a character", "skipped", undefined]]],
    ["api-chips", "Chips API", ["dev"], [["api-chips-1", "GET /api/v1/chips lists the packages", "skipped", undefined]]],
  ]);
  assert.deepEqual(parsePlan(renderPlan(carried)), carried, "the appended cases render and parse");
  assert.equal(carryStatuses(fresh, undefined), fresh);
  const reviewed = applyReview(previous, ["discover-1", "discover-2"]);
  assert.deepEqual(reviewed.plan.suites.flatMap((s) => s.cases.map((c) => [c.id, c.status])), [["discover-1", "skipped"], ["discover-2", "skipped"], ["api-chips-1", "planned"]]);
  assert.deepEqual([reviewed.skipped, reviewed.restored], [["discover-1"], ["api-chips-1"]]);
  assert.equal(previous.suites[0]!.cases[0]!.status, "written", "the input plan is left alone");
  assert.throws(() => applyReview(previous, ["nope-9"]), /unknown case id "nope-9"/);
});

const one = (title: string) => ({ title, type: "e2e" as const, priority: "P1" as const, tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/x.md"], routes: [] });
const suite = (slug: string, titles: string[]) => ({ slug, title: slug, tiers: ["dev" as const], cases: titles.map(one) });
const idsOf = (plan: Plan) => plan.suites.map((s) => s.cases.map((c) => c.id));

test("a case keeps its id for good: planned or written, moved to another suite, named by hand; a number is handed out once, by a re-plan and by addCases alike", () => {
  // cart-1 to cart-4, all planned, and a case a user named by hand.
  const previous = parsePlan(renderPlan(buildPlan({ suites: [suite("cart", ["A guest adds a widget", "A guest empties the cart", "A guest pays", "A guest saves the cart"]), suite("home", ["A guest opens the shop"])] }, header)).replace("| home-1 |", "| smoke |"));
  assert.deepEqual(idsOf(previous), [["cart-1", "cart-2", "cart-3", "cart-4"], ["smoke"]]);
  // The planner drops cart-2 and cart-4, moves cart-3 into a new suite, puts a new case first, and writes one title twice.
  const draftNext = () => buildPlan({ suites: [suite("checkout", ["A guest pays", "A guest opens the shop"]), suite("cart", ["A guest sees the total", "A guest adds a widget", "A guest opens the shop"])] }, header);
  const next = carryStatuses(draftNext(), previous);
  assert.deepEqual(idsOf(next), [["cart-3", "smoke"], ["cart-4", "cart-1", "cart-5"]], "kept ids as they were, one old id for one new case; the new ones after the numbers that are kept (cart-4 was a planned case, dropped: no test carries it)");
  assert.deepEqual(parsePlan(renderPlan(next)), next, "no id twice: the plan parses");
  // The same re-plan once cart-4 was written: its test is on disk under that id, whatever the plan says of the case now.
  const written = parsePlan(renderPlan(previous));
  Object.assign(written.suites[0]!.cases[3]!, { status: "written", file: "tests/cart.e2e.ts" });
  assert.deepEqual(idsOf(carryStatuses(draftNext(), written)), [["cart-3", "smoke"], ["cart-5", "cart-1", "cart-6"]]);
  // A case unticked and ticked again is planned and still has its test.
  Object.assign(written.suites[0]!.cases[3]!, { status: "planned" });
  assert.deepEqual(idsOf(carryStatuses(draftNext(), written)), [["cart-3", "smoke"], ["cart-5", "cart-1", "cart-6"]]);
  // It keeps the file through a re-plan that finds it again, so the one after, which drops it, still knows of its test.
  const kept = carryStatuses(buildPlan({ suites: [suite("cart", ["A guest saves the cart"])] }, header), written);
  assert.deepEqual(kept.suites[0]!.cases.map((c) => [c.id, c.status, c.file]), [["cart-4", "planned", "tests/cart.e2e.ts"]]);
  assert.deepEqual(idsOf(carryStatuses(buildPlan({ suites: [suite("cart", ["A guest shares the cart"])] }, header), kept)), [["cart-5"]]);
  // The ids the tests on disk carry are taken whatever any plan says: a case dropped two re-plans ago left its test there.
  assert.deepEqual(idsOf(carryStatuses(buildPlan({ suites: [suite("cart", ["A guest fills the cart", "A guest pays at once"])] }, header), previous, ["cart-9", "home-2", "smoke"])), [["cart-10", "cart-11"]]);
  assert.deepEqual(addCases(previous, [{ suite: "cart", title: "A guest prints the cart" }, { suite: "home", title: "A guest reads the news" }], ["cart-9", "home-2"]).added.map((c) => c.id), ["cart-10", "home-3"]);
  // A planned case the planner dropped never had a test: its number is free again, so a plan the planner rewrites whole starts at 1.
  assert.deepEqual(idsOf(carryStatuses(buildPlan({ suites: [suite("cart", ["A guest fills the cart", "A guest pays at once"])] }, header), previous)), [["cart-1", "cart-2"]]);
  // A number that sits in another suite now is still taken: addCases looks at every id of the plan.
  const moved = carryStatuses(buildPlan({ suites: [suite("checkout", ["A guest pays"]), suite("cart", ["A guest adds a widget", "A guest empties the cart"])] }, header), previous);
  assert.deepEqual(idsOf(moved), [["cart-3"], ["cart-1", "cart-2"]]);
  const added = addCases(moved, [{ suite: "cart", title: "A guest removes a widget" }, { suite: "cart", title: "A guest shares the cart" }]);
  assert.deepEqual(added.added.map((c) => c.id), ["cart-4", "cart-5"]);
  assert.deepEqual(parsePlan(renderPlan(added.plan)), added.plan);
  // Two suites with one title each: a case is found again in its own suite first, whatever the order the planner wrote the suites in.
  const twins = buildPlan({ suites: [suite("a", ["A guest signs in"]), suite("b", ["A guest signs in"])] }, header);
  twins.suites[0]!.cases[0]!.file = "tests/a.e2e.ts";
  twins.suites[1]!.cases[0]!.file = "tests/b.e2e.ts";
  for (const s of twins.suites) s.cases[0]!.status = "written";
  assert.deepEqual(carryStatuses(buildPlan({ suites: [suite("b", ["A guest signs in"]), suite("a", ["A guest signs in"])] }, header), twins).suites.map((s) => s.cases.map((c) => [c.id, c.file])), [[["b-1", "tests/b.e2e.ts"]], [["a-1", "tests/a.e2e.ts"]]]);
});

test("addCases appends planned cases with ids that continue the suite's numbering, the note as the precondition and user-added knowledge; a new slug creates the suite; a duplicate title is refused", () => {
  const plan = buildPlan(draft, header);
  plan.suites[0]!.cases.splice(0, 1); // discover-2 remains: the next id is discover-3, not discover-2
  const { plan: next, added } = addCases(plan, [{ suite: "discover", title: "A guest filters by category", type: "e2e", tiers: ["prod"], priority: "P1", note: "needs the anime category" }, { suite: "billing", title: "A member sees the invoices" }]);
  assert.deepEqual(added.map((c) => [c.id, c.title, c.type, c.priority, c.tiers, c.mutating, c.preconditions, c.knowledge, c.routes, c.status]), [
    ["discover-3", "A guest filters by category", "e2e", "P1", ["prod"], false, "needs the anime category", ["user-added"], [], "planned"],
    ["billing-1", "A member sees the invoices", "e2e", "P1", ["dev"], true, "", ["user-added"], [], "planned"],
  ]);
  assert.deepEqual(next.suites.map((s) => [s.slug, s.title, s.tiers, s.cases.length]), [["discover", "Discover and browse", ["dev", "prod"], 2], ["api-chips", "Chips API", ["dev"], 1], ["billing", "Billing", ["dev"], 1]]);
  assert.equal(plan.suites.length, 2, "the input is left alone");
  assert.equal(plan.suites[0]!.cases.length, 1, "the input is left alone");
  assert.deepEqual(parsePlan(renderPlan(next)), next);
  assert.throws(() => addCases(next, [{ suite: "discover", title: "a guest FILTERS by category", tiers: ["prod"] }]), /plan\.md: suite discover already has a case titled "a guest FILTERS by category" on the prod tier/);
  assert.throws(() => addCases(next, [{ suite: "Bad Slug", title: "x" }]), /slug/);
  assert.throws(() => addCases(next, [{ suite: "discover", title: " " }]), /title/);
  assert.deepEqual(checkPlan(next, ctx), [], "a user-added row passes the structural check");
});

test("a plan an older OmniQA wrote with security cases loads without them: their rows are dropped, and a suite that held nothing else with them", () => {
  assert.deepEqual(CASE_TYPES, ["e2e", "api"]);
  assert.deepEqual(["tests/dev/e2e/home.e2e.ts", "tests/dev/api/api-x.api.ts", "tests/prod/sec/sec-passive.security.ts", "tests/notes.ts"].map(fileKind), ["e2e", "api", undefined, undefined], "a file's kind is its suffix, whatever folder it sits in, and a security file is no test file");
  const plan = buildPlan(draft, header);
  const text = renderPlan(plan);
  const row = "| sec-access-1 | A guest is refused another member's order | security | P0 | prod | none | read-only | none | security.md › Requests | /api/orders/{n} | written | tests/prod/sec/sec-access.security.ts |";
  const older = `${text.replace(/(\n\| discover-2 [^\n]*\n)/, `$1| discover-9 | A guest browsing the shop raises no new security finding | security | P0 | prod | none | read-only | none | security.md › Findings | / | planned | none |\n`)}\n## sec-access — Who may read what (OWASP A01)\n\nTiers: prod\n\n| id | title | type | priority | tiers | tags | mutates | preconditions | knowledge | routes | status | file |\n|---|---|---|---|---|---|---|---|---|---|---|---|\n${row}\n`;
  assert.notEqual(older, text, "the older file has a security row in a suite of other cases and a suite of security cases alone");
  assert.deepEqual(parsePlan(older), plan);
  assert.equal(renderPlan(parsePlan(older)), text, "and the plan is written without them");
  // A model may plan the two kinds there are, and a row of any other kind is still refused.
  assert.deepEqual(validate(PLAN_SCHEMA, { suites: [{ slug: "a", title: "A", cases: [{ title: "t", type: "security", priority: "P0", tier: "prod", tags: [], mutating: false, preconditions: "", knowledge: [], routes: [] }] }] }), ["$.suites[0].cases[0].type must be one of e2e, api"]);
  assert.throws(() => parsePlan(text.replace("| api |", "| load |")), /type must be one of e2e, api/);
  assert.equal(renderPlanSummary(plan), "2 suites, 3 cases (dev 2, prod 1; P0 1, P1 1, P2 1; e2e 2, api 1); 0 of 3 written");
});

test("a plan that says production is read as prod, and is written prod", () => {
  const text = ["# Test plan: Shop", "", "- product: Shop", "- date: 2026-11-28", "", "## landing — Landing", "", "Tiers: production", "", "| id | title | type | priority | tiers | mutates | preconditions | knowledge | routes | status | file |", "|---|---|---|---|---|---|---|---|---|---|---|", "| landing-1 | A guest opens the pricing page | e2e | P0 | production | read-only | none | crawl/home.md › Page | / | planned | |", ""].join("\n");
  const plan = parsePlan(text);
  assert.deepEqual(plan.suites[0]?.tiers, ["prod"]);
  assert.deepEqual(plan.suites[0]?.cases[0]?.tiers, ["prod"]);
  assert.match(renderPlan(plan), /^Tiers: prod$/m);
  assert.doesNotMatch(renderPlan(plan), /production/);
});

const tagged = (cases: Record<string, unknown>[]): PlanDraft => ({ suites: [{ slug: "auth", title: "Signing in", cases: cases.map((c) => ({ type: "e2e", priority: "P0", mutating: false, preconditions: "", knowledge: ["crawl/login.md › Forms"], routes: ["/login"], tags: ["@auth"], ...c })) }] }) as unknown as PlanDraft;

test("a case names one tier, and its suite's tiers are its cases'", () => {
  const plan = buildPlan(tagged([{ title: "A member signs in", tier: "dev" }, { title: "A member signs in", tier: "prod" }]), header);
  assert.deepEqual(plan.suites[0]?.tiers, ["dev", "prod"]);
  assert.deepEqual(plan.suites[0]?.cases.map((c) => [c.id, c.tiers]), [["auth-1", ["dev"]], ["auth-2", ["prod"]]]);
  assert.deepEqual(checkPlan(plan, ctx), []);
  assert.equal(caseTier(plan.suites[0]!.cases[1]!), "prod");
});

test("a case that names two tiers is a problem of the plan", () => {
  const plan = buildPlan(tagged([{ title: "A member signs in", tier: "dev" }]), header);
  plan.suites[0]!.cases[0]!.tiers = ["dev", "prod"];
  plan.suites[0]!.tiers = ["dev", "prod"];
  assert.deepEqual(checkPlan(plan, ctx), ["case auth-1 names two tiers: a case runs on one, and a journey wanted on both is two cases"]);
});

test("the tags column goes to the file and back, the several tags of a row of an older plan with it, and a plan without it has no tags", () => {
  const plan = buildPlan(tagged([{ title: "A member signs in", tier: "dev", tags: ["@auth", "@paywall", "@auth"] }]), header);
  assert.deepEqual(plan.suites[0]?.cases[0]?.tags, ["@auth", "@paywall"]);
  const text = renderPlan(plan);
  assert.match(text, /\| id \| title \| type \| priority \| tiers \| tags \| devices \| mutates \|/);
  assert.match(text, /\| dev \| @auth @paywall \| none \| read-only \|/);
  assert.deepEqual(parsePlan(text).suites[0]?.cases[0]?.tags, ["@auth", "@paywall"]);
  const before = text.split("\n").map((l) => l.replace("| tiers | tags | devices |", "| tiers | devices |").replace("| dev | @auth @paywall | none |", "| dev | none |").replace(/^\|---\|/, "|")).join("\n");
  assert.equal(parsePlan(before).suites[0]?.cases[0]?.tags, undefined);
  assert.equal(parsePlan(before).suites[0]?.cases[0]?.title, "A member signs in");
});

test("a case of the planner's carries one tag, @ and lowercase letters, digits and dashes: none and several are problems of its draft, and its tags are a list still, as the plan's file has them", () => {
  assert.deepEqual(draftProblems(tagged([{ title: "A", tier: "dev", tags: [] }, { title: "B", tier: "dev", tags: ["@auth", "@paywall"] }, { title: "C", tier: "dev", tags: ["auth"] }, { title: "D", tier: "dev", tags: ["@Check Out"] }])), [
    'case "A" of suite auth has no tag: give it one, the area of the product it belongs to most',
    'case "B" of suite auth has 2 tags: give it one, the area of the product it belongs to most',
    'case "C" of suite auth: the tag "auth" must be @ and lowercase letters, digits and dashes (@auth, @check-out)',
    'case "D" of suite auth: the tag "@Check Out" must be @ and lowercase letters, digits and dashes (@auth, @check-out)',
  ]);
  assert.deepEqual(draftProblems(tagged([{ title: "A", tier: "dev" }])), []);
  const said = PLAN_SCHEMA.properties!.suites!.items!.properties!.cases!.items!.properties!.tags!;
  assert.deepEqual([said.type, said.items], ["array", { type: "string" }]);
  assert.match(said.description!, /^One tag, /);
  assert.throws(() => parsePlan(renderPlan(buildPlan(tagged([{ title: "A", tier: "dev" }]), header)).replace("| @auth |", "| auth |")), /suite "auth", row 1: the tag "auth" must be @ and lowercase/);
});

test("a tag is renamed on every case that carries it, and two tags given one name become one", () => {
  const plan = buildPlan(tagged([{ title: "A", tier: "dev", tags: ["@auth", "@paywall"] }, { title: "B", tier: "dev", tags: ["@login"] }, { title: "C", tier: "dev", tags: ["@cart"] }, { title: "D", tier: "prod", tags: ["@login", "@auth"] }]), header);
  const { plan: next, changed } = renameTags(plan, { "@auth": "@login", "@cart": "@cart", "@gone": "@x" });
  assert.deepEqual(next.suites[0]?.cases.map((c) => c.tags), [["@login", "@paywall"], ["@login"], ["@cart"], ["@login"]]);
  assert.deepEqual(changed, ["auth-1", "auth-4"]);
  // The plan it was given is as it was, and the renamed one is a plan the file takes.
  assert.deepEqual(plan.suites[0]?.cases[0]?.tags, ["@auth", "@paywall"]);
  assert.deepEqual(parsePlan(renderPlan(next)).suites[0]?.cases.map((c) => c.tags), [["@login", "@paywall"], ["@login"], ["@cart"], ["@login"]]);
  assert.throws(() => renameTags(plan, { "@auth": "Login" }), /the tag "Login" must be @ and lowercase/);
});

test("a re-plan tells two cases of one title by their tier, and a written case keeps its tags", () => {
  const previous = buildPlan(tagged([{ title: "A member signs in", tier: "dev" }, { title: "A member signs in", tier: "prod" }]), header);
  Object.assign(previous.suites[0]!.cases[1]!, { status: "written", file: "tests/prod/e2e/auth.e2e.ts", tags: ["@login"] });
  const next = carryStatuses(buildPlan(tagged([{ title: "A member signs in", tier: "prod", tags: ["@auth"] }, { title: "A member signs in", tier: "dev", tags: ["@auth"] }]), header), previous);
  assert.deepEqual(next.suites[0]?.cases.map((c) => [c.id, c.tiers[0], c.status, c.tags]), [["auth-2", "prod", "written", ["@login"]], ["auth-1", "dev", "planned", ["@auth"]]]);
  // An older plan's rows with several tags: the written case keeps them all, as its test carries them; the planned one has no test yet and takes the planner's one.
  for (const c of previous.suites[0]!.cases) c.tags = ["@login", "@paywall"];
  const revised = carryStatuses(buildPlan(tagged([{ title: "A member signs in", tier: "prod", tags: ["@login"] }, { title: "A member signs in", tier: "dev", tags: ["@login"] }]), header), previous);
  assert.deepEqual(revised.suites[0]?.cases.map((c) => [c.id, c.status, c.tags]), [["auth-2", "written", ["@login", "@paywall"]], ["auth-1", "planned", ["@login"]]]);
});

test("an added case runs on one tier, may share its title with the other tier's, and takes the tag its suite shares, one also where an older plan's cases share several; the tags its user names are the user's, however many", () => {
  const plan = buildPlan(tagged([{ title: "A member signs in", tier: "dev" }, { title: "A member signs out", tier: "dev", tags: ["@auth", "@account"] }]), header);
  const { added } = addCases(plan, [{ suite: "auth", title: "A member signs in", tiers: ["prod"] }, { suite: "auth", title: "A member resets a password", tags: ["@recovery"] }, { suite: "cart", title: "A guest empties the cart" }]);
  assert.deepEqual(added.map((c) => [c.id, c.tiers, c.tags]), [["auth-3", ["prod"], ["@auth"]], ["auth-4", ["dev"], ["@recovery"]], ["cart-1", ["dev"], undefined]]);
  assert.throws(() => addCases(plan, [{ suite: "auth", title: "A member signs in" }]), /suite auth already has a case titled "A member signs in" on the dev tier/);
  assert.throws(() => addCases(plan, [{ suite: "auth", title: "Both", tiers: ["dev", "prod"] }]), /a case runs on one tier/);
  assert.throws(() => addCases(plan, [{ suite: "auth", title: "Bad", tags: ["auth"] }]), /the tag "auth" must be @ and lowercase/);
  const older = buildPlan(tagged([{ title: "A member signs in", tier: "dev", tags: ["@auth", "@account"] }, { title: "A member signs out", tier: "dev", tags: ["@auth", "@menu", "@account"] }]), header);
  assert.deepEqual(addCases(older, [{ suite: "auth", title: "A member resets a password" }, { suite: "auth", title: "A member closes the account", tags: ["@account", "@mail"] }]).added.map((c) => c.tags), [["@auth"], ["@account", "@mail"]]);
});

test("a skipped case a re-plan dropped comes back on its own tier, though its suite's other cases are now of the other", () => {
  const previous = buildPlan(tagged([{ title: "A member signs in", tier: "dev" }, { title: "A member signs in on the live site", tier: "prod" }]), header);
  previous.suites[0]!.cases[1]!.status = "skipped";
  const next = carryStatuses(buildPlan(tagged([{ title: "A member signs in", tier: "dev" }]), header), previous);
  assert.deepEqual(next.suites[0]?.cases.map((c) => [c.id, c.tiers, c.status]), [["auth-1", ["dev"], "planned"], ["auth-2", ["prod"], "skipped"]]);
  assert.deepEqual(next.suites[0]?.tiers, ["dev", "prod"]);
  assert.deepEqual(parsePlan(renderPlan(next)), next, "and the file says what the plan holds");
});

test("a suite's file is in the folder of its tier and kind", () => {
  assert.equal(suiteFile("tests", "cart", "e2e", "dev"), join("tests", "dev", "e2e", "cart.e2e.ts"));
  assert.equal(suiteFile("tests", "orders", "api", "prod"), join("tests", "prod", "api", "orders.api.ts"));
});

test("a file's tier is the tier folder it sits in, and a file outside both has none", () => {
  assert.equal(fileTier("/p/tests", "/p/tests/dev/e2e/cart.e2e.ts"), "dev");
  assert.equal(fileTier("/p/tests", "/p/tests/prod"), "prod");
  assert.equal(fileTier("/p/tests", "/p/tests/smoke.e2e.ts"), undefined);
  assert.equal(fileTier("/p/tests", "/p/tests/api/dev/orders.api.ts"), undefined, "the folder right under tests/, not one further down");
  assert.equal(fileTier("/p/tests", "/p/tests"), undefined);
});

test("a test's options are its row's tags, and nothing where it has none: no tag says a kind or a tier", () => {
  assert.equal(tagOption({ tags: ["@auth", "@paywall"] }), '{ tag: ["@auth", "@paywall"] }, ');
  assert.equal(tagOption({}), "");
  assert.equal(tagOption({ tags: [] }), "");
});

test("an e2e case names the devices its test runs on, by the names of the config's projects: the plan's file carries them in a column, an api case has none, and a plan without the column has none", () => {
  const plan = buildPlan(draft, header, ["desktop", "mobile"]);
  assert.deepEqual(plan.suites.flatMap((s) => s.cases.map((c) => [c.id, c.devices])), [["discover-1", ["desktop", "mobile"]], ["discover-2", ["desktop", "mobile"]], ["api-chips-1", undefined]]);
  assert.deepEqual(planDevices(plan), ["desktop", "mobile"]);
  const text = renderPlan(plan);
  assert.match(text, /\| discover-1 \| [^|]+ \| e2e \| P0 \| prod \| none \| desktop, mobile \| read-only \|/);
  assert.match(text, /\| api-chips-1 \| [^|]+ \| api \| P2 \| dev \| none \| none \| read-only \|/);
  assert.deepEqual(parsePlan(text), plan);
  assert.equal(buildPlan(draft, header).suites[0]?.cases[0]?.devices, undefined, "no device given: no mark, and such a test runs on every device");
  assert.deepEqual(planDevices(buildPlan(draft, header)), []);
  const before = text.split("\n").map((l) => l.replace("| tags | devices |", "| tags |").replace(/ \| (desktop, mobile|none) \| (read-only|mutating) \|/, " | $2 |").replace(/^\|---\|/, "|")).join("\n");
  assert.deepEqual(parsePlan(before).suites.flatMap((s) => s.cases.map((c) => c.devices)), [undefined, undefined, undefined]);
  assert.deepEqual(parsePlan(text.replace("| desktop, mobile |", "| mobile; Desktop Firefox |")).suites[0]?.cases[0]?.devices, ["mobile", "Desktop Firefox"], "a hand's separators, and a name of two words");
});

test("a test's options carry a mark for each device of its row after its tags, with the marks' own sign: *desktop is never read as a tag", () => {
  assert.equal(tagOption({ tags: ["@auth"], devices: ["desktop", "mobile"] }), '{ tag: ["@auth", "*desktop", "*mobile"] }, ');
  assert.equal(tagOption({ devices: ["desktop"] }), '{ tag: ["*desktop"] }, ');
  assert.equal(tagOption({ tags: ["@auth"], devices: [] }), '{ tag: ["@auth"] }, ');
  assert.deepEqual(markedDevices(["@auth", "*desktop", "*mobile"]), ["desktop", "mobile"]);
  assert.equal(markedDevices(["@auth"]), undefined, "no mark: every device");
  assert.throws(() => parsePlan(renderPlan(buildPlan(tagged([{ title: "A member signs in", tier: "dev", tags: ["*mobile"] }]), header))), /the tag "\*mobile" must be @ and lowercase/, "and a mark is no tag of the tags column");
});

test("a case's devices are set by its id: the cases that changed are named, a case runs on one device at least, and an api case has none", () => {
  const plan = buildPlan(draft, header, ["desktop", "mobile"]);
  const set = setDevices(plan, { "discover-1": ["mobile"], "discover-2": ["desktop", "mobile"] });
  assert.deepEqual(set.changed, ["discover-1"]);
  assert.deepEqual(set.plan.suites[0]?.cases.map((c) => c.devices), [["mobile"], ["desktop", "mobile"]]);
  assert.deepEqual(plan.suites[0]?.cases[0]?.devices, ["desktop", "mobile"], "the input is left alone");
  assert.throws(() => setDevices(plan, { "nope-1": ["mobile"] }), /plan\.md: unknown case id "nope-1"/);
  assert.throws(() => setDevices(plan, { "discover-1": [] }), /plan\.md: case discover-1 names no device: a case runs on one at least \(skip the case to run it on none\)/);
  assert.throws(() => setDevices(plan, { "api-chips-1": ["mobile"] }), /plan\.md: case api-chips-1 is an api case, and an api test has no device/);
});

test("an added e2e case runs on the devices the plan's e2e cases run on, or the ones it names; a re-plan keeps a case's devices", () => {
  const plan = buildPlan(tagged([{ title: "A member signs in", tier: "dev" }, { title: "A member signs out", tier: "dev" }]), header, ["desktop", "mobile"]);
  plan.suites[0]!.cases[1]!.devices = ["mobile"];
  const { added } = addCases(plan, [{ suite: "auth", title: "A member resets a password" }, { suite: "auth", title: "A guest opens the menu from the burger button", devices: ["mobile"] }, { suite: "api-auth", title: "POST /api/login answers 200", type: "api" }]);
  assert.deepEqual(added.map((c) => [c.id, c.devices]), [["auth-3", ["desktop", "mobile"]], ["auth-4", ["mobile"]], ["api-auth-1", undefined]]);
  assert.throws(() => addCases(plan, [{ suite: "api-auth", title: "POST /api/login answers 200", type: "api", devices: ["mobile"] }]), /plan\.md: an api case has no device/);
  assert.throws(() => addCases(plan, [{ suite: "auth", title: "Nowhere", devices: [] }]), /plan\.md: a case runs on one device at least/);
  const next = carryStatuses(buildPlan(tagged([{ title: "A member signs out", tier: "dev" }, { title: "A member changes the password", tier: "dev" }]), header, ["desktop", "mobile"]), plan);
  assert.deepEqual(next.suites[0]?.cases.map((c) => [c.id, c.devices]), [["auth-2", ["mobile"]], ["auth-3", ["desktop", "mobile"]]]);
});
