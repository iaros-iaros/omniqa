import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadSteps, notTheWriters, shownSteps, stepsRecording } from "../src/steps.ts";

const project = async (files: Record<string, string>): Promise<string> => {
  const tests = join(await realpath(await mkdtemp(join(tmpdir(), "omniqa-steps-"))), "tests");
  await mkdir(join(tests, "steps", "deeper"), { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(tests, name), text);
  return tests;
};

test("the steps functions of a project are the functions its steps files export, each by its name and with its file: a value, a default export, a file that is no script and a folder in the folder are none", async () => {
  const tests = await project({
    "steps/cart.ts": 'export async function addToCart({ agent }, count = 1) { await agent.do("add " + count); return count; }\nexport const empty = async ({ agent }) => { await agent.do("empty the cart"); };\nexport const LIMIT = 3;\nexport default function unnamed() {}\n',
    "steps/wizard.mjs": "export function finishWizard() {}\n",
    "steps/notes.md": "export function readMe() {}\n",
    "steps/types.d.ts": "export declare function typed(): void;\n",
    "steps/deeper/more.ts": "export function deeper() {}\n",
    "cart.e2e.ts": "export function aTest() {}\n",
  });
  const found = await loadSteps(tests);
  assert.deepEqual([...found].map(([name, fn]) => [name, fn.name, fn.file.slice(tests.length + 1)]), [["addToCart", "addToCart", "steps/cart.ts"], ["empty", "empty", "steps/cart.ts"], ["finishWizard", "finishWizard", "steps/wizard.mjs"]]);
  // A function is handed its fixtures, and after them the values of its call.
  const said: string[] = [];
  assert.equal(await found.get("addToCart")!.run({ agent: { do: async (words: string) => void said.push(words) } }, 2), 2);
  assert.deepEqual(said, ["add 2"]);
  assert.deepEqual([...(await loadSteps(join(tests, "nowhere")))], [], "a project without the folder has none");
});

test("a name is one steps function's: two files that export it stop the run with both files, and a steps file that does not load says which it is", async () => {
  const twice = await project({ "steps/cart.ts": "export function pay() {}\n", "steps/checkout.ts": "export function open() {}\nexport function pay() {}\n" });
  await assert.rejects(loadSteps(twice), (err: Error) => {
    assert.match(err.message, /^omniqa: two steps functions are named pay, in \S*tests\/steps\/cart\.ts and in \S*tests\/steps\/checkout\.ts: agent\.steps\.pay\(\) would be either, so one of them takes another name$/);
    return true;
  });
  const broken = await project({ "steps/cart.ts": "export function pay() {\n" });
  await assert.rejects(loadSteps(broken), /^Error: omniqa: \S*tests\/steps\/cart\.ts: \S/);
});

test("a steps file is recorded beside the recordings of the tier it ran on, each tier its own", () => {
  assert.deepEqual([stepsRecording("/p/tests", "dev", "/p/tests/steps/cart.ts"), stepsRecording("/p/tests", "prod", "/p/tests/steps/cart.mjs")], ["/p/tests/__recordings__/dev/steps/cart.json", "/p/tests/__recordings__/prod/steps/cart.json"]);
});

test("what a writer is shown of a project's steps functions: each one it can call, by its file and its name with the lines of its body, and none that is a person's to call, which is one handed more than the agent or one whose call takes values", async () => {
  const tests = await project({
    "steps/cart.ts": 'export async function addToCartTwice({ agent }, count) {\n  await agent.do("add " + count);\n}\n\nexport async function $pay({ agent }) { await agent.do("pay"); }\n\nexport async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n\nexport const empty = async ({ agent }) => {\n  await agent.do("empty the cart");\n};\n\nexport async function bare(agent) {\n  await agent.do("x");\n}\n',
    "steps/mail.ts": "export async function confirm({ agent, mail }) {\n  await mail.open(/Confirm/i, /confirm/i);\n}\n",
  });
  const found = await loadSteps(tests);
  assert.deepEqual([...found.values()].map((fn) => [fn.name, notTheWriters(fn)]), [["$pay", undefined], ["addToCart", undefined], ["addToCartTwice", "its call takes values"], ["bare", "its first argument is no { agent }"], ["empty", undefined], ["confirm", "it is handed mail besides the agent"]], "a file's functions by their names, as a module lists what it exports");
  const [cart, empty, pay] = [
    ["tests/steps/cart.ts › addToCart", '  await agent.do("click \\"Add to cart\\"");', '  await agent.assert("the cart shows one item");'],
    ["tests/steps/cart.ts › empty", '  await agent.do("empty the cart");'],
    // A function written on one line is shown as that line, and never as the lines of the function after it. (addToCart's lines are its own, not those of addToCartTwice before it.)
    ["tests/steps/cart.ts › $pay", '  export async function $pay({ agent }) { await agent.do("pay"); }'],
  ];
  assert.deepEqual(await shownSteps(dirname(tests), found), [...pay, ...cart, ...empty]);
  // A test's reviewer is shown the ones the test calls.
  assert.deepEqual(await shownSteps(dirname(tests), found, { only: ["empty", "confirm", "nowhere"] }), empty);
  // Where they outgrow the room, the first is shown whole and the others are named.
  assert.deepEqual(await shownSteps(dirname(tests), found, { max: 220 }), [...pay, ...cart, "More steps functions, their steps not shown:", "tests/steps/cart.ts › empty"]);
  assert.deepEqual(await shownSteps(dirname(tests), found, { max: 1 }), [...pay, "More steps functions, their steps not shown:", "tests/steps/cart.ts › addToCart", "tests/steps/cart.ts › empty"], "the first whatever its length");
  assert.deepEqual(await shownSteps(dirname(tests), new Map()), []);
});
