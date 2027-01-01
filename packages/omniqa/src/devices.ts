import { existsSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { connectAndroid, devices, launchBrowser, launchFirefox, type Browser, type ContextOptions, type DeviceDescriptor, type FirefoxBrowser } from "@omniqa/browser";
import { HOSTS_FILE, inCi, INDEX_FILE, INSTRUCTIONS_FILE, KNOWLEDGE_DIR, parseHosts, parseInstructions, parseProduct, planDevices, PRODUCT_FILE, readProduct, readState, replays, switchedOn, resolveEnvironmentUrl, runnerFor, selectEnvironment, type DevicePlatform, type DeviceRunner, type Environment, type OmniqaConfig, type Plan, type PlanCase, type Project } from "@omniqa/core";

/** A device descriptor (the vendored ones of @omniqa/browser): viewport, user agent, scale, touch. Serializable: it travels to the test processes. */
export type { DeviceDescriptor };

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The descriptor for `name`, or a clear error naming the project and some known devices. */
export function resolveDevice(name: string, project: string): DeviceDescriptor {
  const device = devices[name];
  if (device !== undefined) return device;
  // ponytail: suggestions by case-and-space-insensitive prefix; a real edit distance if typos get fancier.
  const want = squash(name);
  const names = Object.keys(devices);
  const exact = names.filter((n) => squash(n) === want);
  const near = exact.length > 0 ? exact : names.filter((n) => want.length >= 4 && (squash(n).startsWith(want) || want.startsWith(squash(n))));
  const sample = ["iPhone 17", "iPhone 16", "Pixel 7", "Galaxy S9+", "Desktop Chrome"].filter((n) => n in devices);
  const hint = near.length === 0 ? "" : `did you mean ${near.slice(0, 3).map((n) => JSON.stringify(n)).join(" or ")}? `;
  throw new Error(`omniqa.config: unknown device ${JSON.stringify(name)} in project ${JSON.stringify(project)}; ${hint}known devices include ${sample.join(", ")}`);
}

/** A web project's viewport in CSS pixels (omniqa.config.ts `viewport`). */
export type Viewport = NonNullable<Project["viewport"]>;

/** An android project's runtime options: the real Chrome of the device adb lists, `serial` picking one. */
export interface AndroidUse {
  serial?: string;
}

/** A device project's runtime options: the agent fixture drives the app through @omniqa/device instead of the page. */
export interface DeviceUse {
  platform: DevicePlatform;
  /** From omniqa.config.ts; product.yaml `apps.<platform>` of the environment wins. */
  app?: string;
  device?: string;
  /** omniqa.config.ts `devices.<platform>`: local, a remote proxy or a cloud. */
  runner: DeviceRunner;
}

/** Runtime options the fixtures read. Serializable: omniqa test ships them to every test process in OMNIQA_RUN. */
export interface OmniqaUse {
  testIdAttribute: string;
  models: OmniqaConfig["models"];
  /** The first configured project: its recordings are the default layer every other project falls back to. */
  defaultProject: string;
  /** Undefined when no .omniqa/product.yaml was found. `explore` already includes --allow-explore; `replay` and `noReplay` are product.yaml's (`replays` reads what they say of a test), or the one value of --replay / --no-replay; `mutations: false` is the read-only switch. */
  environment?: { name: string; url: string; tier: "prod" | "dev"; explore: boolean; replay: Environment["replay"]; noReplay: string[]; mutations: boolean; deny: string[]; apps?: Partial<Record<DevicePlatform, string>>; /** The hosts the product links to that .omniqa/approved-hosts.yaml says `tests: true` for: a step's `navigate` may open them. */ linkedTests?: string[] };
  /** --heal: re-plan on a replay miss even where explore is off. */
  heal: boolean;
  /** OMNIQA_FIRST_RUN, the writer's own switch: the test's first run on a device. One other than the device its case was walked on records its own actions where that one's do not fit, and each has what an assert that waits recorded as appeared looked at once. */
  firstRun: boolean;
  /** --rerecord (OMNIQA_RERECORD): the steps the run's one test plans and records anew, by their numbers, a step of a steps function by its function and its number there (`finishWizard:2`). Absent where none is named. */
  rerecord?: (number | string)[];
  /** Set per device project by projectOptions(). */
  device?: DeviceUse;
  stepBudget?: number;
  /** The raw text of .omniqa/product.yaml, shown to every model. Secrets stay $VAR references. */
  product?: string;
  /** Absolute `.omniqa/knowledge`; memories are appended under it. */
  knowledgeDir?: string;
  /** Absolute `.omniqa/index.sqlite`; the agent searches it when it exists. */
  indexFile?: string;
  /** `.omniqa/instructions.md` with its comments stripped, appended to every model's system prompt. */
  instructions?: string;
}

function readInstructionsSync(rootDir: string): string | undefined {
  try {
    return parseInstructions(readFileSync(join(rootDir, INSTRUCTIONS_FILE), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** The selected environment with the run's switches applied (OMNIQA_ENV, OMNIQA_ALLOW_EXPLORE, OMNIQA_REPLAY, OMNIQA_BRANCH), the product text and the knowledge paths; empty without a product.yaml. */
export function selectRunEnvironment(rootDir: string, env: Record<string, string | undefined>): Pick<OmniqaUse, "environment" | "product" | "knowledgeDir" | "indexFile" | "instructions"> {
  if (!existsSync(join(rootDir, PRODUCT_FILE))) return {};
  const text = readProduct(rootDir);
  const { name, environment } = selectEnvironment(parseProduct(text, env), env.OMNIQA_ENV);
  const vars: Record<string, string> = {};
  if (env.OMNIQA_BRANCH) vars.branch = env.OMNIQA_BRANCH;
  const instructions = readInstructionsSync(rootDir);
  // The hosts the product links to that its owner switched on (.omniqa/approved-hosts.yaml); none without the file.
  const on = switchedOn(existsSync(join(rootDir, HOSTS_FILE)) ? parseHosts(readFileSync(join(rootDir, HOSTS_FILE), "utf8")) : {});
  const explore = environment.explore || env.OMNIQA_ALLOW_EXPLORE === name;
  const replay = env.OMNIQA_REPLAY === "1" ? true : env.OMNIQA_REPLAY === "0" ? false : environment.replay;
  // --replay is the whole run's: the groups that never replay do for that run.
  const noReplay = env.OMNIQA_REPLAY === "1" ? [] : environment.noReplay;
  if (replay === false && !explore) throw new Error(`omniqa: replay is off for environment ${JSON.stringify(name)} (--no-replay) but explore is off there: every step would plan through the model, so nothing could run; pass --allow-explore ${name}, set explore: true, or run with --replay`);
  return {
    environment: { name, url: resolveEnvironmentUrl(environment, vars), tier: environment.tier, explore, replay, noReplay, mutations: environment.mutations, deny: environment.deny, ...(environment.apps === undefined ? {} : { apps: environment.apps }), ...(on.length === 0 ? {} : { linkedTests: on }) },
    product: text,
    knowledgeDir: join(rootDir, KNOWLEDGE_DIR),
    indexFile: join(rootDir, INDEX_FILE),
    ...(instructions === undefined ? {} : { instructions }),
  };
}

/**
 * A step as `--rerecord` names it: `15`, a step of the test by its number, and `finishWizard:2`, a step of a steps function by the
 * function and its number there. Undefined for anything else.
 */
export function stepNamed(text: string): number | string | undefined {
  return /^[1-9]\d*$/.test(text) ? Number(text) : /^[A-Za-z_$][\w$]*:[1-9]\d*$/.test(text) ? text : undefined;
}

/** That step as a line says it: `15`, `2 of finishWizard`. */
export function stepSaid(step: number | string): string {
  return typeof step === "number" ? String(step) : step.split(":").toReversed().join(" of ");
}

/** What every project of a run shares: the config's models and test id, the selected environment, --heal, --rerecord's steps, the writer's first run on a further device. */
export function runtimeOptions(config: OmniqaConfig, env: Record<string, string | undefined>, rootDir: string): OmniqaUse {
  const rerecord = (env.OMNIQA_RERECORD ?? "").split(",").flatMap((one) => stepNamed(one) ?? []);
  return { testIdAttribute: config.testIdAttribute, models: config.models, defaultProject: config.projects[0]?.name ?? "desktop", heal: env.OMNIQA_HEAL === "1", firstRun: env.OMNIQA_FIRST_RUN === "1", ...(rerecord.length === 0 ? {} : { rerecord }), ...selectRunEnvironment(rootDir, env) };
}

/**
 * The devices a new e2e case runs on, by the names of the config's projects: the ones the plan's cases run on; where the plan
 * names none, the ones omniqa init was told for the e2e tests, with the project of each native app; and with no such answer
 * every project, as every test ran before the devices were asked.
 */
export async function newCaseDevices(rootDir: string, config: OmniqaConfig, plan: Plan | undefined): Promise<string[]> {
  const planned = plan === undefined ? [] : planDevices(plan);
  if (planned.length > 0) return planned;
  const names = config.projects.map((p) => p.name);
  const answers = (await readState(rootDir)).onboarding?.answers as { devices?: unknown; apps?: unknown } | undefined;
  const told = Array.isArray(answers?.devices) ? [...(answers.devices as unknown[]), ...Object.keys((answers.apps as object | undefined) ?? {})] : [];
  const known = names.filter((name) => told.includes(name));
  return known.length > 0 ? known : names;
}

/**
 * The project a case is walked, first-run, healed and run again on: the first of the config's that the case runs on, and the
 * first of all for a case that names no device (an api case, a row of before the devices). Undefined where it names none the config has.
 */
export function caseProject(config: OmniqaConfig, c: Pick<PlanCase, "devices">): string | undefined {
  const own = c.devices ?? [];
  return own.length === 0 ? config.projects[0]?.name : config.projects.find((p) => own.includes(p.name))?.name;
}

/** One project's options: a web project resolves its device descriptor and carries its viewport (or names the Android device whose Chrome it runs on); a device project carries its platform, app, device and runner in `omniqa.device`. */
export function projectOptions(config: OmniqaConfig, project: Project, shared: OmniqaUse): { omniqa: OmniqaUse; descriptor?: DeviceDescriptor; viewport?: Viewport; android?: AndroidUse } {
  if (project.android !== undefined) return { omniqa: shared, android: project.android };
  if (project.platform !== undefined) {
    const device: DeviceUse = { platform: project.platform, ...(project.app === undefined ? {} : { app: project.app }), ...(project.device === undefined ? {} : { device: project.device }), runner: runnerFor(config, project.platform) };
    return { omniqa: { ...shared, device } };
  }
  return { omniqa: shared, ...(project.device === undefined ? {} : { descriptor: resolveDevice(project.device, project.name) }), ...(project.viewport === undefined ? {} : { viewport: project.viewport }) };
}

/** The port of an environment served on this machine's loopback, which a phone reaches only through `adb reverse`; undefined for any other host. */
export function loopbackPort(url: string | undefined): number | undefined {
  if (url === undefined) return undefined;
  const u = new URL(url);
  // adbd's reverse listener is IPv4 loopback, so [::1] is not a host a phone can be given.
  if (!["127.0.0.1", "localhost"].includes(u.hostname)) return undefined;
  return Number(u.port || (u.protocol === "https:" ? 443 : 80));
}

/**
 * The browser of a web project and the environment's url as its pages reach it: the real Chrome of the Android device for an `android`
 * project (an environment on this machine's loopback is reversed to a port the device picks, so `url` carries that port), the pinned
 * Firefox for a descriptor of Firefox's (`Desktop Firefox`: the gecko tier, over WebDriver BiDi), else the pinned Chrome for Testing
 * and the url as given.
 */
export async function browserFor(o: { android?: AndroidUse | undefined; descriptor?: DeviceDescriptor | undefined; headless?: boolean; url?: string | undefined }): Promise<{ browser: Browser | FirefoxBrowser; url: string | undefined }> {
  if (o.descriptor?.defaultBrowserType === "firefox") return { browser: await launchFirefox({ headless: o.headless !== false }), url: o.url };
  if (o.android === undefined) return { browser: await launchBrowser({ headless: o.headless !== false }), url: o.url };
  // ponytail: headless means nothing on a phone (its screen is the screen); --headed is ignored there rather than refused.
  const reverse = loopbackPort(o.url);
  const browser = await connectAndroid({ ...o.android, ...(reverse === undefined ? {} : { reverse }) });
  if (browser.reversedPort === undefined || o.url === undefined) return { browser, url: o.url };
  const url = new URL(o.url);
  url.port = String(browser.reversedPort);
  return { browser, url: url.href.replace(/\/$/, o.url.endsWith("/") ? "/" : "") };
}

/** What a web project's context starts from: nothing emulated over a real phone's screen, else the project's descriptor with the project's viewport over its own. */
export function webContextOptions(o: { android?: AndroidUse | undefined; descriptor?: DeviceDescriptor | undefined; viewport?: Viewport | undefined }): ContextOptions {
  return o.android !== undefined ? { viewport: null } : { ...o.descriptor, ...(o.viewport === undefined ? {} : { viewport: o.viewport }) };
}

/** An agentic run plans every step through the model, which may choose differently from one run to the next: CI retries a failure once (the summary lists what passed on retry as flaky); cached runs and local runs retry nothing. A test's own: its device or its group may plan where another replays. */
export function defaultRetries(env: Record<string, string | undefined>, environment: OmniqaUse["environment"], project: string, group: string): number {
  return environment !== undefined && !replays(environment, project, group) && inCi(env) ? 1 : 0;
}

/** A path with forward slashes, as the reports and the recordings name files. */
export const posix = (p: string): string => p.split(sep).join("/");

/** --grep and --grep-invert as Playwright read them: `/re/flags`, else a case-insensitive pattern. Throws on an invalid one. */
export function grepPattern(pattern: string): RegExp {
  const m = /^\/(.*)\/([gimsuy]*)$/.exec(pattern);
  return m === null ? new RegExp(pattern, "i") : new RegExp(m[1] as string, (m[2] as string).replace("g", ""));
}
