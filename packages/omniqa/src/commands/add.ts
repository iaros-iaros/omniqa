/**
 * `omniqa add <kind>`: a testing kind turned on in a project omniqa init has finished. It sets the kind's switch, then calls
 * what init's stages call for it, each step only where it is still missing, so a run that stopped is continued by the same
 * command.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { stderr, stdin, stdout } from "node:process";
import { CONFIG_FILES, deviceMark, git, loadConfig, loadProduct, modelFor, planPath, PRODUCT_FILE, readPlan, readState, readVisualPages, recordOnboarding, VISUAL_PAGES_FILE, visualPagesText, writeState, writeWhole, type OmniqaConfig, type Plan, type PlanCase, type PlanState, type Product, type ScopeConfig } from "@omniqa/core";
import { productVars } from "../accounts.ts";
import { askingReader, terminalSinks } from "../progress.ts";
import { lineReader } from "../prompt.ts";
import { bold, dim, key, noteLines, promptLine, questionLines, table, todo, type Question } from "../ui.ts";
import { selectCases } from "../writer.ts";
import { CI_TIERS, GITLAB_CI, groupJobsFile, TEST_WORKFLOW, tierCi, tierWorkflow } from "../jobs.ts";
import { ciFiles, ciTiers, COMPOSE_FILE, COMPOSE_LINE, composeText, DEVICES_HINT, devicesOf, devicesQuestion, ENVIRONMENT_NAME, HOOKS_NOTE, machineZone, mergeGitignore, placeOf, scheduleToDos, secretNamesOf, secretsOf, storedAnswers, visualDockerOf, VISUAL_MODELS, visualModelLine, VISUAL_PAGES_QUESTION, VISUAL_WHERE_HINT, VISUAL_WHERE_QUESTION, visualPagesOf, WEB_PROJECTS, type Answers, type WebDevice } from "./init.ts";
import { approvalStage, missingModelKeys, modelKeyLines, pageByDefault, planStage, stageHeader, type StageOptions } from "./plan.ts";
import { runEnv } from "./test.ts";
import { writeCases } from "./write.ts";
import { startPageCovers } from "../visual.ts";

/** The command that goes on from where a run stopped, as its lines name it. */
const AGAIN = "omniqa add api";

const USAGE = `omniqa add <kind>

  Turns a testing kind on in a project omniqa init has finished, and does what the kind needs: its setting, its cases in
  the plan, its tests, the CI files. Safe to repeat: a run that stopped goes on from where it stopped.

  api        deterministic API tests: an api job in the CI files, one planner round that adds the api cases, your
             approval, then omniqa write --type api
  visual     screenshot tests: .omniqa/visual-pages.yaml with the product's sitemap or the pages you list and the devices
             they are captured on (desktop, mobile or both), and .omniqa/visual/ in .gitignore; the first omniqa test
             visual on a machine takes each page's baseline there
`;

/** The kinds the command takes. */
type Kind = "api" | "visual";

// ponytail: the edit is made on the line omniqa init writes (a scope on one line); any other layout is left to its owner with the line to write.

/** `omniqa.config.ts` with `<kind>: true` in its scope object: the line init wrote, its other keys kept in their order; init's commented line is used only where the file has no live `scope` at all. Undefined where there is no such one-line scope to edit. */
export function withScope(text: string, kind: Kind = "api"): string | undefined {
  const live = /^([ \t]*)scope:[ \t]*\{([^}\n]*)\}/m.exec(text);
  // A live scope in another shape (over several lines, a shorthand, a variable) is its owner's to edit: a second key under it would replace it without a word.
  if (live === null && /^[ \t]*scope\b/m.test(text)) return undefined;
  const m = live ?? /^([ \t]*)\/\/[ \t]*scope:[ \t]*\{([^}\n]*)\}/m.exec(text);
  if (m === null) return undefined;
  const entries = (m[2] as string).split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  const at = entries.findIndex((entry) => new RegExp(`^["']?${kind}["']?\\s*:`).test(entry));
  if (at === -1) entries.push(`${kind}: true`);
  else entries[at] = `${kind}: true`;
  return `${text.slice(0, m.index)}${m[1]}scope: { ${entries.join(", ")} }${text.slice(m.index + m[0].length)}`;
}

/** `omniqa.config.ts` with the project of a web device on: the line init wrote for it, uncommented. Undefined where the file has no such line. */
export function withProject(text: string, device: WebDevice): string | undefined {
  const m = new RegExp(`^([ \\t]*)//[ \\t]*(\\{ name: "${device}"[ ,])`, "m").exec(text);
  return m === null ? undefined : `${text.slice(0, m.index)}${m[1]}${m[2]}${text.slice(m.index + m[0].length)}`;
}

const indent = (line: string): number => line.length - line.trimStart().length;

/**
 * The api job of a CI file as init writes it, from its key to the next job: what is printed for a file that is left. The key
 * is `api` under `jobs:` on GitHub and at the top of a tier's GitLab file. Empty where the file has none.
 */
export function jobOf(content: string): string {
  const lines = content.split("\n");
  const start = lines.findIndex((line) => line === "  api:" || line === "api:");
  if (start === -1) return "";
  let end = start + 1;
  while (end < lines.length && ((lines[end] as string).trim() === "" || indent(lines[end] as string) > indent(lines[start] as string))) end++;
  return lines.slice(start, end).join("\n").trimEnd();
}

const firstLine = (text: string): string => text.split("\n")[0] ?? "";

/** A paragraph, then what is printed under it as it is (a job to paste), then a paragraph more. */
type Note = [text: string, pasted?: string, more?: string];

/** The project's config file, the first of CONFIG_FILES there as loadConfig takes it; undefined in a folder without one. */
const configFile = (cwd: string): string | undefined => CONFIG_FILES.map((name) => join(cwd, name)).find((path) => existsSync(path));

/** What `load` gives, or the line that stops the command with `file` named in it, where core's words (`named`) do not name it already. */
async function loaded<T>(file: string, named: string[], load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (err) {
    const line = firstLine(err instanceof Error ? err.message : String(err));
    throw new Error(named.some((name) => line.startsWith(name)) ? line : `${file}: ${line}`, { cause: err });
  }
}

/**
 * The project's config with a kind on, checked by loading it again: its scope must be `config`'s with the kind on and nothing
 * else of it changed (a line the edit uncommented below a spread would replace the whole scope). The file is put back where
 * the edit did not take. The config as it now loads; throws, with the line to write, where the file could not be edited.
 */
async function setScope(cwd: string, config: OmniqaConfig, kind: Kind = "api"): Promise<OmniqaConfig> {
  const file = configFile(cwd) as string;
  const before = await readFile(file, "utf8");
  const after = withScope(before, kind);
  if (after !== undefined) {
    await writeFile(file, after);
    const now = await loadConfig(cwd).catch(() => undefined);
    const others = (Object.keys(config.scope) as (keyof ScopeConfig)[]).filter((k) => k !== kind);
    if (now !== undefined && now.scope[kind] && others.every((k) => now.scope[k] === config.scope[k])) return now;
    await writeFile(file, before);
  }
  throw new Error(`could not set ${kind} in the scope of ${basename(file)}: write scope: { ${kind}: true } there, then run omniqa add ${kind} again`);
}

const VISUAL_ROLE_NAMES = ["visual", "visualProber", "visualConfirmer"] as const;
/** The visual roles' lines as init writes them, at the indent of the models block's first line. */
const visualRoleLines = (pad: string): string => VISUAL_ROLE_NAMES.map((r) => `${pad}${r}: ${visualModelLine(r).replaceAll("\n      ", `\n${pad}  `).replace(/\n {4}\] \}$/, `\n${pad}] }`)},\n`).join("");

/** Two values written alike. */
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The project's config with the visual roles on their own models, written at the top of its models block and checked by loading it
 * again: each visual role must be init's and every other role as it was. The file is put back where that did not take; false then.
 */
async function setVisualRoles(cwd: string, config: OmniqaConfig): Promise<boolean> {
  const file = configFile(cwd) as string;
  const before = await readFile(file, "utf8");
  const at = /^( *)models: \{\n( *)/m.exec(before);
  if (at === null) return false;
  const start = at.index + at[0].length - (at[2] as string).length;
  await writeFile(file, `${before.slice(0, start)}${visualRoleLines(at[2] as string)}${before.slice(start)}`);
  const now = await loadConfig(cwd).catch(() => undefined);
  if (now !== undefined && VISUAL_ROLE_NAMES.every((r) => now.models[r]?.model === VISUAL_MODELS[r].model && now.models[r]?.baseUrl === "https://openrouter.ai/api/v1") && Object.keys(config.models).every((r) => sameJson(now.models[r as keyof typeof now.models], config.models[r as keyof typeof config.models]))) return true;
  await writeFile(file, before);
  return false;
}

/**
 * The project's config with a web device's project on, checked by loading it again: the project must be there and every other
 * one as it was. The file is put back where that did not take; false then.
 */
async function setProject(cwd: string, config: OmniqaConfig, device: WebDevice): Promise<boolean> {
  const file = configFile(cwd) as string;
  const before = await readFile(file, "utf8");
  const after = withProject(before, device);
  if (after === undefined) return false;
  await writeFile(file, after);
  const now = await loadConfig(cwd).catch(() => undefined);
  if (now !== undefined && now.projects.some((p) => p.name === device) && sameJson(now.projects.filter((p) => p.name !== device), config.projects)) return true;
  await writeFile(file, before);
  return false;
}

/** The tier whose jobs a CI file holds, the GitLab file of what a group's job runs among them; undefined for one that is no tier's (the file that starts them, the deploy's). */
const tierOf = (rel: string): (typeof CI_TIERS)[number] | undefined => CI_TIERS.find((tier) => rel.endsWith(tierWorkflow(tier)) || rel === tierCi(tier) || rel === groupJobsFile(tier));
/** The tier of a GitLab file of what a group's job runs; undefined for any other file. */
const groupsOf = (rel: string): (typeof CI_TIERS)[number] | undefined => CI_TIERS.find((tier) => rel === groupJobsFile(tier));

/**
 * The CI files the api kind changes, each as init writes it for `next`. A file that is OmniQA's own is written again:
 * what init writes for the stored answers, or for them with the environments as they are now (what this command wrote after
 * they changed), with the names init knew or with the accounts' too. A file changed since is asked about, and
 * left where git could not give the changes back; one that holds the api job already is left without a word.
 *
 * The jobs sit in a file per tier, which the main file starts, so the main file decides for a tier's file that is not
 * there: where it starts the file, the file is written; where it is gone (CI moved elsewhere) or left as it is, so is the
 * tier's. The main file is this run's where it does not start a tier's file the kind changes: a project of before the
 * tiers, a tier that came since init. And what is OmniQA's own among these files is written as init writes it now,
 * whatever the kind changes in it: one tier's jobs are not left without a variable the other tier's were given.
 *
 * A row per file written into `rows`; what a file that is left needs, and what a new job reads, into `notes`.
 */
async function ciStep(cwd: string, stored: Answers, current: Answers, next: Answers, o: StageOptions, rows: string[][], notes: Note[]): Promise<void> {
  const place = await placeOf(cwd);
  // The accounts' variables: the plan stage writes them to test-accounts.yaml after init rendered the files, and a job that
  // does not pass them cannot load the product.
  const accounts = productVars(cwd);
  const files = (a: Answers, names = [...new Set([...secretNamesOf(a), ...accounts])]): Record<string, string> => ciFiles(a, place, names);
  // ponytail: a file this command wrote is asked about when the environments or the test accounts' variables changed again before the next run that writes it, since it then equals neither the stored render nor the current one. Recording, as names only, what the last write was rendered with, and counting that render as OmniQA's own too, lifts that.
  const own = [stored, current].flatMap((a) => [files(a), files(a, secretNamesOf(a))]);
  const [after, without, withApi] = [files(next), files({ ...next, api: false }), files({ ...next, api: true })];
  const read = (rel: string): Promise<string | undefined> => readFile(join(cwd, rel), "utf8").catch(() => undefined);
  const rels = Object.keys(after);
  const mainRel = rels.find((rel) => rel.endsWith(TEST_WORKFLOW) || rel === GITLAB_CI);
  /** The api kind changes the file: its job is in it, or would be. */
  const touched = (rel: string): boolean => without[rel] !== withApi[rel];
  /** The main file as this run leaves it: it starts a tier's file where it names the file's path from the repository's root. */
  let main = mainRel === undefined ? undefined : await read(mainRel);
  const starts = (rel: string): boolean => main !== undefined && main.includes(rel.replace(/^(\.\.\/)+/, ""));
  /** The file of what a group's job runs is its tier's file's to lead to: the tier's file, as this run leaves it (it comes first), lists the groups. One of before the groups that its owner kept does not. */
  const led = async (tier: (typeof CI_TIERS)[number]): Promise<boolean> => ((await read(tierCi(tier))) ?? "").includes(" --groups\n");
  /** The secrets a CI file passed before this run: a file written now names only what none of them did. */
  const passed = new Set((await Promise.all(rels.map(read))).flatMap((text) => secretsOf(text ?? "")));
  const write = async (rel: string, disk: string | undefined, content: string): Promise<void> => {
    await mkdir(dirname(join(cwd, rel)), { recursive: true });
    await writeFile(join(cwd, rel), content);
    if (rel === mainRel) main = content;
    const tier = tierOf(rel);
    const what = groupsOf(rel) !== undefined && disk === undefined ? `what the job of a group of the ${tier} tier's e2e tests runs`
      : tier !== undefined && disk === undefined ? `the ${tier} tier's jobs: ${ciTiers(next).tiers.find((t) => t.tier === tier)?.kinds.join(", ")}`
      : jobOf(content) !== "" && jobOf(content) !== jobOf(disk ?? "") ? "an api job"
      : rel === mainRel ? "a job per tier, which starts the tier's file"
      : secretsOf(content).join() !== secretsOf(disk ?? "").join() ? "the secrets its jobs read" : "as omniqa init writes it";
    rows.push([rel, what]);
    // GITHUB_TOKEN is GitHub's own: no user sets it.
    const fresh = secretsOf(content).filter((name) => name !== "GITHUB_TOKEN" && !passed.has(name));
    for (const name of fresh) passed.add(name);
    if (fresh.length > 0) notes.push([`${rel} reads the secret${fresh.length === 1 ? "" : "s"} ${fresh.join(", ")}: Settings → Secrets and variables → Actions`]);
  };
  for (const [rel, content] of Object.entries(after)) {
    const disk = await read(rel);
    if (disk === content) continue;
    // A tier's file that is not there is the main file's to decide: written where the main file starts it, and said under the main file where not.
    if (tierOf(rel) !== undefined && disk === undefined) {
      const groups = groupsOf(rel);
      if (groups === undefined ? starts(rel) : await led(groups)) await write(rel, disk, content);
      continue;
    }
    /** The tier files the kind changes that the main file does not start: their jobs have nowhere to run until it does. */
    const unstarted = rel === mainRel ? rels.filter((t) => tierOf(t) !== undefined && touched(t) && !starts(t)) : [];
    let replace = disk !== undefined && own.some((render) => render[rel] === disk);
    // A file the kind does not change is none of this run's (the job that writes chosen tests). The files of the tests
    // are one set, though: what is OmniQA's own of it follows the rest, since a tier's jobs read the variables the other
    // tier's do, and a tier that came since init is started.
    if (!touched(rel) && unstarted.length === 0) {
      if (replace && (rel === mainRel || tierOf(rel) !== undefined)) await write(rel, disk, content);
      continue;
    }
    const jobs = [content, ...unstarted.map((t) => after[t] as string)].map(jobOf).filter((job) => job !== "");
    // No api job to land: the file stays as it is.
    if (jobs.length === 0) continue;
    let why = "is left as it is";
    // A file its owner deleted, or moved off this CI, is theirs: it is not written back.
    if (disk === undefined) why = "is not there, so it is not written";
    else if (!replace) {
      // The jobs pasted in as they are printed: the file is done.
      if (jobs.every((job) => disk.includes(job))) continue;
      // What git does not hold of the file could not be given back: it is left without the question.
      const status = await git(cwd, ["status", "--porcelain", "--ignored", "--", rel]).catch(() => undefined);
      if (status === undefined || status.startsWith("!!")) why = "is not kept by git, so it is left as it is";
      else if (status !== "") why = "has changes that are not committed, so it is left as it is";
      else {
        for (const out of ["", ...questionLines({ title: `${rel} was changed since OmniQA wrote it.`, choices: [{ key: "1", text: "replace it with OmniQA's file (git keeps yours: git diff shows what to put back)" }, { key: "2", text: "leave it, and print the job to paste" }] })]) o.out(out);
        replace = ((await o.reader.question(promptLine("2"))) ?? "").trim() === "1";
      }
    }
    if (replace) {
      await write(rel, disk, content);
      continue;
    }
    // What the file that is left needs: the api job it does not hold, as OmniQA writes it. A main file names the tier
    // files it does not start, which are then not written, and none of their jobs: a tier has an api job each.
    const gone = unstarted.length === 0 ? "" : ` ${unstarted.join(", ")} ${unstarted.length === 1 ? "is" : "are"} not written${disk === undefined ? " either: nothing would start" : ": that file does not start"} ${unstarted.length === 1 ? "it" : "them"}.`;
    const job = unstarted.length === 0 ? jobOf(content) : "";
    notes.push(job === "" || (disk ?? "").includes(job) ? [`${rel} ${why}.${gone}`] : [`${rel} ${why}.${gone} Its api job, as OmniQA writes it:`, job]);
  }
}

/** `omniqa write --type api` for the api cases still planned; false where none is. Throws with what stopped it. */
async function writeApi(cwd: string, env: NodeJS.ProcessEnv, o: StageOptions): Promise<boolean> {
  const plan = await readPlan(planPath(join(cwd, (await loadConfig(cwd)).testDir)));
  if (plan === undefined || selectCases(plan, { type: "api" }).length === 0) return false;
  o.out("omniqa write --type api");
  const summary = await writeCases(cwd, env, { filter: { type: "api" }, out: (line) => o.out(`  ${line}`), log: o.log, ...(o.progress === undefined ? {} : { progress: o.progress }) });
  if (summary.stopped !== undefined) throw new Error(`the writing stopped: ${summary.stopped}; run ${AGAIN} again, or omniqa write --type api --budget N for the rest`);
  const failed = summary.results.filter((result) => result.status === "failed").length;
  if (failed > 0) throw new Error(`${plural(failed, "case")} failed: the lines above say why; fix it and run ${AGAIN} again`);
  return true;
}

/** What the planner is told on its one round: the sentence of accounts added later, for a kind. */
const API_FEEDBACK = "API tests were added to the scope: plan the api cases the endpoint map allows, and keep every case of the plan as it is";

/** A plan's cases by id, each with its suite's slug: what the round is compared on. */
type Cases = Map<string, PlanCase & { suite: string }>;
const casesOf = (plan: Plan | undefined): Cases => new Map((plan?.suites ?? []).flatMap((suite) => suite.cases.map((c) => [c.id, { ...c, suite: suite.slug }] as const)));

/** What a case says besides its id, status and title: a round that changes any of it changes what the user approved. */
const OTHER_FIELDS = ["type", "priority", "tiers", "mutating", "preconditions", "knowledge", "routes", "suite"] as const;

/**
 * The case of `now` that is the one `old` was: the same id and the same title. write_plan carries a case's id by its title, so
 * a retitled case comes back as a new one, and a new case may take the number of a planned one the round dropped.
 */
function sameCase(now: Cases, old: PlanCase): (PlanCase & { suite: string }) | undefined {
  const c = now.get(old.id);
  return c?.title === old.title ? c : undefined;
}

/** A phrase for each case that was there (`was`) and that the round changed: gone, its status, its other fields. */
function caseChanges(was: Cases, now: Cases): string[] {
  const changes: string[] = [];
  for (const [id, old] of was) {
    const c = sameCase(now, old);
    if (c === undefined) {
      changes.push(`${id} is gone`);
      continue;
    }
    const other = OTHER_FIELDS.filter((field) => JSON.stringify(c[field]) !== JSON.stringify(old[field]));
    const parts = [
      ...(c.status === old.status ? [] : [`was ${old.status}, is now ${c.status}`]),
      ...(other.length === 0 ? [] : [`changed its ${other.join(", ")}`]),
    ];
    if (parts.length > 0) changes.push(`${id} ${parts.join(" and ")}`);
  }
  return changes;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The plan's recorded state replaced by `plan`, as it is given (its updatedAt included); none where it is undefined. */
async function putPlanState(cwd: string, plan: PlanState | undefined): Promise<void> {
  const state = await readState(cwd);
  if (plan === undefined) delete state.plan;
  else state.plan = plan;
  await writeState(cwd, state);
}

/** A plan file from its first suite on: what a round is judged by, the header it rewrites (its date) left out. */
const bodyOf = (text: string): string => text.slice(Math.max(0, text.indexOf("\n## ")));

/**
 * The API tests' steps, each where it is still missing: one planner round on top of the plan as it stands where the plan has
 * no api case, the approval where the plan is not approved, then omniqa write --type api. Whether anything ran and whether the
 * plan was left a draft, or the exit code the command ends with where the round of feedback typed at the approval failed (its
 * line says so). Throws with the line that stops it.
 */
async function apiSteps(cwd: string, env: NodeJS.ProcessEnv, testDir: string, o: StageOptions): Promise<{ exit: 1 } | { ran: boolean; draft?: true }> {
  const planFile = planPath(join(cwd, testDir));
  const apiCases = async (): Promise<number> => ((await readPlan(planFile))?.suites ?? []).flatMap((suite) => suite.cases).filter((c) => c.type === "api").length;
  const before = await readPlan(planFile);
  if (before === undefined) throw new Error("no plan at tests/plan.md; run omniqa plan");
  // A round records the accounts the plan was made with, and this command asks for api cases alone: the list stays as it was,
  // so an account added since is still owed the cases it allows (omniqa init plans them). A state with no list is taken to be
  // made with the accounts the project has, so what the round records stands there.
  const accounts = (await readState(cwd)).plan?.accounts;
  const keepAccounts = async (): Promise<void> => {
    const state = (await readState(cwd)).plan;
    if (accounts !== undefined && state !== undefined && JSON.stringify(state.accounts) !== JSON.stringify(accounts)) await putPlanState(cwd, { ...state, accounts });
  };
  let planned = false;
  // ponytail: a product whose endpoint map allows no api case gets a planner round on every omniqa add api, since nothing records that the kind was planned with none; recording, with the plan's state, that the round for the kind was made lifts that.
  if ((await apiCases()) === 0) {
    const missing = await missingModelKeys(cwd, env);
    if (missing.length > 0) {
      // The plan stage's lines for a missing key, what goes into .env and where a key is made; the command stops, it does not wait.
      for (const line of modelKeyLines(missing, false)) o.out(line);
      throw new Error(`the planner's round needs ${missing.map((k) => k.name).join(", ")} in .env (the writer and reviewer models); set ${missing.length === 1 ? "it" : "them"} and run ${AGAIN} again`);
    }
    // write_plan writes tests/plan.md before the reviewer is asked, and the round records the plan's state only at its end: the
    // earlier review and its approval are taken back first, so that a run stopped in between is asked again, and its approval
    // shows a draft no reviewer saw as not reviewed.
    // ponytail: a run killed during the round (Ctrl-C: the catch below never runs) leaves the planner's draft with no record of the plan before it, so the next run's approval cannot say what the round changed; and one killed before write_plan has lost the approval of a plan that did not change, so the next run asks again. Keeping the earlier plan's text beside the state until the round ends lifts both.
    const text = await readFile(planFile, "utf8");
    const kept = (await readState(cwd)).plan;
    const approvedAt = kept?.approvedAt;
    if (kept !== undefined) {
      const { approvedAt: _approval, verdict: _verdict, evidence: _evidence, feedback: _feedback, rounds: _rounds, needsHuman: _needsHuman, ...unreviewed } = kept;
      await putPlanState(cwd, unreviewed);
    }
    // The round stands under the plan stage's header, as the approval after it stands under its own.
    for (const line of stageHeader("plan")) o.out(line);
    try {
      // From the approval stage, as a round of feedback typed there: no groundwork, and the planner revises the plan on disk
      // (from the review stage the plan on disk would go to the reviewer as it is, and the planner would not be asked).
      await planStage(cwd, env, "approval", { ...o, feedback: API_FEEDBACK, ownFeedback: true });
    } catch (err) {
      // A failed round leaves the project as it was, the plan file and its state, approval included: the next run asks the
      // planner again. Written beside the file and moved over it, as writePlan does: a Ctrl-C pressed right after a failure
      // would otherwise leave the plan cut short.
      await writeWhole(planFile, text);
      await putPlanState(cwd, kept);
      if (isFault(err)) throw err;
      throw new Error(`the planner's round failed: ${firstLine((err as Error).message)}; ${AGAIN} tries again`, { cause: err });
    }
    planned = true;
    await keepAccounts();
    // What the round did, said before the approval: the feedback asks the planner to keep every case, and nothing else checks it.
    const was = casesOf(before);
    const now = casesOf(await readPlan(planFile));
    const api = [...now.values()].filter((c) => c.type === "api").length;
    const added = [...now.values()].filter((c) => c.type !== "api" && was.get(c.id)?.title !== c.title).map((c) => c.id);
    const changes = caseChanges(was, now);
    if (api === 0) {
      const why = (await readState(cwd)).plan?.leftOut ?? [];
      o.out(`omniqa add: the planner planned no api case${why.length === 0 ? "" : `: ${why.join("; ")}`}`);
    }
    const what = [...(api === 0 ? [] : [plural(api, "api case")]), ...(added.length === 0 ? [] : [`${plural(added.length, "other case")} (${added.join(", ")})`])];
    if (what.length > 0 || changes.length > 0) {
      const plannedWhat = what.length === 0 ? "" : `planned ${what.join(" and ")}`;
      const and = plannedWhat === "" ? "" : added.length > 0 ? ", and " : " and ";
      o.out(`omniqa add: the round ${plannedWhat}${changes.length === 0 ? "; every other case is as it was" : `${and}changed ${changes.length} of the cases that were there: ${changes.join("; ")}`}`);
    }
    // A plan whose body the round left byte for byte is the plan the user approved: the file is put back whole, header
    // included, and so is their approval; nothing is asked. A renamed suite or a reordered case is a change to approve.
    if (bodyOf(await readFile(planFile, "utf8")) === bodyOf(text)) {
      await writeWhole(planFile, text);
      const state = (await readState(cwd)).plan;
      if (state !== undefined && approvedAt !== undefined) await putPlanState(cwd, { ...state, approvedAt });
    }
  }
  const unapproved = (await readState(cwd)).plan?.approvedAt === undefined;
  if (unapproved) {
    // The round has just printed the plan: the stage does not print it again.
    const outcome = await approvalStage(cwd, env, o, planned);
    // Feedback typed at the approval is one more round, which records the accounts again.
    await keepAccounts();
    if (outcome === "missing") throw new Error("no plan at tests/plan.md; run omniqa plan");
    if (outcome === "failed") return { exit: 1 };
    if (outcome === "draft") {
      // What the next run does: a plan with api cases is asked about again, one without them goes back to the planner.
      o.out((await apiCases()) > 0 ? `${AGAIN} asks for the approval again, then writes the api cases.` : `${AGAIN} asks the planner again.`);
      // Without a round the run changed nothing here: no To do for it.
      return { ran: planned, draft: true };
    }
  }
  return { ran: (await writeApi(cwd, env, o)) || planned || unapproved };
}

/** The command waits for omniqa init: what it edits is what its stages wrote. */
async function finished(cwd: string): Promise<void> {
  const stage = (await readState(cwd)).onboarding?.stage;
  if (stage !== "done") throw new Error(`this project's setup is not finished (${stage === undefined ? "omniqa init has not run here" : `stage ${stage}`}): run omniqa init`);
}

/** What a run changed, a row a file, then what there is to know. */
function showChanged(rows: string[][], notes: Note[], o: StageOptions): void {
  if (rows.length > 0) for (const line of ["", `  ${bold("Changed")}`, ...table(rows, { paint: [key, dim] })]) o.out(line);
  for (const [text, pasted, more] of notes) {
    for (const line of ["", ...noteLines(text)]) o.out(line);
    if (pasted !== undefined) o.out(pasted);
    if (more !== undefined) for (const line of noteLines(more)) o.out(line);
  }
}

/** Only a file that changed is left to commit. */
const toDo = (o: StageOptions): void => {
  for (const line of ["", `  ${bold("To do")}`, ...table([["1", "commit and push what changed (git status shows it)"]], { paint: [todo] }), ""]) o.out(line);
};

/** The project's environments as a CI file is rendered for them: as they are now, where every name is one a job can take. */
function environmentsNow(product: Product, stored: Answers, notes: Note[]): Answers {
  // The files are rendered for the project's environments as they are now, not the ones init was answered with. A loaded
  // url may hold a resolved credential, so these stay in memory: ciFiles writes environment names, never their urls (a
  // url only says whether a runner can reach it), and state.json keeps the environments init stored.
  const environments = Object.entries(product.environments).map(([name, e]) => ({ name, url: e.url, tier: e.tier, explore: e.explore, mutations: e.mutations }));
  // The loader takes any key, and a name init would not take (a space, a colon) would split a job's command or break its YAML.
  const named = environments.every((e) => ENVIRONMENT_NAME.test(e.name));
  if (!named) notes.push(["An environment of .omniqa/product.yaml has a name a CI job cannot take (letters, digits, ., _ and - only), so the CI files are written for the environments omniqa init was answered with."]);
  return named ? { ...stored, environments } : stored;
}

/** What `omniqa add api` does; 0 when it is done or nothing was left to do (a plan left a draft too), 1 where the approval's round of feedback failed (its line says so). Throws with the line that stops it. */
async function addApi(cwd: string, o: StageOptions): Promise<number> {
  await finished(cwd);
  const env = runEnv(cwd, { heal: false });
  const configName = basename(configFile(cwd) ?? "omniqa.config.ts");
  let config = await loaded(configName, ["omniqa.config"], () => loadConfig(cwd));
  const product = await loaded(PRODUCT_FILE, ["product.yaml", "test-accounts.yaml"], () => loadProduct(cwd, env));
  const rows: string[][] = [];
  const notes: Note[] = [];

  // 1. the setting: a file the command cannot edit stops it before any file is written
  if (!config.scope.api) {
    config = await setScope(cwd, config);
    rows.push([configName, "scope: api: true"]);
  }

  // 2. the answers init stored, as the project now is, and the CI files it renders from them
  const stored = storedAnswers((await readState(cwd)).onboarding?.answers);
  // The answers live in .omniqa/state.json, which git keeps: a run that records them has changed a file to commit.
  let recorded = false;
  if (stored === undefined) {
    notes.push(["This project keeps no answers of omniqa init, so its CI files are left as they are: an api job runs omniqa test <tier> api --pass-with-no-tests beside the tier's e2e job, and needs no token to push (docs/reference.md describes the jobs omniqa init writes)."]);
  } else {
    const current = environmentsNow(product, stored, notes);
    await ciStep(cwd, stored, current, { ...current, api: true }, o, rows, notes);
    // Recorded after the CI files: a file is OmniQA's own where it is what the stored answers render, so they say the
    // kind the files were last written or asked about in.
    if (!stored.api) {
      await recordOnboarding(cwd, "done", { ...stored, api: true } as unknown as Record<string, unknown>);
      recorded = true;
    }
  }

  showChanged(rows, notes, o);

  // 3. the planner's round on top of the plan as it stands, the approval, the tests
  const api = await apiSteps(cwd, env, config.testDir, o);
  if ("exit" in api) return api.exit;
  const changed = rows.length > 0 || recorded || api.ran;

  if (!changed && notes.length === 0) {
    // A plan left a draft: its own lines said what was done and what is left.
    if (!("draft" in api)) o.out("omniqa add: nothing to do: api is set up");
    return 0;
  }
  // Only a file that changed is left to commit: notes alone end the command.
  if (changed) toDo(o);
  return 0;
}

/**
 * What `omniqa add visual` does: the setting, the pages file where it is missing (the sitemap, or a list that starts with the
 * start page; the devices the pages are captured on, each one's project turned on in the config), .omniqa/visual/ in .gitignore, the note on what the product's own code closes; 0 when it is done or there was
 * nothing to do. Throws with the line that stops it.
 */
async function addVisual(cwd: string, o: StageOptions): Promise<number> {
  await finished(cwd);
  const configName = basename(configFile(cwd) ?? "omniqa.config.ts");
  const config = await loaded(configName, ["omniqa.config"], () => loadConfig(cwd));
  const rows: string[][] = [];
  if (!config.scope.visual) {
    await setScope(cwd, config, "visual");
    rows.push([configName, "scope: visual: true"]);
  }
  // The visual roles on their own models, as init writes them, where the config names none of them; a file it cannot edit gets them pasted.
  let paste: string | undefined;
  if (VISUAL_ROLE_NAMES.every((r) => config.models[r] === undefined)) {
    if (await setVisualRoles(cwd, await loadConfig(cwd))) rows.push([configName, "models: visual, visualProber and visualConfirmer on their own models, on OpenRouter"]);
    else paste = visualRoleLines("    ");
  }
  let pages: { sitemap: boolean; devices: WebDevice[] } | undefined;
  // A device whose project the config lacks and init's line of it is gone: its line is a To do.
  const unset: WebDevice[] = [];
  if (!existsSync(join(cwd, VISUAL_PAGES_FILE))) {
    // Ended input takes the default, as Enter does.
    const asked = async <T>(question: Question, parse: (answer: string) => T | undefined, hint: string): Promise<T> => {
      for (const line of ["", ...questionLines(question)]) o.out(line);
      for (;;) {
        const answer = await o.reader.question(promptLine("1"));
        const parsed = parse(answer === undefined || answer.trim() === "" ? "1" : answer);
        if (parsed !== undefined) return parsed;
        o.out(`  ${hint}`);
      }
    };
    pages = { ...(await asked(VISUAL_PAGES_QUESTION, visualPagesOf, "please answer 1 for the sitemap or 2 for a list")), devices: await asked(devicesQuestion("visual"), devicesOf, DEVICES_HINT) };
    await mkdir(join(cwd, ".omniqa"), { recursive: true });
    await writeFile(join(cwd, VISUAL_PAGES_FILE), visualPagesText({ ...pages, timezone: machineZone() }));
    rows.push([VISUAL_PAGES_FILE.split("\\").join("/"), pages.sitemap ? "every page of the product's /sitemap.xml" : "the pages you list, the start page to begin with"]);
    // The project of a device the config does not have: init's own line of it, turned on.
    for (const device of pages.devices) {
      const now = await loadConfig(cwd);
      if (now.projects.some((p) => p.name === device)) continue;
      if (await setProject(cwd, now, device)) rows.push([configName, `projects: ${device} on, for the visual tests' pages; an e2e test runs on it once it carries ${deviceMark(device)} (the plan's page turns it on for a case)`]);
      else unset.push(device);
    }
  }
  if ((await mergeGitignore(cwd)).includes(".omniqa/visual/")) rows.push([".gitignore", ".omniqa/visual/: the baselines and runs stay on the machine that takes them"]);
  const stored = storedAnswers((await readState(cwd)).onboarding?.answers);
  const record = stored !== undefined && stored.visual === undefined;
  if (rows.length === 0 && !record) {
    o.out("omniqa add: nothing to do: visual is set up");
    return 0;
  }
  // Where they run: this machine's steps, or Docker's with its compose file where an older init wrote none.
  for (const line of ["", ...questionLines(VISUAL_WHERE_QUESTION)]) o.out(line);
  let docker: boolean | undefined;
  for (;;) {
    const answer = await o.reader.question(promptLine("1"));
    // Ended input takes the default, as Enter does.
    docker = visualDockerOf(answer === undefined || answer.trim() === "" ? "1" : answer);
    if (docker !== undefined) break;
    o.out(`  ${VISUAL_WHERE_HINT}`);
  }
  if (docker && !existsSync(join(cwd, COMPOSE_FILE))) {
    const name = (await loadProduct(cwd, runEnv(cwd, { heal: false })).catch(() => undefined))?.name ?? basename(cwd);
    await mkdir(join(cwd, ".omniqa", "serve"), { recursive: true });
    await writeFile(join(cwd, COMPOSE_FILE), composeText({ name, webhooks: config.changelog !== undefined }));
    rows.push([COMPOSE_FILE, COMPOSE_LINE]);
  }
  // The answers init stored say visual too, so omniqa init --force asks with it on; they live in .omniqa/state.json, a file to commit.
  if (record) {
    await recordOnboarding(cwd, "done", { ...stored, visual: { ...(pages ?? { sitemap: (await readVisualPages(cwd))?.sitemap !== false }), docker } } as unknown as Record<string, unknown>);
    if (rows.length === 0) rows.push([".omniqa/state.json", "the answers of omniqa init: visual tests on"]);
  }
  // At a terminal, the start page as a visual run opens it: what still covers it is a To do. Not in tests, whose made-up urls would
  // wait on the network.
  let covers: string[] = [];
  if (o.terminal === true && stdout.isTTY === true) {
    o.progress?.("looking at the start page as a visual run opens it");
    covers = await startPageCovers(cwd, runEnv(cwd, { heal: false }));
    o.done?.();
  }
  const notes: Note[] = [[HOOKS_NOTE]];
  if (paste !== undefined) notes.push([`${configName} could not be edited there; the visual tests' models, as omniqa init writes them:`, paste.trimEnd()]);
  showChanged(rows, notes, o);
  // The key of each visual role's model, as the config now names it (the pasted lines name OpenRouter's), where .env lacks it.
  const env = runEnv(cwd, { heal: false });
  const final = await loadConfig(cwd);
  const keys = [...new Set(VISUAL_ROLE_NAMES.map((r) => (paste === undefined ? modelFor(final.models, r).apiKeyEnv : "OPENROUTER_API_KEY")))].filter((k) => (env[k] ?? "") === "");
  const todos = [
    ...unset.map((device) => `add ${WEB_PROJECTS[device]} to projects: in ${configName}: the ${device === "mobile" ? "phone" : "desktop browser window"} the visual tests' pages are captured on`),
    ...(pages?.sitemap === false ? ["list the pages visual tests capture under pages: in .omniqa/visual-pages.yaml"] : []),
    ...(paste === undefined ? [] : [`paste the visual roles above into models: in ${configName}`]),
    ...keys.map((k) => `add ${k}=<your key> to .env: the visual tests' models${k === "OPENROUTER_API_KEY" ? "; a key is made at openrouter.ai/keys" : ""}`),
    ...covers,
    ...(docker ? [] : ["omniqa test visual   # the first run on this machine takes each page's baseline; omniqa visual report shows a run"]),
    ...(await scheduleToDos(cwd, final.notify.webhookEnv, docker)),
    "commit and push what changed (git status shows it)",
  ];
  for (const line of ["", `  ${bold("To do")}`, ...table(todos.map((text, i) => [String(i + 1), text]), { paint: [todo] }), ""]) o.out(line);
  return 0;
}

/**
 * A fault of the program, thrown on to cli.ts, which prints its stack as it does for every command. Anything else is a line for
 * the user: core's own errors (a product.yaml, a config, a plan that does not read, a provider's refusal) are subclasses of Error.
 */
export const isFault = (err: unknown): boolean => !(err instanceof Error) || err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError;

/** `omniqa add <kind>` */
export async function add(args: string[], cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    return 0;
  }
  if (args.length === 0) {
    stdout.write(USAGE);
    return 1;
  }
  const unknown = args.find((word) => word !== "api" && word !== "visual");
  if (unknown !== undefined) {
    stderr.write(`omniqa add: unknown kind ${JSON.stringify(unknown)}: api and visual are the kinds it takes\n`);
    return 1;
  }
  const sinks = terminalSinks("omniqa add: ");
  const reader = askingReader(lineReader(), sinks);
  try {
    const o: StageOptions = { reader, out: sinks.out, log: sinks.log, progress: sinks.progress, done: sinks.done, command: "add", page: pageByDefault(), terminal: stdin.isTTY === true };
    // One kind at a time, in the order given; a kind that fails stops the rest.
    for (const kind of new Set(args)) {
      const code = kind === "visual" ? await addVisual(cwd, o) : await addApi(cwd, o);
      if (code !== 0) return code;
    }
    return 0;
  } catch (err) {
    if (isFault(err)) throw err;
    stderr.write(`omniqa add: ${firstLine((err as Error).message)}\n`);
    return 1;
  } finally {
    sinks.done();
    reader.close();
  }
}
