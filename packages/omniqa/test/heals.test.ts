import { test } from "node:test";
import assert from "node:assert/strict";
import { healRequest, md, type HealedTest } from "../src/heals.ts";

const head = (tab: string) => `## Healed: the product works, the tests were updated\n\nEach test below passed again with its updated step. Merging keeps the updated steps and the refreshed coverage; **${tab}** shows each step as it was and as it is.`;
/** A reason as a model writes it: longer than a description shows. */
const LONG = "The confirmation moved from its own page into a dialog over the cart: the order number, the total and the delivery date are all there and nothing about what the buyer gets has changed, so the recording was out of date.";
const CHECKOUT: HealedTest[] = [
  { title: "a returning buyer pays for a cart of several items with a saved card and a discount code applied at the last step", steps: [{ n: "3", words: 'click "Pay now"', why: 'the same flow, the button was "Place order"' }, { n: "5", words: "the order number is shown", why: LONG }, { n: "6", words: 'click "Back to the shop"', why: "the link became a button" }] },
  { title: "buyer removes an item", steps: [{ n: "2", words: 'click "Remove"', why: "the link became an icon button" }] },
];

test("a heal request's description is a headline, a sentence and a table: a row for each healed step, the group (the link to its job) and the test on the first row of a test alone, a title whole, a reason over 160 characters cut at a word", () => {
  const job = "https://ci.example.test/jobs/7";
  assert.equal(healRequest(CHECKOUT, { group: "@checkout", job, tab: "Changes" }).body, [
    head("Changes"),
    "",
    "| Group | Test | Healed step | Why |",
    "|---|---|---|---|",
    `| [\`@checkout\`](${job}) | a returning buyer pays for a cart of several items with a saved card and a discount code applied at the last step | **3** · click "Pay now" | the same flow, the button was "Place order" |`,
    "|  |  | **5** · the order number is shown | The confirmation moved from its own page into a dialog over the cart: the order number, the total and the delivery date are all there and nothing about what… |",
    '|  |  | **6** · click "Back to the shop" | the link became a button |',
    `| [\`@checkout\`](${job}) | buyer removes an item | **2** · click "Remove" | the link became an icon button |`,
    "",
  ].join("\n"));
  // Outside CI there is no job to link, and GitHub calls the tab its own way.
  assert.equal(healRequest(CHECKOUT.slice(1), { group: "untagged", tab: "Files changed" }).body, `${head("Files changed")}\n\n| Group | Test | Healed step | Why |\n|---|---|---|---|\n| \`untagged\` | buyer removes an item | **2** · click "Remove" | the link became an icon button |\n`);
  // A run of every group names no group.
  assert.equal(healRequest(CHECKOUT, { tab: "Changes" }).body.split("\n").slice(4, 7).join("\n"), '| Test | Healed step | Why |\n|---|---|---|\n| a returning buyer pays for a cart of several items with a saved card and a discount code applied at the last step | **3** · click "Pay now" | the same flow, the button was "Place order" |');
  assert.equal(healRequest(CHECKOUT, { tab: "Changes" }).body.split("\n")[7], "|  | **5** · the order number is shown | The confirmation moved from its own page into a dialog over the cart: the order number, the total and the delivery date are all there and nothing about what… |");
});

test("a step names its device where the heals are on more than one, and what a cell says cannot break the table or call anyone: a bar, a line break, a tag, an at sign before a name", () => {
  const both: HealedTest[] = [{ title: "sign in | with a code <b> @home", steps: [{ n: "1", words: 'fill "Email"', why: "a new label,\nsays @qa", project: "desktop" }, { n: "1", words: 'fill "Email"', why: "a new label", project: "mobile" }] }];
  assert.deepEqual(healRequest(both, { tab: "Changes" }).body.split("\n").slice(6, 8), [
    '| sign in \\| with a code &lt;b> @&#8203;home | **1** · fill "Email" · desktop | a new label, says @&#8203;qa |',
    '|  | **1** · fill "Email" · mobile | a new label |',
  ]);
  assert.equal(healRequest([{ title: "t", steps: [{ n: "1", words: "w", why: "y", project: "desktop" }] }], { tab: "Changes" }).body.split("\n")[6], "| t | **1** · w | y |", "one device: not named");
  assert.equal(md("mail a@b.test, ask @qa\n<i>"), "mail a@b.test, ask @&#8203;qa &lt;i>", "an address is no mention");
});

test("a job that adds to the request its run shares puts its rows under the table's last row, whatever stands after the table; a description without the table gets the whole of it", () => {
  const first = healRequest(CHECKOUT.slice(1), { group: "@cart", tab: "Changes" });
  const next = healRequest([{ title: "buyer signs in", steps: [{ n: "1", words: 'fill "Email"', why: "a new label" }] }], { group: "@auth", tab: "Changes" });
  const row = '| `@auth` | buyer signs in | **1** · fill "Email" | a new label |';
  assert.equal(next.add(first.body), `${first.body}${row}\n`);
  assert.equal(next.add(`${first.body}\nA note by hand.\n`), `${first.body}${row}\n\nA note by hand.\n`);
  assert.equal(next.add("first-run recordings"), `first-run recordings\n\n${next.body}`);
});
