import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { changeHunks, changeSetLines, planPath, productSummary, readInstructions, readPlan, recordingPath, recordTests, redactor, REVIEW_SCHEMA, secretValues, stepKey, testTitle, withReview, writePlan, type Budgeted, type CaseStatus, type ChangeSet, type Environment, type JsonSchema, type OmniqaConfig, type Product, type Recording, type ReviewVerdict, type Transcript, productSecrets } from "@omniqa/core";
import { adminLine, loadAdmin } from "./admin.ts";
import { loadSkill } from "./skills.ts";
import { loadSteps } from "./steps.ts";
import { calledSteps, caseFacts, checkSteps, findTest, otherCase, placed, placedWords, recordedStepLines, renderE2eTest, runCase, STEPS_SCHEMA, writeBlock, type Selected, type TestStep } from "./writer.ts";

export const FIX_ROUNDS = 3;
/** The mapped files' hunks shown to the fixer at most. */
export const MAX_HUNKS = 20_000;

export interface Fix {
  decision: "intended" | "regression" | "unsure";
  reasoning: string;
  steps: TestStep[];
}

export const FIX_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    decision: { type: "string", enum: ["intended", "regression", "unsure"], description: "intended: the change set explains the new behaviour and the test can follow it; regression: nothing in the change set accounts for the failure; unsure: a human must judge" },
    reasoning: { type: "string", description: "Two sentences naming the commit, hunk or knowledge section that decided it; when intended, what the change did (a control renamed, moved or removed, as the change set shows it) and what the reworded steps do about it" },
    steps: { ...(STEPS_SCHEMA.properties!.steps as JsonSchema), description: "The whole test when intended: every step, the ones the change affects reworded to the new behaviour; empty otherwise" },
  },
  required: ["decision", "reasoning", "steps"],
  additionalProperties: false,
};

const unregex = (s: string): string => s.replace(/\\(.)/g, "$1");
/** An admin step's arguments back from the line the writer wrote: its bare names in quotes again, then JSON. */
const argsBack = (literal: string): TestStep["args"] => JSON.parse(literal.replace(/"(?:[^"\\]|\\.)*"|([A-Za-z_$][\w$]*)(?=:)/g, (text, name?: string) => (name === undefined ? text : JSON.stringify(name)))) as TestStep["args"];
const ROOT_URL = 'await expect(page).toHaveURL((url) => url.pathname === "/");';
/** The root check of tests written before the path form; read back as the root so a rewrite renders it as a path. */
const OLD_ROOT_URL = "await expect(page).toHaveURL(/^https?:\\/\\/[^/]+\\/?([?#]|$)/);";

/**
 * The writer's own lines of a test block back into steps; undefined when a line is anything else (a hand-edited test is not the
 * fixer's to rewrite). A line that has the writer's shape around what is no one string, two added (`agent.do("a" + "b")`), a
 * second value, an escape JSON has not, is a person's too.
 */
export function parseSteps(block: string): TestStep[] | undefined {
  try {
    return writersSteps(block);
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

function writersSteps(block: string): TestStep[] | undefined {
  const lines = block.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("// needs a human: "));
  if (lines.length < 2 || !/^test(?:\.fixme)?\(/.test(lines[0] as string) || lines.at(-1) !== "});") return undefined;
  const steps: TestStep[] = [];
  for (const line of lines.slice(1, -1)) {
    const quoted = (re: RegExp): string | undefined => {
      const m = re.exec(line);
      return m === null ? undefined : (JSON.parse(m[1] as string) as string);
    };
    const goto = quoted(/^await page\.goto\((".*")\);$/);
    const wrong = quoted(/^(?:const loginError = )?await logIn\((".*"), \{ password: "wrong-password", expect: "failure" \}\);$/);
    const loginError = /^expect\(loginError\)\.toMatch\(\/(.*)\/\);$/.exec(line)?.[1];
    const login = quoted(/^await logIn\((".*")\);$/);
    const intent = quoted(/^await agent\.do\((".*")\);$/);
    // An assert with its timeout, in ms as the writer writes it (180_000) or as a person types it (180000).
    const waits = /^await agent\.assert\(("(?:[^"\\]|\\.)*"), \{ timeout: (\d[\d_]*) \}\);$/.exec(line);
    const claim = quoted(/^await agent\.assert\((".*")\);$/);
    const url = /^await expect\(page\)\.toHaveURL\(\/(.*)\/\);$/.exec(line)?.[1];
    const title = /^await expect\(page\)\.toHaveTitle\(\/(.*)\/\);$/.exec(line)?.[1];
    const opened = /^await mail\.open\((?:undefined|\/((?:[^/\\]|\\.)*)\/i), \/((?:[^/\\]|\\.)*)\/i\);$/.exec(line);
    const expected = /^await mail\.expect\(\/((?:[^/\\]|\\.)*)\/i(?:, (".*"))?\);$/.exec(line);
    const code = /^await mail\.code\((?:\/((?:[^/\\]|\\.)*)\/i)?\);$/.exec(line);
    const admin = /^await admin\(("(?:[^"\\]|\\.)*")(?:, (\{ .* \}))?\);$/.exec(line);
    // The call of a steps function, as the writer writes it: with no values.
    const call = /^await agent\.steps\.([A-Za-z_$][\w$]*)\(\);$/.exec(line)?.[1];
    if (admin !== null) {
      try {
        steps.push({ kind: "admin", value: JSON.parse(admin[1] as string) as string, ...(admin[2] === undefined ? {} : { args: argsBack(admin[2]) }) });
      } catch {
        return undefined;
      }
    } else if (goto !== undefined) steps.push({ kind: "goto", value: goto });
    else if (wrong !== undefined) steps.push({ kind: "wrongPassword", value: wrong });
    else if (loginError !== undefined) steps.push({ kind: "loginError", value: unregex(loginError) });
    else if (login !== undefined) steps.push({ kind: "login", value: login });
    else if (line === "await signUp();" || line === "const member = await signUp();") steps.push({ kind: "signUp", value: "" });
    else if (line === "await logIn(member);") steps.push({ kind: "loginAgain", value: "" });
    else if (/^(?:const loginError = )?await logIn\(member, \{ expect: "failure" \}\);$/.test(line)) steps.push({ kind: "loginRefused", value: "" });
    else if (intent !== undefined) steps.push({ kind: "do", value: intent });
    else if (call !== undefined) steps.push({ kind: "steps", value: call });
    else if (waits !== null) steps.push({ kind: "assert", value: JSON.parse(waits[1] as string) as string, timeout: Number((waits[2] as string).replaceAll("_", "")) });
    else if (claim !== undefined) steps.push({ kind: "assert", value: claim });
    else if (line === ROOT_URL || line === OLD_ROOT_URL) steps.push({ kind: "expectUrl", value: "/" });
    else if (url !== undefined) steps.push({ kind: "expectUrl", value: unregex(url) });
    else if (title !== undefined) steps.push({ kind: "expectTitle", value: unregex(title) });
    else if (line === "await mail.fill();") steps.push({ kind: "mailFill", value: "" });
    else if (opened !== null) steps.push({ kind: "mailOpen", ...(opened[1] === undefined ? {} : { subject: unregex(opened[1]) }), value: unregex(opened[2] as string) });
    else if (expected !== null) steps.push({ kind: "mailExpect", subject: unregex(expected[1] as string), value: expected[2] === undefined ? "" : (JSON.parse(expected[2]) as string) });
    else if (code !== null) steps.push({ kind: "mailCode", ...(code[1] === undefined ? {} : { subject: unregex(code[1]) }), value: "" });
    else return undefined;
  }
  return steps;
}

export interface FixerOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  config: OmniqaConfig;
  product: Product;
  /** The environment the re-runs use: the dev tier, or a production environment that explores. */
  envName: string;
  environment: Environment;
  project: string;
  budget: Budgeted;
  transcript: Transcript;
  changeSet: ChangeSet;
  /** The files of the change set the impact mapped (their hunks are shown); default: every file with hunks. */
  mappedFiles?: string[];
  /** The knowledge sections the sync rewrote, a few lines each. */
  knowledge: string;
  out: (line: string) => void;
  log: (line: string) => void;
}

export interface FixResult {
  id: string;
  status: "fixed" | "regression" | "needs-human";
  rounds: number;
  /** Model calls of the fix: the fixer's decisions, the re-runs, the reviewer. */
  calls: number;
  /** fixed and regression: the fixer's reasoning (what the change did, and for a fixed test what its steps do about it); needs-human: the reasoning or the reviewer's last feedback. */
  feedback?: string;
  file: string;
}

export interface Fixer {
  /** Decide and rewrite one case whose behaviour changed; `failure` is the run's error line. */
  fix(s: Selected, failure: string): Promise<FixResult>;
  close(): void;
}

interface Draft {
  steps: TestStep[];
  reasoning: string;
  /** A rewrite the step check refused: the reviewer is not asked, the refusal is the feedback. */
  refused?: string;
}

/** The fixer decided the change was not meant, or could not tell. */
class Decided extends Error {
  readonly fix: Fix;
  constructor(fix: Fix) {
    super(fix.reasoning);
    this.fix = fix;
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const secs = (ms: number) => `${Math.round(ms / 100) / 10} s`;
const firstLine = (text: string) => text.split("\n")[0] || "";
/**
 * A test's steps for the fixer, without numbers: a run counts the do and assert steps alone, so a failure's `step 1` is the second
 * line of a list that counts the goto, and the fixer's reasoning, which a person reads under the summary's `Step 1`, said `step 2`.
 */
/** A test's steps as the fixer's model reads them: what each has beside its words (an admin step's arguments, an assert's timeout) with it, so a rewrite keeps it. */
export const listed = (steps: TestStep[]): string[] => steps.map((s) => `- ${s.kind} ${JSON.stringify(s.value)}${s.args === undefined ? "" : ` args ${JSON.stringify(s.args)}`}${s.timeout === undefined ? "" : ` timeout ${s.timeout}`}`);

/** The fixer: the writer role with skills/fix-test.md decides intended, regression or unsure; an intended rewrite is written, re-run with explore allowed and judged by the test reviewer against the case and the change, up to three rounds. */
export async function createFixer(o: FixerOptions): Promise<Fixer> {
  const { cwd, config, product, project, budget, transcript, out, log } = o;
  const skill = await loadSkill("fix-test");
  const reviewSkill = await loadSkill("review-tests");
  const instructions = await readInstructions(cwd);
  const testDir = join(cwd, config.testDir);
  const planFile = planPath(testDir);
  const defaultProject = config.projects[0]?.name ?? project;
  const accounts = Object.keys(product.accounts);
  /** The writer's rule: no account value or env value the config names in a step or a fixme comment. */
  const secrets = [...secretValues(config, o.env), ...productSecrets(product)];
  const hide = redactor(secrets);
  /** The actions an admin step may name, where the project has `.omniqa/admin.ts`. */
  const admin = (await loadAdmin(cwd))?.actions;
  /** The actions, for a prompt about a test that has an admin step. */
  const adminFacts = (steps: TestStep[]): string[] => (admin !== undefined && steps.some((x) => x.kind === "admin") ? [adminLine(admin)] : []);
  /** The project's steps functions: a call of one is a step a rewrite keeps, and the only kind of call it may make. */
  const functions = await loadSteps(testDir);
  /** The steps functions a test calls, as its fixer and the reviewer of the rewrite are shown them. */
  const calledFacts = async (steps: TestStep[]): Promise<string[]> => (await calledSteps(cwd, functions, steps)).map(hide);
  const system = (text: string) => [text.trim(), productSummary(product, config.projects), ...(instructions === undefined ? [] : [`Project instructions (.omniqa/instructions.md):\n${instructions}`])].join("\n\n");
  const mapped = new Set(o.mappedFiles ?? o.changeSet.files.filter((f) => f.patch !== undefined).map((f) => f.path));
  const change = [...changeSetLines(o.changeSet), "Hunks of the mapped files:", changeHunks(o.changeSet, { only: mapped, cap: MAX_HUNKS }), "", "Knowledge sections the sync rewrote:", o.knowledge.trim() || "none"];

  const fixPrompt = async (s: Selected, rel: string, steps: TestStep[], failure: string, feedback?: string, previous?: TestStep[]): Promise<string> => [
    caseFacts(s, o),
    `Steps of the test (${rel}):`,
    ...listed(steps),
    ...(await calledFacts(steps)),
    ...adminFacts(steps),
    `Failure: ${failure}`,
    `Change set: ${change[0]}`,
    ...change.slice(1),
    ...(feedback === undefined ? [] : ["", `Reviewer feedback on your previous rewrite: ${feedback}`]),
    ...(previous === undefined ? [] : ["", "Your previous rewrite:", ...listed(previous)]),
  ].join("\n");

  async function setStatus(id: string, status: CaseStatus): Promise<void> {
    const plan = await readPlan(planFile);
    if (plan === undefined) return;
    for (const c of plan.suites.flatMap((x) => x.cases)) if (c.id === id) c.status = status;
    await writePlan(planFile, plan);
  }

  /** The title's recording keeps only the entries of steps that kept their index and text; the rest is re-recorded on the run. */
  async function pruneSteps(file: string, title: string, steps: TestStep[]): Promise<void> {
    const sidecar = recordingPath(testDir, join(cwd, file));
    let data: Recording;
    try {
      data = JSON.parse(await readFile(sidecar, "utf8")) as Recording;
    } catch {
      return;
    }
    const entries = data[title];
    if (entries === undefined) return;
    const keep = new Set(steps.filter(placed).map((s, j) => stepKey(j, placedWords(s))));
    data[title] = Object.fromEntries(Object.entries(entries).filter(([k]) => keep.has(k)));
    await writeFile(sidecar, `${JSON.stringify(data, null, 2)}\n`);
  }

  return {
    async fix(s, failure) {
      const c = s.case;
      const t0 = Date.now();
      const calls0 = budget.used;
      const rel = c.file ?? "";
      const file = join(cwd, rel);
      const result = (status: FixResult["status"], rounds: number, feedback?: string): FixResult => ({ id: c.id, status, rounds, calls: budget.used - calls0, ...(feedback === undefined ? {} : { feedback }), file: rel });
      const source = await readFile(file, "utf8").catch(() => undefined);
      const found = source === undefined ? undefined : findTest(source, c.id);
      // A block under the id that carries another title is another case's test: not this case's to read, and not to rewrite.
      const taken = otherCase(source, c, rel);
      const original = found === undefined || taken !== undefined ? undefined : parseSteps((source as string).split("\n").slice(found.start, found.end + 1).join("\n"));
      if (original === undefined) {
        const why = taken ?? (rel === "" ? "the case names no test file" : `${rel} holds no block the fixer can read for ${c.id} (hand-written lines)`);
        // A test that is there and is not the fixer's to rewrite (somebody's own lines in it, an API test) needs a human for
        // this failure, and stays a written case: a sync runs the written cases, so one set to needs-human here was left
        // out of every later check, fixed by hand or not.
        const unreadable = taken === undefined && rel !== "" && found !== undefined;
        if (!unreadable) {
          await setStatus(c.id, "needs-human");
          await recordTests(cwd, { needsHuman: 1 });
        }
        out(`  ${c.id}: needs a human: ${why}${unreadable ? "; the case stays written, so the next check runs its test again" : ""}`);
        return result("needs-human", 0, why);
      }
      let round = 0;
      let previous: TestStep[] | undefined;
      let lastFix: Fix | undefined;
      try {
        const reviewed = await withReview<Draft>({
          maxRounds: FIX_ROUNDS,
          transcript,
          label: `fix ${c.id}`,
          create: async (feedback) => {
            round++;
            const fix = await budget.models.complete<Fix>("writer", { system: system(skill), prompt: await fixPrompt(s, rel, original, failure, feedback, previous), schema: FIX_SCHEMA });
            lastFix = fix;
            if (fix.decision !== "intended") throw new Decided(fix);
            let steps: TestStep[];
            try {
              steps = checkSteps(fix.steps, accounts, secrets, product.mailbox !== undefined, admin, functions);
              await writeBlock(c, file, renderE2eTest(c, steps), "e2e");
            } catch (err) {
              out(`  ${c.id} round ${round}: intended — ${firstLine(fix.reasoning)}; rewrite ${firstLine((err as Error).message)}`);
              // The draft is what a case that needs a human is written with: the steps it had, never the refused ones (a
              // step that quotes an account value is refused for being one).
              return { steps: previous ?? original, reasoning: fix.reasoning, refused: firstLine((err as Error).message) };
            }
            await pruneSteps(rel, testTitle(c), steps);
            previous = steps;
            out(`  ${c.id} round ${round}: intended — ${firstLine(fix.reasoning)}; test rewritten (${plural(steps.length, "step")})`);
            return { steps, reasoning: fix.reasoning };
          },
          review: async (d) => {
            if (d.refused !== undefined) return { verdict: "revise", feedback: d.refused, evidence: "" };
            const run = await runCase(cwd, o.env, { ids: [c.id], files: [rel], envName: o.envName, project, explore: true, heal: true, reportName: `omniqa-fix-${c.id}`, log });
            const calls = run.summary?.modelCalls ?? 0;
            budget.charge(calls);
            const failed = run.error ?? run.summary?.failures.find((f) => f.title.endsWith(testTitle(c)))?.error ?? (run.summary !== undefined && run.summary.passed + run.summary.failed === 0 ? `no test ran: the title ${JSON.stringify(testTitle(c))} was not found in ${rel}` : undefined);
            if (failed !== undefined) {
              out(`  ${c.id} round ${round}: re-run failed (${plural(calls, "model call")}): ${failed}`);
              return { verdict: "revise", feedback: `the re-run failed: ${failed}`, evidence: failed };
            }
            const facts = [
              caseFacts(s, o),
              productSummary(product).split("\n")[1] as string,
              ...adminFacts(d.steps),
              `Test (${rel}):`,
              renderE2eTest(c, d.steps),
              "The product change the test was rewritten for:",
              ...change,
              `Fixer's reasoning: ${d.reasoning}`,
              `Re-run on ${o.envName} (${project}): passed in ${secs(run.summary?.durationMs ?? 0)}, ${plural(calls, "model call")}`,
              `Recorded steps (${relative(cwd, recordingPath(testDir, file))}):`,
              ...(await recordedStepLines(testDir, file, c, d.steps, { project, defaultProject }, functions)),
              ...(await calledFacts(d.steps)),
            ].join("\n");
            const verdict = await budget.models.complete<ReviewVerdict>("reviewer", { system: system(reviewSkill), prompt: facts, schema: REVIEW_SCHEMA });
            out(`  ${c.id} round ${round}: re-run passed (${plural(calls, "model call")}); reviewer ${verdict.verdict} — ${firstLine(verdict.feedback || verdict.evidence)}`);
            return verdict;
          },
        });
        if (reviewed.needsHuman) {
          const feedback = hide(reviewed.verdict.feedback || "the reviewer did not approve");
          await writeBlock(c, file, renderE2eTest(c, reviewed.draft.steps, feedback), "e2e");
          await setStatus(c.id, "needs-human");
          await recordTests(cwd, { needsHuman: 1, modelCalls: budget.used - calls0, ms: Date.now() - t0 });
          out(`  ${c.id}: needs a human: ${firstLine(feedback)} (${plural(budget.used - calls0, "model call")})`);
          return result("needs-human", reviewed.rounds, feedback);
        }
        out(`  ${c.id}: fixed ${rel} (${plural(budget.used - calls0, "model call")}, ${secs(Date.now() - t0)})`);
        return result("fixed", reviewed.rounds, reviewed.draft.reasoning);
      } catch (err) {
        if (!(err instanceof Decided)) throw err;
        const fix = err.fix;
        if (fix.decision === "regression") {
          out(`  ${c.id}: regression — ${firstLine(fix.reasoning)} (${plural(budget.used - calls0, "model call")})`);
          return result("regression", round, fix.reasoning);
        }
        await writeBlock(c, file, renderE2eTest(c, original, hide(fix.reasoning)), "e2e");
        await setStatus(c.id, "needs-human");
        await recordTests(cwd, { needsHuman: 1, modelCalls: budget.used - calls0, ms: Date.now() - t0 });
        out(`  ${c.id}: needs a human: ${firstLine(fix.reasoning)} (${plural(budget.used - calls0, "model call")})`);
        return result("needs-human", round, fix.reasoning);
      } finally {
        void lastFix;
      }
    },
    close: () => undefined,
  };
}
