import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { requestApi, type APIRequestContext } from "@omniqa/browser";
import { contextOptionsFor, launchBrowser, pageApi, seedContext, type ContextSeed } from "@omniqa/web";
import { ADMIN_FILE, adminLine, loadAdmin } from "./admin.ts";
import { authFile, AUTH_MARK, loginJson, parseSignUp, SIGNUP_MARK, signUpRefusal, signUpWith, sitePath, tearDown, type SignUpResult, type SignUpSpec, type SignUpWhere, type Teardown } from "./auth.ts";
import { accountOn, actionMutates, assertLine, BudgetExceeded, callWords, caseAccount, currentRef, kindOf, type StepsEntry, describeAccount, onlyOn, caseTier, describeAction, describeEvidence, INDEX_FILE, KNOWLEDGE_DIR, MAILBOX_SHAPE, matchPath, ModelError, ModelUnreachable, openIndex, openRecording, parseEndpoints, paymentRequired, planPath, PRODUCT_FILE, providerStops, PRIORITIES, productSummary, pruneRecording, readCrawl, readInstructions, readPlan, readState, RECORDINGS_DIR, recordingPath, scanTestSource, deviceMark, tagOption, TEST_CALL, recordFirstRun, recordRun, recordStop, replays, recordTests, redactor, renderHits, REVIEW_SCHEMA, runAgent, secretValues, stepKey, suiteFile, testGroup, UNTAGGED, testTitle, tierEnvironment, ToolFailure, USER_ADDED, withReview, writePlan, type AgentRun, type AgentTool, type ApiMode, type Budgeted, type CaseStatus, type CaseType, type CrawlPage, type Entry, type Environment, type JsonSchema, type ModelRequest, type Models, type OmniqaConfig, type Plan, type PlanCase, type PlanSuite, type Priority, type Product, type RecordingProject, type ReviewVerdict, type Role, type RunSummary, type Tier, type Transcript, productSecrets } from "@omniqa/core";
import { failedSpecs } from "./commands/generate.ts";
import { hasKnowledge } from "./commands/reindex.ts";
import { TITLE } from "./commands/status.ts";
import { CALLS_FILE, summarizeRun, type JsonReport } from "./commands/test.ts";
import { runSuite } from "./runner.ts";
import { endpointGroups } from "./knowledge.ts";
import { openSession, type Session } from "./mcp/session.ts";
import { loadSkill } from "./skills.ts";
import { loadSteps, notTheWriters, recordedSteps, shownSteps, type StepsFunction } from "./steps.ts";

export type StepKind = "goto" | "login" | "wrongPassword" | "loginError" | "signUp" | "loginAgain" | "loginRefused" | "admin" | "do" | "assert" | "steps" | "expectUrl" | "expectTitle" | "mailFill" | "mailOpen" | "mailExpect" | "mailCode";
/** The steps on the test's letters (the mail fixture), where product.yaml has a mailbox. */
export const MAIL_KINDS: StepKind[] = ["mailFill", "mailOpen", "mailExpect", "mailCode"];
export const STEP_KINDS: StepKind[] = ["goto", "login", "wrongPassword", "loginError", "signUp", "loginAgain", "loginRefused", "admin", "do", "assert", "steps", "expectUrl", "expectTitle", ...MAIL_KINDS];
/** The steps that have a place in a test's recording: the agent's own, and the call of a steps function, which is one step of its test. */
export const placed = (s: TestStep): boolean => s.kind === "do" || s.kind === "assert" || s.kind === "steps";
/** The words a step is recorded under at its place: its own, and for a call the call's (`agent.steps.<name>`). */
export const placedWords = (s: TestStep): string => (s.kind === "steps" ? callWords(s.value) : s.value);
/** The sign-ins of the account the test signed up: again, and one the product must refuse. */
const OWN_LOGINS: StepKind[] = ["loginAgain", "loginRefused"];
/** What a wrongPassword step types: a password no account has, so the product shows its error. */
export const WRONG_PASSWORD = "wrong-password";
export { authFile, parseSignUp, signUpWith } from "./auth.ts";
export type { SignUpSpec } from "./auth.ts";

/** One line of an e2e test: goto a path, login as an account (wrongPassword: with a wrong one, expecting the failure), signUp a throwaway account (loginAgain: sign it in again; loginRefused: expecting the product to refuse it), an admin action of `.omniqa/admin.ts`, agent.do an intent, agent.assert a claim, expect the url or the title to contain a text, or a step on the test's letters. */
export interface TestStep {
  kind: StepKind;
  value: string;
  /** mailOpen, mailExpect, mailCode: a part of the letter's subject. */
  subject?: string;
  /** admin: the action's arguments, where it is given any. */
  args?: Record<string, string | number | boolean>;
  /** assert: how long its claim may take to come true, in ms, where the result is one the product is still making. */
  timeout?: number;
}

export interface CaseFilter {
  suite?: string;
  case?: string;
  priority?: Priority;
  tier?: Tier;
  type?: CaseType;
}

export interface Selected {
  suite: PlanSuite;
  case: PlanCase;
  /** The other projects its test is first-run on after the writer's own, in the config's order: the other web devices its row names. A test is written once it passed on each. */
  also?: string[];
}

const rank = (c: PlanCase): number => PRIORITIES.indexOf(c.priority) * 2 + (caseTier(c) === "dev" ? 0 : 1);

/** The planned cases (a case named by id, or several comma-separated, whatever its status) by priority, dev cases before prod ones, then plan order. */
/**
 * What a first run's failure says of the provider, read from its text (the run is another process): its model calls met a 402,
 * or did not reach the provider on any try. Either stops the run as the writer's own calls do; any other failure is the test's.
 */
export function firstRunStop(error: string): ModelError | undefined {
  if (/answered HTTP 402\b/.test(error)) return new ModelError(`the first run's model calls met a 402: ${error}`, 402);
  if (/\S+ could not be reached in \d+ tr(y|ies): /.test(error)) return new ModelUnreachable(`the first run's model calls did not reach the provider: ${error}`);
  return undefined;
}

export function selectCases(plan: Plan, f: CaseFilter): Selected[] {
  const all = plan.suites.flatMap((suite) => suite.cases.map((c) => ({ suite, case: c })));
  const wanted = f.case?.split(",").map((s) => s.trim()).filter((s) => s !== "");
  const picked = all.filter(({ suite, case: c }) => (wanted === undefined ? c.status === "planned" : wanted.includes(c.id)) && (f.suite === undefined || suite.slug === f.suite) && (f.priority === undefined || c.priority === f.priority) && (f.tier === undefined || c.tiers.includes(f.tier)) && (f.type === undefined || c.type === f.type));
  return picked.map((s, i) => ({ s, i })).toSorted((a, b) => rank(a.s.case) - rank(b.s.case) || a.i - b.i).map(({ s }) => s);
}

/** Why `--case` selects less than it names: an id the plan does not have, or one the other filters leave out. Undefined when every named case is selected. */
export function unselected(plan: Plan, f: CaseFilter): string | undefined {
  const wanted = f.case?.split(",").map((s) => s.trim()).filter((s) => s !== "") ?? [];
  const known = new Set(plan.suites.flatMap((suite) => suite.cases.map((c) => c.id)));
  const picked = new Set(selectCases(plan, f).map((s) => s.case.id));
  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length > 0) return `no case ${unknown.join(", ")} in the plan (omniqa plan review shows the ids)`;
  const out = wanted.filter((id) => !picked.has(id));
  return out.length === 0 ? undefined : `${out.join(", ")} ${out.length === 1 ? "is" : "are"} left out by the other flags (--suite, --priority, --tier, --type): name a case alone`;
}

export { suiteFile } from "@omniqa/core";

const q = (s: string): string => JSON.stringify(s);
/** A substring as a regex literal: `/\/cart\?x=1/`. */
const regexOf = (s: string): string => `/${s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/`;
/** A letter's subject or a link's caption as a regex literal, case aside: the mail fixture's `pattern`. */
const letterRegex = (s: string): string => `${regexOf(s)}i`;
/** The reason above a test.fixme, a comment line each. It is a model's text and quotes a page or a commit: every character that ends a line of JavaScript ends one here, or what follows it would be code. */
const fixmeLines = (fixme: string | undefined): string[] => (fixme === undefined ? [] : fixme.split(/[\n\r\u2028\u2029]/).map((l) => l.trim()).filter((l) => l !== "").map((l) => `// needs a human: ${l}`));
const head = (c: PlanCase, fixme: string | undefined, fixtures: string[]): string => `test${fixme === undefined ? "" : ".fixme"}(${q(testTitle(c))}, ${tagOption(c)}async ({ ${fixtures.join(", ")} }) => {`;

/** An admin step's arguments as a test shows them: `{ plan: "pro" }`, a name that is no identifier in quotes. */
const argsLiteral = (args: NonNullable<TestStep["args"]>): string => `{ ${Object.entries(args).map(([name, v]) => `${/^[A-Za-z_$][\w$]*$/.test(name) ? name : q(name)}: ${JSON.stringify(v)}`).join(", ")} }`;

/**
 * `captures`: a loginError step checks what the wrongPassword or the loginRefused step returned, so that step keeps it in
 * `loginError`. `named`: a later step signs the signed-up account in again, so the signUp step keeps it in `member`.
 */
function stepLine(s: TestStep, captures = false, named = false): string {
  switch (s.kind) {
    case "goto":
      return `await page.goto(${q(s.value)});`;
    case "login":
      return `await logIn(${q(s.value)});`;
    case "wrongPassword":
      return `${captures ? "const loginError = " : ""}await logIn(${q(s.value)}, { password: ${q(WRONG_PASSWORD)}, expect: "failure" });`;
    case "loginError":
      return `expect(loginError).toMatch(${regexOf(s.value)});`;
    case "signUp":
      return `${named ? "const member = " : ""}await signUp();`;
    case "loginAgain":
      return "await logIn(member);";
    case "loginRefused":
      return `${captures ? "const loginError = " : ""}await logIn(member, { expect: "failure" });`;
    case "admin":
      return `await admin(${q(s.value)}${s.args === undefined ? "" : `, ${argsLiteral(s.args)}`});`;
    case "do":
      return `await agent.do(${q(s.value)});`;
    case "assert":
      return assertLine(s.value, s.timeout);
    case "steps":
      return `await agent.steps.${s.value}();`;
    case "expectUrl":
      // a bare / is the site's root, not "any url": its path, read as such
      return `await expect(page).toHaveURL(${s.value === "/" ? '(url) => url.pathname === "/"' : regexOf(s.value)});`;
    case "mailFill":
      return "await mail.fill();";
    case "mailOpen":
      return `await mail.open(${s.subject === undefined ? "undefined" : letterRegex(s.subject)}, ${letterRegex(s.value)});`;
    case "mailExpect":
      return `await mail.expect(${letterRegex(s.subject ?? "")}${s.value === "" ? "" : `, ${q(s.value)}`});`;
    case "mailCode":
      return `await mail.code(${s.subject === undefined ? "" : letterRegex(s.subject)});`;
    default:
      return `await expect(page).toHaveTitle(${regexOf(s.value)});`;
  }
}

/** One `test()` block: the title `<id>: <title>`, the tags of its row, the fixtures the steps need; `fixme` (the reviewer's last feedback) makes it a test.fixme with the feedback as a comment. */
export function renderE2eTest(c: PlanCase, steps: TestStep[], fixme?: string): string {
  const has = (...kinds: StepKind[]): boolean => steps.some((s) => kinds.includes(s.kind));
  const fixtures = ["page", ...(has("do", "assert", "steps") ? ["agent"] : []), ...(has("login", "wrongPassword", ...OWN_LOGINS) ? ["logIn"] : []), ...(has("signUp") ? ["signUp"] : []), ...(has("admin") ? ["admin"] : []), ...(has(...MAIL_KINDS) ? ["mail"] : [])];
  const [captures, named] = [has("loginError"), has(...OWN_LOGINS)];
  return [...fixmeLines(fixme), head(c, fixme, fixtures), ...steps.map((s) => `  ${stepLine(s, captures, named)}`), "});"].join("\n");
}

/** A deterministic API test: the request as the actor, the status, the content type and the top-level JSON keys captured on the first run. */
export interface ApiTestSpec {
  method: string;
  path: string;
  /** `guest`, or a product.yaml account signed in through tests/<tier>/api/_auth.ts. */
  actor: string;
  /** A JSON object literal sent as the body. */
  body?: string;
  /** The request is the sign-up of tests/<tier>/api/_auth.ts: made through apiSignUp with generated credentials. */
  signUp?: boolean;
  /** With `fields` (here or in `before`): the product.yaml account whose fields they read. */
  account?: string;
  /** Request field → account field, read with accountFields at run time (the already-registered email of a sign-up, a member's id). */
  fields?: Record<string, string>;
  status: number;
  /** The answer is a redirect, which the request does not follow (maxRedirects: 0): the path its Location points at, asserted with toMatch. */
  redirectsTo?: string;
  contentType?: string;
  keys?: string[];
  /** Cookie names the request set or cleared on the first run; the test asserts them on the context afterwards. */
  cookiesSet?: string[];
  cookiesCleared?: string[];
  /** An error answer's top-level fields → the text each contains (the whole observed value or a part the writer picked), asserted with toContain. */
  values?: Record<string, string>;
  /** Requests made first on the same context, in order (a login, an item put in the cart): each asserted on its observed status and the cookies it set or cleared; the main request carries their cookies. */
  before?: { method: string; path: string; body?: string; fields?: Record<string, string>; status: number; cookiesSet?: string[]; cookiesCleared?: string[] }[];
}

const SHORTHAND = new Set(["get", "post", "put", "patch", "delete", "head"]);

/** `{ "email": fields["email"] }`: request fields read from the account at run time. */
const fieldsExpr = (fields: Record<string, string>): string => `{ ${Object.entries(fields).map(([k, v]) => `${q(k)}: fields[${q(v)}]`).join(", ")} }`;

/** A request on the api fixture: its JSON body, the account's fields merged over it; `asIs` keeps a redirect as the answer (maxRedirects: 0). */
function apiCall(r: { method: string; path: string; body?: string; fields?: Record<string, string> }, asIs = false): string {
  const method = r.method.toLowerCase();
  const overrides = r.fields === undefined ? undefined : fieldsExpr(r.fields);
  const data = overrides === undefined ? r.body : r.body === undefined ? overrides : `{ ...${r.body}, ${overrides.slice(2, -2)} }`;
  const options = [...(data === undefined ? [] : [`data: ${data}`]), ...(asIs ? ["maxRedirects: 0"] : [])];
  return SHORTHAND.has(method) ? `api.${method}(${q(r.path)}${options.length === 0 ? "" : `, { ${options.join(", ")} }`})` : `api.fetch(${q(r.path)}, { ${[`method: ${q(r.method)}`, ...options].join(", ")} })`;
}

/** The cookie checks after a request: the names it set are on the context, the ones it cleared are not. */
const cookieChecks = (cookies: string, set: string[] = [], cleared: string[] = []): string[] => [...(set.length === 0 ? [] : [`  expect(${cookies}).toEqual(expect.arrayContaining([${set.map(q).join(", ")}]));`]), ...cleared.map((name) => `  expect(${cookies}).not.toContain(${q(name)});`)];

export function renderApiTest(c: PlanCase, spec: ApiTestSpec, fixme?: string): string {
  const before = spec.before ?? [];
  const lines = [
    ...(spec.actor === "guest" ? [] : [`  await apiLogIn(api, ${q(spec.actor)});`]),
    ...(spec.fields === undefined && !before.some((b) => b.fields !== undefined) ? [] : [`  const fields = accountFields(${q(spec.account ?? spec.actor)});`]),
    // The before requests are plain steps: each request and its observed status, then the cookies it set or cleared.
    ...before.flatMap((b) => [`  expect((await ${apiCall(b)}).status()).toBe(${b.status});`, ...cookieChecks("(await api.storageState()).cookies.map((c) => c.name)", b.cookiesSet, b.cookiesCleared)]),
    spec.signUp === true ? `  const { response } = await apiSignUp(api${spec.fields === undefined ? "" : `, ${fieldsExpr(spec.fields)}`});` : `  const response = await ${apiCall(spec, spec.redirectsTo !== undefined)};`,
    `  expect(response.status()).toBe(${spec.status});`,
    ...(spec.redirectsTo === undefined ? [] : [`  expect(response.headers()["location"]).toMatch(${regexOf(spec.redirectsTo)});`]),
    ...(spec.contentType === undefined ? [] : [`  expect(response.headers()["content-type"]).toMatch(${regexOf(spec.contentType)});`]),
    ...(spec.keys === undefined ? [] : [`  expect(Object.keys(await response.json()).toSorted()).toEqual([${[...spec.keys].toSorted().map(q).join(", ")}]);`]),
    ...Object.entries(spec.values ?? {}).map(([k, v]) => `  expect((await response.json())[${q(k)}]).toContain(${q(v)});`),
    ...((spec.cookiesSet?.length ?? 0) > 0 || (spec.cookiesCleared?.length ?? 0) > 0 ? ["  const cookies = (await api.storageState()).cookies.map((c) => c.name);"] : []),
    ...cookieChecks("cookies", spec.cookiesSet, spec.cookiesCleared),
  ];
  return [...fixmeLines(fixme), head(c, fixme, ["api"]), ...lines, "});"].join("\n");
}

const HEADERS: Record<CaseType, string> = {
  e2e: '// Written by omniqa write from tests/plan.md; edit freely, the recordings live in __recordings__/.\nimport { test, expect } from "omniqa/test";\n',
  api: '// Written by omniqa write from tests/plan.md and api/endpoints.md; deterministic request tests, edit freely.\nimport { test, expect } from "omniqa/test";\n',
};
const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The line that opens the block titled `<id>: …`. */
const opening = (id: string): RegExp => new RegExp(`^test(?:\\.fixme)?\\(\\s*["'\`]${escapeRegex(id)}: `);

/** The lines of the block titled `<id>: …`: from its `// needs a human` comments to the first `});` at column 0. */
export function findTest(source: string, id: string): { start: number; end: number } | undefined {
  const lines = source.split("\n");
  const open = opening(id);
  let start = lines.findIndex((l) => open.test(l));
  if (start < 0) return undefined;
  while (start > 0 && lines[start - 1]!.startsWith("// needs a human: ")) start--;
  // ponytail: a block ends at the first `});` at column 0; a hand-edited body that closes a nested callback that way is cut short.
  let end = lines.findIndex((l, i) => i >= start && /^\}\);\s*$/.test(l));
  if (end < 0) end = lines.length - 1;
  return { start, end };
}

/** The approved tests of a case's group: the group's tag, and each test's `<file> › <title>` line with its steps under it. */
export type GroupTests = { group: string; lines: string[] };

/** How much of its group's approved tests a writer and a reviewer are shown with a case, in characters. */
const GROUP_TESTS_MAX = 6000;

/**
 * The approved tests of an e2e case's group (its tag), as the writer and the reviewer of the case's test are shown them: every
 * other written e2e case of that tag whose test is in its file, a `test.fixme` aside, by `<file> › <title>` and under that its
 * steps as the file has them. Two tests of one flow that a writer had worded apart each recorded the flow's steps its own way,
 * and one of them passed where the other did not: the same step in the same words is what a later test can go by, and what steps
 * shared by tests are made of. Undefined where the case has no tag or its group no such test.
 * ponytail: whole tests in the plan's order while they fit in `max` characters, the first whatever its length, and the ones that do
 * not fit named without their steps; the tests nearest to the case first (by the pages its routes share with theirs), if a group
 * outgrows that room.
 */
export async function groupTests(cwd: string, plan: Plan, c: PlanCase, max = GROUP_TESTS_MAX): Promise<GroupTests | undefined> {
  const group = testGroup(c.tags ?? []);
  if (group === UNTAGGED || c.type !== "e2e") return undefined;
  const [lines, more]: [string[], string[]] = [[], []];
  let size = 0;
  for (const other of plan.suites.flatMap((suite) => suite.cases)) {
    if (other.id === c.id || other.type !== "e2e" || other.status !== "written" || other.file === undefined || testGroup(other.tags ?? []) !== group) continue;
    const source = (await readFile(join(cwd, other.file), "utf8").catch(() => "")).split("\n");
    const at = findTest(source.join("\n"), other.id);
    // ponytail: the steps are the lines between the one that opens the block and its `});`: a head a hand broke over lines shows its rest among them.
    if (at === undefined || !(source[at.start] as string).startsWith("test(")) continue;
    const test = [`${other.file} › ${testTitle(other)}`, ...source.slice(at.start + 1, at.end)];
    const length = test.join("\n").length;
    if (lines.length > 0 && size + length > max) more.push(test[0] as string);
    else {
      size += length;
      lines.push(...test);
    }
  }
  if (lines.length === 0) return undefined;
  return { group, lines: [...lines, ...(more.length === 0 ? [] : ["More approved tests of the group, their steps not shown:", ...more])] };
}

/** The file without the block titled `<id>: …` and the blank line before it; undefined when no test is left in it. */
export function removeTest(source: string, id: string): string | undefined {
  const found = findTest(source, id);
  const lines = source.split("\n");
  if (found !== undefined) {
    const from = found.start > 0 && lines[found.start - 1] === "" ? found.start - 1 : found.start;
    lines.splice(from, found.end - from + 1);
  }
  return lines.some((line) => /^test(?:\.\w+)?\(/.test(line)) ? lines.join("\n") : undefined;
}

/**
 * Why the block under a case's id is not the case's to replace or rewrite: it carries another title, so it is another case's
 * test. Ids were handed out again by position until a re-plan kept them, so a plan revised by an older version can name one
 * case where the file holds the reviewed test of another; a row renamed by hand reads the same. Titles are compared as a
 * re-plan compares them, whatever their letter case. Undefined when the file holds no block under the id, or the case's own.
 */
export function otherCase(source: string | undefined, c: PlanCase, rel: string): string | undefined {
  const line = source?.split("\n").find((l) => opening(c.id).test(l));
  const m = line === undefined ? null : new RegExp(TITLE.source).exec(line);
  if (m === null) return undefined;
  // The title as the file spells it, read as JavaScript reads it: the writer's own (JSON), or one a hand or a linter quoted otherwise.
  let title = (m[2] as string).replace(/\\(.)/g, "$1");
  if (m[1] === '"') {
    try {
      title = JSON.parse(`"${m[2] as string}"`) as string;
    } catch {
      // a title only a hand could write: compared as it is spelled, its escapes dropped
    }
  }
  if (title.trim().toLowerCase() === testTitle(c).trim().toLowerCase()) return undefined;
  return `${rel} holds a test titled ${q(title)} under this case's id, and this case is ${q(testTitle(c))}: another case's test is not replaced. Give that test the id and title of its own row in tests/plan.md, or remove it when it has none, then write ${c.id} again`;
}

/** The opening of a test as OmniQA writes it, up to its options: what `withTags` replaces. */
const HEAD = /^(test(?:\.fixme)?\("(?:[^"\\]|\\.)*", )(?:\{ tag: \[[^\]]*\] \}, )?/m;
/** `block` with these tags, and a mark for each of these devices, in place of its own. */
export const withTags = (block: string, tags: string[], devices: string[] = []): string => block.replace(HEAD, (_all, start: string) => `${start}${tagOption({ tags, devices })}`);

/**
 * The source with what the tag list of the test `<id>: …` says (its tags, the marks of its devices) put through `change`, read
 * where a run reads it. A file without that test, and a list `change` leaves as it is, come back as they are; a test without
 * options gets them.
 */
function relist(source: string, id: string, change: (said: string[]) => string[]): string {
  for (const m of source.matchAll(TEST_CALL)) {
    if (!(m[3] as string).startsWith(`${id}: `)) continue;
    const said = m[4];
    const before = said === undefined ? [] : [...said.matchAll(/["'`]([^"'`]+)["'`]/g)].map((t) => t[1] as string);
    const next = change(before);
    if (next.join("\n") === before.join("\n")) return source;
    const list = `[${next.map((t) => JSON.stringify(t)).join(", ")}]`;
    const end = m.index + m[0].length;
    if (said !== undefined) return `${source.slice(0, end - said.length)}${list}${source.slice(end)}`;
    // No tag yet: the options go after the title, in place of an empty `{}` a hand left there.
    const empty = /^\s*,\s*\{\s*\}/.exec(source.slice(end))?.[0] ?? "";
    return `${source.slice(0, end)}, { tag: ${list} }${source.slice(end + empty.length)}`;
  }
  return source;
}

/** The source with the tags of the test `<id>: …` renamed (`{ "@auth": "@login" }`); two tags given one name are said once. */
export const retagTest = (source: string, id: string, renames: Record<string, string>): string => relist(source, id, (said) => [...new Set(said.map((t) => renames[t] ?? t))]);

/** The source with the test `<id>: …` marked for these devices and no other (`*desktop`), its tags left as they are. */
export const remarkTest = (source: string, id: string, devices: string[]): string => relist(source, id, (said) => [...said.filter((t) => !t.startsWith("*")), ...devices.map(deviceMark)]);

/** `block` replaces the block of the same id, or is appended; a new file starts with the header and the import; an api test that signs in gets the _auth import. */
export function upsertTest(source: string | undefined, id: string, block: string, kind: CaseType): string {
  let text = source ?? HEADERS[kind];
  const found = findTest(text, id);
  if (found === undefined) {
    text = `${text.replace(/\n*$/, "\n")}\n${block}\n`;
  } else {
    const lines = text.split("\n");
    // Once a test exists its tags and the marks of its devices are its file's: what a hand or the plan's page set there is kept when the test is written again.
    const kept = scanTestSource(lines.slice(found.start, found.end + 1).join("\n"), "")[0];
    lines.splice(found.start, found.end - found.start + 1, ...(kept === undefined ? block : withTags(block, kept.tags, kept.devices)).split("\n"));
    text = lines.join("\n");
  }
  if (kind === "api") {
    // The helpers the file's blocks use decide its imports: apiLogIn and apiSignUp from _auth.ts, accountFields from omniqa/test.
    const used = ["apiLogIn", "apiSignUp"].filter((n) => text.includes(`${n}(`));
    if (used.length > 0) {
      const line = `import { ${used.join(", ")} } from "./_auth.ts";`;
      text = /^import \{[^}]*\} from "\.\/_auth(\.ts)?";$/m.test(text) ? text.replace(/^import \{[^}]*\} from "\.\/_auth(\.ts)?";$/m, line) : text.replace(/(import \{ test, expect[^\n]*\} from "omniqa\/test";\n)/, `$1${line}\n`);
    }
    if (text.includes("accountFields(")) text = text.replace('import { test, expect } from "omniqa/test";', 'import { test, expect, accountFields } from "omniqa/test";');
  }
  return text;
}

/** Bun's own transpiler: the one thing of Bun's, past its launch, that OmniQA calls by name. */
declare const Bun: { Transpiler: new (options: { loader: "ts" }) => { transformSync(code: string): string } };

/** TypeScript as Bun reads it, printed as JavaScript; what does not parse is thrown. Nothing is run. */
export const transpile = (text: string): string => new Bun.Transpiler({ loader: "ts" }).transformSync(text);

/** The first of what `transpile` threw: several errors come as one AggregateError, one comes as itself. */
export const syntaxError = (err: unknown): { message?: string; position?: { line?: number } } => (err instanceof AggregateError ? err.errors[0] : err) as { message?: string; position?: { line?: number } };

/** The file parsed as Bun reads TypeScript, never run: undefined when it parses, else its first error and the line it is on. */
export async function checkSyntax(file: string): Promise<string | undefined> {
  // ponytail: a syntax check, not a type check; `tsc --noEmit -p` on the project's tsconfig is the upgrade when a wrong fixture name should fail here instead of at run time.
  try {
    transpile(await readFile(file, "utf8"));
    return undefined;
  } catch (err) {
    const first = syntaxError(err);
    return `SyntaxError: ${first.message ?? String(err)}${first.position?.line === undefined ? "" : ` (line ${first.position.line})`}`;
  }
}

/** A step in a few words, for a refusal that names it. */
function stepWords(s: TestStep): string {
  switch (s.kind) {
    case "login":
      return `login ${s.value}`;
    case "wrongPassword":
      return `wrong password as ${s.value}`;
    case "signUp":
      return "sign up";
    case "steps":
      return callWords(s.value);
    case "loginAgain":
      return "sign in again";
    case "loginRefused":
      return "sign in again, refused";
    case "admin":
      return `admin ${s.value}`;
    case "mailFill":
      return "type the test's address";
    case "mailCode":
      return "type the letter's code";
    case "mailOpen":
      return `open the letter's link ${s.value}`;
    case "mailExpect":
      return `read the letter ${s.subject ?? ""}`;
    default:
      return s.value;
  }
}

/**
 * Why a case on the read-only production tier cannot have these steps: the first login, un-recorded do, or recorded mutating action;
 * undefined when every step only navigates, follows links and reads. `inside`: what a steps function has recorded, its steps in
 * their order, by which the call of one is judged.
 */
export function readOnlyViolation(steps: TestStep[], recorded: Map<number, Entry>, inside?: (name: string) => Entry[]): string | undefined {
  const rule = "a case on the read-only production tier may only follow links and read";
  let index = 0;
  for (const [i, s] of steps.entries()) {
    const at = `step ${i + 1} (${q(stepWords(s))})`;
    if (s.kind === "login" || OWN_LOGINS.includes(s.kind)) return `${at} signs in, which types into a form: ${rule}`;
    if (s.kind === "admin") return `${at} changes the product through its admin API: ${rule}`;
    if (s.kind === "wrongPassword") return `${at} signs in with a wrong password, which types into a form: ${rule}`;
    if (s.kind === "signUp") return `${at} creates an account: ${rule}`;
    if (s.kind === "mailFill" || s.kind === "mailCode") return `${at} types into a form: ${rule}`;
    if (s.kind === "mailOpen" || s.kind === "mailExpect") return `${at} reads a letter, which only a change on the product sends: ${rule}`;
    if (!placed(s)) continue;
    const entry = recorded.get(index++);
    if (s.kind === "assert") continue;
    const own = s.kind === "steps" ? (inside?.(s.value) ?? []) : [];
    if (s.kind === "steps" && own.length === 0) return `${at} has no recorded actions: run it in a session first (the steps tool) so its actions are known to be read-only`;
    if (s.kind === "do" && (entry === undefined || !("actions" in entry))) return `${at} has no recorded actions: walk the flow in a session first so the actions are known to be read-only`;
    const bad = [entry, ...own].flatMap((one) => (one !== undefined && "actions" in one ? one.actions : [])).find(actionMutates);
    if (bad !== undefined) return `${at} would ${describeAction(bad)}: ${rule}`;
  }
  return undefined;
}

/** What a step's key says of its words: the key without the place before them (`stepKey`). */
const wordsOf = (key: string): string => key.slice(key.indexOf(":") + 1);

/** The address a recorded step navigates to: a goto in disguise, which a user never makes. */
// ponytail: a navigate with a value is an address; a device's empty navigate (reopen the app) is not one.
const navigatesTo = (entry: Entry | undefined): string | undefined => (entry !== undefined && "actions" in entry ? entry.actions.find((a) => a.verb === "navigate" && (a.value ?? "") !== "")?.value : undefined);

/** How such a page is reached instead, as both the step and `write_test` say it. */
const AS_A_USER = "reach that page the way a user does (click the link or button that leads there, opening the menu that hides it first), or start the test there with its one goto";

/** The first do step the session walked as a navigation to an address; undefined when every recorded do clicks, types or reads. */
export function navigatedStep(steps: TestStep[], recorded: Map<number, Entry>): string | undefined {
  let index = 0;
  for (const [i, s] of steps.entries()) {
    if (!placed(s)) continue;
    const to = navigatesTo(recorded.get(index++));
    if (to !== undefined) return `step ${i + 1} (${q(s.value)}) was walked as navigate to ${to}, not a click: ${AS_A_USER}`;
  }
  return undefined;
}

/**
 * What a session's do answered, with a line more where the step it has just recorded (the recording's last) was walked as a
 * navigation: said at the step, where the walk can turn back, and not only by `write_test` once the whole flow is walked.
 */
function navigatedNow(result: string, recording: Record<string, Entry>): string {
  const to = navigatesTo(Object.values(recording).at(-1));
  return to === undefined ? result : `${result}\nThis step was walked as navigate to ${to}, not a click, and write_test refuses a test with such a step: ${AS_A_USER}`;
}

/** How API tests sign in, generated once a tier into tests/<tier>/api/_auth.ts from api/auth.md and crawl/forms.md. */
export interface LoginSpec {
  method: string;
  path: string;
  /** How the fields travel: a JSON body or a form body. */
  body: "json" | "form";
  /** Request field name → product.yaml account field name. */
  fields: Record<string, string>;
  /** The cookie that marks a session after the login; empty when unknown. */
  sessionCookie: string;
  /** Same-origin requests made before the login on the same context, their cookies kept: a config or CSRF call a bare login would miss. */
  before?: { method: string; path: string }[];
}

const describeBefore = (before: LoginSpec["before"]): string => (before === undefined || before.length === 0 ? "" : ` after ${before.map((b) => `${b.method} ${b.path}`).join(", ")}`);

/**
 * The same-origin requests of api/auth.md's observed login flow that set a cookie before the login request itself (a config or
 * CSRF call a bare POST would miss); placeholders and other hosts are dropped, and the flow after the login is not read.
 */
export function loginPrelude(authMd: string, method: string, path: string): { method: string; path: string }[] {
  const login = new RegExp(`^\\d+\\. ${escapeRegex(method.toUpperCase())} ${escapeRegex(path)} → `);
  const before: { method: string; path: string }[] = [];
  for (const line of authMd.split("\n")) {
    if (login.test(line)) return before;
    const m = /^\d+\. ([A-Z]+) (\/\S*) → \d+ .*\(sets a cookie\)/.exec(line);
    if (m !== null && !m[2]!.includes("{") && !before.some((b) => b.method === m[1] && b.path === m[2])) before.push({ method: m[1]!, path: m[2]! });
  }
  return [];
}

/** A model's words inside a block comment: the two characters that end one are kept apart. */
const inComment = (s: string): string => s.replaceAll("*/", "* /");
/** The same inside a template literal: a backslash, a backtick and `${` are written as the characters they are. */
const inTemplate = (s: string): string => s.replace(/\\|`|\$\{/g, "\\$&");
/** JSON on a `//` line: JSON.stringify leaves U+2028 and U+2029 as they are, and each ends a line of JavaScript, so they are written as the escapes that read back the same. */
const jsonLine = (value: unknown): string => JSON.stringify(value).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);

/**
 * `tests/<tier>/api/_auth.ts`: the login helper (`apiLogIn`) and the sign-up helper (`apiSignUp`), each behind its spec line.
 * A path, a method and a cookie name are a model's words (or a hand edit read back): each is written as data, in a string, or
 * escaped for the comment, the template or the marker line it stands in, so nothing in one can become code of the helper.
 */
export function renderAuth(login?: LoginSpec, signUp?: SignUpSpec): string {
  const imports = [...(login === undefined ? [] : ["accountFields"]), ...(signUp === undefined ? [] : ["signUpWith"])];
  const loginLines = login === undefined ? [] : [
    `/** Sign the request context in as a product.yaml account: ${inComment(`${login.method} ${login.path} with the account's fields${describeBefore(login.before)}${login.sessionCookie === "" ? "" : `; the session is the ${login.sessionCookie} cookie`}`)}. */`,
    "export async function apiLogIn(api: APIRequestContext, account: string): Promise<void> {",
    "  const fields = accountFields(account);",
    ...(login.before === undefined || login.before.length === 0 ? [] : [`  for (const r of ${JSON.stringify(login.before)}) await api.fetch(r.path, { method: r.method });`]),
    `  const response = await api.fetch(${q(login.path)}, { method: ${q(login.method)}, ${login.body === "json" ? "data" : "form"}: { ${Object.entries(login.fields).map(([k, v]) => `${q(k)}: fields[${q(v)}]`).join(", ")} } });`,
    `  if (!response.ok()) throw new Error(\`apiLogIn(\${account}): ${inTemplate(`${login.method} ${login.path}`)} answered HTTP \${response.status()}\`);`,
    "}",
    "",
  ];
  const signUpLines = signUp === undefined ? [] : [
    `/** Sign a throwaway account up through ${inComment(`${signUp.method} ${signUp.path}`)} with a generated email and password (overrides win: an existing account's email for the taken case); the response comes back unjudged with the credentials. Refused where mutations are off, on either tier. */`,
    `export const apiSignUp = (api: APIRequestContext, overrides: Record<string, string> = {}) => signUpWith(api, ${JSON.stringify(signUp)}, overrides);`,
    "",
  ];
  return [
    ...(login === undefined ? [] : [`${AUTH_MARK}${jsonLine(login)}`]),
    ...(signUp === undefined ? [] : [`${SIGNUP_MARK}${jsonLine(signUp)}`]),
    "// Written by omniqa write from api/auth.md and crawl/forms.md: how an API test signs in or signs up. Edit freely; the first lines are what omniqa write reads back.",
    'import type { APIRequestContext } from "omniqa/test";',
    `import { ${imports.join(", ")} } from "omniqa/test";`,
    "",
    ...loginLines,
    ...signUpLines,
  ].join("\n");
}

/**
 * A self-deletion endpoint among api/endpoints.md's rows and xref.md's code routes: a DELETE on one user (`…/users/{x}`), the
 * one sharing the longest prefix with the sign-up path (the product's own API before an admin one), then the shorter; its
 * placeholder becomes {id}, read from the sign-up answer's `id` field, and the account's password goes along as the
 * confirmation a self-deletion usually asks for (one real product's staging answers 418 "Password does not match" without it).
 */
export function selfDeletion(knowledge: string, signUpPath: string): SignUpSpec["teardown"] {
  // ponytail: one user under a users resource; a DELETE /api/me or /api/account without an id is not found (pass teardown by hand when the product has one).
  const paths = [...new Set([...knowledge.matchAll(/\bDELETE (\/[\w./{}-]*\/users?\/)\{\w+\}(?=[`\s(]|$)/gm)].map((m) => `${m[1]}{id}`))];
  const shared = (p: string): number => {
    let i = 0;
    while (i < p.length && p[i] === signUpPath[i]) i++;
    return i;
  };
  const best = paths.toSorted((a, b) => shared(b) - shared(a) || a.length - b.length)[0];
  return best === undefined ? undefined : { method: "DELETE", path: best, idKey: "id", fields: { password: "password" } };
}

export function parseAuth(text: string): LoginSpec | undefined {
  const spec = loginJson(text) as LoginSpec | undefined;
  if (spec === undefined || typeof spec.method !== "string" || typeof spec.path !== "string" || (spec.body !== "json" && spec.body !== "form") || typeof spec.fields !== "object") return undefined;
  const before = Array.isArray(spec.before) ? spec.before.filter((b) => typeof b?.method === "string" && typeof b.path === "string") : undefined;
  return { method: spec.method, path: spec.path, body: spec.body, fields: spec.fields, sessionCookie: spec.sessionCookie ?? "", ...(before === undefined ? {} : { before }) };
}

export interface ApiObservation {
  status: number;
  /** A redirect, which the request client does not follow: the path its Location points at. Never set through a page, whose fetch follows it. */
  redirectsTo?: string;
  /** The media type without parameters: `application/json`. */
  contentType: string;
  /** The top-level keys of a JSON object body, sorted; empty otherwise. The body itself is never kept. */
  keys: string[];
  /** The cookie names the context holds after the calls. */
  cookies: string[];
  /** Cookie names the request itself set (a login's session) and cleared (a logout's), against the context right before it. */
  cookiesSet: string[];
  cookiesCleared: string[];
  /** The first characters of a text body (an error message says what the product wants), account values redacted; empty for other bodies. */
  excerpt: string;
  /** A sign-up's account, deleted (or left) right after the request: write_signup's check of the teardown. */
  teardown?: Teardown;
  /** The top-level fields CaptureOptions.values asked for, as the answer had them (texts redacted like the excerpt). */
  values?: Record<string, unknown>;
  /** The before requests' answers, in order: the status, the cookie names each set or cleared, a text answer's excerpt. */
  before?: { status: number; cookiesSet: string[]; cookiesCleared: string[]; excerpt: string }[];
}

/** The first 200 characters of a text or JSON body, on one line; empty for HTML and binary answers. */
function excerptOf(contentType: string, text: string, redact: (s: string) => string): string {
  if (!/json|text\/plain/.test(contentType)) return "";
  return redact(text.replace(/\s+/g, " ").trim()).slice(0, 200);
}

/** How the writer's own requests reach the environment: the fixture's `api.mode` (a page that opened the url first, or the request client) and the seed that page gets. */
export interface CaptureOptions {
  mode?: ApiMode;
  seed?: ContextSeed;
  /** The request is a sign-up: made through signUpWith with generated credentials (and these overrides) instead of as given. */
  signUp?: { spec: SignUpSpec; overrides: Record<string, string>; where: SignUpWhere };
  /** Applied to the body excerpts: the account values never travel into a tool result. */
  redact?: (s: string) => string;
  /** Top-level fields of a JSON object answer to bring back (an error's message), never the rest of the body. */
  values?: string[];
}

/** A request context the way the `api` fixture builds it in each mode. */
async function openApi(baseUrl: string, o: CaptureOptions): Promise<{ api: APIRequestContext; close(): Promise<void> }> {
  if (o.mode !== "page") {
    const api = requestApi(baseUrl, o.seed?.httpAuth);
    return { api, close: () => api.dispose() };
  }
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ baseURL: baseUrl, ...contextOptionsFor(o.seed, baseUrl) });
    if (o.seed !== undefined) await seedContext(context, o.seed, baseUrl);
    const page = await context.newPage();
    await page.goto(baseUrl);
    return { api: pageApi(page, baseUrl), close: () => browser.close() };
  } catch (err) {
    await browser.close();
    throw err;
  }
}

/** A request's JSON body: the literal it was given, the account's values merged over it. */
const dataOf = (r: { body?: string; extra?: Record<string, string> }) => (r.body === undefined && r.extra === undefined ? undefined : { ...(r.body === undefined ? {} : (JSON.parse(r.body) as Record<string, unknown>)), ...r.extra });

/**
 * One request as the actor (signed in through the login spec first when given): the status, the content type, the top-level keys and the cookie names; never the body.
 * A redirect is the answer and is not followed, so a guest sent to the login page is observed turned away (302, where it points) instead of as the login page's 200;
 * through a page (`mode: page`) the redirect is followed, as a page's fetch hides it. The login, the before requests and a sign-up follow theirs.
 * ponytail: where a redirect points is the path of its Location; one to another host is told by its path alone.
 */
export async function captureApi(baseUrl: string, spec: { method: string; path: string; body?: string; /** Account values merged into the body (never written into a test; read back through accountFields). */ extra?: Record<string, string>; /** Requests made first on the same context, after the login. */ before?: { method: string; path: string; body?: string; extra?: Record<string, string> }[] }, login?: { spec: LoginSpec; fields: Record<string, string> }, o: CaptureOptions = {}): Promise<ApiObservation> {
  const { api, close } = await openApi(baseUrl, o);
  const redact = o.redact ?? ((s: string) => s);
  try {
    if (login !== undefined) {
      for (const b of login.spec.before ?? []) await api.fetch(b.path, { method: b.method });
      const data = Object.fromEntries(Object.entries(login.spec.fields).map(([k, v]) => [k, login.fields[v] ?? ""]));
      const r = await api.fetch(login.spec.path, { method: login.spec.method, ...(login.spec.body === "json" ? { data } : { form: data }) });
      if (!r.ok()) {
        const why = excerptOf((r.headers()["content-type"] ?? "").split(";")[0] as string, await r.text().catch(() => ""), redact);
        throw new Error(`login ${login.spec.method} ${login.spec.path} answered HTTP ${r.status()}${why === "" ? "" : `: ${why}`}`);
      }
    }
    const names = async (): Promise<string[]> => (await api.storageState()).cookies.map((c) => c.name);
    const prior: NonNullable<ApiObservation["before"]> = [];
    for (const b of spec.before ?? []) {
      const was = await names();
      const data = dataOf(b);
      const r = await api.fetch(b.path, { method: b.method, ...(data === undefined ? {} : { data }) });
      const now = await names();
      prior.push({ status: r.status(), cookiesSet: now.filter((n) => !was.includes(n)), cookiesCleared: was.filter((n) => !now.includes(n)), excerpt: excerptOf((r.headers()["content-type"] ?? "").split(";")[0]!.trim(), await r.text().catch(() => ""), redact) });
    }
    const before = await names();
    const data = dataOf(spec);
    let signed: SignUpResult | undefined;
    const response = o.signUp === undefined ? await api.fetch(spec.path, { method: spec.method, ...(data === undefined ? {} : { data }), ...(o.mode === "page" ? {} : { maxRedirects: 0 }) }) : (signed = await signUpWith(api, o.signUp.spec, o.signUp.overrides, o.signUp.where)).response;
    // A sign-up's generated credentials never reach an excerpt either.
    const hide = redactor(signed === undefined ? [] : [signed.email, signed.password, signed.username]);
    const show = (s: string): string => hide(redact(s));
    const contentType = (response.headers()["content-type"] ?? "").split(";")[0]!.trim();
    const text = await response.text().catch(() => "");
    let keys: string[] = [];
    let values: Record<string, unknown> | undefined;
    if (/json/.test(contentType)) {
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      if (typeof body === "object" && body !== null && !Array.isArray(body)) {
        const fields = body as Record<string, unknown>;
        keys = Object.keys(fields).toSorted();
        if (o.values !== undefined) values = Object.fromEntries(o.values.filter((k) => k in fields).map((k) => [k, typeof fields[k] === "string" ? show(fields[k]) : fields[k]]));
      }
    }
    const after = await names();
    const [teardown] = await tearDown(api);
    const requested = new URL(spec.path, baseUrl);
    const location = response.status() >= 300 && response.status() < 400 ? response.headers()["location"] : undefined;
    const redirectsTo = location !== undefined && URL.canParse(location, requested) ? new URL(location, requested).pathname : undefined;
    return { status: response.status(), ...(redirectsTo === undefined ? {} : { redirectsTo }), contentType, keys, cookies: after, cookiesSet: after.filter((n) => !before.includes(n)), cookiesCleared: before.filter((n) => !after.includes(n)), excerpt: excerptOf(contentType, text, show), ...(teardown === undefined ? {} : { teardown }), ...(values === undefined ? {} : { values }), ...(prior.length === 0 ? {} : { before: prior }) };
  } finally {
    // A request that failed after a sign-up still deletes its account.
    await tearDown(api);
    await close();
  }
}

/**
 * Why an error text cannot be asserted: it carries an account value or a credential (redacted to `[redacted]` by then), or a word
 * the crawl's id rule would replace (a number, 12 hex characters in a row) or that reads like a token (24 characters or more
 * mixing letters and digits); undefined when it is stable.
 */
export function unstableValue(text: string): string | undefined {
  if (text.includes("[redacted]")) return "it carries an account value";
  return text.split(/[^\w.+/=-]+/).some(idLike) ? "a word in it looks like an id or a token" : undefined;
}
const idLike = (w: string): boolean => /^\d+$/.test(w) || /[0-9a-f]{12,}/i.test(w) || (w.length >= 24 && /\d/.test(w) && /[a-z]/i.test(w));

/** The steps functions a test calls, as the reviewer of the test and the fixer of its failure are shown them: each with the lines of its body. None for a test that calls none. */
export async function calledSteps(cwd: string, functions: ReadonlyMap<string, StepsFunction>, steps: TestStep[]): Promise<string[]> {
  const called = steps.filter((s) => s.kind === "steps").map((s) => s.value);
  return called.length === 0 ? [] : ["Steps functions the test calls, each as one step (agent.steps.<name>()); their steps are other tests' too, and are not this test's to word:", ...(await shownSteps(cwd, functions, { only: called }))];
}

/** What a recorded do or assert holds, as a reviewer reads it under the step's words. */
const saidOf = (entry: Exclude<Entry, StepsEntry>, words: string): string => ("actions" in entry ? `do ${JSON.stringify(words)}: ${entry.actions.map((a) => `${describeAction(a)}${a.reaction === "none" ? " (changed nothing on the page)" : ""}`).join("; ") || "no actions"}` : `assert ${JSON.stringify(words)}: evidence ${describeEvidence(entry.evidence)}`);

/**
 * `1. do "…": click role button "Add to cart"`, `2. assert "…": evidence "…"` (or, for a result it waited for, `evidence appeared: 1 × …`):
 * what the recording holds for a test's do and assert steps. An action the page did not answer when it was recorded says so: a control
 * that is dead on one device is the same action there, no later run on that device fails for it, and the reviewer of these lines is
 * the one who can tell.
 */
export async function recordedStepLines(testDir: string, file: string, c: PlanCase, steps: TestStep[], project: RecordingProject, functions?: ReadonlyMap<string, StepsFunction>): Promise<string[]> {
  const store = await openRecording(recordingPath(testDir, file), project);
  const lines: string[] = [];
  let j = 0;
  for (const s of steps) {
    if (!placed(s)) continue;
    const entry = store.get(testTitle(c), stepKey(j, placedWords(s)));
    const n = lines.length + 1;
    if (s.kind === "steps") {
      // The call of a steps function: what the function has recorded, which is what every test that calls it replays.
      const fn = functions?.get(s.value);
      const own = fn === undefined ? [] : (await recordedSteps(testDir, caseTier(c), fn, project)).filter((one): one is Exclude<Entry, StepsEntry> => !("steps" in one));
      lines.push(`${n}. steps ${JSON.stringify(s.value)}: ${own.map((one) => saidOf(one, "actions" in one ? one.intent : one.claim)).join("; ") || "not recorded"}`);
    } else if (entry === undefined || "steps" in entry) lines.push(`${n}. ${s.kind} ${JSON.stringify(s.value)}: not recorded`);
    else lines.push(`${n}. ${saidOf(entry, s.value)}`);
    j++;
  }
  return lines;
}

export interface CaseRun {
  code: number;
  report?: JsonReport;
  summary?: RunSummary;
  /** Why there is no report. */
  error?: string;
}

/** One omniqa test run of the given case ids (their titles start with `<id>: `) on a project and environment, with a JSON report; explore and heal are opt-in. */
/**
 * The pattern that runs these cases and no other: each id whole, at the start of a test's title. The runner matches it against
 * the project, the file, the title path and the tags with a space between, and an id found anywhere in that would run the case
 * of a suite whose name ends with this one's too (`auth-1: ` is in `admin-auth-1: `).
 */
export const caseGrep = (ids: string[]): string => `(?:^| )(?:${ids.map((id) => escapeRegex(`${id}: `)).join("|")})`;

export async function runCase(cwd: string, env: NodeJS.ProcessEnv, o: { ids: string[]; files?: string[]; envName: string; project: string; explore?: boolean; heal?: boolean; reportName: string; log: (line: string) => void }): Promise<CaseRun> {
  const report = join(cwd, "test-results", `${o.reportName}.json`);
  await rm(report, { force: true });
  const code = await runSuite(["--retries=0", "--reporter=json", "--pass-with-no-tests", `--grep=${caseGrep(o.ids)}`, `--project=${o.project}`, ...(o.files ?? [])], cwd, { ...env, OMNIQA_ENV: o.envName, ...(o.explore === true ? { OMNIQA_ALLOW_EXPLORE: o.envName } : {}), ...(o.heal === true ? { OMNIQA_HEAL: "1" } : {}), OMNIQA_JSON_OUTPUT_FILE: report }, (line) => o.log(`run: ${line}`));
  try {
    const json = JSON.parse(await readFile(report, "utf8")) as JsonReport;
    return { code, report: json, summary: summarizeRun(json, { at: new Date().toISOString(), environment: o.envName, exitCode: code }) };
  } catch (err) {
    return { code, error: `the run left no report (omniqa test exited ${code}): ${firstLine((err as Error).message)}` };
  }
}

// ---- the writer: the writer role on the kernel, the authoring session, the first run, the reviewer ----

export interface WriterOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  config: OmniqaConfig;
  product: Product;
  /** The environment the session and the first run use: one of the case's own tier (writingEnvironment). */
  envName: string;
  environment: Environment;
  /** The omniqa.config.ts project the session and the first run use; a case's first run goes on from it to the other devices of the case (Selected.also). */
  project: string;
  /** The budgeted model layer every call goes through; first-run calls are charged to it. */
  budget: Budgeted;
  transcript: Transcript;
  /** Lines for the user (stdout). */
  out: (line: string) => void;
  /** Lines that stay (stderr): a restored draft, a session that would not close. */
  log: (line: string) => void;
  /** Progress lines: every kernel step, session line and first-run line, prefixed with the case's id (a terminal's status line). */
  progress: (line: string) => void;
}

export interface WriteResult {
  id: string;
  /** skipped: a case its owner accepted in tests/accepted-cases.yaml: it leaves the plan's work, with no test. */
  status: "written" | "needs-human" | "failed" | "skipped";
  /** The test file relative to the project. */
  file?: string;
  rounds: number;
  /** Every model call of the case: the writer's decisions, the session's executor and verifier, the first runs, the reviewer. */
  calls: number;
  by: { writer: number; session: number; run: number; reviewer: number };
  /** needs-human: the reviewer's last feedback, or why the writer ended without a test; failed: why. */
  feedback?: string;
  /** skipped: the test file the case's draft, or its earlier test, was taken out of (it may be gone with it). */
  removed?: string;
  ms: number;
}

export interface Writer {
  /** Write, first-run and review one case; throws BudgetExceeded when the budget runs out mid-case. */
  writeCase(s: Selected): Promise<WriteResult>;
  /** What the case it was last given has spent, by who asked: a case that was stopped has no result to say so. */
  spent(): WriteResult["by"];
  close(): Promise<void>;
}

/**
 * The writer's decisions per round: the knowledge reads, the session steps, write_test. A flow of ten steps takes about 25 and one of
 * twenty about 40, so a round ends on its own well before this; the cap on its and its session's calls (ROUND_BUDGET) is the limit that binds a runaway round.
 */
export const WRITER_BUDGET = 48;
/**
 * Model calls the writer and its session may spend in one round of a case; the next round counts from none again, WRITER_ROUNDS of
 * them at most. A round that reaches the cap ends the case (needs-human, with the last draft the reviewer judged where there is one)
 * and the run goes on. The first runs and the reviewer's one call come after the writing and are outside the cap: it is there to end a
 * writer that runs away, and a draft whose first run passed is not dropped for want of its last call. A written case costs about 35 and
 * a round that writes nothing up to 60, but a flow of ten steps spent about 130 in its first round on a real product, its first run
 * planning every step again (agentic runs). The cap was the whole case's then, every call in it, and left such a flow no second round:
 * 12 of 22 cases ended at it with a draft nobody could revise.
 */
export const ROUND_BUDGET = 160;
/** Executor actions per session step: one intent is one to three actions; a looping executor is cut off here, not at the agent's 25 (seen on the stage: 25 calls on one step, 84 in a round). */
export const SESSION_STEP_BUDGET = 8;
export const WRITER_MAX_TOKENS = 8_000;
export const WRITER_ROUNDS = 3;
const MAX_FILE = 16_000;

interface Draft {
  kind: CaseType;
  file: string;
  rel: string;
  block: string;
  steps: TestStep[];
  recorded: number;
  /** api: what write_api_test observed and asserted. */
  spec?: ApiTestSpec;
  observed?: string;
  /** The round line's parenthesis: `4 steps, 2 recorded` or the observation. */
  note: string;
}

/** The writer ended its run without a successful write_test. */
class GaveUp extends Error {}

/** A draft the reviewer judged, with its feedback and the test file and recording as its first run left them: what a case keeps when a later round ends without an approved test. */
interface Judged {
  draft: Draft;
  feedback: string;
  test: string | undefined;
  recording: string | undefined;
}

const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description });
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const clip = (text: string, max = MAX_FILE) => (text.length <= max ? text : `${text.slice(0, max)}\n… truncated: ${text.length - max} more characters`);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const secs = (ms: number) => `${Math.round(ms / 100) / 10} s`;
const firstLine = (text: string) => text.split("\n")[0] || "";
const bareTitle = (title: string): string => title.replace(/^[a-z0-9][a-z0-9-]*-\d+: /, "").trim().toLowerCase();

export const STEPS_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    steps: {
      type: "array",
      description: "The test's lines in order: one goto first (the starting page), then the do and assert values exactly as the session ran them",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: STEP_KINDS, description: "goto: open the starting page (the first step only; every later page is reached with a do that clicks its link or button, the way a user gets there); login: sign in as a product.yaml account; wrongPassword: sign in as that account with a wrong password, expecting the failure; loginError: a substring of the error that wrongPassword or loginRefused returned (what the session reported; an error toast may be gone before an assert reads the page); signUp: create a throwaway account through the sign-up spec of tests/api/_auth.ts (value empty; not where mutations are off); loginAgain: sign that account in again through the login page, as login_again did in the session (value empty); loginRefused: the same sign-in, expecting the product to refuse it (an account its admin deleted or blocked), and a loginError step after it checks the error it returned (value empty); admin: an action of .omniqa/admin.ts, run through the product's admin API as the admin tool ran it in the session (value: the action's name as the case prompt lists it; args: its arguments); do: one intent for agent.do; assert: one claim for agent.assert; steps: the call of a steps function the case prompt lists, as the steps tool ran it in the session at that point of the walk: all of its steps, one step of the test (value: the function's name); expectUrl: the path or path prefix the url shows, e.g. /categories/widgets (/ for the site's root), never a pattern; expectTitle: the title contains this text; the mail steps, where the product summary names a mailbox, on the test's own address (a signUp or a mailFill gives the product it): mailFill: type that address into the page's email field (value empty); mailOpen: open the link captioned value of the letter whose subject has subject (no subject: the newest letter with such a link); mailExpect: the letter whose subject has subject came and says value (value empty: that it came); mailCode: type the 6-digit code of the letter whose subject has subject (no subject: the newest letter with a code) into the page's field for it (value empty)" },
          value: { type: "string" },
          subject: { type: "string", description: "mailOpen, mailExpect, mailCode: words of the letter's subject as it shows them; leave it out for every other kind" },
          args: { type: "string", description: 'admin: the action\'s arguments as a JSON object, e.g. {"plan": "pro"}; leave it out for an action that takes none and for every other kind' },
          timeout: { type: "integer", description: "assert: how long the claim may take to come true, in milliseconds (180000 for three minutes), as the session's assert was given it: only where the product is still making the result when the step runs (a generated image, an export); leave it out for every other assert and every other kind" },
        },
        required: ["kind", "value"],
        additionalProperties: false,
      },
    },
  },
  required: ["steps"],
  additionalProperties: false,
};

async function readInside(root: string, path: string, label: string): Promise<string> {
  const target = resolve(root, path);
  if (target !== root && !target.startsWith(root + sep)) throw new Error(`path leaves ${label}`);
  return clip(await readFile(target, "utf8"));
}

/** A concrete path or path prefix: `/categories/widgets`, `/cart?x=1`, `/`; no scheme, host, placeholder or pattern. */
const URL_PATH = /^\/[^\s\\^$*|()[\]{}]*$/;

/** True when the text holds one of the values (the redactor's rule: four characters or more). */
const carries = (text: string, secrets: string[]): boolean => secrets.some((v) => v.length >= 4 && text.includes(v));

/**
 * The refusals a test's steps meet before they are written: one goto, the first step (later pages are reached the way a user
 * reaches them), non-empty values, paths, a known account, no account value or secret (`secrets`: product.yaml's account fields
 * and the env values the config names) in any value, at least one assertion.
 */
/** A path a model named for a request of the writer's own is a path of the environment: one that names another host would take the trial request there, with an account's fields. */
function onProduct(path: string, what = "path"): void {
  if (!path.startsWith("/")) throw new Error(`refused: ${what} must start with /, not ${JSON.stringify(path)}`);
  if (!sitePath(path)) throw new Error(`refused: ${what} must stay on the environment's own host, and ${JSON.stringify(path)} names another`);
}

/** A step's subject, where it names one: the empty one a model sends for another kind is none. */
const subjectOf = (s: TestStep): string | undefined => (typeof s.subject === "string" && s.subject.trim() !== "" ? s.subject.trim() : undefined);
/** The steps whose value may be empty: what they type or check needs no words. */
const BARE: StepKind[] = ["signUp", ...OWN_LOGINS, "mailFill", "mailCode", "mailExpect"];
/** The sign-ins a test expects to fail: one a test, since a loginError step checks the one error. */
const REFUSED: StepKind[] = ["wrongPassword", "loginRefused"];

/**
 * An admin step's arguments, where it is given any: a model sends them as it sends a tool's, a JSON object in a text, and
 * the empty one it sends for none is none.
 */
export function argsOf(raw: unknown, at: string): TestStep["args"] {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return undefined;
  let args: unknown = raw;
  if (typeof raw === "string") {
    try {
      args = JSON.parse(raw);
    } catch {
      args = undefined;
    }
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error(`refused: ${at}: args is the action's arguments as a JSON object, {"plan": "pro"}, not ${JSON.stringify(raw)}`);
  for (const [name, v] of Object.entries(args)) if (!["string", "number", "boolean"].includes(typeof v)) throw new Error(`refused: ${at}: an argument is a text, a number, true or false, and ${name} is none of them`);
  return Object.keys(args).length === 0 ? undefined : (args as TestStep["args"]);
}

/** The longest an assert the writer walks or writes may wait for its claim. ponytail: five minutes for every product; a setting if a product's results take longer. */
export const ASSERT_WAIT_MAX = 300_000;

/** An assert's timeout, where it is given one; 0 is none, as a model fills a field it does not need. A tool's schema has refused what is no whole number before this is asked. */
export function timeoutOf(ms: unknown, at: string): number | undefined {
  if (ms === undefined) return undefined;
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0) throw new Error(`refused: ${at}: timeout is a whole number of milliseconds (180000 for three minutes), not ${JSON.stringify(ms)}`);
  if (ms > ASSERT_WAIT_MAX) throw new Error(`refused: ${at}: an assert waits ${ASSERT_WAIT_MAX} ms (five minutes) at most, not ${ms}`);
  return ms === 0 ? undefined : ms;
}

/**
 * `mailbox`: product.yaml has one, so the mail steps can read the test's letters. `admin`: the actions of `.omniqa/admin.ts`,
 * each with the arguments it names, where the project has the file.
 */
export function checkSteps(raw: unknown, accounts: string[], secrets: string[] = [], mailbox = false, admin?: Record<string, { args?: Record<string, string> }>, functions?: ReadonlyMap<string, StepsFunction>): TestStep[] {
  const steps = raw as TestStep[];
  if (!Array.isArray(steps) || steps.length === 0) throw new Error("refused: a test needs at least one step");
  const checked: TestStep[] = [];
  for (const [i, s] of steps.entries()) {
    const at = `step ${i + 1}`;
    const subject = subjectOf(s);
    if (typeof s.value !== "string" || (s.value.trim() === "" && !BARE.includes(s.kind))) throw new Error(`refused: ${at} has an empty value`);
    const args = argsOf(s.args, at);
    const timeout = timeoutOf(s.timeout, at);
    checked.push({ kind: s.kind, value: s.value.trim(), ...(subject === undefined ? {} : { subject }), ...(args === undefined ? {} : { args }), ...(timeout === undefined ? {} : { timeout }) });
    if (args !== undefined && s.kind !== "admin") throw new Error(`refused: ${at}: only an admin step takes args`);
    if (timeout !== undefined && s.kind !== "assert") throw new Error(`refused: ${at}: only an assert takes a timeout`);
    // ponytail: a substring like the transcript's redactor; a word-boundary match if an account value that is a common word gets in the way.
    if ((s.kind !== "login" && s.kind !== "wrongPassword" && carries(s.value, secrets)) || carries(subject ?? "", secrets) || carries(Object.values(args ?? {}).join("\n"), secrets)) throw new Error(`refused: ${at}: it carries an account value or a secret (an account field of product.yaml or an env value the config names): describe it instead ("the header shows the signed-in member's email"), never quote it`);
    if (s.kind === "goto" && !sitePath(s.value)) throw new Error(`refused: ${at}: goto takes a path of the product starting with /, not ${JSON.stringify(s.value)}`);
    if (s.kind === "goto" && i > 0) throw new Error(`refused: ${at}: goto opens the starting page only (the first step); reach ${JSON.stringify(s.value.trim())} the way a user does: a do step that clicks the link or button that leads there`);
    if (s.kind === "expectUrl" && !URL_PATH.test(s.value.trim())) throw new Error(`refused: ${at}: expectUrl takes a path or a path prefix such as /categories/widgets (/ for the site's root), not ${JSON.stringify(s.value)}`);
    if ((s.kind === "login" || s.kind === "wrongPassword") && !accounts.includes(s.value)) throw new Error(`refused: ${at}: ${s.kind} names an account of product.yaml (${accounts.join(", ") || "none"}), not ${JSON.stringify(s.value)}`);
    if (REFUSED.includes(s.kind) && steps.slice(0, i).some((x) => REFUSED.includes(x.kind))) throw new Error(`refused: ${at}: one wrongPassword or loginRefused step per test`);
    if (s.kind === "loginError" && !steps.slice(0, i).some((x) => REFUSED.includes(x.kind))) throw new Error(`refused: ${at}: loginError checks the error a wrongPassword or loginRefused step returned; put that step before it`);
    if (OWN_LOGINS.includes(s.kind) && !steps.slice(0, i).some((x) => x.kind === "signUp")) throw new Error(`refused: ${at}: ${s.kind} signs in the account a signUp step created; put the signUp step before it`);
    // The signUp step keeps its account in one name, which the sign-in after it reads.
    if (s.kind === "signUp" && steps.slice(0, i).some((x) => x.kind === "signUp") && steps.some((x) => OWN_LOGINS.includes(x.kind))) throw new Error(`refused: ${at}: one signUp step in a test that signs its account in again`);
    if (s.kind === "admin") {
      const name = s.value.trim();
      if (admin === undefined) throw new Error(`refused: ${at}: an admin step runs an action of ${ADMIN_FILE}, and the project has no such file`);
      if (!Object.hasOwn(admin, name)) throw new Error(`refused: ${at}: no admin action ${JSON.stringify(name)} in ${ADMIN_FILE}; its actions: ${Object.keys(admin).join(", ")}`);
      const takes = Object.keys(admin[name]?.args ?? {});
      const unknown = Object.keys(args ?? {}).filter((arg) => !takes.includes(arg));
      if (unknown.length > 0) throw new Error(`refused: ${at}: the admin action ${JSON.stringify(name)} takes ${takes.length === 0 ? "no arguments" : takes.join(", ")}, not ${unknown.join(", ")}`);
    }
    if (s.kind === "steps") {
      const name = s.value.trim();
      if (functions === undefined || functions.size === 0) throw new Error(`refused: ${at}: a steps step calls a steps function, and the project has none`);
      const fn = functions.get(name);
      if (fn === undefined) throw new Error(`refused: ${at}: no steps function ${JSON.stringify(name)}; the project's steps functions: ${[...functions.keys()].join(", ")}`);
      const why = notTheWriters(fn);
      if (why !== undefined) throw new Error(`refused: ${at}: the steps function ${JSON.stringify(name)} is a person's to call (${why}): walk its steps with do and assert`);
    }
    if (subject !== undefined && s.kind !== "mailOpen" && s.kind !== "mailExpect" && s.kind !== "mailCode") throw new Error(`refused: ${at}: only mailOpen, mailExpect and mailCode name a letter by its subject`);
    if (!MAIL_KINDS.includes(s.kind)) continue;
    if (!mailbox) throw new Error(`refused: ${at}: a mail step reads the test's own letters, and ${PRODUCT_FILE} has no mailbox: ${MAILBOX_SHAPE}`);
    if (s.kind === "mailFill" && s.value.trim() !== "") throw new Error(`refused: ${at}: mailFill takes no value: it types the test's own address`);
    if (s.kind === "mailCode" && s.value.trim() !== "") throw new Error(`refused: ${at}: mailCode takes no value: it types the code the letter shows`);
    if (s.kind === "mailExpect" && subject === undefined) throw new Error(`refused: ${at}: mailExpect names its letter by a part of its subject`);
    if (s.kind !== "mailFill" && !steps.slice(0, i).some((x) => x.kind === "signUp" || x.kind === "mailFill")) throw new Error(`refused: ${at}: ${s.kind} reads the letters of the test's own address, which the product has only from a signUp or a mailFill before it`);
  }
  if (steps[0]!.kind !== "goto") throw new Error("refused: the first step must be a goto");
  if (!steps.some((s) => s.kind === "assert" || s.kind === "loginError" || s.kind === "expectUrl" || s.kind === "expectTitle" || s.kind === "mailExpect")) throw new Error("refused: a test needs at least one assert, loginError, expectUrl, expectTitle or mailExpect");
  return checked;
}

/** Put a file back as it was: its earlier content, or gone when there was none. */
async function restore(file: string, content: string | undefined): Promise<void> {
  if (content === undefined) await rm(file, { force: true });
  else await writeFile(file, content);
}

/** The plan row of a case moves to `status`, with the test file it now has; without one, the row names no file. */
export async function setCaseStatus(planFile: string, id: string, status: CaseStatus, file?: string): Promise<void> {
  const plan = await readPlan(planFile);
  if (plan === undefined) return;
  for (const c of plan.suites.flatMap((s) => s.cases)) {
    if (c.id !== id) continue;
    c.status = status;
    if (file === undefined) delete c.file;
    else c.file = file;
  }
  await writePlan(planFile, plan);
}

/** Upsert the block into the file and check it parses; a block that does not parse is rolled back and refused, and so is one that would replace another case's test. */
export async function writeBlock(c: PlanCase, file: string, block: string, kind: CaseType): Promise<void> {
  const previous = await readFile(file, "utf8").catch(() => undefined);
  const taken = otherCase(previous, c, basename(file));
  if (taken !== undefined) throw new Error(`refused: ${taken}`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, upsertTest(previous, c.id, block, kind));
  const problem = await checkSyntax(file);
  if (problem === undefined) return;
  if (previous === undefined) await rm(file, { force: true });
  else await writeFile(file, previous);
  throw new Error(`refused: the test does not parse: ${problem}`);
}

/** `; the answer: {"error":"…"}`: what a refused request answered, so the writer can fix the request. */
const detail = (ob: ApiObservation): string => (ob.excerpt === "" ? "" : `; the answer: ${ob.excerpt}`);
/** `; sets cookies a, b; clears cookies c`: the cookie changes a request made, for the round line and the reviewer. */
const cookieChanges = (set: string[] | undefined, cleared: string[] | undefined): string => `${(set?.length ?? 0) === 0 ? "" : `; sets cookies ${(set as string[]).join(", ")}`}${(cleared?.length ?? 0) === 0 ? "" : `; clears cookies ${(cleared as string[]).join(", ")}`}`;
/** `; error contains "…"`: an error answer's asserted values, for the round line and the reviewer. */
const valueChecks = (values: Record<string, string> | undefined): string => Object.entries(values ?? {}).map(([k, v]) => `; ${k} contains ${q(v)}`).join("");
/** `, redirects to /login`: where a redirect the request did not follow points, for the round line and the reviewer. */
const redirect = (to: string | undefined): string => (to === undefined ? "" : `, redirects to ${to}`);
/** `POST /login → 200; sets cookies user; then `: the before requests, for the round line and the reviewer. */
const priorRequests = (spec: ApiTestSpec): string => (spec.before ?? []).map((b) => `${b.method} ${b.path} → ${b.status}${cookieChanges(b.cookiesSet, b.cookiesCleared)}; then `).join("");
const describeObserved = (spec: ApiTestSpec, ob: ApiObservation): string => `${priorRequests(spec)}${spec.method.toUpperCase()} ${spec.path} as ${spec.actor}${spec.signUp === true ? (spec.fields === undefined ? " (a fresh sign-up)" : ` (a sign-up with ${spec.account}'s ${Object.values(spec.fields).join(", ")})`) : ""}: ${ob.status} ${ob.contentType || "no content type"}${redirect(ob.redirectsTo)}${ob.keys.length === 0 ? "" : `, keys ${ob.keys.join(", ")}`}${cookieChanges(ob.cookiesSet, ob.cookiesCleared)}${valueChecks(spec.values)}`;
/** A request's body must be a JSON object literal. */
function refuseBody(label: string, b?: string): void {
  if (b === undefined) return;
  try {
    JSON.parse(b);
  } catch {
    throw new Error(`refused: ${label} must be a JSON object literal`);
  }
}
const mutatingMethod = (method: string): boolean => !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());

/** A user-added case has no anchors of its own: the suite's other cases' knowledge and routes stand in. */
function knowledgeLine(s: Selected): string {
  const c = s.case;
  if (c.knowledge.length !== 1 || c.knowledge[0] !== USER_ADDED) return c.knowledge.join("; ") || "none";
  const others = s.suite.cases.filter((x) => x.id !== c.id);
  const knowledge = [...new Set(others.flatMap((x) => x.knowledge).filter((k) => k !== USER_ADDED))];
  const routes = [...new Set(others.flatMap((x) => x.routes))];
  return `${USER_ADDED} (added by the user without anchors; the suite's other cases cite: ${knowledge.join("; ") || "nothing"}; routes ${routes.join(", ") || "none"})`;
}

/**
 * Where a case is written and first-run: on its tier (the named environment when it is of that tier, else the tier's first
 * that explores, else its first). Undefined when the product has no environment of it. A prod case is never walked on dev:
 * its test lives in the prod folder and runs on prod alone.
 */
export function writingEnvironment(product: Product, c: Pick<PlanCase, "tiers">, name?: string): { name: string; environment: Environment } | undefined {
  return tierEnvironment(product, caseTier(c), name);
}

/** What the test reviewer reads of the knowledge a case cites: at most CITED_MAX characters of a section, CITED_TOTAL in all. */
const CITED_MAX = 4096;
const CITED_TOTAL = 8192;

/** The body under the heading `name` (levels 1 to 3, outside code fences) up to the next heading of its level or above; undefined without one. */
function sectionBody(text: string, name: string): string | undefined {
  const lines = text.split("\n");
  let fenced = false;
  let start = -1;
  let level = 0;
  for (const [i, line] of lines.entries()) {
    if (line.startsWith("```")) fenced = !fenced;
    const m = fenced ? null : /^(#{1,3}) (.+?)\s*$/.exec(line);
    if (m === null) continue;
    if (start >= 0 && (m[1] as string).length <= level) return lines.slice(start, i).join("\n");
    if (start < 0 && m[2] === name) [start, level] = [i + 1, (m[1] as string).length];
  }
  return start < 0 ? undefined : lines.slice(start).join("\n");
}

/**
 * The knowledge sections a case cites (`crawl/home.md › Page`; a bare file: all of it), for the test reviewer: each clipped at
 * CITED_MAX characters and CITED_TOTAL in all, the rest named as left out; a citation whose file or section is missing, or that
 * leaves the knowledge directory, is named as not found. The user-added marker cites nothing.
 */
export async function citedKnowledge(knowledgeDir: string, refs: string[]): Promise<string[]> {
  const root = resolve(knowledgeDir);
  const out: string[] = [];
  let left = CITED_TOTAL;
  for (const ref of refs) {
    if (ref === USER_ADDED) continue;
    const now = currentRef(root, ref);
    const [file, section] = now.split(" › ").map((x) => x.trim()) as [string, string | undefined];
    const target = resolve(root, file);
    const text = target.startsWith(root + sep) ? await readFile(target, "utf8").catch(() => undefined) : undefined;
    const body = text === undefined || section === undefined || section === "" ? text : sectionBody(text, section);
    if (body === undefined) out.push(`${now}: not found`);
    else if (left <= 0) out.push(`${now}: left out, ${CITED_TOTAL} characters of cited knowledge already given`);
    else {
      const max = Math.min(CITED_MAX, left);
      left -= Math.min(body.trim().length, max);
      out.push(`${now}:`, clip(body.trim(), max));
    }
  }
  return out;
}

/** The accounts a `login` step, open_session's `account` and an API actor can name, for the writer's task and the reviewer's facts: an actor product.yaml lacks signs in as the case states it, typed. */
export const accountsLine = (product: Pick<Product, "accounts">): string => `Accounts of product.yaml: ${Object.keys(product.accounts).join(", ") || "none"}`;

/** Where a case is written or fixed: the environment its test runs on. */
type Where = Pick<WriterOptions, "envName" | "environment">;

/**
 * The line on a case whose group the environment never replays (`noReplay`), for whoever writes its test and whoever judges it:
 * what its asserts may claim follows another rule there (the skills say it). An API test has no step a model walks.
 * ponytail: by the tag of the plan's row. A test a hand gave another tag in its file alone runs in the file's group; reading the
 * file's tag list here (scanTestSource) once somebody meets that.
 */
function neverReplayed(c: PlanCase, o: Where): string[] {
  const group = testGroup(c.tags ?? []);
  if (c.type === "api" || !o.environment.noReplay.includes(group)) return [];
  return [`Never replayed: ${group} is in noReplay on ${o.envName}, so the model walks this test on every run: an assert may claim what a generated result holds, and its evidence need not hold on the next visit.`];
}

export function caseFacts(s: Selected, o: Where): string {
  const c = s.case;
  return [
    `Case ${c.id} of suite ${s.suite.slug} (${s.suite.title}; suite tiers ${s.suite.tiers.join(", ")}): ${c.title}`,
    `type ${c.type}; priority ${c.priority}; tiers ${c.tiers.join(", ")}; ${c.mutating ? "mutating" : "read-only"}; preconditions: ${c.preconditions || "none"}; knowledge: ${c.knowledge.join("; ") || "none"}; routes: ${c.routes.join(", ") || "none"}`,
    ...neverReplayed(c, o),
  ].join("\n");
}

export async function createWriter(o: WriterOptions): Promise<Writer> {
  const { cwd, config, product, project, budget, transcript, out, log } = o;
  const testDir = join(cwd, config.testDir);
  const planFile = planPath(testDir);
  // The sign-in helpers of this writer's tier: one file a tier, since a stage and production may sign in differently.
  const authPath = authFile(testDir, o.environment.tier);
  const authRel = relative(cwd, authPath);
  const knowledgeDir = join(cwd, KNOWLEDGE_DIR);
  const skill = await loadSkill("write-tests");
  const reviewSkill = await loadSkill("review-tests");
  const instructions = await readInstructions(cwd);
  const defaultProject = config.projects[0]?.name ?? project;
  const productionWritable = Object.values(product.environments).some((e) => e.tier === "prod" && e.mutations);
  const index = hasKnowledge(cwd) ? openIndex(join(cwd, INDEX_FILE)) : undefined;
  const crawl = await readCrawl(join(knowledgeDir, "crawl")).catch(() => [] as CrawlPage[]);
  const system = (text: string) => [text.trim(), productSummary(product, config.projects), ...(instructions === undefined ? [] : [`Project instructions (.omniqa/instructions.md):\n${instructions}`])].join("\n\n");

  // Per-case state the tools close over.
  let current!: Selected;
  const progress = (line: string): void => o.progress(`${(current as Selected | undefined)?.case.id ?? "writer"}: ${line}`);
  let draft: Draft | undefined;
  let session: Session | undefined;
  /** What each closed session of the case recorded: its steps under their keys, in the order it walked them, the last session last. */
  let walks: [key: string, entry: Entry][][] = [];
  /** What the reviewer sent back in the case's rounds so far, each under its round. */
  let sentBack: string[] = [];
  let shown: GroupTests | undefined;
  let sessionCalls = 0;
  /** The steps the current round explored on a production-tier environment (the session's), for its first run's record. */
  let explored: string[] = [];
  /** The session's lines: a step explored on production is printed with the round's lines (the pull request body), the rest is progress. */
  const sessionLog = (line: string): void => {
    if (!line.startsWith("omniqa: explored on production ")) return progress(line);
    explored.push(line);
    out(`  ${line}`);
  };
  /** The last step of the current round's sessions that the product did not take, for the reason of a round that ends without a test. */
  let failedStep: string | undefined;
  /** The login or sign-up helpers written during the current case, shown to the reviewer. */
  let helpersWritten: { label: string; check: string; source: string }[] = [];
  const endpoints = parseEndpoints(await readFile(join(knowledgeDir, "api", "endpoints.md"), "utf8").catch(() => ""));
  /** A 402 or a provider out of reach met inside the session (a tool error to the kernel) stops the case once the writer's round ends. */
  let providerStop: ModelError | undefined;
  /** The current case's round and the budget's count when it began: the writer's calls and its session's go through caseModels, which refuses a round's call past ROUND_BUDGET. */
  let round = 0;
  let roundStart = 0;
  /** The current case's model calls by who asked; a first run's are counted as they are charged, so that a run stopped in one has them. */
  let by = { writer: 0, session: 0, run: 0, reviewer: 0 };
  const caseModels: Models = {
    async complete<T>(role: Role, req: ModelRequest): Promise<T> {
      if (budget.used - roundStart >= ROUND_BUDGET) throw new GaveUp(`round ${round} reached its cap of ${ROUND_BUDGET} model calls`);
      return budget.models.complete<T>(role, req);
    },
  };
  const sessionModels: Models = {
    async complete<T>(role: Role, req: ModelRequest): Promise<T> {
      sessionCalls++;
      try {
        return await caseModels.complete<T>(role, req);
      } catch (err) {
        if (providerStops(err)) providerStop ??= err;
        throw err;
      }
    },
  };
  const openOrFail = (): Session => {
    if (session === undefined) throw new Error("no session is open; call open_session first");
    return session;
  };
  /**
   * A session that does not open and a step the product does not take are the writer's to read, whole, and to go on from:
   * two of them in a row are no end of its round, as two calls it got wrong are. What stops the case passes as it is.
   * ponytail: only the round's decisions and its cap bound a writer that words a dead step again and again; count a
   * page's failed steps here if a run shows one that does.
   */
  const walked = <T>(step: Promise<T>): Promise<T> =>
    step.catch((err: unknown) => {
      if (err instanceof GaveUp || err instanceof BudgetExceeded || providerStops(err)) throw err;
      failedStep = firstLine((err as Error).message);
      throw new ToolFailure((err as Error).message);
    });
  const closeSession = async (): Promise<void> => {
    const s = session;
    session = undefined;
    if (s === undefined) return;
    // A walk's steps stay recorded until a later session records the same step: a writer closes its walk and opens a session once
    // more, to try one step again or to write the test in, and that session's recording, with nothing or one step in it, took the
    // walk's place. The test was written with no step recorded, and its first run asked a model at every one.
    walks.push(Object.entries(s.recording()));
    await s.close().catch((err: Error) => log(`session close: ${err.message}`));
  };

  /** `tests/**\/*.{e2e,api}.ts` with their titles, the recordings aside. */
  async function testFiles(): Promise<{ file: string; titles: string[] }[]> {
    const entries = await readdir(testDir, { recursive: true, withFileTypes: true }).catch(() => []);
    const files = entries.filter((e) => e.isFile() && /\.(e2e|api)\.ts$/.test(e.name) && !e.parentPath.split(sep).some((d) => d === RECORDINGS_DIR || d === "node_modules")).map((e) => join(e.parentPath, e.name)).toSorted();
    const found: { file: string; titles: string[] }[] = [];
    for (const file of files) found.push({ file, titles: [...(await readFile(file, "utf8")).matchAll(TITLE)].map((m) => m[2] as string) });
    return found;
  }

  async function duplicate(c: PlanCase, own: string): Promise<string | undefined> {
    const title = testTitle(c);
    for (const f of await testFiles()) {
      const other = f.titles.find((t) => bareTitle(t) === bareTitle(c.title) && !(f.file === own && t === title));
      if (other !== undefined) return `refused: a test titled ${JSON.stringify(other)} already exists in ${relative(cwd, f.file)}; reuse it or skip the case`;
    }
    return undefined;
  }

  /** What a test, its recording and its fixme comments never hold: the accounts' values and the env values the config names. */
  const secrets = [...secretValues(config, o.env), ...productSecrets(product)];
  /** A request's path and body carry no account value or secret (they travel through account and fields, read at run time). */
  const refuseSecrets = (what: string, p: string, b?: string): void => {
    for (const [part, text] of [["path", p], ["body", b ?? ""]]) if (carries(text as string, secrets)) throw new Error(`refused: the ${what}${part} carries an account value or a secret (an account field of product.yaml or an env value the config names): send an account's values with account and fields, read at run time and never written`);
  };
  const hide = redactor(secrets);
  /** What the product's admin does for a test, where the project says it. */
  const adminFile = await loadAdmin(cwd);
  /** The project's steps functions, as they are when the run begins. */
  const functions = await loadSteps(testDir);
  const validateSteps = (raw: unknown): TestStep[] => checkSteps(raw, Object.keys(product.accounts), secrets, product.mailbox !== undefined, adminFile?.actions, functions);

  /**
   * The recording of each do and assert step of the test: that of the last session that walked the step in the same words, a
   * session's steps taken in the order it walked them. By their words and not by their place in the walk: a test leaves out a
   * step its walk made (an assert tried in other words first) or has one more (a step only a later session walked), and every
   * step after that one stands at another place in the test than in the walk. Kept by place, none of those was recorded, and
   * the first run asked a model at each.
   */
  function carried(steps: TestStep[]): Map<number, Entry> {
    const said = steps.filter(placed);
    const map = new Map<number, Entry>();
    for (const walk of [...walks, Object.entries(session?.recording() ?? {})].toReversed()) {
      let from = 0;
      said.forEach((s, j) => {
        const words = wordsOf(stepKey(0, placedWords(s)));
        // ponytail: the next step of the walk that reads the same; where a writer puts its steps in another order than it walked
        // them, the longest run both lists share would carry more.
        const at = walk.findIndex(([key, entry], i) => i >= from && wordsOf(key) === words && kindOf(entry) === s.kind);
        if (at < 0) return;
        from = at + 1;
        if (!map.has(j)) map.set(j, (walk[at] as [string, Entry])[1]);
      });
    }
    return map;
  }

  async function writeTest(args: Record<string, unknown>): Promise<string> {
    const c = current.case;
    const steps = validateSteps(args.steps);
    const file = suiteFile(testDir, current.suite.slug, "e2e", caseTier(c));
    const rel = relative(cwd, file);
    const dup = await duplicate(c, file);
    if (dup !== undefined) throw new Error(dup);
    const recorded = carried(steps);
    const navigated = navigatedStep(steps, recorded);
    if (navigated !== undefined) throw new Error(`refused: ${navigated}`);
    if (c.tiers.includes("prod") && !productionWritable) {
      // What each steps function the test calls has recorded, on this tier and this device: its call is judged by that.
      const inside = new Map<string, Entry[]>();
      for (const s of steps) if (s.kind === "steps") inside.set(s.value, await recordedSteps(testDir, o.environment.tier, functions.get(s.value) as StepsFunction, { project, defaultProject }));
      const why = readOnlyViolation(steps, recorded, (name) => inside.get(name) ?? []);
      if (why !== undefined) throw new Error(`refused: ${why}. Phrase the step so the executor touches no button; on a read-only production no step answers a notice or a modal in the way: what turns it off is set under cookies: or localStorage: of the environment in product.yaml`);
    }
    const signUpAt = steps.findIndex((s) => s.kind === "signUp");
    if (signUpAt >= 0) {
      if (!o.environment.mutations) throw new Error(`refused: step ${signUpAt + 1} ("sign up") creates an account and environment ${JSON.stringify(o.envName)} is read-only (mutations: false)`);
      if (parseSignUp(await readFile(authPath, "utf8").catch(() => "")) === undefined) throw new Error(`refused: step ${signUpAt + 1} ("sign up") needs the sign-up spec in ${authRel}: call write_signup first`);
    }
    const adminAt = steps.findIndex((s) => s.kind === "admin");
    if (adminAt >= 0 && !o.environment.mutations) throw new Error(`refused: step ${adminAt + 1} (${q(stepWords(steps[adminAt] as TestStep))}) changes the product through its admin API and environment ${JSON.stringify(o.envName)} is read-only (mutations: false)`);
    await writeBlock(c, file, renderE2eTest(c, steps), "e2e");
    const sidecar = recordingPath(testDir, file);
    await pruneRecording(sidecar, testTitle(c));
    const store = await openRecording(sidecar, { project, defaultProject });
    let j = 0;
    for (const s of steps) {
      if (!placed(s)) continue;
      const entry = recorded.get(j);
      if (entry !== undefined) await store.set(testTitle(c), stepKey(j, placedWords(s)), entry);
      j++;
    }
    const note = `${plural(steps.length, "step")}, ${recorded.size} recorded`;
    draft = { kind: "e2e", file, rel, block: renderE2eTest(c, steps), steps, recorded: recorded.size, note };
    return `test written: ${rel} (${note})`;
  }

  /** The status api/endpoints.md lists for the actor on the endpoint that matches the path (exact or by placeholder), else undefined. */
  function knownStatus(method: string, path: string, actor: string): number | undefined {
    const row = endpoints.find((e) => e.method === method.toUpperCase() && ["exact", "pattern"].includes(matchPath(path, e.pattern) ?? ""));
    const m = row === undefined ? null : new RegExp(`(?:^|; )${escapeRegex(actor)}: (\\d+)`).exec(row.statuses);
    // ponytail: the first status listed for the actor; a row with several statuses per actor (rare) takes the first.
    return m === null ? undefined : Number(m[1]);
  }

  /** The account the case's preconditions name (`account free (member)`), else the first one. */
  const accountOf = (c: PlanCase): string | undefined => caseAccount(c.preconditions) ?? Object.keys(product.accounts).find((n) => accountOn(product, n, o.envName));

  async function writeAuth(args: Record<string, unknown>): Promise<string> {
    const spec: LoginSpec = { method: String(args.method).toUpperCase(), path: String(args.path), body: args.body as LoginSpec["body"], fields: args.fields as Record<string, string>, sessionCookie: typeof args.sessionCookie === "string" ? args.sessionCookie : "" };
    onProduct(spec.path);
    // The prelude: what the writer passed, else what api/auth.md's login flow shows between the page load and the login.
    const before = Array.isArray(args.before) ? (args.before as { method: string; path: string }[]).map((b) => ({ method: String(b.method).toUpperCase(), path: String(b.path) })) : loginPrelude(await readFile(join(knowledgeDir, "api", "auth.md"), "utf8").catch(() => ""), spec.method, spec.path);
    for (const b of before) onProduct(b.path, "before[].path");
    if (before.length > 0) spec.before = before;
    const account = accountOf(current.case);
    if (account === undefined) throw new Error("refused: product.yaml has no account to sign in with");
    const fields = product.accounts[account] as Record<string, string>;
    if (typeof spec.fields !== "object" || spec.fields === null || Object.keys(spec.fields).length === 0) throw new Error("refused: fields must map at least one request field to an account field");
    for (const [k, v] of Object.entries(spec.fields)) if (typeof v !== "string" || fields[v] === undefined) throw new Error(`refused: field ${JSON.stringify(k)} maps to ${JSON.stringify(v)}, which account ${account} does not have (${Object.keys(fields).join(", ")})`);
    const ob = await captureApi(o.environment.url, { method: "GET", path: "/" }, { spec, fields }, capture());
    if (spec.sessionCookie !== "" && !ob.cookies.includes(spec.sessionCookie)) throw new Error(`refused: the login succeeded but no ${JSON.stringify(spec.sessionCookie)} cookie was set (cookies: ${ob.cookies.join(", ") || "none"})`);
    const source = await writeAuthFile(spec, parseSignUp(await readFile(authPath, "utf8").catch(() => "")));
    const check = `${spec.method} ${spec.path} as ${account}${describeBefore(spec.before)}: signed in, cookies ${ob.cookies.join(", ") || "none"}`;
    helpersWritten.push({ label: "Auth helper", check, source });
    return `auth written: ${authRel} (${check})`;
  }

  /** Render both helpers into tests/<tier>/api/_auth.ts; a file that does not parse is rolled back and refused. */
  async function writeAuthFile(login: LoginSpec | undefined, signUp: SignUpSpec | undefined): Promise<string> {
    const file = authPath;
    const previous = await readFile(file, "utf8").catch(() => undefined);
    const source = renderAuth(login, signUp);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
    const problem = await checkSyntax(file);
    if (problem === undefined) return source;
    if (previous === undefined) await rm(file, { force: true });
    else await writeFile(file, previous);
    throw new Error(`refused: the helper does not parse: ${problem}`);
  }

  const where = (): SignUpWhere => ({ name: o.envName, environment: o.environment });
  const accountValues = productSecrets(product);
  /** How the writer's own requests go out: the environment's api mode and seed, account values redacted from any excerpt. */
  const capture = (): CaptureOptions => ({ mode: o.environment.api.mode, seed: o.environment, redact: redactor(accountValues) });

  async function writeSignUp(args: Record<string, unknown>): Promise<string> {
    const spec: SignUpSpec = { method: String(args.method).toUpperCase(), path: String(args.path), body: args.body as SignUpSpec["body"], fields: args.fields as Record<string, string> };
    onProduct(spec.path);
    if (typeof spec.fields !== "object" || spec.fields === null || Object.values(spec.fields).some((v) => typeof v !== "string")) throw new Error("refused: fields must map request fields to email, password, username or a literal");
    const values = Object.values(spec.fields);
    if (!values.includes("email") && !values.includes("username")) throw new Error("refused: fields must map a request field to email or username, generated per sign-up");
    if (!values.includes("password")) throw new Error("refused: fields must map a request field to password, generated per sign-up");
    const before = Array.isArray(args.before) ? (args.before as { method: string; path: string }[]).map((b) => ({ method: String(b.method).toUpperCase(), path: String(b.path) })) : loginPrelude(await readFile(join(knowledgeDir, "api", "auth.md"), "utf8").catch(() => ""), spec.method, spec.path);
    for (const b of before) onProduct(b.path, "before[].path");
    if (before.length > 0) spec.before = before;
    if (typeof args.emailDomain === "string" && args.emailDomain.trim() !== "") spec.emailDomain = args.emailDomain.trim();
    // The self-deletion endpoint: what the writer passed, else a DELETE on one user that api/endpoints.md or xref.md (the code's routes) lists.
    const t = typeof args.teardown === "object" && args.teardown !== null ? (args.teardown as Record<string, unknown>) : undefined;
    const teardown = t === undefined ? selfDeletion(`${await readFile(join(knowledgeDir, "api", "endpoints.md"), "utf8").catch(() => "")}\n${await readFile(join(knowledgeDir, "xref.md"), "utf8").catch(() => "")}`, spec.path) : { method: String(t.method ?? "DELETE").toUpperCase(), path: String(t.path), idKey: typeof t.idKey === "string" && t.idKey !== "" ? t.idKey : "id", fields: (t.fields ?? { password: "password" }) as Record<string, string> };
    if (teardown !== undefined && (!teardown.path.startsWith("/") || !teardown.path.includes("{id}"))) throw new Error(`refused: teardown.path must start with / and carry {id}, not ${JSON.stringify(teardown.path)}`);
    if (teardown !== undefined) onProduct(teardown.path, "teardown.path");
    if (teardown?.fields !== undefined && (typeof teardown.fields !== "object" || Object.values(teardown.fields).some((v) => typeof v !== "string"))) throw new Error("refused: teardown.fields must map request fields to email, password, username or a literal");
    if (teardown !== undefined) spec.teardown = teardown;
    const refusal = signUpRefusal(where());
    if (refusal !== undefined) throw new Error(refusal);
    // The trial: one throwaway account on the dev environment, the way the signUp fixture and a session will make it, deleted through
    // the teardown right after. Both sign up through their page, whatever the environment's api mode, so the trial does: a product
    // that takes a sign-up from its own pages alone (it checks the Origin) refuses the request client and would never get a spec.
    const ob = await captureApi(o.environment.url, { method: spec.method, path: spec.path }, undefined, { ...capture(), mode: "page", signUp: { spec, overrides: {}, where: where() } });
    if (ob.status >= 400) throw new Error(`refused: the trial sign-up ${spec.method} ${spec.path} answered ${ob.status} ${ob.contentType || "no content type"}${ob.keys.length === 0 ? "" : ` (keys: ${ob.keys.join(", ")})`}${detail(ob)}; check the fields against crawl/forms.md and api/auth.md`);
    // The teardown stays only when the trial account deleted itself through it; without one the accounts the spec creates are left.
    let deletion = "";
    if (spec.teardown !== undefined && ob.teardown?.deleted === true) deletion = `; deleted through ${spec.teardown.method} ${spec.teardown.path}`;
    else if (spec.teardown !== undefined) {
      deletion = `; no teardown (${(ob.teardown?.message ?? "no deletion was made").replace(/^warning: /, "")}): the accounts it creates are left`;
      delete spec.teardown;
    }
    const source = await writeAuthFile(parseAuth(await readFile(authPath, "utf8").catch(() => "")), spec);
    const check = `${spec.method} ${spec.path} as a new account${describeBefore(spec.before)}: ${ob.status}, cookies ${ob.cookies.join(", ") || "none"}${deletion}`;
    helpersWritten.push({ label: "Sign-up helper", check, source });
    return `sign-up written: ${authRel} (${check})`;
  }

  async function writeApiTest(args: Record<string, unknown>): Promise<string> {
    const c = current.case;
    const method = String(args.method).toUpperCase();
    const path = String(args.path);
    const actor = String(args.actor);
    const body = typeof args.body === "string" && args.body.trim() !== "" ? args.body.trim() : undefined;
    // What every request of the test is checked for, the main one and each before one (refuseSecrets, refuseBody too).
    const refuseMutation = (m: string, p: string): void => {
      if (!mutatingMethod(m)) return;
      if (!c.mutating) throw new Error(`refused: ${m} ${p} mutates but the case is read-only in the plan`);
      if (!o.environment.mutations) throw new Error(`refused: ${m} ${p} mutates and environment ${JSON.stringify(o.envName)} is read-only (mutations: false)`);
      if (c.tiers.includes("prod") && !productionWritable) throw new Error(`refused: ${m} ${p} mutates and the case runs on the read-only production tier`);
    };
    onProduct(path);
    refuseSecrets("", path, body);
    if (actor !== "guest" && product.accounts[actor] === undefined) throw new Error(`refused: actor must be guest or an account of product.yaml (${Object.keys(product.accounts).join(", ") || "none"}), not ${JSON.stringify(actor)}`);
    if (actor !== "guest" && !accountOn(product, actor, o.envName)) throw new Error(`refused: account ${actor} is ${onlyOn(product, actor)}, and the case runs on ${o.envName}`);
    const authText = await readFile(authPath, "utf8").catch(() => "");
    const signUpSpec = parseSignUp(authText);
    const viaSignUp = signUpSpec !== undefined && signUpSpec.method === method && signUpSpec.path === path;
    const account = typeof args.account === "string" ? args.account : actor === "guest" ? undefined : actor;
    const fields = args.fields === undefined ? undefined : (args.fields as Record<string, string>);
    /** The account's values for request fields: sent now, read back through accountFields at run time, never written. */
    const valuesFor = (f: Record<string, string>): Record<string, string> => {
      const known = account === undefined ? undefined : product.accounts[account];
      if (account === undefined || known === undefined) throw new Error(`refused: fields read an account's values: name it with account (${Object.keys(product.accounts).join(", ") || "none"})`);
      for (const [k, v] of Object.entries(f)) if (typeof v !== "string" || known[v] === undefined) throw new Error(`refused: field ${JSON.stringify(k)} maps to ${JSON.stringify(v)}, which account ${account} does not have (${Object.keys(known).join(", ")})`);
      return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, known[v] as string]));
    };
    const extra = fields === undefined ? undefined : valuesFor(fields);
    refuseBody("body", body);
    // ponytail: top-level fields of the error answer; a nested message (error.message, errors[0]) is not reachable, a dotted path is the upgrade.
    const values = typeof args.values === "object" && args.values !== null ? (args.values as Record<string, unknown>) : undefined;
    if (values !== undefined) {
      const n = Object.keys(values).length;
      if (n === 0 || n > 2) throw new Error(`refused: values takes one or two fields of the error answer, not ${n}`);
      for (const [k, v] of Object.entries(values)) if (typeof v !== "string") throw new Error(`refused: values.${k} must be the text the field contains, or "" for its whole observed value`);
    }
    refuseMutation(method, path);
    // Requests made first on the test's context (a login, an item put in the cart), each under the main request's rules.
    const before = (Array.isArray(args.before) ? (args.before as Record<string, unknown>[]) : []).map((b, i) => {
      const at = `before[${i + 1}]`;
      const r: { method: string; path: string; body?: string; fields?: Record<string, string>; extra?: Record<string, string> } = { method: String(b.method).toUpperCase(), path: String(b.path) };
      if (typeof b.body === "string" && b.body.trim() !== "") r.body = b.body.trim();
      onProduct(r.path, `${at}.path`);
      refuseSecrets(`${at} `, r.path, r.body);
      refuseBody(`${at}.body`, r.body);
      if (b.fields !== undefined) {
        r.fields = b.fields as Record<string, string>;
        r.extra = valuesFor(r.fields);
      }
      refuseMutation(r.method, r.path);
      return r;
    });
    const file = suiteFile(testDir, current.suite.slug, "api", caseTier(c));
    const rel = relative(cwd, file);
    const dup = await duplicate(c, file);
    if (dup !== undefined) throw new Error(dup);
    let login: { spec: LoginSpec; fields: Record<string, string> } | undefined;
    if (actor !== "guest") {
      const spec = parseAuth(authText);
      if (spec === undefined) throw new Error(`refused: ${authRel} has no login yet: call write_auth first (api/auth.md and crawl/forms.md say how the product signs in)`);
      login = { spec, fields: product.accounts[actor] as Record<string, string> };
    }
    const expected = typeof args.status === "number" ? args.status : knownStatus(method, path, actor);
    if (expected === undefined) throw new Error(`refused: give the expected status: api/endpoints.md has no row for ${method} ${path} as ${actor}`);
    const ob = await captureApi(o.environment.url, { method, path, ...(body === undefined ? {} : { body }), ...(extra === undefined ? {} : { extra }), ...(before.length === 0 ? {} : { before }) }, login, { ...capture(), ...(viaSignUp ? { signUp: { spec: signUpSpec, overrides: extra ?? {}, where: where() } } : {}), ...(values === undefined ? {} : { values: Object.keys(values) }) });
    // ponytail: a before request must succeed; a flow whose setup expects an error (an account locked after wrong passwords) needs a status per before request, the upgrade.
    const answered = ob.before ?? [];
    for (const [i, b] of answered.entries()) if (b.status >= 400) throw new Error(`refused: before[${i + 1}] ${before[i]!.method} ${before[i]!.path} answered ${b.status}${b.excerpt === "" ? "" : `; the answer: ${b.excerpt}`}; a request before the main one prepares it and must succeed`);
    if (ob.status !== expected) throw new Error(`refused: ${method} ${path} as ${actor} answered ${ob.status} ${ob.contentType || "no content type"}${ob.keys.length === 0 ? "" : ` (keys: ${ob.keys.join(", ")})`}${ob.redirectsTo === undefined ? "" : `, a redirect to ${ob.redirectsTo}`}, not ${expected}${detail(ob)}; use the observed status or change the request`);
    // An error answer's values: the observed text, or the part the writer picked, never an account value, an id or a token.
    let asserted: Record<string, string> | undefined;
    if (values !== undefined) {
      if (ob.status < 400) throw new Error(`refused: values assert the fields of an error answer (4xx or 5xx), and ${method} ${path} answered ${ob.status}: its status and keys prove a success`);
      asserted = {};
      for (const [k, v] of Object.entries(values as Record<string, string>)) {
        const got = ob.values?.[k];
        if (typeof got !== "string") throw new Error(`refused: the answer has no text field ${q(k)} (keys: ${ob.keys.join(", ") || "none"})`);
        const text = v.trim() === "" ? got : v.trim();
        if (!got.includes(text)) throw new Error(`refused: the answer's ${k} is ${q(got)}, which does not contain ${q(text)}`);
        const why = unstableValue(text);
        if (why !== undefined) throw new Error(`refused: the answer's ${k} cannot be asserted: ${why}; pass a part of it without that`);
        asserted[k] = text;
      }
    }
    const spec: ApiTestSpec = { method, path, actor, ...(body === undefined ? {} : { body }), ...(viaSignUp ? { signUp: true } : {}), ...(account === undefined || (fields === undefined && !before.some((b) => b.fields !== undefined)) ? {} : { account }), ...(fields === undefined ? {} : { fields }), ...(before.length === 0 ? {} : { before: before.map((b, i) => ({ method: b.method, path: b.path, ...(b.body === undefined ? {} : { body: b.body }), ...(b.fields === undefined ? {} : { fields: b.fields }), status: answered[i]!.status, ...(answered[i]!.cookiesSet.length === 0 ? {} : { cookiesSet: answered[i]!.cookiesSet }), ...(answered[i]!.cookiesCleared.length === 0 ? {} : { cookiesCleared: answered[i]!.cookiesCleared }) })) }), status: ob.status, ...(ob.redirectsTo === undefined ? {} : { redirectsTo: ob.redirectsTo }), ...(ob.contentType === "" ? {} : { contentType: ob.contentType }), ...(ob.keys.length === 0 ? {} : { keys: ob.keys }), ...(ob.cookiesSet.length === 0 ? {} : { cookiesSet: ob.cookiesSet }), ...(ob.cookiesCleared.length === 0 ? {} : { cookiesCleared: ob.cookiesCleared }), ...(asserted === undefined ? {} : { values: asserted }) };
    await writeBlock(c, file, renderApiTest(c, spec), "api");
    const observed = describeObserved(spec, ob);
    draft = { kind: "api", file, rel, block: renderApiTest(c, spec), steps: [], recorded: 0, spec, observed, note: observed };
    return `test written: ${rel} (${observed})`;
  }

  const readTools: AgentTool[] = [
    { name: "read_case", description: "The plan row of the case being written and its suite.", schema: object({}), run: async () => caseFacts(current, o) },
    {
      name: "read_scheme",
      description: "The product scheme knowledge/scheme.md: parts, connections (which pages call which endpoints), entry points per actor, entities, limitations.",
      schema: object({}),
      run: async () => clip(await readFile(join(knowledgeDir, "scheme.md"), "utf8").catch(() => "no scheme yet: run omniqa knowledge build")),
    },
    {
      name: "read_endpoints",
      description: "api/endpoints.md: the API calls the crawl observed with the calling pages and the status codes per actor; a prefix narrows it.",
      schema: object({ prefix: str("A path prefix such as /api/v1/users (default: the whole file)") }),
      run: async (a) => {
        const text = await readFile(join(knowledgeDir, "api", "endpoints.md"), "utf8").catch(() => undefined);
        return text === undefined ? "no api/endpoints.md yet: run omniqa knowledge build" : endpointGroups(text, a.prefix as string | undefined);
      },
    },
    {
      name: "read_knowledge",
      description: "A knowledge file by its path under .omniqa/knowledge: the crawl page of a route (crawl/<route>.md: elements, forms, requests), api/auth.md (the login flow), crawl/forms.md, xref.md, repos/<name>/map.md.",
      schema: object({ path: str("Path relative to .omniqa/knowledge") }, ["path"]),
      run: (a) => readInside(knowledgeDir, String(a.path), KNOWLEDGE_DIR),
    },
    {
      name: "search_knowledge",
      description: "Full-text hits from the knowledge base; each hit names its file and heading.",
      schema: object({ query: str("Words to look for"), limit: int("Hits at most (default 5)") }, ["query"]),
      run: async (a) => {
        if (index === undefined) throw new Error("no knowledge yet: run omniqa knowledge build");
        const query = String(a.query);
        const hits = index.search(query, (a.limit as number | undefined) ?? 5);
        return [`${plural(hits.length, "hit")} for ${JSON.stringify(query)}`, ...renderHits(hits, 1500, query)].join("\n");
      },
    },
    {
      name: "list_tests",
      description: "Every test file with its test titles: reuse what exists and never write a second test for a title that is already covered.",
      schema: object({}),
      run: async () => {
        const files = await testFiles();
        return files.length === 0 ? `no test files under ${config.testDir}/` : files.flatMap((f) => [`${relative(cwd, f.file)}: ${plural(f.titles.length, "test")}`, ...f.titles.map((t) => `  - ${t}`)]).join("\n");
      },
    },
    { name: "read_test", description: "A test file's source, by the path list_tests shows (relative to the project).", schema: object({ path: str("e.g. tests/home.e2e.ts") }, ["path"]), run: (a) => readInside(testDir, resolve(cwd, String(a.path)), config.testDir) },
  ];
  const signUpTool: AgentTool = {
    name: "write_signup",
    description: `Write the sign-up spec into ${authRel} (next to the login): how a throwaway account is created, from crawl/forms.md (the sign-up form's fields) and api/auth.md or api/endpoints.md (the sign-up endpoint): the method and path, how the fields travel (json or form), which request field takes the generated email, password or username and which a literal, the requests before it (default: derived from api/auth.md like the login's), and how the account deletes itself with its own session after a test (teardown; default: a DELETE on one user, …/users/{id}, that api/endpoints.md or xref.md lists). One throwaway sign-up is tried on ${o.envName} first, through a page as a test's signUp makes it, and refused when it fails; the trial account is deleted through the teardown right after, and the spec keeps the teardown only when that worked. Once per project; needed before open_session with signUp, a signUp step or write_api_test on the sign-up endpoint. Refused where mutations are off.`,
    schema: object({ method: str("POST"), path: str("The sign-up endpoint, e.g. /api/auth/signup"), body: { type: "string", enum: ["json", "form"], description: "How the fields travel" }, fields: { type: "object", description: 'Request field → email | password | username (generated per sign-up) or a literal sent as is, e.g. {"email": "email", "password": "password", "terms": "true"}' }, before: { type: "array", items: object({ method: str("GET"), path: str("A same-origin path, e.g. /api/config") }, ["method", "path"]), description: "Requests made before the sign-up on the same context (their cookies kept); default: derived from api/auth.md" }, emailDomain: str("The generated email's domain (default example.com)"), teardown: { ...object({ method: str("DELETE"), path: str("The self-deletion endpoint with {id}, e.g. /api/users/{id}"), idKey: str("The sign-up answer's field holding the new account's id (default id; the shallowest field of that name)"), fields: { type: "object", description: 'Request field → email | password | username (the account\'s own) or a literal, sent like the sign-up\'s fields: the confirmation the product asks for (default {"password": "password"}; {} for none)' } }, ["path"]), description: "How the account deletes itself with its own session after a test; default: a DELETE on one user that api/endpoints.md or xref.md lists, with the account's password" } }, ["method", "path", "body", "fields"]),
    run: writeSignUp,
  };
  const e2eTools: AgentTool[] = [
    ...readTools,
    signUpTool,
    {
      name: "open_session",
      description: `Open a browser on the ${o.envName} environment (the ${o.environment.tier} tier, exploration on) to walk the case's flow through the same executor the test will use; the steps are recorded for the test. One session at a time.`,
      schema: object({ path: str("The starting page the test's goto will open, e.g. /categories/widgets (default /)"), account: str("A product.yaml account to log in as first, when the preconditions name one (default: a guest); refused where something covers the login form that a visitor answers first: open without it, answer that with a do step, then login"), wrongPassword: str("With account: log in with this wrong password instead and expect the failure; the banner carries the error the page showed (a case about a wrong password)"), signUp: { type: "boolean", description: "Sign a throwaway account up first through the sign-up spec of tests/api/_auth.ts (write_signup) and continue as it: a case that needs a new account; not where mutations are off; refused where something covers the page that a visitor answers first: open without it, answer that with a do step, then sign_up" } }),
      run: async (a) => {
        if (session !== undefined) throw new Error("a session is already open; call close first");
        session = await walked(openSession({ cwd, env: o.envName, project, ...(a.path === undefined ? {} : { path: String(a.path) }), account: a.account === undefined ? undefined : String(a.account), wrongPassword: a.wrongPassword === undefined ? undefined : String(a.wrongPassword), signUp: a.signUp === true, title: testTitle(current.case), allowExplore: o.envName, models: sessionModels, stepBudget: SESSION_STEP_BUDGET, log: sessionLog }));
        return session.banner;
      },
    },
    { name: "do", description: "Perform one step of the flow in English on the open session (what agent.do will run). Returns the actions performed and the page; a step that fails says why, what it did before it failed (it stays done, and none of it is recorded) and the page.", schema: object({ intent: str('One step, e.g. "click Add to cart"') }, ["intent"]), run: async (a) => {
        const walk = openOrFail();
        return navigatedNow(await walked(walk.do(String(a.intent))), walk.recording());
      },
    },
    { name: "assert", description: "Verify a claim about the visible page on the open session (what agent.assert will run). Returns the evidence, which a later run waits for: a quote of the page or, with timeout, what appeared since the step before (`appeared: 1 × div words left; gone: moving`: one more block that shows words on the left, and nothing left that kept moving meanwhile), whatever the result says; a claim the page does not prove is an error. A line `nothing recorded` before it says that the quoted words stood on the page while the result was still awaited: a later run has nothing to wait for until the claim names what the page shows only once the result is there. With timeout, for a result the product is still making (the page says it is generating, uploading, processing) or makes anew on every run (a reply, a generated picture): the page is looked at again until the claim holds, the time is up or nothing on the page is still being made, and the test's assert step takes the same timeout.", schema: object({ claim: str('One claim, e.g. "the cart shows one item"'), timeout: int("How long the claim may take to come true, in milliseconds (180000 for three minutes; 300000 at most): only for a result the product makes; leave it out otherwise") }, ["claim"]), run: (a) => walked(openOrFail().assert(String(a.claim), timeoutOf(a.timeout, "assert"))) },
    // Offered where the project has a steps function the writer can call.
    ...([...functions.values()].every((fn) => notTheWriters(fn) !== undefined)
      ? []
      : [{ name: "steps", description: "Run a steps function of the project on the open session (what agent.steps.<name>() will run in the test): all of its steps in one call, each replayed from the function's own recording where it has one. Returns what it recorded and the page. One that fails says at which of its steps; the steps before that one stay done.", schema: object({ name: str("The function's name as the case prompt lists it, e.g. addToCart") }, ["name"]), run: (a: Record<string, unknown>) => walked(openOrFail().steps(String(a.name))) }]),
    { name: "snapshot", description: "The open session's page as the executor sees it: url, title, numbered elements, visible text.", schema: object({}), run: () => openOrFail().snapshot() },
    ...(product.mailbox === undefined
      ? []
      : [
          {
            name: "mail",
            description: "A mail step on the open session, as write_test will have it, on the session's own address (the banner names it; open_session's signUp signs up at it): mailFill types the address into the page's email field; mailOpen opens the link captioned value of the letter whose subject has subject; mailExpect checks that the letter whose subject has subject came and says value (value empty: answers with what it says); mailCode types the letter's 6-digit code into the page's field for it and presses Enter. Each waits up to two minutes for its letter.",
            schema: object({ kind: { type: "string", enum: MAIL_KINDS }, subject: str("Words of the letter's subject as it shows them (mailOpen, mailCode: leave it out for the newest letter with such a link or a code)"), value: str("mailOpen: words of the link's caption; mailExpect: words the letter says") }, ["kind"]),
            run: (a: Record<string, unknown>) => walked(openOrFail().mail({ kind: String(a.kind), ...(a.subject === undefined ? {} : { subject: String(a.subject) }), value: a.value === undefined ? "" : String(a.value) })),
          },
        ]),
    ...(adminFile === undefined
      ? []
      : [
          {
            name: "admin",
            description: `An admin step on the open session, as write_test will have it: an action of ${ADMIN_FILE}, run through the product's admin API, then the page read again. "The member" of an action is the account the session signed up (open_session with signUp). Returns what the admin API answered and the page; an answer that is not ok is an error.`,
            schema: object({ action: str("The action's name, as the case prompt lists it"), args: str('The action\'s arguments as a JSON object, e.g. {"plan": "pro"}; leave it out for an action that takes none') }, ["action"]),
            run: (a: Record<string, unknown>) => walked(openOrFail().admin(String(a.action), argsOf(a.args, "admin"))),
          },
        ]),
    {
      name: "login",
      description: "Sign the open session in as a product.yaml account through the login page, as a login step will that stands after other steps: for a product that shows a visitor something to answer before signing in (a cookie or an age notice over the page), where open_session's account is refused. With wrongPassword: sign in with it instead and expect the failure, as a wrongPassword step will; the answer carries the error the page showed, for a loginError step.",
      schema: object({ account: str("A product.yaml account"), wrongPassword: str("Log in with this wrong password instead and expect the failure; leave it out otherwise") }, ["account"]),
      run: (a) => walked(openOrFail().logIn(String(a.account), typeof a.wrongPassword === "string" && a.wrongPassword !== "" ? a.wrongPassword : undefined)),
    },
    {
      name: "sign_up",
      description: "Sign a throwaway account up on the open session through the sign-up spec of tests/api/_auth.ts (write_signup) and read the page again, as a signUp step will that stands after other steps: for a product that shows a visitor something to answer first, where open_session's signUp is refused. Not where mutations are off.",
      schema: object({}),
      run: () => walked(openOrFail().signUp()),
    },
    {
      name: "login_again",
      description: "Sign the account the session signed up (open_session with signUp) in again through the login page, as a loginAgain step will. With refused: expecting the product to refuse it (an account its admin deleted or blocked), as a loginRefused step will; the answer carries the error the page showed, for a loginError step.",
      schema: object({ refused: { type: "boolean", description: "Expect the product to refuse the sign-in" } }),
      run: (a) => walked(openOrFail().logInAgain(a.refused === true)),
    },
    {
      name: "close",
      description: "Close the session; the successful do and assert steps stay recorded for write_test, and so do those of a session closed before it: a step of the test takes the recording of the last session that walked it in the same words, whatever its place in the test.",
      schema: object({}),
      run: async () => {
        openOrFail();
        const earlier = walks.flat();
        await closeSession();
        const own = walks.at(-1) as [string, Entry][];
        // Of the sessions before it, the last recording of each step this one did not walk in those words.
        const others = new Map(earlier.filter(([key]) => !own.some(([mine]) => wordsOf(mine) === wordsOf(key))).map(([key, entry]) => [wordsOf(key), entry]));
        const [steps, kept] = [own.map(([, entry]) => entry), [...others.values()]].map((entries) => entries.map((e, i) => `${i + 1}. ${"intent" in e ? `do ${JSON.stringify(e.intent)}` : "claim" in e ? `assert ${JSON.stringify(e.claim)}` : `steps ${e.steps}`}`)) as [string[], string[]];
        return ["session closed; recorded steps:", ...(steps.length === 0 ? ["none"] : steps), ...(kept.length === 0 ? [] : ["recorded by the sessions before it, and kept for the steps write_test has in their words:", ...kept])].join("\n");
      },
    },
    {
      name: "write_test",
      description: "Write the case's test() into tests/<suite>.e2e.ts (created or appended; the same case's block is replaced): one goto, the first step (the starting page; every later page is reached the way a user reaches it, with a do that clicks its link or button), then do and assert values exactly as the session ran them so their recording carries over, expectUrl (a path) and expectTitle for the address and the title. Refused when it does not parse, when a test of that title exists elsewhere, for a later goto, a do the session walked as a navigation to an address, an expectUrl that is not a path, or when a production-tier case would log in, type or click a button.",
      schema: STEPS_SCHEMA,
      run: writeTest,
    },
  ];
  const apiTools: AgentTool[] = [
    ...readTools,
    signUpTool,
    {
      name: "read_product",
      description: "The environments with their tiers and read-only flags, and the accounts with their field names (never values).",
      schema: object({}),
      run: async () => [productSummary(product), `Accounts: ${Object.keys(product.accounts).map((n) => describeAccount(product, n)).join("; ") || "none"}`].join("\n"),
    },
    {
      name: "write_auth",
      description: `Write ${authRel}, how API tests sign in, from api/auth.md (the login request, the same-origin calls before it that set a cookie, the cookies after it) and crawl/forms.md (the login form's fields): the login endpoint and method, how the fields travel (json or form), which request field carries which account field, the cookie that marks a session, and the requests to make before the login (default: the cookie-setting same-origin calls api/auth.md shows between the login page load and the login). The login is tried first with the case's account and refused when it fails. Once per project; needed before an account actor.`,
      schema: object({ method: str("POST"), path: str("The login endpoint, e.g. /api/auth/login"), body: { type: "string", enum: ["json", "form"], description: "How the fields travel" }, fields: { type: "object", description: 'Request field name → account field name, e.g. {"email": "email", "password": "password"}' }, sessionCookie: str("The cookie set by a successful login that marks the session; empty when unknown"), before: { type: "array", items: object({ method: str("GET"), path: str("A same-origin path, e.g. /api/config") }, ["method", "path"]), description: "Requests made before the login on the same context (their cookies kept), e.g. a config or CSRF call; default: derived from api/auth.md" } }, ["method", "path", "body", "fields"]),
      run: writeAuth,
    },
    {
      name: "write_api_test",
      description: "Write the case's deterministic API test into tests/api/<suite>.api.ts: the request as the actor (guest, or an account signed in through _auth.ts), the status (default: what api/endpoints.md lists for that actor), and the content type and top-level JSON keys observed when the request is made now; a redirect is the answer and is not followed: the test asserts its own status and the path of its Location (pass the redirect's status; where requests go through a page, api.mode page, redirects are followed); for an error answer, values asserts what one or two top-level fields say (the message of a credentials error): the observed text, or the part of it you pass. A request on the sign-up endpoint of _auth.ts goes through apiSignUp with generated credentials (pass status); fields with account send an account's values (its email for the already-registered case) read at run time, never written. before makes requests first, in order, on the test's own context, and the main request carries their cookies: the login itself when the case is about it (POST /login with fields and account), an item put in the cart before the cart is read; each is asserted on its observed status and the cookies it set or cleared, and since they change what the main request answers, pass status. Refused when a before request answers 4xx or 5xx, when the observed status differs, when a mutating method is used by a read-only case or on a read-only environment, when a value is missing, absent from the answer or carries an account value, an id or a token, or when a test of that title exists elsewhere. Placeholders in a path ({n}, {id}) must be concrete values.",
      schema: object({ method: str("GET, POST, PUT, PATCH or DELETE"), path: str("A concrete path, e.g. /api/v1/subscription"), actor: str("guest, or a product.yaml account name"), body: str("A JSON object literal to send (POST, PUT, PATCH); empty otherwise"), account: str("With fields (here or in before): the product.yaml account whose values they take (default: the actor)"), fields: { type: "object", description: 'Request field → account field sent from accountFields at run time, e.g. {"email": "email"}' }, status: int("The expected status; default: the one api/endpoints.md lists for the actor"), values: { type: "object", description: 'For an error answer (4xx or 5xx): top-level field → the text it must contain, "" for its whole observed value, e.g. {"error": ""}; one or two fields' }, before: { type: "array", items: object({ method: str("GET, POST, PUT, PATCH or DELETE"), path: str("A concrete same-origin path, e.g. /login"), body: str("A JSON object literal to send; empty otherwise"), fields: { type: "object", description: 'Request field → field of the account named by account, sent from accountFields at run time, e.g. {"email": "email", "password": "password"}' } }, ["method", "path"]), description: "Requests made first, in order, on the same context, e.g. the login a case is about: [{\"method\": \"POST\", \"path\": \"/login\", \"fields\": {\"email\": \"email\", \"password\": \"password\"}}] with account" } }, ["method", "path", "actor"]),
      run: writeApiTest,
    },
  ];

  /**
   * The approved tests of the group of the case being written, read once when the case begins (a case written earlier in this run
   * is among them, and the case's own rounds change none of them), with the secrets a hand may have typed into one taken out.
   */
  const shownGroup = async (c: PlanCase): Promise<GroupTests | undefined> => {
    const plan = await readPlan(planFile);
    const found = plan === undefined ? undefined : await groupTests(cwd, plan, c);
    return found === undefined ? undefined : { group: found.group, lines: found.lines.map(hide) };
  };

  /** The steps functions the writer can call, as its task shows them, with the secrets a hand may have typed into one taken out. */
  const offered = (await shownSteps(cwd, functions)).map(hide);

  function casePrompt(s: Selected, existing: string | undefined, feedback?: string, previous?: Draft): string {
    const c = s.case;
    const pages = c.routes.map((r) => {
      const page = crawl.find((p) => p.route === r);
      return page === undefined ? `${r} (no crawl page)` : `${r} (crawl page crawl/${page.file}, open ${page.path})`;
    });
    const lines = [
      `Write the test for case ${c.id} of suite ${s.suite.slug} (${s.suite.title}; suite tiers ${s.suite.tiers.join(", ")}): ${c.title}`,
      `Type ${c.type}; priority ${c.priority}; tiers ${c.tiers.join(", ")}; ${c.mutating ? "mutating" : "read-only"}; preconditions: ${c.preconditions || "none"}.`,
      `Knowledge: ${knowledgeLine(s)}. Routes: ${pages.join("; ") || "none"}.`,
      `${accountsLine(product)}.`,
      ...(adminFile === undefined || c.type === "api" ? [] : [`${adminLine(adminFile.actions)}.`]),
      c.type === "api"
        ? `The request is made now and on the first run against ${o.envName} (${o.environment.url}), the ${o.environment.tier} tier${o.environment.mutations ? "" : ", which is read-only: no POST, PUT, PATCH or DELETE"}.${c.tiers.includes("prod") && !productionWritable ? " The case also runs on the read-only production tier: GET only." : ""}`
        : `The session and the first run happen on ${o.envName} (${o.environment.url}), the ${o.environment.tier} tier.${c.tiers.includes("prod") && !productionWritable ? " Production is read-only: this case may only follow links and read (a do that clicks a link is fine; no login, no typing, no button)." : ""}`,
      ...neverReplayed(c, o),
      c.type === "api"
        ? `Work: list_tests to reuse what exists; read_endpoints for the endpoint's row (method, path, statuses per actor) and read_knowledge on what the case cites; when the case needs an account and ${authRel} does not exist yet (list_tests shows it), read api/auth.md and crawl/forms.md and call write_auth; then write_api_test once with the method, a concrete path, the actor and, for a mutating request, the body; finish with one line.`
        : `Work: list_tests to reuse what exists; read the knowledge above; open_session (with the path the test's one goto opens and the account the preconditions name), then do and assert step by step exactly as the test will run them, reaching every other page by clicking its link or button the way a user does; close; write_test once with the steps; finish with one line. Where the product shows every new visitor a notice to answer first: open_session with the path alone, a do that answers it, then login or sign_up, and the login or signUp step after that do. A wrong-password case: open_session with the account and wrongPassword, then a wrongPassword step and a loginError step with a substring of the error the banner reported; a new-account case: write_signup once (list_tests shows ${authRel} when it exists), open_session with signUp, then a signUp step; where that account signs in again: login_again (with refused where the product must turn it away), then a loginAgain step, or a loginRefused step and a loginError step with a substring of the error it answered.${adminFile === undefined ? "" : " A case that needs what the product's admin does: open_session with signUp, the admin tool with the action, then an admin step where the session ran it."}`,
    ];
    if (offered.length > 0 && c.type === "e2e") lines.push("", "Steps functions of this project, each the steps that several tests share, recorded once for all of them: where the flow goes through what one does, all of it and in its order, run it in the session with the steps tool in place of walking those steps, and write it as one step (kind steps, value its name).", ...offered);
    if (shown !== undefined) lines.push("", `Approved tests of this case's group (${shown.group}): where a step of yours does what a step of theirs does, word it as they word it, letter for letter; that they have a step is no reason for this case to have it.`, ...shown.lines);
    if (existing !== undefined && previous === undefined) lines.push("", `${existing} already holds a block titled ${JSON.stringify(testTitle(c))} from an earlier run: it is yours to replace with write_test, not a reason to stop.`);
    if (feedback !== undefined) lines.push("", `Reviewer feedback on your previous test: ${feedback}`);
    if (previous !== undefined) lines.push("", `Your previous test (${previous.rel}):`, previous.block);
    return lines.join("\n");
  }

  interface FirstRun {
    passed: boolean;
    /** With several devices, where it stood: ` on desktop and mobile` once it passed on each, ` on mobile` for the one it failed on; with one, nothing. */
    where: string;
    error?: string;
    calls: number;
    ms: number;
    /** The steps the run on the writer's device could not repeat as the walk had recorded them, as its report says each: a `do` planned again with what its replay missed, an `assert` verified again with its evidence as it was and as it is. */
    unrepeated: string[];
  }

  /**
   * One run of a draft's test on a device; the report of the writer's own device keeps the name it had, another device's ends with
   * its name. The run is told that it is the test's first there (OMNIQA_FIRST_RUN): on another device than the writer's nobody has
   * walked the case, and it records that device's own actions where the walked ones do not fit; on each, what an assert that
   * waits recorded as having appeared is looked at once, since this run is faster than the walk.
   */
  async function runOn(device: string, c: PlanCase, d: Draft): Promise<{ error?: string; calls: number; heals: string[] }> {
    const report = join(cwd, "test-results", `omniqa-write-${c.id}${device === project ? "" : `-${device}`}.json`);
    await rm(report, { force: true });
    // The run's budget covers its first runs: each may make the calls that are left (as omniqa test --max-calls counts them), where it
    // made as many as it liked and was counted after.
    const counted = join(cwd, CALLS_FILE);
    await rm(counted, { force: true });
    const code = await runSuite(["--retries=0", "--reporter=json", "--pass-with-no-tests", `--grep=${caseGrep([c.id])}`, `--project=${device}`, d.rel], cwd, { ...o.env, OMNIQA_ENV: o.envName, OMNIQA_ALLOW_EXPLORE: o.envName, OMNIQA_JSON_OUTPUT_FILE: report, OMNIQA_FIRST_RUN: "1", OMNIQA_MAX_CALLS: String(Math.max(budget.limit - budget.used, 0)), OMNIQA_CALLS_FILE: counted }, (line) => progress(`first run: ${line}`));
    let json: JsonReport;
    try {
      json = JSON.parse(await readFile(report, "utf8")) as JsonReport;
    } catch (err) {
      return { error: `the first run left no report (omniqa test exited ${code}): ${firstLine((err as Error).message)}`, calls: 0, heals: [] };
    }
    const summary = summarizeRun(json, { at: new Date().toISOString(), exitCode: code });
    if (o.environment.tier === "prod") {
      // A first run on production is a run there: its explored steps are printed, and it is recorded with the session's for omniqa status.
      for (const line of summary.productionSteps ?? []) out(`  ${line}`);
      const steps = [...explored, ...(summary.productionSteps ?? [])];
      await recordRun(cwd, { ...summary, environment: o.envName, ...(steps.length === 0 ? {} : { productionSteps: steps }) });
    }
    const calls = summary.modelCalls ?? 0;
    budget.charge(calls);
    by.run += calls;
    // The run was given what the budget had left and met it: the budget ends the case here, as it does in a round.
    if (summary.callLimit !== undefined) throw new BudgetExceeded(`model call budget of ${budget.limit} reached (used ${budget.used}); raise it with --budget`);
    const ran = json.stats.expected + json.stats.unexpected + json.stats.flaky;
    const error = failedSpecs(json).get(`${relative(testDir, d.file)}\n${testTitle(c)}`) ?? (ran === 0 ? `no test ran (omniqa test exited ${code}): the title ${JSON.stringify(testTitle(c))} was not found in ${d.rel}` : undefined);
    const stop = error === undefined ? undefined : firstRunStop(error);
    if (stop !== undefined) throw stop;
    return { ...(error === undefined ? {} : { error }), calls, heals: summary.heals };
  }

  /** The first run of a draft: on the writer's device, then on each other device of its case, up to the first that fails. One device is not named in what is said of it. */
  async function firstRun(c: PlanCase, d: Draft): Promise<FirstRun> {
    const t0 = Date.now();
    const devices = [project, ...(current?.also ?? [])];
    let calls = 0;
    // Of the device the case was walked on alone: another device's first run records its own way where the walk does not fit there,
    // which is no sign of a step that changes from run to run, and the reviewer is shown those steps as they are (`ownLines`).
    // And only where that device replays: one whose runs plan every step anew differs from a recording by the model's other way
    // too, and its model calls are no fault (`neverReplayed`).
    const repeats = replays(o.environment, project, testGroup(c.tags ?? []));
    let unrepeated: string[] = [];
    for (const device of devices) {
      const one = await runOn(device, c, d);
      calls += one.calls;
      // A heal's line, and under it what the replay of a `do` missed: the rest is the recording's diff, which the recorded steps show.
      if (device === project && repeats) unrepeated = one.heals.map((heal) => heal.replace(/^omniqa: /, "").split("\n").slice(0, 2).map((line) => line.trim()).join(": "));
      if (one.error !== undefined) return { passed: false, where: devices.length > 1 ? ` on ${device}` : "", error: one.error, calls, ms: Date.now() - t0, unrepeated };
    }
    return { passed: true, where: devices.length > 1 ? ` on ${devices.join(" and ")}` : "", calls, ms: Date.now() - t0, unrepeated };
  }

  const recordedLines = (c: PlanCase, d: Draft, device = project): Promise<string[]> => recordedStepLines(testDir, d.file, c, d.steps, { project: device, defaultProject }, functions);

  /**
   * What each further device of the case recorded its own way on its first run, under a line that names it: the steps whose line reads
   * otherwise there than on the writer's device. No heal reviewer was asked about them, so nobody else looks: a control that only
   * looks like the one the step names would be replayed by every later run on that device.
   */
  async function ownLines(s: Selected, d: Draft): Promise<string[]> {
    const base = await recordedLines(s.case, d);
    const lines: string[] = [];
    for (const device of s.also ?? []) {
      const own = (await recordedLines(s.case, d, device)).filter((line, i) => line !== base[i]);
      if (own.length > 0) lines.push(`Steps that ${device} recorded its own way on its first run:`, ...own);
    }
    return lines;
  }

  async function review(s: Selected, d: Draft, run: FirstRun): Promise<ReviewVerdict> {
    // ponytail: a red first run needs no reviewer call; the error is the feedback. A reviewer that reads failures would cost a call per failed round.
    if (!run.passed) return { verdict: "revise", feedback: `the first run failed${run.where}: ${run.error}`, evidence: run.error ?? "" };
    const cited = await citedKnowledge(knowledgeDir, s.case.knowledge);
    const facts = [
      caseFacts(s, o),
      productSummary(product).split("\n")[1] as string,
      accountsLine(product),
      ...(adminFile !== undefined && d.steps.some((x) => x.kind === "admin") ? [adminLine(adminFile.actions)] : []),
      ...(cited.length === 0 ? [] : [`Knowledge the case cites (at most ${CITED_MAX} characters a section, ${CITED_TOTAL} in all):`, ...cited.map(hide)]),
      `Test (${d.rel}):`,
      d.block,
      ...(d.kind === "api" ? [`Observed on ${o.envName}: ${priorRequests(d.spec!)}${d.spec!.method} ${d.spec!.path} as ${d.spec!.actor} → ${d.spec!.status} ${d.spec!.contentType ?? "no content type"}${redirect(d.spec!.redirectsTo)}; keys: ${d.spec!.keys?.join(", ") ?? "none"}${cookieChanges(d.spec!.cookiesSet, d.spec!.cookiesCleared)}${valueChecks(d.spec!.values)}`] : []),
      ...helpersWritten.flatMap((h) => [`${h.label} written this round (${authRel}): ${h.check}`, h.source.trimEnd()]),
      `First run on ${o.envName} (${[project, ...(s.also ?? [])].join(", ")}): passed in ${secs(run.ms)}, ${plural(run.calls, "model call")}`,
      // The walk was minutes before, on the same device and the same product: what did not repeat then repeats on no later run, and each asks a model there.
      ...(run.unrepeated.length === 0 ? [] : [`Steps that run could not repeat${(s.also ?? []).length === 0 ? "" : ` on ${project}`} as the walk had recorded them, and asked a model for:`, ...run.unrepeated]),
      ...(d.kind === "api" ? [] : [`Recorded steps (${relative(cwd, recordingPath(testDir, d.file))}):`, ...(await recordedLines(s.case, d))]),
      ...(await ownLines(s, d)),
      ...(await calledSteps(cwd, functions, d.steps)).map(hide),
      // A reviewer is asked anew in every round and knew nothing of the rounds before: one sent back two clicks that changed nothing,
      // the next sent back the checks the writer had made of them and asked for those clicks, and the third round was the first again.
      // ponytail: the reviewer of a new test alone; the fixer's, the planner's and the knowledge's rounds hand on their last feedback only, and take these lines where one of them is seen sending a draft back and forth.
      // The tests the writer was told to word its steps by: a reviewer that does not know them sends a step back for the very words an approved test of the flow says it in.
      ...(shown === undefined ? [] : [`Approved tests of this case's group (${shown.group}), for how they word a step: a step of the test above that does what a step of theirs does is right to read as theirs does. What they check or leave out says nothing of what this case's title needs.`, ...shown.lines]),
      ...(sentBack.length === 0 ? [] : ["What the reviewer sent back in this case's earlier rounds (the test above is the writer's answer to the last of them):", ...sentBack]),
    ].join("\n");
    // By the run's budget and not the round's cap: a draft whose first run passed is always judged.
    return budget.models.complete<ReviewVerdict>("reviewer", { system: system(reviewSkill), prompt: facts, schema: REVIEW_SCHEMA });
  }

  const setStatus = (id: string, status: CaseStatus, file?: string): Promise<void> => setCaseStatus(planFile, id, status, file);

  return {
    async writeCase(s) {
      current = s;
      draft = undefined;
      walks = [];
      sentBack = [];
      shown = await shownGroup(s.case);
      helpersWritten = [];
      providerStop = undefined;
      round = 0;
      const c = s.case;
      const t0 = Date.now();
      // Its own object: the results of the cases before keep theirs.
      by = { writer: 0, session: 0, run: 0, reviewer: 0 };
      let roundLine = "";
      let previous: Draft | undefined;
      let judged: Judged | undefined;
      const own = suiteFile(testDir, s.suite.slug, c.type, caseTier(c));
      const sidecar = recordingPath(testDir, own);
      // What a stop before the review restores: the file and its recording as they were, so no unapproved draft is left behind.
      const untouched = { test: await readFile(own, "utf8").catch(() => undefined), recording: await readFile(sidecar, "utf8").catch(() => undefined) };
      const existing = findTest(untouched.test ?? "", c.id) === undefined ? undefined : relative(cwd, own);
      const result = (status: WriteResult["status"], extra: Partial<WriteResult> = {}): WriteResult => ({ id: c.id, status, rounds: round, calls: by.writer + by.session + by.run + by.reviewer, by, ms: Date.now() - t0, ...extra });
      // Another case's test under this id: nothing is asked of a model for a test that could not be written over it.
      const taken = otherCase(untouched.test, c, relative(cwd, own));
      if (taken !== undefined) {
        await recordTests(cwd, { case: { id: c.id, status: "failed", reason: taken } });
        out(`${c.id}: failed: ${taken}`);
        return result("failed", { feedback: taken });
      }
      /** The draft as a test.fixme under the reason. */
      const asFixme = (d: Draft, feedback: string): Promise<void> => writeBlock(c, d.file, d.kind === "api" ? renderApiTest(c, d.spec as ApiTestSpec, feedback) : renderE2eTest(c, d.steps, feedback), d.kind);
      /** The case ends for a human: the draft becomes a test.fixme under the reason (it may quote what a run showed and is committed with the test, so it is redacted); the plan row and the state say needs-human. */
      const forHuman = async (d: Draft, reason: string): Promise<WriteResult> => {
        const feedback = hide(reason);
        await asFixme(d, feedback);
        await setStatus(c.id, "needs-human", d.rel);
        const r = result("needs-human", { file: d.rel, feedback });
        await recordTests(cwd, { needsHuman: 1, modelCalls: r.calls, ms: r.ms, case: { id: c.id, status: "needs-human", file: d.rel, reason: feedback } });
        out(`${c.id}: needs a human: ${firstLine(feedback)} (${d.rel}, ${plural(r.calls, "model call")}, ${secs(r.ms)})`);
        return r;
      };
      try {
        const reviewed = await withReview<Draft>({
          maxRounds: WRITER_ROUNDS,
          transcript,
          label: `write ${c.id}`,
          create: async (feedback) => {
            round++;
            roundStart = budget.used;
            draft = undefined;
            explored = [];
            failedStep = undefined;
            const used0 = budget.used;
            const s0 = sessionCalls;
            let run: AgentRun | undefined;
            try {
              // A done in the middle of the walk is no answer about the case: a writer that gave a case up had closed its session first, every time.
              const unfinished = () => (session !== undefined && draft === undefined ? "the session is still open and no test is written. Go on with the walk's next tool call; where the case cannot be written, close the session and set done with the reason" : undefined);
              run = await runAgent({ role: "writer", skill, tools: c.type === "api" ? apiTools : e2eTools, input: casePrompt(s, existing, feedback, previous), models: caseModels, transcript, budget: WRITER_BUDGET, maxTokens: WRITER_MAX_TOKENS, product, projects: config.projects, state: await readState(cwd), instructions, log: progress, unfinished });
            } finally {
              await closeSession();
              by.session += sessionCalls - s0;
              by.writer += budget.used - used0 - (sessionCalls - s0);
            }
            if (providerStop !== undefined) throw providerStop;
            const spent = `writer ${plural(budget.used - used0 - (sessionCalls - s0), "call")}, session ${plural(sessionCalls - s0, "call")}`;
            const written = draft as Draft | undefined;
            if (written === undefined) {
              const sessions = run.steps.filter((step) => step.tool === "open_session");
              const unopened = sessions.length > 0 && sessions.every((step) => step.error !== undefined);
              // Two calls in a row the writer got wrong end its run, and its output is the second one's error alone: said so, or the reason reads as one refusal that broke a test.
              const why = run.status === "error"
                ? `the writer stopped after two failed calls in a row and wrote no test; the last: ${run.output}`
                : unopened
                  ? `the writer opened no session and wrote no test; the last: ${firstLine(sessions.at(-1)?.error ?? "")}`
                  : `the writer finished without writing a test (${run.status}): ${run.output || "no output"}${failedStep === undefined ? "" : `; its last failed step: ${failedStep}`}`;
              out(`  ${c.id} round ${round}: ${spent}, no test written: ${why}`);
              // Neither that stop nor a round in which no session opened (a product that is not running) is an answer about the case: the case stays planned.
              throw run.status === "error" || unopened ? new Error(why) : new GaveUp(why);
            }
            roundLine = `${spent} → ${written.rel} (${written.note})`;
            previous = written;
            return written;
          },
          review: async (d) => {
            const run = await firstRun(c, d);
            await recordFirstRun(cwd, c.id, run.passed);
            const used0 = budget.used;
            const verdict = await review(s, d, run);
            by.reviewer += budget.used - used0;
            // A first run that failed is the round's feedback by itself: no reviewer said it.
            if (run.passed && verdict.verdict === "revise") sentBack.push(`round ${round}: ${verdict.feedback}`);
            judged = { draft: d, feedback: verdict.feedback || "the reviewer did not approve", test: await readFile(own, "utf8").catch(() => undefined), recording: await readFile(sidecar, "utf8").catch(() => undefined) };
            out(`  ${c.id} round ${round}: ${roundLine}; first run ${run.passed ? "passed" : "failed"}${run.where} (${plural(run.calls, "model call")}${run.passed ? "" : `: ${run.error}`}); reviewer ${verdict.needsHuman === true ? "needs a human" : verdict.verdict} — ${firstLine(verdict.feedback || verdict.evidence)}`);
            return verdict;
          },
        });
        const d = reviewed.draft;
        if (reviewed.needsHuman) return await forHuman(d, reviewed.verdict.feedback || "the reviewer did not approve");
        await setStatus(c.id, "written", d.rel);
        const r = result("written", { file: d.rel });
        await recordTests(cwd, { written: 1, modelCalls: r.calls, ms: r.ms, case: { id: c.id, status: "written", file: d.rel } });
        out(`${c.id}: written ${d.rel} (${plural(r.calls, "model call")}, ${secs(r.ms)})`);
        return r;
      } catch (err) {
        await closeSession();
        if (err instanceof BudgetExceeded || providerStops(err)) {
          const stop = `${paymentRequired(err) ? "the provider's 402" : err instanceof BudgetExceeded ? "the budget" : "the provider out of reach"} stopped the case`;
          // A stop is no answer about the case, so its row stays as it is and the next run takes the case up again: from the last draft the reviewer
          // judged, where there is one. Its rounds are paid for, and the feedback above the test.fixme is what the next round would have been given.
          // A test that was approved (a written case named again by `--case`) is worth more than a draft that was not: it stays, and that draft goes.
          const stays = c.status === "written" ? undefined : (judged as Judged | undefined);
          if (stays !== undefined) {
            // The stop and its round, not the provider's own words, which the state keeps (`lastStop`): the note is committed with the test.
            const reason = hide(`${stop} in round ${round}; the reviewer on the draft kept: ${stays.feedback}`);
            await restore(own, stays.test);
            await restore(sidecar, stays.recording);
            await asFixme(stays.draft, reason);
            // A row that says needs-human names this draft now, and the state its reason, which omniqa status and the chat read.
            if (c.status === "needs-human") {
              await setStatus(c.id, "needs-human", stays.draft.rel);
              await recordTests(cwd, { case: { id: c.id, status: "needs-human", file: stays.draft.rel, reason } });
            }
            log(`${c.id}: the draft the reviewer judged stays in ${stays.draft.rel} as a test.fixme under its feedback, with its recording (${stop} in round ${round})`);
          } else {
            await restore(own, untouched.test);
            await restore(sidecar, untouched.recording);
            if (draft !== undefined || previous !== undefined) log(`${c.id}: the draft of ${relative(cwd, own)} and its recording were restored (${stop} ${judged === undefined ? "before its review" : `in round ${round}; its approved test stays`})`);
          }
          await recordStop(cwd, c.id, firstLine(err.message));
          out(`${c.id}: stopped`);
          throw err;
        }
        const why = firstLine((err as Error).message);
        // A later round that ends without a test (the writer wrote none, the round reached its cap) keeps the last draft the reviewer
        // judged, as the rounds running out do: the file and its recording as that draft's first run left them, a later unreviewed draft gone.
        const kept = judged as Judged | undefined;
        if (kept !== undefined) {
          await restore(own, kept.test);
          await restore(sidecar, kept.recording);
          return forHuman(kept.draft, `${why}; the reviewer on the draft kept: ${kept.feedback}`);
        }
        // A case that ends before any review leaves no draft: the file and its recording go back to what they were.
        if (draft !== undefined || previous !== undefined) {
          await restore(own, untouched.test);
          await restore(sidecar, untouched.recording);
          log(`${c.id}: the draft of ${relative(cwd, own)} and its recording were restored (the writer gave up before an approval)`);
        }
        // The writer's own end without a test (it says so, its decisions ran out, the round's cap) is its answer about the case, and the next run would spend the same calls
        // for the same answer: the row says needs-human, with no file, until `--case` names it. Any other failure (two failed calls in a row and a round in which no session opened among them) is no answer, and the case stays planned.
        // A case that has its test (written before, named again by `--case`) keeps that test and its row.
        if (err instanceof GaveUp && existing === undefined) {
          await setStatus(c.id, "needs-human");
          const r = result("needs-human", { feedback: hide(why) });
          await recordTests(cwd, { needsHuman: 1, modelCalls: r.calls, ms: r.ms, case: { id: c.id, status: "needs-human", reason: hide(why) } });
          out(`${c.id}: needs a human: ${why} (no test, ${plural(r.calls, "model call")}, ${secs(r.ms)})`);
          return r;
        }
        await recordTests(cwd, { case: { id: c.id, status: "failed", reason: hide(why) } });
        out(`${c.id}: failed: ${why}`);
        return result("failed", { feedback: why });
      }
    },
    spent: () => by,
    async close() {
      await closeSession();
      index?.close();
    },
  };
}
