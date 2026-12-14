import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { createModels, inCi, INDEX_FILE, KNOWLEDGE_DIR, loadConfig, openIndex, originOf, parseProduct, parseTicket, planTests, PRODUCT_FILE, pruneRecording, readProduct, recordingPath, selectEnvironment, writeSuite, type GeneratedTest, type GenerateFrom } from "@omniqa/core";
import { persistChanges } from "./persist.ts";
import { hasKnowledge, indexProject } from "./reindex.ts";
import { runSuite } from "../runner.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa generate (--from-crawl | --from-ticket <file.md> | "<scenario>") [options]

  omniqa write writes the plan's cases (tests/plan.md) through the writer and reviewer loop; generate stays for a quick
  smoke suite from the crawl, a markdown ticket file or a sentence: it writes agent.do / agent.assert tests under the
  test directory, runs each once on the selected environment so its recording exists, keeps the tests that passed and
  reports the rest.

  --from-crawl            a smoke suite from .omniqa/knowledge/crawl: every route loads, forms submit, one flow per feature
  --from-ticket <file>    one test per acceptance criterion of a markdown ticket (title, description, criteria)
  "<scenario>"            one or two tests for a plain-English scenario
  --env <name>            product.yaml environment (default: the first with explore on, dev tier first, else the first)
  --allow-explore <name>  run on an environment whose explore flag is off; logged
  --project <name>        run the first run on this project (repeatable; default: every project)
  --max-tests <n>         cap for the crawl suite's model-proposed tests (default 12)
  --force                 overwrite generated files that already exist
  --persist, --no-persist commit the new tests and recordings on the branch under test, or open a PR (default: on in CI)
  --scheduled             persist through a pull request, as a scheduled run would
`;

const OPTIONS = {
  "from-crawl": { type: "boolean" },
  "from-ticket": { type: "string" },
  env: { type: "string" },
  "allow-explore": { type: "string" },
  project: { type: "string", multiple: true },
  "max-tests": { type: "string" },
  force: { type: "boolean" },
  persist: { type: "boolean" },
  "no-persist": { type: "boolean" },
  scheduled: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

interface Annotation {
  type: string;
  description?: string;
}
interface Result {
  /** The attempt's time in ms, and which attempt it was (0 the first): the runner's report has both. */
  duration?: number;
  retry?: number;
  status: string;
  error?: { message?: string };
  /** This attempt's annotations. */
  annotations?: Annotation[];
}
/** One test of a spec on one project; `annotations` are the last attempt's, `status` its outcome (expected, unexpected, flaky, skipped). */
export interface ReportTest {
  projectName?: string;
  status?: string;
  results?: Result[];
  annotations?: Annotation[];
}
interface Spec {
  title: string;
  file: string;
  ok: boolean;
  tests?: ReportTest[];
}
export interface Suite {
  specs?: Spec[];
  suites?: Suite[];
}

const firstLine = (text: string): string =>
  // oxlint-disable-next-line no-control-regex -- node:assert colours its diffs on a TTY
  text.replace(/\x1b\[[\d;]*m/g, "").split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "failed";

/** The specs the JSON report marks as not ok: `<file>\n<title>` → the first line of the first error. */
export function failedSpecs(report: Suite): Map<string, string> {
  const failed = new Map<string, string>();
  const visit = (suite: Suite) => {
    for (const spec of suite.specs ?? []) {
      if (spec.ok) continue;
      const results = (spec.tests ?? []).flatMap((t) => t.results ?? []);
      const error = results.find((r) => r.error?.message !== undefined)?.error?.message ?? results.map((r) => r.status).join(", ");
      failed.set(`${spec.file}\n${spec.title}`, firstLine(error));
    }
    for (const child of suite.suites ?? []) visit(child);
  };
  visit(report);
  return failed;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export async function generate(args: string[], cwd: string): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args, strict: true, allowPositionals: true, options: OPTIONS });
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  const inputs = [values["from-crawl"] === true, values["from-ticket"] !== undefined, positionals.length > 0].filter(Boolean).length;
  if (inputs !== 1) {
    stderr.write(`omniqa generate: give one of --from-crawl, --from-ticket <file> or a "<scenario>"\n\n${USAGE}`);
    return 1;
  }
  const env = runEnv(cwd, { env: values.env, heal: false, allowExplore: values["allow-explore"] });
  let testDir: string;
  let envName: string;
  let from: GenerateFrom;
  let tests: GeneratedTest[];
  try {
    const config = await loadConfig(cwd);
    const names = config.projects.map((p) => p.name);
    for (const name of values.project ?? []) if (!names.includes(name)) throw new Error(`--project ${JSON.stringify(name)} is not a configured project (${names.join(", ")})`);
    testDir = join(cwd, config.testDir);
    if (!existsSync(join(cwd, PRODUCT_FILE))) throw new Error(`no ${PRODUCT_FILE}; run omniqa init`);
    const productText = readProduct(cwd);
    const { name, environment } = selectEnvironment(parseProduct(productText, env), values.env);
    envName = name;
    if (values["allow-explore"] !== undefined) stderr.write(`omniqa generate: exploration enabled on ${JSON.stringify(values["allow-explore"])} for this run (--allow-explore)\n`);
    if (!environment.explore && values["allow-explore"] !== name) {
      throw new Error(`exploration is off for environment ${JSON.stringify(name)}; generated tests run once there to record. Run with --allow-explore ${name} to do it anyway.`);
    }
    if (values["from-crawl"] === true) {
      const crawlDir = join(cwd, KNOWLEDGE_DIR, "crawl");
      if (!existsSync(crawlDir)) throw new Error(`no crawl at ${relative(cwd, crawlDir)}; run omniqa crawl first`);
      from = { crawlDir };
    } else if (values["from-ticket"] !== undefined) {
      const file = resolve(cwd, values["from-ticket"]);
      const text = await readFile(file, "utf8").catch((err: Error) => {
        throw new Error(`cannot read ${values["from-ticket"]}: ${err.message}`);
      });
      from = { ticket: parseTicket(text, basename(file).replace(/\.md$/i, "")) };
    } else {
      from = { scenario: positionals.join(" ") };
    }
    const maxTests = values["max-tests"] === undefined ? undefined : Number(values["max-tests"]);
    if (maxTests !== undefined && (!Number.isInteger(maxTests) || maxTests < 1)) throw new Error("--max-tests must be a positive integer");
    let index: ReturnType<typeof openIndex> | undefined;
    if (hasKnowledge(cwd)) {
      await indexProject(cwd);
      index = openIndex(join(cwd, INDEX_FILE));
    }
    try {
      tests = await planTests({ from, models: createModels(config.models, { env }), search: index?.search, product: productText, maxTests });
    } finally {
      index?.close();
    }
  } catch (err) {
    stderr.write(`omniqa generate: ${(err as Error).message}\n`);
    return 1;
  }
  if (tests.length === 0) {
    stderr.write("omniqa generate: the writer proposed no tests\n");
    return 1;
  }
  const fileOf = (t: GeneratedTest) => join(testDir, `${t.file}.e2e.ts`);
  if (values.force !== true) {
    const clashes = [...new Set(tests.map(fileOf))].filter((f) => existsSync(f));
    if (clashes.length > 0) {
      stderr.write(`omniqa generate: ${clashes.map((f) => relative(cwd, f)).join(", ")} already exist${clashes.length === 1 ? "s" : ""}; re-run with --force to overwrite\n`);
      return 1;
    }
  }
  const origin = originOf(from);
  const now = new Date();
  const written = await writeSuite(testDir, tests, origin, now);

  // One run, no retries: a test that cannot pass on its first run is kept out of the suite rather than committed red.
  const report = join(cwd, "test-results", "omniqa-generate.json");
  await rm(report, { force: true });
  const code = await runSuite(["--retries=0", "--reporter=line,json", "--pass-with-no-tests", ...(values.project ?? []).map((p) => `--project=${p}`), ...written.map((f) => relative(cwd, f))], cwd, { ...env, OMNIQA_JSON_OUTPUT_FILE: report });
  let failed: Map<string, string>;
  try {
    failed = failedSpecs(JSON.parse(await readFile(report, "utf8")) as Suite);
  } catch (err) {
    stderr.write(`omniqa generate: the first run left no report (omniqa test exited ${code}): ${(err as Error).message}\n`);
    return 1;
  }
  // The report names files relative to the test directory.
  const key = (t: GeneratedTest) => `${relative(testDir, fileOf(t))}\n${t.title}`;
  const kept = tests.filter((t) => !failed.has(key(t)));
  const dropped = tests.filter((t) => failed.has(key(t)));
  const keptFiles = await writeSuite(testDir, kept, origin, now);
  for (const file of written) if (!keptFiles.includes(file)) await rm(file, { force: true });
  for (const t of dropped) await pruneRecording(recordingPath(testDir, fileOf(t)), t.title);

  const lines = [
    `generated ${plural(tests.length, "test")} in ${plural(written.length, "file")} on ${envName}${values.project === undefined ? "" : ` (${values.project.join(", ")})`}; ${kept.length} kept, ${dropped.length} dropped${dropped.length === 0 ? "" : ":"}`,
    ...dropped.map((t) => `  - ${t.file}: ${t.title} — ${failed.get(key(t))}`),
    ...keptFiles.map((f) => `  ${relative(cwd, f)} (${plural(kept.filter((t) => fileOf(t) === f).length, "test")})`),
  ];
  stdout.write(`${lines.join("\n")}\n`);
  if (kept.length === 0) return 1;
  const persistOn = values.persist === true || (values["no-persist"] !== true && inCi(env));
  if (!persistOn) return 0;
  return persistChanges({
    cwd,
    paths: [...keptFiles, ...keptFiles.map((f) => recordingPath(testDir, f))],
    title: () => `test: generate ${origin}`,
    body: lines.join("\n"),
    scheduled: values.scheduled === true,
    env,
  });
}
