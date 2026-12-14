import { test } from "node:test";
import assert from "node:assert/strict";
import { carriedProposals, parseProposals, renderOutcome, renderProposals, SUBMIT_TEXT, type ProposalsSection } from "../src/proposals.ts";

const CASES = [
  { id: "cart-9", title: "A member applies a coupon at checkout and sees the discounted total", changesData: "production" },
  { id: "cart-10", title: "A member sees an error under the coupon field for a code that does not exist" },
];
const section = (over: Partial<ProposalsSection>): ProposalsSection => ({ cases: CASES, leftOut: [], request: "pull request", ...over });
const REPORT = "# Sync: push on org/web (abc1234..def5678): 1 commit, 2 files\n\n- [x] a task line of the report\n";

test("the section a GitHub sync writes: every case ticked, the last box unticked, the environment in the marker", () => {
  assert.equal(
    renderProposals(section({ submit: "box", env: "production" })),
    [
      "<!-- omniqa:proposals env=production -->",
      "## Proposed tests",
      "",
      "This change added functionality no test covers. Untick what you do not want, then tick the last box: the chosen tests are written into this pull request, the others are declined and not proposed again.",
      "",
      "- [x] `cart-9` A member applies a coupon at checkout and sees the discounted total (changes data on production)",
      "- [x] `cart-10` A member sees an error under the coupon field for a code that does not exist",
      "- [ ] **Write the selected tests**",
      "<!-- /omniqa:proposals -->",
    ].join("\n"),
  );
  assert.equal(SUBMIT_TEXT, "**Write the selected tests**");
});

test("on GitLab the manual job is the submit: the same boxes, no last one; the titles over the limit are named under the list", () => {
  const text = renderProposals(section({ submit: "job", env: "production", request: "merge request", leftOut: ["A member removes a coupon\nat checkout"] }));
  assert.match(text, /^<!-- omniqa:proposals env=production -->\n## Proposed tests\n\nThis change added functionality no test covers\. Untick what you do not want, then run the manual job \*\*omniqa write selected\*\* of this merge request's pipeline: the chosen tests are written into this merge request, the others are declined and not proposed again\.\n\n- \[x\] `cart-9` /);
  assert.ok(!text.includes(SUBMIT_TEXT));
  assert.ok(text.endsWith("- [x] `cart-10` A member sees an error under the coupon field for a code that does not exist\n\nLeft out, over the limit of ten:\n- A member removes a coupon at checkout\n<!-- /omniqa:proposals -->"));
});

test("without a job that reads the boxes the cases are a plain list and the sentence says what to do instead", () => {
  const text = renderProposals(section({ env: "production", instead: "Run `omniqa init --jobs` once and push." }));
  assert.equal(text, ["<!-- omniqa:proposals -->", "## Proposed tests", "", "This change added functionality no test covers. Run `omniqa init --jobs` once and push.", "", "- `cart-9` A member applies a coupon at checkout and sees the discounted total (changes data on production)", "- `cart-10` A member sees an error under the coupon field for a code that does not exist", "<!-- /omniqa:proposals -->"].join("\n"));
  assert.deepEqual(parseProposals(text), { done: false, ticked: [], unticked: [] }, "a plain list is no choice");
});

test("parseProposals reads the choice: ticked and unticked cases, the last box, the environment; only between the markers", () => {
  const rendered = renderProposals(section({ submit: "box", env: "production" }));
  assert.deepEqual(parseProposals(`${rendered}\n\n${REPORT}`), { done: false, env: "production", ticked: ["cart-9", "cart-10"], unticked: [], submit: false });
  // what a person's ticks leave, in a description the browser saved with \r\n
  const chosen = `- [ ] \`other-1\` a task line above the section\r\n${rendered.replace("- [x] `cart-10`", "- [ ] `cart-10`").replace("- [x] `cart-9`", "- [X] `cart-9`").replace("- [ ] **Write", "- [x] **Write").replaceAll("\n", "\r\n")}\r\n\r\n${REPORT}`;
  assert.deepEqual(parseProposals(chosen), { done: false, env: "production", ticked: ["cart-9"], unticked: ["cart-10"], submit: true });
  assert.equal(parseProposals(renderProposals(section({ submit: "job", env: "live" })))?.submit, undefined, "the GitLab section has no last box");
  assert.equal(parseProposals(REPORT), undefined);
  assert.equal(parseProposals("<!-- omniqa:proposals env=production -->\n- [x] `cart-9` a section that never closes"), undefined);
});

test("renderOutcome puts what became of each case in the choice's place and leaves the rest of the description byte for byte", () => {
  const body = `Intro\r\n\r\n${renderProposals(section({ submit: "box", env: "production" }))}\n\n${REPORT}`;
  const done = renderOutcome(body, [
    { id: "cart-9", outcome: "written", file: "tests/cart.e2e.ts", environment: "production" },
    { id: "cart-10", outcome: "declined" },
    { id: "cart-11", outcome: "needs-human", reason: "the coupon field\nnever appears" },
    { id: "cart-13", outcome: "unchanged", reason: "it is written in tests/plan.md" },
    { id: "cart-12", outcome: "not-written", reason: `budget of 400 model calls reached ${"x".repeat(400)}` },
  ]);
  assert.equal(done.slice(0, done.indexOf("<!-- /omniqa:proposals -->")), "Intro\r\n\r\n<!-- omniqa:proposals done -->\n## Proposed tests\n\n- `cart-9` written: tests/cart.e2e.ts, passed on production\n- `cart-10` declined\n- `cart-11` needs a human: the coupon field never appears\n- `cart-13` not written: it is written in tests/plan.md\n" + [`- \`cart-12\` not written: budget of 400 model calls reached ${"x".repeat(300 - "budget of 400 model calls reached ".length)}…; it stays planned (omniqa write --case cart-12)\n`].join(""));
  assert.ok(done.endsWith(`<!-- /omniqa:proposals -->\n\n${REPORT}`));
  assert.deepEqual(parseProposals(done), { done: true, ticked: [], unticked: [] });
  assert.equal(renderOutcome(REPORT, [{ id: "cart-9", outcome: "declined" }]), REPORT, "no section, nothing to replace");
});

test("a pull request that collects several syncs keeps one choice: a later sync's proposals join the open section as it stands, ticks and all; a choice already made stays as its outcome, under the new one", () => {
  const later = [{ id: "cart-11", title: "A member removes a coupon" }, CASES[0]!];
  const first = renderProposals(section({ submit: "box", env: "production" }));
  // The reviewer unticked a case and wrote a line; the next sync proposes one more case, one that is there already, and names one it left out.
  const chosen = first.replace("- [x] `cart-10`", "- [ ] `cart-10`").replace("- [ ] **Write", "Not the second one, please.\r\n- [ ] **Write");
  const carried = carriedProposals(`${chosen}\n\n${REPORT}`, section({ cases: later, submit: "box", env: "production", leftOut: ["A member stacks two coupons"] }));
  assert.equal(
    carried,
    [
      "<!-- omniqa:proposals env=production -->",
      "## Proposed tests",
      "",
      "This change added functionality no test covers. Untick what you do not want, then tick the last box: the chosen tests are written into this pull request, the others are declined and not proposed again.",
      "",
      "- [x] `cart-9` A member applies a coupon at checkout and sees the discounted total (changes data on production)",
      "- [ ] `cart-10` A member sees an error under the coupon field for a code that does not exist",
      "- [x] `cart-11` A member removes a coupon",
      "Not the second one, please.",
      "- [ ] **Write the selected tests**",
      "",
      "Left out, over the limit of ten:",
      "- A member stacks two coupons",
      "<!-- /omniqa:proposals -->",
    ].join("\n"),
    "the report is the latest sync's, so none is carried",
  );
  assert.deepEqual(parseProposals(carried), { done: false, env: "production", ticked: ["cart-9", "cart-11"], unticked: ["cart-10"], submit: false });
  // One more sync: what it left out joins the list that is there.
  assert.match(carriedProposals(carried, section({ cases: [], leftOut: ["A guest sees no coupon field"], submit: "box", env: "production" })), /\nLeft out, over the limit of ten:\n- A member stacks two coupons\n- A guest sees no coupon field\n<!-- \/omniqa:proposals -->$/);
  // A section someone emptied of its cases takes the new ones above its last box.
  assert.match(carriedProposals(first.replace(/^- \[x\] `cart-\d+`.*\n/gm, ""), section({ cases: [later[0]!], submit: "box", env: "production" })), /\n\n- \[x\] `cart-11` A member removes a coupon\n- \[ \] \*\*Write the selected tests\*\*\n<!-- \/omniqa:proposals -->$/);
  // A sync that proposes nothing carries the choice as it is; a description without one carries nothing.
  assert.equal(carriedProposals(`${first}\n\n${REPORT}`), first);
  assert.equal(carriedProposals(REPORT), "");
  assert.equal(carriedProposals(REPORT, section({ submit: "box", env: "production" })), first);
  // A list nobody chooses from (no job reads boxes) names the command that writes its own cases: a later one stands above it, each whole.
  const plain = renderProposals(section({ instead: "`omniqa write --case cart-9,cart-10` writes them." }));
  const laterPlain = section({ cases: [later[0]!], instead: "`omniqa write --case cart-11` writes them." });
  assert.equal(carriedProposals(`${plain}\n\n${REPORT}`, laterPlain), `${renderProposals(laterPlain)}\n\n${plain}`);
  // Under a choice somebody is making, though: that one stays first, since the first section is the one a job reads.
  assert.equal(carriedProposals(`${chosen}\n\n${REPORT}`, laterPlain), `${chosen.replace("\r\n", "\n")}\n\n${renderProposals(laterPlain)}`);
  // Once the choice was made its outcome stays, and a new choice comes first: the first section is the one a job reads.
  const made = renderOutcome(`${chosen}\n\n${REPORT}`, [{ id: "cart-9", outcome: "written", file: "tests/cart.e2e.ts", environment: "production" }, { id: "cart-10", outcome: "declined" }]);
  const again = carriedProposals(made, section({ cases: [later[0]!], submit: "box", env: "production" }));
  assert.equal(again, `${renderProposals(section({ cases: [later[0]!], submit: "box", env: "production" }))}\n\n<!-- omniqa:proposals done -->\n## Proposed tests\n\n- \`cart-9\` written: tests/cart.e2e.ts, passed on production\n- \`cart-10\` declined\n<!-- /omniqa:proposals -->`);
  assert.deepEqual(parseProposals(again), { done: false, env: "production", ticked: ["cart-11"], unticked: [], submit: false });
});
