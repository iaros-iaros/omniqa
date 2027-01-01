import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSteps, stepsRecording } from "../src/steps.ts";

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
