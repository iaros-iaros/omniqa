import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type Provider = "anthropic" | "openai-compatible";
/** How hard a model reasons before it answers; `none` turns reasoning off. */
export type Effort = "none" | "low" | "medium" | "high" | "xhigh" | "max";
/**
 * Model roles: unset ones fall back to `default`. executor plans steps, reviewer judges heals and drafts, writer writes tests and overviews, analyst
 * builds knowledge, chat answers the user; visual judges a changed page of a visual test, visualProber and visualConfirmer check what it says.
 */
export type Role = "default" | "executor" | "reviewer" | "writer" | "analyst" | "chat" | "visual" | "visualProber" | "visualConfirmer";

/** A model a role's request goes to when the one before gave no answer: on the role's provider, base url and key, with its own effort, hosts and deadline. */
export interface ModelStep {
  model: string;
  effort?: Effort;
  hosts?: string[];
  deadline?: number;
}

export interface ModelRef {
  provider: Provider;
  model: string;
  /** Required for openai-compatible. */
  baseUrl?: string;
  /** Name of the env var holding the key. Defaults per provider. */
  apiKeyEnv: string;
  effort?: Effort;
  /** OpenRouter only: the hosts that may serve the model, tried in this order (OpenRouter's `provider.only` and `order`); another API ignores it. */
  hosts?: string[];
  /** Seconds the model has to answer; past them the call ends without an answer, and a fallback list moves on. */
  deadline?: number;
  /**
   * A model name: the model that takes a request the first one declined, or failed on as a provider (a 5xx), another model of the same provider,
   * base url and key. It is asked once, through the provider's own fallback where it has one (the model layer says which). A list: the models
   * asked in turn whenever the one before gave no usable answer, each with its own effort, hosts and deadline.
   */
  fallback?: string | ModelStep[];
  /** The long edge, in pixels, the screenshots this model reads are scaled down to; default DEFAULT_MAX_IMAGE_EDGE. A model resizes an image over either of its own limits, the long edge and the visual tokens (one per 28 × 28 pixels), which would shift its points: 1092 for Opus 4.6, Sonnet 4.6 and older (1568 px and 1,568 tokens), the largest edge that fits them at any aspect ratio. */
  maxImageEdge?: number;
}

/** Current Claude models read images up to 2576 px on the long edge and 4,784 visual tokens as they are; 1920 fits both at any aspect ratio and sends a full-HD screen unscaled. */
export const DEFAULT_MAX_IMAGE_EDGE = 1920;

/** Where a device project runs; a project with `platform` runs its app natively through agent-device instead of a browser. */
export type DevicePlatform = "ios" | "android" | "macos" | "linux";
export const DEVICE_PLATFORMS: DevicePlatform[] = ["ios", "android", "macos", "linux"];

export interface Project {
  name: string;
  /** Web projects: a device descriptor name, e.g. "iPhone 17" or "Desktop Firefox". Device projects: the simulator or emulator agent-device should use, by name (default: the booted one). */
  device?: string;
  /** Set on a device project. */
  platform?: DevicePlatform;
  /** Device projects: bundle id, package name or path to a build; product.yaml `apps.<platform>` overrides it per environment. A browser (`com.apple.mobilesafari`, `com.android.chrome`: `BROWSER_APPS` of @omniqa/device) makes it a mobile web project on the real engine, opened on the environment url. */
  app?: string;
  /** A web project on the real Chrome of an Android device or emulator adb lists (`serial` picks one); nothing is emulated. */
  android?: { serial?: string };
  /** A web project's viewport in CSS pixels, over its descriptor's (or the default 1280 × 720): a desktop 1920 wide. */
  viewport?: { width: number; height: number };
}

/** Where a platform's apps run: simulators and emulators on this machine, a host running `agent-device proxy`, a device cloud, or nowhere. */
export type DeviceRunnerKind = "local" | "remote" | "cloud" | "none";
export const DEVICE_RUNNERS: DeviceRunnerKind[] = ["local", "remote", "cloud", "none"];

export interface DeviceRunner {
  runner: DeviceRunnerKind;
  /** remote: the proxy base url, `https://host/agent-device`. Required. */
  url?: string;
  /** remote or cloud: the env var holding the token or credential; names only, never values. Remote default: AGENT_DEVICE_DAEMON_AUTH_TOKEN. */
  tokenEnv?: string;
  /** cloud: an agent-device device-cloud provider (browserstack, aws-device-farm, testmu, limrun). Required. */
  provider?: string;
}

export const DEFAULT_RUNNER: DeviceRunner = { runner: "local" };

/** The runner of a platform: `devices.<platform>`, else local. */
export function runnerFor(config: Pick<OmniqaConfig, "devices">, platform: DevicePlatform): DeviceRunner {
  return config.devices[platform] ?? DEFAULT_RUNNER;
}

/** `desktop`, `mobile (iPhone 15)`, `android-web (chrome on android)`, `ios (ios com.apple.MobileAddressBook)`: how status, doctor, the MCP tools and the kernel name a project. */
export function describeProject(p: Project): string {
  if (p.platform !== undefined) return `${p.name} (${p.platform}${p.app === undefined ? "" : ` ${p.app}`})`;
  if (p.android !== undefined) return `${p.name} (chrome on android${p.android.serial === undefined ? "" : ` ${p.android.serial}`})`;
  return p.device === undefined ? p.name : `${p.name} (${p.device})`;
}

/** Where the product's changes come from: webhooks into `omniqa serve`, or polling; the changelog pipeline syncs them. */
export interface ChangelogConfig {
  host: "github" | "gitlab";
  /** owner/repo on GitHub, the namespaced project path on GitLab. */
  repo: string;
  /** The branch whose pushes count as product changes. Default main. */
  branch: string;
  /** Default webhook. */
  mode: "webhook" | "poll";
  /** Poll interval in minutes. Default 15. */
  pollMinutes: number;
  /** Name of the env var holding the webhook secret (GitHub) or secret token (GitLab). Default <HOST>_WEBHOOK_SECRET. */
  webhookSecretEnv: string;
  /** Name of the env var holding a token that reads the product repository: read first wherever the repository is read (the compare, branch head, merged requests and releases through the host's API; the clone and pull of its git url). Unset, the host's token is used (`gitHosts.<host>.tokenEnv`, else `<HOST>_TOKEN`), so a public repository needs nothing. Default PRODUCT_REPO_TOKEN; set it to rename the variable. */
  tokenEnv: string;
}

/** Where a sync tells the team what happened: a Slack incoming webhook url (Mattermost, Rocket.Chat and Google Chat take the same `{ text }` body) in the named env var. Always present: the variable unset, a sync with something to send logs one line. */
export interface NotifyConfig {
  /** Default SLACK_WEBHOOK_URL; set it to rename the variable. */
  webhookEnv: string;
}

/** What the suite covers. */
export interface ScopeConfig {
  /** Agentic end-to-end tests. Default true. */
  e2e: boolean;
  /** Deterministic API tests from the endpoint map. Default false. */
  api: boolean;
  /** Screenshot tests: every page of .omniqa/visual-pages.yaml against its baseline. Default false. */
  visual: boolean;
}

export interface OmniqaConfig {
  models: { default: ModelRef } & Partial<Record<Role, ModelRef>>;
  testIdAttribute: string;
  engines: "web"[];
  projects: Project[];
  /** Where each platform's apps run; a platform without an entry runs locally. */
  devices: Partial<Record<DevicePlatform, DeviceRunner>>;
  testDir: string;
  gitHosts: Record<string, unknown>;
  /** How heals and generated tests reach git: branches that only take pull requests. */
  persist: { protectedBranches: string[] };
  changelog?: ChangelogConfig;
  notify: NotifyConfig;
  scope: ScopeConfig;
}

type ModelRefInput = Omit<ModelRef, "apiKeyEnv"> & { apiKeyEnv?: string };

/** What a user writes in omniqa.config.ts. Only models.default is required. */
export interface OmniqaConfigInput {
  models: { default: ModelRefInput } & Partial<Record<Role, ModelRefInput>> & {
    /** @deprecated v1 name of `writer`; loads with a warning. */
    generator?: ModelRefInput;
    /** @deprecated v1 name of `chat`; loads with a warning. */
    ticket?: ModelRefInput;
  };
  testIdAttribute?: string;
  engines?: "web"[];
  projects?: Project[];
  devices?: Partial<Record<DevicePlatform, DeviceRunner>>;
  testDir?: string;
  gitHosts?: Record<string, unknown>;
  persist?: { protectedBranches?: string[] };
  changelog?: { host: ChangelogConfig["host"]; repo: string; branch?: string; mode?: ChangelogConfig["mode"]; pollMinutes?: number; webhookSecretEnv?: string; tokenEnv?: string };
  notify?: { webhookEnv: string };
  scope?: Partial<ScopeConfig>;
}

const PROVIDERS: Provider[] = ["anthropic", "openai-compatible"];
const EFFORTS: Effort[] = ["none", "low", "medium", "high", "xhigh", "max"];
const ROLES: Role[] = ["executor", "reviewer", "writer", "analyst", "chat", "visual", "visualProber", "visualConfirmer"];
/** v1 role names, accepted at load so an older omniqa.config.ts keeps working. */
const RENAMED: Record<string, Role> = { generator: "writer", ticket: "chat" };
const warned = new Set<string>();
/** Once per process, and never inside a test process (one per file; each would repeat it). */
function warnOnce(message: string): void {
  if (warned.has(message) || process.env.OMNIQA_RUN !== undefined) return;
  warned.add(message);
  process.stderr.write(`omniqa.config: ${message}\n`);
}
/** The key name the loader assumes when a model names none. Configs written without `apiKeyEnv` rely on it, so it never changes. */
export const DEFAULT_KEY_ENV: Record<Provider, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  "openai-compatible": "OPENAI_API_KEY",
};
export const CONFIG_FILES = ["omniqa.config.ts", "omniqa.config.mts", "omniqa.config.js", "omniqa.config.mjs"];

class ConfigError extends Error {}

const isWholeAbove0 = (n: unknown): boolean => typeof n === "number" && Number.isInteger(n) && n > 0;

function fail(message: string): never {
  throw new ConfigError(`omniqa.config: ${message}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeModel(path: string, v: unknown): ModelRef {
  if (!isRecord(v)) fail(`${path} must be an object`);
  const provider = v.provider;
  if (typeof provider !== "string" || !PROVIDERS.includes(provider as Provider)) {
    fail(`${path}.provider must be one of ${PROVIDERS.join(", ")}`);
  }
  if (provider === "openai-compatible" && typeof v.baseUrl !== "string") fail(`${path}.baseUrl is required for openai-compatible`);
  if (v.maxImageEdge !== undefined && (typeof v.maxImageEdge !== "number" || !Number.isInteger(v.maxImageEdge) || v.maxImageEdge < 1)) fail(`${path}.maxImageEdge must be a positive integer`);
  const fallback = v.fallback;
  if (fallback !== undefined && !(typeof fallback === "string" && fallback !== "") && !(Array.isArray(fallback) && fallback.length > 0)) fail(`${path}.fallback must be a model name or a list of models`);
  if (fallback === v.model) fail(`${path}.fallback must name another model than ${path}.model`);
  const ref: ModelRef = {
    provider: provider as Provider,
    ...modelStep(path, v),
    apiKeyEnv: typeof v.apiKeyEnv === "string" ? v.apiKeyEnv : DEFAULT_KEY_ENV[provider as Provider],
  };
  if (typeof v.baseUrl === "string") ref.baseUrl = v.baseUrl;
  if (typeof fallback === "string") ref.fallback = fallback;
  else if (Array.isArray(fallback)) ref.fallback = fallback.map((step: unknown, i) => (isRecord(step) ? modelStep(`${path}.fallback[${i}]`, step) : fail(`${path}.fallback[${i}] must be an object`)));
  if (v.maxImageEdge !== undefined) ref.maxImageEdge = v.maxImageEdge as number;
  return ref;
}

/** The fields a role's model and each model of its fallback list share: the model, its effort, hosts and deadline. */
function modelStep(path: string, v: Record<string, unknown>): ModelStep {
  if (typeof v.model !== "string" || v.model === "") fail(`${path}.model is required`);
  if (v.effort !== undefined && !EFFORTS.includes(v.effort as Effort)) fail(`${path}.effort must be one of ${EFFORTS.join(", ")}`);
  if (v.hosts !== undefined && !(Array.isArray(v.hosts) && v.hosts.length > 0 && v.hosts.every((h) => typeof h === "string" && h !== ""))) fail(`${path}.hosts must be a list of host names`);
  if (v.deadline !== undefined && !(typeof v.deadline === "number" && v.deadline > 0)) fail(`${path}.deadline must be a number of seconds above 0`);
  const step: ModelStep = { model: v.model };
  if (v.effort !== undefined) step.effort = v.effort as Effort;
  if (v.hosts !== undefined) step.hosts = v.hosts as string[];
  if (v.deadline !== undefined) step.deadline = v.deadline;
  return step;
}

function normalizeProjects(v: unknown): Project[] {
  if (v === undefined) return [{ name: "desktop" }];
  if (!Array.isArray(v) || v.length === 0) fail("projects must be a non-empty array");
  return v.map((p, i) => {
    if (!isRecord(p) || typeof p.name !== "string" || p.name === "") fail(`projects[${i}].name is required`);
    const project: Project = { name: p.name };
    if (p.platform !== undefined) {
      if (!DEVICE_PLATFORMS.includes(p.platform as DevicePlatform)) fail(`projects[${i}].platform must be one of ${DEVICE_PLATFORMS.join(", ")}`);
      project.platform = p.platform as DevicePlatform;
    }
    for (const key of ["app", "device"] as const) {
      const value = p[key];
      if (value === undefined) continue;
      if (typeof value !== "string") fail(`projects[${i}].${key} must be a string`);
      if (key !== "device" && project.platform === undefined) fail(`projects[${i}].${key} needs projects[${i}].platform`);
      project[key] = value;
    }
    if (p.android !== undefined) {
      if (!isRecord(p.android) || (p.android.serial !== undefined && typeof p.android.serial !== "string")) fail(`projects[${i}].android must be an object with an optional string serial`);
      if (project.platform !== undefined) fail(`projects[${i}].android is a web project on the device's Chrome: drop platform (a native app is a device project)`);
      if (project.device !== undefined) fail(`projects[${i}].android runs the real Chrome of the device: drop device (a descriptor is the emulation tier)`);
      project.android = p.android.serial === undefined ? {} : { serial: p.android.serial as string };
    }
    if (p.viewport !== undefined) {
      const size = p.viewport;
      if (!isRecord(size) || !isWholeAbove0(size.width) || !isWholeAbove0(size.height)) fail(`projects[${i}].viewport must be { width, height } in whole CSS pixels above 0`);
      if (project.platform !== undefined || project.android !== undefined) fail(`projects[${i}].viewport is a browser's: drop it from a device or android project`);
      project.viewport = { width: size.width as number, height: size.height as number };
    }
    return project;
  });
}

function normalizeDevices(v: unknown): OmniqaConfig["devices"] {
  if (v === undefined) return {};
  if (!isRecord(v)) fail("devices must be an object");
  const devices: OmniqaConfig["devices"] = {};
  for (const [platform, raw] of Object.entries(v)) {
    const path = `devices.${platform}`;
    if (!DEVICE_PLATFORMS.includes(platform as DevicePlatform)) fail(`${path} is not a platform; known: ${DEVICE_PLATFORMS.join(", ")}`);
    if (!isRecord(raw)) fail(`${path} must be an object`);
    if (!DEVICE_RUNNERS.includes(raw.runner as DeviceRunnerKind)) fail(`${path}.runner must be one of ${DEVICE_RUNNERS.join(", ")}`);
    const runner: DeviceRunner = { runner: raw.runner as DeviceRunnerKind };
    for (const key of ["url", "tokenEnv", "provider"] as const) {
      const value = raw[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || value === "") fail(`${path}.${key} must be a non-empty string`);
      runner[key] = value;
    }
    if (runner.runner === "remote" && runner.url === undefined) fail(`${path}.url is required for runner "remote"`);
    if (runner.runner === "cloud" && runner.provider === undefined) fail(`${path}.provider is required for runner "cloud"`);
    devices[platform as DevicePlatform] = runner;
  }
  return devices;
}

function normalizePersist(v: unknown): OmniqaConfig["persist"] {
  if (v === undefined) return { protectedBranches: ["main", "master"] };
  if (!isRecord(v)) fail("persist must be an object");
  const branches = v.protectedBranches;
  if (branches === undefined) return { protectedBranches: ["main", "master"] };
  if (!Array.isArray(branches) || branches.some((b) => typeof b !== "string")) fail("persist.protectedBranches must be a list of branch names");
  return { protectedBranches: branches as string[] };
}

const HOSTS: ChangelogConfig["host"][] = ["github", "gitlab"];
const MODES: ChangelogConfig["mode"][] = ["webhook", "poll"];

function normalizeChangelog(v: unknown): ChangelogConfig | undefined {
  if (v === undefined) return undefined;
  if (!isRecord(v)) fail("changelog must be an object");
  const host = v.host;
  if (typeof host !== "string" || !HOSTS.includes(host as ChangelogConfig["host"])) fail(`changelog.host must be one of ${HOSTS.join(", ")}`);
  if (typeof v.repo !== "string" || v.repo === "") fail("changelog.repo is required");
  if (v.branch !== undefined && (typeof v.branch !== "string" || v.branch === "")) fail("changelog.branch must be a branch name");
  if (v.mode !== undefined && !MODES.includes(v.mode as ChangelogConfig["mode"])) fail(`changelog.mode must be one of ${MODES.join(", ")}`);
  if (v.pollMinutes !== undefined && (typeof v.pollMinutes !== "number" || !Number.isInteger(v.pollMinutes) || v.pollMinutes < 1)) fail("changelog.pollMinutes must be a positive integer");
  if (v.webhookSecretEnv !== undefined && (typeof v.webhookSecretEnv !== "string" || v.webhookSecretEnv === "")) fail("changelog.webhookSecretEnv must be an environment variable name");
  if (v.tokenEnv !== undefined && (typeof v.tokenEnv !== "string" || v.tokenEnv === "")) fail("changelog.tokenEnv must be an environment variable name");
  return {
    host: host as ChangelogConfig["host"],
    repo: v.repo,
    branch: (v.branch as string | undefined) ?? "main",
    mode: (v.mode as ChangelogConfig["mode"] | undefined) ?? "webhook",
    pollMinutes: (v.pollMinutes as number | undefined) ?? 15,
    webhookSecretEnv: (v.webhookSecretEnv as string | undefined) ?? `${host.toUpperCase()}_WEBHOOK_SECRET`,
    tokenEnv: (v.tokenEnv as string | undefined) ?? "PRODUCT_REPO_TOKEN",
  };
}

function normalizeNotify(v: unknown): NotifyConfig {
  if (v === undefined) return { webhookEnv: "SLACK_WEBHOOK_URL" };
  if (!isRecord(v)) fail("notify must be an object");
  if (typeof v.webhookEnv !== "string" || v.webhookEnv === "") fail("notify.webhookEnv is required: the name of the env var holding the webhook url");
  return { webhookEnv: v.webhookEnv };
}

function normalizeScope(v: unknown): ScopeConfig {
  if (v === undefined) return { e2e: true, api: false, visual: false };
  if (!isRecord(v)) fail("scope must be an object");
  for (const key of ["e2e", "api", "visual"] as const) if (v[key] !== undefined && typeof v[key] !== "boolean") fail(`scope.${key} must be true or false`);
  return { e2e: (v.e2e as boolean | undefined) ?? true, api: (v.api as boolean | undefined) ?? false, visual: (v.visual as boolean | undefined) ?? false };
}

function optionalRecord(path: string, v: unknown): Record<string, unknown> {
  if (v === undefined) return {};
  if (!isRecord(v)) fail(`${path} must be an object`);
  return v;
}

/** Validate a raw config object and fill defaults. Throws with a path-qualified message; `warn` receives deprecations. */
export function normalizeConfig(input: unknown, warn: (message: string) => void = warnOnce): OmniqaConfig {
  if (!isRecord(input)) fail("default export must be an object");
  if (!isRecord(input.models) || input.models.default === undefined) fail("models.default is required");
  const models: OmniqaConfig["models"] = { default: normalizeModel("models.default", input.models.default) };
  for (const role of ROLES) {
    if (input.models[role] !== undefined) models[role] = normalizeModel(`models.${role}`, input.models[role]);
  }
  for (const [old, role] of Object.entries(RENAMED)) {
    if (input.models[old] === undefined) continue;
    warn(`models.${old} is deprecated; it configures models.${role} now`);
    models[role] ??= normalizeModel(`models.${old}`, input.models[old]);
  }
  if (input.testIdAttribute !== undefined && typeof input.testIdAttribute !== "string") fail("testIdAttribute must be a string");
  if (input.engines !== undefined && (!Array.isArray(input.engines) || input.engines.some((e) => e !== "web"))) {
    fail('engines may only contain "web" in this version');
  }
  if (input.testDir !== undefined && typeof input.testDir !== "string") fail("testDir must be a string");
  const projects = normalizeProjects(input.projects);
  const devices = normalizeDevices(input.devices);
  projects.forEach((p, i) => {
    if (p.platform !== undefined && devices[p.platform]?.runner === "none") fail(`projects[${i}].platform "${p.platform}" has runner "none" in devices.${p.platform}; set devices.${p.platform}.runner to local, remote or cloud`);
  });
  const changelog = normalizeChangelog(input.changelog);
  const notify = normalizeNotify(input.notify);
  return {
    models,
    testIdAttribute: (input.testIdAttribute as string | undefined) ?? "data-testid",
    engines: (input.engines as "web"[] | undefined) ?? ["web"],
    projects,
    devices,
    testDir: (input.testDir as string | undefined) ?? "tests",
    gitHosts: optionalRecord("gitHosts", input.gitHosts),
    persist: normalizePersist(input.persist),
    ...(changelog === undefined ? {} : { changelog }),
    notify,
    scope: normalizeScope(input.scope),
  };
}

/** What each file of a project held when it was last imported. */
const imported = new Map<string, string>();
const modules = createRequire(import.meta.url).cache;

/**
 * A project's own module (its config, its visual hooks), whose content is `text`. Bun keeps an import per file for the life
 * of the process, so a file that changed since (omniqa add writes the config's scope and goes on) is dropped from Bun's
 * modules first and read as it is now; one that did not is the module it was.
 */
export async function importFile(file: string, text: Buffer): Promise<{ default?: unknown }> {
  const hash = createHash("sha1").update(text).digest("hex");
  if (imported.get(file) !== hash) delete modules[file];
  imported.set(file, hash);
  return (await import(pathToFileURL(file).href)) as { default?: unknown };
}

/** Find and import omniqa.config.{ts,mts,js,mjs} in `dir`, then normalize its default export. */
export async function loadConfig(dir: string): Promise<OmniqaConfig> {
  for (const name of CONFIG_FILES) {
    const file = join(dir, name);
    const text = await readFile(file).catch(() => undefined);
    if (text === undefined) continue;
    return normalizeConfig((await importFile(file, text)).default);
  }
  fail(`no ${CONFIG_FILES.join(" or ")} found in ${dir}`);
}
