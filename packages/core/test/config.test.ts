import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_IMAGE_EDGE, describeProject, normalizeConfig, loadConfig, runnerFor } from "../src/config.ts";
import { secretValues } from "../src/kernel.ts";

const minimal = { models: { default: { provider: "anthropic", model: "claude-opus-5-5" } } };

test("applies defaults", () => {
  const c = normalizeConfig(minimal);
  assert.equal(c.testIdAttribute, "data-testid");
  assert.deepEqual(c.engines, ["web"]);
  assert.deepEqual(c.projects, [{ name: "desktop" }]);
  assert.equal(c.testDir, "tests");
  assert.equal(c.models.default.apiKeyEnv, "ANTHROPIC_API_KEY");
});

test("keeps explicit values and per-role models", () => {
  const c = normalizeConfig({
    ...minimal,
    testIdAttribute: "data-class",
    projects: [{ name: "desktop" }, { name: "mobile", device: "iPhone 15" }],
    models: {
      ...minimal.models,
      executor: { provider: "openai-compatible", model: "llama", baseUrl: "http://localhost:11434/v1", effort: "low" },
    },
  });
  assert.equal(c.testIdAttribute, "data-class");
  assert.equal(c.projects[1]?.device, "iPhone 15");
  assert.equal(c.models.executor?.baseUrl, "http://localhost:11434/v1");
  assert.equal(c.models.executor?.apiKeyEnv, "OPENAI_API_KEY");
});

test("rejects a missing default model", () => {
  assert.throws(() => normalizeConfig({}), /models\.default/);
});

test("rejects an unknown provider", () => {
  assert.throws(() => normalizeConfig({ models: { default: { provider: "x", model: "m" } } }), /provider/);
});

test("rejects openai-compatible without baseUrl", () => {
  assert.throws(() => normalizeConfig({ models: { default: { provider: "openai-compatible", model: "m" } } }), /baseUrl/);
});

test("rejects an unknown effort and a project without a name", () => {
  assert.throws(() => normalizeConfig({ models: { default: { provider: "anthropic", model: "m", effort: "ultra" } } }), /effort/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ device: "iPhone 15" }] }), /projects\[0\]\.name/);
});

test("maxImageEdge loads per model and is left out when unset, the agent then using 1920; anything but a positive integer is refused", () => {
  assert.equal(DEFAULT_MAX_IMAGE_EDGE, 1920);
  const c = normalizeConfig({ models: { default: { provider: "anthropic", model: "claude-opus-5-5" }, executor: { provider: "anthropic", model: "claude-sonnet-4-6", maxImageEdge: 1568 } } });
  assert.deepEqual(c.models.executor, { provider: "anthropic", model: "claude-sonnet-4-6", apiKeyEnv: "ANTHROPIC_API_KEY", maxImageEdge: 1568 });
  assert.deepEqual(c.models.default, { provider: "anthropic", model: "claude-opus-5-5", apiKeyEnv: "ANTHROPIC_API_KEY" }, "a config without it loads as before");
  for (const bad of [0, -1, 1.5, "1920"]) assert.throws(() => normalizeConfig({ models: { default: { provider: "anthropic", model: "m", maxImageEdge: bad } } }), /^Error: omniqa\.config: models\.default\.maxImageEdge must be a positive integer$/, String(bad));
});

test("a model may name a fallback, another model of the same provider; a config without one loads as before, and anything but another model's name is refused", () => {
  const c = normalizeConfig({ models: { default: { provider: "anthropic", model: "claude-sonnet-5-5" }, reviewer: { provider: "anthropic", model: "claude-opus-5-5", effort: "high", fallback: "claude-opus-4-8" } } });
  assert.deepEqual(c.models.reviewer, { provider: "anthropic", model: "claude-opus-5-5", apiKeyEnv: "ANTHROPIC_API_KEY", effort: "high", fallback: "claude-opus-4-8" });
  assert.deepEqual(c.models.default, { provider: "anthropic", model: "claude-sonnet-5-5", apiKeyEnv: "ANTHROPIC_API_KEY" }, "a config without it loads as before");
  for (const bad of ["", 1, []]) assert.throws(() => normalizeConfig({ models: { default: { provider: "anthropic", model: "m", fallback: bad } } }), /^Error: omniqa\.config: models\.default\.fallback must be a model name or a list of models$/, String(bad));
  assert.throws(() => normalizeConfig({ models: { default: { provider: "anthropic", model: "m", fallback: "m" } } }), /^Error: omniqa\.config: models\.default\.fallback must name another model than models\.default\.model$/);
});

test("the visual roles load like any other; a model may turn reasoning off, name the OpenRouter hosts that serve it and a deadline, and list fallbacks that each say their own", () => {
  const openRouter = { provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" };
  const visual = { ...openRouter, model: "vendor/judge-1017", effort: "low", hosts: ["host-a/fp8", "host-b"], deadline: 120, fallback: [{ model: "vendor/judge-1017", effort: "none", hosts: ["host-c"], deadline: 90 }, { model: "other/model", effort: "low", deadline: 120 }] };
  const c = normalizeConfig({ models: { default: { provider: "anthropic", model: "m" }, visual, visualProber: { ...openRouter, model: "vendor/judge", effort: "none", hosts: ["host-c"], deadline: 45 }, visualConfirmer: { ...openRouter, model: "other/model", effort: "low", deadline: 60 } } });
  assert.deepEqual(c.models.visual, visual);
  assert.deepEqual(c.models.visualProber, { ...openRouter, model: "vendor/judge", effort: "none", hosts: ["host-c"], deadline: 45 });
  assert.deepEqual(c.models.visualConfirmer, { ...openRouter, model: "other/model", effort: "low", deadline: 60 });
  const bad = (extra: Record<string, unknown>) => () => normalizeConfig({ models: { default: { provider: "anthropic", model: "m" }, visual: { ...openRouter, model: "j", ...extra } } });
  for (const hosts of [[], [""], "host-a", [1]]) assert.throws(bad({ hosts }), /^Error: omniqa\.config: models\.visual\.hosts must be a list of host names$/, JSON.stringify(hosts));
  for (const deadline of [0, -1, "90"]) assert.throws(bad({ deadline }), /^Error: omniqa\.config: models\.visual\.deadline must be a number of seconds above 0$/, JSON.stringify(deadline));
  assert.throws(bad({ fallback: ["other/model"] }), /^Error: omniqa\.config: models\.visual\.fallback\[0\] must be an object$/);
  assert.throws(bad({ fallback: [{ effort: "low" }] }), /^Error: omniqa\.config: models\.visual\.fallback\[0\]\.model is required$/);
  assert.throws(bad({ fallback: [{ model: "j2", effort: "loud" }] }), /^Error: omniqa\.config: models\.visual\.fallback\[0\]\.effort must be one of none, low, medium, high, xhigh, max$/);
  assert.throws(bad({ fallback: [{ model: "j2", deadline: 0 }] }), /^Error: omniqa\.config: models\.visual\.fallback\[0\]\.deadline must be a number of seconds above 0$/);
  assert.throws(bad({ fallback: [{ model: "j2", hosts: "h" }] }), /^Error: omniqa\.config: models\.visual\.fallback\[0\]\.hosts must be a list of host names$/);
});

test("loadConfig imports omniqa.config.ts from a directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-config-"));
  await writeFile(
    join(dir, "omniqa.config.ts"),
    `export default { models: { default: { provider: "anthropic", model: "m" } }, testDir: "e2e" };\n`,
  );
  const c = await loadConfig(dir);
  assert.equal(c.testDir, "e2e");
  assert.equal(c.testIdAttribute, "data-testid");
});

test("loadConfig reads the file again once its content changed: a command that edits its config goes on with what it wrote", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-config-"));
  const text = (api: boolean): string => `export default { models: { default: { provider: "anthropic", model: "m" } }, scope: { api: ${api} } };\n`;
  await writeFile(join(dir, "omniqa.config.ts"), text(false));
  assert.equal((await loadConfig(dir)).scope.api, false);
  await writeFile(join(dir, "omniqa.config.ts"), text(true));
  assert.equal((await loadConfig(dir)).scope.api, true);
});

test("loadConfig fails clearly when no config file exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-config-"));
  await assert.rejects(loadConfig(dir), /omniqa\.config/);
});

test("persist settings default to main and master as protected branches", () => {
  assert.deepEqual(normalizeConfig(minimal).persist, { protectedBranches: ["main", "master"] });
  assert.deepEqual(normalizeConfig({ ...minimal, persist: { protectedBranches: ["release"] } }).persist, { protectedBranches: ["release"] });
  assert.throws(() => normalizeConfig({ ...minimal, persist: { protectedBranches: "main" } }), /persist\.protectedBranches/);
});

test("gitHosts must be an object", () => {
  assert.throws(() => normalizeConfig({ ...minimal, gitHosts: [] }), /omniqa\.config: gitHosts must be an object/);
});

test("changelog is optional, validated with path-qualified errors and filled with its defaults", () => {
  assert.equal(normalizeConfig(minimal).changelog, undefined);
  assert.deepEqual(normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r" } }).changelog, { host: "github", repo: "o/r", branch: "main", mode: "webhook", pollMinutes: 15, webhookSecretEnv: "GITHUB_WEBHOOK_SECRET", tokenEnv: "PRODUCT_REPO_TOKEN" });
  assert.deepEqual(normalizeConfig({ ...minimal, changelog: { host: "gitlab", repo: "g/s/p", branch: "develop", mode: "poll", pollMinutes: 5, webhookSecretEnv: "HOOK" } }).changelog, { host: "gitlab", repo: "g/s/p", branch: "develop", mode: "poll", pollMinutes: 5, webhookSecretEnv: "HOOK", tokenEnv: "PRODUCT_REPO_TOKEN" });
  assert.equal(normalizeConfig({ ...minimal, changelog: { host: "gitlab", repo: "g/s/p" } }).changelog?.webhookSecretEnv, "GITLAB_WEBHOOK_SECRET");
  assert.throws(() => normalizeConfig({ ...minimal, changelog: { host: "bitbucket", repo: "o/r" } }), /omniqa\.config: changelog\.host must be one of github, gitlab/);
  assert.throws(() => normalizeConfig({ ...minimal, changelog: { host: "github" } }), /changelog\.repo is required/);
  assert.throws(() => normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r", branch: 1 } }), /changelog\.branch must be a branch name/);
  assert.throws(() => normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r", mode: "cron" } }), /changelog\.mode must be one of webhook, poll/);
  assert.throws(() => normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r", pollMinutes: 0 } }), /changelog\.pollMinutes must be a positive integer/);
  assert.throws(() => normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r", webhookSecretEnv: "" } }), /changelog\.webhookSecretEnv must be an environment variable name/);
  assert.throws(() => normalizeConfig({ ...minimal, changelog: [] }), /changelog must be an object/);
});

test("scope defaults to e2e only and takes booleans", () => {
  assert.deepEqual(normalizeConfig(minimal).scope, { e2e: true, api: false, visual: false });
  assert.deepEqual(normalizeConfig({ ...minimal, scope: { api: true } }).scope, { e2e: true, api: true, visual: false });
  assert.deepEqual(normalizeConfig({ ...minimal, scope: { visual: true } }).scope, { e2e: true, api: false, visual: true });
  assert.throws(() => normalizeConfig({ ...minimal, scope: { visual: 1 } }), /omniqa\.config: scope\.visual must be true or false/);
  assert.throws(() => normalizeConfig({ ...minimal, scope: { e2e: "yes" } }), /omniqa\.config: scope\.e2e must be true or false/);
  assert.throws(() => normalizeConfig({ ...minimal, scope: 1 }), /scope must be an object/);
});

test("the six roles are configurable; generator and ticket still load as writer and chat with one warning each", () => {
  const warnings: string[] = [];
  const c = normalizeConfig({ ...minimal, models: { ...minimal.models, writer: { provider: "anthropic", model: "w" }, analyst: { provider: "anthropic", model: "a" }, chat: { provider: "anthropic", model: "c" } } }, (m) => warnings.push(m));
  assert.equal(c.models.writer?.model, "w");
  assert.equal(c.models.analyst?.model, "a");
  assert.equal(c.models.chat?.model, "c");
  assert.deepEqual(warnings, []);
  const old = normalizeConfig({ ...minimal, models: { ...minimal.models, generator: { provider: "anthropic", model: "g" }, ticket: { provider: "anthropic", model: "t" } } }, (m) => warnings.push(m));
  assert.equal(old.models.writer?.model, "g");
  assert.equal(old.models.chat?.model, "t");
  assert.equal((old.models as Record<string, unknown>).generator, undefined);
  assert.deepEqual(warnings, ["models.generator is deprecated; it configures models.writer now", "models.ticket is deprecated; it configures models.chat now"]);
});

test("a config an older OmniQA wrote for its security tests still loads, and what it says of them is not read: scope.security and the two roles of the agent scan", () => {
  const c = normalizeConfig({ ...minimal, scope: { api: true, security: true }, models: { ...minimal.models, security: { provider: "openai-compatible", model: "moonshotai/kimi-k3.1-pro", effort: "high" }, securityReviewer: { provider: "anthropic" } } });
  assert.deepEqual(c.scope, { e2e: true, api: true, visual: false });
  assert.deepEqual(Object.keys(c.models), ["default"]);
  assert.deepEqual(normalizeConfig({ ...minimal, scope: { security: "yes" } }).scope, { e2e: true, api: false, visual: false });
});

test("a project with a platform is a device project: app, device and remote are kept, the platform is validated", () => {
  const c = normalizeConfig({ ...minimal, projects: [{ name: "desktop" }, { name: "ios", platform: "ios", app: "com.apple.MobileAddressBook" }, { name: "android", platform: "android", app: "com.android.contacts", device: "Pixel_9" }] });
  assert.deepEqual(c.projects[1], { name: "ios", platform: "ios", app: "com.apple.MobileAddressBook" });
  assert.deepEqual(c.projects[2], { name: "android", platform: "android", app: "com.android.contacts", device: "Pixel_9" });
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "w", platform: "windows" }] }), /omniqa\.config: projects\[0\]\.platform must be one of ios, android, macos, linux/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "x", app: "com.x" }] }), /omniqa\.config: projects\[0\]\.app needs projects\[0\]\.platform/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "x", platform: "ios", app: 3 }] }), /omniqa\.config: projects\[0\]\.app must be a string/);
});

test("an android project is a web project on the device's Chrome: an object with an optional serial, never with a platform or a descriptor", () => {
  const c = normalizeConfig({ ...minimal, projects: [{ name: "desktop" }, { name: "android-web", android: {} }, { name: "pixel", android: { serial: "emulator-5554" } }] });
  assert.deepEqual(c.projects.slice(1), [{ name: "android-web", android: {} }, { name: "pixel", android: { serial: "emulator-5554" } }]);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "x", android: true }] }), /omniqa\.config: projects\[0\]\.android must be an object with an optional string serial/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "x", android: { serial: 5 } }] }), /projects\[0\]\.android must be an object with an optional string serial/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "x", android: {}, platform: "android", app: "com.x" }] }), /projects\[0\]\.android is a web project on the device's Chrome: drop platform/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "x", android: {}, device: "Pixel 7" }] }), /projects\[0\]\.android runs the real Chrome of the device: drop device/);
});

test("describeProject names the Playwright device or the platform and app", () => {
  assert.equal(describeProject({ name: "desktop" }), "desktop");
  assert.equal(describeProject({ name: "mobile", device: "iPhone 15" }), "mobile (iPhone 15)");
  assert.equal(describeProject({ name: "ios", platform: "ios", app: "com.apple.MobileAddressBook" }), "ios (ios com.apple.MobileAddressBook)");
  assert.equal(describeProject({ name: "mac", platform: "macos" }), "mac (macos)");
  assert.equal(describeProject({ name: "android-web", android: {} }), "android-web (chrome on android)");
  assert.equal(describeProject({ name: "pixel", android: { serial: "emulator-5554" } }), "pixel (chrome on android emulator-5554)");
});

test("devices name where each platform's apps run: local by default, remote with a url, cloud with a provider, none; validated", () => {
  const c = normalizeConfig(minimal);
  assert.deepEqual(c.devices, {});
  assert.deepEqual(runnerFor(c, "ios"), { runner: "local" });
  const d = normalizeConfig({ ...minimal, devices: { ios: { runner: "remote", url: "https://mac/agent-device", tokenEnv: "MAC_TOKEN" }, android: { runner: "cloud", provider: "browserstack", tokenEnv: "BROWSERSTACK_ACCESS_KEY" }, linux: { runner: "none" } } });
  assert.deepEqual(d.devices, { ios: { runner: "remote", url: "https://mac/agent-device", tokenEnv: "MAC_TOKEN" }, android: { runner: "cloud", provider: "browserstack", tokenEnv: "BROWSERSTACK_ACCESS_KEY" }, linux: { runner: "none" } });
  assert.deepEqual(runnerFor(d, "macos"), { runner: "local" });
  assert.throws(() => normalizeConfig({ ...minimal, devices: { windows: { runner: "local" } } }), /omniqa\.config: devices\.windows is not a platform; known: ios, android, macos, linux/);
  assert.throws(() => normalizeConfig({ ...minimal, devices: { ios: { runner: "usb" } } }), /omniqa\.config: devices\.ios\.runner must be one of local, remote, cloud, none/);
  assert.throws(() => normalizeConfig({ ...minimal, devices: { ios: { runner: "remote" } } }), /omniqa\.config: devices\.ios\.url is required for runner "remote"/);
  assert.throws(() => normalizeConfig({ ...minimal, devices: { ios: { runner: "cloud" } } }), /omniqa\.config: devices\.ios\.provider is required for runner "cloud"/);
  assert.throws(() => normalizeConfig({ ...minimal, devices: { ios: { runner: "local", tokenEnv: "" } } }), /omniqa\.config: devices\.ios\.tokenEnv must be a non-empty string/);
  assert.throws(() => normalizeConfig({ ...minimal, devices: { ios: { runner: "none" } }, projects: [{ name: "desktop" }, { name: "ios", platform: "ios", app: "com.x" }] }), /omniqa\.config: projects\[1\]\.platform "ios" has runner "none" in devices\.ios; set devices\.ios\.runner to local, remote or cloud/);
});

test("changelog.tokenEnv names the token that reads the product repository; PRODUCT_REPO_TOKEN by default", () => {
  assert.equal(normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r" } }).changelog?.tokenEnv, "PRODUCT_REPO_TOKEN");
  assert.equal(normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r", tokenEnv: "PRODUCT_GITHUB_TOKEN" } }).changelog?.tokenEnv, "PRODUCT_GITHUB_TOKEN");
  assert.throws(() => normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r", tokenEnv: "" } }), /changelog\.tokenEnv must be an environment variable name/);
});

test("notify is always on: SLACK_WEBHOOK_URL by default, webhookEnv renames it and is required when the block is written", () => {
  assert.deepEqual(normalizeConfig(minimal).notify, { webhookEnv: "SLACK_WEBHOOK_URL" });
  assert.deepEqual(normalizeConfig({ ...minimal, notify: { webhookEnv: "TEAM_WEBHOOK" } }).notify, { webhookEnv: "TEAM_WEBHOOK" });
  assert.throws(() => normalizeConfig({ ...minimal, notify: {} }), /omniqa\.config: notify\.webhookEnv is required/);
  assert.throws(() => normalizeConfig({ ...minimal, notify: "hook" }), /notify must be an object/);
});

test("secretValues redacts the product token and the webhook url too, under the default names and under renamed ones", () => {
  const defaults = normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r" } });
  assert.deepEqual(secretValues(defaults, { ANTHROPIC_API_KEY: "key-1234", PRODUCT_REPO_TOKEN: "ghp_default", SLACK_WEBHOOK_URL: "https://hooks.example/T/B/d" }).toSorted(), ["ghp_default", "https://hooks.example/T/B/d", "key-1234"]);
  assert.deepEqual(secretValues(normalizeConfig(minimal), { PRODUCT_REPO_TOKEN: "ghp_default", SLACK_WEBHOOK_URL: "https://hooks.example/T/B/d" }), ["https://hooks.example/T/B/d"], "no changelog, no product token to redact; the webhook url always");
  const renamed = normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r", tokenEnv: "PRODUCT_GITHUB_TOKEN" }, notify: { webhookEnv: "TEAM_WEBHOOK" } });
  const values = secretValues(renamed, { ANTHROPIC_API_KEY: "key-1234", PRODUCT_GITHUB_TOKEN: "ghp_secret", TEAM_WEBHOOK: "https://hooks.example/T/B/x" });
  assert.deepEqual(values.toSorted(), ["ghp_secret", "https://hooks.example/T/B/x", "key-1234"]);
  assert.deepEqual(secretValues(normalizeConfig(minimal), { TEST_REPO_TOKEN: "glpat-tests" }), ["glpat-tests"], "the token of the team's tests, with or without a changelog");
});

test("a web project's viewport overrides its descriptor's: whole positive numbers, never on a device or android project", () => {
  const c = normalizeConfig({ ...minimal, projects: [{ name: "desktop", viewport: { width: 1920, height: 1080 } }, { name: "mobile", device: "iPhone 15", viewport: { width: 393, height: 852 } }] });
  assert.deepEqual(c.projects[0], { name: "desktop", viewport: { width: 1920, height: 1080 } });
  assert.deepEqual(c.projects[1], { name: "mobile", device: "iPhone 15", viewport: { width: 393, height: 852 } });
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "d", viewport: { width: 0, height: 1080 } }] }), /omniqa\.config: projects\[0\]\.viewport must be \{ width, height \} in whole CSS pixels above 0/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "d", viewport: { width: 1920.5, height: 1080 } }] }), /projects\[0\]\.viewport must be/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "d", viewport: "1920x1080" }] }), /projects\[0\]\.viewport must be/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "ios", platform: "ios", viewport: { width: 393, height: 852 } }] }), /projects\[0\]\.viewport is a browser's: drop it from a device or android project/);
  assert.throws(() => normalizeConfig({ ...minimal, projects: [{ name: "a", android: {}, viewport: { width: 393, height: 852 } }] }), /projects\[0\]\.viewport is a browser's/);
});
