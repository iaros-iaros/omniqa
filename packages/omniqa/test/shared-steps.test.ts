import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildPlan, normalizeConfig, parseProduct, planPath, recordingPath, stepKey, testTitle, writePlan, type Models, type Recording, type StoredEntry } from "@omniqa/core";
import { recordingOf, share, shareAll, sharedRun, shareSteps, stepsName, type Line, type Replay, type SharingFunction, type SharingTest } from "../src/shared-steps.ts";
import { stepsRecording } from "../src/steps.ts";
import { placed, placedWords, renderE2eTest, suiteFile, upsertTest, type StepKind, type TestStep } from "../src/writer.ts";

// ---- the rule on its own: tests and functions as their lines, each step with what it has recorded ----

/** `do a`, `assert b`, `goto /`, `steps addToCart`: a step by its kind and its words. */
const step = (said: string): TestStep => ({ kind: said.slice(0, said.indexOf(" ")) as StepKind, value: said.slice(said.indexOf(" ") + 1) });
/** What `by` recorded for a step: a click that names who recorded it, or a quote that does. */
const recorded = (s: TestStep, by: string): StoredEntry | undefined => (s.kind === "do" ? { intent: s.value, actions: [{ verb: "click", value: by }] } : s.kind === "assert" ? { claim: s.value, evidence: `${by} saw it` } : undefined);
const text = (s: TestStep): string => (s.kind === "do" ? `  await agent.do(${JSON.stringify(s.value)});` : s.kind === "assert" ? `  await agent.assert(${JSON.stringify(s.value)});` : s.kind === "steps" ? `  await agent.steps.${s.value}();` : s.kind === "goto" ? `  await page.goto(${JSON.stringify(s.value)});` : `  await expect(page).toHaveTitle(/${s.value}/);`);
const lines = (by: string, said: string[]): Line[] =>
  said.map(step).map((s) => {
    const entry = recorded(s, by);
    return { text: text(s), step: s, ...(entry === undefined ? {} : { entry }) };
  });
const t = (id: string, ...said: string[]): SharingTest => ({ id, lines: lines(id, said) });
const f = (name: string, open: boolean, ...said: string[]): SharingFunction => ({ name, open, lines: lines(name, said) });
const texts = (of: { lines: Line[] }): string[] => of.lines.map((l) => l.text.trim());

test("the steps a new test shares with another: a run of two or more that follow each other in both, the one the most tests have first and then the longest; one shared step, steps with another line between them and steps the test alone repeats are none", () => {
  const mine = t("shop-9", "goto /", "do a", "assert b", "do c", "assert d", "expectTitle Shop", "do a", "assert b");
  const one = t("shop-1", "goto /", "do a", "assert b", "do c", "assert d", "do y");
  const two = t("shop-2", "goto /", "do a", "assert b", "do z");
  assert.deepEqual(sharedRun(mine, [one, two], []), { at: 1, length: 2, tests: ["shop-1", "shop-2"] }, "a b is in three tests, a b c d in two");
  assert.deepEqual(sharedRun(mine, [one], []), { at: 1, length: 4, tests: ["shop-1"] }, "the longest of what the same tests share");
  assert.equal(sharedRun(t("shop-9", "goto /", "do a", "assert x", "do a", "assert x"), [t("shop-1", "do a", "do q")], []), undefined, "one step in common, and a run only the test itself has twice");
  assert.equal(sharedRun(t("shop-9", "do a", "goto /b", "assert b"), [t("shop-1", "do a", "assert b")], []), undefined, "a line between the two in the new test");
  assert.equal(sharedRun(t("shop-9", "do a", "assert b"), [t("shop-1", "do a", "expectTitle Shop", "assert b")], []), undefined, "a line between the two in the other");
  // A step is its kind, its words and, of an assert that waits, how long: the same words wait in one test and not in the other.
  const waits = t("shop-9", "do a", "assert b");
  (waits.lines[1] as Line).step = { kind: "assert", value: "b", timeout: 180_000 };
  assert.equal(sharedRun(waits, [t("shop-1", "do a", "assert b")], []), undefined);
  assert.equal(sharedRun(t("shop-9", "do a", "do b"), [t("shop-1", "do a", "assert b")], []), undefined, "a do is no assert of the same words");
});

test("steps a steps function has already: the whole of one is a call of it, before anything else the test shares; a part of one is taken where every test that calls the function can be rewritten; a run that goes on past a function's steps is none", () => {
  const fn = f("addToCart", true, "do a", "assert b", "do c");
  const caller = t("shop-1", "goto /", "steps addToCart", "do y");
  assert.deepEqual(sharedRun(t("shop-9", "goto /", "do a", "assert b", "do c", "do q"), [caller], [fn]), { at: 1, length: 3, fn: { name: "addToCart", from: 0 }, tests: ["shop-1"] });
  // What two other tests share inside it does not cut a function the new test has whole.
  const inline = [t("shop-2", "assert b", "do c", "do q", "do r"), t("shop-3", "assert b", "do c", "do q")];
  assert.deepEqual(sharedRun(t("shop-9", "goto /", "do a", "assert b", "do c", "do q"), [caller, ...inline], [fn]), { at: 1, length: 3, fn: { name: "addToCart", from: 0 }, tests: ["shop-1"] });
  // A function nobody of these tests calls, and one that is not theirs to cut, is still one to call.
  assert.deepEqual(sharedRun(t("shop-9", "do a", "assert b", "do c"), [], [{ ...fn, open: false }]), { at: 0, length: 3, fn: { name: "addToCart", from: 0 }, tests: [] });
  // A part of it: its first two steps, its last two.
  assert.deepEqual(sharedRun(t("shop-9", "goto /", "do a", "assert b", "do q"), [caller], [fn]), { at: 1, length: 2, fn: { name: "addToCart", from: 0 }, tests: ["shop-1"] });
  assert.deepEqual(sharedRun(t("shop-9", "goto /", "assert b", "do c"), [caller, t("shop-2", "assert b", "do c")], [fn]), { at: 1, length: 2, fn: { name: "addToCart", from: 1 }, tests: ["shop-1", "shop-2"] });
  assert.equal(sharedRun(t("shop-9", "goto /", "do a", "assert b", "do q"), [caller], [{ ...fn, open: false }]), undefined, "a caller that is not among the tests: the function stays whole");
  assert.equal(sharedRun(t("shop-9", "goto /", "do a", "assert b", "do q"), [], [fn]), undefined, "a function no test calls is no second test");
  assert.equal(sharedRun(t("shop-9", "goto /", "do c", "do y"), [caller], [fn]), undefined, "the function's last step and the caller's next are no run: a function is never made longer");
});

test("a shared run becomes a steps function: each test has the call in the run's place, as one step of its recording, and the function has the steps with what the new test recorded for them and, of the older test's, what the new one has not", () => {
  const mine = t("shop-9", "goto /", "do a", "assert b", "do q", "do a", "assert b");
  const one = t("shop-1", "goto /", "do x", "do a", "assert b", "do y");
  // The older test runs on a phone too, where its first step took another way and its second was seen by other words.
  (one.lines[2] as Line).entry = { intent: "a", actions: [{ verb: "click", value: "shop-1" }], projects: { mobile: [{ verb: "click", value: "shop-1 on mobile" }] } };
  (one.lines[3] as Line).entry = { claim: "b", projects: { mobile: "shop-1 saw it on mobile" } };
  const functions: SharingFunction[] = [];
  const found = sharedRun(mine, [one], functions);
  assert.deepEqual(found, { at: 1, length: 2, tests: ["shop-1"] });
  const fn = share(found!, "addToCart", mine, [one], functions);
  assert.deepEqual(functions, [fn]);
  assert.deepEqual([fn.name, fn.open, fn.made, texts(fn)], ["addToCart", true, true, ['await agent.do("a");', 'await agent.assert("b");']]);
  assert.deepEqual(texts(mine), ['await page.goto("/");', "await agent.steps.addToCart();", 'await agent.do("q");', "await agent.steps.addToCart();"], "every place the test has the run at");
  assert.deepEqual(texts(one), ['await page.goto("/");', 'await agent.do("x");', "await agent.steps.addToCart();", 'await agent.do("y");']);
  assert.deepEqual([mine.changed, one.changed], [true, true]);
  assert.deepEqual(recordingOf(fn.lines), {
    [stepKey(0, "a")]: { intent: "a", actions: [{ verb: "click", value: "shop-9" }], projects: { mobile: [{ verb: "click", value: "shop-1 on mobile" }] } },
    [stepKey(1, "b")]: { claim: "b", evidence: "shop-9 saw it", projects: { mobile: "shop-1 saw it on mobile" } },
  });
  // A test's steps are counted anew: the call is one, and the steps behind it moved up with what they had recorded.
  assert.deepEqual(recordingOf(one.lines), {
    [stepKey(0, "x")]: { intent: "x", actions: [{ verb: "click", value: "shop-1" }] },
    [stepKey(1, "agent.steps.addToCart")]: { steps: "addToCart" },
    [stepKey(2, "y")]: { intent: "y", actions: [{ verb: "click", value: "shop-1" }] },
  });
  assert.deepEqual(recordingOf(mine.lines), {
    [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" },
    [stepKey(1, "q")]: { intent: "q", actions: [{ verb: "click", value: "shop-9" }] },
    [stepKey(2, "agent.steps.addToCart")]: { steps: "addToCart" },
  });
  assert.equal(sharedRun(mine, [one], functions), undefined, "nothing is left to share");
});

test("a new test that has the whole of a steps function calls it, and the function stays as it is; one that has a part of it makes the function that part, and the rest goes back into every test that called it, as lines of their own with what the function had recorded", () => {
  const functions = [f("addToCart", true, "do a", "assert b", "do c")];
  const [one, two] = [t("shop-1", "goto /", "steps addToCart", "do y"), t("shop-2", "goto /", "do x", "steps addToCart")];
  const whole = t("shop-8", "goto /", "do a", "assert b", "do c", "do q");
  const kept = share(sharedRun(whole, [one, two], functions)!, "unused", whole, [one, two], functions);
  assert.deepEqual([kept.name, kept.changed, kept.made, texts(kept).length, functions.length], ["addToCart", undefined, undefined, 3, 1]);
  assert.deepEqual(texts(whole), ['await page.goto("/");', "await agent.steps.addToCart();", 'await agent.do("q");']);
  assert.deepEqual([whole.changed, one.changed, two.changed], [true, undefined, undefined], "the tests that call it already are not touched");
  assert.deepEqual(recordingOf(kept.lines)[stepKey(0, "a")], { intent: "a", actions: [{ verb: "click", value: "addToCart" }] }, "the function's own recording stays");
  // What the new test recorded on another device goes into the function's recording, which every test that calls it reads; never into that of a function a test outside these calls.
  for (const open of [true, false]) {
    const theirs = [f("addToCart", open, "do a", "assert b")];
    const phone = t("shop-7", "do a", "assert b");
    (phone.lines[0] as Line).entry = { intent: "a", actions: [{ verb: "click", value: "shop-7" }], projects: { mobile: [{ verb: "click", value: "shop-7 on mobile" }] } };
    const called = share(sharedRun(phone, [], theirs)!, "unused", phone, [], theirs);
    assert.deepEqual([called.changed, recordingOf(called.lines)[stepKey(0, "a")]], open ? [true, { intent: "a", actions: [{ verb: "click", value: "addToCart" }], projects: { mobile: [{ verb: "click", value: "shop-7 on mobile" }] } }] : [undefined, { intent: "a", actions: [{ verb: "click", value: "addToCart" }] }]);
  }

  const mine = t("shop-9", "goto /", "do a", "assert b", "do q");
  const found = sharedRun(mine, [one, two, whole], functions);
  assert.deepEqual(found, { at: 1, length: 2, fn: { name: "addToCart", from: 0 }, tests: ["shop-1", "shop-2", "shop-8"] });
  const cut = share(found!, "unused", mine, [one, two, whole], functions);
  assert.deepEqual([cut.name, cut.changed, cut.made, texts(cut)], ["addToCart", true, undefined, ['await agent.do("a");', 'await agent.assert("b");']]);
  assert.deepEqual(texts(mine), ['await page.goto("/");', "await agent.steps.addToCart();", 'await agent.do("q");']);
  assert.deepEqual(texts(one), ['await page.goto("/");', "await agent.steps.addToCart();", 'await agent.do("c");', 'await agent.do("y");']);
  assert.deepEqual(texts(two), ['await page.goto("/");', 'await agent.do("x");', "await agent.steps.addToCart();", 'await agent.do("c");']);
  assert.deepEqual([one.changed, two.changed, whole.changed], [true, true, true]);
  assert.deepEqual(recordingOf(cut.lines), { [stepKey(0, "a")]: { intent: "a", actions: [{ verb: "click", value: "addToCart" }] }, [stepKey(1, "b")]: { claim: "b", evidence: "addToCart saw it" } });
  assert.deepEqual(recordingOf(one.lines), {
    [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" },
    [stepKey(1, "c")]: { intent: "c", actions: [{ verb: "click", value: "addToCart" }] },
    [stepKey(2, "y")]: { intent: "y", actions: [{ verb: "click", value: "shop-1" }] },
  });
  // The steps before the part go back before the call.
  const last = [f("pay", true, "do a", "assert b", "do c")];
  const payer = t("shop-1", "steps pay");
  const end = t("shop-9", "assert b", "do c");
  share(sharedRun(end, [payer], last)!, "unused", end, [payer], last);
  assert.deepEqual([texts(payer), texts(end), texts(last[0]!)], [['await agent.do("a");', "await agent.steps.pay();"], ["await agent.steps.pay();"], ['await agent.assert("b");', 'await agent.do("c");']]);
});

test("a steps function's name is the model's where it is a name a test can call and no function has it, and else is made of the words of its first step", () => {
  const steps = [step('do click "Add to cart"'), step("assert the cart shows one item")];
  assert.equal(stepsName({ name: "addToCart" }, steps, new Set()), "addToCart");
  for (const answer of [{ name: "addToCart" }, { name: "add to cart" }, { name: "AddToCart" }, { name: "then" }, { name: "delete" }, { name: "" }, { name: 7 }, {}, undefined, "addToCart"]) assert.equal(stepsName(answer, steps, new Set(["addToCart"])), "clickAddToCart", JSON.stringify(answer));
  assert.equal(stepsName({}, steps, new Set(["clickAddToCart", "clickAddToCart2"])), "clickAddToCart3", "a name that is taken is counted on");
  assert.equal(stepsName({}, [step("do open the menu, then the third of the seven settings pages"), step("assert x")], new Set()), "openTheMenuThenThe", "its first five words");
  assert.equal(stepsName({}, [step("do нажать «Купить»"), step("assert x")], new Set()), "sharedSteps", "words a test's call cannot be written in");
  assert.equal(stepsName({}, [step("do delete"), step("assert x")], new Set()), "deleteSteps", "a word of the language is no name");
});

// ---- on a project's files: the tests of its plan, their recordings, its steps files ----

const MODEL = { provider: "openai-compatible", model: "fake", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "OPENAI_API_KEY" };
const config = normalizeConfig({ models: { default: MODEL }, projects: [{ name: "desktop" }, { name: "mobile", device: "iPhone 17" }] }, () => {});
const environment = (more = "") => parseProduct(`name: Shop\nenvironments:\n  stage: { url: https://shop.test${more} }\n`, {}).environments.stage!;

interface Made {
  title: string;
  steps: string[];
  /** The suite of its case, whose file its test is in. Default: shop. */
  suite?: string;
  tags?: string[];
  devices?: string[];
  tier?: "dev" | "prod";
  /** The places of the steps that have nothing recorded. */
  unrecorded?: number[];
  /** The places of the steps the phone recorded its own way. */
  mobile?: number[];
}

/** A project as `omniqa write` left it: a plan of written cases, each with its test in its suite's file and its steps recorded by the first project, and the steps files given. */
async function project(cases: Made[], steps: Record<string, { source: string; recorded: Record<string, string[]> }> = {}): Promise<{ cwd: string; testDir: string; file: string; read(rel: string): Promise<string>; recording(rel: string): Promise<Recording>; tree(): Promise<Record<string, string>> }> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "omniqa-shared-")));
  const testDir = join(cwd, "tests");
  const of = (slug: string): Made[] => cases.filter((c) => (c.suite ?? "shop") === slug);
  const plan = buildPlan({ suites: [...new Set(cases.map((c) => c.suite ?? "shop"))].map((slug) => ({ slug, title: slug === "shop" ? "Shop" : slug, cases: of(slug).map((c) => ({ title: c.title, type: "e2e" as const, priority: "P1" as const, tier: c.tier ?? "dev", mutating: false, preconditions: "", knowledge: [], routes: ["/"], tags: c.tags ?? ["@cart"] })) })) }, { product: "Shop", date: "2027-01-02" });
  for (const [suite, i, c] of plan.suites.flatMap((one) => one.cases.map((row, n) => [one.slug, n, row] as const))) {
    const made = of(suite)[i] as Made;
    c.devices = made.devices ?? ["desktop"];
    const file = suiteFile(testDir, suite, "e2e", made.tier ?? "dev");
    const said = made.steps.map(step);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, upsertTest(await readFile(file, "utf8").catch(() => undefined), c.id, renderE2eTest(c, said), "e2e"));
    const sidecar = recordingPath(testDir, file);
    const data = JSON.parse(await readFile(sidecar, "utf8").catch(() => "{}")) as Recording;
    const own: Record<string, StoredEntry> = {};
    for (const [place, s] of said.filter(placed).entries()) {
      const entry = s.kind === "steps" ? { steps: s.value } : recorded(s, c.id);
      const phone = made.mobile?.includes(place) === true ? recorded(s, `${c.id} on mobile`) : undefined;
      if (entry !== undefined && made.unrecorded?.includes(place) !== true) own[stepKey(place, placedWords(s))] = phone === undefined ? entry : ({ ...entry, projects: { mobile: "intent" in phone ? phone.actions : "claim" in phone ? phone.evidence : undefined } } as StoredEntry);
    }
    data[testTitle(c)] = own;
    await mkdir(dirname(sidecar), { recursive: true });
    await writeFile(sidecar, `${JSON.stringify(data, null, 2)}\n`);
    c.status = "written";
    c.file = `tests/${made.tier ?? "dev"}/e2e/${suite}.e2e.ts`;
  }
  await writePlan(planPath(testDir), plan);
  for (const [name, one] of Object.entries(steps)) {
    const file = join(testDir, "steps", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, one.source);
    const sidecar = stepsRecording(testDir, "dev", file);
    await mkdir(dirname(sidecar), { recursive: true });
    await writeFile(sidecar, `${JSON.stringify(Object.fromEntries(Object.entries(one.recorded).map(([fn, said]) => [fn, Object.fromEntries(said.map(step).map((s, i) => [stepKey(i, s.value), recorded(s, fn)]))])), null, 2)}\n`);
  }
  const read = (rel: string): Promise<string> => readFile(join(cwd, rel), "utf8");
  return {
    cwd,
    testDir,
    file: "tests/dev/e2e/shop.e2e.ts",
    read,
    recording: async (rel) => JSON.parse(await read(rel)) as Recording,
    async tree() {
      const found: Record<string, string> = {};
      // A folder too, by its name: one the rule made for a file it took back is not left behind.
      for (const e of await readdir(testDir, { recursive: true, withFileTypes: true })) found[join(e.parentPath, e.name).slice(cwd.length + 1)] = e.isFile() ? await readFile(join(e.parentPath, e.name), "utf8") : "";
      return found;
    },
  };
}

/** The rule on a project, its model and its runs played here: what it printed, what it ran, what it answered. */
async function shared(p: { cwd: string }, id: string, o: { name?: unknown; fails?: Record<string, string>; environment?: ReturnType<typeof environment>; config?: typeof config; hide?: (text: string) => string } = {}) {
  const [out, ran, asked]: [string[], [string, string[]][], string[]] = [[], [], []];
  const models: Models = {
    async complete<T>(role: string, req: { prompt: string }): Promise<T> {
      asked.push(`${role}\n${req.prompt}`);
      if (o.name instanceof Error) throw o.name;
      return (o.name ?? { name: "addToCart" }) as T;
    },
  };
  const replay: Replay = async (tests, device) => {
    ran.push([device, tests.map((one) => one.id)]);
    return new Map(Object.entries(o.fails ?? {}).filter(([failed]) => tests.some((one) => one.id === failed)));
  };
  const wrote = await shareSteps({ cwd: p.cwd, env: {}, config: o.config ?? config, id, envName: "stage", environment: o.environment ?? environment(), models, ...(o.hide === undefined ? {} : { hide: o.hide }), out: (line) => out.push(line), log: (line) => out.push(`log: ${line}`), progress: () => {}, replay });
  return { out, ran, asked, wrote };
}

const CART = ['do click "Add to cart"', "assert the cart shows one item"];
const HEAD = '// Written by omniqa write from tests/plan.md; edit freely, the recordings live in __recordings__/.\nimport { test, expect } from "omniqa/test";\n';
const STEPS_HEAD = "// Written by omniqa write and omniqa steps: steps that several tests share, each test calling them as agent.steps.<name>(); edit freely, the recordings live in __recordings__/.\n";

test("a test that was just written shares two steps with an approved one: the steps are a function in the steps file of the older test's group, both tests call it, its recording is the tests' own with no model asked, and each test is replayed once on the devices it runs on", async () => {
  const p = await project([
    { title: "A guest adds a widget", steps: ["goto /", ...CART, "do open the cart"], devices: ["desktop", "mobile"] },
    { title: "A guest sees the cart", steps: ["goto /", "do look around", ...CART, "expectTitle Shop"], tags: ["@checkout"] },
  ]);
  const r = await shared(p, "shop-2", { hide: (shown) => shown.replaceAll("widget", "[redacted]") });
  assert.deepEqual(r.wrote, ["tests/__recordings__/dev/e2e/shop.json", "tests/__recordings__/dev/steps/cart.json", "tests/dev/e2e/shop.e2e.ts", "tests/steps/cart.ts"]);
  assert.equal(await p.read("tests/steps/cart.ts"), `${STEPS_HEAD}\nexport async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n`);
  assert.equal(await p.read(p.file), `${HEAD}
test("shop-1: A guest adds a widget", { tag: ["@cart", "*desktop", "*mobile"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.steps.addToCart();
  await agent.do("open the cart");
});

test("shop-2: A guest sees the cart", { tag: ["@checkout", "*desktop"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.do("look around");
  await agent.steps.addToCart();
  await expect(page).toHaveTitle(/Shop/);
});
`);
  assert.deepEqual(await p.recording("tests/__recordings__/dev/steps/cart.json"), { addToCart: { [stepKey(0, 'click "Add to cart"')]: recorded(step(CART[0]!), "shop-2")!, [stepKey(1, "the cart shows one item")]: recorded(step(CART[1]!), "shop-2")! } }, "the new test's recording, which is minutes old");
  assert.deepEqual(await p.recording("tests/__recordings__/dev/e2e/shop.json"), {
    "shop-1: A guest adds a widget": { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" }, [stepKey(1, "open the cart")]: recorded(step("do open the cart"), "shop-1")! },
    "shop-2: A guest sees the cart": { [stepKey(0, "look around")]: recorded(step("do look around"), "shop-2")!, [stepKey(1, "agent.steps.addToCart")]: { steps: "addToCart" } },
  });
  assert.deepEqual(r.ran, [["desktop", ["shop-1", "shop-2"]], ["mobile", ["shop-1"]]]);
  assert.deepEqual(r.out, ["shop-2: steps function addToCart (tests/steps/cart.ts): the 2 steps shop-1 and shop-2 share, a call in each now", "shop-2: shop-1 and shop-2 replayed with no model call (desktop, mobile)"]);
  // The model is asked for the name alone, and is told the steps, the tests and the names that are taken.
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0]!, /^writer\nSteps:\n {2}await agent\.do\("click \\"Add to cart\\""\);\n {2}await agent\.assert\("the cart shows one item"\);\nThe tests that share them:\nshop-1: A guest adds a \[redacted\]\nshop-2: A guest sees the cart\nNames that are taken: none$/, "with the secrets a hand may have typed into a test taken out");
  // A second run finds nothing more, and asks nothing.
  const again = await shared(p, "shop-2");
  assert.deepEqual([again.wrote, again.out, again.ran, again.asked], [[], [], [], []]);
});

test("tests of two files that share steps: each file has the call and each file's recording its test's, and the rule answers every file it wrote, which is what a commit takes", async () => {
  const p = await project([
    { title: "A guest adds a widget", steps: ["goto /", ...CART], suite: "cart" },
    { title: "A guest sees the cart", steps: ["goto /", ...CART, "expectTitle Shop"] },
  ]);
  const r = await shared(p, "shop-1");
  assert.deepEqual(r.wrote, ["tests/__recordings__/dev/e2e/cart.json", "tests/__recordings__/dev/e2e/shop.json", "tests/__recordings__/dev/steps/cart.json", "tests/dev/e2e/cart.e2e.ts", "tests/dev/e2e/shop.e2e.ts", "tests/steps/cart.ts"]);
  for (const file of ["tests/dev/e2e/cart.e2e.ts", "tests/dev/e2e/shop.e2e.ts"]) assert.match(await p.read(file), /\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n/, file);
  assert.deepEqual(await p.recording("tests/__recordings__/dev/e2e/cart.json"), { "cart-1: A guest adds a widget": { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" } } });
  assert.deepEqual(await p.recording("tests/__recordings__/dev/e2e/shop.json"), { "shop-1: A guest sees the cart": { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" } } });
  assert.deepEqual(r.ran, [["desktop", ["cart-1", "shop-1"]]]);
  assert.deepEqual(r.out, ["shop-1: steps function addToCart (tests/steps/cart.ts): the 2 steps cart-1 and shop-1 share, a call in each now", "shop-1: cart-1 and shop-1 replayed with no model call (desktop)"]);
});

test("a rewritten test that does not replay with no model: every file is as it was, no steps file is left, and the run says which test it was and why", async () => {
  const p = await project([
    { title: "A guest adds a widget", steps: ["goto /", ...CART] },
    { title: "A guest sees the cart", steps: ["goto /", ...CART, "expectTitle Shop"] },
  ]);
  const before = await p.tree();
  const r = await shared(p, "shop-2", { fails: { "shop-1": 'a model would be asked at step 1 of addToCart ("click \\"Add to cart\\"")' } });
  assert.deepEqual(r.wrote, []);
  assert.deepEqual(await p.tree(), before);
  assert.deepEqual(r.ran, [["desktop", ["shop-1", "shop-2"]]]);
  assert.deepEqual(r.out, ['shop-2: no steps function for the 2 steps shop-1 and shop-2 share: shop-1 did not replay with no model call on desktop (a model would be asked at step 1 of addToCart ("click \\"Add to cart\\"")); each test stays as it was']);
});

test("a model that does not answer the name, and one whose name is taken, leave a new function the name its first step makes", async () => {
  const cases = [
    { title: "A guest adds a widget", steps: ["goto /", ...CART] },
    { title: "A guest sees the cart", steps: ["goto /", ...CART, "expectTitle Shop"] },
  ];
  const p = await project(cases);
  const r = await shared(p, "shop-2", { name: new Error("https://models.test/v1 answered HTTP 402 (payment required)\nbody") });
  assert.match(await p.read("tests/steps/cart.ts"), /\nexport async function clickAddToCart\(\{ agent \}\) \{\n/);
  assert.deepEqual(r.out, ["log: shop-2: no name from the model for a steps function (https://models.test/v1 answered HTTP 402 (payment required)); it is named by its first step", "shop-2: steps function clickAddToCart (tests/steps/cart.ts): the 2 steps shop-1 and shop-2 share, a call in each now", "shop-2: shop-1 and shop-2 replayed with no model call (desktop)"]);
  // A name another steps file has already: two functions of one name would stop every test.
  const taken = await project(cases, { "other.ts": { source: 'export async function addToCart({ agent }, count) {\n  await agent.do("add " + count);\n}\n', recorded: {} } });
  const second = await shared(taken, "shop-2");
  assert.match(await taken.read("tests/steps/cart.ts"), /\nexport async function clickAddToCart\(\{ agent \}\) \{\n/);
  assert.match(second.asked[0]!, /\nNames that are taken: addToCart$/);
});

test("a new test that shares a part of a steps function: the function's file has that part, every test that called it has the rest as lines of its own with the function's recording of them, and all of them are replayed", async () => {
  const source = `// ours\nexport async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n  await agent.do("open the cart");\n}\n\nexport async function pay({ agent }, card) {\n  await agent.do("pay with " + card);\n}\n`;
  const p = await project(
    [
      { title: "A guest opens the cart", steps: ["goto /", "steps addToCart", "assert the cart is open"] },
      { title: "A guest empties the cart", steps: ["goto /", "steps addToCart", "do empty the cart"] },
      { title: "A guest adds a widget", steps: ["goto /", ...CART, "expectTitle Shop"] },
    ],
    { "cart.ts": { source, recorded: { addToCart: [...CART, "do open the cart"] } } },
  );
  const r = await shared(p, "shop-3");
  assert.deepEqual(r.wrote, ["tests/__recordings__/dev/e2e/shop.json", "tests/__recordings__/dev/steps/cart.json", "tests/dev/e2e/shop.e2e.ts", "tests/steps/cart.ts"]);
  assert.equal(await p.read("tests/steps/cart.ts"), source.replace('  await agent.do("open the cart");\n', ""));
  const tests = await p.read(p.file);
  assert.match(tests, /test\("shop-1: [^\n]*\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n {2}await agent\.do\("open the cart"\);\n {2}await agent\.assert\("the cart is open"\);\n\}\);\n/);
  assert.match(tests, /test\("shop-2: [^\n]*\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n {2}await agent\.do\("open the cart"\);\n {2}await agent\.do\("empty the cart"\);\n\}\);\n/);
  assert.match(tests, /test\("shop-3: [^\n]*\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n {2}await expect\(page\)\.toHaveTitle\(\/Shop\/\);\n\}\);\n/);
  assert.deepEqual(await p.recording("tests/__recordings__/dev/steps/cart.json"), { addToCart: { [stepKey(0, 'click "Add to cart"')]: recorded(step(CART[0]!), "addToCart")!, [stepKey(1, "the cart shows one item")]: recorded(step(CART[1]!), "addToCart")! } });
  const recording = await p.recording("tests/__recordings__/dev/e2e/shop.json");
  assert.deepEqual(recording["shop-1: A guest opens the cart"], { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" }, [stepKey(1, "open the cart")]: recorded(step("do open the cart"), "addToCart")!, [stepKey(2, "the cart is open")]: recorded(step("assert the cart is open"), "shop-1")! });
  assert.deepEqual(recording["shop-3: A guest adds a widget"], { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" } });
  assert.deepEqual(r.ran, [["desktop", ["shop-1", "shop-2", "shop-3"]]]);
  assert.deepEqual(r.out, ["shop-3: steps function addToCart (tests/steps/cart.ts): cut to the 2 steps shop-3 shares with it, a call there now; shop-1 and shop-2 have its other step as a line of their own", "shop-3: shop-1, shop-2, and shop-3 replayed with no model call (desktop)"]);
  assert.deepEqual(r.asked, [], "a function that is there keeps its name");
});

test("a new test that has the whole of a steps function in lines of its own calls it: the function's file stays, its recording gains what the new test alone recorded, and the tests that call it already are replayed with it", async () => {
  const source = 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n';
  const p = await project(
    [
      { title: "A guest opens the cart", steps: ["goto /", "steps addToCart", "do open the cart"], devices: ["desktop", "mobile"] },
      { title: "A guest adds a widget", steps: ["goto /", ...CART, "expectTitle Shop"], devices: ["desktop", "mobile"], mobile: [0] },
    ],
    { "cart.ts": { source, recorded: { addToCart: CART } } },
  );
  const r = await shared(p, "shop-2");
  assert.deepEqual(r.wrote, ["tests/__recordings__/dev/e2e/shop.json", "tests/__recordings__/dev/steps/cart.json", "tests/dev/e2e/shop.e2e.ts"]);
  assert.equal(await p.read("tests/steps/cart.ts"), source);
  assert.match(await p.read(p.file), /test\("shop-2: [^\n]*\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n {2}await expect\(page\)\.toHaveTitle\(\/Shop\/\);\n\}\);\n/);
  assert.deepEqual((await p.recording("tests/__recordings__/dev/steps/cart.json")).addToCart, {
    [stepKey(0, 'click "Add to cart"')]: { intent: 'click "Add to cart"', actions: [{ verb: "click", value: "addToCart" }], projects: { mobile: [{ verb: "click", value: "shop-2 on mobile" }] } },
    [stepKey(1, "the cart shows one item")]: recorded(step(CART[1]!), "addToCart")!,
  });
  assert.deepEqual(r.ran, [["desktop", ["shop-1", "shop-2"]], ["mobile", ["shop-1", "shop-2"]]]);
  assert.deepEqual(r.out, ["shop-2: steps function addToCart (tests/steps/cart.ts): shop-2 calls it in place of 2 steps of its own", "shop-2: shop-1 and shop-2 replayed with no model call (desktop, mobile)"]);
});

test("what the rule leaves alone: a test with a line the writer never writes, one that only looks like the writer's or an empty one, a test.fixme, a test of the other tier, one with a step that has nothing recorded, one whose group the model walks on every run, one that runs in a native app, a function that one of them calls, whoever else calls it, and a function no test calls", async () => {
  const cases: Made[] = [
    { title: "By hand", steps: ["goto /", ...CART] },
    { title: "Needs a human", steps: ["goto /", ...CART] },
    { title: "On production", steps: ["goto /", ...CART], tier: "prod" },
    { title: "Not recorded", steps: ["goto /", ...CART], unrecorded: [1] },
    { title: "Walked by the model", steps: ["goto /", ...CART], tags: ["@chat"] },
    { title: "Calls it by hand", steps: ["goto /", "steps pay", "do leave"] },
    { title: "The new one", steps: ["goto /", ...CART, "do pay", "assert paid"] },
    { title: "An empty line", steps: ["goto /", ...CART] },
    { title: "Calls it too", steps: ["goto /", "steps pay"] },
    { title: "Almost the writer's", steps: ["goto /", ...CART] },
  ];
  const p = await project(cases, { "pay.ts": { source: 'export async function pay({ agent }) {\n  await agent.do("pay");\n  await agent.assert("paid");\n  await agent.do("leave the shop");\n}\n', recorded: { pay: ["do pay", "assert paid", "do leave the shop"] } } });
  const tests = await p.read(p.file);
  await writeFile(join(p.cwd, p.file), tests.replace(/(test\("shop-1: [^\n]*\n)/, "$1  await page.waitForTimeout(100);\n").replace('test("shop-2: ', 'test.fixme("shop-2: ').replace(/(test\("shop-6: [^\n]*\n[^\n]*\n)/, "$1  if (page.url() !== \"\") await agent.steps.pay();\n").replace(/(test\("shop-8: [^\n]*\n[^\n]*\n)/, "$1\n").replace(/(test\("shop-10: [^\n]*\n[^\n]*\n {2}await agent\.do\()/, '$1"" + '));
  const before = await p.tree();
  const r = await shared(p, "shop-7", { environment: environment(", noReplay: ['@chat']") });
  assert.deepEqual([r.wrote, r.out, r.ran, r.asked], [[], [], [], []]);
  assert.deepEqual(await p.tree(), before);
  // A test that runs on a native app's project too: the run that proves a rewrite is a browser's.
  const native = normalizeConfig({ models: { default: MODEL }, projects: [{ name: "desktop" }, { name: "ios", platform: "ios", app: "shop.app" }] }, () => {});
  const app = await project([{ title: "In the app too", steps: ["goto /", ...CART], devices: ["desktop", "ios"] }, { title: "In the browser", steps: ["goto /", ...CART, "expectTitle Shop"] }]);
  const inApp = await shared(app, "shop-2", { config: native });
  assert.deepEqual([inApp.wrote, inApp.out, inApp.ran], [[], [], []]);
  // A function no test calls is not cut to the part two tests share: the steps cut off would go back into no test. The two get a function of their own.
  const source = 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n  await agent.do("open the cart");\n}\n';
  const uncalled = await project([{ title: "A guest adds a widget", steps: ["goto /", ...CART] }, { title: "A guest sees the cart", steps: ["goto /", ...CART, "expectTitle Shop"] }], { "cart.ts": { source, recorded: { addToCart: [...CART, "do open the cart"] } } });
  const own = await shared(uncalled, "shop-2");
  assert.equal(await uncalled.read("tests/steps/cart.ts"), `${source}\nexport async function clickAddToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n`);
  assert.deepEqual(own.out, ["shop-2: steps function clickAddToCart (tests/steps/cart.ts): the 2 steps shop-1 and shop-2 share, a call in each now", "shop-2: shop-1 and shop-2 replayed with no model call (desktop)"]);
  // The new test itself on a device that does not replay: nothing would prove a rewrite of it.
  const walked = await shared(p, "shop-5", { environment: environment(", noReplay: ['@chat']") });
  assert.deepEqual([walked.wrote, walked.out, walked.ran], [[], [], []]);
});

test("a new test that has the whole of a steps function only the other tier's tests call: it calls the function, whose recording of its own tier is what the tests of that tier recorded, and the other tier's recording and the function's file stay as they are", async () => {
  const source = 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n';
  const p = await project(
    [
      { title: "A guest opens the cart", steps: ["goto /", "steps addToCart", "do open the cart"] },
      { title: "A visitor adds a widget", steps: ["goto /", ...CART], tier: "prod", devices: ["desktop", "mobile"], mobile: [1] },
      { title: "A visitor sees the cart", steps: ["goto /", ...CART, "expectTitle Shop"], tier: "prod" },
    ],
    { "cart.ts": { source, recorded: { addToCart: CART } } },
  );
  const dev = await p.read("tests/__recordings__/dev/steps/cart.json");
  const r = await shared(p, "shop-3", { environment: environment(", tier: prod") });
  assert.deepEqual(r.wrote, ["tests/__recordings__/prod/e2e/shop.json", "tests/__recordings__/prod/steps/cart.json", "tests/prod/e2e/shop.e2e.ts"]);
  // The new test's recording first, and of the older test what it has not: its phone's way.
  assert.deepEqual(await p.recording("tests/__recordings__/prod/steps/cart.json"), {
    addToCart: {
      [stepKey(0, 'click "Add to cart"')]: recorded(step(CART[0]!), "shop-3")!,
      [stepKey(1, "the cart shows one item")]: { ...recorded(step(CART[1]!), "shop-3")!, projects: { mobile: "shop-2 on mobile saw it" } } as StoredEntry,
    },
  });
  assert.deepEqual([await p.read("tests/steps/cart.ts"), await p.read("tests/__recordings__/dev/steps/cart.json")], [source, dev]);
  assert.deepEqual(r.ran, [["desktop", ["shop-2", "shop-3"]], ["mobile", ["shop-2"]]]);
  assert.deepEqual(r.out, ["shop-3: steps function addToCart (tests/steps/cart.ts): shop-2 and shop-3 call it in place of 2 steps of their own", "shop-3: shop-2 and shop-3 replayed with no model call (desktop, mobile)"]);
  // A test of this tier that is not the rule's to read calls it too: the recording is that test's as well, and stays as it is.
  const hand = await project(
    [
      { title: "A visitor opens the cart", steps: ["goto /", "steps addToCart"], tier: "prod" },
      { title: "A visitor adds a widget", steps: ["goto /", ...CART], tier: "prod" },
      { title: "A visitor sees the cart", steps: ["goto /", ...CART, "expectTitle Shop"], tier: "prod" },
    ],
    { "cart.ts": { source, recorded: { addToCart: CART } } },
  );
  const file = "tests/prod/e2e/shop.e2e.ts";
  await writeFile(join(hand.cwd, file), (await hand.read(file)).replace(/(test\("shop-1: [^\n]*\n)/, "$1  await page.waitForTimeout(100);\n"));
  const kept = await shared(hand, "shop-3", { environment: environment(", tier: prod") });
  assert.deepEqual(kept.wrote, ["tests/__recordings__/prod/e2e/shop.json", file]);
});

// ---- every approved test of a project at once: omniqa steps ----

const PAY = ["do open the cart", "assert the total is $9"];
const LEAVE = ["do leave the shop", "assert the shop says goodbye"];
const LEAVES = 'export async function leave({ agent }) {\n  await agent.do("leave the shop");\n  await agent.assert("the shop says goodbye");\n}\n';

/** The rule on every approved test of a project, as `omniqa steps` runs it: what it printed, what it ran, what it asked and what it answered. */
async function sharedAll(p: { cwd: string }, o: { names?: unknown[]; fails?: Record<string, string>; dry?: boolean; environment?: ReturnType<typeof environment>; stops?: [string, NodeJS.Signals] } = {}) {
  const [out, ran, asked]: [string[], [string, string[]][], string[]] = [[], [], []];
  const names = [...(o.names ?? [])];
  const models: Models = {
    async complete<T>(role: string, req: { prompt: string }): Promise<T> {
      asked.push(`${role}\n${req.prompt}`);
      return (names.shift() ?? {}) as T;
    },
  };
  const replay: Replay = async (tests, device) => {
    ran.push([device, tests.map((one) => one.id)]);
    // The run is stopped while this test replays: the signal a terminal's Ctrl-C and a cancelled job send.
    if (o.stops !== undefined && tests.some((one) => one.id === o.stops?.[0])) process.emit(o.stops[1]);
    return new Map(Object.entries(o.fails ?? {}).filter(([failed]) => tests.some((one) => one.id === failed)));
  };
  const did = await shareAll({ cwd: p.cwd, env: {}, config, envName: "stage", environment: o.environment ?? environment(), models, ...(o.dry === true ? { dry: true } : {}), out: (line) => out.push(line), log: (line) => out.push(`log: ${line}`), progress: () => {}, replay });
  return { out, ran, asked, did };
}

/** The listeners the signals have before any run here. */
const listeners = { SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") };
const WROTE = ["tests/__recordings__/dev/e2e/shop.json", "tests/__recordings__/dev/steps/cart.json", "tests/dev/e2e/shop.e2e.ts", "tests/steps/cart.ts"];
/** A test of a file, from its first line to its last. */
const block = (source: string, id: string): string => source.slice(source.indexOf(`test("${id}: `), source.indexOf("\n});\n", source.indexOf(`test("${id}: `)));

test("every approved test at once: the steps the most tests share are a function first, what two of them share besides is a second one, each test calls what it has, a test of the other tier is not read, and each changed test is replayed once on the devices it runs on", async () => {
  const p = await project([
    { title: "A guest adds a widget", steps: ["goto /", ...CART, ...PAY], devices: ["desktop", "mobile"] },
    { title: "A guest pays", steps: ["goto /", ...CART, ...PAY, "expectTitle Shop"] },
    { title: "A guest adds two", steps: ["goto /", ...CART, "do add another"] },
    { title: "A guest reads about us", steps: ["goto /", "do click About"] },
    { title: "A visitor adds a widget", steps: ["goto /", ...CART], tier: "prod" },
    { title: "A visitor adds two", steps: ["goto /", ...CART], tier: "prod" },
  ]);
  const production = await p.read("tests/prod/e2e/shop.e2e.ts");
  const r = await sharedAll(p, { names: [{ name: "addToCart" }, { name: "pay" }] });
  assert.deepEqual(r.did, { files: WROTE, functions: 2, tests: 3, failed: 0 });
  assert.deepEqual(r.out, [
    "shop-1, shop-2, and shop-3: steps function addToCart (tests/steps/cart.ts): the 2 steps they share, a call in each now",
    "shop-1 and shop-2: steps function pay (tests/steps/cart.ts): the 2 steps they share, a call in each now",
    "shop-1, shop-2, and shop-3 replayed with no model call (desktop, mobile)",
  ]);
  assert.equal(await p.read("tests/steps/cart.ts"), `${STEPS_HEAD}\nexport async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n\nexport async function pay({ agent }) {\n  await agent.do("open the cart");\n  await agent.assert("the total is $9");\n}\n`);
  assert.equal(await p.read(p.file), `${HEAD}
test("shop-1: A guest adds a widget", { tag: ["@cart", "*desktop", "*mobile"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.steps.addToCart();
  await agent.steps.pay();
});

test("shop-2: A guest pays", { tag: ["@cart", "*desktop"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.steps.addToCart();
  await agent.steps.pay();
  await expect(page).toHaveTitle(/Shop/);
});

test("shop-3: A guest adds two", { tag: ["@cart", "*desktop"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.steps.addToCart();
  await agent.do("add another");
});

test("shop-4: A guest reads about us", { tag: ["@cart", "*desktop"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.do("click About");
});
`);
  assert.equal(await p.read("tests/prod/e2e/shop.e2e.ts"), production, "the other tier's tests are another run's");
  // Each function has what the first of its tests recorded, and each test the calls as single steps.
  assert.deepEqual(await p.recording("tests/__recordings__/dev/steps/cart.json"), {
    addToCart: { [stepKey(0, 'click "Add to cart"')]: recorded(step(CART[0]!), "shop-1")!, [stepKey(1, "the cart shows one item")]: recorded(step(CART[1]!), "shop-1")! },
    pay: { [stepKey(0, "open the cart")]: recorded(step(PAY[0]!), "shop-1")!, [stepKey(1, "the total is $9")]: recorded(step(PAY[1]!), "shop-1")! },
  });
  const tests = await p.recording("tests/__recordings__/dev/e2e/shop.json");
  assert.deepEqual(tests["shop-2: A guest pays"], { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" }, [stepKey(1, "agent.steps.pay")]: { steps: "pay" } });
  assert.deepEqual(tests["shop-3: A guest adds two"], { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" }, [stepKey(1, "add another")]: recorded(step("do add another"), "shop-3")! });
  assert.deepEqual(r.ran, [["desktop", ["shop-1", "shop-2", "shop-3"]], ["mobile", ["shop-1"]]], "once a device, whatever the number of functions");
  // One call a new function, for its name: the second is told the first's.
  assert.equal(r.asked.length, 2);
  assert.match(r.asked[1]!, /^writer\nSteps:\n {2}await agent\.do\("open the cart"\);\n {2}await agent\.assert\("the total is \$9"\);\nThe tests that share them:\nshop-1: A guest adds a widget\nshop-2: A guest pays\nNames that are taken: addToCart$/);
  // A second run finds nothing more, asks nothing and runs nothing.
  const again = await sharedAll(p);
  assert.deepEqual([again.did, again.out, again.ran, again.asked], [{ files: [], functions: 0, tests: 0, failed: 0 }, [], [], []]);
});

test("tests that share nothing with each other are proved apart: a test that does not replay puts back the function it is part of and the tests that call it, and what the others share is kept", async () => {
  const p = await project([
    { title: "A guest adds a widget", steps: ["goto /", ...CART] },
    { title: "A guest adds two", steps: ["goto /", ...CART, "do add another"] },
    { title: "A guest pays", steps: ["goto /cart", ...PAY] },
    { title: "A guest pays twice", steps: ["goto /cart", ...PAY, "do pay again"] },
  ]);
  const before = { tests: await p.read(p.file), recording: await p.recording("tests/__recordings__/dev/e2e/shop.json") };
  // What a test of the second group reads each time the rule stops listening for a stop.
  const off = process.off.bind(process);
  const unheard: string[] = [];
  process.off = ((event: string, listener: () => void) => {
    if (event === "SIGINT") unheard.push(block(readFileSync(join(p.cwd, p.file), "utf8"), "shop-3"));
    return off(event, listener);
  }) as typeof process.off;
  const r = await sharedAll(p, { names: [{ name: "addToCart" }, { name: "pay" }], fails: { "shop-4": 'its step "the total is $9" would have asked a model' } }).finally(() => void (process.off = off));
  assert.deepEqual(unheard, [block(before.tests, "shop-3"), block(before.tests, "shop-3")], "a group that is put back is put back while the rule still listens for a stop: no signal finds its tests as the rule wrote them");
  assert.deepEqual(r.did, { files: WROTE, functions: 1, tests: 2, failed: 1 });
  assert.deepEqual(r.out, [
    "shop-1 and shop-2: steps function addToCart (tests/steps/cart.ts): the 2 steps they share, a call in each now",
    "shop-1 and shop-2 replayed with no model call (desktop)",
    'no steps function for the 2 steps shop-3 and shop-4 share: shop-4 did not replay with no model call on desktop (its step "the total is $9" would have asked a model); each test stays as it was',
  ]);
  assert.deepEqual(r.ran, [["desktop", ["shop-1", "shop-2"]], ["desktop", ["shop-3", "shop-4"]]]);
  // The file both groups' tests are in has the first group's calls, and the second group's tests as they were.
  const tests = await p.read(p.file);
  for (const id of ["shop-1", "shop-2"]) assert.match(block(tests, id), /\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);/, id);
  for (const id of ["shop-3", "shop-4"]) assert.equal(block(tests, id), block(before.tests, id), id);
  assert.equal(await p.read("tests/steps/cart.ts"), `${STEPS_HEAD}\nexport async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n`, "no function of the group that was put back");
  assert.deepEqual(Object.keys(await p.recording("tests/__recordings__/dev/steps/cart.json")), ["addToCart"]);
  const recording = await p.recording("tests/__recordings__/dev/e2e/shop.json");
  for (const title of ["shop-3: A guest pays", "shop-4: A guest pays twice"]) assert.deepEqual(recording[title], before.recording[title], title);
  assert.deepEqual(recording["shop-1: A guest adds a widget"], { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" } });
});

test("steps a cut puts back into two tests are shared again: a second look at every test makes them a function, and the tests are still replayed once", async () => {
  const source = 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n  await agent.do("open the cart");\n}\n';
  const p = await project(
    [
      { title: "A guest pays", steps: ["goto /", "steps addToCart", "assert the total is $9"] },
      { title: "A guest pays again", steps: ["goto /", "steps addToCart", "assert the total is $9", "do pay again"] },
      { title: "A guest adds a widget", steps: ["goto /", ...CART, "expectTitle Shop"] },
    ],
    { "cart.ts": { source, recorded: { addToCart: [...CART, "do open the cart"] } } },
  );
  const r = await sharedAll(p, { names: [{ name: "pay" }] });
  assert.deepEqual(r.did, { files: WROTE, functions: 2, tests: 3, failed: 0 });
  assert.deepEqual(r.out, [
    "shop-3: steps function addToCart (tests/steps/cart.ts): cut to the 2 steps shop-3 shares with it, a call there now; shop-1 and shop-2 have its other step as a line of their own",
    "shop-1 and shop-2: steps function pay (tests/steps/cart.ts): the 2 steps they share, a call in each now",
    "shop-1, shop-2, and shop-3 replayed with no model call (desktop)",
  ]);
  assert.equal(await p.read("tests/steps/cart.ts"), `${source.replace('  await agent.do("open the cart");\n', "")}\nexport async function pay({ agent }) {\n  await agent.do("open the cart");\n  await agent.assert("the total is $9");\n}\n`);
  const tests = await p.read(p.file);
  assert.match(tests, /test\("shop-1: [^\n]*\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n {2}await agent\.steps\.pay\(\);\n\}\);\n/);
  assert.match(tests, /test\("shop-2: [^\n]*\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n {2}await agent\.steps\.pay\(\);\n {2}await agent\.do\("pay again"\);\n\}\);\n/);
  // The step that came out of the first function keeps what that function had recorded for it.
  assert.deepEqual((await p.recording("tests/__recordings__/dev/steps/cart.json")).pay, { [stepKey(0, "open the cart")]: recorded(step("do open the cart"), "addToCart")!, [stepKey(1, "the total is $9")]: recorded(step("assert the total is $9"), "shop-1")! });
  assert.deepEqual(r.ran, [["desktop", ["shop-1", "shop-2", "shop-3"]]]);
});

test("a dry run says what would be made, each function with its steps and the tests that would call it, and writes, asks and runs nothing", async () => {
  const source = 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n  await agent.do("open the cart");\n}\n';
  const p = await project(
    [
      { title: "A guest opens the cart", steps: ["goto /", "steps addToCart", "do look"] },
      { title: "A guest adds a widget", steps: ["goto /", ...CART, "expectTitle Shop"] },
      { title: "A guest pays", steps: ["goto /cart", ...PAY] },
      { title: "A guest pays twice", steps: ["goto /cart", ...PAY, "do pay again"] },
      { title: "A guest leaves", steps: ["goto /", "steps leave"] },
      { title: "A guest leaves again", steps: ["goto /", ...LEAVE, "do come back"] },
    ],
    { "cart.ts": { source, recorded: { addToCart: [...CART, "do open the cart"] } }, "leave.ts": { source: LEAVES, recorded: { leave: LEAVE } } },
  );
  const before = await p.tree();
  const r = await sharedAll(p, { dry: true });
  assert.deepEqual(r.out, [
    "steps function addToCart (tests/steps/cart.ts), cut to 2 of its 3 steps, which shop-1 and shop-2 would call:",
    '  click "Add to cart"',
    "  the cart shows one item",
    // A function that stays as it is: the test that would call it from now on, not the one that calls it already.
    "steps function leave (tests/steps/leave.ts), which shop-6 would call:",
    "  leave the shop",
    "  the shop says goodbye",
    "a new steps function in tests/steps/cart.ts, which shop-3 and shop-4 would call:",
    "  open the cart",
    "  the total is $9",
  ]);
  assert.deepEqual([r.did, r.ran, r.asked], [{ files: [], functions: 2, tests: 5, failed: 0 }, [], []]);
  assert.deepEqual(await p.tree(), before);
});

test("the other tier's tests after the first tier's: they call the function the first tier's tests were given, whose file stays as it is, and the function has a recording of their tier, made of what they recorded", async () => {
  const p = await project([
    { title: "A guest adds a widget", steps: ["goto /", ...CART] },
    { title: "A guest adds two", steps: ["goto /", ...CART, "do add another"] },
    { title: "A visitor adds a widget", steps: ["goto /", ...CART], tier: "prod" },
    { title: "A visitor adds two", steps: ["goto /", ...CART, "do add another"], tier: "prod" },
  ]);
  await sharedAll(p, { names: [{ name: "addToCart" }] });
  const [source, dev] = [await p.read("tests/steps/cart.ts"), await p.read("tests/__recordings__/dev/steps/cart.json")];
  const r = await sharedAll(p, { environment: environment(", tier: prod") });
  assert.deepEqual(r.out, ["shop-3: steps function addToCart (tests/steps/cart.ts): shop-3 and shop-4 call it in place of 2 steps of their own", "shop-3 and shop-4 replayed with no model call (desktop)"]);
  // The function is counted by the tier that made it: here its steps are as they were, and only its recording of this tier is new.
  assert.deepEqual(r.did, { files: ["tests/__recordings__/prod/e2e/shop.json", "tests/__recordings__/prod/steps/cart.json", "tests/prod/e2e/shop.e2e.ts"], functions: 0, tests: 2, failed: 0 });
  assert.deepEqual([r.asked, r.ran], [[], [["desktop", ["shop-3", "shop-4"]]]]);
  assert.match(await p.read("tests/prod/e2e/shop.e2e.ts"), /test\("shop-4: [^\n]*\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n {2}await agent\.do\("add another"\);\n\}\);\n/);
  // A function's recording is a tier's: production's is what the production tests recorded there, and the other tier's is not touched.
  assert.deepEqual(await p.recording("tests/__recordings__/prod/steps/cart.json"), { addToCart: { [stepKey(0, 'click "Add to cart"')]: recorded(step(CART[0]!), "shop-3")!, [stepKey(1, "the cart shows one item")]: recorded(step(CART[1]!), "shop-3")! } });
  assert.deepEqual([await p.read("tests/steps/cart.ts"), await p.read("tests/__recordings__/dev/steps/cart.json")], [source, dev]);
  // The function is not this tier's to cut while the other tier's tests call it: a part of it that these tests share is a function of its own.
  const part = await project(
    [
      { title: "A guest opens the cart", steps: ["goto /", "steps addToCart"] },
      { title: "A visitor adds a widget", steps: ["goto /", ...CART], tier: "prod" },
      { title: "A visitor adds two", steps: ["goto /", ...CART, "do add another"], tier: "prod" },
      { title: "A visitor opens the cart", steps: ["goto /", "steps addToCart"], tier: "prod" },
    ],
    { "cart.ts": { source: 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n  await agent.do("open the cart");\n}\n', recorded: { addToCart: [...CART, "do open the cart"] } } },
  );
  // Production's own recording of the function, so that the production test that calls it is one the rule reads.
  await mkdir(join(part.cwd, "tests/__recordings__/prod/steps"), { recursive: true });
  await writeFile(join(part.cwd, "tests/__recordings__/prod/steps/cart.json"), await part.read("tests/__recordings__/dev/steps/cart.json"));
  const own = await sharedAll(part, { names: [{ name: "addOne" }], environment: environment(", tier: prod") });
  assert.deepEqual(own.out, ["shop-2 and shop-3: steps function addOne (tests/steps/cart.ts): the 2 steps they share, a call in each now", "shop-2 and shop-3 replayed with no model call (desktop)"]);
  assert.match(await part.read("tests/steps/cart.ts"), /\n {2}await agent\.do\("open the cart"\);\n\}\n\nexport async function addOne\(\{ agent \}\) \{\n/);
});

test("tests that one function links are proved together: two that call a function from now on, which itself stays as it is, are one run, the test that called it already is not run, and of a group with two functions that does not replay the run says the steps of both", async () => {
  const p = await project(
    [
      { title: "A guest leaves", steps: ["goto /", "steps leave"] },
      { title: "A guest leaves again", steps: ["goto /", ...LEAVE, "do come back"] },
      { title: "A guest leaves for good", steps: ["goto /", ...LEAVE] },
    ],
    { "leave.ts": { source: LEAVES, recorded: { leave: LEAVE } } },
  );
  const r = await sharedAll(p);
  assert.deepEqual(r.out, ["shop-2: steps function leave (tests/steps/leave.ts): shop-2 and shop-3 call it in place of 2 steps of their own", "shop-2 and shop-3 replayed with no model call (desktop)"]);
  assert.deepEqual(r.ran, [["desktop", ["shop-2", "shop-3"]]]);
  assert.deepEqual(r.did, { files: ["tests/__recordings__/dev/e2e/shop.json", "tests/dev/e2e/shop.e2e.ts"], functions: 0, tests: 2, failed: 0 });
  assert.equal(await p.read("tests/steps/leave.ts"), LEAVES);
  // Two functions, three tests, one of which does not replay: all of it is put back, and nothing is counted as made.
  const two = await project([
    { title: "A guest adds a widget", steps: ["goto /", ...CART, ...PAY] },
    { title: "A guest pays", steps: ["goto /", ...CART, ...PAY, "expectTitle Shop"] },
    { title: "A guest adds two", steps: ["goto /", ...CART, "do add another"] },
  ]);
  const before = await two.tree();
  const failed = await sharedAll(two, { names: [{ name: "addToCart" }, { name: "pay" }], fails: { "shop-2": "it did not run" } });
  assert.deepEqual(failed.out, ["no steps function for the steps shop-1, shop-2, and shop-3 share: shop-2 did not replay with no model call on desktop (it did not run); each test stays as it was"]);
  assert.deepEqual(failed.did, { files: [], functions: 0, tests: 0, failed: 1 });
  assert.deepEqual(await two.tree(), before);
});

test("a new function's file is the group's of the first test that shares it, and a test that calls a function whose recording gained a device's is run with the others and not counted as rewritten", async () => {
  const groups = await project([
    { title: "A guest checks out", steps: ["goto /", ...CART], tags: ["@checkout"] },
    { title: "A guest adds two", steps: ["goto /", ...CART, "do add another"] },
  ]);
  const made = await sharedAll(groups, { names: [{ name: "addToCart" }] });
  assert.deepEqual(made.did.files, ["tests/__recordings__/dev/e2e/shop.json", "tests/__recordings__/dev/steps/checkout.json", "tests/dev/e2e/shop.e2e.ts", "tests/steps/checkout.ts"]);
  const source = 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n';
  const cases: Made[] = [
    { title: "A guest opens the cart", steps: ["goto /", "steps addToCart", "do open the cart"], devices: ["desktop", "mobile"] },
    { title: "A guest adds a widget", steps: ["goto /", ...CART, "expectTitle Shop"], devices: ["desktop", "mobile"], mobile: [0] },
  ];
  const dry = await sharedAll(await project(cases, { "cart.ts": { source, recorded: { addToCart: CART } } }), { dry: true });
  assert.deepEqual([dry.out[0], dry.did], ["steps function addToCart (tests/steps/cart.ts), which shop-2 would call:", { files: [], functions: 0, tests: 1, failed: 0 }]);
  const r = await sharedAll(await project(cases, { "cart.ts": { source, recorded: { addToCart: CART } } }));
  assert.deepEqual(r.did, { files: ["tests/__recordings__/dev/e2e/shop.json", "tests/__recordings__/dev/steps/cart.json", "tests/dev/e2e/shop.e2e.ts"], functions: 0, tests: 1, failed: 0 });
  assert.deepEqual(r.ran, [["desktop", ["shop-1", "shop-2"]], ["mobile", ["shop-1", "shop-2"]]]);
});

test("a run that is stopped while rewritten tests replay puts their files back before it ends: what was proved before stays, and the tests that were not proved are as they were", async () => {
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const p = await project([
      { title: "A guest adds a widget", steps: ["goto /", ...CART] },
      { title: "A guest adds two", steps: ["goto /", ...CART, "do add another"] },
      { title: "A guest pays", steps: ["goto /cart", ...PAY] },
      { title: "A guest pays twice", steps: ["goto /cart", ...PAY, "do pay again"] },
    ]);
    const before = await p.read(p.file);
    const exit = process.exit;
    const ended: { code?: number | string | null | undefined; tests: string; steps: string }[] = [];
    // The process would end here: what its files hold at that moment is what a stopped run leaves. (Here the run goes on, and what it does after that is nothing a stopped run does.)
    process.exit = ((at?: number | string | null) => void ended.push({ code: at, tests: readFileSync(join(p.cwd, p.file), "utf8"), steps: readFileSync(join(p.cwd, "tests/steps/cart.ts"), "utf8") })) as typeof process.exit;
    try {
      const r = await sharedAll(p, { names: [{ name: "addToCart" }, { name: "pay" }], stops: ["shop-3", signal] });
      assert.equal(ended.length, 1, signal);
      assert.equal(ended[0]?.code, code);
      for (const id of ["shop-1", "shop-2"]) assert.match(block(ended[0]?.tests ?? "", id), /\n {2}await agent\.steps\.addToCart\(\);/, id);
      for (const id of ["shop-3", "shop-4"]) assert.equal(block(ended[0]?.tests ?? "", id), block(before, id), id);
      assert.doesNotMatch(ended[0]?.steps ?? "", /function pay\(/);
      assert.equal(r.out[2], "stopped while shop-3 and shop-4 replayed: each of them stays as it was");
      // No run after this one is stopped by that signal's listener: it is gone with the run.
      assert.equal(process.listenerCount(signal), listeners[signal]);
    } finally {
      process.exit = exit;
    }
  }
});
