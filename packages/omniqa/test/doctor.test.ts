import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { executablePath, firefoxExecutablePath } from "@omniqa/browser";
import { normalizeConfig } from "@omniqa/core";
import { fakeContacts } from "../../device/test/fake-client.ts";
import { deploySteps, NO_PROJECT, runDoctor, staleBuilds } from "../src/commands/doctor.ts";
import { missingEnvNames } from "../src/commands/plan.ts";
import { fakeModelServer, fakeProject, gitIn, pkgDir, runCli, shopSite, type FakeModelServer } from "./helpers.ts";

let site: { url: string; close(): void };
let models: FakeModelServer;
let dir: string;

before(async () => {
  site = await shopSite();
  models = await fakeModelServer();
  dir = await fakeProject(site.url, models);
});
after(async () => {
  site.close();
  await models.close();
});

test("omniqa doctor passes on a project with its key set and a browser installed, and lists what is optional", async () => {
  const r = await runCli(["doctor"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok  bun \d+/);
  assert.match(r.stdout, /\nok  omniqa\.config\.ts: models default\n/);
  assert.match(r.stdout, /\nok  product\.yaml: Shop, environments staging \(dev, explore on\)\n/);
  assert.match(r.stdout, /\nok  OPENAI_API_KEY is set \(models\.default\)\n/);
  assert.match(r.stdout, /\n--  no knowledge index yet: run omniqa ingest or omniqa crawl\n/);
  assert.match(r.stdout, /\n--  \.omniqa\/instructions\.md: nothing outside comments \(optional\)\n/);
  assert.match(r.stdout, /\nno problems\n$/);
  assert.doesNotMatch(r.stdout, /fake/, "the key's value never appears");
  // What it says it checks is what its first line checks: the Bun it runs on.
  assert.match((await runCli(["--help"])).stdout, /\n  doctor\s+Check Bun, [^\n]*\n\s+in a folder without a project: Bun, /);
  assert.match((await runCli(["doctor", "--help"])).stdout, /Checks the project can run: Bun, [\s\S]*it checks the machine instead: Bun, /);
});

test("omniqa doctor exits 1 and lists the problems: unset keys and tokens, unresolved accounts; a repository without a remote is information, and outside a git repository so are the git checks", async () => {
  await rm(join(dir, ".env"));
  await rm(join(dir, ".git"), { recursive: true }); // init made the folder a repository; this test starts outside one
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace("export default defineConfig({", 'export default defineConfig({\n  gitHosts: { gitlab: { tokenEnv: "GL_TOKEN" } },'));
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\naccounts:\n  free: { email: a@b.test, password: $OMNIQA_PW }\n`);
  const outside = await runCli(["doctor"], dir, { OPENAI_API_KEY: "" });
  assert.equal(outside.code, 1, outside.stdout + outside.stderr);
  assert.match(outside.stdout, /\n--  not a git repository: persistence and the changelog are off here \(gitHosts\.gitlab configured\)\n/);
  assert.doesNotMatch(outside.stdout, /GL_TOKEN/);
  assert.match(outside.stdout, /\n2 problems\n$/);
  await gitIn(dir, "init", "-q");
  const r = await runCli(["doctor"], dir, { OPENAI_API_KEY: "" });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\n!!  product\.yaml: accounts\.free\.password references OMNIQA_PW, which is not set in the environment\n/);
  assert.match(r.stdout, /\n!!  OPENAI_API_KEY is not set \(models\.default\)\n/);
  assert.match(r.stdout, /\n--  no git remote "origin": persistence and the changelog need one \(git remote add origin <url>\)\n/, "the remote can come later: init makes a new folder a repository without one");
  assert.match(r.stdout, /\n!!  GL_TOKEN is not set \(gitHosts\.gitlab\)\n/);
  assert.match(r.stdout, /\n3 problems\n$/);
  await writeFile(join(dir, ".env"), "OPENAI_API_KEY=fake\n");
});

test("device projects are checked through agent-device instead of a browser, with an injectable client", async () => {
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "desktop" },\n    { name: "ios", platform: "ios", app: "com.apple.MobileAddressBook" },\n    { name: "android", platform: "android", app: "com.android.contacts" },').replace("export default defineConfig({", 'export default defineConfig({\n  devices: { android: { runner: "remote", url: "https://devbox/agent-device" } },'));
  const sessions: string[] = [];
  const fetched: string[] = [];
  const r = await runDoctor(dir, { OPENAI_API_KEY: "fake", AGENT_DEVICE_DAEMON_AUTH_TOKEN: "t" }, {
    connect: (o) => { sessions.push(`${o.session}${o.runner?.url === undefined ? "" : ` via ${o.runner.url}`}`); return fakeContacts({ installed: ["com.apple.MobileAddressBook", "com.android.contacts"] }); },
    fetch: async (url) => { fetched.push(url); return { ok: true, status: 200 }; },
    host: "darwin",
  });
  assert.ok(r.lines.includes("ok  agent-device ios: No blockers found. (project ios)"), r.lines.join("\n"));
  assert.ok(r.lines.includes("ok  ios device iPhone 16 Pro booted (project ios)"));
  assert.ok(r.lines.includes("ok  com.apple.MobileAddressBook installed on iPhone 16 Pro (project ios)"));
  assert.ok(r.lines.includes("ok  AGENT_DEVICE_DAEMON_AUTH_TOKEN is set (devices.android; the proxy's token)"), r.lines.join("\n"));
  assert.ok(r.lines.includes("ok  remote proxy https://devbox/agent-device reachable (project android)"));
  assert.deepEqual(fetched, ["https://devbox/agent-device/health"]);
  assert.ok(r.lines.includes("ok  agent-device android via https://devbox/agent-device: No blockers found. (project android)"));
  assert.ok(r.lines.includes("ok  com.android.contacts installed on iPhone 16 Pro (project android)"));
  assert.ok(!r.lines.some((l) => /^--  project (ios|android):/.test(l)), "no browser line for device projects");
  assert.deepEqual(sessions, ["omniqa-doctor-ios", "omniqa-doctor-android via https://devbox/agent-device"]);
  assert.ok(!r.problems.some((p) => /project (ios|android)/.test(p)), r.problems.join("\n"));
  await writeFile(join(dir, "omniqa.config.ts"), config);
});

test("the pinned Chrome is the browser check; a device project says what it emulates; a Firefox project needs the pinned Firefox; nothing says npx playwright", async () => {
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "desktop" },\n    { name: "mobile", device: "iPhone 15" },\n    { name: "firefox", device: "Desktop Firefox" },'));
  const browsers = await mkdtemp(join(tmpdir(), "omniqa-browsers-"));
  const env = { OMNIQA_BROWSERS_PATH: browsers };
  const r = await runCli(["doctor"], dir, env);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.ok(r.stdout.includes("\n--  project mobile: iPhone 15 emulated on chrome 156.0.8078.4 (emulation tier: Blink's layout and touch, not Safari's engine; docs/devices.md has the real-engine tiers)\n"), r.stdout);
  assert.ok(r.stdout.includes("\n!!  firefox 159.0.1 is not installed: run omniqa install firefox (project firefox: Desktop Firefox on the gecko tier)\n"), r.stdout);
  assert.ok(r.stdout.includes("\n!!  chrome 156.0.8078.4 is not installed: run omniqa install (Chrome for Testing, the browser the tests run on)\n"), r.stdout);
  const machine = await runCli(["doctor"], await mkdtemp(join(tmpdir(), "omniqa-doctor-")), env);
  assert.ok(machine.stdout.includes("\n!!  chrome 156.0.8078.4 is not installed: run omniqa install (Chrome for Testing, the browser the tests run on)\n"), machine.stdout);
  assert.doesNotMatch(r.stdout + machine.stdout, /npx|playwright/i);
  await writeFile(join(dir, "omniqa.config.ts"), config);
});

test("a project on a Firefox descriptor: the pinned Firefox starts and doctor names the gecko tier", { skip: existsSync(firefoxExecutablePath()) ? false : "the pinned Firefox is not installed: run bin/omniqa install firefox" }, async () => {
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "desktop" },\n    { name: "firefox", device: "Desktop Firefox" },'));
  try {
    // The project's other problems (the earlier tests' git host without a remote) keep the exit code at 1; the line is what this checks.
    const r = await runCli(["doctor"], dir);
    assert.ok(r.stdout.includes("\nok  project firefox: Desktop Firefox on firefox 159.0.1 (gecko tier: stock Firefox over WebDriver BiDi; no touch or mobile emulation, docs/reference.md has what differs)\n"), r.stdout);
  } finally {
    await writeFile(join(dir, "omniqa.config.ts"), config);
  }
});

test("a pinned Chrome that is there but does not start is reported with the loader's own line", async () => {
  const browsers = await mkdtemp(join(tmpdir(), "omniqa-browsers-"));
  const stub = executablePath({ env: { OMNIQA_BROWSERS_PATH: browsers } });
  await mkdir(dirname(stub), { recursive: true });
  await writeFile(stub, "#!/bin/sh\necho 'chrome: error while loading shared libraries: libnss3.so: cannot open shared object file' >&2\nexit 127\n", { mode: 0o755 });
  const r = await runCli(["doctor"], await mkdtemp(join(tmpdir(), "omniqa-doctor-")), { OMNIQA_BROWSERS_PATH: browsers });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^!!  chrome 156\.0\.8078\.4 does not start: .*Chrome exited \(127\).*libnss3\.so.*\(Chrome for Testing, the browser the tests run on\)$/m);
});

test("omniqa doctor in a folder without a project checks the machine: Bun, the CLI build, the pinned Chrome, git, the native-app notes of the host and the model key names, then says to run omniqa init", async () => {
  const empty = await mkdtemp(join(tmpdir(), "omniqa-doctor-"));
  const linux = await runDoctor(empty, { ANTHROPIC_API_KEY: "secret-value" }, { host: "linux" });
  assert.deepEqual(linux.problems, [], linux.lines.join("\n"));
  assert.match(linux.lines[0]!, /^ok  bun \d+/);
  assert.equal(linux.lines[1], `ok  omniqa ${JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8")).version} (${pkgDir})`);
  assert.match(linux.lines[2]!, /^ok  chrome 156\.0\.8078\.4 installed and starts \(Chrome for Testing, the browser the tests run on\)$/);
  assert.match(linux.lines[3]!, /^ok  git version \d/);
  const text = linux.lines.join("\n");
  assert.match(text, /\n--  native apps \(optional, agent-device\): [^\n]*iOS and macOS apps need a Mac[^\n]*\(docs\/devices\.md\)/);
  assert.match(text, /\n--  model key: [^\n]*ANTHROPIC_API_KEY[^\n]*OPENROUTER_API_KEY[^\n]*\.env/);
  assert.doesNotMatch(text, /secret-value/, "names only, never a value");
  assert.match((await runDoctor(empty, {}, { host: "win32" })).lines.join("\n"), /\n--  native apps \(optional, agent-device\): agent-device documents no Windows host[^\n]*remote host or a device cloud/);
  assert.match((await runDoctor(empty, {}, { host: "darwin" })).lines.join("\n"), /\n--  native apps \(optional, agent-device\): [^\n]*xcodebuild -downloadPlatform iOS[^\n]*adb/);
  const r = await runCli(["doctor"], empty);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok  bun \d/);
  assert.ok(r.stdout.endsWith(`\nno problems\n${NO_PROJECT}\n`), r.stdout);
  assert.equal(NO_PROJECT, "no omniqa.config.ts here: run omniqa init here to start a project");
});

test("staleBuilds lists the packages whose sources changed after their last build (dist/.tsbuildinfo) and skips a package without sources", async () => {
  const root = await mkdtemp(join(tmpdir(), "omniqa-stale-"));
  const old = new Date(Date.now() - 60_000);
  for (const name of ["a", "b"]) {
    await mkdir(join(root, name, "src", "deep"), { recursive: true });
    await mkdir(join(root, name, "dist"), { recursive: true });
    await writeFile(join(root, name, "src", "deep", "x.ts"), "");
    await writeFile(join(root, name, "dist", ".tsbuildinfo"), "");
  }
  await utimes(join(root, "a", "dist", ".tsbuildinfo"), old, old);
  for (const f of ["src/deep/x.ts", "src/deep"]) await utimes(join(root, "b", f), old, old);
  await mkdir(join(root, "c", "dist"), { recursive: true });
  await mkdir(join(root, "d", "src"), { recursive: true });
  await writeFile(join(root, "d", "src", "y.ts"), "");
  assert.deepEqual(staleBuilds(root).toSorted(), ["a", "d"], "a changed after its build, d was never built; b is current, c has no sources");
});

test("an android project is checked through adb: the device it names or the only one listed, and Chrome on it; a missing adb, device or Chrome is a problem with the fix", async () => {
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "desktop" },\n    { name: "android-web", android: {} },\n    { name: "pixel", android: { serial: "R58M1234" } },'));
  const sdk = await mkdtemp(join(tmpdir(), "omniqa-sdk-"));
  await mkdir(join(sdk, "platform-tools"));
  const adb = join(sdk, "platform-tools", "adb");
  await writeFile(adb, "#!/bin/sh\ncase \"$*\" in\n  devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;\n  *dumpsys*) echo '    versionName=156.0.8078.79' ;;\nesac\n", { mode: 0o755 });
  try {
    // A child process per run: an in-process runDoctor would get the config module the first test of this file imported.
    const r = await runCli(["doctor"], dir, { OPENAI_API_KEY: "fake", ANDROID_HOME: sdk });
    assert.ok(r.stdout.includes("\nok  project android-web: Chrome 156.0.8078.79 on emulator-5554 (chrome on android tier: the real browser; the page model, network and console as on desktop)\n"), r.stdout);
    assert.ok(r.stdout.includes('\n!!  no Android device "R58M1234": adb devices lists emulator-5554 (project pixel)\n'), r.stdout);
    await writeFile(adb, "#!/bin/sh\ncase \"$*\" in\n  devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;\nesac\n", { mode: 0o755 });
    const noChrome = await runCli(["doctor"], dir, { OPENAI_API_KEY: "fake", ANDROID_HOME: sdk });
    assert.ok(noChrome.stdout.includes("\n!!  Chrome (com.android.chrome) is not installed on emulator-5554 (project android-web)\n"), noChrome.stdout);
    const noAdb = await runCli(["doctor"], dir, { OPENAI_API_KEY: "fake", ANDROID_HOME: join(sdk, "nowhere"), PATH: join(sdk, "nowhere") });
    assert.ok(noAdb.stdout.includes("\n!!  adb not found: install the Android SDK platform-tools and set ANDROID_HOME, or put adb on PATH (project android-web)\n"), noAdb.stdout);
  } finally {
    await writeFile(join(dir, "omniqa.config.ts"), config);
  }
});

const flat = (s: string): string => s.replace(/\s+/g, " ");

test("with a changelog, doctor says whether the product token and the webhook are set and prints the three setup steps after the checks: the repository from the remote, the CI from the stored answer, the deploy file or the remote, step 2 from the stored answer, the production environment; nothing without a changelog or a deploy job", async () => {
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  const example = await readFile(join(dir, ".env.example"), "utf8");
  const product = await readFile(join(dir, ".omniqa", "product.yaml"), "utf8");
  const state = await readFile(join(dir, ".omniqa", "state.json"), "utf8");
  const workflow = join(dir, ".github", "workflows", "omniqa-deploy.yml");
  const env = { SLACK_WEBHOOK_URL: "https://hooks.example/x" }; // PRODUCT_REPO_TOKEN stays unset
  try {
    await writeFile(join(dir, "omniqa.config.ts"), config.replace("export default defineConfig({", 'export default defineConfig({\n  changelog: { host: "github", repo: "acme/web", branch: "main" },'));
    await writeFile(join(dir, ".env.example"), "OPENAI_API_KEY=\nOMNIQA_FREE_EMAIL=\n# PRODUCT_REPO_TOKEN=\n");
    // The deploy job runs on the production-tier environment, not the first one: the steps name it.
    await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true }\n  production: { url: ${site.url}, tier: production }\n`);
    await gitIn(dir, "remote", "add", "origin", "https://github.com/acme/qa.git");
    const r = await runCli(["doctor"], dir, env);
    assert.ok(r.stdout.includes("\n--  PRODUCT_REPO_TOKEN is not set (changelog.tokenEnv: a private product repository)\n"), r.stdout);
    assert.ok(r.stdout.includes("\n--  SLACK_WEBHOOK_URL is set (notify.webhookEnv: the notifications)\n"), r.stdout);
    assert.match(r.stdout, /\n(no problems|\d+ problems?)\n\n  Set up {2}three steps; omniqa doctor prints them again\n\n    1 {2}Add the secrets of this repository\n       Settings → Secrets and variables → Actions/, "after the problems line; the remote names the repository, so no OWNER/REPO note");
    assert.match(r.stdout, /\n       OPENAI_API_KEY {2}the model key, the one in \.env\n\n       OMNIQA_FREE_EMAIL {2}the other names of \.env\.example \(test accounts, device tokens\)\n\n       PRODUCT_REPO_TOKEN {2}only if acme\/web is private: /, "the key from the config, the other names from .env.example (its commented lines left out)");
    assert.ok(flat(r.stdout).includes("put in acme/web → Settings → Secrets and variables → Actions In acme/web's deploy workflow, after the step that deploys:"), "without a stored answer, the product repository's host");
    assert.match(r.stdout, /\n         - run: \|\n             curl -sS -X POST -H "Authorization: Bearer \$OMNIQA_TRIGGER_TOKEN" https:\/\/api\.github\.com\/repos\/acme\/qa\/dispatches -d '\{"event_type":"omniqa-deploy"\}'\n           env:\n/);
    assert.doesNotMatch(r.stdout, /OWNER|hooks\.example/, "names only, never a value");
    // The interview's answer in state.json picks step 2; without a stored CI (an older state.json), a GitLab remote on its own instance makes the CI GitLab and the trigger a pipeline on this branch.
    const parsed = JSON.parse(state) as { onboarding: { answers: Record<string, unknown> } };
    parsed.onboarding.answers.deployFrom = "other";
    delete parsed.onboarding.answers.ci;
    await writeFile(join(dir, ".omniqa", "state.json"), `${JSON.stringify(parsed, null, 2)}\n`);
    await gitIn(dir, "remote", "set-url", "origin", "git@gitlab.example.com:acme/qa.git");
    const branch = await gitIn(dir, "branch", "--show-current");
    const other = await runCli(["doctor"], dir, env);
    assert.ok(flat(other.stdout).includes("put in the secret store of the machine or script that deploys, never a committed file After the deploy succeeded, run:"), other.stdout);
    assert.ok(other.stdout.includes(`\n       After the deploy succeeded, run:\n\n         curl -sS -X POST -F "token=$OMNIQA_TRIGGER_TOKEN" -F ref=${branch} https://gitlab.example.com/api/v4/projects/acme%2Fqa/trigger/pipeline\n\n    3  Try it\n       Build → Pipelines → New pipeline, with a variable OMNIQA_ENV set to production\n`), other.stdout);
    assert.match(other.stdout, /\n    1 {2}Add the variables of this project\n       Settings → CI\/CD → Variables/, "the CI follows the remote's host");
    // gitHosts.gitlab.url names the instance before the remote's host.
    const configured = normalizeConfig({ models: { default: { provider: "openai-compatible", model: "fake", baseUrl: models.url, apiKeyEnv: "OPENAI_API_KEY" } }, changelog: { host: "gitlab", repo: "acme/web" }, gitHosts: { gitlab: { url: "https://code.example.org/" } } });
    assert.match((await deploySteps(dir, configured, {})) ?? "", /\n         curl -sS -X POST -F "token=\$OMNIQA_TRIGGER_TOKEN" -F ref=\S+ https:\/\/code\.example\.org\/api\/v4\/projects\/acme%2Fqa\/trigger\/pipeline\n/);
    // Without a stored CI, the deploy file that exists decides before the remote's host: the GitHub workflow at the repository root.
    await mkdir(dirname(workflow), { recursive: true });
    await writeFile(workflow, "name: omniqa deploy\n");
    const byFile = await runCli(["doctor"], dir, env);
    assert.match(byFile.stdout, /\n    1 {2}Add the secrets of this repository\n       Settings → Secrets and variables → Actions/, "the workflow exists, so GitHub's steps despite the GitLab remote");
    assert.ok(byFile.stdout.includes(`\n       After the deploy succeeded, run:\n\n         curl -sS -X POST -H "Authorization: Bearer $OMNIQA_TRIGGER_TOKEN" https://api.github.com/repos/acme/qa/dispatches -d '{"event_type":"omniqa-deploy"}'\n`), byFile.stdout);
    // A project set up before the write job existed: the deploy job is there, the job that writes the chosen tests is not.
    const missing = "\npull requests cannot write the tests you choose yet: omniqa init --jobs adds .github/workflows/omniqa-write.yml\n";
    assert.ok(byFile.stdout.endsWith(missing), byFile.stdout);
    const writeJob = join(dirname(workflow), "omniqa-write.yml");
    await writeFile(writeJob, "name: omniqa write\n");
    assert.ok(!(await runCli(["doctor"], dir, env)).stdout.includes("omniqa init --jobs"), "silent once the job exists");
    await rm(writeJob);
    await rm(workflow);
    // The interview's --ci none wrote no deploy job: the two lines, no steps.
    parsed.onboarding.answers.ci = "none";
    await writeFile(join(dir, ".omniqa", "state.json"), `${JSON.stringify(parsed, null, 2)}\n`);
    const noJob = await runCli(["doctor"], dir, env);
    assert.ok(noJob.stdout.includes("\n--  PRODUCT_REPO_TOKEN is not set (changelog.tokenEnv: a private product repository)\n"), noJob.stdout);
    assert.doesNotMatch(noJob.stdout, /Set up/, "nothing to set up without a deploy job");
    // Without a changelog: neither the two lines nor the steps.
    await gitIn(dir, "remote", "remove", "origin");
    await writeFile(join(dir, "omniqa.config.ts"), config);
    const none = await runCli(["doctor"], dir, env);
    assert.doesNotMatch(none.stdout, /Set up|PRODUCT_REPO_TOKEN|SLACK_WEBHOOK_URL/);
  } finally {
    await writeFile(join(dir, "omniqa.config.ts"), config);
    await writeFile(join(dir, ".env.example"), example);
    await writeFile(join(dir, ".omniqa", "product.yaml"), product);
    await writeFile(join(dir, ".omniqa", "state.json"), state);
    await rm(workflow, { force: true });
    await gitIn(dir, "remote", "remove", "origin").catch(() => undefined);
  }
});

test("a config an older OmniQA wrote for its security tests and its agent scan: doctor names neither, and asks for no key of the two roles that are gone", async () => {
  const project = await fakeProject(site.url, models);
  const config = await readFile(join(project, "omniqa.config.ts"), "utf8");
  const role = (model: string): string => `{ provider: "openai-compatible", model: "${model}", baseUrl: ${JSON.stringify(models.url)}, apiKeyEnv: "SCAN_API_KEY" }`;
  await writeFile(join(project, "omniqa.config.ts"), config.replace("export default defineConfig({", "export default defineConfig({\n  scope: { e2e: true, security: true },").replace("  models: {\n", `  models: {\n    security: ${role("researcher")},\n    securityReviewer: ${role("reviewer")},\n`));
  const r = await runCli(["doctor"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\nok  omniqa\.config\.ts: models default\n/);
  assert.match(r.stdout, /\nok  OPENAI_API_KEY is set \(models\.default\)\n/);
  assert.doesNotMatch(r.stdout, /SCAN_API_KEY|security|interceptor/i);
  assert.deepEqual(await missingEnvNames(project, { OPENAI_API_KEY: "k" }), [], "the keys stage asks for none either");
});

test("omniqa doctor names the variables of the product and its test accounts that a GitHub workflow of OmniQA's does not pass to its jobs: an account that came after init wrote the workflow; nothing once the workflow names them, or with no workflow", async () => {
  const own = await fakeProject(site.url, models);
  const env = { OPENAI_API_KEY: "fake", OMNIQA_DEMO_EMAIL: "d@example.test", OMNIQA_DEMO_PASSWORD: "pw-secret" };
  const lines = async (): Promise<string> => (await runDoctor(own, env)).lines.join("\n");
  assert.doesNotMatch(await lines(), /does not pass/, "the workflow init wrote passes what the project names");
  await writeFile(join(own, ".omniqa", "test-accounts.yaml"), "demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }   # role member\n");
  const r = await runDoctor(own, env);
  assert.ok(r.lines.includes("--  .github/workflows/omniqa-dev.yml does not pass OMNIQA_DEMO_EMAIL, OMNIQA_DEMO_PASSWORD to its jobs, where the product then does not load: add a line for each under env: there (OMNIQA_DEMO_EMAIL: ${{ secrets.OMNIQA_DEMO_EMAIL }}) and the secret under Settings → Secrets and variables → Actions"), r.lines.join("\n"));
  assert.deepEqual(r.problems, [], "information: the tests run from a terminal, and a secret can be added later");
  assert.doesNotMatch(r.lines.join("\n"), /pw-secret|d@example\.test/);
  assert.doesNotMatch(r.lines.join("\n"), /omniqa\.yml does not pass/, "the workflow that starts the tiers hands its secrets over whole: the names are the tier's jobs' to pass");
  const workflow = join(own, ".github", "workflows", "omniqa-dev.yml");
  const text = await readFile(workflow, "utf8");
  await writeFile(workflow, text.replace("          GITHUB_TOKEN:", "          OMNIQA_DEMO_EMAIL: ${{ secrets.OMNIQA_DEMO_EMAIL }}\n          OMNIQA_DEMO_PASSWORD: ${{ vars.DEMO_PASSWORD }}\n          GITHUB_TOKEN:"));
  assert.doesNotMatch(await lines(), /does not pass/, "a name under env: is passed, whatever it is filled from");
  await rm(workflow);
  assert.doesNotMatch(await lines(), /does not pass/);
});
