import { join, relative } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { addCases, CASE_TYPES, caseTier, createModels, deviceMark, loadConfig, loadProduct, openTranscript, planPath, PRIORITIES, PRODUCT_FILE, readPlan, redactor, RUNS_DIR, secretValues, TAG, TIERS, tierOf, transcriptName, USER_ADDED, writeCoverageFile, writePlan, testIds, type CaseAddition, type CaseType, type ModelRequest, type Models, type PlanCase, type Priority, type Role, type Tier, productSecrets } from "@omniqa/core";
import { newCaseDevices } from "../devices.ts";
import { createPlanner } from "../planner.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa plan add "<suite-slug>: <title>" [...] [--type e2e|api] [--tier dev|prod] [--tag @name]... [--device <project>]... [--priority P0|P1|P2] [--note "<text>"]

  Append planned cases to tests/plan.md: ids continue the suite's numbering, the note becomes the precondition, and one
  planner round fills the knowledge sections and routes (a case it cannot anchor keeps "knowledge: user-added"; the
  writer then reads the suite's other cases). A new slug creates the suite. Then: omniqa write --case <ids>.

  --type       e2e (default) or api
  --tier       dev (default) or prod: the one tier the case runs on. A prod case is read-only
  --tag        The case's tag, which is its group, e.g. @auth (where several are given, the first is the group); default:
               the tag every case of its suite carries
  --device     A device the test of an e2e case runs on, by the name of its project in omniqa.config.ts, e.g. mobile (repeat
               for more); default: the devices the plan's e2e cases run on
  --priority   P0, P1 (default) or P2
  --note       Precondition or hint for the writer, e.g. "account free (member); scroll to the footer"
`;

export interface AddResult {
  /** The rows as they stand after the round (anchored or still user-added). */
  added: PlanCase[];
  /** tests/plan.md relative to the project. */
  planFile: string;
  /** The suites the additions created. */
  newSuites: string[];
  /** The ids the planner round anchored. */
  anchored: string[];
  /** The round's model calls. */
  calls: number;
  /** The project has several devices: the lines say the marks each case's test will carry. */
  marks?: boolean;
  /** Why a case kept `user-added`: the planner found nothing, or the round could not run. */
  skipped?: string;
  /** `wrote tests/coverage.md (…)` */
  coverage?: string;
}

/** `"home: A guest sees the footer"` → `{ suite: "home", title: "A guest sees the footer", ...flags }` */
export function parseAddition(spec: string, flags: Omit<CaseAddition, "suite" | "title"> = {}): CaseAddition {
  const m = /^([a-z0-9][a-z0-9-]*)\s*:\s*(.+)$/.exec(spec.trim());
  if (m === null) throw new Error(`expected "<suite-slug>: <title>", not ${JSON.stringify(spec)}`);
  return { suite: m[1] as string, title: (m[2] as string).trim(), ...flags };
}

const firstLine = (s: string) => s.split("\n")[0] || "failed";
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const suiteOf = (c: PlanCase): string => c.id.replace(/-\d+$/, "");

/** `omniqa write --case a,b` */
export const writeCommand = (added: PlanCase[]): string => `omniqa write --case ${added.map((c) => c.id).join(",")}`;

/** Append the cases to tests/plan.md, run one anchoring round (skipped with its reason when the models cannot be reached), write tests/coverage.md. */
export async function addToPlan(cwd: string, env: NodeJS.ProcessEnv, additions: CaseAddition[], o: { log: (line: string) => void }): Promise<AddResult> {
  const config = await loadConfig(cwd);
  const file = planPath(join(cwd, config.testDir));
  const plan = await readPlan(file);
  if (plan === undefined) throw new Error(`no plan at ${relative(cwd, file)}; run omniqa plan first`);
  // A case no test can be written for is refused, as the planner's are (checkPlan): an api case with the kind off, a tier no
  // environment has. (A product.yaml that does not load yet, an account's variable missing, is the anchoring's to say.)
  const tiers = await loadProduct(cwd, env).then((p) => new Set(Object.values(p.environments).map((e) => e.tier)), () => undefined);
  for (const a of additions) {
    if (a.type === "api" && !config.scope.api) throw new Error("an api case needs the kind on: scope: { api: true } in omniqa.config.ts");
    const nowhere = (a.tiers ?? ["dev"]).find((t) => tiers !== undefined && !tiers.has(t));
    if (nowhere !== undefined) throw new Error(`no environment in ${PRODUCT_FILE} has tier ${nowhere}: the case could run nowhere`);
  }
  const projects = config.projects.map((p) => p.name);
  const unknown = additions.flatMap((a) => a.devices ?? []).find((d) => !projects.includes(d));
  if (unknown !== undefined) throw new Error(`--device takes a project of omniqa.config.ts (${projects.join(", ")}), not ${JSON.stringify(unknown)}`);
  const before = new Set(plan.suites.map((s) => s.slug));
  // An e2e case that names no device runs on the ones new cases run on here.
  const devices = await newCaseDevices(cwd, config, plan);
  const { plan: next, added } = addCases(plan, additions.map((a) => ((a.type ?? "e2e") === "e2e" && a.devices === undefined ? { ...a, devices } : a)), await testIds(cwd, join(cwd, config.testDir)));
  await writePlan(file, next);
  const result: AddResult = { added, planFile: relative(cwd, file), newSuites: next.suites.map((s) => s.slug).filter((s) => !before.has(s)), anchored: [], calls: 0, ...(projects.length > 1 ? { marks: true } : {}) };
  try {
    const product = await loadProduct(cwd, env);
    let calls = 0;
    const real = createModels(config.models, { env });
    const models: Models = {
      async complete<T>(role: Role, request: ModelRequest): Promise<T> {
        calls++;
        return real.complete<T>(role, request);
      },
    };
    const accountValues = productSecrets(product);
    const transcript = await openTranscript(join(cwd, RUNS_DIR), transcriptName("plan-add"), { redact: redactor([...secretValues(config, env), ...accountValues]) });
    const planner = await createPlanner({ cwd, env, config, product, models, transcript, log: o.log });
    try {
      result.anchored = await planner.anchor(added.map((c) => c.id));
    } finally {
      planner.close();
      result.calls = calls;
    }
    if (result.anchored.length < added.length) result.skipped = "the planner found nothing to cite";
  } catch (err) {
    result.skipped = firstLine((err as Error).message);
  }
  const after = await readPlan(file);
  if (after !== undefined) result.added = result.added.map((c) => after.suites.flatMap((s) => s.cases).find((x) => x.id === c.id) ?? c);
  try {
    result.coverage = (await writeCoverageFile(cwd)).line;
  } catch (err) {
    o.log(`coverage: ${firstLine((err as Error).message)}`);
  }
  return result;
}

/** What `omniqa plan add` and the coverage page print for a result: the rows added, what was anchored, the coverage file, the write command. */
export function addLines(r: AddResult): string[] {
  const lines = r.added.map((c) => `Plan: added ${c.id} ${JSON.stringify(c.title)} (${c.type}, ${c.priority}, ${[caseTier(c), ...(c.tags ?? []), ...(r.marks === true ? (c.devices ?? []).map(deviceMark) : [])].join(", ")}) to ${r.planFile}${r.newSuites.includes(suiteOf(c)) ? ` (new suite ${suiteOf(c)})` : ""}`);
  for (const c of r.added) {
    if (r.anchored.includes(c.id)) lines.push(`Anchored ${c.id}: ${[...c.knowledge, ...c.routes].join("; ")} (${plural(r.calls, "model call")})`);
    else lines.push(`Not anchored: ${c.id} keeps knowledge ${USER_ADDED} (${r.skipped ?? "no planner round"}${r.calls === 0 ? "" : `; ${plural(r.calls, "model call")}`}); the writer reads the suite's other cases instead`);
  }
  if (r.coverage !== undefined) lines.push(`Coverage: ${r.coverage}`);
  lines.push(`Next: ${writeCommand(r.added)}`);
  return lines;
}

const OPTIONS = { type: { type: "string" }, tier: { type: "string", multiple: true }, tag: { type: "string", multiple: true }, device: { type: "string", multiple: true }, priority: { type: "string" }, note: { type: "string" }, help: { type: "boolean", short: "h" } } as const;

/** `omniqa plan add` */
export async function planAdd(args: string[], cwd: string): Promise<number> {
  let values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: OPTIONS }));
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  try {
    if (positionals.length === 0) throw new Error('expected at least one "<suite-slug>: <title>"');
    if (values.type !== undefined && !CASE_TYPES.includes(values.type as CaseType)) throw new Error(`--type must be ${CASE_TYPES.join(" or ")}`);
    if (values.priority !== undefined && !PRIORITIES.includes(values.priority as Priority)) throw new Error(`--priority must be one of ${PRIORITIES.join(", ")}`);
    for (const t of values.tier ?? []) if (tierOf(t) === undefined) throw new Error(`--tier must be ${TIERS.join(" or ")}`);
    const tiers = [...new Set((values.tier ?? []).map((t) => tierOf(t) as Tier))];
    if (tiers.length > 1) throw new Error("--tier takes one tier, since a case runs on one: run omniqa plan add once with --tier dev and once with --tier prod");
    for (const t of values.tag ?? []) if (!TAG.test(t)) throw new Error(`--tag takes @ and lowercase letters, digits and dashes (@auth), not ${JSON.stringify(t)}`);
    const flags: Omit<CaseAddition, "suite" | "title"> = { ...(values.type === undefined ? {} : { type: values.type as CaseType }), ...(tiers.length === 0 ? {} : { tiers }), ...(values.tag === undefined ? {} : { tags: values.tag }), ...(values.device === undefined ? {} : { devices: [...new Set(values.device)] }), ...(values.priority === undefined ? {} : { priority: values.priority as Priority }), ...(values.note === undefined ? {} : { note: values.note }) };
    const additions = positionals.map((p) => parseAddition(p, flags));
    const result = await addToPlan(cwd, runEnv(cwd, { heal: false }), additions, { log: (line) => stderr.write(`omniqa plan add: ${line}\n`) });
    for (const line of addLines(result)) stdout.write(`${line}\n`);
    return 0;
  } catch (err) {
    stderr.write(`omniqa plan add: ${firstLine((err as Error).message)}\n`);
    return 1;
  }
}
