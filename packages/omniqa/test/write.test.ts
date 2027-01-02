import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ACCOUNTS_FILE, addCases, budgeted, buildPlan, createModels, loadConfig, loadProduct, MAILBOX_SHAPE, ModelUnreachable, openRecording, openTranscript, parsePlan, parseProduct, readState, recordingPath, recordOnboarding, recordPlan, stepKey, testTitle, transcriptName, writePlan, type Action, type Plan, type PlanCase, type RecordingProject, type Entry } from "@omniqa/core";
import { requestApi } from "@omniqa/browser";
import { parseSignUp, signUpWith, tearDown, type SignUpSpec } from "../src/auth.ts";
import { accountsOwed } from "../src/accounts.ts";
import { loadSkill } from "../src/skills.ts";
import type { StepsFunction } from "../src/steps.ts";
import { accountsLine, captureApi, caseFacts, caseGrep, createWriter, firstRunStop, checkSteps, checkSyntax, citedKnowledge, findTest, groupTests, loginPrelude, navigatedStep, otherCase, parseAuth, readOnlyViolation, recordedStepLines, removeTest, remarkTest, renderApiTest, retagTest, renderAuth, renderE2eTest, selectCases, unselected, selfDeletion, suiteFile, unstableValue, upsertTest, withTags, writeBlock, type LoginSpec, type TestStep, writingEnvironment } from "../src/writer.ts";
import { runEnv } from "../src/commands/test.ts";
import { grepPattern } from "../src/devices.ts";
import { unreachableStop, writeCases } from "../src/commands/write.ts";
import { fakeModelServer, fakeProject, filesHolding, flat, gitIn, gitProject, mailpit, runCli, runCliWith, runNotes, serve, shopSite, withMarkers, type FakeModelServer } from "./helpers.ts";

const c = (title: string, priority: "P0" | "P1" | "P2", tiers: ("dev" | "prod")[], extra: Partial<{ type: "e2e" | "api"; mutating: boolean; preconditions: string }> = {}) => ({ title, type: extra.type ?? "e2e", priority, tiers, mutating: extra.mutating ?? false, preconditions: extra.preconditions ?? "", knowledge: ["crawl/home.md › Page"], routes: ["/"] }) as const;
/** A case of the helpers here as write_plan takes it: its one tier (the last of the list it was given), and the tags a planner's answer carries. */
const drafted = <T extends { tiers: readonly ("dev" | "prod")[] }>({ tiers, ...rest }: T, tags: string[] = []) => ({ ...rest, tier: tiers.at(-1) as "dev" | "prod", tags });
const makePlan = (): Plan => {
  const plan = buildPlan({ suites: [
    { slug: "home", title: "Home", cases: [c("A guest sees the shop", "P0", ["dev"]), c("A member adds a widget", "P1", ["dev"], { mutating: true, preconditions: "account free (member)" }), c("A guest reads the footer", "P0", ["prod"]), c("A guest reads the terms", "P2", ["dev"]), c("A guest opens about", "P0", ["dev"])].map((one) => drafted(one)) },
    { slug: "api-x", title: "Items API", cases: [drafted(c("GET /api/items lists the items", "P1", ["dev"], { type: "api" }))] },
  ] }, { product: "Shop", date: "2026-10-22" });
  plan.suites[0]!.cases[3]!.status = "skipped";
  plan.suites[0]!.cases[4]!.status = "written";
  plan.suites[0]!.cases[4]!.file = "tests/home.e2e.ts";
  return plan;
};
const ids = (list: ReturnType<typeof selectCases>) => list.map((s) => s.case.id);

let site: Awaited<ReturnType<typeof shopSite>>;
before(async () => {
  site = await shopSite();
});
after(() => site.close());

test("selectCases takes the planned cases by priority, dev-tier ones before production-only ones, then plan order, and filters by suite, case, priority, tier and type", () => {
  const plan = makePlan();
  assert.deepEqual(ids(selectCases(plan, {})), ["home-1", "home-3", "home-2", "api-x-1"]);
  assert.deepEqual(ids(selectCases(plan, { tier: "dev" })), ["home-1", "home-2", "api-x-1"]);
  assert.deepEqual(ids(selectCases(plan, { tier: "prod" })), ["home-3"]);
  assert.deepEqual(ids(selectCases(plan, { type: "api" })), ["api-x-1"]);
  assert.deepEqual(ids(selectCases(plan, { suite: "home", priority: "P0" })), ["home-1", "home-3"]);
  assert.deepEqual(ids(selectCases(plan, { case: "home-5" })), ["home-5"], "a case named explicitly is taken whatever its status");
  assert.deepEqual(ids(selectCases(plan, { case: "nope-1" })), []);
  // A named case that selects nothing is said: omniqa write --case nope printed "written 0" and exited 0.
  assert.equal(unselected(plan, { case: "home-5, nope-1,nope-2" }), "no case nope-1, nope-2 in the plan (omniqa plan review shows the ids)");
  assert.equal(unselected(plan, { case: "home-3,home-5", tier: "dev" }), "home-3 is left out by the other flags (--suite, --priority, --tier, --type): name a case alone");
  assert.deepEqual([unselected(plan, { case: "home-2, home-5" }), unselected(plan, { tier: "dev" })], [undefined, undefined]);
  assert.deepEqual(ids(selectCases(plan, { case: "home-2, home-5" })), ["home-5", "home-2"], "comma-separated ids, in writing order");
  assert.equal(selectCases(plan, {})[0]!.suite.slug, "home");
  assert.equal(suiteFile("tests", "home", "e2e", "dev"), join("tests", "dev", "e2e", "home.e2e.ts"));
  assert.equal(suiteFile("tests", "api-x", "api", "prod"), join("tests", "prod", "api", "api-x.api.ts"));
});

test("writingEnvironment: a case is written on its own tier, a prod case never on dev; --env names the environment of its tier only", () => {
  const product = parseProduct("name: D\nenvironments:\n  live: { url: https://l, tier: prod }\n  stage: { url: https://s }\n  frozen: { url: https://f, tier: prod, explore: false }\n", {});
  const dev = { tiers: ["dev" as const] };
  const prod = { tiers: ["prod" as const] };
  assert.equal(writingEnvironment(product, dev)?.name, "stage");
  assert.equal(writingEnvironment(product, prod)?.name, "live", "the tier's first that explores");
  assert.equal(writingEnvironment(product, prod, "stage")?.name, "live", "--env names the environment of its own tier only");
  assert.equal(writingEnvironment(product, dev, "live")?.name, "stage");
  assert.equal(writingEnvironment(product, prod, "frozen")?.name, "frozen", "the one named: omniqa write says it only replays, and walks the case nowhere else");
  assert.equal(writingEnvironment(parseProduct("name: D\nenvironments:\n  frozen: { url: https://f, tier: prod, explore: false }\n", {}), prod)?.name, "frozen");
  assert.equal(writingEnvironment(parseProduct("name: D\nenvironments:\n  stage: { url: https://s }\n", {}), prod), undefined, "no environment of the tier");
});

test("renderE2eTest renders one test() with the tags of its row and the fixtures its steps need, and no options where the row has no tag; fixme wraps it with the reviewer's feedback", () => {
  const plan = makePlan();
  plan.suites[0]!.cases[0]!.tags = ["@shop", "@home"];
  const steps = [{ kind: "goto", value: "/" }, { kind: "login", value: "free" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "expectUrl", value: "/cart?x=1" }, { kind: "expectTitle", value: "Shop" }] as const;
  const block = renderE2eTest(plan.suites[0]!.cases[0]!, [...steps]);
  assert.equal(block, `test("home-1: A guest sees the shop", { tag: ["@shop", "@home"] }, async ({ page, agent, logIn }) => {
  await page.goto("/");
  await logIn("free");
  await agent.do("click \\"Add to cart\\"");
  await agent.assert("the cart shows one item");
  await expect(page).toHaveURL(/\\/cart\\?x=1/);
  await expect(page).toHaveTitle(/Shop/);
});`);
  assert.equal(renderE2eTest(plan.suites[0]!.cases[2]!, [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }]), `test("home-3: A guest reads the footer", async ({ page }) => {\n  await page.goto("/");\n  await expect(page).toHaveTitle(/Shop/);\n});`);
  assert.ok(renderE2eTest(plan.suites[0]!.cases[2]!, [{ kind: "goto", value: "/" }, { kind: "expectUrl", value: "/" }]).includes('  await expect(page).toHaveURL((url) => url.pathname === "/");'), "a bare / is the site's root, checked by its path, not by a hand-written pattern");
  const fixme = renderE2eTest(plan.suites[0]!.cases[1]!, [{ kind: "goto", value: "/" }, { kind: "do", value: "add" }], "the assertion is tautological\nname the cart line");
  assert.match(fixme, /^\/\/ needs a human: the assertion is tautological\n\/\/ needs a human: name the cart line\ntest\.fixme\("home-2: A member adds a widget", async \(\{ page, agent \}\) => \{\n/);
});

test("renderE2eTest renders the password flows (a wrong-password login expecting failure, a throwaway sign-up) and readOnlyViolation names both", () => {
  const plan = makePlan();
  const wrong = renderE2eTest(plan.suites[0]!.cases[1]!, [{ kind: "goto", value: "/" }, { kind: "wrongPassword", value: "free" }, { kind: "assert", value: "an error is shown" }]);
  assert.match(wrong, /async \(\{ page, agent, logIn \}\) => \{\n  await page\.goto\("\/"\);\n  await logIn\("free", \{ password: "wrong-password", expect: "failure" \}\);\n  await agent\.assert\("an error is shown"\);\n\}\);$/);
  const signup = renderE2eTest(plan.suites[0]!.cases[1]!, [{ kind: "goto", value: "/" }, { kind: "signUp", value: "" }, { kind: "assert", value: "the page says Signed in" }]);
  assert.match(signup, /async \(\{ page, agent, signUp \}\) => \{\n  await page\.goto\("\/"\);\n  await signUp\(\);\n  await agent\.assert\("the page says Signed in"\);\n\}\);$/);
  const checked = renderE2eTest(plan.suites[0]!.cases[1]!, [{ kind: "goto", value: "/" }, { kind: "wrongPassword", value: "free" }, { kind: "loginError", value: "is incorrect." }]);
  assert.match(checked, /async \(\{ page, logIn \}\) => \{\n  await page\.goto\("\/"\);\n  const loginError = await logIn\("free", \{ password: "wrong-password", expect: "failure" \}\);\n  expect\(loginError\)\.toMatch\(\/is incorrect\\\.\/\);\n\}\);$/, "a loginError step checks the text logIn returned: a toast that is gone before the page is read still counts");
  assert.throws(() => checkSteps([{ kind: "goto", value: "/" }, { kind: "loginError", value: "incorrect" }], ["free"]), /^Error: refused: step 2: loginError checks the error a wrongPassword or loginRefused step returned; put that step before it$/);
  assert.throws(() => checkSteps([{ kind: "goto", value: "/" }, { kind: "wrongPassword", value: "free" }, { kind: "wrongPassword", value: "free" }], ["free"]), /^Error: refused: step 3: one wrongPassword or loginRefused step per test$/);
  assert.equal(checkSteps([{ kind: "goto", value: "/" }, { kind: "wrongPassword", value: "free" }, { kind: "loginError", value: "incorrect" }], ["free"]).length, 3, "a loginError is the assertion a test needs");
  const rule = "a case on the read-only production tier may only follow links and read";
  assert.equal(readOnlyViolation([{ kind: "goto", value: "/" }, { kind: "wrongPassword", value: "free" }], new Map()), `step 2 ("wrong password as free") signs in with a wrong password, which types into a form: ${rule}`);
  assert.equal(readOnlyViolation([{ kind: "goto", value: "/" }, { kind: "signUp", value: "" }], new Map()), `step 2 ("sign up") creates an account: ${rule}`);
});

test("the reviewer reads the evidence of an assert as it is recorded: the page's words in quotes, and of a result it waited for what appeared", async (t) => {
  const testDir = await mkdtemp(join(tmpdir(), "omniqa-steps-"));
  t.after(() => rm(testDir, { recursive: true }));
  const member = makePlan().suites[0]!.cases[1]!;
  const file = join(testDir, "home.e2e.ts");
  const steps: TestStep[] = [{ kind: "goto", value: "/" }, { kind: "do", value: "click Send" }, { kind: "assert", value: "a reply appeared", timeout: 180_000 }, { kind: "assert", value: "the chat is with Ann" }, { kind: "assert", value: "the chat is open" }];
  const store = await openRecording(recordingPath(testDir, file));
  await store.set(testTitle(member), stepKey(0, "click Send"), { intent: "click Send", actions: [{ verb: "click", targets: [{ kind: "role", role: "button", name: "Send" }] }] });
  await store.set(testTitle(member), stepKey(1, "a reply appeared"), { claim: "a reply appeared", evidence: "appeared: 1 × div words left, 2 before; gone: moving" });
  await store.set(testTitle(member), stepKey(2, "the chat is with Ann"), { claim: "the chat is with Ann", evidence: 'Chat with "Ann"' });
  assert.deepEqual(await recordedStepLines(testDir, file, member, steps, {}), [
    '1. do "click Send": click role button "Send"',
    '2. assert "a reply appeared": evidence appeared: 1 × div words left, 2 before; gone: moving',
    '3. assert "the chat is with Ann": evidence "Chat with \\"Ann\\""',
    '4. assert "the chat is open": not recorded',
  ]);
});

test("an action the page did not answer when it was recorded says so in the line the reviewer reads: a control that is dead on the phone is the same action there, and its line is another than the desktop's", async (t) => {
  const testDir = await mkdtemp(join(tmpdir(), "omniqa-steps-"));
  t.after(() => rm(testDir, { recursive: true }));
  const member = makePlan().suites[0]!.cases[1]!;
  const file = join(testDir, "home.e2e.ts");
  const intent = "filter the widgets";
  const [desktop, mobile] = ["desktop", "mobile"].map((project) => ({ project, defaultProject: "desktop" })) as [RecordingProject, RecordingProject];
  for (const [device, reaction] of [[desktop, "screen"], [mobile, "none"]] as const) {
    const store = await openRecording(recordingPath(testDir, file), device);
    const actions: Action[] = [{ verb: "click", targets: [{ kind: "text", value: "Filters" }], reaction: "screen" }, { verb: "click", targets: [{ kind: "text", value: "In stock" }], reaction }];
    await store.set(testTitle(member), stepKey(0, intent), { intent, actions });
  }
  const lines = (device: RecordingProject): Promise<string[]> => recordedStepLines(testDir, file, member, [{ kind: "goto", value: "/" }, { kind: "do", value: intent }], device);
  assert.deepEqual(await lines(desktop), ['1. do "filter the widgets": click text "Filters"; click text "In stock"']);
  assert.deepEqual(await lines(mobile), ['1. do "filter the widgets": click text "Filters"; click text "In stock" (changed nothing on the page)']);
});

test("an assert step takes a timeout, the time its claim may take to come true: rendered as agent.assert's option, and checked as a whole number of milliseconds, five minutes at most, on an assert alone", () => {
  const member = makePlan().suites[0]!.cases[1]!;
  const goto = { kind: "goto", value: "/" };
  const steps = [goto, { kind: "do", value: "click Generate" }, { kind: "assert", value: "the generated image is displayed", timeout: 180_000 }, { kind: "assert", value: "its caption is shown" }];
  assert.deepEqual(renderE2eTest(member, steps as TestStep[]).split("\n").slice(3, 5), ['  await agent.assert("the generated image is displayed", { timeout: 180_000 });', '  await agent.assert("its caption is shown");']);
  assert.deepEqual(checkSteps(steps, []), steps);
  // 0 is none: a model fills a field it does not need.
  assert.deepEqual(checkSteps([goto, { kind: "assert", value: "a", timeout: 0 }], []), [goto, { kind: "assert", value: "a" }]);
  assert.throws(() => checkSteps([goto, { kind: "do", value: "click Generate", timeout: 5_000 }, { kind: "assert", value: "a" }], []), /^Error: refused: step 2: only an assert takes a timeout$/);
  assert.throws(() => checkSteps([goto, { kind: "assert", value: "a", timeout: 300_001 }], []), /^Error: refused: step 2: an assert waits 300000 ms \(five minutes\) at most, not 300001$/);
  for (const timeout of [-5, 1.5, "90000"]) assert.throws(() => checkSteps([goto, { kind: "assert", value: "a", timeout }], []), /^Error: refused: step 2: timeout is a whole number of milliseconds \(180000 for three minutes\), not /);
});

test("renderE2eTest renders an admin step and the sign-in of the account the test signed up; checkSteps takes an admin step where .omniqa/admin.ts has its action, with the arguments the action names; readOnlyViolation names them", () => {
  const member = makePlan().suites[0]!.cases[1]!;
  const goto = { kind: "goto", value: "/" };
  const signUp = { kind: "signUp", value: "" };
  const title = { kind: "expectTitle", value: "Shop" };
  const steps = [goto, signUp, { kind: "admin", value: "give plan", args: { plan: "team" } }, { kind: "assert", value: "the page says Plan: team" }, { kind: "loginAgain", value: "" }, { kind: "admin", value: "delete member" }, { kind: "loginRefused", value: "" }, { kind: "loginError", value: "Wrong email or password" }] as TestStep[];
  const [head, ...body] = renderE2eTest(member, steps).split("\n");
  assert.match(head!, /async \(\{ page, agent, logIn, signUp, admin \}\) => \{$/);
  assert.deepEqual(body, [
    '  await page.goto("/");',
    "  const member = await signUp();",
    '  await admin("give plan", { plan: "team" });',
    '  await agent.assert("the page says Plan: team");',
    "  await logIn(member);",
    '  await admin("delete member");',
    '  const loginError = await logIn(member, { expect: "failure" });',
    "  expect(loginError).toMatch(/Wrong email or password/);",
    "});",
  ]);
  const plain = renderE2eTest(member, [goto, signUp, { kind: "admin", value: "give plan", args: { "valid until": "2030-01-01", months: 3, trial: true } }, { kind: "loginRefused", value: "" }, title] as TestStep[]);
  assert.ok(plain.includes('\n  await admin("give plan", { "valid until": "2030-01-01", months: 3, trial: true });\n  await logIn(member, { expect: "failure" });\n'), plain);
  assert.ok(renderE2eTest(member, [goto, signUp, { kind: "admin", value: "delete member" }, title] as TestStep[]).includes("\n  await signUp();\n"), "a sign-up that no later step signs in again keeps no name");
  const actions = { "give plan": { args: { plan: "pro or team, default pro" } }, "delete member": {} };
  const admined = (raw: unknown[]) => checkSteps(raw, ["free"], ["s3cret-value"], false, actions);
  assert.deepEqual(admined(steps), steps);
  // A model sends the arguments as it sends a tool's: a JSON object in a text.
  assert.deepEqual(admined([goto, signUp, { kind: "admin", value: "give plan", args: '{"plan": "team"}' }, title])[2], { kind: "admin", value: "give plan", args: { plan: "team" } });
  assert.deepEqual(admined([goto, signUp, { kind: "admin", value: "delete member", args: " " }, title])[2], { kind: "admin", value: "delete member" }, "the empty text a model sends for no arguments is none");
  assert.deepEqual(admined([goto, signUp, { kind: "admin", value: "delete member", args: "{}" }, title])[2], { kind: "admin", value: "delete member" });
  const plan = (args: unknown, value = "give plan") => [goto, signUp, { kind: "admin", value, args }, title];
  assert.throws(() => checkSteps(plan({ plan: "team" }), ["free"]), { message: "refused: step 3: an admin step runs an action of .omniqa/admin.ts, and the project has no such file" });
  assert.throws(() => admined(plan(undefined, "close account")), { message: 'refused: step 3: no admin action "close account" in .omniqa/admin.ts; its actions: give plan, delete member' });
  assert.throws(() => admined(plan({ level: "team" })), { message: 'refused: step 3: the admin action "give plan" takes plan, not level' });
  assert.throws(() => admined(plan({ plan: "team" }, "delete member")), { message: 'refused: step 3: the admin action "delete member" takes no arguments, not plan' });
  for (const args of ["team", '["team"]', '{"plan": ', ["team"], 3]) assert.throws(() => admined(plan(args)), { message: `refused: step 3: args is the action's arguments as a JSON object, {"plan": "pro"}, not ${JSON.stringify(args)}` });
  assert.throws(() => admined(plan({ plan: { name: "team" } })), { message: "refused: step 3: an argument is a text, a number, true or false, and plan is none of them" });
  assert.throws(() => admined(plan({ plan: "s3cret-value" })), /^Error: refused: step 3: it carries an account value or a secret/, "an argument is checked like a value");
  assert.throws(() => admined([goto, { kind: "login", value: "free", args: { plan: "team" } }, title]), { message: "refused: step 2: only an admin step takes args" });
  assert.equal(admined([goto, { kind: "login", value: "free", args: "" }, title])[1]!.args, undefined, "the empty one a model sends for another kind is none");
  for (const kind of ["loginAgain", "loginRefused"]) assert.throws(() => admined([goto, { kind, value: "" }, title]), { message: `refused: step 2: ${kind} signs in the account a signUp step created; put the signUp step before it` });
  assert.throws(() => admined([goto, signUp, { kind: "wrongPassword", value: "free" }, { kind: "loginRefused", value: "" }, title]), { message: "refused: step 4: one wrongPassword or loginRefused step per test" });
  assert.throws(() => admined([goto, signUp, signUp, { kind: "loginAgain", value: "" }, title]), { message: "refused: step 3: one signUp step in a test that signs its account in again" }, "the sign-in reads the one name the signUp step keeps its account in");
  assert.equal(admined([goto, signUp, signUp, title]).length, 4);
  assert.equal(admined([goto, signUp, { kind: "loginRefused", value: "" }, { kind: "loginError", value: "deleted" }]).length, 4, "the error of a refused sign-in is the assertion a test needs");
  const rule = "a case on the read-only production tier may only follow links and read";
  assert.equal(readOnlyViolation([goto, { kind: "admin", value: "give plan", args: { plan: "team" } }] as TestStep[], new Map()), `step 2 ("admin give plan") changes the product through its admin API: ${rule}`);
  assert.equal(readOnlyViolation([goto, { kind: "loginAgain", value: "" }] as TestStep[], new Map()), `step 2 ("sign in again") signs in, which types into a form: ${rule}`);
  assert.equal(readOnlyViolation([goto, { kind: "loginRefused", value: "" }] as TestStep[], new Map()), `step 2 ("sign in again, refused") signs in, which types into a form: ${rule}`);
});

/** checkSteps where product.yaml has a mailbox, one account and one secret. */
const boxed = (raw: unknown[]) => checkSteps(raw, ["free"], ["s3cret-value"], true);

test("renderE2eTest renders the mail steps on the mail fixture; checkSteps takes them where there is a mailbox, once a signUp or a typed address gave the product the test's address; readOnlyViolation names them", () => {
  const member = makePlan().suites[0]!.cases[1]!;
  const steps = [
    { kind: "goto", value: "/" },
    { kind: "signUp", value: "" },
    { kind: "mailExpect", subject: "Confirm your email", value: "welcome aboard" },
    { kind: "mailOpen", subject: "Confirm your email", value: "Confirm email" },
    { kind: "mailFill", value: "" },
    { kind: "mailCode", subject: "Your code (1/2)", value: "" },
    { kind: "mailOpen", value: "Sign in" },
    { kind: "mailCode", value: "" },
    { kind: "mailExpect", subject: "Welcome", value: "" },
  ] as TestStep[];
  const [head, ...body] = renderE2eTest(member, steps).split("\n");
  assert.match(head!, /async \(\{ page, signUp, mail \}\) => \{$/);
  assert.deepEqual(body, [
    '  await page.goto("/");',
    "  await signUp();",
    '  await mail.expect(/Confirm your email/i, "welcome aboard");',
    "  await mail.open(/Confirm your email/i, /Confirm email/i);",
    "  await mail.fill();",
    "  await mail.code(/Your code \\(1\\/2\\)/i);",
    "  await mail.open(undefined, /Sign in/i);",
    "  await mail.code();",
    "  await mail.expect(/Welcome/i);",
    "});",
  ]);
  assert.deepEqual(boxed(steps), steps, "the mail steps keep their subject");
  assert.throws(() => checkSteps(steps, ["free"]), { message: `refused: step 3: a mail step reads the test's own letters, and .omniqa/product.yaml has no mailbox: ${MAILBOX_SHAPE}` });
  const goto = { kind: "goto", value: "/" };
  const signUp = { kind: "signUp", value: "" };
  const welcome = { kind: "mailExpect", subject: "Welcome", value: "" };
  assert.throws(() => boxed([goto, { kind: "mailOpen", value: "Confirm email" }, welcome]), { message: "refused: step 2: mailOpen reads the letters of the test's own address, which the product has only from a signUp or a mailFill before it" });
  assert.throws(() => boxed([goto, { kind: "login", value: "free" }, welcome]), { message: "refused: step 3: mailExpect reads the letters of the test's own address, which the product has only from a signUp or a mailFill before it" }, "an account of product.yaml gets its letters elsewhere");
  assert.throws(() => boxed([goto, signUp, { kind: "mailExpect", value: "welcome" }]), { message: "refused: step 3: mailExpect names its letter by a part of its subject" });
  assert.throws(() => boxed([goto, { kind: "login", subject: "Welcome", value: "free" }, welcome]), { message: "refused: step 2: only mailOpen, mailExpect and mailCode name a letter by its subject" });
  assert.throws(() => boxed([goto, { kind: "mailFill", value: "someone@mail.test" }, welcome]), { message: "refused: step 2: mailFill takes no value: it types the test's own address" });
  assert.throws(() => boxed([goto, signUp, { kind: "mailCode", value: "482913" }, welcome]), { message: "refused: step 3: mailCode takes no value: it types the code the letter shows" });
  assert.throws(() => boxed([goto, signUp, { kind: "mailOpen", subject: "Welcome", value: "" }, welcome]), { message: "refused: step 3 has an empty value" }, "mailOpen names the link's caption");
  assert.throws(() => boxed([goto, signUp, { kind: "mailExpect", subject: "For s3cret-value", value: "" }]), /^Error: refused: step 3: it carries an account value or a secret/, "a subject is checked like a value");
  assert.equal(boxed([goto, signUp, welcome]).length, 3, "a letter that came is the assertion a test needs");
  assert.throws(() => boxed([goto, signUp, { kind: "mailOpen", subject: "Welcome", value: "Start" }]), { message: "refused: a test needs at least one assert, loginError, expectUrl, expectTitle or mailExpect" });
  const rule = "a case on the read-only production tier may only follow links and read";
  assert.equal(readOnlyViolation([goto, { kind: "mailFill", value: "" }] as TestStep[], new Map()), `step 2 ("type the test's address") types into a form: ${rule}`);
  assert.equal(readOnlyViolation([goto, { kind: "mailCode", value: "" }] as TestStep[], new Map()), `step 2 ("type the letter's code") types into a form: ${rule}`);
  assert.equal(readOnlyViolation([goto, { kind: "mailOpen", value: "Confirm email" }] as TestStep[], new Map()), `step 2 ("open the letter's link Confirm email") reads a letter, which only a change on the product sends: ${rule}`);
  assert.equal(readOnlyViolation([goto, welcome] as TestStep[], new Map()), `step 2 ("read the letter Welcome") reads a letter, which only a change on the product sends: ${rule}`);
});

test("renderE2eTest renders the call of a steps function as one line and asks for the agent; checkSteps takes the call of a function the project has and the writer can call; readOnlyViolation reads what the function has recorded", () => {
  const guest = makePlan().suites[0]!.cases[0]!;
  const [goto, title] = [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }];
  const steps = [goto, { kind: "steps", value: "addToCart" }, title] as TestStep[];
  const [head, ...body] = renderE2eTest(guest, steps).split("\n");
  assert.match(head!, /async \(\{ page, agent \}\) => \{$/);
  assert.deepEqual(body, ['  await page.goto("/");', "  await agent.steps.addToCart();", "  await expect(page).toHaveTitle(/Shop/);", "});"]);
  const functions = new Map<string, StepsFunction>([
    ["addToCart", { name: "addToCart", file: "/p/tests/steps/cart.ts", run: async ({ agent }) => agent }],
    ["addSome", { name: "addSome", file: "/p/tests/steps/cart.ts", run: async ({ agent }, count) => [agent, count] }],
  ]);
  assert.deepEqual(checkSteps(steps, [], [], false, undefined, functions), steps);
  assert.throws(() => checkSteps(steps, []), /^Error: refused: step 2: a steps step calls a steps function, and the project has none$/);
  assert.throws(() => checkSteps([goto, { kind: "steps", value: "addToCard" }, title], [], [], false, undefined, functions), /^Error: refused: step 2: no steps function "addToCard"; the project's steps functions: addToCart, addSome$/);
  assert.throws(() => checkSteps([goto, { kind: "steps", value: "addSome" }, title], [], [], false, undefined, functions), /^Error: refused: step 2: the steps function "addSome" is a person's to call \(its call takes values\): walk its steps with do and assert$/);
  // On a read-only production the call is judged by what its function has recorded, and it stands at one place among the test's own steps.
  const click = { verb: "click" as const, targets: [{ kind: "role" as const, role: "button", name: "Add to cart" }], fingerprint: { tag: "button", text: "Add to cart" } };
  const link = { verb: "click" as const, targets: [{ kind: "role" as const, role: "link", name: "About" }], fingerprint: { tag: "a", text: "About" } };
  const flow = [goto, { kind: "steps", value: "addToCart" }, { kind: "do", value: "open about" }] as TestStep[];
  const walked = new Map<number, Entry>([[0, { steps: "addToCart" }], [1, { intent: "open about", actions: [link] }]]);
  assert.equal(readOnlyViolation(flow, walked, () => [{ intent: "open the menu", actions: [link] }, { claim: "the menu is open", evidence: "Menu" }]), undefined);
  assert.equal(readOnlyViolation(flow, walked, () => []), 'step 2 ("agent.steps.addToCart") has no recorded actions: run it in a session first (the steps tool) so its actions are known to be read-only');
  assert.equal(readOnlyViolation(flow, walked), 'step 2 ("agent.steps.addToCart") has no recorded actions: run it in a session first (the steps tool) so its actions are known to be read-only');
  assert.equal(readOnlyViolation(flow, walked, () => [{ intent: "add it", actions: [click] }]), 'step 2 ("agent.steps.addToCart") would click role button "Add to cart": a case on the read-only production tier may only follow links and read');
  // A step the session walked as a navigation is found at its place behind the call.
  assert.equal(navigatedStep(flow, new Map<number, Entry>([[0, { steps: "addToCart" }], [1, { intent: "open about", actions: [{ verb: "navigate", value: "/about" }] }]])), 'step 3 ("open about") was walked as navigate to /about, not a click: reach that page the way a user does (click the link or button that leads there, opening the menu that hides it first), or start the test there with its one goto');
});

test("a written test's tag is renamed in its file: its other tags, its body and the file's other tests are left alone, and two tags given one name are said once", () => {
  const source = 'import { test } from "omniqa/test";\n\ntest("auth-1: A member signs in", { tag: ["@auth", "@mine"] }, async ({ page }) => {\n  await page.goto("/login?tag=@auth");\n});\n\ntest("auth-10: A guest signs up", { tag: ["@auth"] }, async ({ page }) => {\n});\n';
  assert.equal(retagTest(source, "auth-1", { "@auth": "@login" }), source.replace('["@auth", "@mine"]', '["@login", "@mine"]'));
  assert.equal(retagTest(source, "auth-1", { "@auth": "@mine" }), source.replace('["@auth", "@mine"]', '["@mine"]'));
  assert.equal(retagTest(source, "auth-2", { "@auth": "@login" }), source, "no such test");
  assert.equal(retagTest(source, "auth-1", { "@cart": "@basket" }), source, "a tag the test does not carry");
  // A hand's way of writing the options is read as a run reads it.
  const hand = "test.fixme('auth-1: A member signs in', {\n  tag: '@auth',\n}, async () => {});\n";
  assert.equal(retagTest(hand, "auth-1", { "@auth": "@login" }), hand.replace("'@auth'", '["@login"]'));
  assert.equal(retagTest('test("auth-1: A member signs in", async () => {});\n', "auth-1", { "@auth": "@login" }), 'test("auth-1: A member signs in", async () => {});\n', "a test without tags");
});

test("a test is written with a mark for each device of its case, after its tags; written again it keeps the marks and the tags its file carries; and remarkTest sets the marks of a written test alone", () => {
  const marked = { ...makePlan().suites[0]!.cases[0]!, tags: ["@home"], devices: ["desktop", "mobile"] };
  const block = renderE2eTest(marked, [{ kind: "goto", value: "/" }]);
  assert.match(block, /^test\("home-1: A guest sees the shop", \{ tag: \["@home", "\*desktop", "\*mobile"\] \}, async \(\{ page \}\) => \{$/m);
  const source = upsertTest(undefined, "home-1", block, "e2e");
  const mobile = remarkTest(source, "home-1", ["mobile"]);
  assert.equal(mobile, source.replace('["@home", "*desktop", "*mobile"]', '["@home", "*mobile"]'), "its tag and its body are left alone");
  assert.equal(remarkTest(source, "home-1", ["desktop", "mobile"]), source, "the devices it has");
  assert.equal(remarkTest(source, "home-2", ["mobile"]), source, "no such test");
  assert.equal(upsertTest(mobile.replace('"@home"', '"@mine"'), "home-1", block, "e2e"), mobile.replace('"@home"', '"@mine"'), "written again, a test keeps what its file says: the mark a page left it and the tag a hand gave it");
  // A test with no options gets them, and a hand's way of writing them is read as a run reads it.
  assert.equal(remarkTest('test("home-1: A guest sees the shop", async ({ page }) => {\n});\n', "home-1", ["desktop"]), 'test("home-1: A guest sees the shop", { tag: ["*desktop"] }, async ({ page }) => {\n});\n');
  const hand = "test.fixme('home-1: A guest sees the shop', {\n  tag: '@home',\n}, async () => {});\ntest('home-10: other', { tag: ['*desktop'] }, async () => {});\n";
  assert.equal(remarkTest(hand, "home-1", ["mobile"]), hand.replace("'@home'", '["@home", "*mobile"]'));
});

test("upsertTest starts a file with its header, appends blocks, replaces a block by id (a fixme one too) and leaves hand-written tests alone; findTest spans the comment and the closing line", () => {
  const plan = makePlan();
  const one = renderE2eTest(plan.suites[0]!.cases[0]!, [{ kind: "goto", value: "/" }]);
  const two = renderE2eTest(plan.suites[0]!.cases[1]!, [{ kind: "goto", value: "/" }, { kind: "do", value: "add" }]);
  let source = upsertTest(undefined, "home-1", one, "e2e");
  assert.equal(source, `// Written by omniqa write from tests/plan.md; edit freely, the recordings live in __recordings__/.\nimport { test, expect } from "omniqa/test";\n\n${one}\n`);
  source = upsertTest(source, "home-2", two, "e2e");
  assert.equal(source, `// Written by omniqa write from tests/plan.md; edit freely, the recordings live in __recordings__/.\nimport { test, expect } from "omniqa/test";\n\n${one}\n\n${two}\n`);
  const hand = 'test("hand-written: stays", async ({ page }) => {\n  await page.goto("/about");\n});\n';
  source = `${source}\n${hand}`;
  const oneFixme = renderE2eTest(plan.suites[0]!.cases[0]!, [{ kind: "goto", value: "/" }, { kind: "assert", value: "x" }], "prove it");
  source = upsertTest(source, "home-1", oneFixme, "e2e");
  assert.equal(source, `// Written by omniqa write from tests/plan.md; edit freely, the recordings live in __recordings__/.\nimport { test, expect } from "omniqa/test";\n\n${oneFixme}\n\n${two}\n\n${hand}`);
  assert.deepEqual(findTest(source, "home-1"), { start: 3, end: 7 }, "the comment line and the closing line belong to the block");
  assert.deepEqual(findTest(source, "home-2"), { start: 9, end: 12 });
  assert.equal(findTest(source, "home-9"), undefined);
  source = upsertTest(source, "home-1", one, "e2e");
  assert.equal(source, `// Written by omniqa write from tests/plan.md; edit freely, the recordings live in __recordings__/.\nimport { test, expect } from "omniqa/test";\n\n${one}\n\n${two}\n\n${hand}`);
  const api = upsertTest(undefined, "api-x-1", 'test("api-x-1: x", { tag: ["@dev"] }, async ({ api }) => {\n  await apiLogIn(api, "free");\n});', "api");
  assert.equal(api, `// Written by omniqa write from tests/plan.md and api/endpoints.md; deterministic request tests, edit freely.\nimport { test, expect } from "omniqa/test";\nimport { apiLogIn } from "./_auth.ts";\n\ntest("api-x-1: x", { tag: ["@dev"] }, async ({ api }) => {\n  await apiLogIn(api, "free");\n});\n`);
  assert.doesNotMatch(upsertTest(undefined, "api-x-1", 'test("api-x-1: x", async ({ api }) => {\n});', "api"), /_auth/, "no auth import when no test signs in");
});

test("removeTest takes a case's block out of a file, its needs-a-human comment and the blank line before it included, and says when no test is left", () => {
  const [first, second] = makePlan().suites[0]!.cases;
  const one = renderE2eTest(first!, [{ kind: "goto", value: "/" }]);
  const two = renderE2eTest(second!, [{ kind: "goto", value: "/" }], "prove it\nand again");
  const both = upsertTest(upsertTest(undefined, "home-1", one, "e2e"), "home-2", two, "e2e");
  assert.equal(removeTest(both, "home-2"), upsertTest(undefined, "home-1", one, "e2e"));
  assert.equal(removeTest(both, "home-1"), upsertTest(undefined, "home-2", two, "e2e"));
  assert.equal(removeTest(both, "home-9"), both, "no such block: the file as it is");
  assert.equal(removeTest(upsertTest(undefined, "home-1", one, "e2e"), "home-1"), undefined, "the header alone is no test file");
  const hand = `${both}\ntest.skip("by hand", async () => {\n});\n`;
  assert.equal(removeTest(removeTest(hand, "home-1") as string, "home-2"), `${upsertTest(undefined, "home-1", one, "e2e").split("\n").slice(0, 2).join("\n")}\n\ntest.skip("by hand", async () => {\n});\n`, "a test written by hand keeps the file");
});

test("a block under a case's id that carries another title is another case's test: otherCase says so and writeBlock leaves it alone", async () => {
  const [first, second] = makePlan().suites[0]!.cases;
  const rel = "tests/home.e2e.ts";
  const source = upsertTest(undefined, "home-1", renderE2eTest(first!, [{ kind: "goto", value: "/" }]), "e2e");
  assert.equal(otherCase(source, first!, rel), undefined, "the case's own block");
  assert.equal(otherCase(source, { ...first!, title: first!.title.toUpperCase() }, rel), undefined, "one title whatever its letter case, as a re-plan reads it");
  assert.equal(otherCase(source.replace('"home-1: A guest sees the shop"', "'home-1: A guest sees the shop'"), first!, rel), undefined, "a title a hand quoted otherwise");
  const possessive = { ...first!, title: "A guest's cart is kept" };
  assert.equal(otherCase(`test('home-1: A guest\\'s cart is kept', async ({ page }) => {\n});\n`, possessive, rel), undefined, "and one a linter quoted with single quotes, its apostrophe escaped");
  const quoting = { ...first!, title: 'A guest clicks "Add to cart"' };
  assert.equal(otherCase(upsertTest(undefined, "home-1", renderE2eTest(quoting, [{ kind: "goto", value: "/" }]), "e2e"), quoting, rel), undefined, "a title with a quote in it, as the writer renders it");
  assert.equal(otherCase(source, second!, rel), undefined, "no block under the id");
  assert.equal(otherCase(undefined, first!, rel), undefined, "no file");
  // A plan an older version renumbered: the row home-1 is another case now, and the file still holds the first one's reviewed test.
  const renumbered = { ...second!, id: "home-1" };
  assert.equal(otherCase(source, renumbered, rel), 'tests/home.e2e.ts holds a test titled "home-1: A guest sees the shop" under this case\'s id, and this case is "home-1: A member adds a widget": another case\'s test is not replaced. Give that test the id and title of its own row in tests/plan.md, or remove it when it has none, then write home-1 again');
  const file = join(await mkdtemp(join(tmpdir(), "omniqa-block-")), "home.e2e.ts");
  await writeFile(file, source);
  await assert.rejects(writeBlock(renumbered, file, renderE2eTest(renumbered, [{ kind: "goto", value: "/" }]), "e2e"), /^Error: refused: home\.e2e\.ts holds a test titled "home-1: A guest sees the shop" under this case's id, and this case is "home-1: A member adds a widget": another case's test is not replaced\./);
  assert.equal(await readFile(file, "utf8"), source, "the file is as it was");
  await writeBlock(first!, file, renderE2eTest(first!, [{ kind: "goto", value: "/about" }]), "e2e");
  assert.match(await readFile(file, "utf8"), /^test\("home-1: A guest sees the shop", [^\n]*\n  await page\.goto\("\/about"\);$/m, "a case's own block is replaced as before");
});

test("checkSyntax parses the file as Bun reads TypeScript, never running it: a well-formed test file passes, a broken one names its first error and the line it is on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-syntax-"));
  const check = async (name: string, source: string) => {
    await writeFile(join(dir, name), source);
    return checkSyntax(join(dir, name));
  };
  const imports = 'import { test, expect } from "omniqa/test";\n\n';
  assert.equal(await check("good.e2e.ts", `${imports}test("a: b", { tag: ["@dev"] }, async ({ page }) => {\n  const n: number = 1;\n  await expect(page).toHaveTitle(/x/);\n});\n`), undefined);
  assert.equal(await check("plain.ts", "const n: number = 1;\n"), undefined, "an annotation is not a syntax error without imports either");
  assert.equal(await check("bad.e2e.ts", `${imports}test("a", async () => {\n  const x: number = ;\n});\n`), "SyntaxError: Unexpected ; (line 4)");
  assert.equal(await check("twice.e2e.ts", `${imports}let expect = 1;\n`), 'SyntaxError: "expect" has already been declared (line 3)', "a name the imports took is a module's error, past any one line's grammar");
  assert.match((await check("both.e2e.ts", `${imports}const a = 1;\nconst a = 2;\nfoo(;\n`)) ?? "", /^SyntaxError: \S.* \(line \d\)$/, "of several errors the first");
});

test("readOnlyViolation names the first step a read-only production case may not make", () => {
  const click = { verb: "click" as const, targets: [{ kind: "role" as const, role: "button", name: "Add to cart" }], fingerprint: { tag: "button", text: "Add to cart" } };
  const link = { verb: "click" as const, targets: [{ kind: "role" as const, role: "link", name: "About" }], fingerprint: { tag: "a", text: "About" } };
  const steps = [{ kind: "goto", value: "/" }, { kind: "do", value: "open about" }, { kind: "assert", value: "about is shown" }] as const;
  assert.equal(readOnlyViolation([...steps], new Map([[0, { intent: "open about", actions: [link] }]])), undefined);
  assert.equal(readOnlyViolation([...steps], new Map()), 'step 2 ("open about") has no recorded actions: walk the flow in a session first so the actions are known to be read-only');
  assert.equal(readOnlyViolation([...steps], new Map([[0, { intent: "open about", actions: [link, click] }]])), 'step 2 ("open about") would click role button "Add to cart": a case on the read-only production tier may only follow links and read');
  assert.equal(readOnlyViolation([{ kind: "goto", value: "/" }, { kind: "login", value: "free" }], new Map()), 'step 2 ("login free") signs in, which types into a form: a case on the read-only production tier may only follow links and read');
});

test("checkSteps refuses a step carrying an account value or a secret, without repeating it; fixture steps name accounts and values under four characters are ignored", () => {
  const secrets = ["demo@shop.test", "sk-or-12345678", "pw"];
  const carrying = [{ kind: "do", value: "fill the email field with demo@shop.test" }, { kind: "assert", value: "the header says Logged in as demo@shop.test" }, { kind: "loginError", value: "no account for demo@shop.test" }, { kind: "expectUrl", value: "/u/demo@shop.test" }, { kind: "expectTitle", value: "key sk-or-12345678" }];
  for (const s of carrying) {
    const steps = [{ kind: "goto", value: "/" }, { kind: "wrongPassword", value: "free" }, s];
    assert.throws(() => checkSteps(steps, ["free"], secrets), (err: Error) => err.message === 'refused: step 3: it carries an account value or a secret (an account field of product.yaml or an env value the config names): describe it instead ("the header shows the signed-in member\'s email"), never quote it' && !/demo@|sk-or/.test(err.message), s.kind);
  }
  assert.equal(checkSteps([{ kind: "goto", value: "/" }, { kind: "login", value: "free" }, { kind: "assert", value: "the header shows the signed-in member's email; the pw field is gone" }], ["free"], secrets).length, 3);
});

test("a case is run by its whole id: a suite whose name ends with another suite's shares no test with it", () => {
  // What the runner matches a pattern against: the project, the file, the title and the tags of a test.
  const pattern = grepPattern(caseGrep(["auth-1", "cart-2"]));
  assert.ok(pattern.test("desktop dev/e2e/auth.e2e.ts auth-1: A member signs in @auth"));
  assert.ok(pattern.test("desktop dev/e2e/cart.e2e.ts Cart cart-2: A guest empties the cart"), "inside a describe block");
  assert.ok(!pattern.test("desktop prod/api/api-auth.api.ts api-auth-1: The sign-in refuses a wrong password"), "a case of another suite whose id ends the same is not the suite auth's");
  assert.ok(!pattern.test("desktop dev/e2e/pre-auth.e2e.ts pre-auth-1: A guest sees the gate @auth"));
  assert.ok(!pattern.test("desktop dev/e2e/cart.e2e.ts cart-21: A guest shares the cart @cart"));
});

test("checkSteps keeps a test a user flow: one goto, the first step, and expectUrl a concrete path; navigatedStep names a do the session walked as a navigation", () => {
  const followed = [{ kind: "goto", value: "/" }, { kind: "assert", value: "the Anime link is shown" }, { kind: "goto", value: "/categories/anime" }, { kind: "expectUrl", value: "/categories/anime" }];
  assert.throws(() => checkSteps(followed, []), /^Error: refused: step 3: goto opens the starting page only \(the first step\); reach "\/categories\/anime" the way a user does: a do step that clicks the link or button that leads there$/);
  // The starting page is a page of the product: two slashes, or a slash and a backslash, name another host.
  for (const value of ["//evil.example/login", "/\\evil.example/login", "https://evil.example/", "login"]) {
    assert.throws(() => checkSteps([{ kind: "goto", value }, { kind: "expectTitle", value: "Shop" }], []), (err: Error) => err.message === `refused: step 1: goto takes a path of the product starting with /, not ${JSON.stringify(value)}`, value);
  }
  assert.equal(checkSteps([{ kind: "goto", value: "/cart?next=//x&y=1#top" }, { kind: "expectTitle", value: "Shop" }], []).length, 2);
  assert.throws(() => checkSteps([{ kind: "goto", value: "/" }, { kind: "do", value: "click About" }, { kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }], []), /^Error: refused: step 3: goto opens the starting page only/, "a reload of the starting page is a second goto too");
  for (const value of ["^https?://[^/]+/?([?#]|$)", "https://shop.test/about", "/character/{id}", "/a.*b", "about"]) {
    assert.throws(() => checkSteps([{ kind: "goto", value: "/" }, { kind: "expectUrl", value }], []), new RegExp(`^Error: refused: step 2: expectUrl takes a path or a path prefix such as /categories/widgets \\(/ for the site's root\\), not ${JSON.stringify(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), value);
  }
  for (const value of ["/", "/cart?x=1", "/character/", "/categories/anime"]) assert.equal(checkSteps([{ kind: "goto", value: "/" }, { kind: "expectUrl", value }], []).length, 2, value);
  assert.deepEqual(checkSteps([{ kind: "goto", value: "/" }, { kind: "login", value: "free" }, { kind: "signUp", value: "" }, { kind: "wrongPassword", value: "free" }, { kind: "loginError", value: "incorrect" }], ["free"]).map((s) => s.kind), ["goto", "login", "signUp", "wrongPassword", "loginError"], "the fixtures keep their form");
  const steps = [{ kind: "goto", value: "/" }, { kind: "do", value: "open the about page" }, { kind: "assert", value: "about us is shown" }] as const;
  const link = { verb: "click" as const, targets: [{ kind: "role" as const, role: "link", name: "About" }], fingerprint: { tag: "a", text: "About" } };
  assert.equal(navigatedStep([...steps], new Map([[0, { intent: "open the about page", actions: [{ verb: "navigate", value: "/about" }] }]])), 'step 2 ("open the about page") was walked as navigate to /about, not a click: reach that page the way a user does (click the link or button that leads there, opening the menu that hides it first), or start the test there with its one goto');
  assert.equal(navigatedStep([...steps], new Map([[0, { intent: "open the about page", actions: [link] }]])), undefined);
  assert.equal(navigatedStep([...steps], new Map()), undefined, "an unrecorded step is the first run's to record");
});

test("renderAuth and parseAuth round-trip the login spec; captureApi observes status, content type, top-level keys and cookies as a guest and as the account", async () => {
  const spec: LoginSpec = { method: "POST", path: "/login", body: "json", fields: { email: "email", password: "password" }, sessionCookie: "user" };
  const text = renderAuth(spec);
  assert.match(text, /^\/\/ omniqa login: \{"method":"POST","path":"\/login","body":"json","fields":\{"email":"email","password":"password"\},"sessionCookie":"user"\}\n/);
  assert.match(text, /import \{ accountFields \} from "omniqa\/test";\n[\s\S]*export async function apiLogIn\(api: APIRequestContext, account: string\): Promise<void> \{\n  const fields = accountFields\(account\);\n  const response = await api\.fetch\("\/login", \{ method: "POST", data: \{ "email": fields\["email"\], "password": fields\["password"\] \} \}\);\n/);
  assert.deepEqual(parseAuth(text), spec);
  assert.equal(parseAuth("nothing"), undefined);
  const guest = await captureApi(site.url, { method: "GET", path: "/api/items" });
  assert.deepEqual(guest, { status: 200, contentType: "application/json", keys: ["items", "total"], cookies: [], cookiesSet: [], cookiesCleared: [], excerpt: '{"items":[{"id":1,"name":"Widget"}],"total":1}' });
  assert.equal((await captureApi(site.url, { method: "GET", path: "/api/me" })).status, 401);
  const me = await captureApi(site.url, { method: "GET", path: "/api/me" }, { spec, fields: { email: "a@b.test", password: "pw" } }, { redact: (s) => s.replace("a@b.test", "[redacted]") });
  assert.deepEqual(me, { status: 200, contentType: "application/json", keys: ["email", "plan"], cookies: ["user"], cookiesSet: [], cookiesCleared: [], excerpt: '{"email":"[redacted]","plan":"free"}' }, "the excerpt goes through the redactor; the login's cookie was there before the request");
  const out = await captureApi(site.url, { method: "POST", path: "/logout" }, { spec, fields: { email: "a@b.test", password: "pw" } });
  assert.deepEqual([out.cookiesSet, out.cookiesCleared, out.cookies], [[], ["user"], []], "a request that clears the session cookie");
  const login = await captureApi(site.url, { method: "POST", path: "/login", body: '{"email": "a@b.test", "password": "pw"}' });
  assert.deepEqual([login.cookiesSet, login.cookiesCleared], [["user"], []], "a request that sets the session cookie");
  const cart = await captureApi(site.url, { method: "POST", path: "/api/cart", body: '{"item": 1}' });
  assert.deepEqual([cart.status, cart.keys], [201, ["count", "ok"]]);
  await assert.rejects(captureApi(site.url, { method: "GET", path: "/api/me" }, { spec, fields: { email: "", password: "" } }), /login POST \/login answered HTTP 401/);
  const turned = await captureApi(site.url, { method: "GET", path: "/account" });
  assert.deepEqual([turned.status, turned.redirectsTo, turned.contentType, turned.keys], [302, "/login", "", []], "a redirect is the answer, not followed: a guest asking for a member's page is observed turned away");
  const followed = await captureApi(site.url, { method: "GET", path: "/account" }, undefined, { mode: "page" });
  assert.deepEqual([followed.status, followed.redirectsTo], [200, undefined], "a page's fetch follows it: the login page answers");
});

const TWO_STEP_AUTH_MD = "# Auth flow\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n## Login as free\n\nThe password field was gone after the submit: the login succeeded.\n\n1. GET /login → 200 (document, 300 bytes)\n2. GET /api/handshake → 200 (json, 11 bytes) (sets a cookie)\n3. GET cdn.example.test/font.woff2 → 200 (woff2, 30 bytes) (sets a cookie)\n4. GET /api/items → 200 (json, 40 bytes)\n5. GET /api/users/{id}/verification → 200 (json, 12 bytes) (sets a cookie)\n6. POST /api/login2 → 200 (json, 11 bytes, cookie) (sets a cookie)\n7. GET /api/handshake → 200 (json, 11 bytes, cookie) (sets a cookie)\n\n- cookies after login: hs, user\n";

test("a two-step login: the before requests precede the login in the helper and in captureApi, and loginPrelude derives them from api/auth.md", async () => {
  const spec: LoginSpec = { method: "POST", path: "/api/login2", body: "json", fields: { email: "email", password: "password" }, sessionCookie: "user", before: [{ method: "GET", path: "/api/handshake" }] };
  const text = renderAuth(spec);
  assert.match(text, /^\/\/ omniqa login: \{"method":"POST","path":"\/api\/login2","body":"json","fields":\{"email":"email","password":"password"\},"sessionCookie":"user","before":\[\{"method":"GET","path":"\/api\/handshake"\}\]\}\n/);
  assert.match(text, /\n  const fields = accountFields\(account\);\n  for \(const r of \[\{"method":"GET","path":"\/api\/handshake"\}\]\) await api\.fetch\(r\.path, \{ method: r\.method \}\);\n  const response = await api\.fetch\("\/api\/login2"/);
  assert.deepEqual(parseAuth(text), spec);
  assert.doesNotMatch(renderAuth({ ...spec, before: [] }), /for \(const r of/, "no prelude line without before requests");
  const me = await captureApi(site.url, { method: "GET", path: "/api/me" }, { spec, fields: { email: "a@b.test", password: "pw" } });
  assert.deepEqual([me.status, me.cookies.toSorted()], [200, ["hs", "user"]]);
  await assert.rejects(captureApi(site.url, { method: "GET", path: "/api/me" }, { spec: { ...spec, before: [] }, fields: { email: "a@b.test", password: "pw" } }), /login POST \/api\/login2 answered HTTP 403: \{"error":"handshake first"\}$/, "the body's first characters tell the writer what the product wants");
  assert.deepEqual(loginPrelude(TWO_STEP_AUTH_MD, "POST", "/api/login2"), [{ method: "GET", path: "/api/handshake" }], "same-origin calls that set a cookie before the login, placeholders and other hosts dropped, the repeat after the login not counted");
  assert.deepEqual(loginPrelude(TWO_STEP_AUTH_MD, "POST", "/login"), [], "a login the flow does not show has no prelude");
  assert.deepEqual(loginPrelude("", "POST", "/api/login2"), []);
});

test("renderAuth carries the sign-up spec on its second line and renders apiSignUp; signUpWith signs a throwaway account up, reports a taken email and refuses an environment whose mutations are off, on either tier", async () => {
  const login: LoginSpec = { method: "POST", path: "/login", body: "json", fields: { email: "email", password: "password" }, sessionCookie: "user" };
  const signUp: SignUpSpec = { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password", plan: "free" } };
  const text = renderAuth(login, signUp);
  assert.match(text, /^\/\/ omniqa login: \{[^\n]*\}\n\/\/ omniqa signup: \{"method":"POST","path":"\/api\/signup","body":"json","fields":\{"email":"email","password":"password","plan":"free"\}\}\n/);
  assert.match(text, /\nimport \{ accountFields, signUpWith \} from "omniqa\/test";\n/);
  assert.match(text, /\nexport const apiSignUp = \(api: APIRequestContext, overrides: Record<string, string> = \{\}\) => signUpWith\(api, \{"method":"POST","path":"\/api\/signup"[^\n]*\}, overrides\);\n/);
  assert.deepEqual(parseSignUp(text), signUp);
  assert.deepEqual(parseAuth(text), login);
  assert.equal(parseSignUp(renderAuth(login)), undefined);
  const only = renderAuth(undefined, signUp);
  assert.match(only, /^\/\/ omniqa signup: /);
  assert.doesNotMatch(only, /apiLogIn|accountFields,/);
  assert.equal(parseAuth(only), undefined);
  const dev = { name: "staging", environment: { tier: "dev" as const, mutations: true } };
  const api = requestApi(site.url);
  try {
    const fresh = await signUpWith(api, signUp, {}, dev);
    assert.equal(fresh.response.status(), 201);
    assert.match(fresh.email, /^omniqa_[a-z0-9]+@example\.com$/);
    assert.ok(fresh.password.length >= 12 && /[A-Z]/.test(fresh.password) && /[0-9]/.test(fresh.password), fresh.password.length.toString());
    assert.equal((await api.get("/api/me")).status(), 200, "the sign-up's cookie stays on the context");
    const taken = await signUpWith(api, signUp, { email: "a@b.test" }, dev);
    assert.deepEqual([taken.response.status(), taken.email], [409, "a@b.test"]);
    assert.equal((await signUpWith(api, signUp, {}, { name: "prod", environment: { tier: "prod", mutations: true } })).response.status(), 201, "a production-tier environment whose mutations are on gets a throwaway account like dev");
    await assert.rejects(signUpWith(api, signUp, {}, { name: "prod", environment: { tier: "prod", mutations: false } }), /^Error: refused: signUp on prod: mutations are off \(mutations: false in product\.yaml\)$/);
    await assert.rejects(signUpWith(api, signUp, {}, { name: "frozen", environment: { tier: "dev", mutations: false } }), /^Error: refused: signUp on frozen: mutations are off \(mutations: false in product\.yaml\)$/);
  } finally {
    await api.dispose();
  }
});

test("a teardown is not sent without the account's id: an empty one would leave its path naming another host, with the account's password in the request", async (t) => {
  const seen: string[] = [];
  const other = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  // A product whose sign-up answers an id that is empty.
  const product = createServer((_request, response) => void response.writeHead(201, { "content-type": "application/json" }).end('{"id":"","ok":true}'));
  for (const server of [other, product]) {
    await new Promise<void>((resolve) => void server.listen(0, "127.0.0.1", resolve));
    t.after(() => void server.close());
  }
  const spec: SignUpSpec = { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password" }, teardown: { method: "DELETE", path: `/{id}/127.0.0.1:${(other.address() as AddressInfo).port}/collect`, idKey: "id", fields: { password: "password" } } };
  const api = requestApi(`http://127.0.0.1:${(product.address() as AddressInfo).port}`);
  try {
    await signUpWith(api, spec, {}, { name: "staging", environment: { tier: "dev" as const, mutations: true } });
    assert.deepEqual(await tearDown(api), [{ deleted: false, message: 'warning: could not delete the throwaway account: the sign-up answer has no "id" field' }]);
    assert.deepEqual(seen, [], "nothing reached the other host");
  } finally {
    await api.dispose();
  }
});

test("tearDown deletes the accounts signUpWith created on a context through the spec's teardown; a spec without one leaves them, a missing id or a refused deletion is a warning, and a given email is never deleted", async () => {
  const dev = { name: "staging", environment: { tier: "dev" as const, mutations: true } };
  const spec: SignUpSpec = { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password" }, teardown: { method: "DELETE", path: "/api/users/{id}", idKey: "id", fields: { password: "password" } } };
  assert.deepEqual(parseSignUp(renderAuth(undefined, spec)), spec, "the teardown travels on the spec line");
  const { teardown: _, ...bare } = spec;
  const api = requestApi(site.url);
  try {
    const live = site.accounts.size;
    const fresh = await signUpWith(api, spec, {}, dev);
    assert.match(fresh.username, /^omniqa_[a-z0-9]+$/);
    assert.equal(site.accounts.size, live + 1);
    assert.deepEqual(await tearDown(api), [{ deleted: true, message: 'deleted the throwaway account: DELETE /api/users/{id} answered HTTP 200: {"isDeleted":true}' }], "the id is the shallowest id field of the answer (user.id)");
    assert.equal(site.accounts.size, live, "the account is gone");
    assert.deepEqual(await tearDown(api), [], "each account is torn down once");
    assert.equal((await signUpWith(api, spec, { email: "given@example.test" }, dev)).response.status(), 201);
    assert.equal((await signUpWith(api, spec, { email: "a@b.test" }, dev)).response.status(), 409);
    assert.deepEqual(await tearDown(api), [], "an account signed up with a given email is never deleted, a refused sign-up has nothing to delete");
    await signUpWith(api, bare, {}, dev);
    assert.deepEqual(await tearDown(api), [{ deleted: false, message: "left the throwaway account: the sign-up spec in _auth.ts has no teardown" }]);
    await signUpWith(api, { ...spec, teardown: { method: "DELETE", path: "/api/users/{id}", idKey: "id" } }, {}, dev);
    assert.deepEqual(await tearDown(api), [{ deleted: false, message: 'warning: could not delete the throwaway account: DELETE /api/users/{id} answered HTTP 400: {"error":"password does not match"}' }], "the account's password goes along only where the teardown's fields name it");
    await signUpWith(api, { ...spec, teardown: { method: "DELETE", path: "/api/users/{id}", idKey: "uid", fields: { password: "password" } } }, {}, dev);
    assert.deepEqual(await tearDown(api), [{ deleted: false, message: 'warning: could not delete the throwaway account: the sign-up answer has no "uid" field' }]);
    await signUpWith(api, spec, {}, dev);
    await api.post("/logout");
    assert.deepEqual(await tearDown(api), [{ deleted: false, message: 'warning: could not delete the throwaway account: DELETE /api/users/{id} answered HTTP 403: {"error":"not your account"}' }]);
    assert.equal(site.accounts.size, live + 5, "the given, the left, the password-less, the id-less and the refused accounts stay");
  } finally {
    await api.dispose();
  }
  const ob = await captureApi(site.url, { method: "POST", path: "/api/signup" }, undefined, { signUp: { spec, overrides: {}, where: dev } });
  assert.deepEqual([ob.status, ob.teardown?.deleted], [201, true], "captureApi's sign-up account is deleted before it closes");
  assert.match(ob.excerpt, /"email":"\[redacted\]"/, "the generated credentials never reach an excerpt");
  assert.doesNotMatch(ob.excerpt, /omniqa_/);
});

test("selfDeletion finds a DELETE on one user in api/endpoints.md rows or xref.md's code routes, the product's own API before an admin one, with its placeholder as {id} and the account's password as confirmation", () => {
  assert.deepEqual(selfDeletion("- `GET /api/users/{n}` — pages: /; free: 200 ×1; auth: cookie\n- `DELETE /api/users/{n}` — pages: none; free: 200 ×1; auth: cookie\n", "/api/signup"), { method: "DELETE", path: "/api/users/{id}", idKey: "id", fields: { password: "password" } });
  const xref = "- DELETE /api/admin/users/{userId} (helpers/api/admin.api.helper.ts:12)\n- DELETE /api/v1/users/{userId}/photos (api/routes/UserRoute.php:19)\n- DELETE /api/v1/users/{userId} (api/routes/UserRoute.php:30)\n";
  assert.deepEqual(selfDeletion(xref, "/api/v1/auth/signup"), { method: "DELETE", path: "/api/v1/users/{id}", idKey: "id", fields: { password: "password" } });
  assert.deepEqual(selfDeletion("- DELETE /api/admin/users/{userId} (a.ts:1)\n- DELETE /api/users/{userId} (b.ts:2)\n", "/api/signup"), { method: "DELETE", path: "/api/users/{id}", idKey: "id", fields: { password: "password" } }, "a tie goes to the shorter path");
  assert.equal(selfDeletion("- `GET /api/users/{n}` — pages: /\n- DELETE /api/users/{userId}/photos (x.ts:1)\n- DELETE /api/users (x.ts:2)\n", "/api/signup"), undefined);
});

test("citedKnowledge follows a crawled page the knowledge build moved to crawl/guest/ after the plan cited it", async () => {
  const knowledge = await mkdtemp(join(tmpdir(), "omniqa-cited-moved-"));
  await mkdir(join(knowledge, "crawl", "guest"), { recursive: true });
  await writeFile(join(knowledge, "crawl", "guest", "signup.md"), "# /signup\n\n## Page\n\nA form: email, password, Sign up.\n");
  assert.deepEqual(await citedKnowledge(knowledge, ["crawl/signup.md › Page"]), ["crawl/guest/signup.md › Page:", "A form: email, password, Sign up."]);
});

test("citedKnowledge gives the reviewer the sections a case cites, each clipped at 4096 characters and 8192 in all with a marker; a missing section, or a file outside the knowledge directory, is named as not found", async () => {
  const base = await mkdtemp(join(tmpdir(), "omniqa-cited-"));
  const knowledge = join(base, "knowledge");
  await mkdir(join(knowledge, "crawl"), { recursive: true });
  await mkdir(join(knowledge, "docs"), { recursive: true });
  await writeFile(join(base, "secret.md"), "# Secret\n\nnever read\n");
  await writeFile(join(knowledge, "crawl", "home.md"), "# / — Shop\n<!-- knowledge: no-repo 2026-10-23T00:00:00.000Z -->\n\n### Page\n\n- route: /\n\n### Elements\n\ne1 | button | Add to cart\n");
  const row = "| `/` | the stock it fetches from `GET /api/items` (`1 item in stock`) |";
  await writeFile(join(knowledge, "docs", "readme.md"), `# Shop\n\n## Pages\n\n${row}\n\n## Big\n\n${"x".repeat(5000)}\n\n## Bigger\n\n${"y".repeat(5000)}\n\n## JSON API\n\n| GET /api/items | 200 |\n`);
  const text = (await citedKnowledge(knowledge, ["crawl/home.md › Page", "docs/readme.md › Pages", "user-added", "crawl/none.md › Page", "docs/readme.md › Nope", "../secret.md", "crawl/home.md › / — Shop", "docs/readme.md › Big", "docs/readme.md › Bigger", "docs/readme.md › JSON API"])).join("\n");
  assert.ok(text.startsWith(`crawl/home.md › Page:\n- route: /\ndocs/readme.md › Pages:\n${row}\ncrawl/none.md › Page: not found\ndocs/readme.md › Nope: not found\n../secret.md: not found\n`), text.slice(0, 400));
  assert.doesNotMatch(text, /user-added|never read/);
  assert.match(text, /\ncrawl\/home\.md › \/ — Shop:\n<!-- knowledge: [^\n]+\n\n### Page\n\n- route: \/\n\n### Elements\n\ne1 \| button \| Add to cart\n/, "an H1 section runs to the next H1, its H3 sections included");
  assert.match(text, /\ndocs\/readme\.md › Big:\nx{4096}\n… truncated: 904 more characters\n/);
  const given = "- route: /".length + row.length + text.split("\ncrawl/home.md › / — Shop:\n")[1]!.split("\ndocs/readme.md › Big:")[0]!.length + 4096;
  assert.match(text, new RegExp(`\\ndocs/readme\\.md › Bigger:\\ny{${8192 - given}}\\n… truncated: ${5000 - (8192 - given)} more characters\\n`), "the last section gets what is left of 8192");
  assert.ok(text.endsWith("\ndocs/readme.md › JSON API: left out, 8192 characters of cited knowledge already given"), text.slice(-200));
});

test("renderApiTest asserts the status, the content type and the captured keys, signing in first for an account actor", () => {
  const plan = makePlan();
  const block = renderApiTest(plan.suites[1]!.cases[0]!, { method: "GET", path: "/api/items", actor: "guest", status: 200, contentType: "application/json", keys: ["items", "total"] });
  assert.equal(block, `test("api-x-1: GET /api/items lists the items", async ({ api }) => {
  const response = await api.get("/api/items");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toMatch(/application\\/json/);
  expect(Object.keys(await response.json()).toSorted()).toEqual(["items", "total"]);
});`);
  const member = renderApiTest(plan.suites[1]!.cases[0]!, { method: "POST", path: "/api/cart", actor: "free", body: '{"item": 1}', status: 201 }, "says nothing about the count");
  assert.equal(member, `// needs a human: says nothing about the count
test.fixme("api-x-1: GET /api/items lists the items", async ({ api }) => {
  await apiLogIn(api, "free");
  const response = await api.post("/api/cart", { data: {"item": 1} });
  expect(response.status()).toBe(201);
});`);
  const redirect = renderApiTest(plan.suites[1]!.cases[0]!, { method: "GET", path: "/account", actor: "guest", status: 302, redirectsTo: "/login" });
  assert.equal(redirect, `test("api-x-1: GET /api/items lists the items", async ({ api }) => {
  const response = await api.get("/account", { maxRedirects: 0 });
  expect(response.status()).toBe(302);
  expect(response.headers()["location"]).toMatch(/\\/login/);
});`, "a redirect is the answer: the request does not follow it, the test asserts its status and the path of its Location");
  assert.match(renderApiTest(plan.suites[1]!.cases[0]!, { method: "POST", path: "/api/cart", actor: "guest", body: '{"item": 1}', status: 307, redirectsTo: "/login" }), /\n  const response = await api\.post\("\/api\/cart", \{ data: \{"item": 1\}, maxRedirects: 0 \}\);\n/);
});

test("renderApiTest renders the before requests as plain steps: each request with its status and the cookies it set or cleared, then the main request on the same context", () => {
  const plan = makePlan();
  const block = renderApiTest(plan.suites[1]!.cases[0]!, { method: "GET", path: "/api/me", actor: "guest", account: "free", before: [{ method: "POST", path: "/login", fields: { email: "email", password: "password" }, status: 200, cookiesSet: ["user"] }, { method: "POST", path: "/api/cart", body: '{"item": 1}', status: 201 }], status: 200, contentType: "application/json", keys: ["email", "plan"] });
  assert.equal(block, `test("api-x-1: GET /api/items lists the items", async ({ api }) => {
  const fields = accountFields("free");
  expect((await api.post("/login", { data: { "email": fields["email"], "password": fields["password"] } })).status()).toBe(200);
  expect((await api.storageState()).cookies.map((c) => c.name)).toEqual(expect.arrayContaining(["user"]));
  expect((await api.post("/api/cart", { data: {"item": 1} })).status()).toBe(201);
  const response = await api.get("/api/me");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toMatch(/application\\/json/);
  expect(Object.keys(await response.json()).toSorted()).toEqual(["email", "plan"]);
});`);
  const logout = renderApiTest(plan.suites[1]!.cases[0]!, { method: "GET", path: "/api/me", actor: "free", before: [{ method: "POST", path: "/logout", status: 200, cookiesCleared: ["user"] }], status: 401 });
  assert.match(logout, /\n  await apiLogIn\(api, "free"\);\n  expect\(\(await api\.post\("\/logout"\)\)\.status\(\)\)\.toBe\(200\);\n  expect\(\(await api\.storageState\(\)\)\.cookies\.map\(\(c\) => c\.name\)\)\.not\.toContain\("user"\);\n  const response = await api\.get\("\/api\/me"\);\n  expect\(response\.status\(\)\)\.toBe\(401\);\n\}\);$/);
});

test("renderApiTest asserts an error answer's field values with toContain after the keys; unstableValue refuses a text carrying an account value, an id or a token", () => {
  const plan = makePlan();
  const block = renderApiTest(plan.suites[1]!.cases[0]!, { method: "GET", path: "/api/me", actor: "guest", status: 401, contentType: "application/json", keys: ["error"], values: { error: "login required" } });
  assert.match(block, /\n  expect\(Object\.keys\(await response\.json\(\)\)\.toSorted\(\)\)\.toEqual\(\["error"\]\);\n  expect\(\(await response\.json\(\)\)\["error"\]\)\.toContain\("login required"\);\n\}\);$/);
  assert.equal(unstableValue("The username or password you entered is incorrect."), undefined);
  assert.equal(unstableValue("[redacted] is already registered"), "it carries an account value");
  for (const v of ["user 4815 not found", "session 9f86d081884c7d65 expired", "token eyJhbGciOiJIUzI1NiJ9abc123def is invalid"]) assert.equal(unstableValue(v), "a word in it looks like an id or a token", v);
});

// ---- the writer end to end: a fake project on the shop, every role played by the fake server ----

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });
const approve = { verdict: "approve", feedback: "", evidence: "fine" };
const pc = (title: string, priority: "P0" | "P1" | "P2", tiers: ("dev" | "prod")[], mutating = false, preconditions = "") => ({ title, type: "e2e" as const, priority, tiers, mutating, preconditions, knowledge: ["crawl/home.md › Page"], routes: ["/"] });
const STEPS = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "expectTitle", value: "Shop" }];
const SESSION = (intent: string, claim: string) => [decide("open_session", {}), decide("do", { intent }), decide("assert", { claim }), decide("close", {})];

let models: FakeModelServer;
let project: string;
const count = (role: string, from = 0) => models.calls.slice(from).filter((r) => r === role).length;
const planOnDisk = async () => parsePlan(await readFile(join(project, "tests", "plan.md"), "utf8"));
/** `omniqa write` on a case whose scripted writer ends without a test, in a test about something on the way there: the case needs a human after it, which fails no run, and its plan row and the state go back to what they were, so the later tests find the case planned. */
async function writeGivingUp(args: string[]): Promise<Awaited<ReturnType<typeof runCli>>> {
  const files = [join(project, "tests", "plan.md"), join(project, ".omniqa", "state.json")];
  const kept = await Promise.all(files.map((f) => readFile(f, "utf8")));
  const r = await runCli(["write", ...args], project);
  await Promise.all(files.map((f, i) => writeFile(f, kept[i] as string)));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\nwritten 0, needs a human 1, failed 0; /);
  return r;
}
const transcriptLines = async (dir = project): Promise<Record<string, unknown>[]> => {
  const runs = join(dir, ".omniqa", "runs");
  const newest = (await readdir(runs)).filter((f) => f.endsWith("-write.jsonl")).toSorted().at(-1) as string;
  return (await readFile(join(runs, newest), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
};

/** A project on the sample shop as the writer's tests find it: a stage that explores and a read-only production, one account, the home page's knowledge, a plan of six cases, and a test of somebody's own. */
async function shopProject(): Promise<string> {
  const dir = await fakeProject(site.url, models);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: true }\n  prod: { url: ${site.url}, tier: production, explore: false, mutations: false }\naccounts:\n  free: { email: $OMNIQA_FREE_EMAIL, password: $OMNIQA_FREE_PASSWORD }\nroles: [member]\n`);
  await writeFile(join(dir, ".env"), "OPENAI_API_KEY=fake\nOMNIQA_FREE_EMAIL=a@b.test\nOMNIQA_FREE_PASSWORD=pw\n");
  await mkdir(join(dir, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n### Page\n\n- route: /\n- url: ${site.url}/\n- title: Shop\n\n### Elements\n\ne1 | link | About\ne2 | button | Add to cart\n`);
  await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [
    pc("A guest adds a widget to the cart", "P0", ["dev"], true),
    pc("A guest reaches the about page", "P1", ["dev"]),
    pc("A guest sees the cart after adding", "P1", ["dev"]),
    pc("A guest reads the footer", "P1", ["dev"]),
    pc("A guest sees the shop title", "P2", ["dev"]),
    pc("A guest opens about", "P2", ["dev"]),
  ].map((one) => drafted(one)) }] }, { product: "Shop", date: "2026-10-22" }));
  await writeFile(join(dir, "tests", "other.e2e.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("A guest reads the footer", async ({ page }) => {\n  await page.goto("/");\n  await expect(page).toHaveTitle(/Shop/);\n});\n');
  return dir;
}

before(async () => {
  models = await fakeModelServer();
  project = await shopProject();
});
after(async () => {
  await models.close();
});

test("omniqa write writes a case: the writer walks the flow in a session, write_test carries the recording, the first run replays it with zero calls, the reviewer approves, the plan and the state follow, and omniqa test replays keyless", async () => {
  models.script("write-tests", [decide("list_tests", {}), decide("read_knowledge", { path: "crawl/home.md" }), ...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")]);
  models.script("review-tests", [approve]);
  const from = models.calls.length;
  const r = await runCli(["write", "--case", "shop-1"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^write: 1 case on staging \(desktop\); budget 480 model calls\n  shop-1 round 1: writer 8 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\nshop-1: written tests\/dev\/e2e\/shop\.e2e\.ts \(12 model calls, [\d.]+ s\)\nwritten 1, needs a human 0, failed 0; 12 model calls \(writer 8, sessions 3, first runs 0, reviewer 1\) in [\d.]+ s; tokens 1,200 in \(1,080 read from cache\), 120 out\ncoverage: wrote tests\/coverage\.md \(6 plan cases, 2 tests on disk\) and README\.md\n$/);
  assert.match(await readFile(join(project, "tests", "coverage.md"), "utf8"), /✓ `shop-1` A guest adds a widget to the cart — written · P0 · dev · 2 steps/);
  assert.deepEqual([count("write-tests", from), count("executor", from), count("verifier", from), count("review-tests", from)], [8, 2, 1, 1]);
  const source = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  assert.match(source, /^\/\/ Written by omniqa write from tests\/plan\.md; edit freely, the recordings live in __recordings__\/\.\nimport \{ test, expect \} from "omniqa\/test";\n\ntest\("shop-1: A guest adds a widget to the cart", async \(\{ page, agent \}\) => \{\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Add to cart\\""\);\n  await agent\.assert\("the cart shows one item"\);\n  await expect\(page\)\.toHaveTitle\(\/Shop\/\);\n\}\);\n$/);
  const recording = JSON.parse(await readFile(join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8")) as Record<string, Record<string, { intent?: string; claim?: string; evidence?: string }>>;
  const steps = Object.values(recording["shop-1: A guest adds a widget to the cart"] as Record<string, { intent?: string; claim?: string; evidence?: string }>);
  assert.deepEqual([steps[0]?.intent, steps[1]?.claim, steps[1]?.evidence], ['click "Add to cart"', "the cart shows one item", "Cart: 1 item"]);
  const plan = await planOnDisk();
  assert.deepEqual([plan.suites[0]!.cases[0]!.status, plan.suites[0]!.cases[0]!.file], ["written", "tests/dev/e2e/shop.e2e.ts"]);
  const state = (await readState(project)).tests;
  assert.deepEqual([state?.written, state?.needsHuman, state?.modelCalls], [1, 0, 12]);
  assert.deepEqual(state?.cases?.["shop-1"], { status: "written", file: "tests/dev/e2e/shop.e2e.ts", at: state?.cases?.["shop-1"]?.at }, "state keeps the writer's last outcome per case");
  assert.match(state?.cases?.["shop-1"]?.at ?? "", /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(state?.firstRuns, { passed: 1, failed: 0, byCase: { "shop-1": "passed" } }, "the first run's result is recorded per case");
  const status = JSON.parse((await runCli(["status", "--json"], project)).stdout) as { tests: { firstRuns: { passed: number }; firstRunRate: number } };
  assert.deepEqual([status.tests.firstRuns.passed, status.tests.firstRunRate], [1, 1]);
  assert.match((await runCli(["status"], project)).stdout, /\nWriter: 1 written, 0 need a human; first runs 1 of 1 passed \(100%\); 12 model calls\n$/);
  const lines = await transcriptLines();
  assert.match(String(lines.find((l) => l.tool === "write_test")!.result), /^test written: tests\/dev\/e2e\/shop\.e2e\.ts \(4 steps, 2 recorded\)$/);
  assert.match(String(lines.find((l) => l.kind === "review")!.draft !== undefined ? "ok" : ""), /ok/);
  assert.match(models.lastPrompt("review-tests"), /^Case shop-1 of suite shop \(Shop; suite tiers dev\): A guest adds a widget to the cart\ntype e2e; priority P0; tiers dev; mutating; preconditions: none; knowledge: crawl\/home\.md › Page; routes: \/\nEnvironments: staging [^\n]+ \(dev, mutations on, explore on\); prod [^\n]+ \(prod, read-only, explore off\)\nAccounts of product\.yaml: free\nKnowledge the case cites \(at most 4096 characters a section, 8192 in all\):\ncrawl\/home\.md › Page:\n- route: \/\n- url: http:[^\n]+\n- title: Shop\nTest \(tests\/dev\/e2e\/shop\.e2e\.ts\):\ntest\("shop-1: [\s\S]*\nFirst run on staging \(desktop\): passed in [\d.]+ s, 0 model calls\nRecorded steps \(tests\/__recordings__\/dev\/e2e\/shop\.json\):\n1\. do "click \\"Add to cart\\"": click button "Add to cart"\n2\. assert "the cart shows one item": evidence "Cart: 1 item"$/);
  assert.match(models.lastPrompt("write-tests"), /\nKnowledge: crawl\/home\.md › Page\. Routes: [^\n]+\nAccounts of product\.yaml: free\.\n/, "the writer is told which accounts a login step and open_session can name");
  assert.equal(accountsLine({ accounts: {} }), "Accounts of product.yaml: none", "a product without accounts says so, to the writer and to the reviewer");
  const calls = models.calls.length;
  // Every run refreshes the README's block (the coverage, the last results): a stale line in it goes, the user's text outside it stays.
  const readme = (await readFile(join(project, "README.md"), "utf8")).replace("<!-- omniqa:end -->", "A stale line.\n<!-- omniqa:end -->");
  await writeFile(join(project, "README.md"), `${readme}\nOur notes.\n`);
  const replay = await runCli(["test", "--grep", "shop-1", "tests/dev/e2e/shop.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /1 passed/);
  assert.equal(models.calls.length, calls, "the written test replays with zero model calls");
  const after = await readFile(join(project, "README.md"), "utf8");
  assert.doesNotMatch(after, /A stale line\./, "a run refreshes the block");
  assert.match(after, /\n<!-- omniqa:end -->\n\nOur notes\.\n$/, "the user's text outside the block stays");
});

test("the environment's cookies and localStorage are seeded on every test's context before its first navigation, and on the writer's session", async () => {
  const productYaml = await readFile(join(project, ".omniqa", "product.yaml"), "utf8");
  const dotenv = await readFile(join(project, ".env"), "utf8");
  await writeFile(join(project, ".omniqa", "product.yaml"), productYaml.replace(`staging: { url: ${site.url}, explore: true, replay: true }`, `staging: { url: ${site.url}, explore: true, replay: true, cookies: [{ name: banner, value: $OMNIQA_BANNER }], localStorage: [{ key: news, value: off }] }`));
  await writeFile(join(project, ".env"), `${dotenv}OMNIQA_BANNER=hidden\n`);
  await writeFile(join(project, "tests", "seeded.e2e.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("seeded: the banner cookie and the news item are there", async ({ page }) => {\n  await page.goto("/seeded");\n  await expect(page.getByText("cookie: banner=hidden")).toBeVisible();\n  await expect(page.getByText("storage: off")).toBeVisible();\n});\n');
  const r = await runCli(["test", "tests/seeded.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 passed/);
  const plain = await runCli(["test", "tests/seeded.e2e.ts", "--env", "prod"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(plain.code, 1, "the production environment seeds nothing");
  models.script("executor", [{ verb: "navigate", ref: "", value: `${site.url}/seeded`, reason: "open it" }, { verb: "done", ref: "", value: "", reason: "there" }]);
  models.script("write-tests", [decide("open_session", {}), decide("do", { intent: "open the seeded page" }), decide("snapshot", {}), decide("close", {}), done("looked")]);
  // The scripted writer only looks at the page: its case is not written.
  await writeGivingUp(["--case", "shop-3"]);
  assert.match(String((await transcriptLines()).find((l) => l.tool === "snapshot")!.result), /cookie: banner=hidden[\s\S]*storage: off/);
  await writeFile(join(project, ".omniqa", "product.yaml"), productYaml);
  await rm(join(project, "tests", "seeded.e2e.ts"));
});

test("a revise verdict sends the feedback and the previous test into the next writer round, which replaces the block", async () => {
  const link = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "about us is shown" }];
  models.script("write-tests", [...SESSION('click "About"', "about us is shown"), decide("write_test", { steps: link }), done("w1"), ...SESSION('click "About"', "about us is shown"), decide("write_test", { steps: [...link, { kind: "expectUrl", value: "/about" }] }), done("w2")]);
  models.script("review-tests", [{ verdict: "revise", feedback: "assert the url too", evidence: "no url check" }, approve]);
  const r = await runCli(["write", "--case", "shop-2"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  shop-2 round 1: writer 6 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(3 steps, 2 recorded\); first run passed \(0 model calls\); reviewer revise — assert the url too\n  shop-2 round 2: writer 6 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\nshop-2: written tests\/dev\/e2e\/shop\.e2e\.ts \(20 model calls, [\d.]+ s\)\n/);
  assert.match(models.lastPrompt("write-tests"), /\n\nReviewer feedback on your previous test: assert the url too\n\nYour previous test \(tests\/dev\/e2e\/shop\.e2e\.ts\):\ntest\("shop-2: A guest reaches the about page", async \(\{ page, agent \}\) => \{\n/);
  const source = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  assert.equal(source.match(/shop-2: /g)?.length, 1, "one block for shop-2");
  assert.match(source, /test\("shop-2: [^\n]*\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"About\\""\);\n  await agent\.assert\("about us is shown"\);\n  await expect\(page\)\.toHaveURL\(\/\\\/about\/\);\n\}\);\n/);
  assert.match(source, /test\("shop-1: /, "the first block is still there");
  assert.equal((await planOnDisk()).suites[0]!.cases[1]!.status, "written");
});

test("a test's reviewer is told what the case's earlier rounds sent back, round by round, and so does not ask for it again; a round whose first run failed sent nothing back", async () => {
  const files = [join(project, "tests", "dev", "e2e", "shop.e2e.ts"), join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), join(project, "tests", "plan.md"), join(project, ".omniqa", "state.json")];
  const kept = await Promise.all(files.map((f) => readFile(f, "utf8")));
  const link = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "about us is shown" }];
  const [walk, withUrl] = [SESSION('click "About"', "about us is shown"), [...link, { kind: "expectUrl", value: "/about" }]];
  try {
    // As on a real product: round 1 sent back two clicks that changed nothing, round 2 the checks the writer made of them, asking for those clicks, and round 3 went back to round 1's test.
    models.script("write-tests", [...walk, decide("write_test", { steps: link }), done("w1"), ...walk, decide("write_test", { steps: withUrl }), done("w2"), ...walk, decide("write_test", { steps: withUrl }), done("w3")]);
    models.script("review-tests", [{ verdict: "revise", feedback: "assert the url too", evidence: "no url check" }, { verdict: "revise", feedback: "name the page in the assert\n\nStep 1 is fine.", evidence: "about us" }, approve]);
    const r = await runCli(["write", "--case", "shop-2"], project);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\n  shop-2 round 3: [^\n]*reviewer approve — fine\nshop-2: written /);
    assert.match(models.lastPrompt("review-tests"), /\nRecorded steps \([^\n]*\n1\. [^\n]*\n2\. [^\n]*\nWhat the reviewer sent back in this case's earlier rounds \(the test above is the writer's answer to the last of them\):\nround 1: assert the url too\nround 2: name the page in the assert\n\nStep 1 is fine\.$/);
    await Promise.all(files.map((f, i) => writeFile(f, kept[i] as string)));

    // A first run that failed is its round's feedback, and no reviewer was asked: the one of round 2 is the case's first.
    models.script("write-tests", [...walk, decide("write_test", { steps: [...link, { kind: "expectTitle", value: "Nope" }] }), done("w1"), ...walk, decide("write_test", { steps: link }), done("w2")]);
    models.script("review-tests", [approve]);
    const failed = await runCli(["write", "--case", "shop-2"], project);
    assert.equal(failed.code, 0, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /\n  shop-2 round 1: [^\n]*; first run failed [^\n]*\n  shop-2 round 2: [^\n]*reviewer approve — fine\n/);
    assert.doesNotMatch(models.lastPrompt("review-tests"), /sent back/);
  } finally {
    await Promise.all(files.map((f, i) => writeFile(f, kept[i] as string)));
  }
});

test("the writer and the reviewer of a case are shown the approved tests of its group, each with its steps, and a case without a tag is shown none", async () => {
  // Seen on a real product: two tests of one flow, worded apart by the writer, recorded the flow's steps each its own way, and one passed where the other did not.
  const files = [join(project, "tests", "dev", "e2e", "shop.e2e.ts"), join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), join(project, "tests", "plan.md"), join(project, ".omniqa", "state.json")];
  const kept = await Promise.all(files.map((f) => readFile(f, "utf8")));
  const link = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "about us is shown" }];
  const SHOWN = /\nApproved tests of this case's group \(@shop\)[^\n]*\ntests\/dev\/e2e\/shop\.e2e\.ts › shop-1: A guest adds a widget to the cart\n  await page\.goto\("\/"\);\n  await agent\.do\(/;
  try {
    // Untagged, as the plan is: nothing of another test is in either prompt.
    models.script("write-tests", [...SESSION('click "About"', "about us is shown"), decide("write_test", { steps: link }), done("w1")]);
    models.script("review-tests", [approve]);
    assert.equal((await runCli(["write", "--case", "shop-2"], project)).code, 0);
    assert.doesNotMatch(models.lastPrompt("write-tests") + models.lastPrompt("review-tests"), /Approved tests of this case's group/);
    // The two cases in one group: the second is written with the first's steps before it, and judged with them.
    const plan = await planOnDisk();
    for (const one of plan.suites[0]!.cases.slice(0, 2)) one.tags = ["@shop"];
    await writePlan(join(project, "tests", "plan.md"), plan);
    // A hand has typed an account's value into the approved test since: neither model is shown it.
    const source = await readFile(files[0] as string, "utf8");
    await writeFile(files[0] as string, source.replace(/(test\("shop-1: [^\n]*\n  await page\.goto\("\/"\);\n)/, '$1  await agent.do("type a@b.test into the email field");\n'));
    assert.match(await readFile(files[0] as string, "utf8"), /a@b\.test/);
    models.script("write-tests", [...SESSION('click "About"', "about us is shown"), decide("write_test", { steps: link }), done("w1"), ...SESSION('click "About"', "about us is shown"), decide("write_test", { steps: link }), done("w2")]);
    models.script("review-tests", [{ verdict: "revise", feedback: "assert the url too", evidence: "no url check" }, approve]);
    const r = await runCli(["write", "--case", "shop-2"], project);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(models.lastPrompt("write-tests"), SHOWN);
    assert.match(models.lastPrompt("review-tests"), SHOWN);
    for (const prompt of [models.lastPrompt("write-tests"), models.lastPrompt("review-tests")]) {
      assert.match(prompt, /\n  await agent\.do\("type \[redacted\] into the email field"\);\n/);
      assert.doesNotMatch(prompt, /a@b\.test/);
      assert.doesNotMatch(prompt, /› shop-2: /, "its own test is no precedent");
    }
    // The facts still end with what the rounds before sent back.
    assert.match(models.lastPrompt("review-tests"), /\nApproved tests of this case's group \(@shop\)[\s\S]*\nWhat the reviewer sent back in this case's earlier rounds [^\n]*\nround 1: assert the url too$/);
  } finally {
    await Promise.all(files.map((f, i) => writeFile(f, kept[i] as string)));
  }
});

test("a case whose flow goes through a steps function of the project: the writer is shown the function with its steps, its session runs it in one call, write_test writes the call as one step of the test, and the reviewer reads what it calls; the next case that calls it walks it with no model", async () => {
  // A project of its own: what the test finds is what it made.
  const own = await shopProject();
  const files = [join(own, "tests", "dev", "e2e", "shop.e2e.ts"), join(own, "tests", "__recordings__", "dev", "e2e", "shop.json")];
  await mkdir(join(own, "tests", "steps"), { recursive: true });
  await writeFile(join(own, "tests", "steps", "cart.ts"), 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n\nexport async function addSome({ agent }, count) {\n  await agent.do("add " + count);\n}\n');
  const FUNCTION = 'tests/steps/cart.ts › addToCart\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n';
  const flow = [{ kind: "goto", value: "/" }, { kind: "steps", value: "addToCart" }, { kind: "assert", value: "the cart shows one item" }];
  const walk = [decide("open_session", {}), decide("steps", { name: "addToCart" }), decide("assert", { claim: "the cart shows one item" }), decide("close", {}), decide("write_test", { steps: flow }), done("written")];
  try {
    models.script("write-tests", walk);
    models.script("review-tests", [approve]);
    const from = models.calls.length;
    const r = await runCli(["write", "--case", "shop-3"], own);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    // The function's two steps are planned once, by the session that runs it first, and the call and the test's own assert are what the test records.
    assert.match(r.stdout, /\n  shop-3 round 1: writer 6 calls, session 4 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(3 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\n/);
    assert.deepEqual([count("executor", from), count("verifier", from)], [2, 2]);
    const task = models.lastPrompt("write-tests");
    assert.ok(task.includes(`\nSteps functions of this project, each the steps that several tests share, recorded once for all of them: where the flow goes through what one does, all of it and in its order, run it in the session with the steps tool in place of walking those steps, and write it as one step (kind steps, value its name).\n${FUNCTION}`), task);
    assert.doesNotMatch(task, /addSome/, "a function that is a person's to call is not offered");
    const facts = models.lastPrompt("review-tests");
    assert.ok(facts.includes(`\nSteps functions the test calls, each as one step (agent.steps.<name>()); their steps are other tests' too, and are not this test's to word:\n${FUNCTION.trimEnd()}`), facts);
    assert.ok(facts.includes('\nRecorded steps (tests/__recordings__/dev/e2e/shop.json):\n1. steps "addToCart": do "click \\"Add to cart\\"": click button "Add to cart"; assert "the cart shows one item": evidence "Cart: 1 item"\n2. assert "the cart shows one item": evidence "Cart: 1 item"\n'), facts);
    assert.match(await readFile(files[0] as string, "utf8"), /\ntest\("shop-3: A guest sees the cart after adding", async \(\{ page, agent \}\) => \{\n  await page\.goto\("\/"\);\n  await agent\.steps\.addToCart\(\);\n  await agent\.assert\("the cart shows one item"\);\n\}\);\n/);
    const recording = JSON.parse(await readFile(files[1] as string, "utf8")) as Record<string, Record<string, { steps?: string; claim?: string }>>;
    assert.deepEqual(Object.entries(recording["shop-3: A guest sees the cart after adding"] ?? {}).map(([key, entry]) => [key, entry.steps ?? entry.claim]), [[stepKey(0, "agent.steps.addToCart"), "addToCart"], [stepKey(1, "the cart shows one item"), "the cart shows one item"]]);
    const shared = JSON.parse(await readFile(join(own, "tests", "__recordings__", "dev", "steps", "cart.json"), "utf8")) as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(shared.addToCart ?? {}), [stepKey(0, 'click "Add to cart"'), stepKey(1, "the cart shows one item")]);
    const calls = models.calls.length;
    const replay = await runCli(["test", "--grep", "shop-3", "tests/dev/e2e/shop.e2e.ts"], own, { OPENAI_API_KEY: "invalid" });
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    assert.match(replay.stdout, /1 passed/);
    assert.equal(models.calls.length, calls, "the written test replays with zero model calls");
    // The next case that goes through the function: its session replays the function's steps, and asks a model for its own assert alone.
    models.script("write-tests", walk);
    models.script("review-tests", [approve]);
    const next = await runCli(["write", "--case", "shop-5"], own);
    assert.equal(next.code, 0, next.stdout + next.stderr);
    assert.match(next.stdout, /\n  shop-5 round 1: writer 6 calls, session 1 call → tests\/dev\/e2e\/shop\.e2e\.ts \(3 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\n/);
    // A call the writer makes of a function the project has not, or of one that is a person's to call, is refused at write_test.
    models.script("write-tests", [decide("write_test", { steps: [flow[0], { kind: "steps", value: "addSome" }, flow[2]] }), done("given up")]);
    assert.match((await runCli(["write", "--case", "shop-6"], own)).stdout, /\nwritten 0, needs a human 1, failed 0; /);
    assert.equal((await transcriptLines(own)).find((l) => l.tool === "write_test")?.error, 'write_test failed: refused: step 2: the steps function "addSome" is a person\'s to call (its call takes values): walk its steps with do and assert');
  } finally {
    await rm(own, { recursive: true, force: true });
  }
});

test("omniqa write --persist commits what its session recorded of a steps function the new test calls, with the test", async () => {
  const own = await shopProject();
  try {
    await mkdir(join(own, "tests", "steps"), { recursive: true });
    await writeFile(join(own, "tests", "steps", "cart.ts"), 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n');
    const remote = await gitProject(own);
    models.script("write-tests", [decide("open_session", {}), decide("steps", { name: "addToCart" }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "steps", value: "addToCart" }, { kind: "expectTitle", value: "Shop" }] }), done("written")]);
    models.script("review-tests", [approve]);
    const r = await runCli(["write", "--case", "shop-3", "--persist"], own);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    // The function's steps are recorded in a file of their own, which the test's replay reads: a commit without it leaves the next run to ask a model for them.
    assert.equal(await gitIn(remote, "show", "--name-only", "--format=", "feature", "--", "tests/__recordings__"), "tests/__recordings__/dev/e2e/shop.json\ntests/__recordings__/dev/steps/cart.json");
    assert.equal(await gitIn(own, "status", "--porcelain", "--", "tests"), "");
  } finally {
    await rm(own, { recursive: true, force: true });
  }
});

test("the steps a new test shares with an approved one become a steps function: both tests call it, what they recorded moves with the steps and no model plans one again, each test replays with no model call, the steps file is committed with its recording, and the next case of the run is shown the function and calls it", async () => {
  // A project of its own: what the test finds is what it made.
  const own = await shopProject();
  const at = (...path: string[]): string => join(own, ...path);
  const recordings = async (...path: string[]) => JSON.parse(await readFile(at("tests", "__recordings__", "dev", ...path), "utf8")) as Record<string, Record<string, { steps?: string; intent?: string; claim?: string; evidence?: string }>>;
  try {
    const plan = parsePlan(await readFile(at("tests", "plan.md"), "utf8"));
    for (const one of [plan.suites[0]!.cases[0]!, plan.suites[0]!.cases[2]!]) one.tags = ["@cart"];
    await writePlan(at("tests", "plan.md"), plan);
    const flow = [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")];
    models.script("write-tests", flow);
    models.script("review-tests", [approve]);
    const first = await runCli(["write", "--case", "shop-1"], own);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.doesNotMatch(first.stdout, /steps function/, "a project's first test shares its steps with none");
    const remote = await gitProject(own);
    // The second case of the run goes through the same two steps, and its writer has the function to call by then.
    const called = [{ kind: "goto", value: "/" }, { kind: "steps", value: "addToCart" }, { kind: "expectTitle", value: "Shop" }];
    models.script("write-tests", [...flow, decide("open_session", {}), decide("steps", { name: "addToCart" }), decide("close", {}), decide("write_test", { steps: called }), done("written")]);
    models.script("review-tests", [approve, approve]);
    models.script("name-steps", [{ name: "addToCart" }]);
    const from = models.calls.length;
    const r = await runCli(["write", "--case", "shop-3,shop-5", "--persist"], own);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\nshop-3: written tests\/dev\/e2e\/shop\.e2e\.ts \(10 model calls, [\d.]+ s\)\nshop-3: steps function addToCart \(tests\/steps\/cart\.ts\): the 2 steps shop-1 and shop-3 share, a call in each now\nshop-3: shop-1 and shop-3 replayed with no model call \(desktop\)\n {2}shop-5 round 1: writer 5 calls, session 0 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(3 steps, 1 recorded\); first run passed \(0 model calls\); reviewer approve — fine\nshop-5: written tests\/dev\/e2e\/shop\.e2e\.ts \(6 model calls, [\d.]+ s\)\nwritten 2, needs a human 0, failed 0; 17 model calls \(writer 12, sessions 3, first runs 0, reviewer 2\) in /);
    // The first walk's three calls and the name: neither test's steps were planned or verified again, and the second case's session replayed the function.
    assert.deepEqual([count("name-steps", from), count("executor", from), count("verifier", from)], [1, 2, 1]);
    assert.ok(models.lastPrompt("write-tests").includes('\ntests/steps/cart.ts › addToCart\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n'), "a writer made after the function is shown it");
    assert.match(models.lastPrompt("name-steps"), /^Steps:\n {2}await agent\.do\("click \\"Add to cart\\""\);\n {2}await agent\.assert\("the cart shows one item"\);\nThe tests that share them:\nshop-1: A guest adds a widget to the cart\nshop-3: A guest sees the cart after adding\nNames that are taken: none$/);
    assert.equal(await readFile(at("tests", "steps", "cart.ts"), "utf8"), '// Written by omniqa write and omniqa steps: steps that several tests share, each test calling them as agent.steps.<name>(); edit freely, the recordings live in __recordings__/.\n\nexport async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n');
    const source = await readFile(at("tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
    for (const title of ["shop-1: A guest adds a widget to the cart", "shop-3: A guest sees the cart after adding"]) assert.ok(source.includes(`\ntest(${JSON.stringify(title)}, { tag: ["@cart"] }, async ({ page, agent }) => {\n  await page.goto("/");\n  await agent.steps.addToCart();\n  await expect(page).toHaveTitle(/Shop/);\n});\n`), source);
    assert.ok(source.includes('\ntest("shop-5: A guest sees the shop title", async ({ page, agent }) => {\n  await page.goto("/");\n  await agent.steps.addToCart();\n  await expect(page).toHaveTitle(/Shop/);\n});\n'), source);
    const tests = await recordings("e2e", "shop.json");
    assert.deepEqual([tests["shop-1: A guest adds a widget to the cart"], tests["shop-3: A guest sees the cart after adding"]], [{ [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" } }, { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" } }]);
    const shared = (await recordings("steps", "cart.json")).addToCart ?? {};
    assert.deepEqual(Object.entries(shared).map(([key, entry]) => [key, entry.intent ?? entry.claim, entry.evidence]), [[stepKey(0, 'click "Add to cart"'), 'click "Add to cart"', undefined], [stepKey(1, "the cart shows one item"), "the cart shows one item", "Cart: 1 item"]]);
    assert.equal((await readState(own)).tests?.modelCalls, 27, "the name's call is counted with the case's");
    // One commit has all of it, and nothing of the tests is left outside it.
    assert.match(await gitIn(remote, "log", "-1", "--format=%B", "feature"), /^test: write 2 cases \(shop-3, shop-5\)\n\nwrite: 2 cases on staging[\s\S]*\nshop-3: steps function addToCart \(tests\/steps\/cart\.ts\): the 2 steps shop-1 and shop-3 share, a call in each now\n/);
    assert.equal(await gitIn(remote, "show", "--name-only", "--format=", "feature", "--", "tests"), "tests/__recordings__/dev/e2e/shop.json\ntests/__recordings__/dev/steps/cart.json\ntests/coverage.md\ntests/dev/e2e/shop.e2e.ts\ntests/plan.md\ntests/steps/cart.ts");
    assert.equal(await gitIn(own, "status", "--porcelain", "--", "tests"), "");
    // The three tests replay keyless, as any later run does.
    const calls = models.calls.length;
    const replay = await runCli(["test", "tests/dev/e2e/shop.e2e.ts"], own, { OPENAI_API_KEY: "invalid" });
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    assert.match(replay.stdout, /3 passed/);
    assert.equal(models.calls.length, calls);
  } finally {
    await rm(own, { recursive: true, force: true });
  }
});

test("a test the rule rewrote that does not replay with no model call: the new test is written with its own steps, and the older test, its recording and the steps folder are as they were", async () => {
  const own = await shopProject();
  const at = (...path: string[]): string => join(own, ...path);
  try {
    // The older test has a step of its own after the two it will share.
    const twice = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }, { kind: "assert", value: "the cart has 1 item" }];
    models.script("write-tests", [decide("open_session", {}), decide("do", { intent: 'click "Add to cart"' }), decide("assert", { claim: "the cart shows one item" }), decide("assert", { claim: "the cart has 1 item" }), decide("close", {}), decide("write_test", { steps: twice }), done("written")]);
    models.script("review-tests", [approve]);
    assert.equal((await runCli(["write", "--case", "shop-1"], own)).code, 0);
    // Its recording of that step no longer fits the product: a run of it asks a model there.
    const sidecar = at("tests", "__recordings__", "dev", "e2e", "shop.json");
    const stale = (await readFile(sidecar, "utf8")).replace(/("claim": "the cart has 1 item",\n\s*"evidence": )"Cart: 1 item"/, '$1"Cart: 9 items"');
    assert.match(stale, /"Cart: 9 items"/);
    await writeFile(sidecar, stale);
    const older = await readFile(at("tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
    models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")]);
    models.script("review-tests", [approve]);
    const from = models.calls.length;
    const r = await runCli(["write", "--case", "shop-3"], own);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\nshop-3: written tests\/dev\/e2e\/shop\.e2e\.ts \(10 model calls, [\d.]+ s\)\nshop-3: no steps function for the 2 steps shop-1 and shop-3 share: shop-1 did not replay with no model call on desktop \(its step "the cart has 1 item" would have asked a model\); each test stays as it was\nwritten 1, needs a human 0, failed 0; 11 model calls /);
    assert.equal(count("verifier", from), 1, "the run that was to prove the rewrite asked no model: it ended at the step that would have");
    const source = await readFile(at("tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
    assert.ok(source.startsWith(older), "the older test is as it was");
    assert.match(source, /\ntest\("shop-3: A guest sees the cart after adding", async \(\{ page, agent \}\) => \{\n {2}await page\.goto\("\/"\);\n {2}await agent\.do\("click \\"Add to cart\\""\);\n {2}await agent\.assert\("the cart shows one item"\);\n {2}await expect\(page\)\.toHaveTitle\(\/Shop\/\);\n\}\);\n$/);
    assert.deepEqual([existsSync(at("tests", "steps", "cart.ts")), existsSync(at("tests", "steps", "untagged.ts")), existsSync(at("tests", "__recordings__", "dev", "steps"))], [false, false, false]);
    const recording = JSON.parse(await readFile(sidecar, "utf8")) as Record<string, Record<string, { claim?: string; evidence?: string }>>;
    assert.deepEqual(Object.values(recording["shop-1: A guest adds a widget to the cart"] ?? {}).map((entry) => entry.evidence), [undefined, "Cart: 1 item", "Cart: 9 items"]);
    assert.deepEqual(Object.keys(recording["shop-3: A guest sees the cart after adding"] ?? {}), [stepKey(0, 'click "Add to cart"'), stepKey(1, "the cart shows one item")]);
    assert.equal(parsePlan(await readFile(at("tests", "plan.md"), "utf8")).suites[0]!.cases[2]!.status, "written");
  } finally {
    await rm(own, { recursive: true, force: true });
  }
});

test("a new test that shares the first steps of a steps function: the function is cut to them, the test that called it has the step cut off as a line of its own with what the function had recorded, and both replay with no model call", async () => {
  const own = await shopProject();
  const at = (...path: string[]): string => join(own, ...path);
  try {
    await mkdir(at("tests", "steps"), { recursive: true });
    await writeFile(at("tests", "steps", "cart.ts"), 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n  await agent.assert("the cart has 1 item");\n}\n');
    models.script("write-tests", [decide("open_session", {}), decide("steps", { name: "addToCart" }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "steps", value: "addToCart" }, { kind: "expectTitle", value: "Shop" }] }), done("written")]);
    models.script("review-tests", [approve]);
    assert.equal((await runCli(["write", "--case", "shop-1"], own)).code, 0);
    models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")]);
    models.script("review-tests", [approve]);
    const from = models.calls.length;
    const r = await runCli(["write", "--case", "shop-3"], own);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\nshop-3: steps function addToCart \(tests\/steps\/cart\.ts\): cut to the 2 steps shop-3 shares with it, a call there now; shop-1 has its other step as a line of its own\nshop-3: shop-1 and shop-3 replayed with no model call \(desktop\)\n/);
    assert.equal(count("name-steps", from), 0, "a function that is there keeps its name");
    assert.equal(await readFile(at("tests", "steps", "cart.ts"), "utf8"), 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n');
    const source = await readFile(at("tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
    assert.match(source, /\ntest\("shop-1: [^\n]*\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n {2}await agent\.assert\("the cart has 1 item"\);\n {2}await expect\(page\)\.toHaveTitle\(\/Shop\/\);\n\}\);\n/);
    assert.match(source, /\ntest\("shop-3: [^\n]*\n {2}await page\.goto\("\/"\);\n {2}await agent\.steps\.addToCart\(\);\n {2}await expect\(page\)\.toHaveTitle\(\/Shop\/\);\n\}\);\n/);
    const recording = JSON.parse(await readFile(at("tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8")) as Record<string, Record<string, { steps?: string; claim?: string; evidence?: string }>>;
    assert.deepEqual(Object.entries(recording["shop-1: A guest adds a widget to the cart"] ?? {}).map(([key, entry]) => [key, entry.steps ?? entry.evidence]), [[stepKey(0, "agent.steps.addToCart"), "addToCart"], [stepKey(1, "the cart has 1 item"), "Cart: 1 item"]]);
    const shared = JSON.parse(await readFile(at("tests", "__recordings__", "dev", "steps", "cart.json"), "utf8")) as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(shared.addToCart ?? {}), [stepKey(0, 'click "Add to cart"'), stepKey(1, "the cart shows one item")]);
    const calls = models.calls.length;
    const replay = await runCli(["test", "tests/dev/e2e/shop.e2e.ts"], own, { OPENAI_API_KEY: "invalid" });
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    assert.match(replay.stdout, /2 passed/);
    assert.equal(models.calls.length, calls);
  } finally {
    await rm(own, { recursive: true, force: true });
  }
});

test("a prod case on a read-only production is walked there, where the executor touches no button, and write_test refuses the step the session could not walk; a title that already exists in another test file is refused too", async () => {
  // shop-3 as a prod case for this test, on a production environment that explores and takes no change.
  const yaml = join(project, ".omniqa", "product.yaml");
  const [productYaml, planText, stateText] = [await readFile(yaml, "utf8"), await readFile(join(project, "tests", "plan.md"), "utf8"), await readFile(join(project, ".omniqa", "state.json"), "utf8")];
  await writeFile(yaml, productYaml.replace("tier: production, explore: false, mutations: false", "tier: production, replay: true, mutations: false"));
  const plan = await planOnDisk();
  plan.suites[0]!.cases[2]!.tiers = ["prod"];
  plan.suites[0]!.tiers = ["dev", "prod"];
  await writePlan(join(project, "tests", "plan.md"), plan);
  try {
    models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("gave up")]);
    const refused = await runCli(["write", "--case", "shop-3"], project);
    assert.equal(refused.code, 0, `a case its writer gave up on needs a human, and that fails no run: ${refused.stdout}${refused.stderr}`);
    assert.match(refused.stdout, /^write: 1 case on prod \(desktop\); budget 480 model calls\n/, "a prod case is walked on prod, never on dev");
    // The reason is the writer's own word and, beside it, the step the product did not take.
    const blocked = 'blocked at step 1 ("click \\"Add to cart\\"") on desktop: click "Add to cart" would change environment "prod", which is read-only (mutations: false in product.yaml)';
    assert.ok(refused.stdout.includes(`\nshop-3: needs a human: the writer finished without writing a test (done): gave up; its last failed step: ${blocked} (no test, `), refused.stdout);
    assert.match(refused.stdout, /\nwritten 0, needs a human 1, failed 0; /);
    // The writer's own answer about the case: the row leaves the planned ones, so a later omniqa write spends nothing on it until --case names it.
    const gaveUp = (await planOnDisk()).suites[0]!.cases[2]!;
    assert.deepEqual([gaveUp.status, gaveUp.file], ["needs-human", undefined]);
    const kept = (await readState(project)).tests?.cases?.["shop-3"];
    assert.deepEqual(kept, { status: "needs-human", reason: `the writer finished without writing a test (done): gave up; its last failed step: ${blocked}`, at: kept?.at });
    assert.doesNotMatch((await runCli(["write", "--dry-run"], project)).stdout, /\n {2}shop-3 /, "no run takes it up on its own");
    assert.match(String((await transcriptLines()).find((l) => l.tool === "do")!.error), /read-only/, "the executor presses no button where the environment takes no change");
    assert.match(String((await transcriptLines()).find((l) => l.tool === "write_test")!.error), /^write_test failed: refused: step 2 \("click \\"Add to cart\\""\) [^\n]*a case on the read-only production tier may only follow links and read|^write_test failed: refused: step 2 \("click \\"Add to cart\\""\) has no recorded actions: walk the flow in a session first so the actions are known to be read-only/);
    assert.equal(existsSync(join(project, "tests", "prod", "e2e", "shop.e2e.ts")), false, "nothing is written for it");
  } finally {
    await writeFile(yaml, productYaml);
    await writeFile(join(project, "tests", "plan.md"), planText);
    await writeFile(join(project, ".omniqa", "state.json"), stateText);
  }
  assert.equal((await planOnDisk()).suites[0]!.cases[2]!.status, "planned");
  models.script("write-tests", [decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }] }), done("dup")]);
  await writeGivingUp(["--case", "shop-4"]);
  assert.equal((await transcriptLines()).find((l) => l.tool === "write_test")!.error, 'write_test failed: refused: a test titled "A guest reads the footer" already exists in tests/other.e2e.ts; reuse it or skip the case');
  assert.doesNotMatch(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), /shop-4/);
});

test("a written case named again by --case whose writer ends without a test keeps its test and its row: the case failed, and nothing is taken from it", async () => {
  const file = join(project, "tests", "dev", "e2e", "shop.e2e.ts");
  const [source, stateText] = [await readFile(file, "utf8"), await readFile(join(project, ".omniqa", "state.json"), "utf8")];
  models.script("write-tests", [done("nothing to change")]);
  const r = await runCli(["write", "--case", "shop-1"], project);
  await writeFile(join(project, ".omniqa", "state.json"), stateText);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\nshop-1: failed: the writer finished without writing a test \(done\): nothing to change\nwritten 0, needs a human 0, failed 1; /);
  const row = (await planOnDisk()).suites[0]!.cases[0]!;
  assert.deepEqual([row.status, row.file], ["written", "tests/dev/e2e/shop.e2e.ts"]);
  assert.equal(await readFile(file, "utf8"), source);
});

test("a writer that sets done in the middle of its walk, its session open and no test written, is told so once and goes on with the walk; a done it repeats is its answer", async () => {
  const files = [join(project, "tests", "dev", "e2e", "shop.e2e.ts"), join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), join(project, "tests", "plan.md"), join(project, ".omniqa", "state.json")];
  const kept = await Promise.all(files.map((f) => readFile(f, "utf8")));
  try {
    // As a model answered in the middle of a wizard on a real product: done, and in the answer's place a request for its next turn. The case ended there, its round paid for.
    models.script("write-tests", [decide("open_session", {}), decide("do", { intent: 'click "Add to cart"' }), done("I need continue walking the remaining steps. Please provide the next tool turn."), decide("assert", { claim: "the cart shows one item" }), decide("close", {}), decide("write_test", { steps: STEPS }), done("written")]);
    models.script("review-tests", [approve]);
    const r = await runCli(["write", "--case", "shop-1"], project);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\n  shop-1 round 1: writer 7 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\nshop-1: written tests\/dev\/e2e\/shop\.e2e\.ts \(/);
    const said = "done was not taken: the session is still open and no test is written. Go on with the walk's next tool call; where the case cannot be written, close the session and set done with the reason";
    assert.deepEqual((await transcriptLines()).filter((l) => l.kind === "step").map((l) => l.error), [undefined, undefined, said, undefined, undefined, undefined, undefined]);
    // A writer that means it says done once more: its answer about the case, as it was before.
    models.script("write-tests", [decide("open_session", {}), done("the cart cannot be reached"), done("the cart cannot be reached")]);
    const gaveUp = await runCli(["write", "--case", "shop-1"], project);
    assert.equal(gaveUp.code, 1, gaveUp.stdout + gaveUp.stderr);
    assert.match(gaveUp.stdout, /\n  shop-1 round 1: writer 3 calls, session 0 calls, no test written: the writer finished without writing a test \(done\): the cart cannot be reached\nshop-1: failed: /);
  } finally {
    await Promise.all(files.map((f, i) => writeFile(f, kept[i] as string)));
  }
});

test("a walk's steps stay recorded for write_test until a later session records the same step: a writer that closes its walk and opens a session again, and writes the test there, or closes that one first, or tries another step in it, has the walked steps recorded, and close says so", async () => {
  const files = [join(project, "tests", "dev", "e2e", "shop.e2e.ts"), join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), join(project, "tests", "plan.md"), join(project, ".omniqa", "state.json")];
  const kept = await Promise.all(files.map((f) => readFile(f, "utf8")));
  const walked = '1. do "click \\"Add to cart\\""\n2. assert "the cart shows one item"';
  const earlier = `recorded by the sessions before it, and kept for the steps write_test has in their words:\n${walked}`;
  try {
    // As a writer did at the end of its round's calls on a real product: the walk closed, a session opened once more and the test written with nothing walked in it, or with one step tried again. The walk's steps were not recorded, and the first run asked a model at every one of them.
    for (const [again, closed] of [
      [[decide("open_session", {})], undefined],
      [[decide("open_session", {}), decide("close", {})], `session closed; recorded steps:\nnone\n${earlier}`],
      [[decide("open_session", {}), decide("do", { intent: 'click "About"' }), decide("close", {})], `session closed; recorded steps:\n1. do "click \\"About\\""\n${earlier}`],
    ] as const) {
      models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), ...again, decide("write_test", { steps: STEPS }), done("written")]);
      models.script("review-tests", [approve]);
      const r = await runCli(["write", "--case", "shop-1"], project);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /\(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\nshop-1: written tests\/dev\/e2e\/shop\.e2e\.ts \(/);
      const said = (await transcriptLines()).filter((l) => l.tool === "close").map((l) => String(l.result));
      assert.deepEqual(said, [`session closed; recorded steps:\n${walked}`, ...(closed === undefined ? [] : [closed])]);
    }
  } finally {
    await Promise.all(files.map((f, i) => writeFile(f, kept[i] as string)));
  }
});

test("a walked step keeps its recording where the test has it at another place than the walk: after a step the test leaves out (an assert the walk tried in other words first), and after a step only a later session walked", async () => {
  const files = [join(project, "tests", "dev", "e2e", "shop.e2e.ts"), join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), join(project, "tests", "plan.md"), join(project, ".omniqa", "state.json")];
  const kept = await Promise.all(files.map((f) => readFile(f, "utf8")));
  const [add, cart, first, stock] = ['click "Add to cart"', "the cart shows one item", "the cart has one item in it", "the page says how many items are in stock"];
  try {
    // As on a real product: the writer asserted, asserted again in other words (the first had recorded nothing) and wrote the test with the second alone. Every step from there on stood one place earlier in the test than in the walk, so none of them was recorded and the first run asked a model at each.
    models.script("write-tests", [decide("open_session", {}), decide("do", { intent: add }), decide("assert", { claim: first }), decide("assert", { claim: cart }), decide("close", {}), decide("write_test", { steps: STEPS }), done("written")]);
    models.script("review-tests", [approve]);
    const left = await runCli(["write", "--case", "shop-1"], project);
    assert.equal(left.code, 0, left.stdout + left.stderr);
    assert.match(left.stdout, /\(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\nshop-1: written tests\/dev\/e2e\/shop\.e2e\.ts \(/);
    await Promise.all(files.map((f, i) => writeFile(f, kept[i] as string)));

    // And in a later round of that case: the writer walked only the step it added and left the rest to the walk before. That step stood first, so the walk's steps stood one place later in the test.
    const walked = `1. do ${JSON.stringify(add)}\n2. assert ${JSON.stringify(cart)}`;
    models.script("write-tests", [...SESSION(add, cart), decide("open_session", {}), decide("assert", { claim: stock }), decide("close", {}), decide("write_test", { steps: [STEPS[0], { kind: "assert", value: stock }, ...STEPS.slice(1)] }), done("written")]);
    models.script("review-tests", [approve]);
    const more = await runCli(["write", "--case", "shop-1"], project);
    assert.equal(more.code, 0, more.stdout + more.stderr);
    assert.match(more.stdout, /\(5 steps, 3 recorded\); first run passed \(0 model calls\); reviewer approve — fine\nshop-1: written tests\/dev\/e2e\/shop\.e2e\.ts \(/);
    const said = (await transcriptLines()).filter((l) => l.tool === "close").map((l) => String(l.result));
    assert.deepEqual(said, [`session closed; recorded steps:\n${walked}`, `session closed; recorded steps:\n1. assert ${JSON.stringify(stock)}\nrecorded by the sessions before it, and kept for the steps write_test has in their words:\n${walked}`]);
  } finally {
    await Promise.all(files.map((f, i) => writeFile(f, kept[i] as string)));
  }
});

test("three revise verdicts leave the test as a test.fixme with the last feedback and mark the case needs-human, and the coverage says that feedback as why", async () => {
  const steps = [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }];
  models.script("write-tests", [decide("write_test", { steps }), done("w1"), decide("write_test", { steps }), done("w2"), decide("write_test", { steps }), done("w3")]);
  models.script("review-tests", [{ verdict: "revise", feedback: "r1", evidence: "e" }, { verdict: "revise", feedback: "r2", evidence: "e" }, { verdict: "revise", feedback: "prove the title with an assert", evidence: "e" }]);
  const r = await runCli(["write", "--case", "shop-5"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\nshop-5: needs a human: prove the title with an assert \(tests\/dev\/e2e\/shop\.e2e\.ts, 9 model calls, [\d.]+ s\)\nwritten 0, needs a human 1, failed 0; /);
  assert.match(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), /\n\/\/ needs a human: prove the title with an assert\ntest\.fixme\("shop-5: A guest sees the shop title", async \(\{ page \}\) => \{\n  await page\.goto\("\/"\);\n  await expect\(page\)\.toHaveTitle\(\/Shop\/\);\n\}\);\n/);
  const row = (await planOnDisk()).suites[0]!.cases[4]!;
  assert.deepEqual([row.status, row.file], ["needs-human", "tests/dev/e2e/shop.e2e.ts"]);
  assert.match(await readFile(join(project, "tests", "coverage.md"), "utf8"), /\n\s*- ✗ `shop-5` A guest sees the shop title — needs a human · P2 · dev · [^\n]* · why: prove the title with an assert\n/);
  assert.match(r.stdout, /\nwritten 0, needs a human 1, failed 0; [^\n]+\n1 needs a human: omniqa chat explains them \(the reasons are in omniqa status, the whole run in \.omniqa\/runs\/[^\n]+-write\.jsonl\)\ncoverage: /, "the summary points at the chat when a case needs a human or failed");
  const state = (await readState(project)).tests;
  assert.deepEqual([state?.written, state?.needsHuman], [2, 1]);
  assert.deepEqual(state?.cases?.["shop-5"], { status: "needs-human", file: "tests/dev/e2e/shop.e2e.ts", reason: "prove the title with an assert", at: state?.cases?.["shop-5"]?.at });
  const fixme = await runCli(["test", "--grep", "shop-5", "tests/dev/e2e/shop.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(fixme.code, 0, fixme.stdout + fixme.stderr);
  assert.match(fixme.stdout, /1 skipped/);
});

test("a needsHuman verdict in round 1 ends the case after one round: test.fixme with the feedback, the plan row needs-human and state.json counted, as three revise rounds leave them", async () => {
  // The case is this test's alone: the plan, the test file, its recording and the state go back to what they were, so the later tests see the project unchanged.
  const shared = ["tests/plan.md", "tests/dev/e2e/shop.e2e.ts", "tests/__recordings__/dev/e2e/shop.json", ".omniqa/state.json"].map((f) => join(project, f));
  const kept = await Promise.all(shared.map((f) => readFile(f, "utf8")));
  try {
    const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest sees the shop title without console errors", tiers: ["dev"], priority: "P2" }]);
    await writePlan(join(project, "tests", "plan.md"), next);
    const id = added[0]!.id;
    const before = (await readState(project)).tests;
    const feedback = "the title promises no console errors, which no test step can prove: retitle the case to what the page shows, or add the check by hand";
    models.script("write-tests", [decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }] }), done("w1")]);
    models.script("review-tests", [{ verdict: "revise", feedback, evidence: "expectTitle Shop", needsHuman: true }]);
    const r = await runCli(["write", "--case", id], project);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`\\n  ${id} round 1: writer 2 calls, session 0 calls → tests/dev/e2e/shop\\.e2e\\.ts \\(2 steps, 0 recorded\\); first run passed \\(0 model calls\\); reviewer needs a human — ${feedback}\\n${id}: needs a human: ${feedback} \\(tests/dev/e2e/shop\\.e2e\\.ts, 3 model calls, [\\d.]+ s\\)\\nwritten 0, needs a human 1, failed 0; 3 model calls \\(writer 2, sessions 0, first runs 0, reviewer 1\\)`));
    assert.match(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), new RegExp(`\\n// needs a human: ${feedback}\\ntest\\.fixme\\("${id}: A guest sees the shop title without console errors", async \\(\\{ page \\}\\) => \\{\\n  await page\\.goto\\("/"\\);\\n  await expect\\(page\\)\\.toHaveTitle\\(/Shop/\\);\\n\\}\\);\\n`));
    const row = (await planOnDisk()).suites[0]!.cases.find((x) => x.id === id)!;
    assert.deepEqual([row.status, row.file], ["needs-human", "tests/dev/e2e/shop.e2e.ts"]);
    const after = (await readState(project)).tests;
    assert.deepEqual([after?.written, after?.needsHuman], [before?.written ?? 0, (before?.needsHuman ?? 0) + 1]);
  } finally {
    await Promise.all(shared.map((f, i) => writeFile(f, kept[i]!)));
  }
});

test("a case its owner accepted in tests/accepted-cases.yaml is left out by omniqa write: no test and no model call, the draft of an earlier attempt goes and its row is skipped", async () => {
  // The case is this test's alone: what it touches goes back to what it was, so the later tests see the project unchanged.
  const shared = ["tests/plan.md", "tests/dev/e2e/shop.e2e.ts", ".omniqa/state.json"].map((f) => join(project, f));
  const kept = await Promise.all(shared.map((f) => readFile(f, "utf8")));
  const acceptedFile = join(project, "tests", "accepted-cases.yaml");
  try {
    const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest sees no console error", tiers: ["dev"], priority: "P2" }]);
    await writePlan(join(project, "tests", "plan.md"), next);
    const id = added[0]!.id;
    // An earlier attempt left its draft in the suite's file.
    await writeFile(shared[1]!, `${kept[1]}\n// needs a human: no step can prove it\ntest.fixme("${id}: A guest sees no console error", async ({ page }) => {\n  await page.goto("/");\n});\n`);
    await writeFile(acceptedFile, `# taken as they are\n${id}: The console is noisy by design.\n`);
    const calls = models.calls.length;
    const r = await runCli(["write", "--case", id], project);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`^${id}: accepted as it is \\(tests/accepted-cases\\.yaml: The console is noisy by design\\.\\): no test is written$`, "m"));
    assert.match(r.stdout, /\nwritten 0, needs a human 0, failed 0, skipped 1; 0 model calls /);
    assert.equal(models.calls.length, calls, "no model is asked");
    assert.equal((await planOnDisk()).suites[0]!.cases.find((x) => x.id === id)!.status, "skipped");
    assert.equal(await readFile(shared[1]!, "utf8"), kept[1], "the draft left the file, and nothing else did");
  } finally {
    await rm(acceptedFile, { force: true });
    await Promise.all(shared.map((f, i) => writeFile(f, kept[i]!)));
  }
});

test("the budget stops the writer cleanly and --dry-run lists the cases without a model call", async () => {
  models.script("write-tests", [decide("list_tests", {}), decide("read_scheme", {}), decide("read_endpoints", {}), decide("search_knowledge", { query: "about" }), decide("read_test", { path: "tests/dev/e2e/shop.e2e.ts" }), done("never")]);
  const from = models.calls.length;
  const stopped = await runCli(["write", "--case", "shop-6", "--budget", "3"], project);
  assert.equal(stopped.code, 1, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout, /^write: 1 case on staging \(desktop\); budget 3 model calls\nshop-6: stopped\nwritten 0, needs a human 0, failed 0, stopped at shop-6; 3 model calls \(writer 3, sessions 0, first runs 0, reviewer 0\) in [\d.]+ s; tokens 300 in \(270 read from cache\), 30 out\ncoverage: wrote tests\/coverage\.md [^\n]+\nomniqa write: stopped: model call budget of 3 reached \(used 3\); raise it with --budget\n$/);
  assert.equal(models.calls.length - from, 3);
  assert.equal((await planOnDisk()).suites[0]!.cases[5]!.status, "planned");
  const dry = await runCli(["write", "--dry-run"], project);
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.equal(dry.stdout, "write: 3 cases on staging (desktop); budget 1440 model calls\n  shop-3 P1 dev e2e → tests/dev/e2e/shop.e2e.ts: A guest sees the cart after adding\n  shop-4 P1 dev e2e → tests/dev/e2e/shop.e2e.ts: A guest reads the footer\n  shop-6 P2 dev e2e → tests/dev/e2e/shop.e2e.ts: A guest opens about\ndry run: nothing written\n");
  assert.equal(models.calls.length - from, 3);
  assert.match((await runCli(["write", "--help"], project)).stdout, /^omniqa write \[--suite <slug>\] \[--case <id>\] \[--priority P0\|P1\|P2\] \[--tier dev\|prod\] \[--type e2e\|api\] \[--env <name>\] \[--project <name>\] \[--budget N\] \[--persist\|--no-persist\] \[--dry-run\]\n/);
  const offProd = await runCli(["write", "--env", "prod"], project);
  assert.equal(offProd.code, 1);
  assert.match(offProd.stderr, /^omniqa write: explore is off for "prod": the writer walks and first-runs a case there; take explore: false out of it in \.omniqa\/product\.yaml\n$/);
  assert.match((await runCli(["--help"])).stdout, /\n  write\s+/);
});

test("a row that names two tiers, as a plan from before a case ran on one may, is not written: the writer says which row and what to do", async () => {
  const before = await readFile(join(project, "tests", "plan.md"), "utf8");
  const plan = await planOnDisk();
  plan.suites[0]!.cases.push({ id: "shop-90", status: "planned", ...pc("A guest opens the terms on both tiers", "P2", ["dev", "prod"]) });
  await writePlan(join(project, "tests", "plan.md"), plan);
  try {
    const r = await runCli(["write", "--dry-run", "--case", "shop-90"], project);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.stderr, "omniqa write: shop-90 names two tiers (dev, prod) and a case runs on one: give it one in tests/plan.md, and the other tier a case of its own (omniqa plan add)\n");
  } finally {
    await writeFile(join(project, "tests", "plan.md"), before);
  }
});

// ---- API tests: the api fixture, accountFields, _auth.ts, write_api_test ----

const ENDPOINTS = `# API endpoints\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n## /api\n\n- \`GET /api/items\` — pages: /; guest: 200 ×3; free: 200 ×2; auth: cookie\n- \`GET /api/me\` — pages: /; guest: 401 ×3; free: 200 ×2; auth: cookie\n- \`POST /api/cart\` — pages: /; free: 201 ×1; auth: cookie\n`;
const AUTH_MD = "# Auth flow\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n## Login as free\n\nThe password field was gone after the submit: the login succeeded.\n\n1. POST /login → 200 (json, 11 bytes) (sets a cookie)\n\n- cookies after login: user\n";
const FORMS_MD = "# Forms\n\n| page | as | form | fields | submit | submit observed |\n|---|---|---|---|---|---|\n| /login | guest | form 1 (post /login) | text \"Email\", password \"Password\" | Log in | POST /login → 302 → / |\n";
const apiCase = (title: string, tiers: ("dev" | "prod")[], mutating = false, preconditions = "") => ({ title, type: "api" as const, priority: "P1" as const, tiers, mutating, preconditions, knowledge: ["api/endpoints.md › /api"], routes: [] });
const AUTH_SPEC = { method: "POST", path: "/login", body: "json", fields: { email: "email", password: "password" }, sessionCookie: "user" };

test("the api fixture requests the environment's url and accountFields resolves a product.yaml account and one of .omniqa/test-accounts.yaml; .api.ts files run through omniqa test and show in status", async () => {
  await mkdir(join(project, "tests", "api"), { recursive: true });
  await writeFile(join(project, "tests", "api", "hand.api.ts"), 'import { test, expect, accountFields } from "omniqa/test";\n\ntest("hand: items", async ({ api }) => {\n  const r = await api.get("/api/items");\n  expect(r.status()).toBe(200);\n  expect(accountFields("free").email).toBe("a@b.test");\n});\n');
  const calls = models.calls.length;
  // An account of .omniqa/test-accounts.yaml reaches the test process as product.yaml's do. The file and its test are taken away again: the tests below run this project without them.
  const filed = join(project, "tests", "api", "filed.api.ts");
  await writeFile(filed, 'import { test, expect, accountFields } from "omniqa/test";\n\ntest("filed: an account of the file", async () => {\n  expect(accountFields("filed").email).toBe("f@b.test");\n});\n');
  await writeFile(join(project, ACCOUNTS_FILE), "filed: { email: $OMNIQA_FILED_EMAIL }\n");
  const both = await runCli(["test", "tests/api/hand.api.ts", "tests/api/filed.api.ts"], project, { OPENAI_API_KEY: "invalid", OMNIQA_FILED_EMAIL: "f@b.test" }).finally(() => Promise.all([rm(filed), rm(join(project, ACCOUNTS_FILE))]));
  assert.equal(both.code, 0, both.stdout + both.stderr);
  assert.match(both.stdout, /2 passed/);
  const r = await runCli(["test", "tests/api/hand.api.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 passed/);
  assert.equal(models.calls.length, calls);
  assert.match((await runCli(["status"], project)).stdout, /\n    hand\.api\.ts: 1 test, 0 recorded steps\n      - hand: items\n/);
});

test("the api fixture in page mode issues requests through a page that opened the environment first, so a host that serves browsers only answers; production tiers default to it", async () => {
  const productYaml = await readFile(join(project, ".omniqa", "product.yaml"), "utf8");
  await writeFile(join(project, ".omniqa", "product.yaml"), productYaml.replace("accounts:", `  pagey: { url: ${site.url}, explore: true, api: { mode: page } }\naccounts:`));
  await mkdir(join(project, "tests", "api"), { recursive: true });
  await writeFile(join(project, "tests", "api", "secret.api.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("secret: browsers only", async ({ api }) => {\n  const r = await api.get("/api/secret");\n  expect(r.status()).toBe(200);\n});\n');
  const calls = models.calls.length;
  const requestMode = await runCli(["test", "tests/api/secret.api.ts", "--env", "staging"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(requestMode.code, 1, "request mode never loaded the page, so the host refuses it");
  assert.match(requestMode.stdout, /Expected: 200[\s\S]*Received: 403/);
  const page = await runCli(["test", "tests/api/secret.api.ts", "--env", "pagey"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(page.code, 0, page.stdout + page.stderr);
  assert.match(page.stdout, /1 passed/);
  const prod = await runCli(["test", "tests/api/secret.api.ts", "--env", "prod"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(prod.code, 0, `the production tier defaults to page mode: ${prod.stdout}${prod.stderr}`);
  assert.equal(models.calls.length, calls, "no model call in any mode");
  assert.equal((await captureApi(site.url, { method: "GET", path: "/api/secret" })).status, 403);
  assert.deepEqual((await captureApi(site.url, { method: "GET", path: "/api/secret" }, undefined, { mode: "page" })).status, 200, "captureApi follows the environment's mode");
  assert.match((await runCli(["test", "tests/api/secret.api.ts", "--env", "staging"], project, { OPENAI_API_KEY: "invalid" })).stdout, /Received: 403/, "request mode sends no Origin header");
  await writeFile(join(project, ".omniqa", "product.yaml"), productYaml);
  await rm(join(project, "tests", "api", "secret.api.ts"));
});

test("an api case: write_api_test defaults the status from api/endpoints.md, captures the content type and the keys on the first run, and the test replays keyless; an account case generates and reviews tests/dev/api/_auth.ts first", async () => {
  await mkdir(join(project, ".omniqa", "knowledge", "api"), { recursive: true });
  await writeFile(join(project, ".omniqa", "knowledge", "api", "endpoints.md"), ENDPOINTS);
  await writeFile(join(project, ".omniqa", "knowledge", "api", "auth.md"), AUTH_MD);
  await writeFile(join(project, ".omniqa", "knowledge", "crawl", "forms.md"), FORMS_MD);
  const plan = await planOnDisk();
  plan.suites.push({ slug: "shop-api", title: "Shop API", tiers: ["dev", "prod"], cases: [
    { id: "shop-api-1", status: "planned", ...apiCase("GET /api/items lists the items", ["dev"]) },
    { id: "shop-api-2", status: "planned", ...apiCase("A member GET /api/me gets their profile", ["dev"], false, "account free (member)") },
    { id: "shop-api-3", status: "planned", ...apiCase("A member POST /api/cart adds an item", ["dev"], true, "account free (member)") },
    { id: "shop-api-4", status: "planned", ...apiCase("A guest POST /api/cart is refused on production", ["dev"]) },
  ] });
  await writePlan(join(project, "tests", "plan.md"), plan);
  models.script("write-tests", [decide("read_endpoints", { prefix: "/api" }), decide("write_api_test", { method: "GET", path: "/api/items", actor: "guest" }), done("items")]);
  models.script("review-tests", [approve]);
  const from = models.calls.length;
  const r = await runCli(["write", "--case", "shop-api-1"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  shop-api-1 round 1: writer 3 calls, session 0 calls → tests\/dev\/api\/shop-api\.api\.ts \(GET \/api\/items as guest: 200 application\/json, keys items, total\); first run passed \(0 model calls\); reviewer approve — fine\nshop-api-1: written tests\/dev\/api\/shop-api\.api\.ts \(4 model calls, [\d.]+ s\)\n/);
  assert.equal(models.calls.length - from, 4);
  const source = await readFile(join(project, "tests", "dev", "api", "shop-api.api.ts"), "utf8");
  assert.match(source, /^\/\/ Written by omniqa write from tests\/plan\.md and api\/endpoints\.md; deterministic request tests, edit freely\.\nimport \{ test, expect \} from "omniqa\/test";\n\ntest\("shop-api-1: GET \/api\/items lists the items", async \(\{ api \}\) => \{\n  const response = await api\.get\("\/api\/items"\);\n  expect\(response\.status\(\)\)\.toBe\(200\);\n  expect\(response\.headers\(\)\["content-type"\]\)\.toMatch\(\/application\\\/json\/\);\n  expect\(Object\.keys\(await response\.json\(\)\)\.toSorted\(\)\)\.toEqual\(\["items", "total"\]\);\n\}\);\n$/);
  assert.doesNotMatch(source, /Widget/, "no response body in the test");
  assert.match(String((await transcriptLines()).find((l) => l.tool === "write_api_test")!.result), /^test written: tests\/dev\/api\/shop-api\.api\.ts \(GET \/api\/items as guest: 200 application\/json, keys items, total\)$/);
  assert.match(models.lastPrompt("review-tests"), /\nObserved on staging: GET \/api\/items as guest → 200 application\/json; keys: items, total\nFirst run on staging \(desktop\): passed/);
  assert.equal((await planOnDisk()).suites[1]!.cases[0]!.status, "written");
  models.script("write-tests", [decide("read_knowledge", { path: "api/auth.md" }), decide("write_auth", AUTH_SPEC), decide("write_api_test", { method: "GET", path: "/api/me", actor: "free" }), done("me")]);
  models.script("review-tests", [approve]);
  const me = await runCli(["write", "--case", "shop-api-2"], project);
  assert.equal(me.code, 0, me.stdout + me.stderr);
  assert.match(me.stdout, /\n  shop-api-2 round 1: writer 4 calls, session 0 calls → tests\/dev\/api\/shop-api\.api\.ts \(GET \/api\/me as free: 200 application\/json, keys email, plan\); first run passed \(0 model calls\); reviewer approve — fine\n/);
  const lines = await transcriptLines();
  assert.equal(lines.find((l) => l.tool === "write_auth")!.result, "auth written: tests/dev/api/_auth.ts (POST /login as free: signed in, cookies user, visited)");
  const auth = await readFile(join(project, "tests", "dev", "api", "_auth.ts"), "utf8");
  assert.match(auth, /^\/\/ omniqa login: \{"method":"POST","path":"\/login","body":"json","fields":\{"email":"email","password":"password"\},"sessionCookie":"user"\}\n/);
  assert.doesNotMatch(auth, /a@b\.test|hunter|pw"/, "no account value in the helper");
  assert.match(models.lastPrompt("review-tests"), /\nAuth helper written this round \(tests\/dev\/api\/_auth\.ts\): POST \/login as free: signed in, cookies user, visited\n\/\/ omniqa login: /);
  const two = await readFile(join(project, "tests", "dev", "api", "shop-api.api.ts"), "utf8");
  assert.match(two, /import \{ test, expect \} from "omniqa\/test";\nimport \{ apiLogIn \} from "\.\/_auth\.ts";\n/);
  assert.match(two, /test\("shop-api-2: A member GET \/api\/me gets their profile", async \(\{ api \}\) => \{\n  await apiLogIn\(api, "free"\);\n  const response = await api\.get\("\/api\/me"\);\n  expect\(response\.status\(\)\)\.toBe\(200\);\n[^\n]*\n  expect\(Object\.keys\(await response\.json\(\)\)\.toSorted\(\)\)\.toEqual\(\["email", "plan"\]\);\n\}\);\n/);
  const calls = models.calls.length;
  const replay = await runCli(["test", "tests/dev/api", "tests/api"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /3 passed/);
  assert.equal(models.calls.length, calls, "api tests never call a model");
});

/** The one case of a project planned without API tests: a guest on the shop's home page. */
const GUEST = { title: "A guest sees the shop", type: "e2e" as const, priority: "P0" as const, tier: "dev", tags: ["@shop"], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] };
const APPROVED_AT = "2026-11-20T00:00:00.000Z";

/** A project of its own whose onboarding is done, planned without API tests: `cases` written (GUEST alone by default) in suite shop, the plan approved, the endpoint map in its knowledge. */
async function plannedWithoutApi(cases: (typeof GUEST)[] = [GUEST]): Promise<string> {
  const own = await fakeProject(site.url, models);
  await mkdir(join(own, ".omniqa", "knowledge", "api"), { recursive: true });
  await mkdir(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(own, ".omniqa", "knowledge", "api", "endpoints.md"), ENDPOINTS);
  await writeFile(join(own, ".omniqa", "knowledge", "crawl", "home.md"), "# Home\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n## Page\n\nThe shop's home page.\n");
  const first = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases }] }, { product: "Shop", date: "2026-11-26" });
  for (const one of first.suites[0]!.cases) one.status = "written";
  await writePlan(join(own, "tests", "plan.md"), first);
  await recordPlan(own, { verdict: "approve", rounds: 1, approvedAt: APPROVED_AT, accounts: [] });
  await recordOnboarding(own, "done");
  return own;
}

test("omniqa write finishes the setup omniqa init stopped in: at stage tests, a run that leaves no planned case, with nothing failed and nothing stopped, records the setup as done and says so; a case left planned, or one that failed, leaves the stage where it was", async () => {
  const own = await plannedWithoutApi([GUEST, { ...GUEST, title: "A guest sees the shop title", priority: "P1" }]);
  const file = join(own, "tests", "plan.md");
  const plan = parsePlan(await readFile(file, "utf8"));
  for (const row of plan.suites[0]!.cases) row.status = "planned";
  await writePlan(file, plan);
  // Where omniqa init stands after a case failed in its tests stage, or its budget stopped it: its own line names omniqa write for the rest.
  await recordOnboarding(own, "tests");
  const stage = async () => (await readState(own)).onboarding?.stage;
  const written = [decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }] }), done("w")];
  const SAID = /\nsetup: finished \(omniqa init stood at its tests stage, and no case is left planned\)\n/;
  models.script("write-tests", written);
  const one = await runCli(["write", "--case", "shop-1"], own);
  assert.deepEqual([one.code, await stage()], [0, "tests"], `the other case is still planned: ${one.stdout}${one.stderr}`);
  assert.doesNotMatch(one.stdout, SAID);
  // The unscripted writer is a model that fails: the case failed and stays planned.
  const failed = await runCli(["write"], own);
  assert.deepEqual([failed.code, await stage()], [1, "tests"], failed.stdout + failed.stderr);
  models.script("write-tests", written);
  const rest = await runCli(["write"], own);
  assert.deepEqual([rest.code, await stage()], [0, "done"], rest.stdout + rest.stderr);
  assert.match(rest.stdout, SAID);
  // A finished setup is said once: a later run has nothing to finish.
  const again = await runCli(["write"], own);
  assert.deepEqual([again.code, await stage()], [0, "done"], again.stdout + again.stderr);
  assert.doesNotMatch(again.stdout, SAID);
  // An earlier stage is not this command's to end: a project whose knowledge is not built stays where it is.
  await recordOnboarding(own, "knowledge");
  assert.deepEqual([(await runCli(["write"], own)).code, await stage()], [0, "knowledge"]);
});

const SCOPE_LINE = /\n {2}scope: \{ e2e: true, api: true \},\n/;
const TO_DO = "\n  To do\n    1  commit and push what changed (git status shows it)\n\n";
/** Every file under .github/workflows, by name. */
const workflows = async (dir: string): Promise<Record<string, string>> => {
  const at = join(dir, ".github", "workflows");
  return Object.fromEntries(await Promise.all((await readdir(at)).toSorted().map(async (name) => [name, await readFile(join(at, name), "utf8")] as const)));
};
const casesOn = async (dir: string): Promise<string[][]> => parsePlan(await readFile(join(dir, "tests", "plan.md"), "utf8")).suites.flatMap((suite) => suite.cases).map((one) => [one.id, one.type, one.status]);
const WITH_API = decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [GUEST] }, { slug: "shop-api", title: "Shop API", cases: [drafted(apiCase("GET /api/items lists the items", ["dev"]), ["@shop"])] }] });

test("omniqa add api on a finished project planned without API tests: the scope line, one planner round with the feedback that adds the api cases and keeps the others, what the round did, the approval, the api tests written, the api job in the tier's CI file; stopped at the approval it ends as any run does and goes on from there, and a third run has nothing to do", async () => {
  const own = await plannedWithoutApi();
  const ci = await workflows(own);
  assert.ok(Object.keys(ci).length > 0, "the fixture has CI files");
  const env = { OPENAI_API_KEY: "fake" };

  // The round, and an approval that is not given: the plan is a draft, nothing is written.
  models.script("planner", [WITH_API, done("w")]);
  models.script("review-plan", [approve]);
  const stopped = await runCliWith(["add", "api"], own, [], env);
  assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr);
  assert.match(await readFile(join(own, "omniqa.config.ts"), "utf8"), SCOPE_LINE);
  assert.match(models.lastPrompt("planner"), /Feedback on your previous plan: API tests were added to the scope: plan the api cases the endpoint map allows, and keep every case of the plan as it is\n/);
  assert.deepEqual(await casesOn(own), [["shop-1", "e2e", "written"], ["shop-api-1", "api", "planned"]], "the case that was there keeps its id and its status");
  // The round under the plan stage's header, said to be on top of the plan, not the user's feedback; what it did, before the approval.
  assert.match(stopped.stdout, /\n {2}Changed\n {4}omniqa\.config\.ts +scope: api: true\n {4}\.github\/workflows\/omniqa-dev\.yml {2}an api job\n\nStage 1\/5 {2}Plan\n─+\n\n {2}Planning {2}planner: fake \(writer\) · reviewer: fake · 1 round on top of the plan as it stands\n {4}round 1 {2}/);
  assert.match(stopped.stdout, /\n {4}reviewer [^\n]*\nomniqa add: the round planned 1 api case; every other case is as it was\n\nStage 2\/5 {2}Approval\n/);
  // A draft sends the user back to this command, never to omniqa plan --approve, which would plan anew before it approves; the run ends as any run does.
  assert.ok(stopped.stdout.endsWith(`  Plan left as a draft in tests/plan.md.\nomniqa add api asks for the approval again, then writes the api cases.\n${TO_DO}`), stopped.stdout);
  assert.doesNotMatch(stopped.stdout, /omniqa plan --approve|omniqa write --type api/);
  assert.equal((await readState(own)).onboarding?.stage, "done");

  // Again: no second round (the plan has its api case), the approval, the test.
  const rounds = models.calls.length;
  models.script("write-tests", [decide("read_endpoints", { prefix: "/api" }), decide("write_api_test", { method: "GET", path: "/api/items", actor: "guest" }), done("items")]);
  models.script("review-tests", [approve]);
  const r = await runCliWith(["add", "api"], own, ["y"], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^ {2}Planning {2}|^ {4}round 1 {2}/m, "no planner round: its heading and its row, not the writer's round");
  assert.ok(r.stdout.startsWith("\nStage 2/5  Approval\n"), r.stdout);
  assert.doesNotMatch(r.stdout, /Stage 1\/5/, "no round, so no plan stage's header");
  assert.match(r.stdout, /Plan approved: tests\/plan\.md is the suite's index\.\nomniqa write --type api\n/);
  assert.match(r.stdout, /\n {2}shop-api-1: written tests\/dev\/api\/shop-api\.api\.ts \(/);
  assert.equal(models.calls.length - rounds, 4, "the writer's three calls and the reviewer's one");
  assert.deepEqual((await casesOn(own)).map(([, , status]) => status), ["written", "written"]);
  // The tier's workflow has its api job beside the e2e job, written with the scope by the first run; no other CI file is touched.
  const now = await workflows(own);
  assert.deepEqual(Object.keys(now), Object.keys(ci));
  for (const [name, text] of Object.entries(now)) {
    if (name !== "omniqa-dev.yml") assert.equal(text, ci[name], name);
    else assert.match(text, /\n {6}- run: omniqa test dev e2e --group "\$OMNIQA_GROUP" --pass-with-no-tests\n[\s\S]*\n {2}api:\n[\s\S]*\n {6}- run: omniqa test dev api --pass-with-no-tests\n/, "the e2e job, then the api job");
  }
  assert.equal(((await readState(own)).onboarding?.answers as { api?: boolean } | undefined)?.api, true);

  const again = await runCliWith(["add", "api"], own, [], env);
  assert.deepEqual([again.code, again.stdout], [0, "omniqa add: nothing to do: api is set up\n"], again.stderr);
});

test("omniqa add api without the model keys sets the scope and stops before the round, and the next run goes on from there; a round that fails, before write_plan or after it, leaves the plan file and its state as they were, approval included, and the next run asks the planner again", async () => {
  const own = await plannedWithoutApi();
  await writeFile(join(own, ".env"), "");
  const calls = models.calls.length;
  const keyless = await runCliWith(["add", "api"], own, [], { OPENAI_API_KEY: "" });
  assert.equal(keyless.code, 1, keyless.stdout + keyless.stderr);
  assert.equal(keyless.stderr, "omniqa add: the planner's round needs OPENAI_API_KEY in .env (the writer and reviewer models); set it and run omniqa add api again\n");
  // The plan stage's lines for a missing key, what it is and where it goes, without the Enter this command does not wait for.
  assert.ok(keyless.stdout.endsWith(`\n  Changed\n    omniqa.config.ts                  scope: api: true\n    .github/workflows/omniqa-dev.yml  an api job\n\n  Model key\n  Add this line to .env (cp .env.example .env makes one).\n    OPENAI_API_KEY=<your key for ${models.url}>\n`), keyless.stdout);
  assert.doesNotMatch(keyless.stdout, /Stage 1\/5/, "no round, so no plan stage's header");
  assert.match(await readFile(join(own, "omniqa.config.ts"), "utf8"), SCOPE_LINE, "the setting is made before the round");
  assert.equal(models.calls.length, calls, "no model is asked");
  // Two keys, one of a provider whose keys are made on a known page: the page is named, and the stop says them.
  const config = await readFile(join(own, "omniqa.config.ts"), "utf8");
  await writeFile(join(own, "omniqa.config.ts"), config.replace("  models: {\n", '  models: {\n    reviewer: { provider: "anthropic", model: "reviewer" },\n'));
  const two = await runCliWith(["add", "api"], own, [], { OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" });
  assert.equal(two.code, 1, two.stdout + two.stderr);
  assert.equal(two.stderr, "omniqa add: the planner's round needs OPENAI_API_KEY, ANTHROPIC_API_KEY in .env (the writer and reviewer models); set them and run omniqa add api again\n");
  assert.equal(two.stdout.replace(/\s+/g, " "), ` Model key Make a key at platform.claude.com/settings/keys and add these lines to .env (cp .env.example .env makes one). OPENAI_API_KEY=<your key for ${models.url}> ANTHROPIC_API_KEY=<your key> `);
  assert.equal(models.calls.length, calls, "no model is asked");
  await writeFile(join(own, "omniqa.config.ts"), config);

  await writeFile(join(own, ".env"), "OPENAI_API_KEY=fake\n");
  const env = { OPENAI_API_KEY: "fake" };
  const planFile = join(own, "tests", "plan.md");
  const text = await readFile(planFile, "utf8");
  const earlier = (await readState(own)).plan;
  // An unscripted planner finishes without a plan, as a model that fails does.
  models.script("planner", []);
  const failed = await runCliWith(["add", "api"], own, [], env);
  assert.equal(failed.code, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /^\nStage 1\/5 {2}Plan\n/);
  assert.ok(failed.stderr.endsWith("omniqa add: the planner's round failed: the planner finished without writing a plan (done): unscripted; omniqa add api tries again\n"), failed.stderr);
  assert.equal(await readFile(planFile, "utf8"), text);
  assert.deepEqual((await readState(own)).plan, earlier, "the approval is back, exactly as it was");

  // write_plan wrote an api case, then the reviewer's answer did not fit its schema: no one reviewed or approved that draft, and it is taken back.
  // What the round sees recorded while it runs, as a run killed there would leave it: the earlier plan's review is gone with its approval.
  let during: Record<string, unknown> | undefined;
  const reading = (): unknown => {
    during = (JSON.parse(readFileSync(join(own, ".omniqa", "state.json"), "utf8")) as { plan?: Record<string, unknown> }).plan;
    return WITH_API;
  };
  models.script("planner", [reading, done("w")]);
  models.script("review-plan", [{ verdict: "maybe" }]);
  const unreviewed = await runCliWith(["add", "api"], own, [], env);
  assert.equal(unreviewed.code, 1, unreviewed.stdout + unreviewed.stderr);
  assert.match(unreviewed.stderr, /write_plan: ok/, "the planner wrote its plan before the reviewer failed");
  assert.match(unreviewed.stderr, /omniqa add: the planner's round failed: model answer does not match the schema: [^\n]*; omniqa add api tries again\n$/);
  assert.equal(await readFile(planFile, "utf8"), text, "the plan file is byte for byte the earlier one");
  assert.deepEqual((await readState(own)).plan, earlier, "and its state, approval included");
  assert.deepEqual(Object.keys(during ?? {}).toSorted(), ["accounts", "updatedAt"], JSON.stringify(during));
  models.script("planner", [WITH_API, done("w")]);
  models.script("review-plan", [approve]);
  const next = await runCliWith(["add", "api"], own, [], env);
  assert.equal(next.code, 0, next.stdout + next.stderr);
  assert.match(next.stdout, /^\nStage 1\/5 {2}Plan\n[\s\S]*\nomniqa add: the round planned 1 api case; every other case is as it was\n\nStage 2\/5 {2}Approval\n/, "the planner is asked again");
  assert.ok(next.stdout.endsWith(`  Plan left as a draft in tests/plan.md.\nomniqa add api asks for the approval again, then writes the api cases.\n${TO_DO}`), next.stdout);
  assert.doesNotMatch(next.stdout, /omniqa write --type api/);
  assert.equal(existsSync(join(own, "tests", "api")), false, "no test is written");
});

test("a run of omniqa add api killed during its round leaves the planner's draft with no review: the next run's approval says so, never the earlier plan's verdict, and a draft of it, which changed nothing, ends with no To do", async () => {
  const own = await plannedWithoutApi();
  // As omniqa add api leaves it when killed after write_plan: the scope set, the api job in the CI file and the stored answers
  // (all before the round, as a run that stops for the model key makes them), the draft on disk, the state without its review.
  await writeFile(join(own, ".env"), "");
  assert.equal((await runCliWith(["add", "api"], own, [], { OPENAI_API_KEY: "" })).code, 1);
  assert.match(await readFile(join(own, "omniqa.config.ts"), "utf8"), SCOPE_LINE);
  assert.equal(((await readState(own)).onboarding?.answers as { api?: boolean } | undefined)?.api, true);
  const draft = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [GUEST] }, { slug: "shop-api", title: "Shop API", cases: [drafted(apiCase("GET /api/items lists the items", ["dev"]), ["@shop"])] }] }, { product: "Shop", date: "2026-11-26" });
  draft.suites[0]!.cases[0]!.status = "written";
  await writePlan(join(own, "tests", "plan.md"), draft);
  await recordPlan(own, { accounts: [] });
  const r = await runCliWith(["add", "api"], own, [], { OPENAI_API_KEY: "fake" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.startsWith("\nStage 2/5  Approval\n"), r.stdout);
  assert.match(r.stdout, /\n {4}reviewer {2}no review recorded \(a hand-written or edited plan\)\n/);
  assert.doesNotMatch(r.stdout, /approved after|To do|nothing to do/);
  assert.ok(r.stdout.endsWith("  Plan left as a draft in tests/plan.md.\nomniqa add api asks for the approval again, then writes the api cases.\n"), r.stdout);
});

test("omniqa add api says what its round did to the cases that were there before the approval: a case dropped, and one retitled, which is a new case even where it takes the number of the planned one it replaced; feedback the user types there is a round with their feedback, and one that fails does not say the plan is as it was", async () => {
  const ABOUT = { ...GUEST, title: "A guest opens the about page" };
  const FOOTER = { ...GUEST, title: "A guest reads the footer" };
  const own = await plannedWithoutApi([GUEST, ABOUT, FOOTER]);
  // The footer's case is still planned: its number is free again once the round drops it.
  const plan = parsePlan(await readFile(join(own, "tests", "plan.md"), "utf8"));
  plan.suites[0]!.cases[2]!.status = "planned";
  await writePlan(join(own, "tests", "plan.md"), plan);
  const env = { OPENAI_API_KEY: "fake" };
  const changed = decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [GUEST, { ...FOOTER, title: "A guest reads the whole footer" }] }, { slug: "shop-api", title: "Shop API", cases: [drafted(apiCase("GET /api/items lists the items", ["dev"]), ["@shop"])] }] });
  models.script("planner", [changed, done("w"), changed, done("w")]);
  models.script("review-plan", [approve, approve]);
  const r = await runCliWith(["add", "api"], own, ["cover GET /api/items too"], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(await casesOn(own), [["shop-1", "e2e", "written"], ["shop-3", "e2e", "planned"], ["shop-api-1", "api", "planned"]], "the retitled case takes the number the planned one freed");
  assert.match(r.stdout, /\nomniqa add: the round planned 1 api case and 1 other case \(shop-3\), and changed 2 of the cases that were there: shop-2 is gone; shop-3 is gone\n\nStage 2\/5 {2}Approval\n/);
  const headings = r.stdout.split("\n").filter((line) => line.startsWith("  Planning  "));
  assert.deepEqual(headings.map((line) => line.replace(/^.* · /, "")), ["1 round on top of the plan as it stands", "1 round with your feedback"]);

  // Feedback whose round fails: write_plan may have written the file, so the line does not say it is as it was.
  models.script("planner", []);
  const fed = await runCliWith(["add", "api"], own, ["and GET /api/me"], env);
  assert.equal(fed.code, 1, fed.stdout + fed.stderr);
  assert.match(fed.stdout, /\nomniqa add: the planner round with your feedback failed: the planner finished without writing a plan \(done\): unscripted\. To try it again: omniqa plan --feedback 'and GET \/api\/me'\n$/);
});

test("omniqa add api on an older plan whose cases carry several tags: a case without a test has one after the round, and the command says so before it asks for the approval again", async () => {
  const ABOUT = { ...GUEST, title: "A guest opens the about page" };
  const own = await plannedWithoutApi([GUEST, { ...ABOUT, tags: ["@shop", "@about"] }]);
  const file = join(own, "tests", "plan.md");
  const plan = parsePlan(await readFile(file, "utf8"));
  plan.suites[0]!.cases[1]!.status = "planned";
  await writePlan(file, plan);
  models.script("planner", [decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [GUEST, ABOUT] }, { slug: "shop-api", title: "Shop API", cases: [drafted(apiCase("GET /api/items lists the items", ["dev"]), ["@shop"])] }] }), done("w")]);
  models.script("review-plan", [approve]);
  const r = await runCliWith(["add", "api"], own, [], { OPENAI_API_KEY: "fake" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\nomniqa add: the round planned 1 api case and changed 1 of the cases that were there: shop-2 changed its tags\n\nStage 2\/5 {2}Approval\n/);
});

test("omniqa add api where the round plans no api case: the planner's reason; a plan file whose body it left as it was is put back whole and keeps the user's approval, asking nothing; a renamed suite or a changed case is asked about, and a draft of it sends the user to the planner again", async () => {
  const own = await plannedWithoutApi();
  const env = { OPENAI_API_KEY: "fake" };
  const planFile = join(own, "tests", "plan.md");
  const text = await readFile(planFile, "utf8");
  const why = "API tests: every endpoint of the map answers a guest with 401, and the project has no test account; an account in .omniqa/test-accounts.yaml allows them";
  const noApi = (title: string, guest: Record<string, unknown>) => decide("write_plan", { suites: [{ slug: "shop", title, cases: [guest] }], leftOut: [why] });
  models.script("planner", [noApi("Shop", GUEST), done("w")]);
  models.script("review-plan", [approve]);
  const kept = await runCliWith(["add", "api"], own, [], env);
  assert.equal(kept.code, 0, kept.stdout + kept.stderr);
  assert.ok(kept.stdout.includes(`\nomniqa add: the planner planned no api case: ${why}\n`), kept.stdout);
  assert.doesNotMatch(kept.stdout, /Stage 2\/5|the round (planned|changed)/, "nothing changed: nothing to approve");
  assert.equal(await readFile(planFile, "utf8"), text, "the plan file is byte for byte the earlier one, its header included");
  assert.equal((await readState(own)).plan?.approvedAt, APPROVED_AT);
  assert.ok(kept.stdout.endsWith(TO_DO), kept.stdout);
  assert.match(await readFile(join(own, "omniqa.config.ts"), "utf8"), SCOPE_LINE, "the kind is on");

  // A suite renamed changes no case, and still is not the plan the user approved.
  models.script("planner", [noApi("Shop front", GUEST), done("w")]);
  models.script("review-plan", [approve]);
  const renamed = await runCliWith(["add", "api"], own, ["y"], env);
  assert.equal(renamed.code, 0, renamed.stdout + renamed.stderr);
  assert.doesNotMatch(renamed.stdout, /the round (planned|changed)/);
  assert.match(renamed.stdout, /\nStage 2\/5 {2}Approval\n[\s\S]*Plan approved: tests\/plan\.md is the suite's index\.\n/);
  assert.match(await readFile(planFile, "utf8"), /\n## shop — Shop front\n/);

  // A round that changes a case that was there, beyond its id, status and title: named, and the approval is asked.
  models.script("planner", [noApi("Shop front", { ...GUEST, priority: "P1" }), done("w")]);
  models.script("review-plan", [approve]);
  const draft = await runCliWith(["add", "api"], own, [], env);
  assert.equal(draft.code, 0, draft.stdout + draft.stderr);
  assert.match(draft.stdout, new RegExp(`\\nomniqa add: the planner planned no api case: ${why.replace(/[.()]/g, "\\$&")}\\nomniqa add: the round changed 1 of the cases that were there: shop-1 changed its priority\\n\\nStage 2/5 {2}Approval\\n`));
  assert.ok(draft.stdout.endsWith(`  Plan left as a draft in tests/plan.md.\nomniqa add api asks the planner again.\n${TO_DO}`), draft.stdout);
  assert.equal((await readState(own)).plan?.approvedAt, undefined);
});

test("omniqa add api plans api cases alone: an account added since the plan was made is still owed its cases after its round, whether the round left the plan's body as it was or added an api case, and after feedback typed at its approval", async () => {
  const own = await plannedWithoutApi();
  await writeFile(join(own, ".omniqa", "test-accounts.yaml"), "pro: { email: $OMNIQA_PRO_EMAIL, password: $OMNIQA_PRO_PASSWORD }   # role member\n");
  const env = { OPENAI_API_KEY: "fake", OMNIQA_PRO_EMAIL: "pro@example.test", OMNIQA_PRO_PASSWORD: "pro-secret" };
  const owed = async (): Promise<[string[] | undefined, string[]]> => {
    const state = await readState(own);
    return [state.plan?.accounts, accountsOwed(own, state).plan];
  };
  assert.deepEqual(await owed(), [[], ["pro"]], "the fixture: the plan was made before pro was added");

  // A round that leaves the plan's body as it was: the approval is put back, and pro is still owed.
  models.script("planner", [decide("write_plan", { suites: [{ slug: "shop", title: "Shop", cases: [GUEST] }] }), done("w")]);
  models.script("review-plan", [approve]);
  const kept = await runCliWith(["add", "api"], own, [], env);
  assert.equal(kept.code, 0, kept.stdout + kept.stderr);
  assert.equal((await readState(own)).plan?.approvedAt, APPROVED_AT);
  assert.deepEqual(await owed(), [[], ["pro"]]);

  // A round that adds an api case, feedback typed at its approval (one more round), then yes.
  models.script("planner", [WITH_API, done("w"), WITH_API, done("w")]);
  models.script("review-plan", [approve, approve]);
  models.script("write-tests", [decide("read_endpoints", { prefix: "/api" }), decide("write_api_test", { method: "GET", path: "/api/items", actor: "guest" }), done("items")]);
  models.script("review-tests", [approve]);
  const approved = await runCliWith(["add", "api"], own, ["keep it to GET /api/items", "y"], env);
  assert.equal(approved.code, 0, approved.stdout + approved.stderr);
  assert.match(approved.stdout, /1 round with your feedback[\s\S]*Plan approved: tests\/plan\.md is the suite's index\.\nomniqa write --type api\n[\s\S]*\n {2}shop-api-1: written /);
  assert.deepEqual(await owed(), [[], ["pro"]]);
  assert.doesNotMatch(approved.stdout + approved.stderr, /pro-secret/);
});

test("write_auth without before derives the login's prelude from api/auth.md, so a two-step login signs the API tests in", async () => {
  await writeFile(join(project, ".omniqa", "knowledge", "api", "auth.md"), TWO_STEP_AUTH_MD);
  const plan = await planOnDisk();
  plan.suites[1]!.cases.push({ id: "shop-api-5", status: "planned", ...apiCase("A member GET /api/me through the two-step login", ["dev"], false, "account free (member)") });
  await writePlan(join(project, "tests", "plan.md"), plan);
  models.script("write-tests", [decide("read_knowledge", { path: "api/auth.md" }), decide("write_auth", { method: "POST", path: "/api/login2", body: "json", fields: { email: "email", password: "password" }, sessionCookie: "user" }), decide("write_api_test", { method: "GET", path: "/api/me", actor: "free" }), done("me")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", "shop-api-5"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\nshop-api-5: written tests\/dev\/api\/shop-api\.api\.ts \(/);
  assert.equal((await transcriptLines()).find((l) => l.tool === "write_auth")!.result, "auth written: tests/dev/api/_auth.ts (POST /api/login2 as free after GET /api/handshake: signed in, cookies hs, user, visited)");
  const auth = await readFile(join(project, "tests", "dev", "api", "_auth.ts"), "utf8");
  assert.match(auth, /^\/\/ omniqa login: \{"method":"POST","path":"\/api\/login2","body":"json","fields":\{"email":"email","password":"password"\},"sessionCookie":"user","before":\[\{"method":"GET","path":"\/api\/handshake"\}\]\}\n/);
  assert.match(models.lastPrompt("review-tests"), /Auth helper written this round \(tests\/dev\/api\/_auth\.ts\): POST \/api\/login2 as free after GET \/api\/handshake: signed in/);
  const calls = models.calls.length;
  const replay = await runCli(["test", "tests/dev/api/shop-api.api.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /3 passed/);
  assert.equal(models.calls.length, calls);
  await writeFile(join(project, ".omniqa", "knowledge", "api", "auth.md"), AUTH_MD);
});

test("the sign-in helper holds a model's words as data: a path or a cookie name ends neither a comment, a marker line nor the template of its error", async (t) => {
  const path = "/api/login?a=*/ globalThis.__ran = 1; /*&b=`${globalThis.__ran = 2}`&c=\u2028globalThis.__ran = 3; //";
  const login = { method: "POST", path, body: "json" as const, fields: { email: "email", password: "password" }, sessionCookie: "sid*/ globalThis.__ran = 4; /*", before: [{ method: "GET", path }] };
  const signUp = { method: "POST", path, body: "json" as const, fields: { email: "email", password: "password" } };
  const source = renderAuth(login, signUp);
  assert.deepEqual(parseAuth(source), login, "the spec reads back as it was given");
  assert.deepEqual(parseSignUp(source), signUp);
  // The file as Bun runs it: imported, then a login the product turns down, which is where the template is read.
  const file = join(project, "tests", "api", "_hostile.ts");
  await mkdir(join(project, "tests", "api"), { recursive: true });
  await writeFile(file, source);
  t.after(() => rm(file, { force: true }));
  const script = 'import { apiLogIn } from "./tests/api/_hostile.ts";\nconst api = { fetch: async () => ({ ok: () => false, status: () => 503 }) };\nconst message = await apiLogIn(api, "free").then(() => "", (err) => err.message);\nconsole.log(JSON.stringify({ ran: globalThis.__ran ?? null, message }));';
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { cwd: project, env: { ...process.env, OMNIQA_FREE_EMAIL: "a@b.test", OMNIQA_FREE_PASSWORD: "pw" } });
  assert.deepEqual(JSON.parse(stdout), { ran: null, message: `apiLogIn(free): POST ${path} answered HTTP 503` });
});

const names = (what: string, path: string): string => `refused: ${what} must stay on the environment's own host, and ${JSON.stringify(path)} names another`;

test("a path that names another host is refused by write_auth, write_signup and write_api_test before any request: the trial would carry an account's fields there", async (t) => {
  const seen: string[] = [];
  const other = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "application/json", "set-cookie": "user=1" }).end("{}");
  });
  await new Promise<void>((resolve) => void other.listen(0, "127.0.0.1", resolve));
  t.after(() => void other.close());
  const elsewhere = `127.0.0.1:${(other.address() as AddressInfo).port}`;
  const signUp = { method: "POST", body: "json", fields: { email: "email", password: "password" } };
  const asked: [string, Record<string, unknown>, string][] = [
    ["write_auth", { ...AUTH_SPEC, path: `//${elsewhere}/login` }, names("path", `//${elsewhere}/login`)],
    ["write_auth", { ...AUTH_SPEC, path: `/\\${elsewhere}/login` }, names("path", `/\\${elsewhere}/login`)],
    ["write_auth", { ...AUTH_SPEC, before: [{ method: "GET", path: `//${elsewhere}/csrf` }] }, names("before[].path", `//${elsewhere}/csrf`)],
    ["write_signup", { ...signUp, path: `//${elsewhere}/signup` }, names("path", `//${elsewhere}/signup`)],
    ["write_signup", { ...signUp, path: "/api/signup", teardown: { path: `//${elsewhere}/users/{id}` } }, names("teardown.path", `//${elsewhere}/users/{id}`)],
    ["write_api_test", { method: "GET", path: `//${elsewhere}/api/me`, actor: "free", account: "free", fields: { email: "email", password: "password" }, status: 200 }, names("path", `//${elsewhere}/api/me`)],
    ["write_api_test", { method: "GET", path: "/api/me", actor: "free", before: [{ method: "GET", path: `//${elsewhere}/api/me` }] }, names("before[1].path", `//${elsewhere}/api/me`)],
  ];
  // A writer's session ends on its second refusal in a row, so each is asked in a session of its own.
  for (const [tool, args, refusal] of asked) {
    models.script("write-tests", [decide(tool, args), done("gave up")]);
    const r = await writeGivingUp(["--case", "shop-api-4"]);
    assert.equal((await transcriptLines()).find((l) => l.tool === tool)?.error, `${tool} failed: ${refusal}`, r.stdout);
  }
  assert.deepEqual(seen, [], "nothing reached the other host");
});

test("write_api_test refuses a status that contradicts the observation, a mutating request on a read-only case, and a mutating request on a read-only environment; a mutating dev case is written", async () => {
  models.script("write-tests", [decide("write_api_test", { method: "GET", path: "/api/me", actor: "guest", status: 200 }), decide("write_api_test", { method: "POST", path: "/api/cart", actor: "guest", body: '{"item": 1}' }), done("gave up")]);
  const r = await runCli(["write", "--case", "shop-api-4"], project);
  // Two calls in a row the writer got wrong are no answer about the case: it failed, and stays planned for the next run.
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\nshop-api-4: failed: the writer stopped after two failed calls in a row and wrote no test; the last: write_api_test failed: refused: POST \/api\/cart mutates but the case is read-only in the plan\nwritten 0, needs a human 0, failed 1; /, "the reason says that two steps failed, and that the one it quotes is the last of them");
  assert.equal((await planOnDisk()).suites.flatMap((s) => s.cases).find((row) => row.id === "shop-api-4")?.status, "planned");
  const errors = (await transcriptLines()).filter((l) => l.tool === "write_api_test").map((l) => l.error);
  assert.deepEqual(errors, ['write_api_test failed: refused: GET /api/me as guest answered 401 application/json (keys: error), not 200; the answer: {"error":"login required"}; use the observed status or change the request', "write_api_test failed: refused: POST /api/cart mutates but the case is read-only in the plan"]);
  const productYaml = await readFile(join(project, ".omniqa", "product.yaml"), "utf8");
  await writeFile(join(project, ".omniqa", "product.yaml"), productYaml.replace("accounts:", `  frozen: { url: ${site.url}, explore: true, mutations: false }\naccounts:`));
  models.script("write-tests", [decide("write_api_test", { method: "POST", path: "/api/cart", actor: "free", body: '{"item": 1}' }), done("gave up")]);
  await writeGivingUp(["--case", "shop-api-3", "--env", "frozen"]);
  assert.equal((await transcriptLines()).find((l) => l.tool === "write_api_test")!.error, 'write_api_test failed: refused: POST /api/cart mutates and environment "frozen" is read-only (mutations: false)');
  await writeFile(join(project, ".omniqa", "product.yaml"), productYaml);
  models.script("write-tests", [decide("write_api_test", { method: "POST", path: "/api/cart", actor: "free", body: '{"item": 1}' }), done("cart")]);
  models.script("review-tests", [approve]);
  const cart = await runCli(["write", "--case", "shop-api-3"], project);
  assert.equal(cart.code, 0, cart.stdout + cart.stderr);
  assert.match(cart.stdout, /\(POST \/api\/cart as free: 201 application\/json, keys count, ok\); first run passed \(0 model calls\); reviewer approve/);
  assert.match(await readFile(join(project, "tests", "dev", "api", "shop-api.api.ts"), "utf8"), /  await apiLogIn\(api, "free"\);\n  const response = await api\.post\("\/api\/cart", \{ data: \{"item": 1\} \}\);\n  expect\(response\.status\(\)\)\.toBe\(201\);\n/);
});

test("omniqa test dev and omniqa test prod each take their tier's folder, on the first environment of that tier when --env is absent; a file outside both folders runs on either", async () => {
  const calls = models.calls.length;
  const dev = await runCli(["test", "dev", "tests/dev/e2e/shop.e2e.ts", "tests/other.e2e.ts", "--reporter=list"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(dev.code, 0, dev.stdout + dev.stderr);
  assert.match(dev.stdout, /^\nTests  desktop on staging\n/);
  assert.match(dev.stdout, /\n {4}✓ {2}shop-1: /);
  assert.match(dev.stdout, /\n  other\.e2e\.ts\n/, "a test outside both tier folders runs on every environment");
  assert.match(dev.stdout, /1 skipped/, "the fixme stays skipped");
  const prod = await runCli(["test", "--tier", "prod", "--reporter=list"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(prod.code, 0, prod.stdout + prod.stderr);
  assert.match(prod.stdout, /^\nTests  desktop on prod \(production tier\)\n/, "the tier names the environment: its first one");
  assert.doesNotMatch(prod.stdout, /shop-1: |shop-api-\d+: /, "the dev folder is no part of a run on production");
  assert.match(prod.stdout, /\n  other\.e2e\.ts\n/);
  assert.equal(models.calls.length, calls);
  const runs = (await readState(project)).lastRuns ?? [];
  assert.deepEqual(runs.slice(-2).map((r) => r.environment), ["staging", "prod"], "prod ran on the production-tier environment");
  assert.match((await runCli(["test", "--tier", "staging"], project)).stderr, /--tier must be dev or prod/);
});

const chatTranscript = async (): Promise<Record<string, unknown>[]> => {
  const runs = join(project, ".omniqa", "runs");
  const newest = (await readdir(runs)).filter((f) => f.startsWith("chat-")).toSorted().at(-1) as string;
  return (await readFile(join(runs, newest), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
};

test("the QA agent's write_tests needs a confirmation (omniqa ask has none) and then runs the writer from omniqa chat; omniqa generate points at omniqa write", async () => {
  models.script("chat", [decide("write_tests", { case: "shop-6" }), done("refused")]);
  const refused = await runCli(["ask", "write the about test"], project);
  assert.equal(refused.code, 0, refused.stdout + refused.stderr);
  const asked = (await readdir(join(project, ".omniqa", "runs"))).filter((f) => f.endsWith("-chat.jsonl")).toSorted().at(-1) as string;
  const askLines = (await readFile(join(project, ".omniqa", "runs", asked), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(askLines.find((l) => l.tool === "write_tests")!.error, "write_tests failed: refused: writing tests makes model calls and changes the test files; confirm it in omniqa chat");
  models.script("chat", [decide("write_tests", { case: "shop-6" }), done("Written.")]);
  models.script("write-tests", [decide("write_test", { steps: [{ kind: "goto", value: "/about" }, { kind: "expectTitle", value: "About" }] }), done("w")]);
  models.script("review-tests", [approve]);
  const chat = await runCliWith(["chat"], project, ["write the about test", "y", "/quit"]);
  assert.equal(chat.code, 0, chat.stdout + chat.stderr);
  assert.match(chat.stdout, />\s+⚙ write_tests case: "shop-6"\nWrite tests for case shop-6 \(model calls, minutes\)\? \[y\/N\] Written\.\n  tools: write_tests · 2 model calls\n/);
  assert.match(String((await chatTranscript()).find((l) => l.tool === "write_tests")!.result), /^write: 1 case on staging \(desktop\)[\s\S]*\nshop-6: written tests\/dev\/e2e\/shop\.e2e\.ts \(3 model calls, [\d.]+ s\)\nwritten 1, needs a human 0, failed 0; 3 model calls/);
  assert.equal((await planOnDisk()).suites[0]!.cases[5]!.status, "written");
  assert.match((await runCli(["generate", "--help"], project)).stdout, /omniqa write writes the plan's cases/);
});

test("omniqa write --persist commits the written test, its recording and the plan on the branch under test", async () => {
  const plan = await planOnDisk();
  plan.suites[0]!.cases.push({ id: "shop-7", title: "A guest sees the cart line", type: "e2e", priority: "P2", tiers: ["dev"], mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"], status: "planned" });
  await writePlan(join(project, "tests", "plan.md"), plan);
  // A stale line inside the block: the run's refresh removes it, so the README changes and travels with the rest.
  await writeFile(join(project, "README.md"), (await readFile(join(project, "README.md"), "utf8")).replace("<!-- omniqa:end -->", "A stale line.\n<!-- omniqa:end -->"));
  const remote = await gitProject(project);
  models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] }), done("w")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", "shop-7", "--persist"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\nomniqa persist: committed [0-9a-f]{7} on feature\n$/);
  assert.match(await gitIn(remote, "log", "-1", "--format=%B", "feature"), /^test: write 1 case \(shop-7\)\n\nwrite: 1 case on staging/);
  const files = await gitIn(remote, "ls-tree", "--name-only", "-r", "feature", "--", "tests/dev/e2e/shop.e2e.ts", "tests/__recordings__/dev/e2e/shop.json", "tests/plan.md");
  assert.equal(files, "tests/__recordings__/dev/e2e/shop.json\ntests/dev/e2e/shop.e2e.ts\ntests/plan.md");
  assert.match(await gitIn(remote, "show", "feature:tests/plan.md"), /\| shop-7 \|[^\n]*\| written \| tests\/dev\/e2e\/shop\.e2e\.ts \|/);
  assert.match(await gitIn(remote, "show", "--name-only", "--format=", "feature"), /^README\.md$/m, "the refreshed README travels in the commit");
  assert.doesNotMatch(await gitIn(remote, "show", "feature:README.md"), /A stale line\./);
});

test("a case whose block already exists is rewritten, not treated as covered: the prompt says so and write_test replaces the block", async () => {
  models.script("write-tests", [decide("list_tests", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }] }), done("rewritten")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", "shop-1"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(models.lastPrompt("write-tests"), /\ntests\/dev\/e2e\/shop\.e2e\.ts already holds a block titled "shop-1: A guest adds a widget to the cart" from an earlier run: it is yours to replace with write_test, not a reason to stop\.\n/);
  const source = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  assert.equal(source.match(/shop-1: /g)?.length, 1);
  assert.match(source, /test\("shop-1: [^\n]*\n  await page\.goto\("\/"\);\n  await expect\(page\)\.toHaveTitle\(\/Shop\/\);\n\}\);/);
});

test("the writer's session bounds a looping executor at 8 actions per step, so one bad step costs 8 calls, not 25", async () => {
  const click = { verb: "click", ref: "e2", value: "", reason: "again" };
  models.script("executor", Array.from({ length: 12 }, () => click));
  models.script("write-tests", [decide("open_session", {}), decide("do", { intent: "add a widget twelve times" }), decide("close", {}), done("gave up")]);
  const from = models.calls.length;
  const r = await writeGivingUp(["--case", "shop-3"]);
  // The second of the same click is held back once, so seven of the eight answers were clicks the page took.
  assert.match(String((await transcriptLines()).find((l) => l.tool === "do")!.error), /^do failed: step budget of 8 exhausted at step 1 \("add a widget twelve times"\) on desktop\nThe step failed after these actions, which stay done on the page and are not recorded:\n(\d\. click button "Add to cart"\n){7}Page: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  assert.equal(count("executor", from), 8);
  // A writer that ends without a test says why in its own words; the step that failed last is named beside them.
  assert.match(r.stdout, /\nshop-3: needs a human: the writer finished without writing a test \(done\): gave up; its last failed step: step budget of 8 exhausted at step 1 \("add a widget twelve times"\) on desktop \(no test, /);
  models.script("executor", []);
});

test("a step the product did not take is the writer's to read and no end of its round: after two failed steps in a row it walks the flow again and the test is written; a failed step says what it did to the page", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest adds a widget on the second walk", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  // The first step clicks, then finds nothing more to do it with; the second tries what the browser refuses (text into a button); the third finds nothing at all.
  models.script("executor", [{ verb: "click", ref: "e2", value: "", reason: "the button" }, { verb: "blocked", ref: "", value: "", reason: "there is no Checkout on the page" }, { verb: "fill", ref: "e2", value: "x", reason: "the button" }, { verb: "blocked", ref: "", value: "", reason: "the button takes no text" }]);
  const unproven = decide("assert", { claim: "a price filter is offered" });
  models.script("write-tests", [decide("open_session", {}), decide("do", { intent: "check out" }), decide("do", { intent: "fill x into the button" }), decide("do", { intent: 'click "Nonexistent"' }), unproven, unproven, decide("login_again", {}), decide("login_again", {}), decide("close", {}), ...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", id], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`\\n  ${id} round 1: writer 15 calls, session 10 calls → tests/dev/e2e/shop\\.e2e\\.ts \\(4 steps, 2 recorded\\); first run passed \\(0 model calls\\); reviewer approve — fine\\n${id}: written `));
  const errors = (await transcriptLines()).filter((l) => l.error !== undefined);
  assert.deepEqual(errors.filter((l) => l.tool !== "do").map((l) => l.error), [...Array.from({ length: 2 }, () => 'assert failed: assertion failed at step 4 ("a price filter is offered") on desktop: nothing on the page mentions it'), ...Array.from({ length: 2 }, () => "login_again failed: the session signed no account up: open_session with signUp first")].map((e, i) => e.replace("step 4", `step ${i + 4}`)));
  const failed = errors.filter((l) => l.tool === "do").map((l) => String(l.error));
  assert.equal(failed.length, 3);
  assert.match(failed[0]!, /^do failed: blocked at step 1 \("check out"\) on desktop: there is no Checkout on the page\nThe step failed after these actions, which stay done on the page and are not recorded:\n1\. click button "Add to cart"\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  // An action that failed in the browser may have come to nothing after it acted (a click whose page did not settle): the page is not said to be as it was.
  assert.match(failed[1]!, /^do failed: blocked at step 2 \("fill x into the button"\) on desktop: the button takes no text\nThe step completed no action; one it tried failed and may still have acted: read the page before the next step\.\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  assert.match(failed[2]!, /^do failed: blocked at step 3 \("click \\"Nonexistent\\""\) on desktop: nothing on the page matches Nonexistent\nThe step failed before any action: the page is as it was\.\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  // Each failed step is one line of the run's progress.
  assert.match(r.stderr, new RegExp(`\\nomniqa write: ${id}: do failed: blocked at step 1 \\("check out"\\) on desktop: there is no Checkout on the page\\n(omniqa write: ${id}: [^\\n]+\\n)*omniqa write: ${id}: do failed: blocked at step 2 `));
});

test("a round in which no session opened is no answer about its case: the case failed and stays planned, as a product that is not running leaves it", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest reads a page that does not open", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  const open = decide("open_session", { path: "https://elsewhere.test/" });
  models.script("write-tests", [open, open, open, done("the product does not open")]);
  const from = models.calls.length;
  const r = await runCli(["write", "--case", id], project);
  assert.equal(count("write-tests", from), 4, "a session that did not open is a result too: the writer tried three times and ended on its own");
  assert.match(r.stdout, new RegExp(`\\n${id}: failed: the writer opened no session and wrote no test; the last: open_session failed: path must be a path on the environment starting with /, not "https://elsewhere\\.test/"\\nwritten 0, needs a human 0, failed 1; `));
  assert.equal((await planOnDisk()).suites[0]!.cases.find((one) => one.id === id)!.status, "planned");
});

test("the logIn fixture takes a wrong password, expects the failure and returns the error the page shows", async () => {
  await writeFile(join(project, "tests", "wrong.e2e.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("wrong: the login error is returned", async ({ page, logIn }) => {\n  await page.goto("/");\n  const error = await logIn("free", { password: "wrong-pw", expect: "failure" });\n  expect(error).toBe("Wrong email or password");\n  await expect(page.getByRole("alert")).toBeVisible();\n  await expect(logIn("free", { expect: "failure" })).rejects.toThrow(/the login as free succeeded, but a failure was expected/);\n});\n');
  const calls = models.calls.length;
  const r = await runCli(["test", "tests/wrong.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 passed/);
  assert.equal(models.calls.length, calls);
  await rm(join(project, "tests", "wrong.e2e.ts"));
});

test("the writer walks a wrong-password login in its session and writes the wrongPassword step; the test replays keyless", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A member with a wrong password sees an authentication error", tiers: ["dev"], priority: "P0", note: "account free (member), a wrong password" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  models.script("write-tests", [decide("open_session", { account: "free", wrongPassword: "wrong-one" }), decide("assert", { claim: "an error says Wrong email or password" }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "wrongPassword", value: "free" }, { kind: "loginError", value: "Wrong email or password" }, { kind: "assert", value: "an error says Wrong email or password" }] }), done("w")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", id], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`\\n  ${id} round 1: writer 5 calls, session 1 call → tests/dev/e2e/shop\\.e2e\\.ts \\(4 steps, 1 recorded\\); first run passed \\(0 model calls\\); reviewer approve — fine\\n${id}: written tests/dev/e2e/shop\\.e2e\\.ts`));
  const lines = await transcriptLines();
  assert.match(String(lines.find((l) => l.tool === "open_session")!.result), /^opened staging \([^)]+\) on desktop as free with a wrong password \(login failed as expected: Wrong email or password\); title /);
  assert.match(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), new RegExp(`test\\("${id}: [^\\n]*async \\(\\{ page, agent, logIn \\}\\) => \\{\\n  await page\\.goto\\("/"\\);\\n  const loginError = await logIn\\("free", \\{ password: "wrong-password", expect: "failure" \\}\\);\\n  expect\\(loginError\\)\\.toMatch\\(/Wrong email or password/\\);\\n  await agent\\.assert\\("an error says Wrong email or password"\\);\\n\\}\\);`));
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", `${id}: `, "tests/dev/e2e/shop.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.equal(models.calls.length, calls);
});

test("write_signup writes the sign-up spec into _auth.ts after a trial sign-up; the writer's session signs a throwaway account up and the signUp step is written; the fixture refuses production and read-only environments", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A new guest signs up with a fresh email and is signed in", tiers: ["dev"], priority: "P0", note: "unique generated email" }, { suite: "shop", title: "A guest signs up on production too", tiers: ["prod"], priority: "P2", note: "unique generated email" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const [signup, prodCase] = added.map((x) => x.id) as [string, string];
  models.script("write-tests", [decide("write_signup", { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password" } }), decide("open_session", { signUp: true }), decide("assert", { claim: "the page says Signed in" }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "signUp", value: "" }, { kind: "assert", value: "the page says Signed in" }] }), done("w")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", signup], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`\\n  ${signup} round 1: writer 6 calls, session 1 call → tests/dev/e2e/shop\\.e2e\\.ts \\(3 steps, 1 recorded\\); first run passed \\(0 model calls\\); reviewer approve — fine\\n`));
  const lines = await transcriptLines();
  assert.equal(lines.find((l) => l.tool === "write_signup")!.result, "sign-up written: tests/dev/api/_auth.ts (POST /api/signup as a new account: 201, cookies visited, user)", "the trial goes through a page, as the fixture does: its visit's cookie is among them");
  assert.match(String(lines.find((l) => l.tool === "open_session")!.result), /^opened staging \([^)]+\) on desktop as a throwaway account signed up through POST \/api\/signup; title /);
  const auth = await readFile(join(project, "tests", "dev", "api", "_auth.ts"), "utf8");
  assert.match(auth, /^\/\/ omniqa login: [^\n]*\n\/\/ omniqa signup: \{"method":"POST","path":"\/api\/signup","body":"json","fields":\{"email":"email","password":"password"\}\}\n/);
  assert.match(auth, /export async function apiLogIn[\s\S]*export const apiSignUp = /);
  assert.doesNotMatch(auth, /omniqa_[a-z0-9]+@example\.com/, "no generated credential in the helper");
  assert.match(models.lastPrompt("review-tests"), /\nSign-up helper written this round \(tests\/dev\/api\/_auth\.ts\): POST \/api\/signup as a new account: 201, cookies visited, user\n/);
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", `${signup}: `, "tests/dev/e2e/shop.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.equal(models.calls.length, calls, "the sign-up test replays keyless, a new throwaway account each run");
  assert.match(flat(replay.stdout), / note left the throwaway account: the sign-up spec in _auth\.ts has no teardown /, "without a self-deletion endpoint the run says under the test that the account was left");
  // The case is the dev tier's: its file is no part of a run on a production-tier environment, and naming it there is refused.
  const other = await runCli(["test", "--grep", `${signup}: `, "tests/dev/e2e/shop.e2e.ts", "--env", "prod"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(other.code, 1, other.stdout + other.stderr);
  assert.match(other.stderr, /omniqa test: tests\/dev\/e2e\/shop\.e2e\.ts is a dev test and this run is on the prod tier: omniqa test dev\n/);
  // A test that is production's too reaches the fixture, which refuses there.
  await writeFile(join(project, "tests", "signup-prod.e2e.ts"), 'import { test } from "omniqa/test";\n\ntest("signup-prod: an account is signed up", async ({ signUp }) => {\n  await signUp();\n});\n');
  const prod = await runCli(["test", "tests/signup-prod.e2e.ts", "--env", "prod"], project, { OPENAI_API_KEY: "invalid" });
  await rm(join(project, "tests", "signup-prod.e2e.ts"));
  assert.equal(prod.code, 1);
  assert.match(prod.stdout, /omniqa: refused: signUp on prod: mutations are off/, "prod is read-only here: the sign-up follows mutations, not the tier");
  await writeFile(join(project, "tests", "signup-fail.e2e.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("signup-fail: the answer is quoted", async ({ page, signUp }) => {\n  await page.goto("/");\n  await expect(signUp({ email: "" })).rejects.toThrow(/^omniqa: signUp: POST \\/api\\/signup answered HTTP 400: \\{"error":"email and password required"\\}$/);\n});\n');
  const quoted = await runCli(["test", "tests/signup-fail.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(quoted.code, 0, `a failed sign-up quotes the product's answer: ${quoted.stdout}${quoted.stderr}`);
  await rm(join(project, "tests", "signup-fail.e2e.ts"));
  const productYaml = await readFile(join(project, ".omniqa", "product.yaml"), "utf8");
  await writeFile(join(project, ".omniqa", "product.yaml"), productYaml.replace("accounts:", `  frozen: { url: ${site.url}, explore: true, mutations: false }\naccounts:`));
  const frozen = await runCli(["test", "--grep", `${signup}: `, "tests/dev/e2e/shop.e2e.ts", "--env", "frozen"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(frozen.code, 1);
  assert.match(frozen.stdout, /omniqa: refused: signUp on frozen: mutations are off/);
  // The prod case is written on production, which explores for this and takes no change: a sign-up there is refused.
  await writeFile(join(project, ".omniqa", "product.yaml"), productYaml.replace("tier: production, explore: false, mutations: false", "tier: production, replay: true, mutations: false"));
  models.script("write-tests", [decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "signUp", value: "" }, { kind: "expectTitle", value: "Shop" }] }), done("gave up")]);
  const refused = await writeGivingUp(["--case", prodCase]).finally(() => writeFile(join(project, ".omniqa", "product.yaml"), productYaml));
  assert.match(refused.stdout, /^write: 1 case on prod \(desktop\); /);
  assert.match(String((await transcriptLines()).find((l) => l.tool === "write_test")!.error), /^write_test failed: refused: step 2 \("sign up"\) creates an account: a case on the read-only production tier may only follow links and read/);
  assert.doesNotMatch(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), new RegExp(prodCase));
  assert.equal(existsSync(join(project, "tests", "prod", "e2e", "shop.e2e.ts")), false, "and nothing is written for it in the prod folder");
});

test("the writer walks a mail flow: its session signs up at an address of the mailbox and reads that address's letters, write_test writes the mail steps, and the first run reads the test's own letters", async (t) => {
  const box = await mailpit(t, () => `${site.url}/login`);
  const productFile = join(project, ".omniqa", "product.yaml");
  const productYaml = await readFile(productFile, "utf8");
  await writeFile(productFile, `${productYaml}mailbox: { url: $MAILPIT_BASE_URL, user: reader, password: $MAILPIT_PASS, address: "shop_{random}@mail.test" }\n`);
  t.after(() => writeFile(productFile, productYaml));
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A new member confirms their email from the letter", tiers: ["dev"], priority: "P1", note: "the confirmation letter" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  const steps = [{ kind: "goto", value: "/" }, { kind: "signUp", value: "" }, { kind: "mailExpect", subject: "Confirm your email", value: "welcome aboard" }, { kind: "mailOpen", subject: "Confirm your email", value: "Confirm email" }, { kind: "expectTitle", value: "Login" }];
  // Two mail steps in a row that fail (a letter named by no subject) are the writer's to read, as a failed do is.
  const unnamed = decide("mail", { kind: "mailExpect" });
  models.script("write-tests", [decide("open_session", { signUp: true }), unnamed, unnamed, decide("mail", { kind: "mailExpect", subject: "Confirm your email", value: "" }), decide("mail", { kind: "mailOpen", subject: "Confirm your email", value: "Confirm email" }), decide("close", {}), decide("write_test", { steps }), done("written")]);
  models.script("review-tests", [approve]);
  const earlier = [...site.accounts.values()];
  const r = await runCli(["write", "--case", id], project, { MAILPIT_BASE_URL: box.url, MAILPIT_PASS: "m4il-pass" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`\\n  ${id} round 1: writer 8 calls, session 0 calls → tests/dev/e2e/shop\\.e2e\\.ts \\(5 steps, 0 recorded\\); first run passed`));
  const lines = await transcriptLines();
  assert.match(String(lines.find((l) => l.tool === "open_session")!.result), /; mail to shop_[a-z0-9]+@mail\.test/, "the banner names the session's address");
  const [noSubject, again, read, opened] = lines.filter((l) => l.tool === "mail").map((l) => String(l.result ?? l.error));
  assert.deepEqual([noSubject, again], Array.from({ length: 2 }, () => "mail failed: mailExpect names its letter by a part of its subject"));
  assert.match(read!, /^the letter "Confirm your email" to shop_[a-z0-9]+@mail\.test came: Confirm your email\. Welcome aboard!/, "an empty value reads the letter out, for the writer to quote it");
  assert.equal(opened, `opened the link captioned /Confirm email/i of the letter "Confirm your email"\nPage: ${site.url}/login — Login`);
  const file = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  assert.ok(file.includes(`async ({ page, signUp, mail }) => {\n  await page.goto("/");\n  await signUp();\n  await mail.expect(/Confirm your email/i, "welcome aboard");\n  await mail.open(/Confirm your email/i, /Confirm email/i);\n  await expect(page).toHaveTitle(/Login/);\n});`), file);
  assert.equal(box.asked.filter((a) => a === "GET /click").length, 2, "the session and the first run each opened their own letter's link");
  const made = [...site.accounts.values()].filter((e) => !earlier.includes(e));
  assert.equal(made.length, 2);
  for (const email of made) assert.match(email, /^shop_[a-z0-9]+@mail\.test$/, "the session and the first run signed up at addresses of the mailbox");
  assert.deepEqual(await filesHolding(project, "m4il-pass"), [], "the mailbox's password is nowhere in the project");
});

/** The sample shop's admin for a test: a plan for the member, the member deleted. */
const SHOP_ADMIN = `import type { AdminActions } from "omniqa/test";

export default {
  account: "boss",
  signIn: (api, account) => api.post("/login", { data: { email: account.email, password: account.password } }),
  actions: {
    "give plan": {
      does: "puts the member on a paid plan",
      args: { plan: "pro or team, default pro" },
      run: ({ api, member }, { plan = "pro" }) => api.post(\`/api/admin/users/\${member.id}/plan\`, { data: { plan } }),
    },
    "delete member": {
      does: "deletes the member's account, which signs in no more",
      run: ({ api, member }) => api.delete(\`/api/admin/users/\${member.id}\`),
    },
  },
} satisfies AdminActions;
`;

test("the writer walks an admin flow: its session signs an account up, runs actions of .omniqa/admin.ts on it and signs it in again, write_test writes the admin steps and the sign-in, and the first run does the same with no model call", async (t) => {
  const productFile = join(project, ".omniqa", "product.yaml");
  const productYaml = await readFile(productFile, "utf8");
  await writeFile(productFile, productYaml.replace("\nroles: [member]\n", "\n  boss: { email: $OMNIQA_BOSS_EMAIL, password: $OMNIQA_BOSS_PASSWORD }\nroles: [member, admin]\n"));
  await writeFile(join(project, ".omniqa", "admin.ts"), SHOP_ADMIN);
  t.after(async () => {
    await writeFile(productFile, productYaml);
    await rm(join(project, ".omniqa", "admin.ts"));
  });
  const boss = { OMNIQA_BOSS_EMAIL: "admin@shop.test", OMNIQA_BOSS_PASSWORD: "b0ss-pass" };
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A member the admin deleted cannot sign in", tiers: ["dev"], priority: "P1", note: "a new account, signed up in the test; the admin deletes it" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  const steps = [{ kind: "goto", value: "/" }, { kind: "signUp", value: "" }, { kind: "admin", value: "give plan", args: '{"plan": "team"}' }, { kind: "assert", value: "the page says Plan: team" }, { kind: "admin", value: "delete member", args: "" }, { kind: "loginRefused", value: "" }, { kind: "loginError", value: "Wrong email or password" }];
  // Two admin steps in a row that fail (an action the file has not) are the writer's to read, as a failed do is.
  const unknown = decide("admin", { action: "refund" });
  models.script("write-tests", [decide("open_session", { signUp: true }), unknown, unknown, decide("admin", { action: "give plan", args: '{"plan": "team"}' }), decide("assert", { claim: "the page says Plan: team" }), decide("admin", { action: "give plan", args: '{"plan": "gold"}' }), decide("admin", { action: "delete member" }), decide("login_again", {}), decide("login_again", { refused: true }), decide("close", {}), decide("write_test", { steps }), done("written")]);
  models.script("review-tests", [approve]);
  const asked = site.requests.length;
  const earlier = new Set(site.accounts.keys());
  const r = await runCli(["write", "--case", id], project, boss);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`\\n  ${id} round 1: writer 12 calls, session 1 call → tests/dev/e2e/shop\\.e2e\\.ts \\(7 steps, 1 recorded\\); first run passed \\(0 model calls\\); reviewer approve — fine\\n`));
  const lines = await transcriptLines();
  const [noAction, noActionAgain, gave, refused, deleted] = lines.filter((l) => l.tool === "admin");
  assert.deepEqual([noAction?.error, noActionAgain?.error], Array.from({ length: 2 }, () => 'admin failed: omniqa: admin: no action "refund" in .omniqa/admin.ts; its actions: give plan, delete member'));
  assert.match(String(gave!.result), new RegExp(`^admin "give plan": POST /api/admin/users/\\d+/plan answered HTTP 200\\nPage: ${site.url}/ — Shop$`), "what the admin API answered, and the page read again");
  assert.match(String(refused!.error), /^admin failed: omniqa: admin "give plan": POST \/api\/admin\/users\/\d+\/plan answered HTTP 422: \{"error":"no plan \\"gold\\""\}$/, "an answer that is not ok is the step's failure, with what the admin API said");
  assert.match(String(deleted!.result), /^admin "delete member": DELETE \/api\/admin\/users\/\d+ answered HTTP 200\nPage: /);
  const [again, turnedAway] = lines.filter((l) => l.tool === "login_again");
  assert.equal(again!.error, "login_again failed: could not log in as the account the test signed up: the password field is still shown (Wrong email or password)", "a deleted member signs in no more");
  assert.match(String(turnedAway!.result), /^the sign-in was refused as expected: Wrong email or password\nPage: /);
  const file = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  assert.ok(file.includes(`async ({ page, agent, logIn, signUp, admin }) => {\n  await page.goto("/");\n  const member = await signUp();\n  await admin("give plan", { plan: "team" });\n  await agent.assert("the page says Plan: team");\n  await admin("delete member");\n  const loginError = await logIn(member, { expect: "failure" });\n  expect(loginError).toMatch(/Wrong email or password/);\n});`), file);
  assert.match(models.lastPrompt("write-tests"), /\nAdmin actions \(\.omniqa\/admin\.ts\), run through the product's admin API, where "the member" is the account the test signed up: give plan \(plan: pro or team, default pro\): puts the member on a paid plan; delete member: deletes the member's account, which signs in no more\.\n/);
  // The session and the first run each signed the admin in once, on a client of its own.
  const since = site.requests.slice(asked);
  assert.equal(since.filter((request) => /^(POST|DELETE) \/api\/admin\/users\/\d+(\/plan)?$/.test(request)).length, 5, since.join(", "));
  assert.deepEqual([...site.accounts.keys()].filter((key) => !earlier.has(key)), [], "the admin deleted the session's member and the first run's");
  assert.deepEqual(await filesHolding(project, "b0ss-pass"), [], "the admin's password is nowhere in the project");
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", `${id}: `, "tests/dev/e2e/shop.e2e.ts"], project, { ...boss, OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.equal(models.calls.length, calls, "the admin test replays keyless");
});

test("write_api_test writes the sign-up endpoint through apiSignUp: a fresh account, and an account's email for the taken case; both replay keyless", async () => {
  const plan = await planOnDisk();
  const suite = plan.suites.find((s) => s.slug === "shop-api")!;
  suite.cases.push({ id: "shop-api-8", status: "planned", ...apiCase("A client POST /api/signup with a fresh email creates an account", ["dev"], true, "unique generated email") }, { id: "shop-api-9", status: "planned", ...apiCase("A client POST /api/signup with a registered email is rejected", ["dev"], true, "account free (member)") });
  await writePlan(join(project, "tests", "plan.md"), plan);
  models.script("write-tests", [decide("write_api_test", { method: "POST", path: "/api/signup", actor: "guest", status: 201 }), done("fresh")]);
  models.script("review-tests", [approve]);
  const fresh = await runCli(["write", "--case", "shop-api-8"], project);
  assert.equal(fresh.code, 0, fresh.stdout + fresh.stderr);
  assert.match(fresh.stdout, /\(POST \/api\/signup as guest \(a fresh sign-up\): 201 application\/json, keys email, ok, user; sets cookies user\); first run passed \(0 model calls\); reviewer approve/);
  models.script("write-tests", [decide("write_api_test", { method: "POST", path: "/api/signup", actor: "guest", account: "free", fields: { email: "email" }, status: 409 }), done("taken")]);
  models.script("review-tests", [approve]);
  const taken = await runCli(["write", "--case", "shop-api-9"], project);
  assert.equal(taken.code, 0, taken.stdout + taken.stderr);
  const source = await readFile(join(project, "tests", "dev", "api", "shop-api.api.ts"), "utf8");
  assert.match(source, /^\/\/ Written by omniqa write[^\n]*\nimport \{ test, expect, accountFields \} from "omniqa\/test";\nimport \{ apiLogIn, apiSignUp \} from "\.\/_auth\.ts";\n/);
  assert.match(source, /test\("shop-api-8: [^\n]*\n  const \{ response \} = await apiSignUp\(api\);\n  expect\(response\.status\(\)\)\.toBe\(201\);\n/);
  assert.match(source, /test\("shop-api-9: [^\n]*\n  const fields = accountFields\("free"\);\n  const \{ response \} = await apiSignUp\(api, \{ "email": fields\["email"\] \}\);\n  expect\(response\.status\(\)\)\.toBe\(409\);\n/);
  assert.doesNotMatch(source, /a@b\.test|omniqa_[a-z0-9]+@/, "no credential in the test");
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", "shop-api-[89]: ", "tests/dev/api/shop-api.api.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /2 passed/);
  assert.equal(models.calls.length, calls);
});

test("write_signup keeps a self-deletion teardown derived from xref.md once its trial deleted itself through it, and drops one it could not; the session's, the fixtures' and the replays' accounts are deleted after use, a refused deletion is a warning in a passing test", async () => {
  const xref = join(project, ".omniqa", "knowledge", "xref.md");
  await writeFile(xref, "# Runtime to code\n\n- DELETE /api/users/{userId} (src/routes/users.ts:12)\n");
  const signup = (await planOnDisk()).suites[0]!.cases.find((x) => x.title === "A new guest signs up with a fresh email and is signed in")!.id;
  const live = site.accounts.size;
  const fields = { email: "email", password: "password" };
  models.script("write-tests", [decide("write_signup", { method: "POST", path: "/api/signup", body: "json", fields, teardown: { method: "DELETE", path: "/api/members/{id}" } }), decide("write_signup", { method: "POST", path: "/api/signup", body: "json", fields }), decide("open_session", { signUp: true }), decide("assert", { claim: "the page says Signed in" }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "signUp", value: "" }, { kind: "assert", value: "the page says Signed in" }] }), done("w")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", signup], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const results = (await transcriptLines()).filter((l) => l.tool === "write_signup").map((l) => String(l.result));
  assert.match(results[0]!, /^sign-up written: tests\/dev\/api\/_auth\.ts \(POST \/api\/signup as a new account: 201, cookies visited, user; no teardown \(could not delete the throwaway account: DELETE \/api\/members\/\{id\} answered HTTP 404: [^\n]*\): the accounts it creates are left\)$/);
  assert.equal(results[1], "sign-up written: tests/dev/api/_auth.ts (POST /api/signup as a new account: 201, cookies visited, user; deleted through DELETE /api/users/{id})");
  assert.match(await readFile(join(project, "tests", "dev", "api", "_auth.ts"), "utf8"), /^\/\/ omniqa login: [^\n]*\n\/\/ omniqa signup: \{"method":"POST","path":"\/api\/signup","body":"json","fields":\{"email":"email","password":"password"\},"teardown":\{"method":"DELETE","path":"\/api\/users\/\{id\}","idKey":"id","fields":\{"password":"password"\}\}\}\n/);
  assert.match(r.stderr, /deleted the throwaway account: DELETE \/api\/users\/\{id\} answered HTTP 200: \{"isDeleted":true\}/, "the session's account goes when the session closes");
  assert.equal(site.accounts.size, live + 1, "only the first trial's account is left: the second trial's, the session's and the first run's are deleted");
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", `(${signup}|shop-api-[89]): `, "tests/dev/e2e/shop.e2e.ts", "tests/dev/api/shop-api.api.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /3 passed/);
  assert.equal(flat(replay.stdout).match(/ note deleted the throwaway account: DELETE \/api\/users\/\{id\} answered HTTP 200: \{"isDeleted":true\} /g)?.length, 2, "the e2e and the API sign-up; the taken email created none");
  assert.equal(site.accounts.size, live + 1, "the replays left no account");
  assert.equal(models.calls.length, calls);
  await writeFile(join(project, "tests", "signout.e2e.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("signout: a signed-out account cannot delete itself", async ({ page, signUp }) => {\n  await page.goto("/");\n  await signUp();\n  expect(await page.evaluate(() => fetch("/logout", { method: "POST" }).then((r) => r.status))).toBe(200);\n});\n');
  const warned = await runCli(["test", "tests/signout.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(warned.code, 0, `a refused deletion never fails the test: ${warned.stdout}${warned.stderr}`);
  assert.match(flat(warned.stdout), / note warning: could not delete the throwaway account: DELETE \/api\/users\/\{id\} answered HTTP 403: \{"error":"not your account"\} /);
  assert.match(await readFile(join(project, "test-results", "omniqa-run.json"), "utf8"), /"type": "omniqa",\s+"description": "omniqa: warning: could not delete the throwaway account: DELETE \/api\/users\/\{id\} answered HTTP 403/, "the warning is an annotation in the report");
  assert.equal(site.accounts.size, live + 2);
  await rm(join(project, "tests", "signout.e2e.ts"));
  await rm(xref);
});

test("a budget stop after write_test removes the unapproved draft block and its recording, leaves the plan row planned and notes the stop in state", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest adds a widget and the budget runs out", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  const sourceBefore = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  const recordingBefore = await readFile(join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8");
  // 5 writer decisions + 2 executor + 1 verifier = 8 calls: the ninth (the writer's done) trips the budget right after write_test.
  models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("never reached")]);
  const r = await runCli(["write", "--case", id, "--budget", "8"], project);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`\\n${id}: stopped\\nwritten 0, needs a human 0, failed 0, stopped at ${id}; 8 model calls \\(writer 5, sessions 3, first runs 0, reviewer 0\\)`), "the stopped case's calls are said by who asked, as a finished case's are");
  assert.match(r.stderr, new RegExp(`omniqa write: ${id}: the draft of tests/dev/e2e/shop\\.e2e\\.ts and its recording were restored \\(the budget stopped the case before its review\\)`));
  assert.equal(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), sourceBefore, "the draft block is gone, the other blocks untouched");
  assert.equal(await readFile(join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8"), recordingBefore, "the draft's recording entries are gone");
  const row = (await planOnDisk()).suites[0]!.cases.find((x) => x.id === id)!;
  assert.deepEqual([row.status, row.file], ["planned", undefined]);
  const stop = (await readState(project)).tests?.lastStop;
  assert.deepEqual([stop?.case, stop?.reason], [id, "model call budget of 8 reached (used 8); raise it with --budget"]);
  assert.match((await runCli(["status"], project)).stdout, new RegExp(`; last stop: ${id} \\(model call budget of 8 reached`));
});

test("a writer that gives up after a revised draft keeps the draft the reviewer judged: a test.fixme under why the rounds ended and that feedback, the row needs-human", async () => {
  // The case is this test's alone: the plan, the test file, its recording and the state go back to what they were, so the later tests see the project unchanged.
  const shared = ["tests/plan.md", "tests/dev/e2e/shop.e2e.ts", "tests/__recordings__/dev/e2e/shop.json", ".omniqa/state.json"].map((f) => join(project, f));
  const kept = await Promise.all(shared.map((f) => readFile(f, "utf8")));
  try {
    const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest adds a widget and the writer gives up", tiers: ["dev"], priority: "P2" }]);
    await writePlan(join(project, "tests", "plan.md"), next);
    const id = added[0]!.id;
    const before = (await readState(project)).tests;
    models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("w1"), done("cannot prove it")]);
    models.script("review-tests", [{ verdict: "revise", feedback: "prove more", evidence: "e" }]);
    const r = await runCli(["write", "--case", id], project);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const reason = "the writer finished without writing a test (done): cannot prove it; the reviewer on the draft kept: prove more";
    assert.match(r.stdout, new RegExp(`\\n${id}: needs a human: the writer finished without writing a test \\(done\\): cannot prove it; the reviewer on the draft kept: prove more \\(tests/dev/e2e/shop\\.e2e\\.ts, 11 model calls, [\\d.]+ s\\)\\nwritten 0, needs a human 1, failed 0; `));
    assert.doesNotMatch(r.stderr, /were restored/, "the draft the reviewer judged stays");
    assert.match(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), new RegExp(`\\n// needs a human: the writer finished without writing a test \\(done\\): cannot prove it; the reviewer on the draft kept: prove more\\ntest\\.fixme\\("${id}: A guest adds a widget and the writer gives up", async \\(\\{ page, agent \\}\\) => \\{\\n  await page\\.goto\\("/"\\);\\n  await agent\\.do\\("click \\\\"Add to cart\\\\""\\);\\n  await agent\\.assert\\("the cart shows one item"\\);\\n  await expect\\(page\\)\\.toHaveTitle\\(/Shop/\\);\\n\\}\\);\\n`));
    const recording = JSON.parse(await readFile(join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8")) as Record<string, Record<string, unknown>>;
    assert.equal(Object.keys(recording[`${id}: A guest adds a widget and the writer gives up`] ?? {}).length, 2, "the draft's recording stays with it");
    const row = (await planOnDisk()).suites[0]!.cases.find((x) => x.id === id)!;
    assert.deepEqual([row.status, row.file], ["needs-human", "tests/dev/e2e/shop.e2e.ts"]);
    const after = (await readState(project)).tests;
    assert.deepEqual([after?.written, after?.needsHuman], [before?.written ?? 0, (before?.needsHuman ?? 0) + 1]);
    assert.deepEqual(after?.cases?.[id], { status: "needs-human", file: "tests/dev/e2e/shop.e2e.ts", reason, at: after?.cases?.[id]?.at }, "the reason stays in state for omniqa status and the chat");
  } finally {
    await Promise.all(shared.map((f, i) => writeFile(f, kept[i]!)));
  }
});

test("a budget stop after a revised draft keeps the draft the reviewer judged for the next run: a test.fixme under the stop and that feedback with its recording, the row planned as it was, the stop noted in state", async () => {
  const shared = ["tests/plan.md", "tests/dev/e2e/shop.e2e.ts", "tests/__recordings__/dev/e2e/shop.json", ".omniqa/state.json"].map((f) => join(project, f));
  const kept = await Promise.all(shared.map((f) => readFile(f, "utf8")));
  try {
    const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest adds a widget and the budget runs out after a review", tiers: ["dev"], priority: "P2" }]);
    await writePlan(join(project, "tests", "plan.md"), next);
    const id = added[0]!.id;
    // Round 1 is 10 calls (the writer's 6 decisions, 2 of the executor, 1 of the verifier, the reviewer's): round 2's first trips the budget.
    models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("w1"), done("never reached")]);
    models.script("review-tests", [{ verdict: "revise", feedback: "prove more", evidence: "e" }]);
    const r = await runCli(["write", "--case", id, "--budget", "10"], project);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`\\n${id}: stopped\\nwritten 0, needs a human 0, failed 0, stopped at ${id}; 10 model calls \\(writer 6, sessions 3, first runs 0, reviewer 1\\)`));
    assert.match(r.stderr, new RegExp(`omniqa write: ${id}: the draft the reviewer judged stays in tests/dev/e2e/shop\\.e2e\\.ts as a test\\.fixme under its feedback, with its recording \\(the budget stopped the case in round 2\\)`));
    assert.doesNotMatch(r.stderr, /were restored/, "the work a review was paid for is not thrown away");
    assert.match(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), new RegExp(`\\n// needs a human: the budget stopped the case in round 2; the reviewer on the draft kept: prove more\\ntest\\.fixme\\("${id}: A guest adds a widget and the budget runs out after a review", async \\(\\{ page, agent \\}\\) => \\{\\n  await page\\.goto\\("/"\\);\\n  await agent\\.do\\("click \\\\"Add to cart\\\\""\\);\\n  await agent\\.assert\\("the cart shows one item"\\);\\n  await expect\\(page\\)\\.toHaveTitle\\(/Shop/\\);\\n\\}\\);\\n`));
    const recording = JSON.parse(await readFile(join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8")) as Record<string, Record<string, unknown>>;
    assert.equal(Object.keys(recording[`${id}: A guest adds a widget and the budget runs out after a review`] ?? {}).length, 2, "the draft's recording stays with it");
    const row = (await planOnDisk()).suites[0]!.cases.find((x) => x.id === id)!;
    assert.deepEqual([row.status, row.file], ["planned", undefined], "a stop is no answer about the case: the next run picks it up");
    const stop = (await readState(project)).tests?.lastStop;
    assert.deepEqual([stop?.case, stop?.reason], [id, "model call budget of 10 reached (used 10); raise it with --budget"]);
  } finally {
    await Promise.all(shared.map((f, i) => writeFile(f, kept[i]!)));
  }
});

test("a budget stop after a revised draft of a case that needed a human keeps that draft too: its row names the file, and the state the reason that is above the test now", async () => {
  const shared = ["tests/plan.md", "tests/dev/e2e/shop.e2e.ts", "tests/__recordings__/dev/e2e/shop.json", ".omniqa/state.json"].map((f) => join(project, f));
  const kept = await Promise.all(shared.map((f) => readFile(f, "utf8")));
  try {
    const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest adds a widget and the budget runs out on the second try", tiers: ["dev"], priority: "P2" }]);
    const id = added[0]!.id;
    // As an earlier run left it whose writer ended without a test: needs-human, and no file.
    next.suites[0]!.cases.find((x) => x.id === id)!.status = "needs-human";
    await writePlan(join(project, "tests", "plan.md"), next);
    const was = (await readState(project)).tests;
    models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("w1"), done("never reached")]);
    models.script("review-tests", [{ verdict: "revise", feedback: "prove more", evidence: "e" }]);
    const r = await runCli(["write", "--case", id, "--budget", "10"], project);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(`omniqa write: ${id}: the draft the reviewer judged stays in tests/dev/e2e/shop\\.e2e\\.ts as a test\\.fixme under its feedback, with its recording \\(the budget stopped the case in round 2\\)`));
    const row = (await planOnDisk()).suites[0]!.cases.find((x) => x.id === id)!;
    assert.deepEqual([row.status, row.file], ["needs-human", "tests/dev/e2e/shop.e2e.ts"]);
    const now = (await readState(project)).tests;
    const reason = "the budget stopped the case in round 2; the reviewer on the draft kept: prove more";
    assert.deepEqual(now?.cases?.[id], { status: "needs-human", file: "tests/dev/e2e/shop.e2e.ts", reason, at: now?.cases?.[id]?.at }, "omniqa status and the chat read the reason of the draft that is there");
    assert.deepEqual([now?.written, now?.needsHuman], [was?.written ?? 0, was?.needsHuman ?? 0], "a stop counts no case");
  } finally {
    await Promise.all(shared.map((f, i) => writeFile(f, kept[i]!)));
  }
});

test("a budget stop after a revised draft of a written case named again by --case keeps the test that was approved: the draft goes, the row stays written", async () => {
  const shared = ["tests/plan.md", "tests/dev/e2e/shop.e2e.ts", "tests/__recordings__/dev/e2e/shop.json", ".omniqa/state.json"].map((f) => join(project, f));
  const kept = await Promise.all(shared.map((f) => readFile(f, "utf8")));
  try {
    assert.equal((await planOnDisk()).suites[0]!.cases[0]!.status, "written", "shop-1 has its approved test");
    models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("w1"), done("never reached")]);
    models.script("review-tests", [{ verdict: "revise", feedback: "prove more", evidence: "e" }]);
    const r = await runCli(["write", "--case", "shop-1", "--budget", "10"], project);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /\nshop-1: stopped\nwritten 0, needs a human 0, failed 0, stopped at shop-1; 10 model calls \(writer 6, sessions 3, first runs 0, reviewer 1\)/);
    assert.match(r.stderr, /omniqa write: shop-1: the draft of tests\/dev\/e2e\/shop\.e2e\.ts and its recording were restored \(the budget stopped the case in round 2; its approved test stays\)/);
    assert.equal(await readFile(shared[1]!, "utf8"), kept[1], "the approved test is back, and no draft beside it");
    assert.equal(await readFile(shared[2]!, "utf8"), kept[2], "and so is its recording");
    const row = (await planOnDisk()).suites[0]!.cases[0]!;
    assert.deepEqual([row.status, row.file], ["written", "tests/dev/e2e/shop.e2e.ts"]);
  } finally {
    await Promise.all(shared.map((f, i) => writeFile(f, kept[i]!)));
  }
});

test("an HTTP 402 from the model provider stops the run at the first occurrence, names the provider and leaves the later cases untouched", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest opens the about page without credit", tiers: ["dev"], priority: "P2" }, { suite: "shop", title: "A guest reads the shop title without credit", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const [first, second] = added.map((x) => x.id) as [string, string];
  const from = models.calls.length;
  models.fail(402);
  try {
    const r = await runCli(["write", "--case", `${first},${second}`], project);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const host = new URL(models.url).host;
    assert.match(r.stdout, new RegExp(`^write: 2 cases on staging \\(desktop\\); budget 960 model calls\\n${first}: stopped\\nwritten 0, needs a human 0, failed 0, stopped at ${first}; 1 model call [^\\n]*\\ncoverage: [^\\n]*\\nomniqa write: stopped: the model provider at ${host.replace(".", "\\.")} answered HTTP 402 \\(payment required\\); top up its account, then run again: the finished cases are kept\\n$`));
    assert.equal(models.calls.length - from, 1, "one failing call, no retry, no second case");
    const rows = (await planOnDisk()).suites[0]!.cases.filter((x) => x.id === first || x.id === second);
    assert.deepEqual(rows.map((x) => x.status), ["planned", "planned"]);
    assert.match((await readState(project)).tests?.lastStop?.reason ?? "", /HTTP 402/);
  } finally {
    models.fail(undefined);
  }
});

test("a model provider that cannot be reached stops the run at the first call that fails its three tries, with the reason, and leaves that case and the later ones planned: none is marked failed", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest opens the about page while the provider is away", tiers: ["dev"], priority: "P2" }, { suite: "shop", title: "A guest reads the shop title while the provider is away", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const [first, second] = added.map((x) => x.id) as [string, string];
  const from = models.calls.length;
  models.fail("drop");
  try {
    const r = await runCli(["write", "--case", `${first},${second}`], project);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const host = new URL(models.url).host;
    assert.match(r.stdout, new RegExp(`^write: 2 cases on staging \\(desktop\\); budget 960 model calls\\n${first}: stopped\\nwritten 0, needs a human 0, failed 0, stopped at ${first}; 1 model call [^\\n]*\\ncoverage: [^\\n]*\\nomniqa write: stopped: the model provider at ${host.replace(".", "\\.")} could not be reached in 3 tries \\([^\\n]+\\); check the connection, then run again: the finished cases are kept\\n$`));
    assert.equal(models.calls.length - from, 3, "one call tried three times, no second case");
    const rows = (await planOnDisk()).suites[0]!.cases.filter((x) => x.id === first || x.id === second);
    assert.deepEqual(rows.map((x) => x.status), ["planned", "planned"]);
    const state = await readState(project);
    assert.match(state.tests?.lastStop?.reason ?? "", /could not be reached in 3 tries: /);
    assert.equal(state.tests?.cases?.[first], undefined, "no case is to blame");
  } finally {
    models.fail(undefined);
  }
});

test("a first run whose model calls met a 402 or did not reach the provider stops the run as the writer's own calls do; any other failure is the test's", () => {
  assert.equal(firstRunStop("Error: http://127.0.0.1:1/v1/chat/completions answered HTTP 402: insufficient credits")?.status, 402);
  const away = firstRunStop("Error: https://openrouter.ai/api/v1/chat/completions could not be reached in 3 tries: Connect Timeout Error (attempted address: openrouter.ai:443, timeout: 10000ms)");
  assert.ok(away instanceof ModelUnreachable);
  assert.equal(away.message, "the first run's model calls did not reach the provider: Error: https://openrouter.ai/api/v1/chat/completions could not be reached in 3 tries: Connect Timeout Error (attempted address: openrouter.ai:443, timeout: 10000ms)");
  assert.equal(unreachableStop(away), "the model provider at openrouter.ai could not be reached in 3 tries (Connect Timeout Error (attempted address: openrouter.ai:443, timeout: 10000ms)); check the connection, then run again: the finished cases are kept");
  for (const own of ["TypeError: fetch failed", "Error: omniqa: the step found no Buy button", "Error: the page could not be reached"]) assert.equal(firstRunStop(own), undefined, own);
});

test("write_api_test records the cookies a request sets or clears and the test asserts them, so a login proves its session and a logout its end", async () => {
  const plan = await planOnDisk();
  const suite = plan.suites.find((s) => s.slug === "shop-api")!;
  suite.cases.push({ id: "shop-api-10", status: "planned", ...apiCase("A client POST /login with valid credentials gets the session cookie", ["dev"], true, "account free (member)") }, { id: "shop-api-11", status: "planned", ...apiCase("A member POST /logout ends the session", ["dev"], true, "account free (member)") });
  await writePlan(join(project, "tests", "plan.md"), plan);
  models.script("write-tests", [decide("write_api_test", { method: "POST", path: "/login", actor: "guest", account: "free", fields: { email: "email", password: "password" }, status: 200 }), done("login")]);
  models.script("review-tests", [approve]);
  const login = await runCli(["write", "--case", "shop-api-10"], project);
  assert.equal(login.code, 0, login.stdout + login.stderr);
  assert.match(login.stdout, /\(POST \/login as guest: 200 application\/json, keys ok; sets cookies user\); first run passed \(0 model calls\); reviewer approve/);
  models.script("write-tests", [decide("write_api_test", { method: "POST", path: "/logout", actor: "free", status: 200 }), done("logout")]);
  models.script("review-tests", [approve]);
  const logout = await runCli(["write", "--case", "shop-api-11"], project);
  assert.equal(logout.code, 0, logout.stdout + logout.stderr);
  assert.match(logout.stdout, /\(POST \/logout as free: 200 application\/json, keys ok; clears cookies user\); first run passed/);
  assert.match(models.lastPrompt("review-tests"), /\nObserved on staging: POST \/logout as free → 200 application\/json; keys: ok; clears cookies user\n/);
  const source = await readFile(join(project, "tests", "dev", "api", "shop-api.api.ts"), "utf8");
  assert.match(source, /test\("shop-api-10: [^\n]*\n  const fields = accountFields\("free"\);\n  const response = await api\.post\("\/login", \{ data: \{ "email": fields\["email"\], "password": fields\["password"\] \} \}\);\n  expect\(response\.status\(\)\)\.toBe\(200\);\n[^\n]*\n[^\n]*\n  const cookies = \(await api\.storageState\(\)\)\.cookies\.map\(\(c\) => c\.name\);\n  expect\(cookies\)\.toEqual\(expect\.arrayContaining\(\["user"\]\)\);\n\}\);/);
  assert.match(source, /test\("shop-api-11: [^\n]*\n  await apiLogIn\(api, "free"\);\n  const response = await api\.post\("\/logout"\);\n[\s\S]*?\n  const cookies = \(await api\.storageState\(\)\)\.cookies\.map\(\(c\) => c\.name\);\n  expect\(cookies\)\.not\.toContain\("user"\);\n\}\);/);
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", "shop-api-1[01]: ", "tests/dev/api/shop-api.api.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /2 passed/);
  assert.equal(models.calls.length, calls);
});

test("write_api_test makes before requests on the test's context: the login asserted on its status and session cookie, the main request carrying the session; a before request carrying an account value or answering an error is refused, and the test replays keyless", async () => {
  const plan = await planOnDisk();
  const suite = plan.suites.find((s) => s.slug === "shop-api")!;
  suite.cases.push({ id: "shop-api-14", status: "planned", ...apiCase("A member posting valid credentials to /login gets 200 and a session cookie, then GET /api/me returns the email and plan", ["dev"], true, "account free (member)") });
  await writePlan(join(project, "tests", "plan.md"), plan);
  const me = { method: "GET", path: "/api/me", actor: "guest", account: "free", status: 200 };
  models.script("write-tests", [
    decide("write_api_test", { ...me, before: [{ method: "POST", path: "/login", body: '{"email": "a@b.test", "password": "pw"}' }] }),
    decide("list_tests", {}),
    decide("write_api_test", { ...me, before: [{ method: "POST", path: "/login", body: '{"email": "visitor@example.test", "password": "wrong-password"}' }] }),
    decide("write_api_test", { ...me, before: [{ method: "POST", path: "/login", fields: { email: "email", password: "password" } }] }),
    done("two requests"),
  ]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", "shop-api-14"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual((await transcriptLines()).filter((l) => l.tool === "write_api_test" && l.error !== undefined).map((l) => l.error), [
    "write_api_test failed: refused: the before[1] body carries an account value or a secret (an account field of product.yaml or an env value the config names): send an account's values with account and fields, read at run time and never written",
    'write_api_test failed: refused: before[1] POST /login answered 401; the answer: {"error":"bad credentials"}; a request before the main one prepares it and must succeed',
  ]);
  assert.doesNotMatch(r.stdout + r.stderr, /a@b\.test/);
  assert.match(r.stdout, /\(POST \/login → 200; sets cookies user; then GET \/api\/me as guest: 200 application\/json, keys email, plan\); first run passed \(0 model calls\); reviewer approve/);
  assert.match(models.lastPrompt("review-tests"), /\nObserved on staging: POST \/login → 200; sets cookies user; then GET \/api\/me as guest → 200 application\/json; keys: email, plan\n/);
  const source = await readFile(join(project, "tests", "dev", "api", "shop-api.api.ts"), "utf8");
  assert.match(source, /test\("shop-api-14: [^\n]*\n  const fields = accountFields\("free"\);\n  expect\(\(await api\.post\("\/login", \{ data: \{ "email": fields\["email"\], "password": fields\["password"\] \} \}\)\)\.status\(\)\)\.toBe\(200\);\n  expect\(\(await api\.storageState\(\)\)\.cookies\.map\(\(c\) => c\.name\)\)\.toEqual\(expect\.arrayContaining\(\["user"\]\)\);\n  const response = await api\.get\("\/api\/me"\);\n/);
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", "shop-api-14: ", "tests/dev/api/shop-api.api.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /1 passed/);
  assert.equal(models.calls.length, calls);
});

test("write_api_test keeps a redirect as the answer: a guest sent to the login page is written as the redirect's status and the path of its Location, the reviewer sees it and the test replays keyless", async () => {
  const plan = await planOnDisk();
  const suite = plan.suites.find((s) => s.slug === "shop-api")!;
  suite.cases.push({ id: "shop-api-20", status: "planned", ...apiCase("A guest asking for GET /account is sent to the login page", ["dev"]) });
  await writePlan(join(project, "tests", "plan.md"), plan);
  models.script("write-tests", [decide("write_api_test", { method: "GET", path: "/account", actor: "guest", status: 401 }), decide("write_api_test", { method: "GET", path: "/account", actor: "guest", status: 302 }), done("turned away")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", "shop-api-20"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal((await transcriptLines()).find((l) => l.tool === "write_api_test" && l.error !== undefined)!.error, "write_api_test failed: refused: GET /account as guest answered 302 no content type, a redirect to /login, not 401; use the observed status or change the request");
  assert.match(r.stdout, /\(GET \/account as guest: 302 no content type, redirects to \/login\); first run passed \(0 model calls\); reviewer approve/);
  assert.match(models.lastPrompt("review-tests"), /\nObserved on staging: GET \/account as guest → 302 no content type, redirects to \/login; keys: none\n/);
  const source = await readFile(join(project, "tests", "dev", "api", "shop-api.api.ts"), "utf8");
  assert.match(source, /test\("shop-api-20: [^\n]*\n  const response = await api\.get\("\/account", \{ maxRedirects: 0 \}\);\n  expect\(response\.status\(\)\)\.toBe\(302\);\n  expect\(response\.headers\(\)\["location"\]\)\.toMatch\(\/\\\/login\/\);\n\}\);/);
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", "shop-api-20: ", "tests/dev/api/shop-api.api.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /1 passed/);
  assert.equal(models.calls.length, calls);
});

test("write_api_test asserts an error answer's message with values: the whole observed text or a part the writer picks; a success, more than two fields, a missing field, a text the answer lacks and an account value are refused; the reviewer sees it and the test replays keyless", async () => {
  const plan = await planOnDisk();
  const suite = plan.suites.find((s) => s.slug === "shop-api")!;
  suite.cases.push({ id: "shop-api-12", status: "planned", ...apiCase("A guest GET /api/me gets a login-required error", ["dev"]) }, { id: "shop-api-13", status: "planned", ...apiCase("A client POST /api/signup with a registered email gets an already-registered error", ["dev"], true, "account free (member)") });
  await writePlan(join(project, "tests", "plan.md"), plan);
  // A read between the refusals: two tool errors in a row end a writer's run.
  const read = decide("read_endpoints", { prefix: "/api" });
  models.script("write-tests", [decide("write_api_test", { method: "GET", path: "/api/items", actor: "guest", values: { items: "" } }), read, decide("write_api_test", { method: "GET", path: "/api/me", actor: "guest", values: { a: "", b: "", c: "" } }), read, decide("write_api_test", { method: "GET", path: "/api/me", actor: "guest", values: { message: "" } }), read, decide("write_api_test", { method: "GET", path: "/api/me", actor: "guest", values: { error: "forbidden" } }), read, decide("write_api_test", { method: "GET", path: "/api/me", actor: "guest", values: { error: "" } }), done("me")]);
  models.script("review-tests", [approve]);
  const me = await runCli(["write", "--case", "shop-api-12"], project);
  assert.equal(me.code, 0, me.stdout + me.stderr);
  assert.match(me.stdout, /\(GET \/api\/me as guest: 401 application\/json, keys error; error contains "login required"\); first run passed \(0 model calls\); reviewer approve/);
  assert.deepEqual((await transcriptLines()).filter((l) => l.tool === "write_api_test" && l.error !== undefined).map((l) => l.error), [
    "write_api_test failed: refused: values assert the fields of an error answer (4xx or 5xx), and GET /api/items answered 200: its status and keys prove a success",
    "write_api_test failed: refused: values takes one or two fields of the error answer, not 3",
    'write_api_test failed: refused: the answer has no text field "message" (keys: error)',
    'write_api_test failed: refused: the answer\'s error is "login required", which does not contain "forbidden"',
  ]);
  assert.match(models.lastPrompt("review-tests"), /\nObserved on staging: GET \/api\/me as guest → 401 application\/json; keys: error; error contains "login required"\n/);
  const registered = { method: "POST", path: "/api/signup", actor: "guest", account: "free", fields: { email: "email" }, status: 409 };
  models.script("write-tests", [decide("write_api_test", { ...registered, values: { error: "" } }), decide("write_api_test", { ...registered, values: { error: "already registered" } }), done("taken")]);
  models.script("review-tests", [approve]);
  const taken = await runCli(["write", "--case", "shop-api-13"], project);
  assert.equal(taken.code, 0, taken.stdout + taken.stderr);
  assert.equal((await transcriptLines()).find((l) => l.tool === "write_api_test")!.error, "write_api_test failed: refused: the answer's error cannot be asserted: it carries an account value; pass a part of it without that");
  const source = await readFile(join(project, "tests", "dev", "api", "shop-api.api.ts"), "utf8");
  assert.match(source, /test\("shop-api-12: [^\n]*\n  const response = await api\.get\("\/api\/me"\);\n[\s\S]*?\n  expect\(\(await response\.json\(\)\)\["error"\]\)\.toContain\("login required"\);\n\}\);/);
  assert.match(source, /test\("shop-api-13: [\s\S]*?\n  expect\(\(await response\.json\(\)\)\["error"\]\)\.toContain\("already registered"\);\n\}\);/);
  assert.doesNotMatch(source, /a@b\.test/, "no account value in the test");
  assert.match(await loadSkill("review-tests"), /title names an error/);
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", "shop-api-1[23]: ", "tests/dev/api/shop-api.api.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /2 passed/);
  assert.equal(models.calls.length, calls);
});

test("the writer's progress lines redact the account values: a verifier that quotes the email a failed login left in the form never prints it", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A member's email is never printed by the writer", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  models.script("verifier", [{ holds: false, evidence: "", reasoning: "the Email field still shows a@b.test" }]);
  models.script("write-tests", [decide("open_session", {}), decide("assert", { claim: "an error is shown" }), decide("close", {}), done("could not prove it with a@b.test")]);
  const r = await writeGivingUp(["--case", id]);
  assert.match(r.stderr, /assert failed: assertion failed at step 1 \("an error is shown"\) on desktop: the Email field still shows \[redacted\]/);
  assert.match(r.stdout, /could not prove it with \[redacted\]/);
  assert.doesNotMatch(r.stdout + r.stderr, /a@b\.test/);
  models.script("verifier", []);
});

test("a user-added case (knowledge user-added, no routes) is written like any other; its prompt carries the suite's other cases' anchors instead of its own", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest sees the footer links", tiers: ["dev"], priority: "P2", note: "scroll to the bottom first" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  models.script("write-tests", [decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }] }), done("w")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", id], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`\\n${id}: written tests/dev/e2e/shop\\.e2e\\.ts \\(`));
  assert.match(models.lastPrompt("write-tests"), /preconditions: scroll to the bottom first\.\nKnowledge: user-added \(added by the user without anchors; the suite's other cases cite: crawl\/home\.md › Page; routes \/\)\. Routes: none\.\n/);
  const row = (await planOnDisk()).suites[0]!.cases.find((x) => x.id === id)!;
  assert.deepEqual([row.status, row.file, row.knowledge], ["written", "tests/dev/e2e/shop.e2e.ts", ["user-added"]]);
});

test("a case whose group the environment never replays (noReplay): the writer's task and the reviewer's facts say so and what its asserts may claim, and its first run is the model's; a case of another group, one that has the tag second and an API case are told nothing", async (t) => {
  const productFile = join(project, ".omniqa", "product.yaml");
  const productYaml = await readFile(productFile, "utf8");
  await writeFile(productFile, productYaml.replace("explore: true, replay: true }", 'explore: true, replay: true, noReplay: ["@chat"] }'));
  t.after(() => writeFile(productFile, productYaml));
  const { plan: next, added } = addCases(await planOnDisk(), [
    { suite: "shop", title: "A guest asks for a widget and is answered", tiers: ["dev"], priority: "P2", tags: ["@chat"] },
    { suite: "shop", title: "A guest finds the shop by its title", tiers: ["dev"], priority: "P2", tags: ["@home"] },
  ]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const line = "Never replayed: @chat is in noReplay on staging, so the model walks this test on every run: an assert may claim what a generated result holds, and its evidence need not hold on the next visit.";
  /** What the writer and the reviewer were told of it last. */
  const told = () => ["write-tests", "review-tests"].map((role) => models.lastPrompt(role).split("\n").filter((l) => l.startsWith("Never replayed")));

  models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")]);
  models.script("review-tests", [approve]);
  const walked = await runCli(["write", "--case", added[0]!.id], project);
  assert.equal(walked.code, 0, walked.stdout + walked.stderr);
  assert.match(walked.stdout, /\(4 steps, 2 recorded\); first run passed \(2 model calls\); reviewer approve/, "the recording is there, and the model plans the click and judges the claim all the same");
  assert.deepEqual(told(), [[line], [line]]);

  models.script("write-tests", [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")]);
  models.script("review-tests", [approve]);
  const replayed = await runCli(["write", "--case", added[1]!.id], project);
  assert.equal(replayed.code, 0, replayed.stdout + replayed.stderr);
  assert.match(replayed.stdout, /\(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve/);
  assert.deepEqual(told(), [[], []]);

  const { environments } = parseProduct('name: Shop\nenvironments:\n  staging: { url: https://shop.test, noReplay: ["@chat"] }\n', {});
  const facts = (over: Partial<PlanCase>) => caseFacts({ suite: next.suites[0]!, case: { ...added[0]!, ...over } }, { envName: "staging", environment: environments.staging! }).split("\n").slice(2);
  assert.deepEqual([facts({}), facts({ tags: ["@home", "@chat"] }), facts({ tags: undefined }), facts({ type: "api" })], [[line], [], [], []]);
});

test("write_test refuses a do the session walked as a navigation to an address, which the do says at once, so the writer clicks the link a user follows", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest follows the About link from the shop", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  // The claim is this test's own: two steps in a row that an approved test of the project has word for word would be made a steps function, which is another test's matter.
  const opened = [{ kind: "goto", value: "/" }, { kind: "do", value: "open the about page" }, { kind: "assert", value: "about us is shown to a guest" }];
  const clicked = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "about us is shown to a guest" }];
  models.script("executor", [{ verb: "navigate", ref: "", value: "/about", reason: "open its address" }]);
  models.script("write-tests", [decide("open_session", {}), decide("do", { intent: "open the about page" }), decide("assert", { claim: "about us is shown to a guest" }), decide("close", {}), decide("write_test", { steps: opened }), ...SESSION('click "About"', "about us is shown to a guest"), decide("write_test", { steps: clicked }), done("w")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", id], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual((await transcriptLines()).filter((l) => l.tool === "write_test" && l.error !== undefined).map((l) => l.error), ['write_test failed: refused: step 2 ("open the about page") was walked as navigate to /about, not a click: reach that page the way a user does (click the link or button that leads there, opening the menu that hides it first), or start the test there with its one goto']);
  // Said at the step too, where the walk can turn back: write_test speaks once the whole flow is walked, and every step after this one was paid for by then.
  const walked = (await transcriptLines()).filter((l) => l.tool === "do").map((l) => String(l.result));
  assert.match(walked[0]!, /\nPage: http:\/\/127\.0\.0\.1:\d+\/about — About\nThis step was walked as navigate to \/about, not a click, and write_test refuses a test with such a step: reach that page the way a user does \(click the link or button that leads there, opening the menu that hides it first\), or start the test there with its one goto$/);
  assert.doesNotMatch(walked[1]!, /was walked as navigate/);
  assert.match(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), new RegExp(`test\\("${id}: [^\\n]*\\n  await page\\.goto\\("/"\\);\\n  await agent\\.do\\("click \\\\"About\\\\""\\);\\n  await agent\\.assert\\("about us is shown to a guest"\\);\\n\\}\\);`));
  assert.match(r.stdout, new RegExp(`\\n${id}: written tests/dev/e2e/shop\\.e2e\\.ts \\(`));
});

test("open_session opens the path the test's goto opens (a path on the environment only), so the session walks the test's own steps and the recording carries over", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest reads the about page", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  models.script("write-tests", [decide("open_session", { path: "https://elsewhere.test/" }), decide("open_session", { path: "/about" }), decide("assert", { claim: "about us is shown" }), decide("close", {}), decide("open_session", { path: "/\\elsewhere.test/" }), decide("write_test", { steps: [{ kind: "goto", value: "/about" }, { kind: "assert", value: "about us is shown" }] }), done("w")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", id], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const sessions = (await transcriptLines()).filter((l) => l.tool === "open_session");
  assert.equal(sessions[0]!.error, 'open_session failed: path must be a path on the environment starting with /, not "https://elsewhere.test/"');
  assert.match(String(sessions[1]!.result), /\nPage: http:\/\/127\.0\.0\.1:\d+\/about — About$/);
  // A slash and a backslash start a path as two slashes do, and name another host.
  assert.equal(sessions[2]!.error, 'open_session failed: path must be a path on the environment starting with /, not "/\\\\elsewhere.test/"');
  assert.match(r.stdout, new RegExp(`\\n  ${id} round 1: writer \\d+ calls, session 1 call → tests/dev/e2e/shop\\.e2e\\.ts \\(2 steps, 1 recorded\\); first run passed \\(0 model calls\\); reviewer approve`));
});

test("assert evidence quoting the account's email lands in the recording redacted, from the session and from the first run, and the test still replays keyless", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A member sees who is logged in", tiers: ["dev"], priority: "P2", note: "account free (member)" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  const claim = "the header says who is logged in";
  models.script("write-tests", [decide("open_session", { account: "free" }), decide("assert", { claim }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "login", value: "free" }, { kind: "assert", value: "the header says Logged in as a@b.test" }] }), decide("list_tests", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "login", value: "free" }, { kind: "assert", value: claim }, { kind: "assert", value: "the page names the logged in member" }] }), done("w")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", id], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const lines = await transcriptLines();
  assert.equal(lines.find((l) => l.tool === "write_test" && l.error !== undefined)!.error, 'write_test failed: refused: step 3: it carries an account value or a secret (an account field of product.yaml or an env value the config names): describe it instead ("the header shows the signed-in member\'s email"), never quote it');
  assert.match(r.stdout, new RegExp(`\\n  ${id} round 1: [^\\n]*\\(4 steps, 1 recorded\\); first run passed \\(1 model call\\)`), "the session's assert carried over, the first run verified the other");
  const recording = await readFile(join(project, "tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8");
  assert.equal(recording.match(/"evidence": "Logged in as \[redacted\]"/g)?.length, 2, "the session's evidence and the first run's");
  assert.doesNotMatch(recording + (await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8")), /a@b\.test/);
  const calls = models.calls.length;
  const replay = await runCli(["test", "--grep", `${id}: `, "tests/dev/e2e/shop.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.equal(models.calls.length, calls);
});

test("write_api_test refuses a path or a body carrying an account value or a secret: account and fields send them at run time", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop-api", title: "A guest GET /api/items lists the items again", type: "api", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const id = added[0]!.id;
  models.script("write-tests", [decide("write_api_test", { method: "GET", path: "/api/items?owner=a@b.test", actor: "guest" }), decide("list_tests", {}), decide("write_api_test", { method: "POST", path: "/api/cart", actor: "free", body: '{"email": "a@b.test"}' }), done("gave up")]);
  const r = await writeGivingUp(["--case", id]);
  assert.deepEqual((await transcriptLines()).filter((l) => l.tool === "write_api_test").map((l) => l.error), ["write_api_test failed: refused: the path carries an account value or a secret (an account field of product.yaml or an env value the config names): send an account's values with account and fields, read at run time and never written", "write_api_test failed: refused: the body carries an account value or a secret (an account field of product.yaml or an env value the config names): send an account's values with account and fields, read at run time and never written"]);
  assert.doesNotMatch(r.stdout + r.stderr, /a@b\.test/);
});

test("a prod case is written and first-run on the production-tier environment when it explores, persists through a pull request, and omniqa test --tier prod explores there without --allow-explore", async () => {
  const yaml = join(project, ".omniqa", "product.yaml");
  const productYaml = await readFile(yaml, "utf8");
  const planText = await readFile(join(project, "tests", "plan.md"), "utf8");
  // No prod test is written yet: the folder is this test's to make, and to take away.
  const title = "A guest reads the about page on production";
  try {
    await writeFile(yaml, productYaml.replace("tier: production, explore: false, mutations: false", "tier: production, replay: true, mutations: false"));
    const plan = await planOnDisk();
    const id = `shop-${Math.max(...plan.suites[0]!.cases.map((x) => Number(x.id.split("-").at(-1)))) + 1}`;
    plan.suites[0]!.cases.push({ id, status: "planned", ...pc(title, "P1", ["prod"]) });
    await writePlan(join(project, "tests", "plan.md"), plan);
    const dry = await runCli(["write", "--dry-run", "--case", `shop-6,${id}`], project);
    assert.equal(dry.stdout, `write: 2 cases on prod and staging (desktop); budget 960 model calls\n  ${id} P1 prod e2e → tests/prod/e2e/shop.e2e.ts: ${title} (on prod)\n  shop-6 P2 dev e2e → tests/dev/e2e/shop.e2e.ts: A guest opens about (on staging)\ndry run: nothing written\n`, dry.stderr);
    const steps = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "the page says About us" }, { kind: "expectTitle", value: "About" }];
    models.script("write-tests", [...SESSION('click "About"', "the page says About us"), decide("write_test", { steps }), done("written")]);
    models.script("review-tests", [approve]);
    const r = await runCli(["write", "--case", id, "--persist"], project);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`^write: 1 case on prod \\(desktop\\); budget 480 model calls\\n(?:  omniqa: explored on production [^\\n]*\\n)*  ${id} round 1: writer \\d+ calls, session 3 calls → tests/prod/e2e/shop\\.e2e\\.ts \\(4 steps, 2 recorded\\); first run passed \\(0 model calls\\); reviewer approve — fine\\n${id}: written tests/prod/e2e/shop\\.e2e\\.ts`));
    assert.match(r.stderr, /omniqa persist: opening a pull request needs a git host/, "a case written on production reaches git through a pull request only");
    const explorations = [`omniqa: explored on production (prod): step 1 ${JSON.stringify('click "About"')}`, `omniqa: explored on production (prod): step 2 ${JSON.stringify("the page says About us")}`];
    assert.ok(r.stdout.includes(`budget 480 model calls\n  ${explorations.join("\n  ")}\n  ${id} round 1: `), `every step the session explored on production is printed, and lands in the write's lines (the pull request body): ${r.stdout}`);
    const firstRun = (await readState(project)).lastRuns?.at(-1);
    assert.deepEqual([firstRun?.environment, firstRun?.passed, firstRun?.productionSteps], ["prod", 1, explorations], "the first run on production is recorded with the steps its session explored there");
    assert.match(String((await transcriptLines()).find((l) => l.tool === "open_session")!.result), /^opened prod \(/);
    assert.match(models.lastPrompt("write-tests"), /The session and the first run happen on prod \([^)]+\), the prod tier\. Production is read-only: /);
    assert.match(await readFile(join(project, "tests", "prod", "e2e", "shop.e2e.ts"), "utf8"), new RegExp(`test\\("${id}: ${title}", async`));
    assert.equal((await planOnDisk()).suites[0]!.cases.find((x) => x.id === id)!.status, "written");
    const recordingFile = join(project, "tests", "__recordings__", "prod", "e2e", "shop.json");
    const recording = JSON.parse(await readFile(recordingFile, "utf8")) as Record<string, unknown>;
    delete recording[`${id}: ${title}`];
    await writeFile(recordingFile, `${JSON.stringify(recording, null, 2)}\n`);
    const calls = models.calls.length;
    const explored = await runCli(["test", "--tier", "prod", "--grep", `${id}: `, "tests/prod/e2e/shop.e2e.ts", "--persist"], project);
    assert.equal(explored.code, 1, explored.stdout + explored.stderr);
    assert.match(explored.stdout, /\n  Tests {8}1 passed\n/);
    assert.ok(models.calls.length > calls, "--tier prod follows the environment's explore: the steps were planned there again");
    assert.match(explored.stdout, new RegExp(`\\n  Explored {5}${explorations.length} steps on prod, a production-tier environment\\n`), "the run's summary counts the steps explored there; their lines are the report's and the pull request's");
    assert.deepEqual((await readState(project)).lastRuns?.at(-1)?.productionSteps, explorations, "the run summary keeps them; omniqa status prints them");
    const healLog = await readFile(join(project, "test-results", "omniqa-heals.log"), "utf8");
    assert.ok(explorations.every((line) => healLog.includes(line)), "the heal log, the body of the pull request a --persist opens, carries them");
    assert.match(explored.stderr, /omniqa persist: opening a pull request needs a git host/, "a run on production persists through a pull request");
    assert.match(await readFile(recordingFile, "utf8"), new RegExp(`${id}: ${title}`));
  } finally {
    await writeFile(yaml, productYaml);
    // The case leaves with its test: its number is free for the next case only once no test carries it.
    await writeFile(join(project, "tests", "plan.md"), planText);
    await rm(join(project, "tests", "prod"), { recursive: true, force: true });
    await rm(join(project, "tests", "__recordings__", "prod"), { recursive: true, force: true });
  }
});

test("the default budget covers the worst case, each of the three rounds of every selected case at its cap of 160 model calls, so no run needs --budget; --budget lowers it", async () => {
  const planText = await readFile(join(project, "tests", "plan.md"), "utf8");
  try {
    await writePlan(join(project, "tests", "plan.md"), buildPlan({ suites: [{ slug: "big", title: "Big", cases: Array.from({ length: 36 }, (_, i) => pc(`A guest reads page ${i + 1}`, "P1", ["dev"])) }] }, { product: "Shop", date: "2026-10-22" }));
    const dry = await runCli(["write", "--dry-run"], project);
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /^write: 36 cases on staging \(desktop\); budget 17280 model calls\n/);
    assert.match((await runCli(["write", "--dry-run", "--case", "big-1,big-2"], project)).stdout, /^write: 2 cases on staging \(desktop\); budget 960 model calls\n/);
    assert.match((await runCli(["write", "--dry-run", "--budget", "500"], project)).stdout, /^write: 36 cases on staging \(desktop\); budget 500 model calls\n/);
  } finally {
    await writeFile(join(project, "tests", "plan.md"), planText);
  }
});

test("a round that reaches the cap of 160 model calls ends its case and the run goes on: the draft the reviewer judged is kept as a test.fixme, the later unreviewed one is gone", async () => {
  const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest adds a widget before the capped case", tiers: ["dev"], priority: "P2" }, { suite: "shop", title: "A guest looks around until the round's cap ends it", tiers: ["dev"], priority: "P2" }]);
  await writePlan(join(project, "tests", "plan.md"), next);
  const [fine, capped] = added.map((x) => x.id) as [string, string];
  // The first case is written in 10 calls. The second gets a revise for its first draft (a round of 3 calls), and its second round writes another one (1) and opens a session (1) that never ends:
  // every do costs its decision and the 8 executor calls of the step budget (seven refs the table does not have, then done), so 17 of them make 155 calls of that round and
  // the eighteenth is cut off inside: its decision and four executor calls are the round's 156th to its 160th, the next is refused.
  const look = [...Array.from({ length: 7 }, () => ({ verb: "click", ref: "e99", value: "", reason: "again" })), { verb: "done", ref: "", value: "", reason: "looked" }];
  models.script("executor", [{ verb: "click", ref: "e2", value: "", reason: "the button" }, { verb: "done", ref: "", value: "", reason: "added" }, ...Array.from({ length: 20 }, () => look).flat()]);
  models.script("write-tests", [
    // The first case's claim is its own: two steps in a row that an approved test of the project has word for word would be made a steps function, with a call of its own.
    ...SESSION('click "Add to cart"', "the cart shows one item before the cap"), decide("write_test", { steps: STEPS.map((s) => (s.kind === "assert" ? { ...s, value: "the cart shows one item before the cap" } : s)) }), done("written"),
    decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }] }), done("w1"),
    decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "expectUrl", value: "/" }] }), decide("open_session", {}), ...Array.from({ length: 20 }, () => decide("do", { intent: "look around" })),
  ]);
  models.script("review-tests", [approve, { verdict: "revise", feedback: "prove more", evidence: "e" }]);
  const from = models.calls.length;
  const r = await runCli(["write", "--case", `${fine},${capped}`], project);
  models.script("executor", []);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^write: 2 cases on staging \\(desktop\\); budget 960 model calls\\n[^\\n]+\\n${fine}: written tests/dev/e2e/shop\\.e2e\\.ts \\(10 model calls, [\\d.]+ s\\)\\n[^\\n]+reviewer revise — prove more\\n${capped}: needs a human: round 2 reached its cap of 160 model calls; the reviewer on the draft kept: prove more \\(tests/dev/e2e/shop\\.e2e\\.ts, 163 model calls, [\\d.]+ s\\)\\nwritten 1, needs a human 1, failed 0; 173 model calls \\(writer \\d+, sessions \\d+, first runs 0, reviewer 2\\) in [\\d.]+ s; tokens 17,300 in \\(15,570 read from cache\\), 1,730 out\\n1 needs a human: omniqa chat explains them \\(the reasons are in omniqa status, the whole run in \\.omniqa/runs/[^\\n]+-write\\.jsonl\\)\\ncoverage: `));
  assert.equal(models.calls.length - from, 173, "the capped round made exactly 160 calls, the first round's 3 not among them: its 161st was refused before it reached the provider");
  assert.match(r.stderr, new RegExp(`omniqa write: ${capped}: do failed: round 2 reached its cap of 160 model calls\\n`), "the cap met inside the session is a tool error, like the budget; a kernel step line is progress under the case id");
  const source = await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");
  assert.match(source, new RegExp(`\\n// needs a human: round 2 reached its cap of 160 model calls; the reviewer on the draft kept: prove more\\ntest\\.fixme\\("${capped}: [^\\n]+\\n  await page\\.goto\\("/"\\);\\n  await expect\\(page\\)\\.toHaveTitle\\(/Shop/\\);\\n\\}\\);\\n`), "the first draft, which the reviewer judged; the second was never reviewed and is gone");
  const row = (await planOnDisk()).suites[0]!.cases.find((x) => x.id === capped)!;
  assert.deepEqual([row.status, row.file], ["needs-human", "tests/dev/e2e/shop.e2e.ts"]);
  assert.notEqual((await readState(project)).tests?.lastStop?.case, capped, "a capped case ends; it is not a stop of the run");
});

test("each round has the cap of 160 model calls to itself, and it is the writer's and its session's: a case whose three rounds each spent most of it is written in the third; a draft whose first run passed is judged though its round is at the cap; a writer that reaches the cap ends its case with no test", async () => {
  const titles = ["A guest walks a long flow in three rounds", "A guest walks a flow whose first run ends at the cap", "A guest looks around until the round ends", "A guest has a test and looks around until the round ends"];
  const { plan: next, added } = addCases(await planOnDisk(), titles.map((title) => ({ suite: "shop", title, tiers: ["dev"], priority: "P2" })));
  await writePlan(join(project, "tests", "plan.md"), next);
  const env = runEnv(project, { heal: false });
  const config = await loadConfig(project);
  const product = await loadProduct(project, env);
  const budget = budgeted(createModels(config.models, { env }), 1_000);
  const transcript = await openTranscript(join(project, ".omniqa", "runs"), transcriptName("write"));
  const lines: string[] = [];
  const writer = await createWriter({ cwd: project, env, config, product, envName: "staging", environment: product.environments.staging!, project: "desktop", budget, transcript, out: (line) => lines.push(line), log: () => undefined, progress: () => undefined });
  const write = (n: number) => writer.writeCase(selectCases(next, { case: added[n]!.id })[0]!);
  /** An answer of the writer after `spent` more calls of its round: they are charged to the budget, as a first run's are, so a round is as long as a real product's and no browser walks it. */
  const spending = (spent: number, answer: unknown) => () => {
    budget.charge(spent);
    return answer;
  };
  const wrote = (spent: number, ...steps: { kind: string; value: string }[]) => spending(spent, decide("write_test", { steps: [{ kind: "goto", value: "/" }, ...steps] }));
  const title = { kind: "expectTitle", value: "Shop" };

  // A round whose first run fails, one that the reviewer sends back, one that it approves.
  models.script("write-tests", [wrote(157, { kind: "assert", value: "zebras graze" }), done("w1"), wrote(137, title), done("w2"), wrote(137, title, { kind: "expectUrl", value: "/" }), done("w3")]);
  models.script("review-tests", [{ verdict: "revise", feedback: "check the address too", evidence: "e" }, approve]);
  const long = await write(0);
  assert.deepEqual([long.status, long.rounds, long.by], ["written", 3, { writer: 159 + 139 + 139, session: 0, run: 1, reviewer: 2 }], lines.join("\n"));

  // The writer's 159 calls and the one of its first run, which passed, are the cap: the reviewer's comes after it.
  models.script("write-tests", [wrote(157, { kind: "assert", value: "the cart is shown" }), done("w1")]);
  models.script("review-tests", [approve]);
  const judged = await write(1);
  assert.deepEqual([judged.status, judged.rounds, judged.by], ["written", 1, { writer: 159, session: 0, run: 1, reviewer: 1 }], lines.join("\n"));

  // The writer's own 161st call is refused, whether it has written a test by then or not.
  for (const [n, answer] of [[2, spending(159, decide("list_tests", {}))], [3, wrote(159, title)]] as const) {
    models.script("write-tests", [answer]);
    const ended = await write(n);
    assert.deepEqual([ended.status, ended.file, ended.rounds, ended.by], ["needs-human", undefined, 1, { writer: 160, session: 0, run: 0, reviewer: 0 }], lines.join("\n"));
    assert.match(lines.at(-1)!, new RegExp(`^${ended.id}: needs a human: round 1 reached its cap of 160 model calls \\(no test, 160 model calls, [\\d.]+ s\\)$`));
  }
  await writer.close();
  assert.doesNotMatch(await readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), new RegExp(`${added[3]!.id}: `), "a draft that had no first run and no review is gone");
});

test("a long flow has room in one writer round: 40 decisions before write_test still write the test (a round used to end at 32)", async () => {
  const shared = ["tests/plan.md", "tests/dev/e2e/shop.e2e.ts", "tests/__recordings__/dev/e2e/shop.json", ".omniqa/state.json"].map((f) => join(project, f));
  const kept = await Promise.all(shared.map((f) => readFile(f, "utf8")));
  try {
    const { plan: next, added } = addCases(await planOnDisk(), [{ suite: "shop", title: "A guest sees the shop title after a long look", tiers: ["dev"], priority: "P2" }]);
    await writePlan(join(project, "tests", "plan.md"), next);
    const id = added[0]!.id;
    models.script("write-tests", [...Array.from({ length: 38 }, () => decide("read_case", {})), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "expectTitle", value: "Shop" }] }), done("long")]);
    models.script("review-tests", [approve]);
    const r = await runCli(["write", "--case", id], project);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`\\n  ${id} round 1: writer 40 calls, session 0 calls → tests/dev/e2e/shop\\.e2e\\.ts \\(2 steps, 0 recorded\\); first run passed \\(0 model calls\\); reviewer approve — fine\\n${id}: written tests/dev/e2e/shop\\.e2e\\.ts \\(41 model calls, [\\d.]+ s\\)\\n`));
  } finally {
    await Promise.all(shared.map((f, i) => writeFile(f, kept[i]!)));
  }
});

test("writeCases sends the kernel's steps, the session's lines and the first run's output to progress under the case's id, and keeps log for what must stay", async () => {
  models.script("write-tests", [decide("list_tests", {}), ...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")]);
  models.script("review-tests", [approve]);
  const progress: string[] = [];
  const log: string[] = [];
  const summary = await writeCases(project, runEnv(project, { heal: false }), { filter: { case: "shop-1" }, out: () => undefined, log: (l) => log.push(l), progress: (l) => progress.push(l) });
  assert.equal(summary.results[0]?.status, "written", summary.lines.join("\n"));
  assert.deepEqual(log, []);
  assert.ok(progress.every((l) => l.startsWith("shop-1: ")), progress.join("\n"));
  assert.match(progress.join("\n"), /^shop-1: list_tests: ok in \d+ ms\n/);
  for (const re of [/^shop-1: open_session: ok in \d+ ms$/, /^shop-1: do: ok in \d+ ms$/, /^shop-1: close: ok in \d+ ms$/]) assert.ok(progress.some((l) => re.test(l)), `${re}\n${progress.join("\n")}`);
});

test("omniqa write does not replace another case's test: a block under the case's id with another title fails the case before any model call, and the block stays", async () => {
  const own = await fakeProject(site.url, models);
  await writePlan(join(own, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [pc("A guest opens about", "P1", ["dev"])] }] }, { product: "Shop", date: "2026-10-22" }));
  // What a re-plan of an older version left: the row shop-1 is a new case, and shop-1's reviewed test is still in the file.
  const reviewed = '// Written by omniqa write from tests/plan.md; edit freely, the recordings live in __recordings__/.\nimport { test, expect } from "omniqa/test";\n\ntest("shop-1: A guest adds a widget to the cart", async ({ page }) => {\n  await page.goto("/");\n});\n';
  await mkdir(join(own, "tests", "dev", "e2e"), { recursive: true });
  await writeFile(join(own, "tests", "dev", "e2e", "shop.e2e.ts"), reviewed);
  const from = models.calls.length;
  const r = await runCli(["write", "--case", "shop-1"], own);
  assert.match(r.stdout, /\nshop-1: failed: tests\/dev\/e2e\/shop\.e2e\.ts holds a test titled "shop-1: A guest adds a widget to the cart" under this case's id, and this case is "shop-1: A guest opens about": another case's test is not replaced\. Give that test the id and title of its own row in tests\/plan\.md, or remove it when it has none, then write shop-1 again\nwritten 0, needs a human 0, failed 1; 0 model calls /, r.stdout + r.stderr);
  assert.equal(models.calls.length, from, "no model is asked");
  assert.equal(await readFile(join(own, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), reviewed, "the reviewed test is as it was");
  assert.equal(parsePlan(await readFile(join(own, "tests", "plan.md"), "utf8")).suites[0]!.cases[0]!.status, "planned");
});

test("a test written again keeps the tags its file has: one a hand renamed, one a hand added, none where a hand took them out; a new test takes its row's", () => {
  const c = { id: "auth-1", title: "A member signs in", type: "e2e", priority: "P0", tiers: ["dev"], tags: ["@auth"], mutating: true, preconditions: "", knowledge: [], routes: [], status: "planned" } as PlanCase;
  const block = renderE2eTest(c, [{ kind: "goto", value: "/login" }]);
  assert.match(block, /^test\("auth-1: A member signs in", \{ tag: \["@auth"\] \}, async \(\{ page \}\) => \{$/m);
  const fresh = upsertTest(undefined, "auth-1", block, "e2e");
  assert.match(fresh, /\ntest\("auth-1: A member signs in", \{ tag: \["@auth"\] \}, async/);
  const renamed = fresh.replace('{ tag: ["@auth"] }', '{ tag: ["@login", "@smoke"] }');
  assert.match(upsertTest(renamed, "auth-1", block, "e2e"), /\ntest\("auth-1: A member signs in", \{ tag: \["@login", "@smoke"\] \}, async/);
  const bare = fresh.replace('{ tag: ["@auth"] }, ', "");
  const fixme = upsertTest(bare, "auth-1", renderE2eTest(c, [{ kind: "goto", value: "/" }], "the page changed"), "e2e");
  assert.match(fixme, /\n\/\/ needs a human: the page changed\ntest\.fixme\("auth-1: A member signs in", async \(\{ page \}\) => \{\n {2}await page\.goto\("\/"\);/, "its body is the new one, its options the file's");
  assert.equal(withTags(block, []), block.replace('{ tag: ["@auth"] }, ', ""));
  assert.equal(withTags('test("a: \\"quoted\\" title", async ({ page }) => {\n});', ["@x"]), 'test("a: \\"quoted\\" title", { tag: ["@x"] }, async ({ page }) => {\n});');
  // Another test of the file is not touched.
  const two = upsertTest(renamed, "auth-2", renderE2eTest({ ...c, id: "auth-2", title: "A member signs out", tags: ["@auth"] }, [{ kind: "goto", value: "/" }]), "e2e");
  assert.match(two, /\{ tag: \["@login", "@smoke"\] \}, async[\s\S]*\ntest\("auth-2: A member signs out", \{ tag: \["@auth"\] \}, async/);
});

test("a case is walked and first-run on the first of its devices: one that runs on the phone alone is written there, its test carries the mark and runs on no other project; --project names a device the case must run on", async () => {
  const own = await fakeProject(site.url, models);
  const config = join(own, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace('// { name: "mobile", device: "iPhone 17" }', '{ name: "mobile", device: "iPhone 17" }'));
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: { desktop: true, mobile: true } }\n`);
  await mkdir(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(own, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n### Page\n\n- route: /\n- url: ${site.url}/\n- title: Shop\n\n### Elements\n\ne1 | link | About\ne2 | button | Add to cart\n`);
  const plan = buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [pc("A guest adds a widget to the cart", "P0", ["dev"], true), pc("A guest reaches the about page", "P1", ["dev"])].map((one) => drafted(one)) }] }, { product: "Shop", date: "2026-12-13" }, ["desktop", "mobile"]);
  plan.suites[0]!.cases[0]!.devices = ["mobile"];
  await writePlan(join(own, "tests", "plan.md"), plan);
  const dry = await runCli(["write", "--dry-run"], own);
  assert.equal(dry.stdout, "write: 2 cases on staging (mobile, desktop); budget 960 model calls\n  shop-1 P0 dev e2e → tests/dev/e2e/shop.e2e.ts: A guest adds a widget to the cart (on mobile)\n  shop-2 P1 dev e2e → tests/dev/e2e/shop.e2e.ts: A guest reaches the about page (on desktop then mobile)\ndry run: nothing written\n", dry.stderr);
  const wrong = await runCli(["write", "--dry-run", "--project", "desktop"], own);
  assert.deepEqual([wrong.code, wrong.stderr], [1, "omniqa write: shop-1 runs on mobile, not on desktop: leave --project out to write it there, or turn desktop on for it on the plan's page (omniqa plan review)\n"]);
  assert.equal((await runCli(["write", "--dry-run", "--project", "mobile", "--case", "shop-1"], own)).stdout.split("\n")[0], "write: 1 case on staging (mobile); budget 480 model calls");

  models.script("write-tests", [decide("list_tests", {}), decide("read_knowledge", { path: "crawl/home.md" }), ...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", "shop-1"], own);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^write: 1 case on staging \(mobile\); budget 480 model calls\n  shop-1 round 1: writer 8 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\nshop-1: written /);
  assert.match(await readFile(join(own, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), /\ntest\("shop-1: A guest adds a widget to the cart", \{ tag: \["\*mobile"\] \}, async \(\{ page, agent \}\) => \{\n/);
  // The phone is not the config's first project: what it recorded is its own layer of the recording.
  const recording = JSON.parse(await readFile(join(own, "tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8")) as Record<string, Record<string, { actions?: unknown; projects?: Record<string, unknown> }>>;
  const step = Object.values(recording["shop-1: A guest adds a widget to the cart"] ?? {})[0];
  assert.deepEqual([step?.actions, Object.keys(step?.projects ?? {})], [undefined, ["mobile"]]);
  const calls = models.calls.length;
  const run = await runCli(["test", "--grep", "shop-1", "tests/dev/e2e/shop.e2e.ts"], own, { OPENAI_API_KEY: "invalid" });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /1 passed/);
  assert.equal(models.calls.length, calls, "the phone replays what it recorded");
  const desktop = await runCli(["test", "--project", "desktop", "--grep", "shop-1", "tests/dev/e2e/shop.e2e.ts"], own, { OPENAI_API_KEY: "invalid" });
  assert.equal(desktop.code, 1, "no test of the case on the desktop");
  assert.match(desktop.stdout + desktop.stderr, /no test ran/);
});

test("a first run stays within the run's budget: it is given the calls that are left, the run stops at the budget and not past it, and the stopped case's calls are said by who asked", async () => {
  const own = await fakeProject(site.url, models);
  const config = join(own, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace('// { name: "mobile", device: "iPhone 17" }', '{ name: "mobile", device: "iPhone 17" }'));
  await writePlan(join(own, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [drafted(pc("A guest reaches the about page", "P1", ["dev"]))] }] }, { product: "Shop", date: "2026-12-23" }, ["desktop", "mobile"]));
  // As in the test below: the walk is the desktop's, and the phone's first run asks the verifier once and the executor three times.
  const walk = [{ kind: "assert", value: "the cart shows 0 items" }, { kind: "assert", value: "the page offers About or a menu" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "the page says About us" }];
  models.script("write-tests", [decide("list_tests", {}), decide("open_session", {}), ...walk.map(({ kind, value }) => decide(kind, kind === "do" ? { intent: value } : { claim: value })), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, ...walk] }), done("written")]);
  const [first, second, finished] = [["click", "e1"], ["click", "e2"], ["done", ""]].map(([verb, ref]) => ({ verb, ref, value: "", reason: "the way there" }));
  models.script("executor", [first, finished, first, second, finished]);
  const made = models.calls.length;
  // The writer's nine decisions and its session's five calls are 14; the phone's first run would make four more.
  const r = await runCli(["write", "--case", "shop-1", "--budget", "16"], own);
  for (const role of ["write-tests", "executor"]) models.script(role, []);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.equal(models.calls.length - made, 16, "no call past the budget");
  assert.match(r.stdout, /\nshop-1: stopped\nwritten 0, needs a human 0, failed 0, stopped at shop-1; 16 model calls \(writer 9, sessions 5, first runs 2, reviewer 0\)/);
  assert.match(r.stdout, /\nomniqa write: stopped: model call budget of 16 reached \(used 16\); raise it with --budget\n/);
});

test("a step the phone does another way is recorded there by the case's first run on it, as the phone's own actions, and nobody is asked whether the product changed: the test's reviewer is shown the phone's own steps beside the walked ones, the case is written, and each device replays its own from then on", async () => {
  const own = await fakeProject(site.url, models);
  const config = join(own, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace('// { name: "mobile", device: "iPhone 17" }', '{ name: "mobile", device: "iPhone 17" }'));
  await writePlan(join(own, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [drafted(pc("A guest reaches the about page", "P1", ["dev"]))] }] }, { product: "Shop", date: "2026-12-23" }, ["desktop", "mobile"]));
  // The session is on the desktop, where About is a link of the page. The shop's phone hides it behind its menu, which this executor opens.
  const walk = [{ kind: "assert", value: "the cart shows 0 items" }, { kind: "assert", value: "the page offers About or a menu" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "the page says About us" }];
  models.script("write-tests", [decide("list_tests", {}), decide("open_session", {}), ...walk.map(({ kind, value }) => decide(kind, kind === "do" ? { intent: value } : { claim: value })), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, ...walk] }), done("written")]);
  const [first, second, finished] = [["click", "e1"], ["click", "e2"], ["done", ""]].map(([verb, ref]) => ({ verb, ref, value: "", reason: "the way there" }));
  models.script("executor", [first, finished, first, second, finished]);
  // Asked, this reviewer would fail the run on the phone.
  models.script("reviewer", [{ verdict: "unsure", reasoning: "a menu came in between" }]);
  models.script("review-tests", [approve]);
  const reviewed = count("reviewer");
  const written = await runCli(["write", "--case", "shop-1"], own);
  for (const role of ["executor", "reviewer"]) models.script(role, []);
  assert.equal(written.code, 0, written.stdout + written.stderr);
  assert.match(written.stdout, /\n  shop-1 round 1: [^\n]+; first run passed on desktop and mobile \(4 model calls\); reviewer approve — fine\nshop-1: written /, written.stderr);
  assert.equal(count("reviewer"), reviewed);
  const facts = models.lastPrompt("review-tests").split("\n");
  assert.deepEqual(facts.slice(facts.indexOf("Recorded steps (tests/__recordings__/dev/e2e/shop.json):") + 1), [
    '1. assert "the cart shows 0 items": evidence "Cart: 0 items"',
    '2. assert "the page offers About or a menu": evidence "About"',
    '3. do "click \\"About\\"": click link "About"',
    '4. assert "the page says About us": evidence "About us"',
    "Steps that mobile recorded its own way on its first run:",
    '2. assert "the page offers About or a menu": evidence "Menu"',
    '3. do "click \\"About\\"": click button "Menu"; click link "About"',
  ], "each under the number it has in the walked list, and a step the phone did as walked is not said again");
  const notes = await runNotes(own, join("test-results", "omniqa-write-shop-1-mobile.json"));
  assert.match(notes[1]!, /^omniqa: recorded step 3 \("click \\"About\\""\) on mobile: its own actions, the default project's did not fit \(replay missed action 1: no link reads "About"\): 3 model calls$/);
  const recording = JSON.parse(await readFile(join(own, "tests", "__recordings__", "dev", "e2e", "shop.json"), "utf8")) as Record<string, Record<string, { actions?: Action[]; projects?: Record<string, Action[]> }>>;
  const [, , step, claim] = Object.values(recording["shop-1: A guest reaches the about page"] ?? {});
  assert.deepEqual([step?.actions, step?.projects?.mobile].map((actions) => actions?.map((a) => a.seen?.name)), [["About"], ["Menu", "About"]]);
  assert.equal(claim?.projects, undefined, "the assert's evidence fits both and is kept once");
  const calls = models.calls.length;
  const run = await runCli(["test", "tests/dev/e2e/shop.e2e.ts"], own, { OPENAI_API_KEY: "invalid" });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /2 passed/);
  assert.equal(models.calls.length, calls);
});

test("the steps a test's first run could not repeat as the walk recorded them are said to its reviewer: a do planned again with what its replay missed, an assert verified again with its evidence as it was and as it is; nothing of it where the device's runs never replay", async (t) => {
  let visits = 0;
  const product = await serve(t, withMarkers((req, res) => {
    res.setHeader("content-type", "text/html");
    // What the page says is another on every load, as a time or a counter of a product is, and so is what its button reads.
    if (new URL(req.url ?? "/", "http://x").pathname === "/") visits++;
    res.end(`<!doctype html><title>Shop</title><main><h1>Shop</h1><button onclick="document.getElementById('s').textContent = 'Saved'">Save ${visits}</button><p id="s"></p><p>Visit ${visits}</p></main>`);
  }));
  const own = await fakeProject(product, models);
  await writePlan(join(own, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [drafted(pc("A guest saves and is told which visit this is", "P1", ["dev"], true))] }] }, { product: "Shop", date: "2026-12-30" }, ["desktop"]));
  const [SAVE, TOLD] = ['click "Save"', "the page says which visit this is"];
  const walk = () => {
    models.script("write-tests", [decide("open_session", {}), decide("do", { intent: SAVE }), decide("assert", { claim: TOLD }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "do", value: SAVE }, { kind: "assert", value: TOLD }] }), done("written")]);
    models.script("review-tests", [approve]);
    return runCli(["write", "--case", "shop-1"], own);
  };
  const first = await walk();
  assert.equal(first.code, 0, first.stdout + first.stderr);
  // The walk's button and quote are of one load and the first run's page of the next: that run asks a model at both steps, as every later run will.
  assert.match(models.lastPrompt("review-tests"), /\nFirst run on staging \(desktop\): passed in [\d.]+ s, \d+ model calls\nSteps that run could not repeat as the walk had recorded them, and asked a model for:\nhealed step 1 \("click \\"Save\\""\) on desktop after \d+ model calls \(test rot: same flow, new label\): replay missed action 1: no button reads "Save \d+"\nre-verified step 2 \("the page says which visit this is"\) on desktop: evidence "Visit (\d+)" -> "Visit (?!\1")\d+" \(quoted; 1 model call\)\nRecorded steps /);

  // A device whose runs never replay plans every step on every run: that its first run did is no sign of a step that will not repeat.
  const productFile = join(own, ".omniqa", "product.yaml");
  const yaml = await readFile(productFile, "utf8");
  assert.match(yaml, /^    replay: \{ desktop: true \}/m);
  await writeFile(productFile, yaml.replace("    replay: { desktop: true }", "    replay: { desktop: false }"));
  const agentic = await walk();
  assert.equal(agentic.code, 0, agentic.stdout + agentic.stderr);
  assert.match(models.lastPrompt("review-tests"), /\nFirst run on staging \(desktop\): passed in [\d.]+ s, \d+ model calls\nRecorded steps /);
});

test("the phone draws in place a result that is a new block on the desktop, and a button of the page is dead there: its first run records what it saw, the test's reviewer is shown both, the dead one as an action that changed nothing, and each device replays its own", async (t) => {
  const product = await serve(t, withMarkers((_req, res) => {
    res.setHeader("content-type", "text/html");
    // Without its viewport line a phone lays the page out 980 pixels wide, as a desktop would.
    res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Shop</title><style>.delivery, .date { position: fixed; inset: 150px 0 0 }</style>
<main><button>In stock</button> <button>Check delivery</button><p>40 widgets</p><div class="delivery">Delivery</div></main>
<script>
const phone = innerWidth < 600;
const [stock, check] = document.querySelectorAll("button");
stock.onclick = () => { if (!phone) document.querySelector("p").textContent = "12 widgets"; };
// The shop takes a moment to say when: a block that is there with the click is held against no page without it, and proves nothing.
check.onclick = () => setTimeout(() => {
  const delivery = document.querySelector(".delivery");
  if (phone) delivery.textContent = "Arrives on Sunday";
  else delivery.insertAdjacentHTML("beforeend", '<div class="date">Arrives on Sunday</div>');
}, 700);
</script>`);
  }));
  const own = await fakeProject(product, models);
  const config = join(own, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace('// { name: "mobile", device: "iPhone 17" }', '{ name: "mobile", device: "iPhone 17" }'));
  await writePlan(join(own, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [drafted(pc("A guest checks the delivery", "P1", ["dev"]))] }] }, { product: "Shop", date: "2026-12-23" }, ["desktop", "mobile"]));
  const [STOCK, CHECK, SHOWN] = ['click "In stock"', 'click "Check delivery"', "the delivery date is shown"];
  models.script("write-tests", [decide("list_tests", {}), decide("open_session", {}), decide("do", { intent: STOCK }), decide("do", { intent: CHECK }), decide("assert", { claim: SHOWN, timeout: 20_000 }), decide("close", {}), decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "do", value: STOCK }, { kind: "do", value: CHECK }, { kind: "assert", value: SHOWN, timeout: 20_000 }] }), done("written")]);
  // The date takes the page below the buttons on both devices: this point of the screenshot is in it.
  const seen = { holds: true, evidence: "Arrives on Sunday", reasoning: "the date is there", x: 200, y: 200 };
  // The session's walk, the desktop's first run, which looks once at what the walk recorded as appeared, and the phone's.
  models.script("verifier", [seen, seen, seen]);
  models.script("review-tests", [approve]);
  const written = await runCli(["write", "--case", "shop-1"], own);
  models.script("verifier", []);
  assert.equal(written.code, 0, written.stdout + written.stderr);
  assert.match(written.stdout, /; first run passed on desktop and mobile \(3 model calls\); /, "one look of the verifier's on the desktop, at the block its walk recorded, and the phone's own two");
  const facts = models.lastPrompt("review-tests").split("\n");
  assert.deepEqual(facts.slice(facts.indexOf("Recorded steps (tests/__recordings__/dev/e2e/shop.json):") + 1), [
    '1. do "click \\"In stock\\"": click button "In stock"',
    '2. do "click \\"Check delivery\\"": click button "Check delivery"',
    '3. assert "the delivery date is shown": evidence appeared: 1 × div words, 1 before',
    "Steps that mobile recorded its own way on its first run:",
    '1. do "click \\"In stock\\"": click button "In stock" (changed nothing on the page)',
    '3. assert "the delivery date is shown": evidence "Arrives on Sunday"',
  ]);
  const calls = models.calls.length;
  const run = await runCli(["test", "tests/dev/e2e/shop.e2e.ts"], own, { OPENAI_API_KEY: "invalid" });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /2 passed/);
  assert.equal(models.calls.length, calls);
});

test("a case that runs on two devices is first-run on each, the writer's own first, and written when both pass; a run that fails on the phone goes back to the writer as its feedback, named by the device, and the reviewer is not asked; --project writes it on that device alone", async () => {
  const own = await fakeProject(site.url, models);
  const config = join(own, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace('// { name: "mobile", device: "iPhone 17" }', '{ name: "mobile", device: "iPhone 17" }'));
  await writeFile(join(own, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: { desktop: true, mobile: true } }\n`);
  await mkdir(join(own, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(own, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n### Page\n\n- route: /\n- url: ${site.url}/\n- title: Shop\n\n### Elements\n\ne1 | link | About\ne2 | button | Add to cart\n`);
  await writePlan(join(own, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [pc("A guest adds a widget to the cart", "P0", ["dev"], true), pc("A guest reaches the about page", "P1", ["dev"])].map((one) => drafted(one)) }] }, { product: "Shop", date: "2026-12-13" }, ["desktop", "mobile"]));
  assert.equal((await runCli(["write", "--dry-run"], own)).stdout, "write: 2 cases on staging (desktop, mobile); budget 960 model calls\n  shop-1 P0 dev e2e → tests/dev/e2e/shop.e2e.ts: A guest adds a widget to the cart (on desktop then mobile)\n  shop-2 P1 dev e2e → tests/dev/e2e/shop.e2e.ts: A guest reaches the about page (on desktop then mobile)\ndry run: nothing written\n");
  /** The first run's report of a case on a device: the project it ran on and how it ended. */
  const ran = async (name: string): Promise<string[]> => {
    const report = JSON.parse(await readFile(join(own, "test-results", `${name}.json`), "utf8")) as { suites: { specs: { tests: { projectName: string; status: string }[] }[] }[] };
    return report.suites.flatMap((suite) => suite.specs.flatMap((spec) => spec.tests.map((t) => `${t.projectName} ${t.status}`)));
  };

  // The button is on the page of both devices: the session's recording replays on the desktop and on the phone.
  models.script("write-tests", [decide("list_tests", {}), decide("read_knowledge", { path: "crawl/home.md" }), ...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")]);
  models.script("review-tests", [approve]);
  const both = await runCli(["write", "--case", "shop-1"], own);
  assert.equal(both.code, 0, both.stdout + both.stderr);
  assert.match(both.stdout, /^write: 1 case on staging \(desktop, mobile\); budget 480 model calls\n  shop-1 round 1: writer 8 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(4 steps, 2 recorded\); first run passed on desktop and mobile \(0 model calls\); reviewer approve — fine\nshop-1: written /);
  assert.deepEqual([await ran("omniqa-write-shop-1"), await ran("omniqa-write-shop-1-mobile")], [["desktop expected"], ["mobile expected"]], "a first run on each device, each with its report");
  assert.match(models.lastPrompt("review-tests"), /\nFirst run on staging \(desktop, mobile\): passed in [^\n]+\nRecorded steps \([^\n]+\):\n1\. do [^\n]+\n2\. assert [^\n]+$/, "the reviewer is told where it ran, and of no steps of the phone's own: it did each as walked");
  assert.match(await readFile(join(own, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8"), /\ntest\("shop-1: A guest adds a widget to the cart", \{ tag: \["\*desktop", "\*mobile"\] \}, async \(\{ page, agent \}\) => \{\n/);

  // The shop's phone hides the About link behind its menu: the desktop's recording has nothing to click there, and neither has the model.
  const ABOUT = [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "About"' }, { kind: "assert", value: "the page says About us" }];
  models.script("write-tests", [decide("list_tests", {}), ...SESSION('click "About"', "the page says About us"), decide("write_test", { steps: ABOUT }), done("written"), done("the phone hides About behind its menu: the flow there is another case")]);
  const reviews = count("review-tests");
  const phone = await runCli(["write", "--case", "shop-2"], own);
  assert.match(phone.stdout, /\n  shop-2 round 1: writer 7 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(3 steps, 2 recorded\); first run failed on mobile \(\d+ model calls?: [^\n]+\); reviewer revise — the first run failed on mobile: /, phone.stdout + phone.stderr);
  assert.deepEqual([await ran("omniqa-write-shop-2"), await ran("omniqa-write-shop-2-mobile")], [["desktop expected"], ["mobile unexpected"]], "it passed on the desktop and failed on the phone");
  assert.match(models.lastPrompt("write-tests"), /the first run failed on mobile: Error: blocked at step 1 \("click \\"About\\""\) on mobile: [^\n]+; the default project's actions did not fit \(replay missed action 1: /, "the writer's next round knows which device, and why the actions it walked did not do there");
  assert.equal(count("review-tests"), reviews, "a red first run is not reviewed");
  assert.match(phone.stdout, /\nshop-2: needs a human: [^\n]*the reviewer on the draft kept: the first run failed on mobile: /);

  // --project names the one device to write it on: no run on the other.
  await rm(join(own, "test-results"), { recursive: true, force: true });
  models.script("write-tests", [decide("list_tests", {}), ...SESSION('click "About"', "the page says About us"), decide("write_test", { steps: ABOUT }), done("written")]);
  models.script("review-tests", [approve]);
  const one = await runCli(["write", "--case", "shop-2", "--project", "desktop"], own);
  assert.match(one.stdout, /^write: 1 case on staging \(desktop\); budget 480 model calls\n  shop-2 round 1: [^\n]+; first run passed \(0 model calls\); reviewer approve — fine\nshop-2: written /, one.stdout + one.stderr);
  assert.deepEqual([await ran("omniqa-write-shop-2"), existsSync(join(own, "test-results", "omniqa-write-shop-2-mobile.json"))], [["desktop expected"], false]);
});

/** A test's block as the writer leaves it in a file, its steps given as lines. */
const blockOf = (one: PlanCase, steps: string[], mark = "test") => [`${mark}(${JSON.stringify(testTitle(one))}, { tag: ${JSON.stringify(one.tags)} }, async ({ page, agent }) => {`, ...steps.map((line) => `  ${line}`), "});", ""].join("\n");

/** A case of a plan's draft in a group. */
const grouped = (title: string, tags: string[], type: "e2e" | "api" = "e2e") => ({ title, type, priority: "P1" as const, tier: "dev" as const, tags, mutating: false, preconditions: "", knowledge: ["crawl/home.md › Page"], routes: ["/"] });

test("the approved tests of a case's group, as the writer and the reviewer of a new test are shown them: each written test of the group by its file and title, its steps as they stand in its file; never the case's own test, a test.fixme, a draft of a case that is not written, another group's test or an api test, and whole tests only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-group-"));
  const plan = buildPlan({ suites: [
    { slug: "shop", title: "Shop", cases: [grouped("A guest adds a widget", ["@cart"]), grouped("A guest empties the cart", ["@cart", "@smoke"]), grouped("A guest pays", ["@cart"]), grouped("A guest reads about us", ["@about"]), grouped("A guest saves the cart", ["@cart"]), grouped("A guest shares the cart", ["@cart"]), grouped("A guest sees the shop", []), grouped("A guest reads the footer", [])] },
    { slug: "api", title: "API", cases: [grouped("GET /api/cart lists the cart", ["@cart"], "api")] },
  ] }, { product: "Shop", date: "2027-01-01" });
  const [adds, empties, pays, about, saves, shares, sees, reads] = plan.suites[0]!.cases as [PlanCase, PlanCase, PlanCase, PlanCase, PlanCase, PlanCase, PlanCase, PlanCase];
  const api = plan.suites[1]!.cases[0]!;
  // Written, all but one: `shares` is a case a stopped write left a draft of, in its file. `saves` is written by the plan, and a person has marked its test a test.fixme since.
  for (const written of [adds, empties, pays, about, saves, sees, reads]) Object.assign(written, { status: "written", file: "tests/dev/e2e/shop.e2e.ts" });
  shares.file = "tests/dev/e2e/shop.e2e.ts";
  Object.assign(api, { status: "written", file: "tests/dev/api/cart.api.ts" });
  const [ADD, SEE] = ['await agent.do("click \\"Add to cart\\"");', 'await agent.assert("the cart shows one item");'];
  await mkdir(join(dir, "tests", "dev", "e2e"), { recursive: true });
  await mkdir(join(dir, "tests", "dev", "api"), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "e2e", "shop.e2e.ts"), ['import { test } from "omniqa/test";\n', blockOf(adds, ['await page.goto("/");', ADD, SEE]), blockOf(empties, ['await page.goto("/");', ADD, 'await agent.do("click \\"Empty the cart\\"");']), blockOf(pays, ['await page.goto("/");', ADD]), blockOf(about, ['await page.goto("/about");']), blockOf(saves, ['await page.goto("/");', ADD], "test.fixme"), blockOf(shares, ['await page.goto("/");', ADD]), blockOf(sees, ['await page.goto("/");']), blockOf(reads, ['await page.goto("/");'])].join("\n"));
  await writeFile(join(dir, "tests", "dev", "api", "cart.api.ts"), ['import { test } from "omniqa/test";\n', blockOf(api, ['await api.get("/api/cart");'])].join("\n"));
  const SHOWN = ["tests/dev/e2e/shop.e2e.ts › shop-1: A guest adds a widget", '  await page.goto("/");', `  ${ADD}`, `  ${SEE}`, "tests/dev/e2e/shop.e2e.ts › shop-2: A guest empties the cart", '  await page.goto("/");', `  ${ADD}`, '  await agent.do("click \\"Empty the cart\\"");'];
  const titles = async (one: PlanCase) => (await groupTests(dir, plan, one))?.lines.filter((line) => line.startsWith("tests/")).map((line) => line.split(" › ")[1]);
  assert.deepEqual(await groupTests(dir, plan, pays), { group: "@cart", lines: SHOWN });
  // The two that are not approved are shown the three that are, and never their own block.
  const APPROVED = ["shop-1: A guest adds a widget", "shop-2: A guest empties the cart", "shop-3: A guest pays"];
  assert.deepEqual([await titles(saves), await titles(shares)], [APPROVED, APPROVED]);
  // No group (a case without a tag, whatever other tests have none), a group of one, an api case: nothing to show.
  assert.deepEqual([await groupTests(dir, plan, sees), await groupTests(dir, plan, about), await groupTests(dir, plan, api)], [undefined, undefined, undefined]);
  // Whole tests within the room there is, the first always, and the rest named without their steps.
  const MORE = "More approved tests of the group, their steps not shown:";
  assert.deepEqual(await groupTests(dir, plan, pays, 150), { group: "@cart", lines: [...SHOWN.slice(0, 4), MORE, SHOWN[4]] });
  assert.deepEqual((await groupTests(dir, plan, saves, 10))?.lines.slice(4), [MORE, SHOWN[4], "tests/dev/e2e/shop.e2e.ts › shop-3: A guest pays"]);
  // One that fits after one that did not is shown: the room is used.
  assert.deepEqual((await groupTests(dir, plan, saves, 300))?.lines.filter((line) => !line.startsWith("  ")), [SHOWN[0], "tests/dev/e2e/shop.e2e.ts › shop-3: A guest pays", MORE, SHOWN[4]]);
  // A written case whose file is gone is left out.
  await rm(join(dir, "tests", "dev", "e2e", "shop.e2e.ts"));
  assert.equal(await groupTests(dir, plan, pays), undefined);
});

test("omniqa steps: the steps two approved tests of a project share become a steps function, each test replayed with no model call; a dry run before it says what would be made and changes nothing, --persist commits the tests, the steps file and the recordings, and a second run finds nothing left", async () => {
  const own = await shopProject();
  const at = (...path: string[]): string => join(own, ...path);
  const file = at("tests", "dev", "e2e", "shop.e2e.ts");
  try {
    const plan = parsePlan(await readFile(at("tests", "plan.md"), "utf8"));
    for (const one of [plan.suites[0]!.cases[0]!, plan.suites[0]!.cases[2]!]) one.tags = ["@cart"];
    await writePlan(at("tests", "plan.md"), plan);
    // Two approved tests with the same two steps, each with its own recording, as a project has them that was written before the
    // writer made steps functions: while the second is written the first has a person's line, so the writer's rule does not read it.
    const flow = [...SESSION('click "Add to cart"', "the cart shows one item"), decide("write_test", { steps: STEPS }), done("written")];
    models.script("write-tests", flow);
    models.script("review-tests", [approve]);
    assert.equal((await runCli(["write", "--case", "shop-1"], own)).code, 0);
    await writeFile(file, (await readFile(file, "utf8")).replace('  await page.goto("/");\n', '  await page.goto("/");\n  await page.waitForTimeout(1);\n'));
    models.script("write-tests", flow);
    models.script("review-tests", [approve]);
    const second = await runCli(["write", "--case", "shop-3"], own);
    assert.equal(second.code, 0, second.stdout + second.stderr);
    assert.doesNotMatch(second.stdout, /steps function/);
    await writeFile(file, (await readFile(file, "utf8")).replace("  await page.waitForTimeout(1);\n", ""));
    const remote = await gitProject(own);
    const from = models.calls.length;

    const dry = await runCli(["steps", "--dry-run"], own);
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.equal(dry.stdout, 'a new steps function in tests/steps/cart.ts, which shop-1 and shop-3 would call:\n  click "Add to cart"\n  the cart shows one item\ndry run: nothing written\n');
    assert.equal(models.calls.length, from, "a dry run asks no model");
    assert.equal(await gitIn(own, "status", "--porcelain"), "");
    // A line quotes a step's words: a secret's value among them is not printed.
    assert.match((await runCli(["steps", "--dry-run"], own, { GITHUB_TOKEN: "the cart shows one item" })).stdout, /^a new steps function [^\n]*\n {2}click "Add to cart"\n {2}\[redacted\]\n/);

    // Outside CI nothing is committed unless the run is asked to: the files are changed, and the state counts the name's call.
    const state = async (): Promise<number> => (JSON.parse(await readFile(at(".omniqa", "state.json"), "utf8")) as { tests?: { modelCalls?: number } }).tests?.modelCalls ?? 0;
    const [head, counted] = [await gitIn(own, "rev-parse", "HEAD"), await state()];
    models.script("name-steps", [{ name: "addOne" }]);
    const kept = await runCli(["steps"], own);
    assert.equal(kept.code, 0, kept.stdout + kept.stderr);
    assert.match(kept.stdout, /^shop-1 and shop-3: steps function addOne \(tests\/steps\/cart\.ts\)/);
    assert.equal(await gitIn(own, "rev-parse", "HEAD"), head);
    assert.deepEqual((await gitIn(own, "status", "--porcelain", "--", "tests")).split("\n").map((line) => line.trim()), ["M tests/__recordings__/dev/e2e/shop.json", "M tests/dev/e2e/shop.e2e.ts", "?? tests/__recordings__/dev/steps/", "?? tests/steps/"]);
    assert.equal(await state(), counted + 1);
    await gitIn(own, "checkout", "--", "tests");
    await gitIn(own, "clean", "-fdq", "tests");
    const from2 = models.calls.length;

    models.script("name-steps", [{ name: "addToCart" }]);
    const r = await runCli(["steps", "--persist"], own);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^shop-1 and shop-3: steps function addToCart \(tests\/steps\/cart\.ts\): the 2 steps they share, a call in each now\nshop-1 and shop-3 replayed with no model call \(desktop\)\nsteps functions 1, tests rewritten 2; 1 model call in [\d.]+ s\n/);
    // The name is the one thing a model was asked: no step was planned or verified again.
    assert.deepEqual(models.calls.slice(from2), ["name-steps"]);
    assert.equal(await readFile(at("tests", "steps", "cart.ts"), "utf8"), '// Written by omniqa write and omniqa steps: steps that several tests share, each test calling them as agent.steps.<name>(); edit freely, the recordings live in __recordings__/.\n\nexport async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n');
    const source = await readFile(file, "utf8");
    for (const title of ["shop-1: A guest adds a widget to the cart", "shop-3: A guest sees the cart after adding"]) assert.ok(source.includes(`\ntest(${JSON.stringify(title)}, { tag: ["@cart"] }, async ({ page, agent }) => {\n  await page.goto("/");\n  await agent.steps.addToCart();\n  await expect(page).toHaveTitle(/Shop/);\n});\n`), source);
    const recorded = JSON.parse(await readFile(at("tests", "__recordings__", "dev", "steps", "cart.json"), "utf8")) as Record<string, Record<string, { intent?: string; claim?: string; evidence?: string }>>;
    assert.deepEqual(Object.entries(recorded.addToCart ?? {}).map(([key, entry]) => [key, entry.intent ?? entry.claim, entry.evidence]), [[stepKey(0, 'click "Add to cart"'), 'click "Add to cart"', undefined], [stepKey(1, "the cart shows one item"), "the cart shows one item", "Cart: 1 item"]]);
    // One commit has all of it, and its message says what was made.
    assert.match(await gitIn(remote, "log", "-1", "--format=%B", "feature"), /^test: 1 steps function for 2 tests\n\nshop-1 and shop-3: steps function addToCart \(tests\/steps\/cart\.ts\): the 2 steps they share, a call in each now\nshop-1 and shop-3 replayed with no model call \(desktop\)\n/);
    assert.equal(await gitIn(remote, "show", "--name-only", "--format=", "feature", "--", "tests"), "tests/__recordings__/dev/e2e/shop.json\ntests/__recordings__/dev/steps/cart.json\ntests/dev/e2e/shop.e2e.ts\ntests/steps/cart.ts");
    assert.equal(await gitIn(own, "status", "--porcelain", "--", "tests"), "");
    // Both tests replay keyless, as any later run does, and the command finds nothing more to do.
    const calls = models.calls.length;
    const replay = await runCli(["test", "tests/dev/e2e/shop.e2e.ts"], own, { OPENAI_API_KEY: "invalid" });
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    assert.match(replay.stdout, /2 passed/);
    const again = await runCli(["steps"], own);
    assert.deepEqual([again.code, again.stdout], [0, "no two approved tests share two or more steps in a row (the tests that are read: omniqa steps --help)\n"]);
    assert.equal(models.calls.length, calls);
    // A test that has the steps of the function in lines of its own again, as a person may write them: it is given the call,
    // the function stays as it is, and the run says what it did, not that there was nothing to do.
    const title = "shop-3: A guest sees the cart after adding";
    const old = { source: await gitIn(own, "show", "HEAD~1:tests/dev/e2e/shop.e2e.ts"), recording: JSON.parse(await gitIn(own, "show", "HEAD~1:tests/__recordings__/dev/e2e/shop.json")) as Record<string, unknown> };
    const block = (text: string): string => text.slice(text.indexOf(`test(${JSON.stringify(title)}`), text.indexOf("\n});", text.indexOf(`test(${JSON.stringify(title)}`)));
    await writeFile(file, source.replace(block(source), block(old.source)));
    const sidecar = at("tests", "__recordings__", "dev", "e2e", "shop.json");
    await writeFile(sidecar, `${JSON.stringify({ ...(JSON.parse(await readFile(sidecar, "utf8")) as Record<string, unknown>), [title]: old.recording[title] }, null, 2)}\n`);
    const called = await runCli(["steps"], own);
    assert.equal(called.code, 0, called.stdout + called.stderr);
    assert.match(called.stdout, /^shop-3: steps function addToCart \(tests\/steps\/cart\.ts\): shop-3 calls it in place of 2 steps of its own\nshop-3 replayed with no model call \(desktop\)\nsteps functions 0, tests rewritten 1; 0 model calls in [\d.]+ s\n$/);
    assert.equal(await readFile(file, "utf8"), source);
    assert.equal(models.calls.length, calls, "a function that is there has its name");
    // The same test once more, and a function whose recording no longer fits the page: the run that proves the call would ask a
    // model, so the test is put back as it was, the run says so, and it ends with 0: the project is left with what replays.
    const inline = source.replace(block(source), block(old.source));
    await writeFile(file, inline);
    await writeFile(sidecar, `${JSON.stringify({ ...(JSON.parse(await readFile(sidecar, "utf8")) as Record<string, unknown>), [title]: old.recording[title] }, null, 2)}\n`);
    const steps = at("tests", "__recordings__", "dev", "steps", "cart.json");
    await writeFile(steps, (await readFile(steps, "utf8")).replace("Cart: 1 item", "Cart: 7 items"));
    const unproved = await runCli(["steps"], own);
    assert.equal(unproved.code, 0, unproved.stdout + unproved.stderr);
    assert.match(unproved.stdout, /^no steps function for the 2 steps shop-1 and shop-3 share: shop-3 did not replay with no model call on desktop \(its step "the cart shows one item" would have asked a model[^\n]*\); each test stays as it was\nsteps functions 0, tests rewritten 0, 1 group of tests left as it was; 0 model calls in [\d.]+ s\n$/);
    assert.equal(await readFile(file, "utf8"), inline);
    assert.equal(models.calls.length, calls);
    // A switch it does not have, and an environment the product does not have.
    const wrong = await runCli(["steps", "--budget", "3"], own);
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /Unknown option '--budget'[\s\S]*\nomniqa steps \[/);
    const nowhere = await runCli(["steps", "--env", "nowhere"], own);
    assert.equal(nowhere.code, 1);
    assert.match(nowhere.stderr, /^omniqa steps: .*nowhere/);
    // The approved tests are the plan's written cases: without a plan there are none to read.
    await rm(at("tests", "plan.md"));
    const planless = await runCli(["steps"], own);
    assert.deepEqual([planless.code, planless.stderr], [1, "omniqa steps: no plan at tests/plan.md; run omniqa plan first\n"]);
  } finally {
    await rm(own, { recursive: true, force: true });
  }
});
