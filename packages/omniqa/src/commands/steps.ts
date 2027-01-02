import { join, relative } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { budgeted, createModels, inCi, loadConfig, loadProduct, planPath, productSecrets, readPlan, recordTests, redactor, secretValues, tierEnvironment, TIERS, type Models } from "@omniqa/core";
import { terminalSinks } from "../progress.ts";
import { shareAll } from "../shared-steps.ts";
import { persistChanges } from "./persist.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa steps [--env <name>] [--persist|--no-persist] [--dry-run]

  The steps tests share, for the tests a project has already: where two or more approved e2e tests of a tier have the
  same two or more steps in a row, word for word, the steps become a steps function in tests/steps/<group>.ts, and each
  test calls it (await agent.steps.<name>();), as omniqa write does for a test it has just written. What the tests
  recorded moves with the steps: no step is planned again. A steps function a test shares a part of is cut to that
  part, and the tests that called it get its other steps back as lines of their own.
  Each changed test is then run once on every device it replays on, with a limit of no model call, on its tier's
  environment (production for the prod tests). Tests that share nothing with each other are proved apart: where one does
  not pass, its function and the tests that call it are put back as they were, and the others are kept.
  The one thing a model is asked is a new function's name: one call of the writer role for each.
  The tests it reads: approved (written in tests/plan.md), every line the writer's own, run in browsers alone, replayed
  with every step recorded. The others stay as they are.

  --env <name>            The environment the tests of its tier are replayed on (default: each tier's first exploring environment)
  --persist, --no-persist Commit the changed tests, steps files and recordings on the branch under test, or open a PR (default: on in CI)
  --dry-run               Say what would be made, each function with its steps and the tests that would call it, and stop:
                          nothing is written, no model is asked and no test is run
`;

const OPTIONS = {
  env: { type: "string" },
  persist: { type: "boolean" },
  "no-persist": { type: "boolean" },
  "dry-run": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A dry run's models: it asks none. */
const NONE: Models = { complete: () => Promise.reject(new Error("a dry run asks no model")) };

/** `omniqa steps` */
export async function steps(args: string[], cwd: string): Promise<number> {
  let values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];
  try {
    values = parseArgs({ args, strict: true, options: OPTIONS }).values;
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  const started = Date.now();
  const env = runEnv(cwd, { heal: false });
  const sinks = terminalSinks("omniqa steps: ");
  try {
    const config = await loadConfig(cwd);
    const product = await loadProduct(cwd, env);
    // A line quotes the words of a step, and a step may say what a test typed.
    const redact = redactor([...secretValues(config, env), ...productSecrets(product)]);
    const lines: string[] = [];
    const out = (line: string): void => {
      lines.push(redact(line));
      sinks.out(redact(line));
    };
    const testDir = join(cwd, config.testDir);
    if ((await readPlan(planPath(testDir))) === undefined) throw new Error(`no plan at ${relative(cwd, planPath(testDir))}; run omniqa plan first`);
    const dry = values["dry-run"] === true;
    const budget = dry ? undefined : budgeted(createModels(config.models, { env }), Number.POSITIVE_INFINITY);
    const did = { files: [] as string[], functions: 0, tests: 0, failed: 0 };
    let production = false;
    // A function's recording is a tier's: each tier's tests are looked at and replayed on their own environment.
    for (const tier of TIERS) {
      const at = tierEnvironment(product, tier, values.env);
      if (at === undefined) continue;
      const one = await shareAll({ cwd, env, config, envName: at.name, environment: at.environment, models: budget?.models ?? NONE, hide: redact, ...(dry ? { dry } : {}), out, log: (line) => sinks.log(redact(line)), progress: (line) => sinks.progress(redact(line)) });
      did.files.push(...one.files);
      did.functions += one.functions;
      did.tests += one.tests;
      did.failed += one.failed;
      production ||= tier === "prod" && one.files.length > 0;
    }
    const calls = budget?.used ?? 0;
    // The name of a new function is a call of the tests' writing, as it is in omniqa write.
    if (calls > 0) await recordTests(cwd, { modelCalls: calls });
    if (did.functions + did.tests + did.failed === 0) out("no two approved tests share two or more steps in a row (the tests that are read: omniqa steps --help)");
    else if (dry) out("dry run: nothing written");
    else out(`steps functions ${did.functions}, tests rewritten ${did.tests}${did.failed === 0 ? "" : `, ${plural(did.failed, "group")} of tests left as ${did.failed === 1 ? "it was" : "they were"}`}; ${plural(calls, "model call")} in ${Math.round((Date.now() - started) / 100) / 10} s`);
    sinks.done();
    const persistOn = values.persist === true || (values["no-persist"] !== true && inCi(env));
    if (!persistOn || did.files.length === 0) return 0;
    // What a run on a production-tier environment changed reaches git through a pull request, as a test written there does.
    return await persistChanges({ cwd, paths: did.files, title: () => `test: ${plural(did.functions, "steps function")} for ${plural(did.tests, "test")}`, body: lines.join("\n"), scheduled: production, env });
  } catch (err) {
    stderr.write(`omniqa steps: ${(err as Error).message.split("\n")[0]}\n`);
    return 1;
  } finally {
    sinks.done();
  }
}
