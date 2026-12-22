import { existsSync } from "node:fs";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep as pathSep } from "node:path";
import { stderr, stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import { ACCOUNTS_FILE, addAccounts, canRead, changelogGitEnv, DEFAULT_KEY_ENV, DEVICE_PLATFORMS, docLinkProblem, git, loadConfig, ONBOARDING_STAGES, parseRemote, PRODUCT_FILE, readmeHasBlock, readState, README_FILE, readVisualPages, recordOnboarding, remoteUrl, repoNameOf, RUNS_DIR, sshUrlOf, TEST_REPO_TOKEN, testsGitEnv, transcriptName, tierOf, VISUAL_DIR, visualPagesText, writeReadme, type DevicePlatform, type DeviceRunnerKind, type Effort, type OnboardingStage, type Product, type Provider, type Role, type Tier } from "@omniqa/core";
import { deploySetup, FINE_GRAINED, GITLAB_FREE, type DeployFrom, type DeploySetup } from "../deploy-setup.ts";
import { SECRETS_PAGE, CI_TIERS, DEPLOY_WORKFLOW, GITHUB_INSTALL, GITHUB_INSTALL_OMNIQA, GITLAB_CI, GITLAB_IMAGE, GITLAB_INSTALL, GITLAB_INSTALL_OMNIQA, GITLAB_PUSH, gitlabTags, GROUP_JOB, groupJobsFile, groupsPipelineFile, hasWriteJob, INSTALL_COMMENT, RUNNER_TAG, TEST_WORKFLOW, tierCi, tierWorkflow, WRITE_WORKFLOW, writeJobGitlab, writeWorkflow } from "../jobs.ts";
import { accountsOwed, addedLine, productVars, unwalkedLine } from "../accounts.ts";
import { linkOmniqa, PACKAGE_DIR } from "../link.ts";
import { lineReader, type LineReader } from "../prompt.ts";
import { projectCi } from "./doctor.ts";
import { pageByDefault, runStages } from "./plan.ts";
import { runEnv } from "./test.ts";
import { startPageCovers } from "../visual.ts";
import { pageRenderer } from "../knowledge.ts";
import { askingReader, terminalSinks } from "../progress.ts";
import { bold, dim, good, key, noteLines, promptLine, questionLines, rule, section, table, todo, width, wrap, type Question } from "../ui.ts";

export interface EnvironmentAnswer {
  name: string;
  url: string;
  tier: Tier;
  explore: boolean;
  mutations: boolean;
}

export interface AppAnswer {
  app: string;
  runner: DeviceRunnerKind;
  url?: string;
  provider?: string;
}

export interface ModelAnswer {
  model: string;
  effort?: Effort;
}

/** The interview's answers: names of env vars only, never values, so they can live in state.json. */
export interface Answers {
  name: string;
  environments: EnvironmentAnswer[];
  /** Local paths or git urls. */
  repos: string[];
  /** The repositories of the tests the team already has, apart from the product's (test_repos): local paths or git urls. Absent: none, and in answers of before the question. */
  testRepos?: string[];
  /** Local paths or urls. */
  docs: string[];
  /** scope.api */
  api: boolean;
  /** The devices of the e2e tests, each a project of its name: what a planned e2e case runs on until the plan's page says otherwise. Absent in answers of before: desktop. */
  devices?: WebDevice[];
  /**
   * scope.visual, where its pages come from (the product's sitemap, or the list in .omniqa/visual-pages.yaml), the devices they
   * are captured on (absent in answers of before: desktop) and whether they run in Docker (.omniqa/serve/compose.yaml) or on
   * this machine (absent in answers of before: this machine). Absent: no visual tests.
   */
  visual?: { sitemap: boolean; devices?: WebDevice[]; docker?: boolean };
  apps: Partial<Record<DevicePlatform, AppAnswer>>;
  /** The accounts an older interview asked for (field values are env var names): init writes them to .omniqa/test-accounts.yaml. Empty since the plan stage finds them. */
  accounts: { name: string; role: string; fields: Record<string, string> }[];
  provider: Provider;
  baseUrl?: string;
  keyEnv: string;
  models: { default: ModelAnswer } & Partial<Record<Exclude<Role, "default">, ModelAnswer>>;
  testId: string;
  /** The CI file: a GitHub Actions workflow, a GitLab CI job with an including .gitlab-ci.yml, or none. */
  ci: Ci;
  /** The tags of the GitLab runners that take this project's jobs, written on every job a runner takes. Absent: none, and in answers of before the question. */
  runnerTags?: string[];
  /** Publish the scheme page on the host's Pages: a second workflow on GitHub, a pages job on GitLab; never with ci none. */
  pages: boolean;
  /** The product repository omniqa sync follows (the changelog block and the deploy job), when a repos: entry is a GitHub or GitLab url. */
  changelog?: { host: Exclude<Ci, "none">; repo: string };
  /** Where the product is deployed from, which picks the hook of the setup steps (omniqa doctor reads it back); set whenever changelog is. */
  deployFrom?: DeployFrom;
  /** What the questions could not take, one note a line: written outside the comment of .omniqa/instructions.md, so every model's system prompt carries it. */
  notes: string[];
}

/** A device init offers for the web tests, and the name of its project: a desktop browser window, or the phone (the iPhone 17, emulated on the pinned Chrome). */
export type WebDevice = "desktop" | "mobile";
const WEB_DEVICES: WebDevice[] = ["desktop", "mobile"];
/** The project of each, as init writes it in omniqa.config.ts. */
export const WEB_PROJECTS: Record<WebDevice, string> = { desktop: '{ name: "desktop" }', mobile: '{ name: "mobile", device: "iPhone 17" }' };
/** The devices an answer names, in init's order; desktop where it names none (an answer of before the question). */
export function webDevices(devices: string[] | undefined): WebDevice[] {
  const named = WEB_DEVICES.filter((d) => devices?.includes(d));
  return named.length === 0 ? ["desktop"] : named;
}

export type Ci = "github" | "gitlab" | "none";
const CI_CHOICES: Ci[] = ["github", "gitlab", "none"];
const CI_HINT = "--ci must be github, gitlab or none";
/** Asked of a project on GitLab alone: a GitHub job names its runner itself. */
const RUNNER_TAGS_QUESTION: Question = { title: "Runner tags", help: "none, or the tags of the runners that take this project's jobs, separated by commas. Where no runner takes a job without a tag, a job that names none never starts: Settings → CI/CD → Runners lists them." };
const RUNNER_TAGS_HINT = "none, or the runners' tags separated by commas";
const RUNNER_TAG_IS = "a tag is letters, digits, - _ and .";
/** The tags an answer names: none for the word, and nothing where one of them is no tag. */
export function runnerTagsOf(answer: string): string[] | undefined {
  if (answer.trim().toLowerCase() === "none") return [];
  const tags = answer.split(",").map((tag) => tag.trim()).filter((tag) => tag !== "");
  return tags.length > 0 && tags.every((tag) => RUNNER_TAG.test(tag)) ? tags : undefined;
}
const PAGES_QUESTION: Record<Exclude<Ci, "none">, Question> = {
  github: { title: "Publish the scheme page on GitHub Pages?", help: "Public unless the organization is on GitHub Enterprise; a private repository needs a paid plan." },
  gitlab: { title: "Publish the scheme page on GitLab Pages?", help: "Project members only, or everyone: Settings → General → Visibility." },
};

/** The CI to write: the host of this project's remote (CI runs where the project lives), else of the first repository url that names one, else GitHub Actions. */
export function ciDefault(repos: string[], remote?: string): Ci {
  for (const url of [remote ?? "", ...repos]) {
    const host = parseRemote(url)?.host.toLowerCase() ?? "";
    if (host.includes("gitlab")) return "gitlab";
    if (host.includes("github")) return "github";
  }
  return "github";
}

/** The product repository the sync follows: the first repos: git url on GitHub or GitLab, as owner/repo or the namespaced path; a local path or another host gives none. */
export function changelogOf(repos: string[]): Answers["changelog"] {
  for (const url of repos) {
    const remote = parseRemote(url);
    if (remote === undefined) continue;
    const host = remote.host.toLowerCase();
    if (host.includes("github")) return { host: "github", repo: remote.path };
    if (host.includes("gitlab")) return { host: "gitlab", repo: remote.path };
  }
  return undefined;
}
const DEPLOY_FROM: DeployFrom[] = ["github", "gitlab", "other"];
const DEPLOY_FROM_HINT = "--deploy-from must be github, gitlab or other";
const DEPLOY_FROM_QUESTION: Question = { title: "Where is the product deployed from?", choices: [{ key: "1", text: "GitHub Actions" }, { key: "2", text: "GitLab CI" }, { key: "3", text: "elsewhere: a script, a server, by hand" }] };
/** The answer to the deploy-from question: its number, or a name (elsewhere is other). */
const deployFromOf = (answer: string): DeployFrom | undefined => {
  const a = answer.toLowerCase();
  if (/^[1-3]$/.test(a)) return DEPLOY_FROM[Number(a) - 1];
  return a === "elsewhere" ? "other" : DEPLOY_FROM.find((f) => f === a);
};
/** The environment the deploy job runs on without a payload, named by the setup steps and the run-by-hand hints: the first production-tier one, else the first. */
const deployEnvironment = (a: Answers): string => (a.environments.find((e) => e.tier === "prod") ?? a.environments[0])?.name ?? "production";

/** An environment url on the machine that ran init (localhost, a 127.x address, [::1], 0.0.0.0): nothing answers there on a CI runner. */
// ponytail: loopback hosts only; a LAN address or a .local name is as far from a hosted runner, add them here when a project has one.
export const onThisMachine = (url: string): boolean => /^(localhost|127(\.\d+){3}|\[::1\]|0\.0\.0\.0)$|\.localhost$/.test(URL.parse(url)?.hostname ?? "");

/** A tier the CI files run: a job per kind in the tier's own file, which the main file starts. `env` where the tier's first environment is on this machine and the jobs name another. */
export interface CiTier {
  tier: Tier;
  env?: string;
  kinds: ("e2e" | "api")[];
}

/**
 * The tiers the CI files run, and the lines init prints under the main file. A tier has jobs where a runner reaches one of
 * its environments (`omniqa test <tier>` takes the tier's first, so a first one on this machine is named around); where a
 * runner reaches none of the project's, every tier has them, so the files are right once a url changes. A kind has a job
 * where it is on, whether or not it has a test yet: init writes the files before the plan. The lines name environments,
 * never their urls: one may hold credentials.
 */
export function ciTiers(a: Answers): { tiers: CiTier[]; notes: string[] } {
  const kinds: CiTier["kinds"] = ["e2e", ...(a.api ? (["api"] as const) : [])];
  const of = CI_TIERS.map((tier) => ({ tier, environments: a.environments.filter((e) => e.tier === tier) })).filter((t) => t.environments.length > 0);
  // Answers with no environment: the dev tier, which an unnamed run takes.
  if (of.length === 0) return { tiers: [{ tier: "dev", kinds }], notes: [] };
  const here = (e: EnvironmentAnswer): string => `${e.name} runs on this machine, not on a CI runner`;
  if (a.environments.every((e) => onThisMachine(e.url))) return { tiers: of.map(({ tier }) => ({ tier, kinds })), notes: [`in CI the tests have nowhere to run yet: ${here(a.environments[0] as EnvironmentAnswer)}; the jobs run once its url in .omniqa/product.yaml is a deployed one`] };
  const tiers: CiTier[] = [];
  const notes: string[] = [];
  for (const { tier, environments } of of) {
    const first = environments[0] as EnvironmentAnswer;
    const reach = environments.find((e) => !onThisMachine(e.url));
    if (reach === undefined) notes.push(`in CI the ${tier} tests do not run: ${here(first)}; omniqa init --force writes their jobs once it is deployed`);
    else {
      tiers.push({ tier, ...(reach === first ? {} : { env: reach.name }), kinds });
      if (reach !== first) notes.push(`in CI the ${tier} tests run on ${reach.name}: ${here(first)}`);
    }
  }
  return { tiers, notes };
}
/**
 * What a test job of a tier runs. An e2e job is a group's: its group is in the variable the host gives each job. `list`: the
 * job before them, which lists the groups. --pass-with-no-tests: a tier, a kind or a group that has no test is no red job
 * (a word that matches nothing fails a run otherwise).
 */
const ciCommand = (t: CiTier, kind: "e2e" | "api", list = false): string => `omniqa test ${t.tier} ${kind}${kind === "e2e" && !list ? ' --group "$OMNIQA_GROUP"' : ""}${t.env === undefined ? "" : ` --env ${t.env}`}${list ? " --groups" : " --pass-with-no-tests"}`;

/** A provider the interview offers by number: the config's provider, its url and key name, and the models Enter writes (another API has none: it asks). */
interface ProviderChoice {
  name: string;
  label: string;
  provider: Provider;
  baseUrl?: string;
  keyEnv: string;
  models?: { default: ModelAnswer; executor?: ModelAnswer; reviewer: ModelAnswer };
}
// Enter at the model questions, and --yes, write the provider's suggestion. On Anthropic's API: Sonnet 5.5 at effort high, the executor on the
// same model at medium (one action or one verdict a call, where more effort buys nothing measurable) and the reviewer Opus 5.5 at high (the
// setup the install guide measured). On OpenAI: GPT-6.1 Sol and the flagship GPT-6 Astra for the reviewer. Through OpenRouter the maintainer's
// choice: Kimi K3.1 Pro at effort high for every role but two (2026-11-24), the reviewer on Opus 5.5 at high, and the executor on DeepSeek's
// Flash at high (2026-12-01), a small model that reads images, which the executor and the verifier need. Since 2026-12-15, at the maintainer's
// word, it is named by OpenRouter's alias for the newest model of DeepSeek's Flash line, not by a snapshot: a new release answers in its place
// unasked, which can change which element a step takes and how an assert is judged, with nothing changed in the product or its tests. The
// snapshot deepseek/deepseek-v4.1-flash-1017 was tried on a real product's eight production tests, three runs beside two on Kimi: the same
// tests passed, in about two thirds of the time, with two or three more calls a run and one empty answer in sixty.
const ANTHROPIC: ProviderChoice = { name: "anthropic", label: "Anthropic", provider: "anthropic", keyEnv: "ANTHROPIC_API_KEY", models: { default: { model: "claude-sonnet-5-5", effort: "high" }, executor: { model: "claude-sonnet-5-5", effort: "medium" }, reviewer: { model: "claude-opus-5-5", effort: "high" } } };
const OPENAI: ProviderChoice = { name: "openai", label: "OpenAI", provider: "openai-compatible", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", models: { default: { model: "gpt-6.1-sol", effort: "high" }, executor: { model: "gpt-6.1-sol", effort: "medium" }, reviewer: { model: "gpt-6-astra", effort: "high" } } };
const OPENROUTER: ProviderChoice = { name: "openrouter", label: "OpenRouter", provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", models: { default: { model: "moonshotai/kimi-k3.1-pro", effort: "high" }, executor: { model: "~deepseek/deepseek-flash-latest", effort: "high" }, reviewer: { model: "anthropic/claude-opus-5.5", effort: "high" } } };
const OTHER: ProviderChoice = { name: "other", label: "other OpenAI-compatible API", provider: "openai-compatible", keyEnv: "OPENAI_API_KEY" };
const CHOICES = [ANTHROPIC, OPENAI, OPENROUTER, OTHER];
/** The choice a provider and its base url make: OpenAI's or OpenRouter's url, else another API. */
const choiceOf = (provider: Provider, baseUrl: string | undefined): ProviderChoice =>
  provider === "anthropic" ? ANTHROPIC : CHOICES.find((c) => c.baseUrl !== undefined && c.baseUrl === baseUrl?.replace(/\/+$/, "")) ?? OTHER;
const PROVIDERS: Provider[] = ["anthropic", "openai-compatible"];
const EFFORTS: Effort[] = ["none", "low", "medium", "high", "xhigh", "max"];
const MODEL_ROLES: Exclude<Role, "default">[] = ["executor", "reviewer", "writer", "analyst", "chat"];
const VISUAL_ROLES = ["visual", "visualProber", "visualConfirmer"] as const;
type VisualRole = (typeof VISUAL_ROLES)[number];
type VisualModel = { model: string; effort: Effort; hosts: string[]; deadline: number };
const KIMI_HOSTS = ["parasail", "atlas-cloud", "streamlake"];
/**
 * The visual roles' own models, on OpenRouter whatever the provider of the other roles (the maintainer's choice, 2026-12-06): the
 * earlier visual tester's judge, DeepSeek's Flash on three hosts, then without reasoning on one, then Kimi; its prober and
 * confirmer. The judge was the deepseek/deepseek-v4.1-flash-1017 snapshot; since 2026-12-15, at the maintainer's word, it is
 * OpenRouter's alias for the newest model of DeepSeek's Flash line, as the prober is. A deadline is the earlier tester's request
 * timeout and the 5 s its hard deadline adds. Enter at init writes them; another answer is a model of the provider above.
 */
export const VISUAL_MODELS: Record<VisualRole, VisualModel & { fallback?: VisualModel[] }> = {
  visual: {
    model: "~deepseek/deepseek-flash-latest", effort: "low", hosts: ["inference-net/fp8", "pareto-inference/fp8", "primalabs"], deadline: 125,
    fallback: [{ model: "~deepseek/deepseek-flash-latest", effort: "none", hosts: ["deepinfra"], deadline: 95 }, { model: "~moonshotai/kimi-latest", effort: "low", hosts: KIMI_HOSTS, deadline: 125 }],
  },
  visualProber: { model: "~deepseek/deepseek-flash-latest", effort: "none", hosts: ["deepinfra"], deadline: 50 },
  visualConfirmer: { model: "~moonshotai/kimi-latest", effort: "low", hosts: KIMI_HOSTS, deadline: 65 },
};
const VISUAL_KEY = "OPENROUTER_API_KEY";
/** A visual model's fields as init writes them. */
const visualRefText = (m: VisualModel): string => `model: ${JSON.stringify(m.model)}, effort: ${JSON.stringify(m.effort)}, hosts: [${m.hosts.map((h) => JSON.stringify(h)).join(", ")}], deadline: ${m.deadline}`;
/** A visual role's line as init writes it on Enter: its model on OpenRouter with its hosts and deadline, the judge's fallbacks under it. */
export function visualModelLine(role: VisualRole): string {
  const m = VISUAL_MODELS[role];
  const head = `{ provider: "openai-compatible", baseUrl: ${JSON.stringify(OPENROUTER.baseUrl)}, apiKeyEnv: ${JSON.stringify(VISUAL_KEY)}, ${visualRefText(m)}`;
  return m.fallback === undefined ? `${head} }` : `${head},\n      fallback: [\n${m.fallback.map((f) => `        { ${visualRefText(f)} },\n`).join("")}      ] }`;
}
/** The key the visual roles need beside the project's own: OpenRouter's, where a visual role keeps its own model and the project's key is another. */
export const visualKeyOf = (a: Pick<Answers, "visual" | "models" | "keyEnv">): string | undefined =>
  a.visual !== undefined && VISUAL_ROLES.some((r) => a.models[r] === undefined) && a.keyEnv !== VISUAL_KEY ? VISUAL_KEY : undefined;
const RUNNERS: DeviceRunnerKind[] = ["local", "remote", "cloud"];
const GITIGNORE_LINES = [".env", "node_modules/", ".omniqa/index.sqlite", ".omniqa/jobs.sqlite*", ".omniqa/repos/", ".omniqa/runs/", ".omniqa/visual/", "report/", "test-results/"];
const READ_ONLY = "read-only: the agent may navigate, scroll and follow links, never fill, select, press or click buttons";
// The comments on tier and the switches say what each value means whatever the value, so a value flipped by hand never contradicts them.
const TIER = "dev: first runs, heals and generated tests land here; prod: the same powers behind its deny list, heals and new tests reach git through pull requests only";
const MUTATIONS = "true: the agent may also fill, select, press and click; false: read-only, it navigates, scrolls and follows links only";
const exploreComment = (env: string): string => `true: the model plans a step without a recording and heals a stale one; false: replay only (--allow-explore ${env} explores for one run)`;
const REPLAY = "true: replay the recordings, model calls only for a step without one or one that misses; false: every run plans each step and verifies each assert through the models, the recordings stay the reference (omniqa test --replay or --no-replay switches one run)";
const REPLAY_EACH = "each device's own (a project of omniqa.config.ts by its name)";
const DENY = "url substrings and control texts the agent never acts on here";
const KINDS_QUESTION: Question = {
  title: "Testing kinds",
  help: "e2e is always included; several as 2 3.",
  choices: [
    { key: "1", name: "e2e", text: "agentic end-to-end tests" },
    { key: "2", name: "API", text: "deterministic request tests from the endpoint map" },
    { key: "3", name: "visual", text: "screenshot tests: each page against its baseline, on the machine that runs them" },
  ],
};
const PHONE = "the iPhone 17, emulated on the pinned Chrome";
/** Which devices a kind's tests run on: omniqa init asks it for the e2e tests after the kinds and for the visual tests after their pages, as omniqa add visual does. */
export const devicesQuestion = (kind: "e2e" | "visual"): Question => ({
  title: `Devices of the ${kind} tests`,
  choices: kind === "e2e"
    ? [{ key: "1", name: "desktop", text: "a desktop browser window" }, { key: "2", name: "mobile", text: `a phone: ${PHONE}` }, { key: "3", name: "both", text: "each case on both; the plan's page takes a device off a case" }]
    : [{ key: "1", name: "desktop", text: "every page in a desktop browser window" }, { key: "2", name: "mobile", text: `every page on the phone: ${PHONE}` }, { key: "3", name: "both", text: "every page on each" }],
});
export const DEVICES_HINT = "please answer 1 for desktop, 2 for mobile or 3 for both";
/** The answer to a devices question: 1 or desktop, 2 or mobile, 3 or both (the two names do as well); undefined for anything else. */
export function devicesOf(answer: string): WebDevice[] | undefined {
  const words = answer.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== "" && w !== "and");
  if (words.length === 0 || !words.every((w) => ["1", "desktop", "2", "mobile", "3", "both"].includes(w))) return undefined;
  return WEB_DEVICES.filter((d, i) => words.some((w) => w === d || w === String(i + 1) || w === "3" || w === "both"));
}
/** The number that answers a devices question with these devices: the answer Enter takes. */
const devicesKey = (devices: string[] | undefined): string => (webDevices(devices).length === 2 ? "3" : String(WEB_DEVICES.indexOf(webDevices(devices)[0] as WebDevice) + 1));
/** Where visual tests take their pages from: omniqa init asks it after the kinds, omniqa add visual where the file is missing. */
export const VISUAL_PAGES_QUESTION: Question = {
  title: "Pages of the visual tests",
  choices: [
    { key: "1", text: "every page of the product's sitemap (/sitemap.xml), and the language versions it names" },
    { key: "2", text: "only the pages you list in .omniqa/visual-pages.yaml" },
  ],
};
/** Where the visual tests run: omniqa init asks it after the pages question, omniqa add visual when it sets them up. */
export const VISUAL_WHERE_QUESTION: Question = {
  title: "Where will the visual tests run?",
  choices: [
    { key: "1", text: "this machine (omniqa serve)" },
    { key: "2", text: "in Docker, on this machine or another" },
  ],
};
/** The answer to the where question: 1 or this machine, 2 or docker (true); undefined for anything else. */
export function visualDockerOf(answer: string): boolean | undefined {
  const a = answer.trim().toLowerCase();
  return ["1", "here", "this machine"].includes(a) ? false : ["2", "docker"].includes(a) ? true : undefined;
}
export const VISUAL_WHERE_HINT = "please answer 1 for this machine or 2 for Docker";
/** The answer to the pages question: 1 or sitemap, 2 or list; undefined for anything else. */
export function visualPagesOf(answer: string): { sitemap: boolean } | undefined {
  const a = answer.trim().toLowerCase();
  return ["1", "sitemap"].includes(a) ? { sitemap: true } : ["2", "list"].includes(a) ? { sitemap: false } : undefined;
}
/** What a project with visual tests is told where its pages file is written: the product's own code closes what its seeds cannot. */
export const HOOKS_NOTE = "A cookie bar, an age gate or a popup that the environment's cookies and localStorage cannot close is closed by code in .omniqa/visual-hooks.ts before each capture: ask omniqa chat to write it.";
/** What each role does, beside its model question. */
const ROLE_DOES: Record<Role, string> = {
  default: "every role not named below",
  executor: "each step of a test",
  reviewer: "every review: plan, tests, heals",
  writer: "the planner, the test writer, the fixer",
  analyst: "the knowledge base",
  chat: "omniqa chat, omniqa ask, MCP",
  visual: "the judge of a changed page",
  visualProber: "checks what the judge says",
  visualConfirmer: "confirms what the prober saw",
};

/**
 * The answer to the kinds question: numbers or names (`2`, `api`, `e2e and api`, `both`, `2 3`, `visual`, `all`); e2e is always
 * on, so the answer says whether API tests and visual tests come with it. Undefined for anything else.
 */
export function kindsOf(answer: string): { api: boolean; visual: boolean } | undefined {
  const words = answer.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== "" && w !== "and");
  if (words.length === 0 || !words.every((w) => ["1", "e2e", "2", "api", "both", "3", "visual", "all"].includes(w))) return undefined;
  return { api: words.some((w) => ["2", "api", "both", "all"].includes(w)), visual: words.some((w) => ["3", "visual", "all"].includes(w)) };
}

const USAGE = `omniqa init [folder] [options]

  Without --yes: an interview (every answer has a default in brackets) that writes omniqa.config.ts, .omniqa/product.yaml,
  .env.example and the rest, then runs the onboarding stages: groundwork, a look for test accounts in the repository and the
  documents (one found is added to .omniqa/test-accounts.yaml when you say yes), the test plan with its reviewer, your approval,
  the keys gate. Run again, it resumes at the first unfinished stage (.omniqa/state.json, onboarding.stage).

  folder               Create it (and its parents) and set the project up inside; the product name defaults to its name, and the
                       output ends by saying cd <folder>
  --yes, -y            Use defaults for every prompt and stop after the files
  --force              Ask the interview again, the earlier answers as its defaults, and write the files again (one changed by
                       hand since is kept under .omniqa/runs/)
  --jobs               For a project set up by an older OmniQA: add the CI job it is missing and change nothing else. Today that is the
                       job that writes the tests you tick on a pull request OmniQA opened after a deploy (.github/workflows/omniqa-write.yml,
                       or the manual job omniqa write selected in .omniqa/ci/gitlab-ci.yml); then commit and push it
  --name <name>        Product name (default: directory name)
  --url <url>          Where the product is running, the dev-tier environment staging: a local run too, e.g. http://127.0.0.1:9000;
                       never example.com (--yes without --url writes https://staging.example.com, to edit before the plan stage)
  --prod-url <url>     The same for the production-tier environment production
  --repo <path|url>    A repository of the product (repeatable; the interview's default list): a local path, or a git url cloned shallowly
                       into .omniqa/repos/. A GitHub or GitLab url also writes the changelog block and the deploy job (see --ci)
  --provider <p>       anthropic | openai-compatible
  --model <id>         Default model, alone: no effort, no suggested executor or reviewer (default: the provider's suggestion at effort high,
                       the executor on the same model at medium;
                       required with another API's --base-url)
  --base-url <url>     API base URL for openai-compatible (default: https://openrouter.ai/api/v1; OpenAI's is https://api.openai.com/v1)
  --key-env <NAME>     Name of the env var holding the model key, not the key (default: ANTHROPIC_API_KEY; OPENROUTER_API_KEY at
                       OpenRouter's url, OPENAI_API_KEY at any other)
  --test-id <attr>     Test id attribute (default: data-testid)
  --ci <ci>            github: .github/workflows/omniqa.yml; gitlab: .omniqa/ci/gitlab-ci.yml and a .gitlab-ci.yml that includes it; none.
                       That file starts a file per tier, with a job per test type: omniqa-dev.yml and omniqa-prod.yml beside it
                       on GitHub, .omniqa/ci/dev.yml and prod.yml on GitLab
                       (default: the host of this folder's git remote, else of the first repository url, else github); at the repository root,
                       the job running in the project's folder
                       a repository url on GitHub or GitLab also writes the changelog block and the deploy job (.github/workflows/omniqa-deploy.yml, or an omniqa deploy job in .omniqa/ci/gitlab-ci.yml) the product's deploy pipeline starts
  --runner-tags <tags> With --ci gitlab: the tags of the runners that take this project's jobs, separated by commas, written on every
                       job a runner takes (default: none; where no runner takes a job without a tag, a job that names none never starts)
  --deploy-from <f>    Where the product is deployed from, for the three setup steps printed after the files: github (GitHub Actions),
                       gitlab (GitLab CI) or other (a script, a server, by hand); default: the product repository's host; needs a --repo
                       url on GitHub or GitLab
  --pages              Publish the scheme page (.omniqa/knowledge/scheme.html) on the CI host's Pages: .github/workflows/omniqa-pages.yml
                       (public unless the organization is on GitHub Enterprise; a private repository needs a paid plan), or a pages job
                       in .omniqa/ci/gitlab-ci.yml (visibility per project); the README links the site (default: no)
`;

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

/** The flags that answer the interview: read where it is asked or taken as answered (--yes), never by an init that resumes at a later stage. */
const ANSWER_FLAGS = ["name", "url", "prod-url", "provider", "model", "base-url", "key-env", "test-id", "ci", "runner-tags", "pages", "repo", "deploy-from"];

/** The answers state.json keeps, when they are ones the interview can offer again: what it reads of them is there and of its kind. */
export function storedAnswers(v: unknown): Answers | undefined {
  const a = v as Partial<Answers> | undefined;
  const strings = (x: unknown): boolean => Array.isArray(x) && x.every((item) => typeof item === "string");
  const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
  const ok =
    record(a) && typeof a.name === "string" && typeof a.provider === "string" && typeof a.keyEnv === "string" && typeof a.testId === "string" && typeof a.ci === "string" &&
    Array.isArray(a.environments) && a.environments.length > 0 && a.environments.every((e) => record(e) && typeof e.name === "string" && typeof e.url === "string") &&
    strings(a.repos) && (a.testRepos === undefined || strings(a.testRepos)) && strings(a.docs) && strings(a.notes) && record(a.apps) &&
    Array.isArray(a.accounts) && a.accounts.every((acc) => record(acc) && typeof acc.name === "string" && typeof acc.role === "string" && record(acc.fields)) &&
    record(a.models) && Object.values(a.models).every((m) => record(m) && typeof m.model === "string");
  if (!ok) return undefined;
  // The tags are written into the CI files as they are: ones a hand put in the file that are none are left out.
  const { runnerTags, ...rest } = a as Answers;
  const tags = strings(runnerTags) && (runnerTags as string[]).length > 0 && (runnerTags as string[]).every((tag) => RUNNER_TAG.test(tag)) ? { runnerTags: runnerTags as string[] } : {};
  // An answer of before the tier was cut to prod says production.
  return { ...rest, ...tags, environments: rest.environments.map((e) => ({ ...e, tier: tierOf(e.tier) ?? "dev" })) };
}

/** Today's `--yes` defaults, from the flags. */
export function defaultsFrom(cwd: string, flags: Record<string, string | undefined>, remote?: string, repos: string[] = []): Answers {
  const ci = (flags.ci as Ci | undefined) ?? ciDefault(repos, remote);
  if (!CI_CHOICES.includes(ci)) throw new Error(`${CI_HINT}, got ${JSON.stringify(ci)}`);
  const runnerTags = flags["runner-tags"] === undefined ? [] : runnerTagsOf(flags["runner-tags"]);
  if (runnerTags === undefined) throw new Error(`--runner-tags takes ${RUNNER_TAGS_HINT} (${RUNNER_TAG_IS}), got ${JSON.stringify(flags["runner-tags"])}`);
  if (runnerTags.length > 0 && ci !== "gitlab") throw new Error(`--runner-tags goes with --ci gitlab${ci === "github" ? ": a GitHub job names its runner itself (runs-on)" : ""}`);
  const changelog = changelogOf(repos);
  const deployFrom = flags["deploy-from"] as DeployFrom | undefined;
  if (deployFrom !== undefined && !DEPLOY_FROM.includes(deployFrom)) throw new Error(`${DEPLOY_FROM_HINT}, got ${JSON.stringify(deployFrom)}`);
  if (deployFrom !== undefined && changelog === undefined) throw new Error("--deploy-from needs --repo <url> on GitHub or GitLab");
  const provider = (flags.provider as Provider | undefined) ?? "anthropic";
  if (!PROVIDERS.includes(provider)) throw new Error(`--provider must be anthropic or openai-compatible, got "${provider}"`);
  const baseUrl = provider === "openai-compatible" ? flags["base-url"] ?? OPENROUTER.baseUrl : undefined;
  const choice = choiceOf(provider, baseUrl);
  const keyEnv = flags["key-env"] ?? choice.keyEnv;
  if (!ENV_NAME.test(keyEnv)) throw new Error(`--key-env takes ${keyEnvHint(choice.keyEnv)}`);
  for (const flag of ["url", "prod-url"]) if (flags[flag] !== undefined && !isEnvironmentUrl(flags[flag] as string)) throw new Error(`--${flag} takes ${environmentUrlHint(flags[flag] as string)}`);
  // ponytail: --yes without --url scaffolds the placeholder, which the interview never offers and the plan stage cannot crawl; make --url required there if that bites.
  const environments: EnvironmentAnswer[] = [{ name: "staging", url: flags.url ?? "https://staging.example.com", tier: "dev", explore: true, mutations: true }];
  if (flags["prod-url"] !== undefined) environments.push({ name: "production", url: flags["prod-url"], tier: "prod", explore: true, mutations: true });
  // the suggested executor, reviewer and efforts go with the suggested model only; another API suggests none, so --yes needs --model there
  const models: Answers["models"] = choice.models !== undefined && (!flags.model || flags.model === choice.models.default.model) ? { ...choice.models } : { default: { model: flags.model ?? "" } };
  const a: Answers = { name: flags.name ?? basename(cwd), environments, repos, docs: [], api: false, devices: ["desktop"], apps: {}, accounts: [], provider, keyEnv, models, testId: flags["test-id"] ?? "data-testid", ci, pages: false, notes: [] };
  if (baseUrl !== undefined) a.baseUrl = baseUrl;
  if (runnerTags.length > 0) a.runnerTags = runnerTags;
  if (changelog !== undefined) {
    a.changelog = changelog;
    a.deployFrom = deployFrom ?? changelog.host;
  }
  return a;
}

/** What an environment's url is: where the product is running now, so the groundwork crawl reaches it. example.com is the documentation's illustration; nothing runs there. */
const URL_HINT = "an http:// or https:// url where the product is running (a local run too, e.g. http://127.0.0.1:9000); not example.com, the documentation's placeholder";
/** The url is written to product.yaml and state.json, printed by `omniqa status` and put into the prompts: it holds no secret. */
const URL_KEPT = `${PRODUCT_FILE} and .omniqa/state.json, which git keeps`;
/** Why a url is not an environment's, as the hint that says what one is; undefined when it is one. The hint never repeats the answer. */
const environmentUrlHint = (url: string): string | undefined => {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return URL_HINT;
  }
  if (!/^https?:$/.test(u.protocol) || /(^|\.)example\.com$/i.test(u.hostname)) return URL_HINT;
  if (u.username !== "" || u.password !== "") return `a url without a name and a password before its host (user:password@): the url is written to ${URL_KEPT}, printed by omniqa status and shown to the models. A site behind an HTTP sign-in gets its url as it is here, and httpAuth: { username, password: $VAR } on its environment in ${PRODUCT_FILE} afterwards`;
  if (u.search !== "" || u.hash !== "") return `a url without a query or a fragment: pages are opened under the url and neither is carried to them, and a token there would be written to ${URL_KEPT}, and shown to the models`;
  return undefined;
};
const isEnvironmentUrl = (url: string): boolean => environmentUrlHint(url) === undefined;
/** An environment's name is a key of product.yaml, what --env takes and a word of the CI jobs' commands. */
export const ENVIRONMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
/** What a key name is: the variable's name, never the key. A key pasted in its place would be written to the config, .env.example, the CI workflow and state.json, so nothing built from this repeats the value. */
const keyEnvHint = (example: string): string => `the name of the env var that holds the model key (A-Z, 0-9 and _, e.g. ${example}), not the key itself`;

/**
 * The scripted interview: no model call, every answer has a default, EOF takes the default. `o.env` gives the environment as it is
 * now (.env read again), and only at a terminal: an https url of the team's tests is then tried as it is typed. `o.toDos` gets the
 * To do lines of what the answers leave for later.
 */
export async function interview(reader: LineReader, d: Answers, o: { remote?: string; ciFlag?: string; env?: () => NodeJS.ProcessEnv; toDos?: string[] } = {}): Promise<Answers> {
  let ended = false;
  const say = (lines: string[]): void => void stdout.write(`${lines.join("\n")}\n`);
  /** What is typed at `prompt`; Enter, and input that has ended, take `def`. */
  const typed = async (prompt: string, def: string): Promise<string> => {
    const line = await reader.question(prompt);
    if (line === undefined) ended = true;
    const answer = (line ?? "").trim();
    return answer === "" ? def : answer;
  };
  /** A question as its block, then the line its answer is typed on. */
  const ask = (q: Question, def: string): Promise<string> => {
    say(["", ...questionLines(q)]);
    return typed(promptLine(def), def);
  };
  /** Asks at `prompt` until `parse` takes the answer; input that has ended would give the same answer forever, so it stops the interview there. */
  const until = async <T>(title: string, prompt: string, def: string, parse: (answer: string) => T | undefined, hint: string | ((answer: string) => string)): Promise<T> => {
    for (;;) {
      const answer = await typed(prompt, def);
      const value = parse(answer);
      if (value !== undefined) return value;
      if (ended) throw new Error(`omniqa init: the input ended before "${title}" was answered`);
      say(noteLines(typeof hint === "string" ? hint : hint(answer)));
    }
  };
  /** The block once, then its prompt until the answer is one `parse` takes. */
  const askUntil = <T>(q: Question, def: string, parse: (answer: string) => T | undefined, hint: string | ((answer: string) => string)): Promise<T> => {
    say(["", ...questionLines(q)]);
    return until(q.title, promptLine(def), def, parse, hint);
  };
  const yes = async (q: Question, def: boolean): Promise<boolean> => /^y(es)?$/i.test(await ask(q, def ? "y" : "n"));
  const choice = <T extends string>(q: Question, options: T[], def: T): Promise<T> => askUntil(q, def, (answer) => options.find((option) => option === answer.toLowerCase()), `please answer one of ${options.join(", ")}`);
  /** The block once, then a line an entry until an empty one. */
  /** A list question: an answer a line until Enter. What `look` says of an answer is said, an answer it does not take is left out, and one it gives `as` is taken as that. */
  const list = async (q: Question, initial: string[], look?: (answer: string) => Promise<{ say: string; take: boolean; as?: string } | undefined>): Promise<string[]> => {
    say(["", ...questionLines(q)]);
    const out = [...initial];
    for (;;) {
      const answer = await typed(promptLine(), "");
      if (answer === "") return out;
      const seen = await look?.(answer);
      if (seen !== undefined) say(noteLines(seen.say));
      if (seen?.take === false) continue;
      if (/\.pdf$/i.test(answer)) say(noteLines("PDFs are read through pdftotext (poppler) when it is installed; otherwise they are listed as unreadable"));
      out.push(seen?.as ?? answer);
    }
  };
  let part = 0;
  const PARTS = 7;
  const next = (title: string, note?: string): void => say(section(title, { step: `${++part}/${PARTS}`, ...(note === undefined ? {} : { note }) }));

  say([`${bold("omniqa init")}  ${dim("a few questions, then the plan; Enter takes the answer in [brackets]")}`]);
  next("Product");
  const name = await ask({ title: "Product name" }, d.name);
  next("Environments", "where the product runs");
  const environments: EnvironmentAnswer[] = [];
  for (let i = 1; ; i++) {
    const given = d.environments[i - 1];
    // Two keys of one name, or a name that ends at its colon, are a product.yaml no command loads.
    const envNameAnswer = await askUntil({ title: `Environment ${i} name`, help: i === 1 ? `A key of ${PRODUCT_FILE}, and what --env takes.` : "Enter when there are no more." }, given?.name ?? "", (n) => (n === "" || (ENVIRONMENT_NAME.test(n) && !environments.some((e) => e.name === n)) ? n : undefined), `a name of letters, digits, ., _ and - that no other environment has (a key of ${PRODUCT_FILE}, and what --env takes)`);
    if (envNameAnswer === "") break;
    const defTier: Tier = given?.tier ?? (envNameAnswer === "production" || envNameAnswer === "prod" ? "prod" : "dev");
    // No placeholder to take with Enter: a url from the flags is the default, the --yes scaffold's example.com is not.
    const url = await askUntil({ title: "URL", help: "Where the product is running now. A local run works too, e.g. http://127.0.0.1:9000" }, given !== undefined && isEnvironmentUrl(given.url) ? given.url : "", (u) => (isEnvironmentUrl(u) ? u : undefined), (u) => environmentUrlHint(u) ?? URL_HINT);
    const tier = await choice({ title: "Tier", choices: [{ key: "dev", text: "first runs, heals and generated tests land here" }, { key: "prod", text: "the same powers behind its deny list; heals and new tests reach git through pull requests only" }] }, ["dev", "prod"], defTier);
    const mutations = await yes({ title: "Allow mutations?", setting: "mutations", choices: [{ key: "y", text: "the agent may also fill, select, press and click: data changes here" }, { key: "n", text: READ_ONLY }] }, given?.mutations ?? true);
    // Not asked: explore is on unless the project's answers said otherwise before (replay only: a line its owner writes in product.yaml).
    environments.push({ name: envNameAnswer, url, tier, explore: given?.explore ?? true, mutations });
  }
  next("Sources", "what the plan is made from");
  const repos = await list({ title: "Repositories", help: "A path or a git url on each line, Enter when done. Urls are cloned shallowly into .omniqa/repos/" }, d.repos);
  // Where the product deploys from picks the hook of the setup steps: asked once a repository url names a host, whose CI is the default.
  const changelog = changelogOf(repos);
  const deployFrom = changelog === undefined ? undefined : await askUntil(DEPLOY_FROM_QUESTION, String(DEPLOY_FROM.indexOf(d.deployFrom ?? changelog.host) + 1), deployFromOf, "please answer 1, 2 or 3");
  // An https url of the team's tests is tried as it is typed, with the token the plan stage will send: one that asks for a sign-in is
  // offered as its ssh url where this machine's ssh key reads that, and is kept with TEST_REPO_TOKEN in the To do where it does not
  // or where the https url is wanted.
  const testRepos = await list({ title: "Tests you already have (separate repo)", help: `A path or a git url on each line, Enter when done: a repository of the tests your team wrote, apart from the product's. An ssh url (git@host:group/tests.git) is read with this machine's ssh key, an https url with ${TEST_REPO_TOKEN} from .env, else with the product's token. Their titles are read, nothing is run, and the plan takes each flow they check that OmniQA can test.` }, d.testRepos ?? [], async (answer) => {
    if (o.env === undefined || !/^https?:\/\//i.test(answer)) return undefined;
    const env = o.env();
    const product = changelog === undefined ? undefined : changelogGitEnv({ changelog: { ...changelog, tokenEnv: "PRODUCT_REPO_TOKEN" }, gitHosts: {} }, env, { repos });
    if (await canRead(answer, { ...env, ...testsGitEnv(answer, env, product) })) return undefined;
    const ssh = sshUrlOf(answer);
    const keep = `Kept: set ${TEST_REPO_TOKEN} in .env to a token that reads it before the plan stage reads the tests; the To do says where it is made.`;
    if (ssh === undefined || !(await canRead(ssh, env))) {
      o.toDos?.push(testRepoToDo(answer));
      return { say: `${answer} asks for a sign-in, and this machine's ssh key does not read ${ssh ?? "its ssh url"} either. ${keep}`, take: true };
    }
    const question: Question = {
      title: `Reading ${repoNameOf(answer)}`,
      help: `${answer} asks for a sign-in. ${ssh} reads with this machine's ssh key.`,
      choices: [{ key: "1", text: "take the ssh url" }, { key: "2", text: `keep the https url: ${TEST_REPO_TOKEN} in .env, a token that reads it, goes in the To do` }],
    };
    // The list's prompt comes back under another question's block, so the note says what it asks.
    const more = "Another path or url, or Enter when done.";
    if (await askUntil(question, "1", (a) => (["1", "ssh"].includes(a.toLowerCase()) ? true : ["2", "https"].includes(a.toLowerCase()) ? false : undefined), "please answer 1 for the ssh url or 2 for the https url")) return { say: `Taken as ${ssh}. ${more}`, take: true, as: ssh };
    o.toDos?.push(testRepoToDo(answer));
    return { say: `${keep} ${more}`, take: true };
  });
  // A url is opened as it is typed, through the browser where the page draws its text: one OmniQA cannot read is said now, while another source can still be given.
  const docPages = pageRenderer();
  const docs = await list({ title: "Documentation", help: "Besides each repository's README.md and docs/: a path or a url on each line, Enter when done (markdown, HTML, text; PDF through pdftotext)." }, d.docs, async (answer) => {
    if (!/^https?:\/\//i.test(answer)) return undefined;
    const problem = await docLinkProblem(answer, { render: docPages.render });
    if (problem === undefined) return undefined;
    const instead = "save the page as a PDF or markdown file in this folder and give its path instead.";
    return { say: `${answer} ${problem}, so OmniQA can't read it. ${/^(answered|could not)/.test(problem) ? `Check the url, or ${instead}` : `${instead.charAt(0).toUpperCase()}${instead.slice(1)}`}`, take: false };
  }).finally(() => docPages.close());
  next("CI");
  const ci = await choice({ title: "CI of this project's repository", help: CI_CHOICES.join(", ") }, CI_CHOICES, (o.ciFlag as Ci | undefined) ?? ciDefault(repos, o.remote));
  const runnerTags = ci === "gitlab" ? await askUntil(RUNNER_TAGS_QUESTION, d.runnerTags?.join(", ") ?? "none", runnerTagsOf, `please answer ${RUNNER_TAGS_HINT}: ${RUNNER_TAG_IS}`) : [];
  const pages = ci === "none" ? false : await yes(PAGES_QUESTION[ci], d.pages);
  next("What to test");
  // e2e is always on: the one question says whether API tests come with it.
  const kinds = await askUntil(KINDS_QUESTION, [d.api ? "2" : "", d.visual !== undefined ? "3" : ""].filter((k) => k !== "").join(" ") || "1", kindsOf, "please answer 1, 2 or 3, several as 2 3, or with the names e2e, api and visual");
  const api = kinds.api;
  const devices = await askUntil(devicesQuestion("e2e"), devicesKey(d.devices), devicesOf, DEVICES_HINT);
  const visualPages = kinds.visual ? await askUntil(VISUAL_PAGES_QUESTION, d.visual?.sitemap === false ? "2" : "1", visualPagesOf, "please answer 1 for the sitemap or 2 for a list") : undefined;
  // Asked in the order they are written here: the pages, their devices, where they run.
  const visual = visualPages === undefined ? undefined : { ...visualPages, devices: await askUntil(devicesQuestion("visual"), devicesKey(d.visual?.devices), devicesOf, DEVICES_HINT), docker: await askUntil(VISUAL_WHERE_QUESTION, d.visual?.docker === true ? "2" : "1", visualDockerOf, VISUAL_WHERE_HINT) };
  const apps: Answers["apps"] = {};
  const platforms = (await ask({ title: "Native apps", help: `none, or platforms among ${DEVICE_PLATFORMS.join(", ")}` }, Object.keys(d.apps).join(", ") || "none")).toLowerCase();
  for (const platform of platforms.split(/[,\s]+/).filter((p): p is DevicePlatform => DEVICE_PLATFORMS.includes(p as DevicePlatform))) {
    const app = await ask({ title: `${platform} app`, help: "A bundle id, package name or build path." }, d.apps[platform]?.app ?? "");
    if (app === "") continue;
    const runner = await choice({ title: `${platform} runner`, choices: [{ key: "local", text: "simulators and emulators on this machine" }, { key: "remote", text: "a host running agent-device proxy, e.g. a Linux VPS with KVM for Android or a Mac mini for iOS" }, { key: "cloud", text: "a device cloud agent-device supports" }] }, RUNNERS, d.apps[platform]?.runner ?? "local");
    const entry: AppAnswer = { app, runner };
    if (runner === "remote") entry.url = await ask({ title: `${platform} proxy url`, help: "The token goes in .env as AGENT_DEVICE_DAEMON_AUTH_TOKEN." }, d.apps[platform]?.url ?? "https://devices.example.com/agent-device");
    if (runner === "cloud") entry.provider = await ask({ title: `${platform} cloud provider`, help: "browserstack, aws-device-farm, testmu, limrun" }, d.apps[platform]?.provider ?? "browserstack");
    apps[platform] = entry;
  }
  // No question about accounts: the plan stage looks for them in the repository and the documents, and asks before it adds one.
  // Those an older interview stored stay in the answers, and init writes them to .omniqa/test-accounts.yaml.
  const accounts = d.accounts;
  next("Models");
  // The number, the name, or the config's own provider names (openai-compatible: another API).
  const pick = (answer: string): ProviderChoice | undefined => {
    const a = answer.toLowerCase();
    return /^\d$/.test(a) ? CHOICES[Number(a) - 1] : a === "openai-compatible" ? OTHER : CHOICES.find((c) => c.name === a);
  };
  const flagged = choiceOf(d.provider, d.baseUrl);
  const chosen = await askUntil({ title: "Model provider", choices: CHOICES.map((c, i) => ({ key: String(i + 1), text: c.label })) }, String(CHOICES.indexOf(flagged) + 1), pick, `please answer a number from 1 to ${CHOICES.length}`);
  // The flags' own choice keeps their url, key name and models.
  const same = chosen === flagged;
  const provider = chosen.provider;
  let baseUrl = same ? d.baseUrl : chosen.baseUrl;
  let keyEnv = same ? d.keyEnv : chosen.keyEnv;
  // Another API's url and key name are asked: the name only, never the key (it goes in .env).
  if (chosen === OTHER) {
    baseUrl = await askUntil({ title: "API base url" }, baseUrl ?? "", (u) => (/^https?:\/\/\S+$/.test(u) ? u : undefined), "the API's base url, starting with http:// or https:// (e.g. http://localhost:11434/v1)");
    keyEnv = await askUntil({ title: "Key env var name", help: "The name only; the key itself goes in .env" }, keyEnv, (n) => (ENV_NAME.test(n) ? n : undefined), keyEnvHint(OTHER.keyEnv));
  }
  // A model answer is an id and an effort: the brackets show both, as Enter writes them.
  const modelOf = (answer: string): ModelAnswer | undefined => {
    const [model = "", word, ...rest] = answer.split(/\s+/);
    const effort = word?.toLowerCase() as Effort | undefined;
    if (model === "" || rest.length > 0 || (effort !== undefined && !EFFORTS.includes(effort))) return undefined;
    return effort === undefined ? { model } : { model, effort };
  };
  const shown = (def: ModelAnswer): string => (def.effort === undefined ? def.model : `${def.model} ${def.effort}`);
  const MODEL_HINT = `please answer a model id and, optionally, an effort: ${EFFORTS.join(", ")}`;
  // The roles as rows of one block: the role, what it does, its answer.
  const roleW = Math.max(...Object.keys(ROLE_DOES).map((r) => r.length));
  const doesW = Math.max(...Object.values(ROLE_DOES).map((t) => t.length));
  const askRole = (role: keyof typeof ROLE_DOES, def: ModelAnswer): Promise<ModelAnswer> => until(`${role} model and effort`, `    ${bold(role.padEnd(roleW))}  ${dim(ROLE_DOES[role].padEnd(doesW))}${promptLine(shown(def))}`, shown(def), modelOf, MODEL_HINT);
  say(["", ...questionLines({ title: "Model and effort of each role", help: `Effort: ${EFFORTS.join(", ")}. Without one, the model's own default.` })]);
  const suggested: Answers["models"] = same ? d.models : chosen.models ?? { default: { model: "" } };
  const defaultModel = await askRole("default", suggested.default);
  const models: Answers["models"] = { default: defaultModel };
  for (const role of MODEL_ROLES) {
    const answer = await askRole(role as keyof typeof ROLE_DOES, suggested[role] ?? defaultModel);
    // a role answered like default falls back to it, so it is not written
    if (answer.model !== defaultModel.model || answer.effort !== defaultModel.effort) models[role] = answer;
  }
  // With visual tests, their roles: Enter keeps a role's own model on OpenRouter; an answer like it is not written, so it stays that line.
  if (visual !== undefined) {
    for (const role of VISUAL_ROLES) {
      const own = VISUAL_MODELS[role];
      const answer = await askRole(role, (same ? d.models[role] : undefined) ?? own);
      if (answer.model !== own.model || answer.effort !== own.effort) models[role] = answer;
    }
  }
  next("Last details");
  const testId = await ask({ title: "Test id attribute" }, d.testId);
  // Nothing opens a link in a note: said as it is typed, with where a repository or a page is read.
  const notes = await list({ title: "Anything else the agents should know?", help: "A note on each line, Enter when done, e.g. production signs in through Google only. Written to .omniqa/instructions.md, which every model prompt carries." }, d.notes, async (answer) => (/https?:\/\//i.test(answer) ? { say: `Notes are not opened, so the agents read this link as text. List a repository under repos: or test_repos:, or a page under docs:, in ${PRODUCT_FILE}: omniqa plan reads them.`, take: true } : undefined));
  const a: Answers = { name, environments, repos, docs, api, devices, apps, accounts, provider, keyEnv, models, testId, ci, pages, notes };
  if (visual !== undefined) a.visual = visual;
  if (runnerTags.length > 0) a.runnerTags = runnerTags;
  if (testRepos.length > 0) a.testRepos = testRepos;
  if (changelog !== undefined) a.changelog = changelog;
  if (deployFrom !== undefined) a.deployFrom = deployFrom;
  if (baseUrl !== undefined) a.baseUrl = baseUrl;
  return a;
}

const modelLine = (a: Answers, m: ModelAnswer): string => {
  const parts = [`provider: ${JSON.stringify(a.provider)}`, `model: ${JSON.stringify(m.model)}`];
  if (a.baseUrl !== undefined) parts.push(`baseUrl: ${JSON.stringify(a.baseUrl)}`);
  // Left out only when the loader would assume it anyway: init's suggestion for an OpenAI-compatible provider is not the loader's default.
  if (a.keyEnv !== DEFAULT_KEY_ENV[a.provider]) parts.push(`apiKeyEnv: ${JSON.stringify(a.keyEnv)}`);
  if (m.effort !== undefined) parts.push(`effort: ${JSON.stringify(m.effort)}`);
  return `{ ${parts.join(", ")} }`;
};

/** An environment's replay line: every device of the e2e tests replays, each by a switch of its own where the model may explore; a replay-only environment has one value for all of them. */
const replayLine = (explore: boolean, devices: string[], pad = "    "): string => `${pad}replay: ${`${explore ? `{ ${devices.map((d) => `${d}: true`).join(", ")} }` : "true"}  `.padEnd(14)}# ${explore ? `${REPLAY_EACH}: ` : ""}${REPLAY}`;

function environmentBlock(e: EnvironmentAnswer, first: boolean, devices: string[]): string {
  const lines = [`  ${e.name}:`, `    url: ${e.url}`];
  lines.push(`    tier: ${e.tier.padEnd(16)}# ${TIER}`);
  // On by default and not asked for: the line is written only where its owner turned it off.
  if (!e.explore) lines.push(`    explore: false        # ${exploreComment(e.name)}`);
  // Without the line every device replays too: it is written so that whoever wants agentic runs (replay: false) finds each device's switch.
  lines.push(replayLine(e.explore, devices));
  if (!e.mutations) lines.push(`    mutations: false      # ${MUTATIONS}`);
  else if (e.tier === "prod") lines.push(`    # mutations: false    # ${MUTATIONS}`);
  if (e.tier === "prod") lines.push(`    # deny: [/checkout, "Delete account"]   # ${DENY}`);
  if (e.tier === "prod") lines.push("    # api: { mode: page }   # API tests go through a page that opened the url first (the production default; a host behind bot management serves browsers only); request is the dev default");
  if (first) {
    lines.push("    # httpAuth: { username: preview, password: $STAGING_PASSWORD }   # the site sits behind an HTTP sign-in (a staging server's prompt): answered on this environment's host alone, the password by a variable's name", "    # ownCertificate: true  # the site's certificate is its own (self-signed, an authority this machine does not know): taken for this environment, refused for every other");
    lines.push('    # cookies: [{ name: cookiesAccepted, value: "1" }]   # seeded on every browser context before the first page: what the product stores when its cookie banner is answered', '    # localStorage: [{ key: hideNewsModal, value: "1" }] # likewise for a news or promo modal; values may be $VAR references');
    lines.push("    # apps:                 # the build each device project opens here, by platform (omniqa.config.ts projects with a platform)", "    #   ios: com.example.app", "    #   android: com.example.app");
  }
  return `${lines.join("\n")}\n`;
}

/** The uncommented names of .env.example: CI reads the same names from its secret store. */
export const secretNamesOf = (a: Answers): string[] => [...new Set([a.keyEnv, ...a.accounts.flatMap((acc) => Object.values(acc.fields)), ...(Object.values(a.apps).some((app) => app?.runner !== "local") ? ["AGENT_DEVICE_DAEMON_AUTH_TOKEN"] : [])])];

/** A line under a listed file that asks something of the user: the listing lifts these into its numbered To do. */
const TO_DO = "  ! ";
const toDo = (text: string): string => `${TO_DO}${text}`;
/** The To do of a team's tests read over https with a token of their own: what it reads, where it is made and what it may do. */
function testRepoToDo(url: string): string {
  const host = URL.parse(url)?.hostname;
  const where = host === "github.com"
    ? `${FINE_GRAINED}; Repository access: only ${parseRemote(url)?.path ?? url}; Permissions: Contents: read-only`
    : `the tests' project → Settings → Access tokens → Add new token; role Reporter, scope read_repository${host === "gitlab.com" ? `; ${GITLAB_FREE}` : ""}`;
  return `add ${TEST_REPO_TOKEN}=<token> to .env: a token that reads ${url} (${where}); only this machine reads the team's tests, so CI needs no copy`;
}

/** What init and omniqa add visual say of the pages file: what it names, the hooks note under it, and the list to fill in. */
export const visualPagesListed = (v: { sitemap: boolean }): string[] => [
  `.omniqa/visual-pages.yaml (the pages visual tests capture: ${v.sitemap ? "every page of the product's /sitemap.xml" : "the pages listed in it, the start page to begin with"})`,
  `  ${HOOKS_NOTE}`,
  ...(v.sitemap ? [] : [toDo("list the pages visual tests capture under pages: in .omniqa/visual-pages.yaml")]),
];
/**
 * The To do of the visual tests' schedule, for init and omniqa add visual: the times where the pages file has none, the Slack
 * webhook where the environment lacks it, and what runs them: omniqa serve on this machine, or Docker on this one or another,
 * whose Chrome does not match the baselines taken here.
 */
export async function scheduleToDos(cwd: string, webhookEnv: string, docker = false): Promise<string[]> {
  const file = await readVisualPages(cwd).catch(() => undefined);
  const schedule = file?.schedule ?? {};
  return [
    ...(Object.values(schedule).some((times) => times.length > 0) ? [] : [`set when the visual tests run: schedule: in .omniqa/visual-pages.yaml, each project's times of day, as ${file?.devices?.[0] ?? "desktop"}: [10:30]`]),
    ...(runEnv(cwd, { heal: false })[webhookEnv] ? [] : [`add ${webhookEnv}=<url> to .env: a Slack message after each scheduled run; api.slack.com/apps → Create New App → Incoming Webhooks → Activate → Add New Webhook to Workspace → pick the channel → copy the URL`]),
    ...(docker
      ? [
          "Docker on the machine that runs the visual tests, this one or another: Docker Desktop on a Mac or Windows, Docker Engine on Linux (docs.docker.com/get-started/get-docker)",
          "another machine: git clone this project's repository there, and copy .env to its folder",
          ...(existsSync(join(cwd, VISUAL_DIR)) ? ["rm -rf .omniqa/visual   # with Docker on this machine: the baselines taken here outside it do not match its Chrome, and its first run takes its own"] : []),
          `docker compose -f ${COMPOSE_FILE} up -d   # in the project's folder there: it runs the schedule, starts again with Docker and serves the reports on http://127.0.0.1:8788 (docs/install.md: Visual tests in Docker)`,
        ]
      : ["omniqa serve   # keep it running on this machine: it runs the schedule and serves the reports with Accept"]),
  ];
}

/** Where omniqa serve runs in Docker: written by omniqa init, and by omniqa add visual for the answer Docker where it is missing. */
export const COMPOSE_FILE = ".omniqa/serve/compose.yaml";
/** The image each release publishes (.github/workflows/release.yml names it too): the release's download for Linux, its Chrome for Testing and fonts. */
const IMAGE = "ghcr.io/iaros-iaros/omniqa";
const { version: VERSION } = createRequire(import.meta.url)("../../package.json") as { version: string };
/** The zone of this machine's clock, as Intl names it: what the schedule's times are on, whichever machine runs them. */
export const machineZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * .omniqa/serve/compose.yaml: omniqa serve on the image of the OmniQA that wrote it, as a compose project named after the
 * product (compose would name every one serve, after the folder), the project's folder mounted, the reports published on the
 * machine's 127.0.0.1 alone, and the webhooks' port where the project has a changelog.
 */
export function composeText(o: { name: string; webhooks: boolean }): string {
  const project = o.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  return `# omniqa serve in Docker: the visual tests at their times with their reports, and the change webhooks where omniqa.config.ts
# has a changelog. On the machine that runs them (this one, or another with a clone of this repository and its .env), in the
# project's folder:
#   docker compose -f ${COMPOSE_FILE} up -d
# It starts again with Docker; docker compose -f ${COMPOSE_FILE} logs -f shows what it does. The folder is mounted, not
# copied: a git pull reaches the next run, .env is read from it, and the baselines stay in .omniqa/visual/. The reports open
# on that machine at http://127.0.0.1:8788; OMNIQA_REPORT_URL and OMNIQA_REPORT_PASSWORD in .env open them elsewhere.
# The image is the OmniQA that wrote this file, with its Chrome for Testing and fonts for every script: a new tag is another
# Chrome, whose pictures may differ from the baselines. Docker takes the image of the machine's processor: Intel and AMD
# (linux/amd64) or ARM (linux/arm64).
name: omniqa-${project}
services:
  omniqa:
    image: ${IMAGE}:${VERSION}
    init: true
    restart: unless-stopped
    volumes:
      - ../..:/app
    ports:
      - 127.0.0.1:8788:8788
${o.webhooks ? "      - 8787:8787\n" : ""}`;
}
/** What init and omniqa add visual say of the compose file. */
export const COMPOSE_LINE = "omniqa serve in Docker, on this machine or another: docker compose -f .omniqa/serve/compose.yaml up -d";
/** What GITLAB_TOKEN is: the token of a project where the plan has one, which gitlab.com's Free plan does not. */
const GITLAB_TOKEN_IS = "a project access token with the api and write_repository scopes; on gitlab.com's Free plan, which has none, a personal access token";
/** Where the CI secrets go, by host: the listing's second line under the CI file, and a Next step. */
const secretsWhere = (ci: Ci, names: string[]): { under: string; names: string; note: string } | undefined =>
  ci === "github" ? { under: SECRETS_PAGE.github, names: names.join(", "), note: "GITHUB_TOKEN comes from Actions" }
  : ci === "gitlab" ? { under: SECRETS_PAGE.gitlab, names: [...names, "GITLAB_TOKEN"].join(", "), note: GITLAB_TOKEN_IS }
  : undefined;
/**
 * The listing lines of a file init wrote: a CI file says what it does, then what it asks of the user (toDo: which secrets to add where and which
 * settings to flip). With a changelog the three setup steps under the listing say the secrets, so those lines are left out: nothing twice on one screen.
 */
const described = (rel: string, ci: Ci, names: string[], pages: boolean, changelog: Answers["changelog"], tiered: { tiers: CiTier[]; notes: string[] } = { tiers: [], notes: [] }): string[] => {
  if (rel === COMPOSE_FILE) return [`${rel} (${COMPOSE_LINE})`];
  const where = secretsWhere(ci, names);
  if (where === undefined) return [rel];
  const note = tiered.notes.map((line) => `  ${line}`);
  const tier = tiered.tiers.find((t) => rel.endsWith(tierWorkflow(t.tier)) || rel === tierCi(t.tier));
  if (tier !== undefined) return [`${rel} (the ${tier.tier} tier's tests, a job per type (${tier.kinds.join(", ")}) and under e2e a job per group of tests; ${ci === "github" ? "omniqa.yml starts it" : "the child pipeline its job in gitlab-ci.yml starts"})`];
  const group = tiered.tiers.find((t) => rel === groupJobsFile(t.tier));
  if (group !== undefined) return [`${rel} (what the job of a group of the ${group.tier} tier's e2e tests runs)`];
  const secrets = changelog === undefined ? [toDo(`add under ${where.under}: ${where.names} (${where.note})`)] : [];
  if (rel.endsWith(".github/workflows/omniqa-deploy.yml")) return [`${rel} (after a product deploy: the suite on the deployed environment, the failures posted and fixed, the knowledge where the change lands; set up below)`];
  if (rel.endsWith(WRITE_WORKFLOW)) return [`${rel} (the tests you tick on a pull request OmniQA opened are written into it)`];
  if (rel.endsWith(".github/workflows/omniqa.yml")) return [`${rel} (the tests on every push that touches a test file, and by hand from the Actions tab; heals come back as a commit, or a pull request on a protected branch)`, ...note, ...secrets, ...(changelog === undefined ? [toDo("allow GitHub Actions to create and approve pull requests under Settings → Actions → General → Workflow permissions (heals come as pull requests on a protected branch or from a production environment)")] : [])];
  if (rel.endsWith(".github/workflows/omniqa-pages.yml")) return [`${rel} (the scheme page on GitHub Pages after every push to the default branch that changes it)`, toDo("enable Pages under Settings → Pages with GitHub Actions as the source; the site is public unless the organization is on GitHub Enterprise")];
  if (rel === ".omniqa/ci/gitlab-ci.yml") return [`${rel} (the tests on every push and merge request that touches a test file, and by hand with New pipeline (Build → Pipelines); heals come back through GITLAB_TOKEN${changelog !== undefined ? "; after a product deploy, the suite, the healer and the knowledge through the omniqa deploy job; set up below; the tests you tick on a merge request OmniQA opened are written into it by the manual omniqa write selected job" : ""}${pages ? "; the scheme page on GitLab Pages after every push to the default branch that changes it" : ""})`, ...note, ...secrets, ...(changelog === undefined ? [toDo("protect each branch the tests run on under Settings → Repository → Protected branches, and keep Protect variable ticked on the variables (GitLab gives them only to a protected branch's pipelines)")] : []), ...(pages ? [toDo("who sees the Pages site is set under Settings → General → Visibility, project features, permissions: project members, or everyone")] : [])];
  return [rel];
};

/** A file's name is its own column up to this width; a longer head keeps its line, what it is under it. */
const HEAD_MAX = 34;
/**
 * What init says once the files are written: the listing as two columns (each file and what it is, a note of a file under it), then what the
 * files ask of the user as a numbered list. An entry is `path (what it is)`, a sentence, or a line under the entry before it (two spaces: a
 * note; TO_DO: a thing to do).
 */
export function readyLines(name: string, listed: string[], w = width()): string[] {
  const todos = listed.filter((entry) => entry.startsWith(TO_DO)).map((entry) => entry.slice(TO_DO.length));
  const rows = listed.filter((entry) => !entry.startsWith(TO_DO)).map((entry) => {
    if (entry.startsWith("  ")) return { head: "", text: entry.trim(), note: true };
    const m = entry.endsWith(")") ? /^(.*?) \((.*)\)$/s.exec(entry) : null;
    // `what failed: why (what follows)` is a sentence, not a file and what it is.
    return m === null || (m[1] as string).includes(": ") ? { head: entry, text: "", note: false } : { head: m[1] as string, text: m[2] as string, note: false };
  });
  const column = Math.max(0, ...rows.filter((r) => !r.note && r.text !== "" && r.head.length <= HEAD_MAX).map((r) => r.head.length));
  const at = 4 + column + 2;
  const under = (text: string, paint: (line: string) => string): string[] => wrap(text, w - at).map((line) => `${" ".repeat(at)}${paint(line)}`);
  const lines = ["", rule(w), `${good("✔")} ${bold(`OmniQA project ready for ${name}.`)}`, "", `  ${bold("Written")}`];
  for (const r of rows) {
    if (r.note) lines.push(...wrap(r.text, w - at - 2).map((line, i) => `${" ".repeat(at)}${i === 0 ? dim("→") : " "} ${line}`));
    // A sentence (a file kept as it was, an install that failed) takes the whole width.
    else if (r.text === "") lines.push(...wrap(r.head, w - 6).map((line, i) => (i === 0 ? `    ${/\s/.test(r.head) ? line : key(line)}` : `      ${line}`)));
    else if (r.head.length > column) lines.push(`    ${key(r.head)}`, ...under(r.text, dim));
    else {
      const [first = "", ...more] = wrap(r.text, w - at);
      lines.push(`    ${key(r.head.padEnd(column))}  ${dim(first)}`, ...more.map((line) => `${" ".repeat(at)}${dim(line)}`));
    }
  }
  if (todos.length > 0) lines.push("", `  ${bold("To do")}  ${dim("nothing here stops init")}`, ...table(todos.map((text, i) => [String(i + 1), text]), { paint: [todo], width: w }));
  return [...lines, ""];
}

/** Where the project sits in its repository: `root` leads from the project to the repository root ("" when they coincide), `dir` from the root to the project. */
export interface RepoPlace {
  root: string;
  dir: string;
}

/** Where `cwd` sits in its repository; a folder in no repository is its own root. */
export async function placeOf(cwd: string): Promise<RepoPlace> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  if (top === undefined) return { root: "", dir: "" };
  const here = await realpath(cwd);
  return { root: relative(here, top).split(pathSep).join("/"), dir: relative(top, here).split(pathSep).join("/") };
}

/** A comment at the head of a CI file: sentences wrapped to the files' width, each line behind its #. */
const comment = (text: string): string => wrap(text, 118).map((line) => `# ${line}`).join("\n");
// ponytail: a push or merge request runs the tests only when it touches a test file; everything else (recordings, the config, the knowledge, a README) waits for a run by hand. Widen the list here if a project wants more.
const RUN_ON = (dir: string): string[] => [`${dir}tests/**/*.ts`];
/**
 * The CI files of `a.ci`, keyed by their path relative to the project, the main file first: the GitHub workflows at the
 * repository root, the GitLab files under .omniqa/ci (the including .gitlab-ci.yml is init's, since one of the user's may
 * exist). The main file has a job per tier of `ciTiers`, which only starts the tier's own file; a tier's file has a job per
 * test type, each on its own, and its e2e job is a job per group of the tier's e2e tests (a matrix on GitHub; on GitLab a
 * pipeline the job before it writes, of the hidden job in a file beside the tier's).
 */
/**
 * A GitHub job's step that keeps a failed run's report page in one file as an artifact of its own: one that is a single file,
 * not a zip, opens in the browser from the run's page, and is named as the file is.
 */
const onePage = (path: string): string => `      - if: failure()
        uses: actions/upload-artifact@v7
        with:
          path: ${path}
          archive: false
          if-no-files-found: ignore
`;

// ponytail: a tier's file stays on disk when the tier goes (its last environment removed, or moved to this machine): nothing starts it then. Remove it when a project is misled by one.
export function ciFiles(a: Answers, place: RepoPlace, secretNames: string[]): Record<string, string> {
  const at = place.root === "" ? "" : `${place.root}/`;
  const dir = place.dir === "" ? "" : `${place.dir}/`;
  const { tiers } = ciTiers(a);
  /** The kinds of test a deploy's sync can run, each with its page. */
  const deployKinds: CiTier["kinds"] = ["e2e", ...(a.api ? (["api"] as const) : [])];
  if (a.ci === "github") {
    const workdir = place.dir === "" ? "" : `    defaults:\n      run:\n        working-directory: ${place.dir}\n`;
    const secrets = secretNames.map((n) => `          ${n}: \${{ secrets.${n} }}\n`).join("");
    /**
     * The job that lists the groups of a tier's e2e tests, for the e2e job to run once for each: a matrix takes its values
     * from a job that ended before it. It reads the repository, changes nothing and runs no test, so it has no browser.
     */
    const groupsJob = (t: CiTier): string => `  e2e-groups:
    name: e2e groups
    runs-on: ubuntu-latest
    permissions:
      contents: read       # it lists the groups and changes nothing
${workdir}    outputs:
      groups: \${{ steps.groups.outputs.groups }}
    steps:
      - uses: actions/checkout@v7
${GITHUB_INSTALL_OMNIQA}
      - id: groups
        run: ${ciCommand(t, "e2e", true)}
        env:
${secrets}`;
    /**
     * A test job of a tier's workflow. The e2e job is a job for each group of the tier's e2e tests, named as its group is;
     * the group reaches the command as a variable, never as text of the script. Only an e2e run changes a recording, so only
     * a group's job can push: an API job reads the repository.
     */
    const testJob = (t: CiTier, kind: "e2e" | "api"): string => {
      const named = kind === "e2e" ? "e2e-${{ matrix.group.slug }}" : kind;
      return `  ${kind}:
${kind === "e2e" ? "    name: ${{ matrix.group.name }}\n    needs: e2e-groups\n    strategy:\n      fail-fast: false\n      matrix:\n        group: ${{ fromJSON(needs.e2e-groups.outputs.groups) }}\n" : ""}    runs-on: ubuntu-latest
${kind === "e2e" ? "" : "    permissions:\n      contents: read       # an API test heals and records nothing: there is nothing to commit\n"}${workdir}    steps:
      - uses: actions/checkout@v7
${GITHUB_INSTALL}
      - run: ${ciCommand(t, kind)}
        env:
${kind === "e2e" ? "          OMNIQA_GROUP: ${{ matrix.group.name }}\n" : ""}${secrets}${kind === "e2e" ? "          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n" : ""}      - if: failure()
        uses: actions/upload-artifact@v7
        with:
          name: omniqa-${t.tier}-${named}-results
          path: |
            ${dir}report
            !${dir}report/omniqa-${t.tier}-${named}-report.html
            ${dir}test-results
            ${dir}.omniqa/runs
          if-no-files-found: ignore
${onePage(`${dir}report/omniqa-${t.tier}-${named}-report.html`)}`;
    };
    /** A tier's artifacts by kind, a group's with a word where its name stands. */
    const kept = (t: CiTier, what: string): string => t.kinds.map((kind) => `omniqa-${t.tier}-${kind === "e2e" ? "e2e-<group>" : kind}-${what}`).join(", ");
    /** A tier's workflow: a job per test type, each on its own, and before the e2e one the job that lists its groups; the main workflow calls it, and nothing else starts it. */
    const tierFile = (t: CiTier): string => `${comment(`OmniQA: the ${t.tier} tier's tests, a job for each test type (${t.kinds.join(", ")}), and under the e2e job a job for each group of its tests. omniqa.yml starts this workflow on a push that touches a test file and by hand; it never starts on its own. A test's group is its first tag (@auth; untagged where it carries none): the e2e groups job lists them (omniqa test ${t.tier} e2e --groups), and the e2e job then runs once for each, named as the group is, so a long suite is many short jobs. None stops when another fails. Only a group's job can push, since only an e2e run changes a recording: what it healed is ${t.tier === "prod" ? "a pull request" : "committed on the branch under test, or a pull request when the branch is protected"}: one for the run, which the first group to heal opens and the others add to (allow GitHub Actions to create and approve pull requests under Settings → Actions → General → Workflow permissions). A failed job keeps its screenshots, report and transcripts as its artifact (${kept(t, "results")}), and its report's page as one more, one file that opens in the browser (${kept(t, "report.html")}). Every secret below has the name and the value it has in .env (Settings, Secrets and variables, Actions). ${INSTALL_COMMENT}`)}
name: omniqa ${t.tier}
on:
  workflow_call:
jobs:
${groupsJob(t)}${t.kinds.map((kind) => testJob(t, kind)).join("")}`;
    return {
      [`${at}${TEST_WORKFLOW}`]: `${comment(`OmniQA: the tests on every push that touches a test file (tests/**/*.ts), and by hand from the Actions tab (Run workflow); anything else, a README, the recordings, the config or the knowledge, runs nothing on its own. A pull request is checked by the run of its branch's push: a pull_request trigger beside it would run the branch twice, the second time on GitHub's merge commit, which a heal must not be committed on. This workflow runs nothing itself: each job below starts a tier's workflow (${tiers.map((t) => `omniqa-${t.tier}.yml`).join(", ")}), whose jobs are the test types. The rights below are the most a job there can have: one that commits nothing says contents: read.`)}
name: omniqa
on:
  push:
    paths:
${RUN_ON(dir).map((p) => `      - ${p}\n`).join("")}  workflow_dispatch:
permissions:
  contents: write        # what a run healed is committed on the branch under test
  pull-requests: write   # or opened as a pull request when the branch is protected or the tier is prod
jobs:
${tiers.map((t) => `  ${t.tier}:\n    uses: ./${tierWorkflow(t.tier)}\n    secrets: inherit\n`).join("")}`,
      ...Object.fromEntries(tiers.map((t) => [`${at}${tierWorkflow(t.tier)}`, tierFile(t)])),
      ...(a.changelog === undefined ? {} : { [`${at}.github/workflows/omniqa-deploy.yml`]: `${comment(`OmniQA: after a product deploy. The product's deploy pipeline starts this workflow (repository_dispatch omniqa-deploy, a curl with no payload); it runs the suite on the deployed environment, posts the failures to the team channel and fixes them behind the reviewers, rewrites the knowledge where the change lands and commits what it changed (a pull request on a production environment or a protected branch; nothing when no test changed). The run is red when a test ended as a regression or still fails. Run workflow in the Actions tab runs it by hand. The three setup steps (secrets, the product's hook, a first run): omniqa doctor. A failed run keeps its screenshots, report and transcripts as the omniqa-deploy-results artifact, and each page of its report as one more, one file that opens in the browser (${deployKinds.map((kind) => `omniqa-sync-${kind}-report.html`).join(", ")}). ${INSTALL_COMMENT}`)}
name: omniqa deploy
on:
  repository_dispatch:
    types: [omniqa-deploy]
  workflow_dispatch:
    inputs:
      sha:
        description: "The product commit that was deployed (default: the head of main)"
        required: false
      environment:
        description: "Its environment in .omniqa/product.yaml (default: ${deployEnvironment(a)})"
        required: false
permissions:
  contents: write
  pull-requests: write
concurrency:
  group: omniqa-deploy
  cancel-in-progress: false
jobs:
  deploy:
    runs-on: ubuntu-latest
${place.dir === "" ? "" : `    defaults:\n      run:\n        working-directory: ${place.dir}\n`}    steps:
      - uses: actions/checkout@v7
${GITHUB_INSTALL}
      - run: omniqa sync --suite --to "$OMNIQA_SHA" --env "$OMNIQA_ENV"
        env:
          OMNIQA_SHA: \${{ github.event.client_payload.sha || inputs.sha }}
          OMNIQA_ENV: \${{ github.event.client_payload.environment || inputs.environment }}
${secretNames.map((n) => `          ${n}: \${{ secrets.${n} }}\n`).join("")}          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          PRODUCT_REPO_TOKEN: \${{ secrets.PRODUCT_REPO_TOKEN }}
          SLACK_WEBHOOK_URL: \${{ secrets.SLACK_WEBHOOK_URL }}
      - if: failure()
        uses: actions/upload-artifact@v7
        with:
          name: omniqa-deploy-results
          path: |
            ${dir}report
            !${dir}report/omniqa-sync-*-report.html
            ${dir}test-results
            ${dir}.omniqa/runs
          if-no-files-found: ignore
${deployKinds.map((kind) => onePage(`${dir}report/omniqa-sync-${kind}-report.html`)).join("")}`, [`${at}${WRITE_WORKFLOW}`]: writeWorkflow(place, secretNames) }),
      ...(a.pages ? { [`${at}.github/workflows/omniqa-pages.yml`]: `# OmniQA: the product scheme page (${place.dir === "" ? "" : `${place.dir}/`}.omniqa/knowledge/scheme.html, written with the README) on GitHub Pages after every push to the default
# branch that changes it. Enable Pages under Settings → Pages with GitHub Actions as the source. The site is public unless the
# organization is on GitHub Enterprise, and a private repository needs a paid plan; delete this file to stop publishing.
name: omniqa pages
on:
  push:
    paths: [${place.dir === "" ? "" : `${place.dir}/`}.omniqa/knowledge/scheme.html, .github/workflows/omniqa-pages.yml]
  workflow_dispatch:
permissions:
  contents: read
  pages: write
  id-token: write
concurrency:
  group: omniqa-pages
  cancel-in-progress: true
jobs:
  pages:
    if: github.ref_name == github.event.repository.default_branch
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: \${{ steps.deploy.outputs.page_url }}
    steps:
      - uses: actions/checkout@v7
      - run: mkdir _site && cp ${place.dir === "" ? "" : `${place.dir}/`}.omniqa/knowledge/scheme.html _site/index.html
      - uses: actions/upload-pages-artifact@v5
      - id: deploy
        uses: actions/deploy-pages@v5
` } : {}),
    };
  }
  if (a.ci === "gitlab") {
    const cd = place.dir === "" ? "" : `    - cd ${place.dir}\n`;
    /** The runners that take a job, where the project named their tags: on every job but a tier's, which starts a pipeline and runs on none. */
    const tags = gitlabTags(a.runnerTags);
    /**
     * When the tests run: by hand, for a merge request or a push that touches a test file, once for a branch with an open
     * merge request; never in a pipeline the deploy job runs in, and never for a push to a branch of OmniQA's own
     * (omniqa/…): GitLab counts every file of a new branch as changed, so the branch a run pushed what it healed to would
     * start the tests again, on the first job's commit, while the run's other jobs are still adding theirs.
     */
    const rules = `${a.changelog === undefined ? "" : `    - if: $CI_PIPELINE_SOURCE == "trigger" || $CI_PIPELINE_SOURCE == "pipeline"\n      when: never\n    - if: $OMNIQA_ENV || $OMNIQA_SHA\n      when: never\n`}    - if: $CI_PIPELINE_SOURCE == "web"
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
      changes:
${RUN_ON(dir).map((p) => `        - ${p}\n`).join("")}    - if: $CI_COMMIT_BRANCH && $CI_OPEN_MERGE_REQUESTS
      when: never
    - if: $CI_COMMIT_BRANCH =~ /^omniqa\\//
      when: never
    - if: $CI_COMMIT_BRANCH
      changes:
${RUN_ON(dir).map((p) => `        - ${p}\n`).join("")}`;
    /** A job of a child pipeline: without a rule it is left out of the pipeline a merge request started, and the child's own source is always this one. */
    const CHILD = '    - if: $CI_PIPELINE_SOURCE == "parent_pipeline"\n';
    /** A tier's job: it starts the tier's child pipeline and runs nothing. The child's source is always parent_pipeline, so the parent's is handed down (isScheduled reads it). */
    const trigger = (t: CiTier): string => `omniqa ${t.tier}:
  rules:
${rules}  variables:
    OMNIQA_PIPELINE_SOURCE: $CI_PIPELINE_SOURCE
  trigger:
    include:
      - local: ${dir}${tierCi(t.tier)}
    strategy: depend
`;
    /** What a job a runner takes starts with (the image, the runners' tags, the rule of a child pipeline's job), and what a failed test job keeps. */
    const runs = `  image: ${GITLAB_IMAGE}\n${tags}  rules:\n${CHILD}  before_script:\n`;
    const results = `  artifacts:\n    when: on_failure\n    paths:\n      - ${dir}report\n      - ${dir}test-results\n      - ${dir}.omniqa/runs\n`;
    /** The api job of a tier's child pipeline: an API test heals and records nothing, so it is not set up to push. */
    const apiJob = (t: CiTier): string => `api:\n${runs}${GITLAB_INSTALL}\n  script:\n${cd}    - ${ciCommand(t, "api")}\n${results}`;
    /**
     * The e2e jobs of a tier's child pipeline. A trigger job runs no script, so the groups are listed by a job before it,
     * which writes the pipeline of their jobs; the e2e job starts that pipeline and is green or red as it is. What the tier's
     * job handed down (the source of the pipeline) goes on to the groups' jobs: a trigger forwards it only where it says so.
     * The job that lists runs no test: it has OmniQA without its browser.
     */
    const e2eJobs = (t: CiTier): string => `e2e groups:
${runs}${GITLAB_INSTALL_OMNIQA}
  script:
${cd}    - ${ciCommand(t, "e2e", true)}
  artifacts:
    paths:
      - ${dir}${groupsPipelineFile(t.tier)}

e2e:
  rules:
${CHILD}  needs:
    - e2e groups
  trigger:
    include:
      - artifact: ${dir}${groupsPipelineFile(t.tier)}
        job: e2e groups
    strategy: depend
    forward:
      pipeline_variables: true
`;
    /** What a group's job runs: the hidden job the pipeline of the groups gives each group. Only an e2e run changes a recording, so it is set up to push. */
    const groupFile = (t: CiTier): string => `${comment(`OmniQA: what the job of a group of the ${t.tier} tier's e2e tests runs. The jobs themselves are in no file: the e2e groups job of ${tierCi(t.tier)} writes one for each group the tier's tests have, each this job with its group in OMNIQA_GROUP, so what every group's job runs on (the image, the runners, a variable) is changed here. A group's job pushes what it healed, since only an e2e run changes a recording: ${t.tier === "prod" ? "a merge request" : "committed on the branch under test, or a merge request when the branch is protected"}: one for the pipeline, which the first group to heal opens and the others add to. The jobs push side by side: one whose push is refused because another's went first makes its commit again on top of it. The job token cannot push, so GITLAB_TOKEN is ${GITLAB_TOKEN_IS}. A failed job keeps its screenshots, report and transcripts as its artifacts, and the last line its run prints is the address of its report's page in one file (omniqa-${t.tier}-e2e-<group>-report.html), which GitLab shows in the browser where its Pages serve job artifacts and offers as a download elsewhere. ${INSTALL_COMMENT}`)}
${GROUP_JOB}:
${runs}${GITLAB_PUSH}
${GITLAB_INSTALL}
  script:
${cd}    - ${ciCommand(t, "e2e")}
${results}`;
    /** A tier's child pipeline: a job per test type, each on its own, and before the e2e one the job that lists its groups. */
    const tierFile = (t: CiTier): string => `${comment(`OmniQA: the ${t.tier} tier's tests, a job for each test type (${t.kinds.join(", ")}), and under the e2e job a job for each group of its tests: the child pipeline the omniqa ${t.tier} job of gitlab-ci.yml starts. A test's group is its first tag (@auth; untagged where it carries none). The e2e groups job lists the groups and writes the pipeline of their jobs (omniqa test ${t.tier} e2e --groups); the e2e job runs nothing itself: it starts that pipeline, where each group has a job named as the group is, and it is green or red as they are. So a long suite is many short jobs, and a group that fails stops no other. What a group's job runs, and what it pushes, is in ${dir}${groupJobsFile(t.tier)}.${t.kinds.includes("api") ? ` The api job starts beside them and pushes nothing; where it fails it keeps its report as its artifacts, and the last line its run prints is the address of its report's page in one file (omniqa-${t.tier}-api-report.html).` : ""} Every variable has the name and the value it has in .env (Settings, CI/CD, Variables): ${[...secretNames, "GITLAB_TOKEN"].join(", ")}. ${INSTALL_COMMENT}`)}
${[e2eJobs(t), ...(t.kinds.includes("api") ? [apiJob(t)] : [])].join("\n")}`;
    return {
      [GITLAB_CI]: `${comment(`OmniQA: the tests on every push and merge request that touches a test file (tests/**/*.ts), and by hand with New pipeline (Build → Pipelines); anything else, a README, the recordings, the config or the knowledge, runs nothing on its own, and neither does a push to a branch of OmniQA's own (omniqa/…), which holds what a run wrote. Included from .gitlab-ci.yml at the repository root. A tier's job below runs nothing itself: it starts the tier's child pipeline (${tiers.map((t) => tierCi(t.tier)).join(", ")}), whose jobs are the test types, and it is green or red as they are (strategy: depend, the word every GitLab takes; mirror came with 18.2). Its card beside the pipeline's graph opens to them.`)}
${tiers.map(trigger).join("\n")}${a.changelog === undefined ? "" : `
# After a product deploy: the product's deploy pipeline starts this one (a pipeline trigger token, a curl with no payload);
# the job runs the suite on the deployed environment, posts the failures to the team channel and fixes them behind the
# reviewers, rewrites the knowledge where the change lands and commits what it changed through GITLAB_TOKEN (a merge request
# on a production environment or a protected branch; nothing when no test changed). The job is red when a test ended as a
# regression or still fails. New pipeline (Build → Pipelines) with a variable OMNIQA_ENV (the
# environment, e.g. ${deployEnvironment(a)}; OMNIQA_SHA names a commit other than the branch head) runs it by hand. The
# three setup steps (variables, the product's hook, a first run): omniqa doctor. One deploy's job at a time
# (resource_group): two that ran side by side each moved the last synced commit, and the one that ended last won.
# A failed job keeps its screenshots, report and transcripts as its artifacts, and the last lines its run prints are
# the address of each page of its report in one file (${deployKinds.map((kind) => `omniqa-sync-${kind}-report.html`).join(", ")}).
omniqa deploy:
  image: ${GITLAB_IMAGE}
${tags}  resource_group: omniqa-deploy
  rules:
    - if: $CI_PIPELINE_SOURCE == "trigger" || $CI_PIPELINE_SOURCE == "pipeline"
    - if: $CI_PIPELINE_SOURCE == "web" && ($OMNIQA_ENV || $OMNIQA_SHA)
  before_script:
${GITLAB_PUSH}
${GITLAB_INSTALL}
  script:
${place.dir === "" ? "" : `    - cd ${place.dir}\n`}    - omniqa sync --suite --to "$OMNIQA_SHA" --env "$OMNIQA_ENV"
  artifacts:
    when: on_failure
    paths:
      - ${place.dir === "" ? "" : `${place.dir}/`}report
      - ${place.dir === "" ? "" : `${place.dir}/`}test-results
      - ${place.dir === "" ? "" : `${place.dir}/`}.omniqa/runs

${writeJobGitlab(place, a.runnerTags)}`}${a.pages ? `
# The product scheme page (${place.dir === "" ? "" : `${place.dir}/`}.omniqa/knowledge/scheme.html, written with the README) on GitLab Pages after every push to the
# default branch that changes it; who sees it is set under Settings → General → Visibility, project features, permissions
# (Pages: project members, or everyone). Delete this job to stop publishing.
pages:
  image: alpine
${tags}  rules:
${a.changelog === undefined ? "" : `    - if: $CI_PIPELINE_SOURCE == "trigger" || $CI_PIPELINE_SOURCE == "pipeline"\n      when: never\n    - if: $OMNIQA_ENV || $OMNIQA_SHA\n      when: never\n`}    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
      changes:
        - ${place.dir === "" ? "" : `${place.dir}/`}.omniqa/knowledge/scheme.html
  script:
    - mkdir -p public && cp ${place.dir === "" ? "" : `${place.dir}/`}.omniqa/knowledge/scheme.html public/index.html
  artifacts:
    paths:
      - public
` : ""}`,
      ...Object.fromEntries(tiers.flatMap((t) => [[tierCi(t.tier), tierFile(t)], [groupJobsFile(t.tier), groupFile(t)]])),
    };
  }
  return {};
}

export function render(a: Answers, place: RepoPlace = { root: "", dir: "" }): Record<string, string> {
  // An executor or a reviewer left on default gets a commented example: a cheaper executor (the suggested model at effort medium), the suggested reviewer.
  const suggestion = choiceOf(a.provider, a.baseUrl).models;
  const examples: Partial<Record<Exclude<Role, "default">, ModelAnswer>> = { executor: { model: (suggestion?.default ?? a.models.default).model, effort: "medium" }, ...(suggestion === undefined ? {} : { reviewer: suggestion.reviewer }) };
  const roleLines = MODEL_ROLES.map((r) => {
    const m = a.models[r] ?? examples[r];
    return m === undefined ? "" : `    ${a.models[r] === undefined ? "// " : ""}${r}: ${modelLine(a, m)},\n`;
  }).join("");
  const visualLines = a.visual === undefined
    ? ""
    : `    // The visual tests: the judge of a changed page, the prober that checks what it says, the confirmer of what the prober saw.\n${VISUAL_ROLES.map((r) => {
      const m = a.models[r];
      return `    ${r}: ${m === undefined ? visualModelLine(r) : modelLine(a, m)},\n`;
    }).join("")}`;
  const visualKey = visualKeyOf(a);
  const platforms = DEVICE_PLATFORMS.filter((p) => a.apps[p] !== undefined);
  // A project for each device the e2e tests or the visual tests were given; the e2e tests' own, with the native apps', are the ones replay names.
  const web = webDevices([...webDevices(a.devices), ...(a.visual === undefined ? [] : webDevices(a.visual.devices))]);
  const off = (d: WebDevice): string => (web.includes(d) ? "" : "// ");
  const replayed = [...webDevices(a.devices), ...platforms];
  const projectLines = platforms.length === 0
    ? '    // { name: "ios", platform: "ios", app: "com.example.app" },\n    // { name: "android", platform: "android", app: "com.example.app", device: "Pixel_9" },\n'
    : platforms.map((p) => `    { name: ${JSON.stringify(p)}, platform: ${JSON.stringify(p)}, app: ${JSON.stringify((a.apps[p] as AppAnswer).app)} },\n`).join("");
  const runners = platforms.filter((p) => (a.apps[p] as AppAnswer).runner !== "local");
  const devicesLines = runners.length === 0
    ? '  // devices: {\n  //   ios: { runner: "remote", url: "https://mac-mini.example/agent-device", tokenEnv: "AGENT_DEVICE_DAEMON_AUTH_TOKEN" },\n  //   android: { runner: "remote", url: "https://vps.example/agent-device", tokenEnv: "AGENT_DEVICE_DAEMON_AUTH_TOKEN" },   // a Linux VPS with KVM\n  //   macos: { runner: "cloud", provider: "browserstack", tokenEnv: "BROWSERSTACK_ACCESS_KEY" },\n  //   linux: { runner: "none" },\n  // },\n'
    : `  devices: {\n${runners.map((p) => {
      const r = a.apps[p] as AppAnswer;
      return `    ${p}: { runner: ${JSON.stringify(r.runner)}${r.url === undefined ? "" : `, url: ${JSON.stringify(r.url)}`}${r.provider === undefined ? "" : `, provider: ${JSON.stringify(r.provider)}`}, tokenEnv: "AGENT_DEVICE_DAEMON_AUTH_TOKEN" },\n`;
    }).join("")}  },\n`;
  const scopeLine = a.visual !== undefined ? `  scope: { e2e: true, api: ${a.api}, visual: true },\n` : a.api ? "  scope: { e2e: true, api: true },\n" : "  // scope: { e2e: true, api: false },\n";
  const productionExample = a.environments.length === 1
    ? `  # production:\n  #   url: https://example.com\n  #   tier: prod          # ${TIER}\n${replayLine(true, replayed, "  #   ")}\n  #   # mutations: false  # ${MUTATIONS}\n  #   # deny: [/checkout, "Delete account"]   # ${DENY}\n`
    : "";
  // The accounts are in .omniqa/test-accounts.yaml, which init adds to and never rewrites: here, their roles.
  const accountLines = `roles: [${[...new Set(a.accounts.map((acc) => acc.role))].join(", ")}]   # the roles of the accounts, which are in ${ACCOUNTS_FILE} (omniqa init looks for them and asks before it adds one)\n`;
  const sources = (a.repos.length === 0 ? "" : `repos:                    # omniqa plan and omniqa ingest map these and read their README.md and docs/: local paths, or git urls cloned shallowly into .omniqa/repos/\n${a.repos.map((r) => `  - ${JSON.stringify(r)}\n`).join("")}`)
    + ((a.testRepos ?? []).length === 0 ? "" : `test_repos:               # the tests your team already has, apart from the product's: omniqa plan reads their titles (nothing is installed or run) and plans each flow they check; local paths, or git urls cloned shallowly into .omniqa/repos/\n${(a.testRepos ?? []).map((r) => `  - ${JSON.stringify(r)}\n`).join("")}`)
    + (a.docs.length === 0 ? "" : `docs:                     # documentation omniqa plan and omniqa knowledge build read besides each repository's README.md and docs/: local files or directories (markdown, HTML, text; PDF through pdftotext) or urls\n${a.docs.map((d) => `  - ${JSON.stringify(d)}\n`).join("")}`);
  const accountEnv = a.accounts.length === 0 ? "# OMNIQA_FREE_EMAIL=\n# OMNIQA_FREE_PASSWORD=\n" : a.accounts.flatMap((acc) => Object.values(acc.fields)).map((v) => `${v}=\n`).join("");
  const deviceToken = runners.length === 0 ? "# AGENT_DEVICE_DAEMON_AUTH_TOKEN=\n" : "AGENT_DEVICE_DAEMON_AUTH_TOKEN=\n";
  const secretNames = secretNamesOf(a);
  const changelogLines = a.changelog === undefined
    ? `  // Where the product's changes come from, for omniqa sync (--to <sha> after a deploy, --poll on a schedule, the webhooks of omniqa serve):\n  // the repository and branch to follow; init writes it when a repos: entry is a GitHub or GitLab url.\n  // changelog: { host: "github", repo: "org/web", branch: "main" },   // PRODUCT_REPO_TOKEN reads a private product repository; webhookSecretEnv: "GITHUB_WEBHOOK_SECRET" for omniqa serve\n`
    : `  // Where the product's changes come from, for omniqa sync (--to <sha> after a deploy, --poll on a schedule, the webhooks of omniqa serve).\n  changelog: { host: ${JSON.stringify(a.changelog.host)}, repo: ${JSON.stringify(a.changelog.repo)}, branch: "main" },   // or master; PRODUCT_REPO_TOKEN reads a private product repository and SLACK_WEBHOOK_URL turns the notifications on; tokenEnv: and notify: { webhookEnv } rename them\n`;
  return {
    "omniqa.config.ts": `import { defineConfig } from "omniqa";

export default defineConfig({
  models: {
    default: ${modelLine(a, a.models.default)},
    // Roles left out use default. A cheaper executor saves the most on first runs; the reviewer is the quality gate:
${roleLines}${visualLines}  },
  testIdAttribute: ${JSON.stringify(a.testId)},
  projects: [
    ${off("desktop")}${WEB_PROJECTS.desktop},
    ${off("mobile")}${WEB_PROJECTS.mobile},   // any vendored device descriptor (omniqa doctor names it); every device but Firefox's two is emulated on the pinned Chrome, iPhones included
    // { name: "firefox", device: "Desktop Firefox" },   // the gecko tier: stock Firefox over WebDriver BiDi (omniqa install firefox); no touch or mobile emulation there
    // { name: "android-web", android: {} },   // the real Chrome of the Android emulator or device adb lists ({ serial: "emulator-5554" } picks one); docs/devices.md
    // { name: "ios-safari", platform: "ios", app: "com.apple.mobilesafari", device: "iPhone 17" },   // Safari on that simulator through agent-device: the real iOS WebKit, the page as its accessibility tree
    // Native apps run through agent-device (agent-device doctor checks this machine; install.sh links it next to omniqa); app is a
    // bundle id, package name or build path, device the simulator or emulator name (default: the booted one), remote an
    // agent-device proxy url for a device host elsewhere:
${projectLines}  ],
  // Where each platform's apps run (default: local simulators and emulators on this machine). iOS always needs a Mac: on Windows or
  // Linux point it at a Mac running \`agent-device proxy\`, or at a device cloud. Tokens and credentials stay in env vars (docs/devices.md).
${devicesLines}  // Heals and generated tests are committed on the branch under test, or opened as a pull request on these branches
  // (and always as a pull request from a production-tier environment):
  // persist: { protectedBranches: ["main", "master"] },
  // gitHosts: { github: { tokenEnv: "GITHUB_TOKEN" } },   // or gitlab: { url: "https://gitlab.example.com", tokenEnv: "GITLAB_TOKEN" }
${changelogLines}  // What the suite covers: agentic end-to-end tests always; api: true adds deterministic API tests from the endpoint map, visual: true
  // screenshot tests of the pages in .omniqa/visual-pages.yaml (omniqa add visual turns them on).
${scopeLine}});
`,
    ".omniqa/product.yaml": `name: ${JSON.stringify(a.name)}
environments:
${a.environments.map((e, i) => environmentBlock(e, i === 0, replayed)).join("")}${productionExample}${accountLines}${sources}# crawl:                  # omniqa crawl and the knowledge build's crawl: read-only; omniqa crawl logs in as \`account\` (default: the first account the environment has)
#   max_pages: 50
#   max_depth: 3
#   exclude: [/admin]     # path substrings, on top of logout, delete and payment routes
#   seeds: [/settings]    # pages no link leads to, e.g. behind a menu that renders on click
# routes, entities and features are filled by \`omniqa ingest\` and \`omniqa crawl\`.
`,
    ".omniqa/instructions.md": `<!-- Project instructions for the OmniQA agent.
     Text outside HTML comments is appended to every agent role's system prompt: the step executor, the reviewer, the writer,
     the analyst and the chat agent (omniqa chat, omniqa ask, the MCP tools). Keep it to product facts the tests and the
     knowledge base do not state, a few lines. For example:

Test accounts have no payment method: checkout flows stop at the payment page.
A cookie banner or a news modal does not belong here: seed the cookie or localStorage item the product stores when it is
answered under the environment's cookies: or localStorage: in .omniqa/product.yaml, and no test meets it.
Pages under /admin are out of scope in every environment.
-->
${a.notes.length === 0 ? "" : `\n${a.notes.join("\n")}\n`}`,
    ".env.example": `# Copy to .env and fill in. Never commit .env.
${a.keyEnv}=
${visualKey === undefined ? "" : `# The visual tests' models (omniqa.config.ts), on the machine that runs them\n${visualKey}=\n`}${accountEnv}# Persistence (gitHosts): a token that can push and open pull requests
# GITHUB_TOKEN=
# GITLAB_TOKEN=
# Change webhooks (changelog.webhookSecretEnv, omniqa serve)
# GITHUB_WEBHOOK_SECRET=
# GITLAB_WEBHOOK_SECRET=
# A private product repository (changelog.tokenEnv): a token that reads it
# PRODUCT_REPO_TOKEN=
# Notifications after a deploy${a.visual === undefined ? "" : " and after each scheduled visual run"} (notify.webhookEnv): a Slack incoming webhook url
# SLACK_WEBHOOK_URL=
${a.visual === undefined ? "" : "# The visual reports at a public https address (omniqa serve), and the password they then ask for: 16 characters or more\n# OMNIQA_REPORT_URL=\n# OMNIQA_REPORT_PASSWORD=\n"}# Device runners (devices in omniqa.config.ts): the token an agent-device proxy printed, or a device cloud's credential
${deviceToken}`,
    [COMPOSE_FILE]: composeText({ name: a.name, webhooks: a.changelog !== undefined }),
    ...(a.visual === undefined ? {} : { ".omniqa/visual-pages.yaml": visualPagesText({ sitemap: a.visual.sitemap, devices: webDevices(a.visual.devices), timezone: machineZone() }) }),
    ...ciFiles(a, place, secretNames),
  };
}

/** The lines OmniQA's files need in .gitignore, added where they are missing; the lines added. */
export async function mergeGitignore(cwd: string): Promise<string[]> {
  const file = join(cwd, ".gitignore");
  const current = (await exists(file)) ? await readFile(file, "utf8") : "";
  const present = new Set(current.split("\n").map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !present.has(l));
  if (missing.length === 0) return [];
  const sep = current === "" || current.endsWith("\n") ? "" : "\n";
  await writeFile(file, `${current}${sep}${missing.join("\n")}\n`);
  return missing;
}

/**
 * The config and the tests are ES modules: without "type": "module" Node loads them as CommonJS and the require chain stops at
 * agent-device, which ships ESM only. A package.json init did not write is never changed.
 */
async function modulePackage(cwd: string): Promise<string | undefined> {
  const file = join(cwd, "package.json");
  if (!(await exists(file))) {
    await writeFile(file, `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`);
    return "package.json (private, type module: the config and the tests are ES modules)";
  }
  let type: unknown;
  try {
    type = (JSON.parse(await readFile(file, "utf8")) as { type?: unknown }).type;
  } catch {
    // not JSON: the same advice applies
  }
  return type === "module" ? undefined : toDo('package.json is kept, but it has no "type": "module": add it, or keep the OmniQA project in a folder of its own (qa/); the tests are ES modules');
}

/** The omniqa on the PATH: no package manager stands between an editor and it. */
const MCP_SERVER = { command: "omniqa", args: ["mcp"] };
/** What an OmniQA from npm wrote: npx, which found the folder's node_modules/.bin/omniqa. */
const NPX_SERVER = { command: "npx", args: ["omniqa", "mcp"] };

/**
 * Add the omniqa server to .mcp.json (Claude Code's project-scoped MCP config), keeping whatever else is in it. An entry
 * that is there stays, changed by hand as it may be, except the one through npx, which is written again.
 */
async function mergeMcpJson(cwd: string): Promise<void> {
  const file = join(cwd, ".mcp.json");
  let doc: { mcpServers?: Record<string, unknown> } = {};
  if (await exists(file)) {
    try {
      doc = JSON.parse(await readFile(file, "utf8")) as typeof doc;
    } catch {
      throw new Error(".mcp.json is not valid JSON; add the omniqa server by hand (see the README's MCP section)");
    }
  }
  if (doc.mcpServers?.omniqa !== undefined && JSON.stringify(doc.mcpServers.omniqa) !== JSON.stringify(NPX_SERVER)) return;
  doc.mcpServers = { ...doc.mcpServers, omniqa: MCP_SERVER };
  await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`);
}

/**
 * The three setup steps of the deploy flow, printed under the listing (omniqa doctor prints them again): the QA repository and,
 * on GitLab, its instance come from the remote (OWNER/REPO without one), the branch the GitLab trigger names from git.
 */
async function setupSteps(cwd: string, a: Answers, changelog: NonNullable<Answers["changelog"]>, ci: Exclude<Ci, "none">, remote: string | undefined): Promise<string> {
  const qa = remote === undefined ? undefined : parseRemote(remote);
  const s: DeploySetup = {
    ci,
    qaBranch: (await git(cwd, ["branch", "--show-current"]).catch(() => "")) || "main",
    product: { host: changelog.host, repo: changelog.repo },
    deployFrom: a.deployFrom ?? changelog.host,
    environment: deployEnvironment(a),
    keyEnvs: [a.keyEnv],
    otherEnvs: secretNamesOf(a).filter((n) => n !== a.keyEnv),
    tokenEnv: "PRODUCT_REPO_TOKEN",
    webhookEnv: "SLACK_WEBHOOK_URL",
  };
  if (qa !== undefined) {
    s.qaRepo = qa.path;
    if (ci === "gitlab") s.qaUrl = `https://${qa.host}`;
  }
  return deploySetup(s);
}

const sinks = terminalSinks("omniqa init: ");
const { out, log, progress } = sinks;

/**
 * The names a workflow passes from the repository's secrets: `${{ secrets.NAME }}`.
 * ponytail: read off the workflow's text; secrets that reach a job another way (an environment's, a reusable workflow's `secrets: inherit`) are not seen, and the user adds them to the written job.
 */
export const secretsOf = (workflow: string): string[] => [...new Set([...workflow.matchAll(/\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)].map((m) => m[1] as string))];

/**
 * The stored answers with the project's environments as they are now, which a CI file is rendered for: a loaded url may
 * hold a resolved credential, so these stay in memory (ciFiles writes environment names, never their urls: a url only says
 * whether a runner can reach it). Undefined where a name is one a CI job cannot take: the loader takes any key, and a
 * space or a colon would split a job's command or break its YAML.
 */
export function withEnvironments(product: Product, stored: Answers): Answers | undefined {
  const environments = Object.entries(product.environments).map(([name, e]) => ({ name, url: e.url, tier: e.tier, explore: e.explore, mutations: e.mutations }));
  return environments.every((e) => ENVIRONMENT_NAME.test(e.name)) ? { ...stored, environments } : undefined;
}

/** The secrets a workflow passes whatever the project names: GitHub's own token, and the two of a deploy's run. */
const GIVEN_SECRETS = ["GITHUB_TOKEN", "PRODUCT_REPO_TOKEN", "SLACK_WEBHOOK_URL"];

/**
 * A GitHub job reads only what its env names, and a variable can reach a project after init wrote its workflows (an
 * account, the mailbox). Each workflow of OmniQA's that passes secrets and lacks a name the product reads is written again
 * with it, beside the names it passes already. A workflow is OmniQA's own where it is what init writes for the stored
 * answers, or for them with the environments as they are now, with the names the file itself passes; any other is its
 * owner's, and is left. Returns the workflows that lacked a name, each with the names and whether it was written. A GitLab
 * job gets every variable of its project, and a project that keeps no answers of init has its files left to omniqa doctor.
 */
export async function passVars(cwd: string, product: Product): Promise<{ rel: string; names: string[]; written: boolean }[]> {
  const stored = storedAnswers((await readState(cwd)).onboarding?.answers);
  if (stored?.ci !== "github") return [];
  const place = await placeOf(cwd);
  const vars = productVars(cwd);
  const current = withEnvironments(product, stored);
  const answers = current === undefined ? [stored] : [stored, current];
  const lacking: { rel: string; names: string[]; written: boolean }[] = [];
  for (const rel of new Set(answers.flatMap((a) => Object.keys(ciFiles(a, place, []))))) {
    const disk = await readFile(join(cwd, rel), "utf8").catch(() => undefined);
    const passed = secretsOf(disk ?? "").filter((name) => !GIVEN_SECRETS.includes(name));
    // A workflow that passes no secret by name has no job that reads one: the one that starts the tiers, the scheme page's.
    if (disk === undefined || passed.length === 0) continue;
    const names = vars.filter((name) => !new RegExp(`^\\s+${name}:`, "m").test(disk));
    if (names.length === 0) continue;
    const own = answers.find((a) => ciFiles(a, place, passed)[rel] === disk);
    if (own !== undefined) await writeFile(join(cwd, rel), ciFiles(own, place, [...passed, ...names])[rel] as string);
    lacking.push({ rel, names, written: own !== undefined });
  }
  return lacking;
}

/**
 * `omniqa init --jobs`: the CI job a project set up before it existed is missing, and nothing else: the job that writes the
 * tests chosen on a pull request. On GitHub a workflow of its own, with the secrets the deploy workflow passes (without one
 * the test jobs', which sit in a workflow per tier, else the names of .env.example); on GitLab the manual job appended to the project's CI file.
 */
async function addJobs(cwd: string): Promise<number> {
  if (!(await exists(join(cwd, PRODUCT_FILE)))) throw new Error(`no OmniQA project here (${PRODUCT_FILE} is missing)`);
  const config = await loadConfig(cwd);
  const ci = await projectCi(cwd, config);
  if (ci === undefined) {
    stdout.write("nothing to add: this project has no deploy job, so no pull request proposes tests (omniqa doctor says what is set up)\n");
    return 0;
  }
  if (await hasWriteJob(cwd, ci)) {
    stdout.write("nothing to add: the job is there\n");
    return 0;
  }
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => cwd);
  const place = { dir: relative(await realpath(top), await realpath(cwd)).split(pathSep).join("/") };
  if (ci === "github") {
    const workflow = async (rel: string) => readFile(join(top, rel), "utf8").catch(() => "");
    const own = new Set(["GITHUB_TOKEN", "PRODUCT_REPO_TOKEN", "SLACK_WEBHOOK_URL", config.changelog?.tokenEnv, config.notify.webhookEnv]);
    const example = (await readFile(join(cwd, ".env.example"), "utf8").catch(() => "")).split("\n").map((line) => /^([A-Z_][A-Z0-9_]*)=/.exec(line)?.[1]).filter((n): n is string => n !== undefined);
    const passed = [secretsOf(await workflow(DEPLOY_WORKFLOW)), secretsOf((await Promise.all([TEST_WORKFLOW, ...CI_TIERS.map(tierWorkflow)].map(workflow))).join("")), example].find((names) => names.length > 0) ?? [];
    const file = join(top, WRITE_WORKFLOW);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, writeWorkflow(place, passed.filter((n) => !own.has(n))));
    stdout.write(`wrote ${relative(cwd, file).split(pathSep).join("/")} (the tests you tick on a pull request OmniQA opened are written into it)\ncommit and push it\n`);
    return 0;
  }
  const file = join(cwd, GITLAB_CI);
  const current = await readFile(file, "utf8").catch(() => undefined);
  if (current === undefined) throw new Error(`${GITLAB_CI} is missing: the job goes beside the omniqa deploy job`);
  await writeFile(file, `${current.replace(/\n*$/, "\n")}\n${writeJobGitlab(place, storedAnswers((await readState(cwd)).onboarding?.answers)?.runnerTags)}`);
  stdout.write(`added the manual job omniqa write selected to ${GITLAB_CI} (the tests you tick on a merge request OmniQA opened are written into it)\ncommit and push it\n`);
  return 0;
}

export async function init(args: string[], cwd: string): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }>; allowPositionals: true }>>;
  try {
    parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        yes: { type: "boolean", short: "y" },
        force: { type: "boolean" },
        jobs: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        name: { type: "string" },
        url: { type: "string" },
        "prod-url": { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        "base-url": { type: "string" },
        "key-env": { type: "string" },
        "test-id": { type: "string" },
        ci: { type: "string" },
        "runner-tags": { type: "string" },
        pages: { type: "boolean" },
        repo: { type: "string", multiple: true },
        "deploy-from": { type: "string" },
      },
    });
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  const v = parsed.values as Record<string, string | boolean | string[] | undefined>;
  if (v.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  if (v.jobs === true) {
    try {
      return await addJobs(cwd);
    } catch (err) {
      stderr.write(`omniqa init --jobs: ${(err as Error).message.split("\n")[0]}\n`);
      return 1;
    }
  }
  const { positionals } = parsed;
  if (positionals.length > 1) {
    stderr.write(`omniqa init takes one folder at most, got ${positionals.map((p) => JSON.stringify(p)).join(", ")}\n\n${USAGE}`);
    return 1;
  }
  // The project goes in that folder, made with its parents; the shell stays outside it, so the output ends by saying where to go.
  const folder = positionals[0];
  if (folder !== undefined) {
    cwd = resolve(cwd, folder);
    await mkdir(cwd, { recursive: true });
  }
  const strings = Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<string, string>;
  // --repo repeats: the one flag that is a list
  const repos = Array.isArray(v.repo) ? v.repo : [];
  const yes = v.yes === true;
  const reader = yes ? undefined : askingReader(lineReader(), sinks);
  const stages = async (from: OnboardingStage, lines: LineReader, feedback?: string): Promise<number> => {
    const code = await runStages(cwd, from, { reader: lines, out, log, progress, command: "init", page: pageByDefault(), terminal: stdin.isTTY === true, ...(feedback === undefined ? {} : { feedback }) });
    if (folder !== undefined) out(`Next: cd ${folder}`);
    return code;
  };
  try {
    const onboarding = (await readState(cwd)).onboarding;
    const stage = onboarding?.stage;
    const stored = storedAnswers(onboarding?.answers);
    const answeredOn = (onboarding?.updatedAt ?? "").slice(0, 10);
    const flagged = ANSWER_FLAGS.filter((flag) => v[flag] !== undefined);
    if (reader !== undefined && v.force !== true && stage !== undefined && stage !== "interview") {
      // A flag answers the interview, which is not asked here: read and dropped, the stages ran on the earlier answers.
      if (flagged.length > 0) {
        stderr.write(`omniqa init: --${flagged[0]} answers the interview, and this project is past it (stage ${stage}): omniqa init goes on from that stage, omniqa init --force asks the interview again\n`);
        return 1;
      }
      // Accounts added since the plan was made, on a project past its plan: back to the plan stage for one round on top of the
      // plan as it stands, then every stage after it (the approval, the keys step for their variables, the knowledge build
      // for their walks, the tests the round added). The stage is recorded, so an init the keys step stops goes on from it.
      const owed = accountsOwed(cwd, await readState(cwd));
      const planned = ONBOARDING_STAGES.indexOf(stage) > ONBOARDING_STAGES.indexOf("review");
      if (planned && owed.plan.length > 0) {
        out(`omniqa init: resuming at stage plan: ${addedLine(owed.plan)}`);
        await recordOnboarding(cwd, "plan");
        return await stages("plan", reader, `${addedLine(owed.plan)}: plan the cases they allow, and keep every case of the plan as it is`);
      }
      // The plan knows them (omniqa plan made a round since) and the build's walks do not: the keys step sends such a project to the knowledge stage.
      if ((stage === "tests" || stage === "done") && owed.walk.length > 0) {
        out(`omniqa init: resuming at stage keys: ${unwalkedLine(owed.walk)}`);
        await recordOnboarding(cwd, "keys");
        return await stages("keys", reader);
      }
      out(`omniqa init: resuming at stage ${stage}`);
      return await stages(stage, reader);
    }
    // Stage interview is an init that took its answers and was stopped while it set the project up: it goes on from them.
    const goOn = reader !== undefined && v.force !== true && stage === "interview" && stored !== undefined && flagged.length === 0;
    // The CI file goes to the repository's root (a qa/ folder's job runs in the folder); a folder in no repository becomes one below.
    const top = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
    const place = await placeOf(cwd);
    const remote = top === undefined ? undefined : await remoteUrl(cwd);
    let answers: Answers;
    // What the interview leaves for later (a token of the team's tests), as lines of the To do.
    const toDos: string[] = [];
    try {
      const defaults = defaultsFrom(cwd, strings, remote, repos);
      defaults.pages = v.pages === true && defaults.ci !== "none";
      if (reader === undefined && defaults.models.default.model === "") throw new Error(`--model is required with --base-url ${defaults.baseUrl}: only OpenAI's and OpenRouter's urls come with suggested models`);
      if (goOn) {
        out(`omniqa init: going on from the interview answered on ${answeredOn} (omniqa init --force asks it again)`);
        answers = stored;
      } else if (reader === undefined) answers = defaults;
      else {
        // A project that is there is said before the first question, by the files every project has whatever the answers.
        const there: string[] = [];
        if (v.force !== true) for (const rel of Object.keys(render({ ...defaults, ci: "none", pages: false }, place))) if (await exists(join(cwd, rel))) there.push(rel);
        if (there.length > 0) throw new Error(`omniqa init: ${there.join(", ")} already exists. Re-run with --force to overwrite.`);
        // Asked again, the earlier answers are the defaults; flags name others, as on a first init.
        const again = v.force === true && stored !== undefined && flagged.length === 0;
        if (again) out(`omniqa init --force: your answers of ${answeredOn} are the defaults (Enter keeps each)`);
        // At a terminal, an https url of the team's tests is tried as it is typed; not in tests, whose made-up urls would wait on the network.
        const terminal = stdin.isTTY === true && stdout.isTTY === true;
        answers = await interview(reader, again ? { ...defaults, ...stored } : defaults, { ...(remote === undefined ? {} : { remote }), ...(strings.ci === undefined ? {} : { ciFlag: strings.ci }), ...(terminal ? { env: () => runEnv(cwd, { heal: false }) } : {}), toDos });
      }
    } catch (err) {
      stderr.write(`${(err as Error).message}\n`);
      return 1;
    }
    const files = render(answers, place);
    if (v.force !== true && !goOn) {
      const clashes: string[] = [];
      for (const rel of Object.keys(files)) if (await exists(join(cwd, rel))) clashes.push(rel);
      if (clashes.length > 0) {
        stderr.write(`omniqa init: ${clashes.join(", ")} already exists. Re-run with --force to overwrite.\n`);
        return 1;
      }
    }
    // init appends the block to a README of the user's only when it creates the project: one without the markers stays the user's on a later init --force
    const fresh = goOn || !(await exists(join(cwd, PRODUCT_FILE)));
    // The answers first: an init stopped from here on goes on from them, asking nothing.
    await recordOnboarding(cwd, "interview", answers as unknown as Record<string, unknown>);
    // A file that is neither what the earlier answers wrote nor what these write was changed by hand: it is kept beside the runs.
    const own = stored === undefined ? {} : render(stored, place);
    const keptIn = join(RUNS_DIR, transcriptName("init").replace(/\.jsonl$/, ""));
    const kept: string[] = [];
    for (const [rel, content] of Object.entries(files)) {
      const path = join(cwd, rel);
      const before = await readFile(path, "utf8").catch(() => undefined);
      if (before !== undefined && before !== content && before !== own[rel]) {
        await mkdir(dirname(join(cwd, keptIn, rel)), { recursive: true });
        await writeFile(join(cwd, keptIn, rel), before);
        kept.push(`${rel} as it was is kept in ${keptIn}/ (what was changed in it by hand is there, not in the new file)`);
      }
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
    const tests = join(cwd, "tests");
    if (!(await exists(tests))) {
      await mkdir(tests, { recursive: true });
      await writeFile(join(tests, ".gitkeep"), "");
    }
    await mergeGitignore(cwd);
    try {
      await mergeMcpJson(cwd);
    } catch (err) {
      stderr.write(`omniqa init: ${(err as Error).message}\n`);
      return 1;
    }
    let gitlabLine: string | undefined;
    if (answers.ci === "gitlab") {
      // The root file may be the user's: it is never rewritten, the include to add is said instead.
      const job = `${place.dir === "" ? "" : `${place.dir}/`}.omniqa/ci/gitlab-ci.yml`;
      const rootFile = join(top ?? cwd, ".gitlab-ci.yml");
      const shown = `${place.root === "" ? "" : `${place.root}/`}.gitlab-ci.yml`;
      const current = await readFile(rootFile, "utf8").catch(() => undefined);
      if (current === undefined) {
        await writeFile(rootFile, `# OmniQA's job is in ${job}; the repository's other jobs go here.\ninclude:\n  - local: ${job}\n`);
        gitlabLine = `${shown} (includes it)`;
      } else gitlabLine = current.includes(job) ? `${shown} (includes it already)` : `${shown} left as is: add \`include: [{ local: ${job} }]\` to it`;
    }
    // The accounts of answers an older OmniQA stored: to the file, where the ones the plan stage finds go.
    const moved = await addAccounts(cwd, answers.accounts.map((acc) => ({ name: acc.name, fields: acc.fields, note: `role ${acc.role}` })));
    const names = secretNamesOf(answers);
    const listed = [...kept, ...(moved.length === 0 ? [] : [`${ACCOUNTS_FILE} (the accounts OmniQA signs in with, as names of variables: ${moved.join(", ")}; their values go in .env)`]), ...Object.keys(files).flatMap((rel) => (rel === ".omniqa/visual-pages.yaml" && answers.visual !== undefined ? visualPagesListed(answers.visual) : [...described(rel, answers.ci, names, answers.pages, answers.changelog, ciTiers(answers)), ...(rel === ".omniqa/ci/gitlab-ci.yml" && gitlabLine !== undefined ? [gitlabLine] : [])])), ".mcp.json (the omniqa MCP server for Claude Code; Cursor reads the same shape from .cursor/mcp.json)"];
    const pkg = await modulePackage(cwd);
    if (pkg !== undefined) listed.push(pkg);
    try {
      if ((await linkOmniqa(cwd)) !== undefined) listed.push(`node_modules/omniqa → ${PACKAGE_DIR} (linked: the config and the tests import omniqa from it)`);
    } catch (err) {
      log(`could not link node_modules/omniqa: ${(err as Error).message}`);
    }
    try {
      const had = await exists(join(cwd, README_FILE));
      const managed = await readmeHasBlock(cwd);
      const readme = await writeReadme(cwd, undefined, { append: fresh });
      if (readme === "written") listed.push(!had ? `${README_FILE} (about the product: what it is, its environments, how its parts connect; omniqa knowledge build fills it in)` : managed ? `${README_FILE} (the block about the product refreshed)` : `${README_FILE} (your text kept; a block about the product appended between the omniqa:begin and omniqa:end lines, which OmniQA keeps current; delete the block and both lines to opt out)`);
      if (readme === "begin without end") listed.push(`${README_FILE} left as is: an omniqa:begin line without omniqa:end (add \`<!-- omniqa:end -->\` after the block, or remove the begin line)`);
    } catch (err) {
      // the first line only: a YAML error from product.yaml carries a frame of the file, which can hold a url's credentials
      log(`could not write ${README_FILE}: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`);
    }
    // A folder in no repository gets one: heals and written tests are commits (omniqa test --persist, CI), and persistence skips a folder
    // that is not a repository. A qa/ folder of the product's repository belongs to that repository. The first commit stays the user's.
    try {
      if ((await git(cwd, ["rev-parse", "--is-inside-work-tree"]).catch(() => "false")) !== "true") {
        const branch = (await git(cwd, ["config", "--get", "init.defaultBranch"]).catch(() => "")) || "main";
        await git(cwd, ["init", "-q", "-b", branch]);
        listed.push(`.git (a new repository on ${branch}: commit these files and add the remote where the tests will live, git remote add origin <url>; omniqa test --persist and CI commit heals and written tests there)`);
      }
    } catch (err) {
      log(`could not init a git repository: ${(err as Error).message.split("\n")[0]}`);
    }
    // At a terminal, the start page as a visual run opens it: what still covers it is a To do. Not in tests, whose made-up urls would
    // wait on the network.
    if (answers.visual !== undefined && stdin.isTTY === true && stdout.isTTY === true) {
      progress("looking at the start page as a visual run opens it");
      for (const line of await startPageCovers(cwd, runEnv(cwd, { heal: false }))) listed.push(toDo(line));
      sinks.done();
    }
    // init writes no notify:, so the webhook is the convention's name.
    if (answers.visual !== undefined) listed.push(...(await scheduleToDos(cwd, "SLACK_WEBHOOK_URL", answers.visual.docker === true)).map(toDo));
    listed.push(...toDos.map(toDo));
    await recordOnboarding(cwd, "plan", answers as unknown as Record<string, unknown>);
    out(readyLines(answers.name, listed).join("\n"));
    // The three setup steps of the deploy flow, on both paths; --ci none has no deploy job to set up.
    if (answers.changelog !== undefined && answers.ci !== "none") out(await setupSteps(cwd, answers, answers.changelog, answers.ci, remote));
    if (reader === undefined) {
      const where = secretsWhere(answers.ci, names);
      const steps = [
        "omniqa doctor             # Bun, Chrome and the model key",
        `cp .env.example .env and set ${[answers.keyEnv, visualKeyOf(answers)].filter((k) => k !== undefined).join(" and ")}`,
        // with a changelog the three setup steps above already say where the CI secrets go
        ...(where === undefined ? [] : answers.changelog !== undefined ? ["the three setup steps above   # the CI secrets, the product's hook, a first run"] : [bold(`the same names${answers.ci === "gitlab" ? " and GITLAB_TOKEN" : ""} under ${where.under}   # CI (${where.note})`)]),
        "omniqa test",
        "agent-device doctor       # device projects only: native apps on simulators, emulators and devices",
        "omniqa init               # the test plan: groundwork, planner and reviewer, your approval, the keys gate",
      ];
      out(`Next:${folder === undefined ? "" : `\n  cd ${folder}`}\n${steps.map((step, i) => `  ${i + 1}. ${step}`).join("\n")}`);
      return 0;
    }
    return await stages("plan", reader);
  } finally {
    sinks.done();
    reader?.close();
  }
}
