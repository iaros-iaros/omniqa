import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { stderr, stdout } from "node:process";
import { promisify } from "node:util";
import { CONFIG_FILES, git, INDEX_FILE, INSTRUCTIONS_FILE, loadConfig, loadProduct, openIndex, parseRemote, parseYaml, readInstructions, readState, remoteUrl, runnerFor, selectEnvironment, tierEnvironment, type OmniqaConfig } from "@omniqa/core";
import { adbDevices, androidDevice, CHROME_VERSION, executablePath, FIREFOX_VERSION, firefoxExecutablePath, launch, packageVersion, startFirefox } from "@omniqa/browser";
import { checkDevice, type DoctorDeps } from "@omniqa/device";
import { deploySetup, type DeploySetup } from "../deploy-setup.ts";
import { productVars } from "../accounts.ts";
import { CI_TIERS, DEPLOY_WORKFLOW, GITLAB_CI, hasDeployJob, hasWriteJob, TEST_WORKFLOW, tierWorkflow, WRITE_WORKFLOW } from "../jobs.ts";
import { PACKAGE_DIR } from "../link.ts";
import { unmigratedSpecs } from "./migrate.ts";
import { resolveDevice } from "../devices.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa doctor

  Checks the project can run: Bun, omniqa.config.ts and product.yaml load, the env var each model role needs is set
  (names only, never values), the pinned Chrome for Testing is installed and starts, what each web project with a device
  emulates, agent-device reaches the device and the app of each device project, git and the git-host tokens when
  persistence or a changelog is configured, and whether the knowledge index and .omniqa/instructions.md exist.
  With a changelog, the three setup steps of the deploy flow (the secrets, the product's hook, a first run) are printed
  after the checks.
  In a folder without omniqa.config.ts it checks the machine instead: Bun, the omniqa build, the pinned Chrome, git,
  what native apps need on this host and which model key the default config reads; then run omniqa init there.
  Exits 1 with the list of problems.
`;

export const NO_PROJECT = "no omniqa.config.ts here: run omniqa init here to start a project";

const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };

const NATIVE: Record<string, string> = {
  darwin: "iOS simulators need Xcode with its iOS platform (xcodebuild -downloadPlatform iOS), Android emulators the Android SDK with adb; a device project's omniqa doctor checks them",
  linux: "Android needs the Android SDK with adb (an emulator needs KVM); iOS and macOS apps need a Mac: a remote Mac running agent-device proxy, or a device cloud",
  win32: "agent-device documents no Windows host: run Android, iOS and macOS apps on a remote host or a device cloud; web projects run here",
};

/** The packages under `packagesDir` whose sources changed after their last build (dist/.tsbuildinfo): a git pull without install.sh. A package without src (a release's download) is skipped. */
export function staleBuilds(packagesDir: string): string[] {
  return readdirSync(packagesDir).filter((name) => {
    const src = join(packagesDir, name, "src");
    if (!existsSync(src)) return false;
    const built = statSync(join(packagesDir, name, "dist", ".tsbuildinfo"), { throwIfNoEntry: false })?.mtimeMs;
    return built === undefined || readdirSync(src, { recursive: true }).some((f) => statSync(join(src, String(f))).mtimeMs > built);
  });
}

const INSTALLER = join(PACKAGE_DIR, "..", "..", "install.sh");

/** The pinned Chrome for Testing: installed, and it starts (on Linux a missing library stops it; the message names the fix). */
async function checkChrome(): Promise<Check> {
  const about = "(Chrome for Testing, the browser the tests run on)";
  try {
    if (!existsSync(executablePath())) return { ok: false, line: `chrome ${CHROME_VERSION} is not installed: run omniqa install ${about}` };
    // ponytail: a launch on every doctor run, about a second; a Browser.getVersion is the one proof the shared libraries are there.
    const browser = await launch();
    await browser.close();
    return { ok: true, line: `chrome ${CHROME_VERSION} installed and starts ${about}` };
  } catch (err) {
    const why = (err as Error).message.replace(/\s+/g, " ").trim();
    return { ok: false, line: `chrome ${CHROME_VERSION} does not start: ${why}${process.platform === "linux" ? "; run omniqa install --with-deps for the shared libraries it needs" : ""} ${about}` };
  }
}

/** A project on a Firefox descriptor: the pinned Firefox is installed and starts (a launch and a session, about a second). */
async function checkFirefox(project: { name: string; device: string }): Promise<Check> {
  const tier = `(gecko tier: stock Firefox over WebDriver BiDi; no touch or mobile emulation, docs/reference.md has what differs)`;
  try {
    if (!existsSync(firefoxExecutablePath())) return { ok: false, line: `firefox ${FIREFOX_VERSION} is not installed: run omniqa install firefox (project ${project.name}: ${project.device} on the gecko tier)` };
    const firefox = await startFirefox();
    await firefox.close();
    return { ok: true, line: `project ${project.name}: ${project.device} on firefox ${FIREFOX_VERSION} ${tier}` };
  } catch (err) {
    const why = (err as Error).message.replace(/\s+/g, " ").trim();
    return { ok: false, line: `firefox ${FIREFOX_VERSION} does not start: ${why}${process.platform === "linux" ? "; run omniqa install firefox --with-deps for the shared libraries it needs" : ""} (project ${project.name})` };
  }
}

/** Whether a workflow runs on `push` and on `pull_request` both (as a map, a list or a word under `on:`). */
export function runsTwice(text: string): boolean {
  try {
    const on = (parseYaml(text) as { on?: unknown } | null)?.on;
    const events = typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : Object.keys((on ?? {}) as Record<string, unknown>);
    return events.includes("push") && events.includes("pull_request");
  } catch {
    return false;
  }
}

/**
 * A test job that runs on push and on pull_request, as omniqa init wrote it before: a branch with an open pull request
 * runs twice, and the second run is of GitHub's merge commit. Information, with the line to remove.
 */
async function testJobTwice(cwd: string): Promise<Check | undefined> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => cwd);
  const file = join(top, ".github", "workflows", "omniqa.yml");
  const text = await readFile(file, "utf8").catch(() => undefined);
  if (text === undefined || !runsTwice(text)) return undefined;
  return { ok: undefined, line: `${relative(cwd, file)} runs on push and on pull_request: a branch with an open pull request runs twice (the models are paid twice), and the pull request's run checks out GitHub's merge commit, which a heal is then committed on top of; remove pull_request: from its on: (omniqa init writes the job without it)` };
}

/**
 * A GitHub workflow hands a job only what its env names: a variable product.yaml or an account of test-accounts.yaml
 * references that a workflow of OmniQA's does not name is unset in CI, and the product does not load there. Information,
 * a line a workflow: an account added after init wrote the file is the usual case, and the tests run from a terminal
 * meanwhile. A GitLab job gets every variable of its project, so its file needs no line. The file is named from the
 * repository's root, where GitHub looks for it.
 */
async function unpassedVars(cwd: string): Promise<Check[]> {
  const vars = productVars(cwd);
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => cwd);
  const checks: Check[] = [];
  for (const rel of [TEST_WORKFLOW, ...CI_TIERS.map(tierWorkflow), DEPLOY_WORKFLOW, WRITE_WORKFLOW]) {
    const text = await readFile(join(top, rel), "utf8").catch(() => undefined);
    // The workflow that starts the tiers hands its secrets over whole and runs no job of its own: the names are the tiers' to pass.
    if (text !== undefined && /^\s+secrets: inherit\s*$/m.test(text) && !/\$\{\{\s*secrets\./.test(text)) continue;
    const missing = text === undefined ? [] : vars.filter((name) => !new RegExp(`^\\s+${name}:`, "m").test(text));
    if (missing.length > 0) checks.push({ ok: undefined, line: `${rel} does not pass ${missing.join(", ")} to its jobs, where the product then does not load: add a line for each under env: there (${missing[0]}: \${{ secrets.${missing[0]} }}) and the secret under Settings → Secrets and variables → Actions` });
  }
  return checks;
}

/** An android project: adb, the device it names (or the only one adb lists), Chrome on it. */
async function checkAndroid(project: { name: string; android: { serial?: string } }, env: NodeJS.ProcessEnv): Promise<Check> {
  const where = `(project ${project.name})`;
  try {
    const device = androidDevice(await adbDevices(env), project.android.serial);
    const version = await packageVersion(device, "com.android.chrome", env);
    if (version === undefined) return { ok: false, line: `Chrome (com.android.chrome) is not installed on ${device} ${where}` };
    return { ok: true, line: `project ${project.name}: Chrome ${version} on ${device} (chrome on android tier: the real browser; the page model, network and console as on desktop)` };
  } catch (err) {
    return { ok: false, line: `${(err as Error).message} ${where}` };
  }
}

/** What the machine needs before omniqa init: the checks of a folder without a project. */
async function machineChecks(host: string): Promise<Check[]> {
  const stale = existsSync(join(PACKAGE_DIR, "src")) ? staleBuilds(join(PACKAGE_DIR, "..")) : [];
  const gitVersion = await promisify(execFile)("git", ["--version"]).then((r) => r.stdout.trim(), () => undefined);
  return [
    { ok: stale.length === 0, line: `omniqa ${version} (${PACKAGE_DIR})${stale.length === 0 ? "" : `: built before the last change to ${stale.join(", ")}; run ${INSTALLER}`}` },
    await checkChrome(),
    gitVersion === undefined ? { ok: false, line: "git is not installed: OmniQA needs it to clone repositories, persist heals and follow the changelog" } : { ok: true, line: gitVersion },
    { ok: undefined, line: `native apps (optional, agent-device): ${NATIVE[host] ?? "where each platform runs"} (docs/devices.md)` },
    { ok: undefined, line: "model key: the default config (omniqa init --yes) reads ANTHROPIC_API_KEY; the interview takes another provider and name (OpenRouter: OPENROUTER_API_KEY in docs/install.md); its value goes in the project's .env" },
  ];
}

const MIN_BUN = [1, 4, 5];

/** ok: a passed check; false: a problem; undefined: information only. */
interface Check {
  ok: boolean | undefined;
  line: string;
}

/** The env var of each model key, with the roles that read it. */
export const envNames = (config: OmniqaConfig): Map<string, string[]> => {
  const byName = new Map<string, string[]>();
  for (const [role, ref] of Object.entries(config.models)) byName.set(ref.apiKeyEnv, [...(byName.get(ref.apiKeyEnv) ?? []), `models.${role}`]);
  return byName;
};

/** `deps` inject the agent-device client, the fetch and the host of the device checks; tests use fakes. */
export async function runDoctor(cwd: string, env: NodeJS.ProcessEnv, deps: DoctorDeps = {}): Promise<{ lines: string[]; problems: string[] }> {
  const checks: Check[] = [];
  const bun = (process.versions.bun ?? "0.0.0").split(".").map(Number);
  // The first part that differs decides.
  const differs = MIN_BUN.findIndex((min, i) => bun[i] !== min);
  const bunOk = differs < 0 || (bun[differs] as number) > (MIN_BUN[differs] as number);
  checks.push({ ok: bunOk, line: `bun ${process.versions.bun ?? "(not Bun)"}${bunOk ? "" : ` is older than ${MIN_BUN.join(".")}`}` });
  if (!hasProject(cwd)) {
    checks.push(...(await machineChecks(deps.host ?? process.platform)));
    return summary(checks);
  }

  let config: OmniqaConfig | undefined;
  try {
    config = await loadConfig(cwd);
    checks.push({ ok: true, line: `omniqa.config.ts: models ${Object.keys(config.models).join(", ")}` });
  } catch (err) {
    checks.push({ ok: false, line: (err as Error).message });
  }
  try {
    const product = await loadProduct(cwd, env);
    const envs = Object.entries(product.environments).map(([n, e]) => `${n} (${e.tier}${e.mutations ? "" : ", read-only"}, explore ${e.explore ? "on" : "off"})`);
    checks.push({ ok: true, line: `product.yaml: ${product.name}, environments ${envs.join(", ")}` });
  } catch (err) {
    checks.push({ ok: false, line: (err as Error).message });
  }
  if (config !== undefined) {
    if (existsSync(join(cwd, "playwright.config.ts"))) checks.push({ ok: false, line: "playwright.config.ts is no longer read (omniqa test runs on its own runner): run omniqa migrate" });
    const stale = unmigratedSpecs(cwd, config.testDir);
    if (stale.length > 0) checks.push({ ok: false, line: `${stale.length} test file${stale.length === 1 ? "" : "s"} import${stale.length === 1 ? "s" : ""} without a .ts extension (${stale.slice(0, 3).join(", ")}): run omniqa migrate` });
    for (const [name, roles] of envNames(config)) {
      const set = env[name] !== undefined && env[name] !== "";
      checks.push({ ok: set, line: `${name} is ${set ? "set" : "not set"} (${roles.join(", ")})` });
    }
    for (const project of config.projects) {
      if (project.platform !== undefined) {
        checks.push(...(await checkDevice({ ...project, platform: project.platform }, runnerFor(config, project.platform), { ...deps, env })));
        continue;
      }
      if (project.android !== undefined) {
        checks.push(await checkAndroid({ name: project.name, android: project.android }, env));
        continue;
      }
      if (project.device === undefined) continue;
      try {
        const device = resolveDevice(project.device, project.name);
        if (device.defaultBrowserType === "firefox") {
          checks.push(await checkFirefox({ name: project.name, device: project.device }));
          continue;
        }
        const engine = device.defaultBrowserType === "webkit" ? "Safari's engine" : undefined;
        checks.push({ ok: undefined, line: `project ${project.name}: ${project.device} emulated on chrome ${CHROME_VERSION} (emulation tier: Blink's layout and touch${engine === undefined ? "" : `, not ${engine}`}; docs/devices.md has the real-engine tiers)` });
      } catch (err) {
        checks.push({ ok: false, line: (err as Error).message });
      }
    }
    const twice = await testJobTwice(cwd);
    if (twice !== undefined) checks.push(twice);
    checks.push(...(await unpassedVars(cwd)));
    const hosts = Object.entries(config.gitHosts);
    const configured = [...hosts.map(([h]) => `gitHosts.${h}`), ...(config.changelog === undefined ? [] : ["changelog"])];
    const inRepo = (await git(cwd, ["rev-parse", "--is-inside-work-tree"]).catch(() => "false")) === "true";
    if (configured.length > 0 && !inRepo) {
      // Persistence skips a directory that is not a repository, so its remote and tokens cannot matter there.
      checks.push({ ok: undefined, line: `not a git repository: persistence and the changelog are off here (${configured.join(", ")} configured)` });
    } else if (configured.length > 0) {
      const remote = await remoteUrl(cwd).catch(() => undefined);
      // Information, not a problem: omniqa init makes a new folder a repository, and its remote comes later, before the first persisting run.
      checks.push(remote === undefined ? { ok: undefined, line: 'no git remote "origin": persistence and the changelog need one (git remote add origin <url>)' } : { ok: true, line: `git remote origin: ${remote}` });
      for (const [host, options] of hosts) {
        const tokenEnv = (options as { tokenEnv?: string } | null)?.tokenEnv ?? `${host.toUpperCase()}_TOKEN`;
        const set = env[tokenEnv] !== undefined && env[tokenEnv] !== "";
        checks.push({ ok: set, line: `${tokenEnv} is ${set ? "set" : "not set"} (gitHosts.${host})` });
      }
      if (config.changelog !== undefined) {
        const setOrNot = (name: string): string => (env[name] !== undefined && env[name] !== "" ? "set" : "not set");
        checks.push({ ok: undefined, line: `${config.changelog.webhookSecretEnv} is ${setOrNot(config.changelog.webhookSecretEnv)} (changelog.webhookSecretEnv; omniqa serve needs it)` });
        // Information, never problems: a public product repository needs no token, and the notifications are optional.
        checks.push({ ok: undefined, line: `${config.changelog.tokenEnv} is ${setOrNot(config.changelog.tokenEnv)} (changelog.tokenEnv: a private product repository)` });
        checks.push({ ok: undefined, line: `${config.notify.webhookEnv} is ${setOrNot(config.notify.webhookEnv)} (notify.webhookEnv: the notifications)` });
      }
    }
  }
  checks.push(await checkChrome());
  const indexFile = join(cwd, INDEX_FILE);
  if (existsSync(indexFile)) {
    const index = openIndex(indexFile);
    try {
      checks.push({ ok: undefined, line: `${INDEX_FILE}: ${index.count()} chunks` });
    } finally {
      index.close();
    }
  } else {
    checks.push({ ok: undefined, line: "no knowledge index yet: run omniqa ingest or omniqa crawl" });
  }
  const instructions = await readInstructions(cwd).catch(() => undefined);
  checks.push({ ok: undefined, line: `${INSTRUCTIONS_FILE}: ${existsSync(join(cwd, INSTRUCTIONS_FILE)) ? (instructions === undefined ? "nothing outside comments (optional)" : `${instructions.split("\n").length} lines`) : "none (optional; omniqa init writes an example)"}` });
  return summary(checks);
}

const hasProject = (cwd: string): boolean => CONFIG_FILES.some((f) => existsSync(join(cwd, f)));

const summary = (checks: Check[]): { lines: string[]; problems: string[] } => ({
  lines: checks.map((c) => `${c.ok === undefined ? "--" : c.ok ? "ok" : "!!"}  ${c.line}`),
  problems: checks.filter((c) => c.ok === false).map((c) => c.line),
});

/**
 * The CI the deploy job runs on: the interview's answer (`none` wrote no deploy job, so there is nothing to set up), else the
 * deploy file that exists (the GitHub workflow at the repository root, where init puts it for a qa/ folder too; the GitLab job
 * in the project), else the remote's host, else the changelog's.
 */
async function deployCi(cwd: string, answer: unknown, remoteHost: string | undefined, fallback: DeploySetup["ci"]): Promise<DeploySetup["ci"] | undefined> {
  if (answer === "none") return undefined;
  if (answer === "github" || answer === "gitlab") return answer;
  if (await hasDeployJob(cwd, "github")) return "github";
  if (await hasDeployJob(cwd, "gitlab")) return "gitlab";
  const host = remoteHost?.toLowerCase() ?? "";
  // ponytail: a hostname that names neither host (a self-hosted GitLab at code.example.org) falls to the changelog host; read gitHosts when that bites.
  return host.includes("gitlab") ? "gitlab" : host.includes("github") ? "github" : fallback;
}

/** The CI a project's deploy flow runs on (deployCi), from what the project itself says; undefined without a changelog or a deploy job. */
export async function projectCi(cwd: string, config: OmniqaConfig): Promise<DeploySetup["ci"] | undefined> {
  if (config.changelog === undefined) return undefined;
  const remote = await remoteUrl(cwd);
  return deployCi(cwd, (await readState(cwd).catch(() => undefined))?.onboarding?.answers?.ci, remote === undefined ? undefined : parseRemote(remote)?.host, config.changelog.host);
}

/** One line for a project set up before the job existed: its deploy job is there and the job that writes the chosen tests is not. */
export async function missingWriteJob(cwd: string, config: OmniqaConfig): Promise<string | undefined> {
  const ci = await projectCi(cwd, config);
  if (ci === undefined || !(await hasDeployJob(cwd, ci)) || (await hasWriteJob(cwd, ci))) return undefined;
  return `pull requests cannot write the tests you choose yet: omniqa init --jobs adds ${ci === "github" ? WRITE_WORKFLOW : `the job to ${GITLAB_CI}`}`;
}

/**
 * The three setup steps of the deploy flow (deploy-setup.ts), as init printed them, with what doctor knows later: the QA
 * repository and, on GitLab, its instance from the remote (gitHosts.gitlab.url first), the CI the deploy job runs on (deployCi),
 * where the product deploys from as the interview stored it (the product's host without an answer), the environment the deploy
 * job runs on from product.yaml, the names from the config and .env.example. Undefined without a changelog, and without a
 * deploy job (the interview's `none`). What cannot be read keeps the steps printable: no remote gives OWNER/REPO, a product.yaml
 * that does not load gives "production".
 */
export async function deploySteps(cwd: string, config: OmniqaConfig, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const changelog = config.changelog;
  if (changelog === undefined) return undefined;
  const answers = (await readState(cwd).catch(() => undefined))?.onboarding?.answers;
  const remote = await remoteUrl(cwd);
  const qa = remote === undefined ? undefined : parseRemote(remote);
  const ci = await deployCi(cwd, answers?.ci, qa?.host, changelog.host);
  if (ci === undefined) return undefined;
  const answer = answers?.deployFrom;
  const product = await loadProduct(cwd, env).catch(() => undefined);
  const keyEnvs = [...envNames(config).keys()];
  // The names step 1 explains on their own lines are not "other names" too.
  const own = new Set([...keyEnvs, changelog.tokenEnv, config.notify.webhookEnv]);
  const example = await readFile(join(cwd, ".env.example"), "utf8").catch(() => "");
  const s: DeploySetup = {
    ci,
    qaBranch: (await git(cwd, ["branch", "--show-current"]).catch(() => "")) || "main",
    product: { host: changelog.host, repo: changelog.repo },
    deployFrom: answer === "github" || answer === "gitlab" || answer === "other" ? answer : changelog.host,
    // The environment omniqa sync --suite runs on without --env: the production one, else the product's default; the name init suggests when product.yaml does not load.
    environment: product === undefined ? "production" : (tierEnvironment(product, "prod") ?? selectEnvironment(product)).name,
    keyEnvs,
    otherEnvs: [...new Set(example.split("\n").map((line) => /^([A-Z_][A-Z0-9_]*)=/.exec(line)?.[1]).filter((name): name is string => name !== undefined && !own.has(name)))],
    tokenEnv: changelog.tokenEnv,
    webhookEnv: config.notify.webhookEnv,
  };
  if (qa !== undefined) s.qaRepo = qa.path;
  if (ci === "gitlab") {
    const instance = (config.gitHosts.gitlab as { url?: unknown } | null | undefined)?.url;
    if (typeof instance === "string") s.qaUrl = instance;
    else if (qa !== undefined) s.qaUrl = `https://${qa.host}`;
  }
  return deploySetup(s);
}

export async function doctor(args: string[], cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    return 0;
  }
  if (args.length > 0) {
    stderr.write(`omniqa doctor: takes no arguments\n\n${USAGE}`);
    return 1;
  }
  const env = runEnv(cwd, { heal: false });
  const { lines, problems } = await runDoctor(cwd, env);
  stdout.write(`${lines.join("\n")}\n${problems.length === 0 ? "no problems" : `${problems.length} problem${problems.length === 1 ? "" : "s"}`}\n${hasProject(cwd) ? "" : `${NO_PROJECT}\n`}`);
  // Printed by the command, not runDoctor: the keys stage of init runs the checks and must not repeat the steps init just printed.
  const config = hasProject(cwd) ? await loadConfig(cwd).catch(() => undefined) : undefined;
  const steps = config === undefined ? undefined : await deploySteps(cwd, config, env);
  if (steps !== undefined) stdout.write(`\n${steps}`);
  const job = config === undefined ? undefined : await missingWriteJob(cwd, config);
  if (job !== undefined) stdout.write(`\n${job}\n`);
  return problems.length === 0 ? 0 : 1;
}
