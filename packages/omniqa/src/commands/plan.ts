import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { stderr, stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import { ACCOUNTS_FILE, addAccounts, MAILBOX_FILE, mailboxShape, changelogGitEnv, createModels, docSources, git, ingest, ingestDocs, ingestTests, knowledgeCommit, reachRepos, testsGitEnv, KNOWLEDGE_DIR, knowledgeStamp, loadConfig, loadProduct, modelFor, openTranscript, planPath, PRODUCT_FILE, readAccounts, readPlan, readState, recordKnowledge, recordOnboarding, recordPlan, redactor, renderPlanSummary, resolveEnvironmentUrl, RUNS_DIR, secretValues, stampMaps, summarizePlan, transcriptName, withReview, writeCoverageFile, type AccountEntry, type ModelRequest, type Models, type OnboardingStage, type Plan, type PlanCase, type PlanState, type Product, type Reviewed, type ReviewVerdict, type Role, type TestsResult, type Transcript, type MailService, productSecrets } from "@omniqa/core";
import { contextOptionsFor, crawlSite, launchBrowser, signsIn, type BrowserLike } from "@omniqa/web";
import { accountEntries, accountsOwed, addedLine, findAccounts, productVars, type FoundAccount } from "../accounts.ts";
import { ADMIN_FILE } from "../admin.ts";
import { portAdmin } from "../admin-port.ts";
import { readSuite, suiteAccounts, suiteAdmin, suiteMailbox, type SuiteMailbox } from "../team-tests.ts";
import { SECRETS_PAGE } from "../jobs.ts";
import { createPlanner, OutOfSteps } from "../planner.ts";
import { pageRenderer, SAVE_IT } from "../knowledge.ts";
import { selectCases, writingEnvironment } from "../writer.ts";
import { lineReader, type LineReader } from "../prompt.ts";
import { envNames, runDoctor } from "./doctor.ts";
import { passVars } from "./init.ts";
import { planAdd } from "./plan-add.ts";
import { askOnPage, planReview, reviewPlan } from "./plan-review.ts";
import { writeBudget, writeCases } from "./write.ts";
import { buildKnowledge, failedPast, gatherHosts, KEPT, type BuildReport } from "./knowledge.ts";
import { indexProject } from "./reindex.ts";
import { runEnv } from "./test.ts";
import { askingReader, terminalSinks } from "../progress.ts";
import { bad, bold, dim, good, key, promptLine, questionLines, section, table, todo, width, wrap } from "../ui.ts";

const USAGE = `omniqa plan [--feedback "<text>"] [--approve] | omniqa plan review [--port <n>] [--static] [--timeout <minutes>] | omniqa plan add "<suite-slug>: <title>"

  The planning stages of omniqa init on an existing project: groundwork (a 15-page guest crawl of every
  environment, the dev tier first, unless one exists, so the product has to be running there; it
  follows links and sends nothing; the repository maps, the team's tests read whole once a commit, the
  documentation headings, the index), on a project with no test account the accounts the team's tests sign
  in with and a look for one in the repositories and the documents (each one is added to
  .omniqa/test-accounts.yaml when you say yes), then the planner (the
  writer role with skills/test-plan.md) and the plan reviewer (the reviewer role with skills/review-plan.md) for up to
  three rounds, your approval of tests/plan.md (on a page in your browser at a terminal; OMNIQA_NO_OPEN=1 or piped input ask
  in the terminal instead), and the keys gate (omniqa doctor, the .env lines still needed).

  --feedback <text>   One planner round with this feedback on the plan on disk instead of a fresh plan
  --approve           Approve without asking (no page, no question)

  omniqa plan review opens the plan as a page in your browser to uncheck what should not be covered (omniqa plan review --help).
  omniqa plan add appends a planned case to a suite (a new slug creates it) and anchors it in one planner round (omniqa plan add --help).
`;

/** The groundwork crawl is shallow on purpose: enough routes to plan from, before the knowledge base is built. */
export const GROUNDWORK_PAGES = 15;
export const GROUNDWORK_DEPTH = 2;

export interface Groundwork {
  /** Pages in the crawl directories, crawled now or kept from before. */
  pages: number;
  /** The environments crawled in this run. */
  crawled: string[];
  /** The environments whose earlier crawl was kept. */
  kept: string[];
  /** The environments that answer and give a guest no page (a 401, another site to sign in on, the crawl's own lists), each with why and what would get it crawled: no crawl of them as a guest, and the plan is made from what else is known. */
  guestless: { name: string; why: string; hint: string }[];
  repos: { name: string; files: number; status: "written" | "unchanged" }[];
  /** The repositories of the tests the team already has (test_repos), each listed in knowledge/tests/<name>.md, with what a read of it whole found. */
  tests: { name: string; files: number; tests: number; read?: string }[];
  /** Each documentation source, with why it was not read where it was not (a sign-in page, no text, an error). */
  docs: { name: string; files: number; written: number; unchanged: number; unread?: string }[];
  files: number;
  chunks: number;
}

const isRemote = (s: string): boolean => /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(s);
const pageCount = async (outDir: string): Promise<number> => (await readdir(outDir).catch(() => [])).filter((n) => n.endsWith(".md") && n !== "index.md" && n !== "changed-pages.md").length;

/**
 * Cheap facts before planning: a guest crawl of every environment (the dev tier first; kept when one exists), the repo maps, the
 * documentation (the docs: entries and each repository's own README.md and docs/), the index. A plan made without a crawl knows no page
 * and no form, only what the repository says. The crawl follows links and nothing else: no form is sent here, whatever mutations says,
 * and no model acts, so explore (may a model plan a step there) has no say in it.
 */
export async function groundwork(cwd: string, env: NodeJS.ProcessEnv, log: (line: string) => void, readTests?: (tests: TestsResult) => Promise<string>): Promise<Groundwork> {
  const product = await loadProduct(cwd, env);
  const knowledgeDir = join(cwd, KNOWLEDGE_DIR);
  const config = await loadConfig(cwd);
  const gitEnv = changelogGitEnv(config, env, product);
  // A repository to clone that its server refuses stops the stage now, not after the crawls.
  await reachRepos(cwd, product, env, { ...(gitEnv === undefined ? {} : { gitEnv }), tokenEnv: config.changelog?.tokenEnv });
  const result: Groundwork = { pages: 0, crawled: [], kept: [], guestless: [], repos: [], tests: [], docs: [], files: 0, chunks: 0 };
  const all = Object.entries(product.environments);
  // The dev tier first: its first environment owns crawl/ where there is one.
  const devs = [...all.filter(([, e]) => e.tier === "dev"), ...all.filter(([, e]) => e.tier === "prod")];
  let browser: BrowserLike | undefined;
  try {
    for (const [i, [name, environment]] of devs.entries()) {
      // ponytail: the first crawled environment owns crawl/ (what status and generate read); further ones get crawl/<name>/, which list_routes names by environment. An environment that has an account's name would share its folder with the knowledge build's walk as that account: name them apart if that bites.
      const outDir = i === 0 ? join(knowledgeDir, "crawl") : join(knowledgeDir, "crawl", name);
      if (existsSync(join(outDir, "index.md"))) {
        const kept = await pageCount(outDir);
        log(`crawl of ${name} exists at ${relative(cwd, outDir)} (${kept} pages); kept`);
        result.pages += kept;
        result.kept.push(name);
        continue;
      }
      browser ??= await launchBrowser();
      const baseUrl = resolveEnvironmentUrl(environment, env.OMNIQA_BRANCH ? { branch: env.OMNIQA_BRANCH } : {});
      const page = await browser.newPage(contextOptionsFor(environment, baseUrl));
      try {
        // The environment's cookies and storage are the visitor's here as in the knowledge build: a site that lets one in by a cookie is walked.
        const r = await crawlSite(page, { baseUrl, outDir, maxPages: GROUNDWORK_PAGES, maxDepth: GROUNDWORK_DEPTH, exclude: product.crawl.exclude, deny: environment.deny, seeds: product.crawl.seeds, seed: environment, log: (l) => log(`crawl ${name}: ${l}`) });
        if (r.unreachable !== undefined) {
          // Nothing answers there, or the product answers that it is broken (a 5xx): a plan made now is made without the
          // product. The stage stops here instead, at stage plan, for the next run.
          if (r.cause === "no-answer" || (r.cause === "status" && (r.status ?? 0) >= 500)) throw new Error(`environment ${name} at ${baseUrl} did not load (is the product running there?): ${r.unreachable}`);
          // The product answers, and gives a guest no page (a 401, another site to sign in on): nothing to crawl as a guest, and
          // nothing that says it is down. The plan is made from what else is known. What would get it crawled depends on
          // what kept the guest out: the lists' own entry, a url that is not there, or a way in (an account walks it in the
          // knowledge build, where the product has one that signs in).
          const walked = Object.values(product.accounts).some(signsIn);
          const hint = r.cause === "excluded" ? `take that entry out of ${PRODUCT_FILE}` : r.status === 404 ? `check the environment's url in ${PRODUCT_FILE}` : walked ? "omniqa knowledge build walks it as each test account" : `an account in ${ACCOUNTS_FILE}, or the environment's cookies: in ${PRODUCT_FILE}, lets a crawl in`;
          result.guestless.push({ name, why: r.unreachable, hint });
          continue;
        }
        log(`crawled ${r.pages} pages of ${baseUrl} as ${r.as}`);
        const hosts = await gatherHosts(cwd, baseUrl, [r]);
        if (hosts !== undefined) log(hosts);
        result.pages += r.pages;
        result.crawled.push(name);
        if (i === 0) await recordKnowledge(cwd, { lastCrawl: new Date().toISOString(), pages: r.pages });
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser?.close();
  }
  for (const source of product.repos ?? []) {
    const r = await ingest({ source: isRemote(source) ? source : resolve(cwd, source), knowledgeDir, ...(gitEnv === undefined ? {} : { gitEnv }), tokenEnv: config.changelog?.tokenEnv, log: (l) => log(`ingest: ${l}`) });
    log(`ingested ${r.name}: ${relative(cwd, r.file)} (${r.status}, ${r.files} files)`);
    result.repos.push({ name: r.name, files: r.files, status: r.status });
  }
  for (const source of product.test_repos ?? []) {
    const testsEnv = testsGitEnv(source, env, gitEnv);
    const t = await ingestTests({ source: isRemote(source) ? source : resolve(cwd, source), knowledgeDir, ...(testsEnv === undefined ? {} : { gitEnv: testsEnv }), log: (l) => log(`tests: ${l}`) });
    log(`read the tests of ${t.name}: ${relative(cwd, t.file)} (${t.tests} tests in ${t.files} files)`);
    const read = await readTests?.(t);
    result.tests.push({ name: t.name, files: t.files, tests: t.tests, ...(read === undefined ? {} : { read }) });
  }
  if (result.repos.length > 0) {
    await stampMaps(knowledgeDir);
    const known = (await readState(cwd)).knowledge?.repos ?? [];
    await recordKnowledge(cwd, { lastIngest: new Date().toISOString(), repos: [...new Set([...known, ...result.repos.map((r) => r.name)])].toSorted() });
  }
  const pages = pageRenderer();
  try {
    for (const source of await docSources(cwd, product)) {
      try {
        const d = await ingestDocs({ ...source, knowledgeDir, stamp: knowledgeStamp(await knowledgeCommit(knowledgeDir), new Date()), render: pages.render });
        if (d.unread !== undefined) {
          log(`docs ${d.name}: ${d.unread}; not read`);
          result.docs.push({ name: d.name, files: 0, written: 0, unchanged: 0, unread: d.unread });
          continue;
        }
        log(`docs ${d.name}: ${d.files} files (${d.written} written, ${d.unchanged} unchanged) → ${relative(cwd, d.dir)}/`);
        for (const note of d.notes) log(`docs ${d.name}: ${note}`);
        result.docs.push({ name: d.name, files: d.files, written: d.written, unchanged: d.unchanged });
      } catch (err) {
        const why = (err as Error).message.split("\n")[0] ?? "";
        log(`docs ${source.label}: ${why}; skipped`);
        result.docs.push({ name: source.label, files: 0, written: 0, unchanged: 0, unread: why });
      }
    }
  } finally {
    await pages.close();
  }
  const index = await indexProject(cwd);
  result.files = index.files;
  result.chunks = index.chunks;
  // A guest was given no page, and nothing else is known of the product: a plan would be made of nothing, by a model paid for it.
  const kept = result.guestless[0];
  if (kept !== undefined && index.chunks === 0) throw new Error(`nothing to plan from: ${kept.name} gives a guest no page (${kept.why}), and ${PRODUCT_FILE} names no repository and no documentation. Give the crawl a way in (an account in ${ACCOUNTS_FILE}, or the environment's cookies:), or name a repository or a document, then run omniqa plan again`);
  log(`indexed ${index.chunks} chunks from ${index.files} files`);
  return result;
}

/** The page a key of a provider is made on, by the host of its API; a provider behind another url has none here. */
const KEY_PAGES: Record<string, string | undefined> = { "api.anthropic.com": "platform.claude.com/settings/keys", "openrouter.ai": "openrouter.ai/keys", "api.openai.com": "platform.openai.com/api-keys" };

interface MissingKey {
  name: string;
  /** Whose key goes there, as the placeholder of the line in .env. */
  value: string;
  /** Where that key is made, for a provider whose page is known. */
  page?: string;
}

/** The env vars the writer and reviewer models need that are not set, each with whose key goes there. */
export async function missingModelKeys(cwd: string, env: NodeJS.ProcessEnv): Promise<MissingKey[]> {
  const config = await loadConfig(cwd);
  const keys = new Map<string, MissingKey>();
  for (const m of [modelFor(config.models, "writer"), modelFor(config.models, "reviewer")]) {
    const page = KEY_PAGES[m.provider === "anthropic" ? "api.anthropic.com" : (URL.parse(m.baseUrl ?? "")?.hostname ?? "")];
    keys.set(m.apiKeyEnv, page === undefined ? { name: m.apiKeyEnv, value: `your key for ${m.baseUrl}` } : { name: m.apiKeyEnv, value: "your key", page });
  }
  return [...keys.values()].filter(({ name }) => env[name] === undefined || env[name] === "");
}

/**
 * The question the plan stage asks while a model key is missing: where a key is made, where that is known, and the line that
 * goes into .env. A command that stops there instead of waiting for the key (`waits` false) does not say to press Enter.
 */
export function modelKeyLines(missing: MissingKey[], waits = true): string[] {
  const pages = [...new Set(missing.flatMap((k) => (k.page === undefined ? [] : [k.page])))];
  const help = `${pages.length === 0 ? "Add" : `Make a key at ${pages.join(" and ")} and add`} ${missing.length === 1 ? "this line" : "these lines"} to .env (cp .env.example .env makes one).${waits ? " Then press Enter; Ctrl-D stops here." : ""}`;
  return ["", ...questionLines({ title: "Model key", help }), ...missing.map((k) => `    ${key(`${k.name}=<${k.value}>`)}`)];
}

/** The env var names the project needs that are not set: model keys, account fields, git-host tokens, device runner tokens. */
export async function missingEnvNames(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const config = await loadConfig(cwd);
  const names = [...envNames(config).keys()];
  names.push(...productVars(cwd));
  // Persistence skips a directory that is not a repository, so its tokens cannot matter there (the doctor says the same).
  const inRepo = (await git(cwd, ["rev-parse", "--is-inside-work-tree"]).catch(() => "false")) === "true";
  if (inRepo) for (const [host, options] of Object.entries(config.gitHosts)) names.push((options as { tokenEnv?: string } | null)?.tokenEnv ?? `${host.toUpperCase()}_TOKEN`);
  for (const runner of Object.values(config.devices)) if (runner.runner === "remote" || runner.runner === "cloud") names.push(runner.tokenEnv ?? "AGENT_DEVICE_DAEMON_AUTH_TOKEN");
  return [...new Set(names)].filter((n) => env[n] === undefined || env[n] === "");
}

/**
 * The plan stages run before the keys gate, so an account's env var may not exist yet; product.yaml still has to load.
 * ponytail: unset account vars read as empty strings here (the groundwork crawl is a guest crawl and the planner sees field
 * names only); a `tolerant` option on loadProduct if a third caller needs this.
 */
async function tolerantEnv(cwd: string, env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const out = { ...env };
  for (const name of productVars(cwd)) out[name] ??= "";
  return out;
}

export interface StageOptions {
  reader: LineReader;
  /** Lines for the user (stdout). */
  out: (line: string) => void;
  /** Lines that stay (stderr): a warning. */
  log: (line: string) => void;
  /** Progress lines, which may overwrite each other (a terminal's status line); default: log. */
  progress?: (line: string) => void;
  /** Clears the status line once the work it names is done. */
  done?: () => void;
  feedback?: string;
  /** The feedback is the command's own sentence, not something its user typed. */
  ownFeedback?: boolean;
  approve?: boolean;
  /** Names the command in messages: init, plan or add. */
  command?: "init" | "plan" | "add";
  /** The round revises the plan in place (the plan review page's feedback): the onboarding stage and the user's approval are kept. */
  inPlace?: boolean;
  /** The approval on the review page in the browser: a person at a terminal (stdin a TTY, OMNIQA_NO_OPEN unset); the terminal question otherwise. */
  page?: boolean;
  /** Default: open the page with the platform opener. */
  open?: boolean;
  /** How long the page waits for an answer (default 30 minutes). */
  timeoutMs?: number;
  /** A person is at the terminal (stdin is a TTY): where no test account is found, the stage waits for Enter while they may add accounts to the file. Piped or closed input is asked nothing. */
  terminal?: boolean;
}

const STAGES = { plan: "Plan", approval: "Approval", keys: "Keys", knowledge: "Knowledge", tests: "Tests" } as const;

/** The header every stage starts under: a blank line, `Stage 3/5  Keys` with what runs there, a rule. */
export function stageHeader(stage: keyof typeof STAGES, note?: string): string[] {
  const names = Object.keys(STAGES);
  return section(STAGES[stage], { step: `Stage ${names.indexOf(stage) + 1}/${names.length}`, ...(note === undefined ? {} : { note }) });
}

/** A block under a stage's header: a blank line, its title and what explains it, wrapped under itself. */
const heading = (title: string, note = ""): string[] => ["", ...table([note === "" ? [title] : [title, note]], { indent: 2, paint: [bold, dim] })];

const say = (o: Pick<StageOptions, "out">, lines: string[]): void => {
  for (const line of lines) o.out(line);
};

/** What a project with no test account gets, said wherever a plan is made for one, with what would allow more: the `none` row of the accounts' block. */
const GUEST_ONLY = `No signed-in page is tested, and what changes or deletes something is done as a guest only. Add accounts to ${ACCOUNTS_FILE} any time, then run omniqa init.`;

/** The accounts offered at most, a question each: those the read of the team's tests found first, then the documents'. */
const MAX_OFFERED = 10;

/**
 * Where no test account is known, before the planner: the accounts a read of the team's tests found (who signs in as their
 * file writes it, the password by the variable the suite reads it from, the environments the account exists on), then a look
 * through what the groundwork indexed, one question per account. Yes writes it to test-accounts.yaml: a password or a code as
 * the name of a variable (its value is pasted into .env by the user: none passes through here). The end of piped input is a no.
 * Where none is added, a person at a terminal may add accounts to the file before Enter. Nothing here stops the stage: an
 * account can be added any time.
 */
/** `unread`: the team's suites the groundwork did not read whole, which the line that finds no account names apart. */
async function lookForAccounts(cwd: string, o: StageOptions, models: Models, transcript: Transcript, product: Product, unread: string[]): Promise<void> {
  const team = (await suiteAccounts(cwd, product)).filter((a, i, all) => all.findIndex((b) => b.name === a.name) === i).slice(0, MAX_OFFERED);
  let found: FoundAccount[] | undefined;
  if (team.length < MAX_OFFERED) {
    try {
      found = await findAccounts({ cwd, models, transcript });
    } catch (err) {
      // A model that does not answer here is the planner's to report, in the next call: the look proposes nothing.
      o.log(`the look for test accounts failed: ${firstLine((err as Error).message)}`);
    }
  }
  const yes = async (question: string): Promise<boolean> => !/^n/i.test(((await o.reader.question(`${promptLine()}${question} [Y/n] `)) ?? "n").trim());
  const wanted: AccountEntry[] = [];
  for (const a of team) {
    const said = [a.usedFor, a.changedBy].filter((s) => s !== "").join("; ");
    const only = a.environments.length === 0 ? "" : `, on ${a.environments.join(", ")} only`;
    if (await yes(`${a.name} (${a.repo} › ${a.file})${said === "" ? "" : `: ${said}`}. Add it${only}?`)) {
      wanted.push({ name: a.name, values: a.values, fields: a.variables, ...(a.environments.length === 0 ? {} : { environments: a.environments }), note: ["role member", ...(said === "" ? [] : [said]), `values: ${a.repo} › ${a.file}`].join("; ") });
    }
  }
  const docs = (found ?? []).filter((a) => !team.some((b) => b.name === a.name)).slice(0, MAX_OFFERED - team.length);
  const fromDocs: FoundAccount[] = [];
  for (const account of docs) if (await yes(`Found a test account in ${account.where}. Add it as ${JSON.stringify(account.name)}, role member?`)) fromDocs.push(account);
  wanted.push(...accountEntries(fromDocs));
  if (wanted.length > 0) return void (await addAccounts(cwd, wanted));
  if (team.length === 0 && found?.length === 0) {
    const looked = (product.test_repos ?? []).length > 0 && unread.length === 0 ? ", the team's tests" : "";
    const apart = unread.length === 0 ? "" : `; ${unread.join(", ")} ${unread.length === 1 ? "was" : "were"} not read whole (the tests row above says why)`;
    say(o, wrap(`No test account found in the repository${looked} or the documents${apart}.`, width() - 4).map((line) => `    ${line}`));
  }
  if (o.terminal !== true) return;
  say(o, wrap(`Add accounts to ${ACCOUNTS_FILE} now and press Enter, or press Enter to go on as a guest only.`, width() - 4).map((line) => `    ${line}`));
  await o.reader.question(promptLine());
}

/** .env.example names `names`: a line at its end for each it lacks. */
async function nameVars(cwd: string, names: string[]): Promise<void> {
  const file = join(cwd, ".env.example");
  const text = await readFile(file, "utf8").catch(() => undefined);
  if (text === undefined) return;
  const missing = [...new Set(names)].filter((name) => !new RegExp(`^${name}=`, "m").test(text));
  if (missing.length > 0) await writeFile(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${missing.map((name) => `${name}=\n`).join("")}`);
}

/** .env.example names the variables of the file's accounts. */
const nameAccountVars = async (cwd: string): Promise<void> => nameVars(cwd, Object.values(await readAccounts(cwd)).flatMap((fields) => Object.values(fields)));

/** A text wrapped under a block's heading. */
const indented = (text: string): string[] => wrap(text, width() - 4).map((line) => `    ${line}`);
/** A value in product.yaml: a variable as it is, anything else quoted. */
const yamlValue = (v: string): string => (v.startsWith("$") ? v : JSON.stringify(v));

/** A step of what is left to do, behind its number. */
const step = (n: number, text: string): string[] => table([[String(n), text]], { paint: [dim, todo] });

/** `A, B and C`. */
const listed = (names: string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * The services OmniQA reads letters on, by the name their own pages give them: the keys of a line in product.yaml with the
 * part of the read each one is written from, and the parts there is no line without, as a sentence names each.
 */
const OFFERED: Record<Exclude<MailService, "custom">, { name: string; keys: [string, keyof SuiteMailbox][]; needs: [keyof SuiteMailbox, string][] }> = {
  mailpit: { name: "Mailpit", keys: [["url", "url"], ["user", "user"], ["password", "password"]], needs: [["url", "address of its API"], ["domain", "domain of their addresses"]] },
  mailhog: { name: "MailHog", keys: [["url", "url"], ["user", "user"], ["password", "password"]], needs: [["url", "address of its API"], ["domain", "domain of their addresses"]] },
  mailosaur: { name: "Mailosaur", keys: [["server", "id"], ["key", "password"]], needs: [["id", "server id"], ["password", "API key"]] },
  mailtrap: { name: "Mailtrap", keys: [["inbox", "id"], ["token", "password"]], needs: [["id", "inbox id"], ["password", "API token"], ["domain", "domain of their addresses"]] },
};

/**
 * Where product.yaml has no mailbox and a read of the team's tests found the service they read letters on: for one OmniQA
 * reads, one question, and yes writes the mailbox into product.yaml as names of variables, the names into .env.example, and
 * the steps that give them values (none passes through here). A box the read found too little of is said, and so is a
 * service OmniQA has no reader of, with the steps that read it through .omniqa/mailbox.ts. The end of piped input is a no.
 * Returns whether product.yaml changed.
 */
async function offerMailbox(cwd: string, o: StageOptions, product: Product): Promise<boolean> {
  if (product.mailbox !== undefined || o.approve === true) return false;
  const read = await suiteMailbox(cwd, product);
  if (read === undefined) return false;
  say(o, heading("Mailbox"));
  const address = (domain: string): string => `${read.start === undefined ? "" : `${read.start}_`}omniqa_{random}@${domain}`;
  const service = (Object.keys(OFFERED) as (keyof typeof OFFERED)[]).find((s) => read.service.toLowerCase().includes(s));
  if (service === undefined) {
    const steps = [`write ${MAILBOX_FILE}, which reads a test's letters (docs/reference.md#a-mailbox)`, `add mailbox: { service: custom, address: ${JSON.stringify(address(read.domain ?? "<domain>"))} } to ${PRODUCT_FILE}`];
    say(o, [...indented(`Your team's tests read mail through ${read.service} (${read.repo} › ${read.file}), which OmniQA has no reader of. To plan the flows a letter proves:`), ...steps.flatMap((text, i) => step(i + 1, text))]);
    return false;
  }
  const { name, keys, needs } = OFFERED[service];
  // Mailosaur's addresses are at its server's own domain.
  const found: SuiteMailbox & { repo: string } = service === "mailosaur" && read.domain === undefined && read.id !== undefined ? { ...read, domain: `${read.id}.mailosaur.net` } : read;
  const missing = needs.filter(([part]) => found[part] === undefined).map(([, what]) => what);
  if (missing.length > 0) {
    say(o, indented(`Your team's tests read mail through ${name} (${found.repo} › ${found.file}), and the read found no ${listed(missing)}: to plan the flows a letter proves, add the mailbox to ${PRODUCT_FILE} (${mailboxShape(service)}).`));
    return false;
  }
  // A user goes with a password: one without the other is left out.
  const auth = found.user !== undefined && found.password !== undefined;
  const written = keys.filter(([k, part]) => found[part] !== undefined && (auth || (k !== "user" && k !== "password")));
  const line = `mailbox: { service: ${service}, ${written.map(([k, part]) => `${k}: ${yamlValue(found[part] as string)}`).join(", ")}, address: ${JSON.stringify(address(found.domain as string))} }`;
  const names = [...new Set([...written.map(([, part]) => found[part] as string), found.domain as string].flatMap((v) => [...v.matchAll(/\$([A-Z_][A-Z0-9_]*)/g)].map((m) => m[1] as string)))];
  const answer = await o.reader.question(`${promptLine()}Your team's tests read mail through ${name} (${names.length > 0 ? names.join(", ") : (found.url ?? `${found.repo} › ${found.file}`)}): use the same mailbox? [Y/n] `);
  if (/^n/i.test((answer ?? "n").trim())) return false;
  const file = join(cwd, PRODUCT_FILE);
  const text = await readFile(file, "utf8");
  await writeFile(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`);
  await nameVars(cwd, names);
  const ci = (await readState(cwd)).onboarding?.answers?.ci;
  // The password, the key or the token: masked where the CI host can. On GitHub the names go into the workflows, and their
  // secrets are said with them (workflowLines).
  const masked = written.some(([, part]) => part === "password") ? `, ${(found.password as string).slice(1)} masked` : "";
  const steps = [
    ...(names.length === 0 ? [] : [`copy the values of ${listed(names)} from the .env of ${found.repo} into .env`]),
    ...(names.length === 0 || ci !== "gitlab" ? [] : [`add them under ${SECRETS_PAGE.gitlab}${masked}`]),
  ];
  say(o, [...table([[PRODUCT_FILE, line]], { paint: [key] }), ...steps.flatMap((todoText, i) => step(i + 1, todoText))]);
  return true;
}

/**
 * Where the project has no .omniqa/admin.ts and a read of the team's tests found the helper they act as the product's admin
 * with: one question, and yes has a model port that helper to the file. The file is a draft: its row, the functions it
 * leaves out, and what is left to do, a step each. A port that ends without a draft is said in a line, and the plan is made
 * without the file. `suites` holds the folder each suite was read from, by its name. The end of piped input is a no.
 */
async function offerAdmin(cwd: string, o: StageOptions, product: Product, suites: Map<string, string>, port: (tests: { name: string; dir: string }, file: string) => ReturnType<typeof portAdmin>, redact: (text: string) => string): Promise<void> {
  if (o.approve === true || existsSync(join(cwd, ADMIN_FILE))) return;
  const found = await suiteAdmin(cwd, product);
  const dir = found === undefined ? undefined : suites.get(found.repo);
  if (found === undefined || dir === undefined) return;
  say(o, heading("Admin"));
  const from = `${found.repo} › ${found.file}`;
  const answer = await o.reader.question(`${promptLine()}Your team's tests act as the product's admin through ${from}: write ${ADMIN_FILE} from it? [Y/n] `);
  if (/^n/i.test((answer ?? "n").trim())) return;
  const r = await port({ name: found.repo, dir }, found.file).catch((err: Error) => {
    o.log(`the port of ${from} failed: ${firstLine(err.message)}`);
    return { calls: 0, ported: undefined, why: "the model failed" };
  });
  if (r.ported === undefined) return void say(o, indented(`${ADMIN_FILE} was not written: ${redact(r.why ?? "the model wrote none")}. To plan the flows an admin starts, write it by hand (docs/reference.md#admin-actions).`));
  const { text, account, actions, notPorted } = r.ported;
  await writeFile(join(cwd, ADMIN_FILE), text);
  // What a model wrote is its owner's to read before a test runs it; the account its actions sign in as is the project's to have.
  const steps = [`read ${ADMIN_FILE} before a test runs it: a model drafted it from ${from}`, ...(product.accounts[account] === undefined ? [`add the account ${account} to ${ACCOUNTS_FILE}: the actions sign in as it`] : [])];
  say(o, [
    ...table([[ADMIN_FILE, `${plural(actions.length, "action")}, as ${account}: ${listed(actions)} (${plural(r.calls, "model call")})`], ...notPorted.map((n) => ["not ported", redact(`${n.name}: ${n.why}`)])], { paint: [key] }),
    ...steps.flatMap((todoText, i) => step(i + 1, todoText)),
  ]);
}

/**
 * What the plan stage says of the GitHub workflows that lacked a variable the product reads: a row for each one it wrote
 * again, then what is left to do, a step each: the secrets where GitHub keeps them, and for a workflow that is its
 * owner's the lines to paste.
 */
function workflowLines(files: Awaited<ReturnType<typeof passVars>>): string[] {
  if (files.length === 0) return [];
  const names = [...new Set(files.flatMap((f) => f.names))];
  const left = files.filter((f) => !f.written);
  return [
    ...heading("Workflows"),
    ...table(files.filter((f) => f.written).map((f) => [f.rel, `passes ${listed(f.names)} to its jobs`]), { paint: [key] }),
    ...step(1, `add the secret${names.length === 1 ? "" : "s"} ${listed(names)} under ${SECRETS_PAGE.github}, ${names.length === 1 ? "" : "each "}with the value it has in .env`),
    ...left.flatMap((f, i) => [...step(i + 2, `add to ${f.rel}, under env: in each of its jobs (the file was changed since OmniQA wrote it, so it is left as it is):`), ...f.names.map((name) => `          ${name}: \${{ secrets.${name} }}`)]),
  ];
}

const firstLine = (text: string) => text.split("\n")[0] || "failed";
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The first sentence of a reviewer's text for a terminal line, at most 200 characters; the whole text is on the page, in state.json and in the transcript. */
export function brief(text: string): string {
  const line = text.split("\n")[0] ?? "";
  const sentence = /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  return sentence.length > 200 ? `${sentence.slice(0, 199)}…` : sentence;
}

/**
 * What a round did to the plan it revised: the ids of the cases it added and the titles of the ones it dropped. A case is the one
 * it was by its id and its title together: write_plan carries an id by its title, so a retitled case is a new one, and a new
 * case may take the number of a planned one the round dropped.
 */
export function roundOf(was: Plan, now: Plan): { added: string[]; dropped: string[] } {
  const before = was.suites.flatMap((s) => s.cases);
  const after = now.suites.flatMap((s) => s.cases);
  const had = new Set(before.map(caseKey));
  const has = new Set(after.map(caseKey));
  return { added: after.filter((c) => !had.has(caseKey(c))).map((c) => c.id), dropped: before.filter((c) => !has.has(caseKey(c))).map((c) => c.title) };
}
const caseKey = (c: PlanCase): string => `${c.id}\n${c.title}`;

/** The verdict line of the terminal and the page: the terminal gets the first sentence of the evidence (or of the last feedback), the page the whole text. */
export function reviewerText(ps: PlanState | undefined, o: { full: boolean }): string {
  if (ps === undefined || ps.verdict === undefined) return "no review recorded (a hand-written or edited plan)";
  const calls = ps.modelCalls === undefined ? "" : ` (${plural(ps.modelCalls, "model call")})`;
  const text = (s: string | undefined) => (o.full ? (s ?? "") : brief(s ?? ""));
  return ps.needsHuman ? `needs a human: not approved after ${plural(ps.rounds ?? 0, "round")}${calls}; last feedback: ${text(ps.feedback)}` : `approved after ${plural(ps.rounds ?? 0, "round")}${calls}; evidence: ${text(ps.evidence)}`;
}

/** The groundwork as a table: what was read, how much of it, and of which environment, repository or source. */
/** What a documentation page OmniQA cannot read says, and what to do about it (an error is about the url instead). */
const UNREADABLE = /^(opens a sign-in page|shows no text)/;

function groundworkLines(g: Groundwork): string[] {
  const crawl = [...g.crawled.map((n) => `${n} crawled`), ...g.kept.map((n) => `${n} kept`), ...g.guestless.map(({ name, why, hint }) => `${name} gives a guest no page: ${why}; ${hint}`)];
  const rows = [
    crawl.length === 0 ? ["crawl", "none"] : ["crawl", plural(g.pages, "page"), crawl.join(", ")],
    g.repos.length === 0 ? ["repos", "none"] : ["repos", String(g.repos.length), g.repos.map((r) => `${r.name} (${r.status}, ${plural(r.files, "file")})`).join(", ")],
    ...(g.tests.length === 0 ? [] : [["tests", plural(g.tests.reduce((sum, t) => sum + t.tests, 0), "test"), g.tests.map((t) => `${t.name} (${plural(t.files, "file")}${t.read === undefined ? "" : `; ${t.read}`})`).join(", ")]]),
    g.docs.length === 0 ? ["docs", "none"] : ["docs", plural(g.docs.reduce((sum, d) => sum + d.files, 0), "file"), g.docs.map((d) => (d.unread === undefined ? `${d.name} (${plural(d.files, "file")}, ${d.written} written, ${d.unchanged} unchanged)` : `${d.name} (not read: ${d.unread}${UNREADABLE.test(d.unread) ? `; ${SAVE_IT}` : ""})`)).join(", ")],
    ["index", plural(g.chunks, "chunk"), `from ${plural(g.files, "file")}`],
  ];
  return table(rows, { paint: [dim, bold] });
}

/**
 * A round as a row: what the planner wrote, the verdict, the first sentence of what the reviewer said. A row is printed as
 * its round ends, minutes before the next, so its columns are as wide as the widest cell a plan within the skill's limits
 * gives (12 suites of 8 cases, the planner's 16 calls) and the longer of the two verdicts.
 * ponytail: a plan beyond those limits moves its own row's verdict to the right; hold the rows back until the last round if that bites.
 */
function roundLines(round: number, wrote: string, verdict: ReviewVerdict): string[] {
  const row = [`round ${round}`, wrote.padEnd("12 suites, 96 cases in 16 calls".length), (verdict.verdict === "approve" ? "✔ approve" : "✖ revise").padEnd("✔ approve".length), brief(verdict.feedback || verdict.evidence) || "failed"];
  return table([row], { paint: [dim, undefined, (cell) => (cell.startsWith("✔") ? good(cell) : bad(cell)), dim] });
}

/** `dev 3 · production 2`, of the counts `keep` lets through. */
const counts = (of: Record<string, number>, keep: (name: string, n: number) => boolean = () => true): string => Object.entries(of).filter(([name, n]) => keep(name, n)).map(([name, n]) => `${name} ${n}`).join(" · ");

/**
 * The plan as a table under its file's name: suites, cases, the tiers that have cases, the priorities, the reviewer's line.
 * The types are a row once a case is not an e2e one, and the statuses once a case is written, skipped or in need of a human:
 * a fresh plan of e2e cases says neither. What the planner left out closes the table, a row each, in the colour of what is
 * left for the user to do: each says what would allow it.
 */
export function planLines(cwd: string, file: string, made: Plan, ps: PlanState | undefined): string[] {
  const s = summarizePlan(made);
  const human = s.byStatus["needs-human"];
  const statuses = [`${s.byStatus.written} of ${s.cases} written`, ...(s.byStatus.skipped === 0 ? [] : [`${s.byStatus.skipped} skipped`]), ...(human === 0 ? [] : [`${human} need${human === 1 ? "s" : ""} a human`])];
  const rows = [
    ["suites", String(s.suites)],
    ["cases", String(s.cases)],
    ["tiers", counts(s.byTier, (_, n) => n > 0) || "none"],
    ["priority", counts(s.byPriority)],
    ...(s.cases === s.byType.e2e ? [] : [["types", counts(s.byType)]]),
    ...(s.byStatus.written + s.byStatus.skipped + human === 0 ? [] : [["status", statuses.join(" · ")]]),
    ["reviewer", reviewerText(ps, { full: false })],
  ];
  const leftOut = (ps?.leftOut ?? []).map((line) => ["left out", line]);
  // Two tables, so that the rows of the second take their own colour: the labels are padded to one width for both.
  const label = Math.max(...[...rows, ...leftOut].map(([name = ""]) => name.length));
  const padded = (list: string[][]): string[][] => list.map(([name = "", text = ""]) => [name.padEnd(label), text]);
  return [...heading("Plan", relative(cwd, file)), ...table(padded(rows), { paint: [dim] }), ...table(padded(leftOut), { paint: [todo, todo] })];
}

/**
 * Groundwork (at stage plan), then the planner and reviewer through withReview; the plan on disk is the first draft at stage review or with feedback.
 * What it prints is blocks under the plan stage's header (a round of feedback at the approval prints under that stage's): the groundwork, the test
 * accounts, a row for each round, and the plan the rounds made.
 */
export async function planStage(cwd: string, env: NodeJS.ProcessEnv, from: OnboardingStage, o: StageOptions): Promise<Reviewed<Plan>> {
  let loadEnv = await tolerantEnv(cwd, env);
  if (from === "plan" || from === "review") say(o, stageHeader("plan"));
  const config = await loadConfig(cwd);
  let product = await loadProduct(cwd, loadEnv);
  const file = planPath(join(cwd, config.testDir));
  let calls = 0;
  const real = createModels(config.models, { env });
  const models: Models = {
    async complete<T>(role: Role, request: ModelRequest): Promise<T> {
      calls++;
      return real.complete<T>(role, request);
    },
  };
  const secrets = [...secretValues(config, env), ...productSecrets(product)];
  const redact = redactor(secrets);
  const transcript = await openTranscript(join(cwd, RUNS_DIR), transcriptName("plan"), { redact });
  const unread: string[] = [];
  /** The folder each suite of the team was read from, by its name: the port of its admin helper reads it there. */
  const suites = new Map<string, string>();
  if (from === "plan") {
    say(o, heading("Groundwork"));
    // A suite of the team's own is read whole, once a commit: the accounts it signs in with, where each exists, what deletes one.
    const readTests = async (tests: TestsResult): Promise<string> => {
      suites.set(basename(tests.file, ".md"), tests.dir);
      try {
        const r = await readSuite({ tests, product, models: real, transcript, secrets, log: o.progress ?? o.log });
        const accounts = r.read?.accounts.length ?? 0;
        if (r.why !== undefined) {
          unread.push(tests.name);
          return `not read whole: ${r.why}`;
        }
        const at = r.status === "unchanged" ? ` at ${r.read?.commit}` : "";
        return accounts === 0 ? `read whole${at}: no account found` : `read whole${at}: ${plural(accounts, "account")}`;
      } catch (err) {
        o.log(`reading the tests of ${tests.name} whole failed: ${firstLine((err as Error).message)}`);
        unread.push(tests.name);
        return "not read whole: the model failed";
      }
    };
    say(o, groundworkLines(await groundwork(cwd, loadEnv, o.log, readTests)));
  }
  if (from === "plan") {
    // A fresh plan looks before it is made: --approve asks nothing, and a round with feedback revises the plan that is there.
    // The accounts' block starts with the look, whose question and wait stand under its heading.
    const looks = Object.keys(product.accounts).length === 0 && o.feedback === undefined && o.approve !== true;
    if (looks) {
      say(o, heading("Test accounts"));
      await lookForAccounts(cwd, o, real, transcript, product, unread);
    }
    await nameAccountVars(cwd);
    // The file as it is now: with an account that was found, or that its owner added while the stage waited.
    loadEnv = await tolerantEnv(cwd, env);
    product = await loadProduct(cwd, loadEnv);
    // An account that says who signs in and holds nothing to prove it with (the product sends a link to a mailbox): kept, and no test signs in as it.
    const idle = Object.entries(product.accounts).filter(([, fields]) => !signsIn(fields)).map(([name]) => name);
    // Said where a plan is made, not again for each round of feedback at the approval question. Accounts that all sign in have nothing said of them.
    const said = [
      ...(Object.keys(product.accounts).length === 0 ? [["none", GUEST_ONLY]] : []),
      ...(idle.length === 0 ? [] : [[idle.join(", "), `no password and no one-time code, so no test signs in as ${idle.length === 1 ? "it" : "them"}; where the product takes a fixed code for testing, add code: $NAME to the account's line in ${ACCOUNTS_FILE}`]]),
    ];
    if (said.length > 0) say(o, [...(looks ? [] : heading("Test accounts")), ...table(said, { paint: [todo] })]);
    // The mailbox the team's tests read, offered where product.yaml has none: the plan is made with it.
    if (await offerMailbox(cwd, o, product)) {
      loadEnv = await tolerantEnv(cwd, env);
      product = await loadProduct(cwd, loadEnv);
    }
    // The admin helper of the team's tests, ported where the project has no .omniqa/admin.ts: the plan is made with its actions.
    await offerAdmin(cwd, o, product, suites, (tests, helper) => portAdmin({ tests, file: helper, product, models: real, transcript, secrets: [...secretValues(config, env), ...productSecrets(product)], log: o.progress ?? o.log }), redact);
    // A GitHub job reads only what its env names: OmniQA's own workflows are written again with what the product reads now.
    say(o, workflowLines(await passVars(cwd, product)));
  }
  const planner = await createPlanner({ cwd, env: loadEnv, config, product, models, transcript, log: o.progress ?? o.log });
  try {
    const existing = await readPlan(file);
    const withFeedback = o.feedback !== undefined;
    // The two models at work: a round takes minutes, and whose turn it is, is what the wait is for.
    const rounds = !withFeedback ? "up to 3 rounds" : o.ownFeedback === true ? "1 round on top of the plan as it stands" : "1 round with your feedback";
    say(o, heading("Planning", `planner: ${modelFor(config.models, "writer").model} (writer) · reviewer: ${modelFor(config.models, "reviewer").model} · ${rounds}`));
    let round = 0;
    let last = existing;
    let wrote = "";
    // What the plan leaves out, in the planner's lines. They start as the earlier plan's: a draft is shown them beside that plan
    // and replaces them with its own, and they stay where the draft on disk is approved as it is.
    let leftOut = (await readState(cwd)).plan?.leftOut ?? [];
    const reviewed = await withReview<Plan>({
      maxRounds: withFeedback ? 1 : 3,
      transcript,
      label: "plan",
      create: async (feedback) => {
        round++;
        if (from === "review" && round === 1 && existing !== undefined) {
          // No planner call: the draft goes to the reviewer first.
          wrote = "the draft on disk";
          return existing;
        }
        const before = calls;
        last = await planner.draft(feedback ?? o.feedback, last, leftOut);
        // A model's words, kept in a file git tracks and printed: no value of an account or a key among them.
        leftOut = planner.leftOut().map(redact);
        wrote = `${renderPlanSummary(last).split(" (")[0]} in ${plural(calls - before, "call")}`;
        return last;
      },
      review: async (draft) => {
        const verdict = await planner.review(draft);
        say(o, roundLines(round, wrote, verdict));
        return verdict;
      },
    });
    const accounts = Object.keys(product.accounts);
    const planState: Omit<PlanState, "updatedAt"> = { verdict: reviewed.verdict.verdict, rounds: reviewed.rounds, needsHuman: reviewed.needsHuman, feedback: reviewed.verdict.feedback, evidence: reviewed.verdict.evidence, modelCalls: calls, accounts, ...(leftOut.length === 0 ? {} : { leftOut }) };
    // A round with feedback on a plan that waits for its approval: what it added and dropped is what the page of that approval is opened for. The dropped titles are a model's words in a file git tracks, as the lines left out are.
    if (withFeedback && existing !== undefined && o.inPlace !== true) {
      const did = roundOf(existing, reviewed.draft);
      if (did.added.length + did.dropped.length > 0) planState.round = { added: did.added, dropped: did.dropped.map(redact) };
    }
    const before = await readState(cwd);
    const approvedAt = before.plan?.approvedAt;
    if (o.inPlace === true && approvedAt !== undefined) planState.approvedAt = approvedAt;
    // A build that kept no list of the accounts it walked as is taken to be made with those the plan was made with until this round: an account this round is the first to know is one its walks lack.
    if (before.knowledge?.builtAt !== undefined && before.knowledge.accounts === undefined) await recordKnowledge(cwd, { accounts: before.plan?.accounts ?? accounts });
    await recordPlan(cwd, planState);
    if (o.inPlace !== true) await stand(cwd, "approval");
    await writeCoverageFile(cwd).catch((err: Error) => o.log(`coverage: ${err.message.split("\n")[0]}`));
    // What the rounds made, as it now stands on disk and in the state.
    say(o, planLines(cwd, file, reviewed.draft, (await readState(cwd)).plan));
    return reviewed;
  } finally {
    planner.close();
  }
}

/**
 * Record where the onboarding stands, unless it is done: a finished project that plans again stays finished (its plan's
 * approval says where the plan stands), since `omniqa add` takes a finished project only. False when done.
 */
async function stand(cwd: string, stage: OnboardingStage): Promise<boolean> {
  if ((await readState(cwd)).onboarding?.stage === "done") return false;
  await recordOnboarding(cwd, stage);
  return true;
}

/**
 * The plan and the answer: on the page (Approve, feedback, Cancel) or in the terminal (y, N or EOF, free text); feedback is one
 * more planner round and the question again. `shown`: the plan stage has just printed the plan, so this stage does not print it again.
 */
export async function approvalStage(cwd: string, env: NodeJS.ProcessEnv, o: StageOptions, shown: boolean): Promise<"approved" | "draft" | "missing" | "failed"> {
  const approved = async (ps: PlanState | undefined): Promise<"approved"> => {
    // What the last round did is said where the plan is approved: an approved plan has no round to show.
    const { updatedAt: _ignored, round: _shown, ...kept } = ps ?? { updatedAt: "" };
    await recordPlan(cwd, { ...kept, approvedAt: new Date().toISOString() });
    await stand(cwd, "keys");
    o.out(`  ${good("✔")} Plan approved: tests/plan.md is the suite's index.`);
    return "approved";
  };
  const draft = async (why: string): Promise<"draft"> => {
    const resumes = await stand(cwd, "approval");
    // omniqa add says its own next step: omniqa plan --approve would plan anew before it approves.
    if (o.command === "add") o.out(`  Plan left as a draft in tests/plan.md${why}.`);
    // A finished project's init has nothing left to ask: its plan is approved by the plan command alone.
    else o.out(`  Plan left as a draft in tests/plan.md${why}; omniqa plan --approve${resumes ? ", or omniqa init," : ""} approves it later.`);
    return "draft";
  };
  say(o, stageHeader("approval"));
  for (;;) {
    const file = planPath(join(cwd, (await loadConfig(cwd)).testDir));
    const current = await readPlan(file);
    if (current === undefined) return "missing";
    const ps = (await readState(cwd)).plan;
    // A round with feedback, below, ends on the plan it made: the stage prints the one it was resumed with.
    if (!shown) say(o, planLines(cwd, file, current, ps));
    shown = true;
    if (o.approve) return approved(ps);
    let feedback: string;
    if (o.page === true) {
      const outcome = await askOnPage(cwd, file, current, { out: o.out, log: o.log, open: o.open, timeoutMs: o.timeoutMs, approval: true, reviewer: reviewerText(ps, { full: true }), leftOut: ps?.leftOut, round: ps?.round });
      if (outcome.kind !== "applied") return draft(` (review ${outcome.kind === "cancelled" ? "cancelled" : "timed out"})`);
      feedback = outcome.feedback.trim();
      if (feedback === "") return approved(ps);
    } else {
      o.out("");
      const answer = ((await o.reader.question(`${promptLine()}Approve this plan? [y/N/feedback] `)) ?? "").trim();
      if (/^y(es)?$/i.test(answer)) return approved(ps);
      if (answer === "" || /^no?$/i.test(answer)) return draft("");
      feedback = answer;
    }
    try {
      await planStage(cwd, env, "approval", { ...o, feedback });
    } catch (err) {
      // What the user typed is handed back as the command that sends it again: a round that failed threw from here, past every line.
      // write_plan writes tests/plan.md before the reviewer is asked, so a round can fail with the file changed: omniqa add's line does not say it is as it was.
      o.out(`omniqa ${o.command ?? "init"}: the planner round with your feedback failed: ${firstLine((err as Error).message)}${o.command === "add" ? "" : "; tests/plan.md is as it was"}. To try it again: omniqa plan --feedback '${feedback.replaceAll("'", "'\\''")}'`);
      return "failed";
    }
  }
}

/** omniqa doctor, then the .env lines still needed (names only); stops at stage keys until they are set. omniqa init goes on to the knowledge stage (or to tests when a build exists); omniqa plan ends here. */
async function keysStage(cwd: string, env: NodeJS.ProcessEnv, o: StageOptions): Promise<number> {
  say(o, stageHeader("keys", "omniqa doctor"));
  const { lines, problems } = await runDoctor(cwd, env);
  for (const line of lines) o.out(`  ${line}`);
  const missing = await missingEnvNames(cwd, env);
  if (problems.length > 0 || missing.length > 0) {
    if (problems.length > 0) o.out(`  ${plural(problems.length, "problem")}`);
    if (missing.length > 0) say(o, [...heading("Keys", "add these lines to .env, then run omniqa init again (it resumes at the keys stage)"), ...table(missing.map((n) => [`${n}=`]), { paint: [todo] })]);
    else o.out("  Fix the problems above, then run omniqa init again (it resumes at the keys stage).");
    await stand(cwd, "keys");
    return 1;
  }
  o.out("  no problems");
  const state = await readState(cwd);
  const built = state.knowledge;
  // No build yet, or one made before an account was added: its walks as that account are the knowledge stage's.
  if (built?.builtAt === undefined || accountsOwed(cwd, state).walk.length > 0) {
    await stand(cwd, "knowledge");
    if (o.command !== "init") o.out("Next: omniqa init runs the knowledge build (stage knowledge), or omniqa knowledge build.");
  } else if (await stand(cwd, "tests")) {
    // a re-plan after the knowledge stage keeps the stage: the build stays valid until omniqa knowledge build refreshes it
    if (o.command !== "init") o.out(`Next: the knowledge base is built (knowledge commit ${built.commit ?? "unknown"}); omniqa knowledge build refreshes it.`);
  } else if (o.command !== "init") o.out("Next: omniqa write writes the cases this plan added (the onboarding is done: omniqa init writes none).");
  return 0;
}

/** The knowledge build with its lines indented; the stage moves to tests when the build completes (a stopped budget keeps it). */
/**
 * The line of a knowledge stage its build's budget stopped. The command has no --budget, and run again it made the whole
 * build once more, the crawl included: the line names the build that goes on from what this one made.
 */
export function stageStopped(command: string, report: Pick<BuildReport, "stopped" | "goOn">): string {
  const reached = report.goOn?.walked === true ? KEPT : "the build had not reached the crawl: no page was opened yet";
  return `${command}: stage knowledge stopped: ${(report.stopped ?? "").replace(/; raise it with --budget$/, "")}; go on with ${report.goOn?.command} (${reached}), then ${command} again`;
}

async function knowledgeStage(cwd: string, env: NodeJS.ProcessEnv, o: StageOptions, command: string): Promise<number> {
  // A build that omniqa knowledge build finished after the stage was left here (its budget had stopped it, and this command
  // has no --budget to give it more) is the stage's own: built again, it would crawl a second time.
  const state = await readState(cwd);
  const since = state.onboarding?.stage === "knowledge" ? state.onboarding.updatedAt : undefined;
  if (since !== undefined && state.knowledge?.builtAt !== undefined && state.knowledge.builtAt > since) {
    say(o, [...stageHeader("knowledge"), `  built since by omniqa knowledge build (knowledge commit ${state.knowledge.commit ?? "unknown"}); nothing is built again`]);
    await recordOnboarding(cwd, "tests");
    return 0;
  }
  say(o, stageHeader("knowledge", "omniqa knowledge build"));
  const report = await buildKnowledge(cwd, env, { out: (line) => o.out(`  ${line}`), log: o.log, ...(o.progress === undefined ? {} : { progress: o.progress }) });
  if (report.stopped !== undefined) {
    o.out(stageStopped(command, report));
    await recordOnboarding(cwd, "knowledge");
    return 1;
  }
  await recordOnboarding(cwd, "tests");
  return 0;
}

/**
 * The onboarding stages from `from` on: plan (groundwork, planner and reviewer), approval, keys; under omniqa init also
 * knowledge (the knowledge build) and tests (the writer on the plan's cases).
 */
export async function runStages(cwd: string, from: OnboardingStage, o: StageOptions): Promise<number> {
  let env = runEnv(cwd, { heal: false });
  const command = `omniqa ${o.command ?? "init"}`;
  let stage: OnboardingStage = from === "interview" ? "plan" : from;
  if (stage === "plan" || stage === "review") {
    let missing = await missingModelKeys(cwd, env);
    // An interactive run waits for the key, each Enter re-reading .env; --approve (no questions), Ctrl-D and the end of piped input stop here.
    while (missing.length > 0 && o.approve !== true) {
      say(o, modelKeyLines(missing));
      if ((await o.reader.question(promptLine())) === undefined) {
        // Ctrl-D leaves the cursor on the prompt's line: what follows starts on its own.
        o.out("");
        break;
      }
      env = runEnv(cwd, { heal: false });
      missing = await missingModelKeys(cwd, env);
    }
    if (missing.length > 0) {
      o.out(`${command}: stage ${stage} needs ${missing.map((k) => k.name).join(", ")} in .env (the writer and reviewer models); set it and run omniqa init again`);
      return 1;
    }
    try {
      await planStage(cwd, env, stage, o);
    } catch (err) {
      // A refused key: the wrong key in .env, or a key for another provider than the interview's (init --force asks again).
      const fix =
        (err as { status?: unknown }).status === 401 && command === "omniqa init" ? "fix the key in .env and run omniqa init again, or run omniqa init --force to choose another provider"
        : err instanceof OutOfSteps ? `run ${command} again, and if it happens again give the writer role another model (models.writer in omniqa.config.ts)`
        : `fix it and run ${command} again`;
      o.out(`${command}: stage ${stage} failed: ${firstLine((err as Error).message)}; ${fix}`);
      return 1;
    }
    stage = "approval";
  }
  if (stage === "approval") {
    const outcome = await approvalStage(cwd, env, o, from !== "approval");
    if (outcome === "missing") {
      o.out(`${command}: no plan at tests/plan.md; run omniqa plan`);
      return 1;
    }
    if (outcome === "failed") return 1;
    if (outcome === "draft") return 0;
    stage = "keys";
  }
  if (stage === "keys") {
    const code = await keysStage(cwd, env, o);
    if (code !== 0 || o.command !== "init") return code;
    stage = (await readState(cwd)).onboarding?.stage ?? "knowledge";
  }
  if (stage === "knowledge") {
    try {
      const code = await knowledgeStage(cwd, env, o, command);
      if (code !== 0) return code;
    } catch (err) {
      const goOn = failedPast(err);
      o.out(`${command}: stage knowledge failed: ${firstLine((err as Error).message)}; ${goOn === undefined ? `fix it and run ${command} again` : `fix it and go on with ${goOn} (${KEPT}), then ${command} again`}`);
      return 1;
    }
    stage = "tests";
  }
  if (stage === "tests") {
    const planFile = planPath(join(cwd, (await loadConfig(cwd)).testDir));
    if ((await readPlan(planFile)) === undefined) {
      o.out(`${command}: no plan at tests/plan.md; run omniqa plan`);
      return 1;
    }
    const answer = ((await o.reader.question("Review the plan in your browser? [Y/n] ")) ?? "n").trim();
    if (!/^n/i.test(answer)) {
      try {
        await reviewPlan(cwd, env, { ...o, inPlace: true });
      } catch (err) {
        o.out(`${command}: stage tests failed: ${firstLine((err as Error).message)}; fix it and run ${command} again`);
        return 1;
      }
    }
    // The plan as the review page left it: what was unticked there is skipped, and is neither asked about nor written.
    const plan = (await readPlan(planFile)) as Plan;
    // The dev cases are written without asking. A prod case is walked on a production environment that explores, and
    // nowhere else: the question comes before any writing, so the run goes on unattended, and a no ends with the command.
    const dev = selectCases(plan, { tier: "dev" });
    const productionOnly = selectCases(plan, { tier: "prod" });
    let ids = dev;
    let left: string | undefined;
    if (productionOnly.length > 0) {
      const n = plural(productionOnly.length, "prod case");
      const budget = `budget ${writeBudget(productionOnly.length)} model calls`;
      const where = writingEnvironment(await loadProduct(cwd, env), productionOnly[0]!.case);
      const at = where?.environment.explore === true ? where.name : undefined;
      if (at === undefined) left = `${n} stay${productionOnly.length === 1 ? "s" : ""} planned: set explore: true on a production environment in ${PRODUCT_FILE}, then omniqa write`;
      else if (/^n/i.test(((await o.reader.question(`Write the ${n} on ${at} now (${budget})? [Y/n] `)) ?? "n").trim())) left = `Next: omniqa write   # the ${n} on ${at}, ${budget}`;
      else ids = [...dev, ...productionOnly];
    }
    let written = 0;
    let failed = 0;
    if (ids.length > 0) {
      say(o, stageHeader("tests", `omniqa write (${dev.length === 0 ? "prod cases" : ids.length === dev.length ? "dev tier" : "dev tier and prod cases"}, budget ${writeBudget(ids.length)} model calls)`));
      let stopped: string | undefined;
      try {
        const summary = await writeCases(cwd, env, { filter: ids.length === dev.length ? { tier: "dev" } : { case: ids.map((s) => s.case.id).join(",") }, out: (line) => o.out(`  ${line}`), log: o.log, ...(o.progress === undefined ? {} : { progress: o.progress }), stage: true });
        stopped = summary.stopped;
        written = summary.results.filter((r) => r.status === "written").length;
        failed = summary.results.filter((r) => r.status === "failed").length;
      } catch (err) {
        o.out(`${command}: stage tests failed: ${firstLine((err as Error).message)}; fix it and run ${command} again`);
        return 1;
      }
      if (stopped !== undefined) {
        o.out(`${command}: stage tests stopped: ${stopped}; run ${command} again, or omniqa write --budget N for the rest`);
        await recordOnboarding(cwd, "tests");
        return 1;
      }
    }
    // A case the writer could not write (a model that does not answer, a site that is down) is not an onboarding that is done:
    // the stage stays, and the next run writes what is still planned. A case that needs a human is written, as a test.fixme, or its writer said why it cannot be: another run changes neither.
    if (failed > 0) {
      o.out(`${command}: stage tests: ${plural(failed, "case")} failed and ${written === 0 ? "none was" : `${written} ${written === 1 ? "was" : "were"}`} written: the lines above say why. Fix it and run ${command} again, or untick ${failed === 1 ? "that case" : "those cases"} on the plan review page it offers first`);
      await recordOnboarding(cwd, "tests");
      return 1;
    }
    await recordOnboarding(cwd, "done");
    if (written > 0 || left === undefined) o.out([`Done: ${written} of ${plural(dev.length + productionOnly.length, "case")} written; run them per tier:`, ...(await tierCommands(cwd, env))].join("\n"));
    if (left !== undefined) o.out(left);
    return 0;
  }
  o.out([`${command}: the onboarding is done; run the suites per tier:`, ...(await tierCommands(cwd, env))].join("\n"));
  return 0;
}

/** `omniqa test dev` and `omniqa test prod`, for the tiers the product has an environment of (each runs on its tier's first). */
async function tierCommands(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const product = await loadProduct(cwd, await tolerantEnv(cwd, env)).catch(() => undefined);
  if (product === undefined) return ["  omniqa test dev", "  omniqa test prod"];
  const first = (tier: "dev" | "prod") => Object.entries(product.environments).find(([, e]) => e.tier === tier)?.[0];
  return (["dev", "prod"] as const).map((tier) => ({ tier, name: first(tier) })).filter((x) => x.name !== undefined).map((x) => `  omniqa test ${x.tier}`.padEnd(20) + `# on ${x.name}`);
}

/** The approval on the page when a person is at the terminal: stdin is a TTY and OMNIQA_NO_OPEN is unset (a headless or SSH terminal keeps the question). */
export const pageByDefault = (): boolean => stdin.isTTY === true && !process.env.OMNIQA_NO_OPEN;

/** `omniqa plan` */
export async function plan(args: string[], cwd: string): Promise<number> {
  if (args[0] === "review") return planReview(args.slice(1), cwd);
  if (args[0] === "add") return planAdd(args.slice(1), cwd);
  let values: { feedback?: string; approve?: boolean; help?: boolean };
  try {
    values = parseArgs({ args, strict: true, options: { feedback: { type: "string" }, approve: { type: "boolean" }, help: { type: "boolean", short: "h" } } }).values;
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  const sinks = terminalSinks("omniqa plan: ");
  const reader = askingReader(lineReader(), sinks);
  try {
    const o: StageOptions = { reader, out: sinks.out, log: sinks.log, progress: sinks.progress, command: "plan", page: pageByDefault(), terminal: stdin.isTTY === true };
    const added = accountsOwed(cwd, await readState(cwd)).plan;
    if (added.length > 0) sinks.out(`${addedLine(added)}: run omniqa init`);
    if (values.feedback !== undefined) o.feedback = values.feedback;
    if (values.approve === true) o.approve = true;
    return await runStages(cwd, "plan", o);
  } finally {
    sinks.done();
    reader.close();
  }
}
