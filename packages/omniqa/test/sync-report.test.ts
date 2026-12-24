import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChangeSet, PlanCase, SyncSummary } from "@omniqa/core";
import { jobUrl } from "../src/jobs.ts";
import { classifyRun, notifyText, renderSyncReport, renderSyncSummary, type CaseResult, type SyncOutcome } from "../src/sync.ts";

const changeSet: ChangeSet = { host: "github", repo: "o/shop", kind: "push", before: "a".repeat(40), after: "b".repeat(40), title: "feat(cart): a new checkout", url: "https://github.com/o/shop/compare/aaa...bbb", files: [{ path: "src/cart.tsx", status: "modified" }], commits: [{ sha: "b".repeat(40), title: "feat(cart): a new checkout" }] } as ChangeSet;

const step = 'step 1 ("click the Try link in the header") on desktop';
const cases: CaseResult[] = [
  { id: "shop-1", title: "A guest adds a widget to the cart", tags: ["@cart"], outcome: "pass" },
  { id: "shop-2", title: "A guest checks out", tags: ["@cart", "@pay"], outcome: "regression", failure: `behavior changed at ${step}: click role link "Try" changed nothing on the page; when recorded it changed the page's address`, detail: 'Commit bbbbbbb takes the address off the link.\nNothing replaces it.' },
  { id: "shop-3", title: "A guest picks a <b>size</b>", tags: ["@cart"], outcome: "healed", detail: 'omniqa: healed step 2 ("pick the size M") on desktop after 3 model calls (test rot: same radio, another way to select it)' },
  { id: "shop-4", title: "A guest reads about", outcome: "pass" },
  { id: "shop-5", title: "A guest logs in", outcome: "not-run", detail: "planned" },
];

function outcome(over: Partial<SyncOutcome> = {}, tests: Partial<SyncSummary["tests"]> = {}): SyncOutcome {
  const of = over.cases ?? cases;
  const n = (...outcomes: string[]) => of.filter((c) => outcomes.includes(c.outcome)).length;
  const summary = {
    at: "2026-11-30T17:54:53.665Z", host: "github", repo: "o/shop", kind: "push", suite: true, environment: "live", before: changeSet.before, after: changeSet.after, files: 1, commits: 1,
    impact: { sections: 1, routes: 1, endpoints: 0, cases: 5, unmapped: 0 },
    knowledge: { maps: 1, pages: 2, scheme: "revised" },
    tests: { ran: n("pass", "healed", "fixed", "regression", "needs-human", "unsure", "failed", "behaviour-changed"), passed: n("pass"), healed: n("healed"), fixed: n("fixed"), regressions: n("regression"), needsHuman: n("needs-human", "unsure"), skipped: n("skipped"), failed: n("failed", "behaviour-changed"), ...tests },
    planned: over.planned?.length ?? 0, modelCalls: 43, budget: 150, persisted: { kind: "off" },
  } as SyncSummary;
  return { changeSet, impact: { changeSet, files: [], sections: [], routes: [], pages: [], endpoints: [], cases: [], scheme: [], unmapped: [] } as unknown as SyncOutcome["impact"], impactFile: "impact.md", cases: of, planned: [], leftOut: [], modelCalls: 43, ranOn: ["live"], summary, knowledge: { maps: 1, pages: ["/", "/cart"], scheme: "revised" } as SyncOutcome["knowledge"], ...over };
}

test("the summary of a sync says the result first, each test under what happened to it, and nothing of the log", () => {
  const text = renderSyncSummary(outcome());
  assert.match(text, /^## ❌ 1 regression on live after shop `bbbbbbb`\n\n\[feat\(cart\): a new checkout\]\(https:\/\/github\.com\/o\/shop\/compare\/aaa\.\.\.bbb\) · 1 commit, 1 file \(`src\/cart\.tsx`\)\n\n\| ✅ Passed \| 🩹 Healed \| ❌ Regression \| Not run \|\n\|:-:\|:-:\|:-:\|:-:\|\n\| 2 \| 1 \| \*\*1\*\* \| 1 \|\n/, "the worst outcome heads it; a count that is zero has no column");
  assert.match(text, /\n### ❌ Regression: the product is broken\n\nThe fix belongs in \*\*shop\*\*: the test is unchanged and passes again once the product does\.\n\n- `shop-2` \*\*A guest checks out\*\*\n  - \*\*Step 1\*\*, \*click the Try link in the header\*: click role link "Try" changed nothing on the page; when recorded it changed the page's address\n  - \*\*Why:\*\* Commit bbbbbbb takes the address off the link\. Nothing replaces it\.\n/, "the step that failed, in the test's words, and the fixer's reason");
  assert.match(text, /\n### 🩹 Healed: the product works, the test was updated\n\n- `shop-3` \*\*A guest picks a &lt;b>size&lt;\/b>\*\*\n  - \*\*Step 2\*\*, \*pick the size M\*: same radio, another way to select it\n/, "a heal line is read into its step and the reviewer's reason; a tag in a title is text");
  assert.match(text, /\n<details><summary><b>✅ Passed \(2\)<\/b><\/summary>\n\n- `shop-1` A guest adds a widget to the cart\n- `shop-4` A guest reads about\n\n<\/details>\n/, "what passed is folded away");
  assert.match(text, /\n<details><summary><b>Not run \(1\)<\/b><\/summary>\n\n- `shop-5` A guest logs in: planned\n\n<\/details>\n/);
  assert.match(text, /\n### What the sync changed\n\n- Keeps the healed steps of `shop-3`\n- Brings the knowledge up to shop `bbbbbbb`: 1 repository map, 2 pages, the scheme\n\n<sub>43 model calls<\/sub>\n$/);
  for (const gone of ["## Log", "## Impact", "## Outcomes", "| case |"]) assert.ok(!text.includes(gone), `the summary still has ${gone}`);
});

test("in a pull request the summary says what merging does and that it does not fix a regression; a link leads to the job's log and the failure page", () => {
  const text = renderSyncSummary(outcome(), { request: "pull request", job: "https://ci.test/runs/7", page: "report/index.html" });
  assert.match(text, /\n### ❌ Regression: the product is broken\n\nMerging this pull request does not fix it\. The fix belongs in \*\*shop\*\*: the test is unchanged and passes again once the product does\.\n/);
  assert.match(text, /\n### What merging does\n\n- Keeps the healed steps of `shop-3`\n/);
  assert.match(text, /\n<sub>43 model calls · \[the job's log and failure page\]\(https:\/\/ci\.test\/runs\/7\)<\/sub>\n$/);
  assert.match(renderSyncSummary(outcome(), { job: "https://ci.test/runs/7" }), /\n<sub>43 model calls · \[the job's log\]\(https:\/\/ci\.test\/runs\/7\)<\/sub>\n$/);
  assert.match(renderSyncSummary(outcome(), { page: "report/index.html" }), /\n<sub>43 model calls · failure page: `report\/index\.html`<\/sub>\n$/, "outside CI the page is a path");
  assert.match(renderSyncSummary(outcome({ productionSteps: 16 })), /\n<sub>43 model calls · 16 steps planned on production<\/sub>\n$/, "what a model did on production is counted; the log names each step");
});

test("the summary's other endings: all passed, a test rewritten, a human needed, a test still failing, a skipped case, proposals, a sync stopped early", () => {
  const pass = cases.filter((c) => c.outcome === "pass");
  assert.match(renderSyncSummary(outcome({ cases: pass, knowledge: undefined })), /^## ✅ 2 tests passed on live after shop `bbbbbbb`\n[\s\S]*\| ✅ Passed \|\n\|:-:\|\n\| 2 \|\n\n<details>/);
  assert.ok(!renderSyncSummary(outcome({ cases: pass, knowledge: undefined })).includes("### What the sync changed"), "a sync that changed nothing has no such section");
  // A run that kept an earlier version's recordings by what a user sees changed them, though every test passed: the request that carries them says so, six tests or more as a count.
  const kept = pass.map((c) => ({ ...c, converted: true as const }));
  assert.match(renderSyncSummary(outcome({ cases: kept, knowledge: undefined }), { request: "pull request" }), new RegExp(`\\n### What merging does\\n\\n- Keeps the recordings of ${kept.map((c) => `\`${c.id}\``).join(", ")} by what a user sees of each element, with no css path and no test id: an earlier version recorded them by locators\\n`));
  assert.match(renderSyncSummary(outcome({ cases: [1, 2, 3, 4, 5, 6].map((n) => ({ ...kept[0]!, id: `shop-${n}` })), knowledge: undefined })), /\n### What the sync changed\n\n- Keeps the recordings of 6 tests by what a user sees of each element/);
  const mixed: CaseResult[] = [
    ...pass,
    { id: "shop-6", title: "A guest pays", file: "tests/shop.e2e.ts", outcome: "fixed", failure: `behavior changed at ${step}: the flow is gone`, detail: `behavior changed at ${step}: the flow is gone` },
    { id: "shop-7", title: "A guest saves", outcome: "needs-human", failure: `needs human review at ${step}: could be either`, detail: "the hunk could mean either" },
    { id: "shop-8", title: "A guest shares", outcome: "failed", failure: "the page did not load", detail: "the page did not load; no fixer: live does not explore" },
    { id: "shop-9", title: "A guest logs in", outcome: "skipped", detail: "route /login is no longer declared" },
  ];
  const text = renderSyncSummary(outcome({ cases: mixed, stopped: "the budget of 150 model calls is spent", planned: [{ id: "shop-10", title: "A guest opens the wishlist" } as PlanCase], leftOut: ["A guest opens the gifts page"] }));
  assert.match(text, /^## ❌ 1 needs a human, 1 still failing on live after shop `bbbbbbb`\n/);
  assert.match(text, /\n> Stopped early: the budget of 150 model calls is spent\n/);
  assert.match(text, /\n### ⚠️ Needs a human: neither a defect nor an intended change for certain\n\n- `shop-7` \*\*A guest saves\*\*\n  - \*\*Step 1\*\*, \*click the Try link in the header\*: could be either\n  - \*\*Why:\*\* the hunk could mean either\n/);
  assert.match(text, /\n### ❌ Still failing\n\n- `shop-8` \*\*A guest shares\*\*\n  - the page did not load; no fixer: live does not explore\n/, "an error that names no step is shown as it is");
  assert.match(text, /\n### 🔧 Fixed: the change was intended, the test was rewritten to follow it\n\n- `shop-6` \*\*A guest pays\*\*\n  - \*\*Step 1\*\*, \*click the Try link in the header\*: the flow is gone\n\n/, "no reason beside the step where the fixer gave none");
  assert.match(text, /\n### Skipped\n\n- `shop-9` \*\*A guest logs in\*\*\n  - route \/login is no longer declared\n/);
  assert.match(text, /\n### 💡 Proposed tests\n\n- `shop-10` A guest opens the wishlist\n\nLeft out, over the limit of 10:\n- A guest opens the gifts page\n/);
  assert.match(text, /\n### What the sync changed\n\n- Keeps the rewritten test of `shop-6` \(`tests\/shop\.e2e\.ts`\)\n- Marks `shop-9` skipped in the plan\n- Adds 1 proposed case to the plan, written once it is chosen\n- Brings the knowledge up to shop `bbbbbbb`: 1 repository map, 2 pages, the scheme\n/);
  assert.ok(!renderSyncSummary(outcome({ cases: mixed, planned: [{ id: "shop-10", title: "A guest opens the wishlist" } as PlanCase] }), { request: "merge request" }).includes("### 💡 Proposed tests"), "a request's description has the choice at its head already");
  assert.match(renderSyncSummary(outcome({ cases: mixed.filter((c) => c.outcome !== "needs-human" && c.outcome !== "failed") })), /^## 🔧 1 test rewritten to follow the change on live after shop `bbbbbbb`\n/);
});

test("the report of a sync is its summary, then the log and the impact a pull request no longer carries", () => {
  const o = outcome();
  const report = renderSyncReport(o, ["tests: suite on live", "  shop-2: regression"], "committed abc1234 on feature");
  assert.ok(report.startsWith(renderSyncSummary(o)), "a commit's message, the summary, is the head of the report");
  assert.match(report, /\n## Log\n\ntests: suite on live\n  shop-2: regression\n\n## Impact\n\n[\s\S]*\n## Persisted\n\ncommitted abc1234 on feature\n$/);
});

test("one message tells a channel how a sync ended, whatever the end: the result, each test that needs someone or was changed by its id and tags, the rest as counts, the links", () => {
  assert.equal(notifyText(outcome(), { job: "https://ci.test/runs/7", request: "https://git.test/o/qa/pull/1" }), "❌ *1 regression on live* after shop `bbbbbbb`\n• `shop-2`  @cart @pay\n✅ 2 passed · 🩹 1 healed · <https://ci.test/runs/7|Report> · <https://git.test/o/qa/pull/1|Pull request>");
  const text = notifyText(outcome());
  assert.equal(text, "❌ *1 regression on live* after shop `bbbbbbb`\n• `shop-2`  @cart @pay\n✅ 2 passed · 🩹 1 healed", "no reason, no step, and no link outside CI");
  const mixed: CaseResult[] = [
    { id: "shop-1", title: "t", tags: ["@cart"], outcome: "pass" },
    { id: "shop-2", title: "t", tags: ["@cart"], outcome: "regression" },
    { id: "shop-6", title: "t", tags: ["@pay"], outcome: "fixed" },
    { id: "shop-7", title: "t", outcome: "unsure" },
    { id: "shop-8", title: "t", tags: ["@share"], outcome: "behaviour-changed" },
  ];
  assert.equal(
    notifyText(outcome({ cases: mixed, stopped: "the budget of 150 model calls is spent", planned: [{ id: "shop-10", title: "t" } as PlanCase] }), { request: "https://git.test/o/qa/-/merge_requests/1" }),
    "❌ *1 regression, 1 needs a human, 1 still failing on live* after shop `bbbbbbb`\n*Regression*\n• `shop-2`  @cart\n*Needs a human*\n• `shop-7`\n*Still failing*\n• `shop-8`  @share\n⚠️ Stopped early: the budget of 150 model calls is spent\n✅ 1 passed · 🔧 1 fixed · 💡 1 proposed · <https://git.test/o/qa/-/merge_requests/1|Merge request>",
    "several kinds: each under its word",
  );
  const fixed = mixed.filter((c) => ["pass", "fixed"].includes(c.outcome));
  assert.equal(notifyText(outcome({ cases: fixed })), "🔧 *1 test rewritten to follow the change on live* after shop `bbbbbbb`\n• `shop-6`  @pay\n✅ 1 passed");
  const pass = mixed.filter((c) => c.outcome === "pass");
  assert.equal(notifyText(outcome({ cases: pass, planned: [{ id: "shop-10", title: "t" } as PlanCase, { id: "shop-11", title: "t" } as PlanCase] })), "💡 *2 tests proposed* after shop `bbbbbbb`\n✅ 1 passed · `omniqa write --case shop-10,shop-11` writes them", "without a request to choose them on, the command that writes them");
  // Every sync says how it ended: one in which every test passed is one line and the links.
  assert.equal(notifyText(outcome({ cases: pass }), { job: "https://ci.test/runs/7" }), "✅ *1 test passed on live* after shop `bbbbbbb`\n<https://ci.test/runs/7|Report>");
  assert.equal(notifyText(outcome({ cases: pass })), "✅ *1 test passed on live* after shop `bbbbbbb`");
  assert.equal(notifyText(outcome({ cases: [], ranOn: [] })), "*No test ran* after shop `bbbbbbb`");
  // A healed test is named as one that needs someone is: its recording changed, and a request waits for a look.
  const healed: CaseResult[] = [...pass, { id: "shop-3", title: "t", tags: ["@cart", "@size"], outcome: "healed" }];
  assert.equal(notifyText(outcome({ cases: healed }), { request: "https://git.test/o/qa/pull/1" }), "🩹 *1 test healed on live* after shop `bbbbbbb`\n• `shop-3`  @cart @size\n✅ 1 passed · <https://git.test/o/qa/pull/1|Pull request>");
  assert.equal(notifyText(outcome({ cases: healed, planned: [{ id: "shop-10", title: "t" } as PlanCase] })), "🩹 *1 test healed on live* after shop `bbbbbbb`\n• `shop-3`  @cart @size\n✅ 1 passed · 💡 1 proposed · `omniqa write --case shop-10` writes it", "a heal heads the message, a proposal follows in the counts");
  const many = Array.from({ length: 12 }, (_, i): CaseResult => ({ id: `shop-${i + 1}`, title: "t", outcome: "regression" }));
  assert.match(notifyText(outcome({ cases: many })), /^❌ \*12 regressions on live\* after shop `bbbbbbb`\n(?:• `shop-\d+`\n){10}… and 2 more$/);
});

test("the page of the CI job a sync runs in, where its log, its summary and its artifacts are", () => {
  assert.equal(jobUrl({ GITHUB_ACTIONS: "true", GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/qa", GITHUB_RUN_ID: "7" }), "https://github.com/o/qa/actions/runs/7");
  assert.equal(jobUrl({ GITLAB_CI: "true", CI_JOB_URL: "https://gitlab.com/o/qa/-/jobs/9" }), "https://gitlab.com/o/qa/-/jobs/9");
  assert.equal(jobUrl({}), undefined);
});

const spec = (title: string, status: string, annotations: { type: string; description: string }[], message?: string) => ({ title, tests: [{ results: [{ status, ...(message === undefined ? {} : { error: { message } }) }], annotations }] });

test("classifyRun reads of each test whether its run converted steps of an earlier version's recording, beside how it ended: a test that passed and one that failed further on alike", () => {
  const kept = { type: "omniqa", description: 'omniqa: converted step 1 ("x") on desktop: its elements are kept by what a user sees of them' };
  const report = { suites: [{ specs: [spec("a", "passed", [kept]), spec("b", "passed", []), spec("c", "failed", [kept], 'Error: behavior changed at step 2 ("y") on desktop: gone'), spec("d", "passed", [kept, { type: "omniqa", description: 'omniqa: healed step 2 ("y") on desktop after 2 model calls (test rot: renamed)\n  - click button "Pay"' }])] }] };
  assert.deepEqual([...classifyRun(report as never)], [
    ["a", { outcome: "pass", calls: 0, converted: true }],
    ["b", { outcome: "pass", calls: 0 }],
    ["c", { outcome: "behaviour-changed", detail: 'behavior changed at step 2 ("y") on desktop: gone', calls: 0, converted: true }],
    ["d", { outcome: "healed", detail: 'omniqa: healed step 2 ("y") on desktop after 2 model calls (test rot: renamed)', calls: 2, converted: true }],
  ]);
});
