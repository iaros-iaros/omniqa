import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlan, normalizeConfig, recordOnboarding } from "@omniqa/core";
import { defaultRetries, loopbackPort, newCaseDevices, resolveDevice, projectOptions, runtimeOptions, webContextOptions } from "../src/devices.ts";

async function project(productYaml?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-devices-"));
  if (productYaml !== undefined) {
    await mkdir(join(dir, ".omniqa"));
    await writeFile(join(dir, ".omniqa", "product.yaml"), productYaml);
  }
  return dir;
}
const TWO_ENVS = "name: D\nenvironments:\n  prod: { url: https://d, explore: false }\n  staging: { url: https://s.d, explore: true }\n";
/** With an environment beside them whose runs are agentic. */
const WITH_AGENTIC = `${TWO_ENVS}  agentic: { url: https://a.d, replay: false }\n`;

const base = normalizeConfig({
  models: { default: { provider: "anthropic", model: "m" } },
  testIdAttribute: "data-class",
  projects: [{ name: "desktop" }, { name: "mobile", device: "iPhone 15" }],
});

test("resolveDevice gives the vendored descriptor and rejects an unknown device with suggestions", () => {
  assert.equal(resolveDevice("Pixel 7", "mobile").isMobile, true);
  assert.equal(resolveDevice("iPhone 15", "mobile").defaultBrowserType, "webkit");
  assert.throws(() => resolveDevice("Nokia 3310", "m"), /omniqa\.config: unknown device "Nokia 3310" in project "m"; known devices include iPhone 17, /);
  assert.throws(() => resolveDevice("iphone 15", "mobile"), /unknown device "iphone 15" in project "mobile"; did you mean "iPhone 15"\?/);
  assert.throws(() => resolveDevice("Pixel 77", "mobile"), /did you mean "Pixel 7"\?/);
});

test("runtimeOptions selects the environment from product.yaml and carries the product text and the knowledge paths; the default project is the first configured one", async () => {
  const dir = await project(TWO_ENVS);
  assert.deepEqual(runtimeOptions(base, {}, dir), {
    testIdAttribute: "data-class",
    models: base.models,
    defaultProject: "desktop",
    environment: { name: "staging", url: "https://s.d", tier: "dev", explore: true, replay: true, noReplay: [], mutations: true, deny: [] },
    heal: false,
    firstRun: false,
    product: TWO_ENVS,
    knowledgeDir: join(dir, ".omniqa", "knowledge"),
    indexFile: join(dir, ".omniqa", "index.sqlite"),
  });
});

test("the run's environment carries the linked hosts their owner switched on in .omniqa/approved-hosts.yaml, those a test may open; none without the file", async () => {
  const dir = await project(TWO_ENVS);
  assert.equal(runtimeOptions(base, {}, dir).environment?.linkedTests, undefined);
  await writeFile(join(dir, ".omniqa", "approved-hosts.yaml"), "mail.d.test:\n  tests: true\napi.partner.test:\n  tests: true\ncdn.other.test:\n  tests: false\n");
  const { environment } = runtimeOptions(base, {}, dir);
  assert.deepEqual(environment?.linkedTests, ["mail.d.test", "api.partner.test"]);
});

test("honours OMNIQA_ENV, OMNIQA_HEAL and OMNIQA_ALLOW_EXPLORE, and the writer's OMNIQA_FIRST_RUN", async () => {
  const dir = await project(TWO_ENVS);
  const o = runtimeOptions(base, { OMNIQA_ENV: "prod", OMNIQA_HEAL: "1", OMNIQA_ALLOW_EXPLORE: "prod" }, dir);
  // --rerecord's steps reach every test process of the run; a value that is no step's number names none.
  assert.deepEqual(runtimeOptions(base, { OMNIQA_RERECORD: "15,17" }, dir).rerecord, [15, 17]);
  assert.deepEqual(runtimeOptions(base, { OMNIQA_RERECORD: "15,finishWizard:2,x:0,:3" }, dir).rerecord, [15, "finishWizard:2"], "a step of a steps function by its function and its number there");
  assert.deepEqual([runtimeOptions(base, { OMNIQA_RERECORD: "x,0" }, dir).rerecord, "rerecord" in runtimeOptions(base, {}, dir)], [undefined, false]);
  assert.deepEqual(o.environment, { name: "prod", url: "https://d", tier: "dev", explore: true, replay: true, noReplay: [], mutations: true, deny: [] });
  assert.deepEqual([o.heal, o.firstRun], [true, false]);
  assert.equal(runtimeOptions(base, { OMNIQA_FIRST_RUN: "1" }, dir).firstRun, true);
  assert.equal(runtimeOptions(base, { OMNIQA_ENV: "prod" }, dir).environment?.explore, false);
  assert.throws(() => runtimeOptions(base, { OMNIQA_ENV: "nope" }, dir), /unknown environment "nope"/);
});

test("replay comes from product.yaml, OMNIQA_REPLAY (--replay, --no-replay) overrides it for one run, and replay off where explore is off is refused naming the environment", async () => {
  const dir = await project(WITH_AGENTIC);
  const replay = (env: Record<string, string>) => runtimeOptions(base, env, dir).environment?.replay;
  assert.equal(replay({}), true, "staging has no replay line, so its recordings replay");
  assert.equal(replay({ OMNIQA_REPLAY: "0" }), false, "--no-replay: agentic for one run");
  assert.equal(replay({ OMNIQA_ENV: "agentic" }), false, "replay: false");
  assert.equal(replay({ OMNIQA_ENV: "agentic", OMNIQA_REPLAY: "1" }), true, "--replay: the cached mode for one run");
  assert.equal(replay({ OMNIQA_ENV: "prod" }), true, "prod is replay-only");
  assert.equal(replay({ OMNIQA_ENV: "prod", OMNIQA_REPLAY: "0", OMNIQA_ALLOW_EXPLORE: "prod" }), false, "--no-replay with --allow-explore");
  assert.throws(() => runtimeOptions(base, { OMNIQA_ENV: "prod", OMNIQA_REPLAY: "0" }, dir), /^Error: omniqa: replay is off for environment "prod" \(--no-replay\) but explore is off there: every step would plan through the model, so nothing could run; pass --allow-explore prod, set explore: true, or run with --replay$/);
});

test("replay said per device reaches a run as product.yaml has it and each project reads its own, in CI's retry too; --replay and --no-replay are every device's for the run", async () => {
  const dir = await project("name: D\nenvironments:\n  staging: { url: https://s.d, replay: { desktop: false, mobile: true } }\n");
  const environment = (env: Record<string, string>) => runtimeOptions(base, env, dir).environment;
  assert.deepEqual(environment({})?.replay, { desktop: false, mobile: true });
  assert.deepEqual(["desktop", "mobile"].map((p) => defaultRetries({ CI: "true" }, environment({}), p, "@cart")), [1, 0], "the device that plans every step is the one retried");
  assert.equal(environment({ OMNIQA_REPLAY: "0" })?.replay, false, "--no-replay");
  assert.equal(environment({ OMNIQA_REPLAY: "1" })?.replay, true, "--replay");
});

test("the groups of noReplay reach a run as product.yaml has them, and in CI a failed test of theirs is tried once more, like any test the model walks; --replay and --no-replay are every group's for the run", async () => {
  const dir = await project('name: D\nenvironments:\n  staging: { url: https://s.d, replay: true, noReplay: ["@chat"] }\n');
  const environment = (env: Record<string, string>) => runtimeOptions(base, env, dir).environment;
  assert.deepEqual([environment({})?.replay, environment({})?.noReplay], [true, ["@chat"]]);
  const retries = (env: Record<string, string>) => ["@chat", "@cart"].map((group) => defaultRetries({ CI: "true", ...env }, environment(env), "desktop", group));
  assert.deepEqual(retries({}), [1, 0]);
  assert.deepEqual(retries({ OMNIQA_REPLAY: "1" }), [0, 0], "--replay: the group replays with the others");
  assert.deepEqual(retries({ OMNIQA_REPLAY: "0" }), [1, 1], "--no-replay: the others are walked with it");
  assert.deepEqual(retries({ CI: "" }), [0, 0], "on a person's machine a failure shows at once");
});

test("defaultRetries is 1 in CI when replay is off, so a nondeterministic miss is retried; cached runs and local runs retry nothing", async () => {
  const dir = await project(WITH_AGENTIC);
  const retries = (env: Record<string, string>) => defaultRetries(env, runtimeOptions(base, env, dir).environment, "desktop", "@cart");
  assert.equal(retries({ CI: "true", OMNIQA_ENV: "agentic" }), 1);
  assert.equal(retries({ OMNIQA_ENV: "agentic" }), 0, "locally a failure shows at once");
  assert.equal(retries({ CI: "true", OMNIQA_ENV: "agentic", OMNIQA_REPLAY: "1" }), 0, "a replay is deterministic");
  assert.equal(retries({ CI: "true" }), 0, "staging has no replay line, so it replays");
  assert.equal(retries({ CI: "true", OMNIQA_ENV: "prod" }), 0);
});

test("fills url templates from OMNIQA_BRANCH", async () => {
  const dir = await project("name: D\nenvironments:\n  stage: { url: 'https://{branch}.d', explore: true }\n");
  assert.equal(runtimeOptions(base, { OMNIQA_BRANCH: "feat-1" }, dir).environment?.url, "https://feat-1.d");
  assert.throws(() => runtimeOptions(base, {}, dir), /branch/);
});

test("works without product.yaml, leaving the environment unset", async () => {
  const o = runtimeOptions(base, {}, await project());
  assert.deepEqual([o.environment, o.product, o.knowledgeDir], [undefined, undefined, undefined]);
});

test("hands the environment's deny list to the agent", async () => {
  const dir = await project("name: D\nenvironments:\n  staging: { url: https://s.d, explore: true, deny: [checkout, '/billing'] }\n");
  assert.deepEqual(runtimeOptions(base, {}, dir).environment, { name: "staging", url: "https://s.d", tier: "dev", explore: true, replay: true, noReplay: [], mutations: true, deny: ["checkout", "/billing"] });
});

test("projectOptions: a web project gets its descriptor, a device project its platform, app, device and runner, both the shared options", async () => {
  const dir = await project("name: D\nenvironments:\n  staging: { url: https://s.d, explore: true, apps: { ios: com.example.staging } }\n");
  const config = normalizeConfig({ models: base.models, projects: [{ name: "desktop" }, { name: "mobile", device: "Pixel 7" }, { name: "ios", platform: "ios", app: "com.example.app" }, { name: "android", platform: "android", app: "com.example.app", device: "Pixel_9" }], devices: { android: { runner: "remote", url: "https://devbox/agent-device", tokenEnv: "DEVBOX_TOKEN" } } });
  const shared = runtimeOptions(config, {}, dir);
  const [desktop, mobile, ios, android] = config.projects.map((p) => projectOptions(config, p, shared));
  assert.deepEqual([desktop?.descriptor, desktop?.omniqa.device], [undefined, undefined]);
  assert.equal(mobile?.descriptor?.isMobile, true);
  assert.deepEqual(ios?.omniqa.device, { platform: "ios", app: "com.example.app", runner: { runner: "local" } });
  assert.deepEqual(ios?.omniqa.environment?.apps, { ios: "com.example.staging" });
  assert.equal(ios?.omniqa.defaultProject, "desktop");
  assert.equal(ios?.descriptor, undefined);
  assert.deepEqual(android?.omniqa.device, { platform: "android", app: "com.example.app", device: "Pixel_9", runner: { runner: "remote", url: "https://devbox/agent-device", tokenEnv: "DEVBOX_TOKEN" } });
  const phone = projectOptions(normalizeConfig({ models: base.models, projects: [{ name: "android-web", android: { serial: "emulator-5554" } }] }), { name: "android-web", android: { serial: "emulator-5554" } }, shared);
  assert.deepEqual([phone.android, phone.descriptor, phone.omniqa.device], [{ serial: "emulator-5554" }, undefined, undefined]);
  const wide = projectOptions(config, { name: "desktop", viewport: { width: 1920, height: 1080 } }, shared);
  assert.deepEqual(wide.viewport, { width: 1920, height: 1080 }, "a project's viewport travels with its options");
});

test("a project's viewport is its contexts' over its descriptor's, the rest of the descriptor kept", () => {
  const phone = webContextOptions({ descriptor: resolveDevice("Pixel 7", "m"), viewport: { width: 393, height: 852 } });
  assert.deepEqual([phone.viewport, phone.isMobile, phone.deviceScaleFactor], [{ width: 393, height: 852 }, true, resolveDevice("Pixel 7", "m").deviceScaleFactor]);
  assert.deepEqual(webContextOptions({ viewport: { width: 1920, height: 1080 } }), { viewport: { width: 1920, height: 1080 } });
});

test("an android project's context emulates nothing over the real screen, and an environment on this machine's loopback is the port adb reverses to the phone", () => {
  assert.deepEqual(webContextOptions({ android: {} }), { viewport: null });
  assert.deepEqual(webContextOptions({ android: { serial: "x" }, descriptor: resolveDevice("Pixel 7", "m") }), { viewport: null });
  assert.equal(webContextOptions({ descriptor: resolveDevice("Pixel 7", "m") }).isMobile, true);
  assert.deepEqual(webContextOptions({}), {});
  assert.deepEqual([loopbackPort("http://127.0.0.1:4000"), loopbackPort("http://localhost:3000/app"), loopbackPort("https://localhost")], [4000, 3000, 443]);
  assert.deepEqual([loopbackPort("https://stage.example"), loopbackPort("http://10.0.2.2:4000"), loopbackPort("http://[::1]:8080"), loopbackPort(undefined)], [undefined, undefined, undefined, undefined], "a phone reaches no IPv6 loopback of this machine");
});

/** A plan of one e2e case that runs on these devices. */
const planOf = (devices: string[]) => buildPlan({ suites: [{ slug: "home", title: "Home", cases: [{ title: "A guest opens the shop", type: "e2e", priority: "P0", tier: "dev", tags: ["@home"], mutating: false, preconditions: "", knowledge: [], routes: ["/"] }] }] }, { product: "Shop", date: "2026-12-13" }, devices);
test("a new e2e case runs on the devices the plan's cases run on; a plan that names none, on the ones omniqa init was told, with the project of each native app; and with no answer on every project", async () => {
  const dir = await project();
  const config = normalizeConfig({ models: base.models, projects: [{ name: "desktop" }, { name: "mobile", device: "iPhone 17" }, { name: "ios", platform: "ios", app: "com.example.app" }] });
  assert.deepEqual(await newCaseDevices(dir, config, undefined), ["desktop", "mobile", "ios"], "a project nobody answered for: every test on every project, as before the devices were asked");
  await recordOnboarding(dir, "plan", { devices: ["desktop"], apps: { ios: { app: "com.example.app", runner: "local" } }, visual: { sitemap: true, devices: ["mobile"] } });
  assert.deepEqual(await newCaseDevices(dir, config, undefined), ["desktop", "ios"], "the phone is the visual tests' alone");
  assert.deepEqual(await newCaseDevices(dir, config, planOf([])), ["desktop", "ios"]);
  assert.deepEqual(await newCaseDevices(dir, config, planOf(["mobile"])), ["mobile"], "the plan's own cases say it first");
});
