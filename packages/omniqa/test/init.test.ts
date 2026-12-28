import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { devices } from "@omniqa/browser";
import { loadConfig, loadProduct, parseInstructions, parseProduct, parseVisualPages, parseYaml, readState, recordOnboarding, runnerFor, SUBMIT_TEXT } from "@omniqa/core";
import { runsTwice } from "../src/commands/doctor.ts";
import { readyLines, changelogOf, ciDefault, ciTiers, defaultsFrom, devicesOf, HOOKS_NOTE, interview, kindsOf, render, storedAnswers, visualPagesOf, type EnvironmentAnswer } from "../src/commands/init.ts";
import { gitIn, linkOmniqa, runCli, runCliWith, shopSite } from "./helpers.ts";

/** What the interview printed, every run of spaces and line breaks as one space: a block wraps to the width, and a test reads the words. */
const flat = (text: string): string => text.replace(/\s+/g, " ");
const TIER_Q = "Tier dev first runs, heals and generated tests land here prod the same powers behind its deny list; heals and new tests reach git through pull requests only";
const DOCS_Q = "Documentation Besides each repository's README.md and docs/: a path or a url on each line, Enter when done (markdown, HTML, text; PDF through pdftotext).";
const TESTS_Q = "Tests you already have (separate repo) A path or a git url on each line, Enter when done: a repository of the tests your team wrote, apart from the product's. An ssh url (git@host:group/tests.git) is read with this machine's ssh key, an https url with TEST_REPO_TOKEN from .env, else with the product's token. Their titles are read, nothing is run, and the plan takes each flow they check that OmniQA can test.";
const DEPLOY_Q = "Where is the product deployed from? 1 GitHub Actions 2 GitLab CI 3 elsewhere: a script, a server, by hand";
const KINDS_Q = "Testing kinds e2e is always included; several as 2 3. 1 e2e agentic end-to-end tests 2 API deterministic request tests from the endpoint map 3 visual screenshot tests: each page against its baseline, on the machine that runs them";
const KINDS_HINT = "! please answer 1, 2 or 3, several as 2 3, or with the names e2e, api and visual";
const PROVIDER_Q = "Model provider 1 Anthropic 2 OpenAI 3 OpenRouter 4 other OpenAI-compatible API";
/** The one line of docs/install.md, as a CI file runs it. */
const INSTALL_LINE = "curl -fsSL https://github.com/iaros-iaros/omniqa/releases/latest/download/install.sh | sh";
/** How a GitLab job pushes with GITLAB_TOKEN: the push url names oauth2, which a runner's rewrite of its server's urls into the job token's leaves alone, and for that name git asks this helper and none set before it. */
const GITLAB_PUSH_LINES = [
  'git remote set-url --push origin "https://oauth2@${CI_SERVER_HOST}/${CI_PROJECT_PATH}.git"',
  `git config "credential.https://oauth2@\${CI_SERVER_HOST}.helper" ''`,
  `git config --add "credential.https://oauth2@\${CI_SERVER_HOST}.helper" '!f() { echo "password=\${GITLAB_TOKEN}"; }; f'`,
];
const ROLES_Q = "Model and effort of each role Effort: none, low, medium, high, xhigh, max. Without one, the model's own default.";

const EXPECTED = [
  "omniqa.config.ts",
  ".omniqa/product.yaml",
  ".env.example",
  ".github/workflows/omniqa.yml",
  ".github/workflows/omniqa-dev.yml",
  ".omniqa/instructions.md",
  "README.md",
  "tests",
];

test("init --yes scaffolds a project whose config and product load", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes", "--name", "Demo", "--url", "https://staging.demo.test", "--prod-url", "https://demo.test"], dir);
  assert.equal(r.code, 0, r.stderr);
  for (const f of [...EXPECTED, ".github/workflows/omniqa-prod.yml"]) assert.ok(existsSync(join(dir, f)), `${f} should exist`);
  assert.ok(!existsSync(join(dir, "playwright.config.ts")), "the runner reads omniqa.config.ts; no Playwright config");

  const product = await loadProduct(dir, {});
  assert.equal(product.name, "Demo");
  assert.deepEqual(product.environments.staging, { url: "https://staging.demo.test", tier: "dev", replay: { desktop: true }, noReplay: [], explore: true, mutations: true, deny: [], cookies: [], localStorage: [], api: { mode: "request" } });
  assert.deepEqual(product.environments.production, { url: "https://demo.test", tier: "prod", replay: { desktop: true }, noReplay: [], explore: true, mutations: true, deny: [], cookies: [], localStorage: [], api: { mode: "page" } });

  const config = await loadConfig(dir);
  assert.deepEqual(config.models.default, { provider: "anthropic", model: "claude-sonnet-5-5", apiKeyEnv: "ANTHROPIC_API_KEY", effort: "high" }, "Sonnet 5.5 is the shipped default, at the effort it runs at without one, written so it shows");
  assert.deepEqual(config.models.reviewer, { provider: "anthropic", model: "claude-opus-5-5", apiKeyEnv: "ANTHROPIC_API_KEY", effort: "high" }, "Opus 5.5 reviews, at effort high too");
  assert.deepEqual(config.models.executor, { provider: "anthropic", model: "claude-sonnet-5-5", apiKeyEnv: "ANTHROPIC_API_KEY", effort: "medium" }, "the executor is the same model at effort medium: one action or one verdict a call");
  const text = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  assert.match(text, /\n    executor: \{ provider: "anthropic", model: "claude-sonnet-5-5", effort: "medium" \},\n    reviewer: \{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" \},\n/, "the executor at medium, then the reviewer");
  assert.match(await readFile(join(dir, ".env.example"), "utf8"), /ANTHROPIC_API_KEY=/);
  const readme = await readFile(join(dir, "README.md"), "utf8");
  assert.match(readme, /^# Demo\n\nQA project for Demo, tested with \[OmniQA\]/);
  assert.match(readme, /\n\| staging \| https:\/\/staging\.demo\.test \| dev \| {2}\|\n\| production \| https:\/\/demo\.test \| prod \| {2}\|\n/);
  assert.match(readme, /\n## How the parts connect\n\nFilled in by `omniqa knowledge build`\.\n/);
  assert.doesNotMatch(readme, /Areas and flows/, "the coverage is not in the README");
  assert.match(flat(r.stdout), / README\.md about the product: /);
  const gitignore = await readFile(join(dir, ".gitignore"), "utf8");
  assert.match(gitignore, /\.omniqa\/index\.sqlite/);
  assert.match(gitignore, /\.omniqa\/repos\//);
  assert.match(gitignore, /\.omniqa\/runs\//);
  assert.match(gitignore, /^report\/$/m, "the report of a failed run stays out of git");
  assert.match(await readFile(join(dir, ".omniqa", "product.yaml"), "utf8"), /crawl:/);
  // The instructions example is all comments: nothing reaches a system prompt until the user writes something.
  assert.equal(parseInstructions(await readFile(join(dir, ".omniqa", "instructions.md"), "utf8")), undefined);
  assert.match(r.stdout, /\.omniqa\/instructions\.md/);
});

test('init quotes the product name it writes to product.yaml, so a name with ": " still loads', async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes", "--name", "Shop: QA", "--url", "https://staging.shop.test"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await loadProduct(dir, {})).name, "Shop: QA");
});

test("init refuses to overwrite without --force", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes"], dir)).code, 0);
  const before = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  const again = await runCli(["init", "--yes", "--name", "Other"], dir);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already exists/);
  assert.equal(await readFile(join(dir, "omniqa.config.ts"), "utf8"), before);
  assert.equal((await runCli(["init", "--yes", "--force", "--name", "Other"], dir)).code, 0);
  assert.match(await readFile(join(dir, ".omniqa", "product.yaml"), "utf8"), /name: "Other"/);
});

test("init appends the product block to a README.md of the user's, once: --force refreshes the block, keeps the text before it, and never appends again once the user removed it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  await writeFile(join(dir, "README.md"), "# Shop QA\n\nOur notes.\n");
  const r = await runCli(["init", "--yes", "--name", "Shop", "--url", "https://staging.shop.test"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(flat(r.stdout), / README\.md your text kept; a block about the product appended /);
  const first = await readFile(join(dir, "README.md"), "utf8");
  assert.match(first, /^# Shop QA\n\nOur notes\.\n\n<!-- omniqa:begin: [^\n]*-->\n## What Shop is\n/);
  assert.match(first, /<!-- omniqa:end -->\n$/);
  const forced = await runCli(["init", "--yes", "--force", "--name", "Shop", "--url", "https://qa.shop.test"], dir);
  assert.equal(forced.code, 0, forced.stderr);
  assert.match(flat(forced.stdout), / README\.md the block about the product refreshed /);
  const second = await readFile(join(dir, "README.md"), "utf8");
  assert.equal(second.match(/<!-- omniqa:begin/g)?.length, 1, "one block, replaced");
  assert.match(second, /^# Shop QA\n\nOur notes\.\n\n<!-- omniqa:begin/);
  assert.match(second, /\n\| staging \| https:\/\/qa\.shop\.test \| dev \|/);
  await writeFile(join(dir, "README.md"), "# Shop QA\n\nOur notes.\n");
  const again = await runCli(["init", "--yes", "--force", "--name", "Shop", "--url", "https://qa.shop.test"], dir);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await readFile(join(dir, "README.md"), "utf8"), "# Shop QA\n\nOur notes.\n", "a README without the markers is the user's: init --force does not append the block again");
  assert.doesNotMatch(again.stdout, /README\.md/);
});

test("init with an openai-compatible provider writes its base url and key name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  // The name of the env var, never the key: `--key-env "$OPENROUTER_API_KEY"` would write the key itself to the config, .env.example, the CI workflow and state.json, and print it.
  for (const wrong of ["sk-or-v1-x", "my-key", ""]) {
    const refused = await runCli(["init", "--yes", "--provider", "openai-compatible", "--key-env", wrong], dir);
    assert.equal(refused.code, 1, `--key-env ${JSON.stringify(wrong)} is refused`);
    assert.match(refused.stderr, /^--key-env takes the name of the env var that holds the model key \(.*\), not the key itself\n$/);
    assert.doesNotMatch(refused.stdout + refused.stderr, /sk-or-v1-x/, "a key pasted by mistake is never repeated");
    assert.equal(existsSync(join(dir, "omniqa.config.ts")), false, "and nothing is written");
  }
  const unknown = await runCli(["init", "--yes", "--provider", "openai-compatible", "--base-url", "http://localhost:11434/v1"], dir);
  assert.equal(unknown.code, 1, unknown.stdout + unknown.stderr);
  assert.match(unknown.stderr, /^--model is required with --base-url http:\/\/localhost:11434\/v1: only OpenAI's and OpenRouter's urls come with suggested models\n$/);
  assert.equal(existsSync(join(dir, "omniqa.config.ts")), false, "and nothing is written");
  const r = await runCli(["init", "--yes", "--provider", "openai-compatible", "--model", "llama3", "--base-url", "http://localhost:11434/v1", "--key-env", "OPENAI_API_KEY"], dir);
  assert.equal(r.code, 0, r.stderr);
  const config = await loadConfig(dir);
  assert.equal(config.models.default.baseUrl, "http://localhost:11434/v1");
  assert.match(await readFile(join(dir, ".env.example"), "utf8"), /OPENAI_API_KEY=/);
  assert.equal(config.models.default.apiKeyEnv, "OPENAI_API_KEY");
  assert.doesNotMatch(await readFile(join(dir, "omniqa.config.ts"), "utf8"), /apiKeyEnv/, "the loader's own default key name is not written");
  assert.match(await readFile(join(dir, "omniqa.config.ts"), "utf8"), /\n    \/\/ executor: \{ provider: "openai-compatible", model: "llama3", baseUrl: "http:\/\/localhost:11434\/v1", effort: "medium" \},\n  \},\n/, "another API's example executor is its own model at effort medium, with no suggested reviewer");
  assert.deepEqual([config.models.default.effort, config.models.reviewer], [undefined, undefined], "a model --model names comes without an effort or a reviewer it was not given");
});

test("init --yes with an openai-compatible provider defaults to Claude Sonnet 5.5 through OpenRouter and writes the key name the loader would not assume", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes", "--provider", "openai-compatible"], dir);
  assert.equal(r.code, 0, r.stderr);
  const config = await loadConfig(dir);
  const model = config.models.default;
  assert.deepEqual([model.model, model.effort, config.models.reviewer?.model, config.models.reviewer?.effort], ["moonshotai/kimi-k3.1-pro", "high", "anthropic/claude-opus-5.5", "high"]);
  assert.deepEqual([config.models.executor?.model, config.models.executor?.effort, config.models.executor?.baseUrl], ["~deepseek/deepseek-flash-latest", "high", "https://openrouter.ai/api/v1"], "through OpenRouter the executor has a model of its own, DeepSeek's latest Flash: one action or one verdict a call on a small model that reads images");
  assert.equal(model.baseUrl, "https://openrouter.ai/api/v1");
  assert.equal(model.apiKeyEnv, "OPENROUTER_API_KEY");
  assert.match(await readFile(join(dir, ".env.example"), "utf8"), /OPENROUTER_API_KEY=/);
});

test("omniqa test with zero tests exits 0", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes"], dir)).code, 0);
  const r = await runCli(["test"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
});

test("init writes the changelog and scope examples, the webhook secret names and .omniqa/serve/compose.yaml, which runs omniqa serve in Docker on the image of the OmniQA that wrote it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes"], dir)).code, 0);
  assert.ok(!existsSync(join(dir, ".omniqa", "serve", "Dockerfile")), "nothing to build: each release publishes the image");
  const text = await readFile(join(dir, ".omniqa", "serve", "compose.yaml"), "utf8");
  assert.ok(text.startsWith("# omniqa serve in Docker: ") && text.includes("\n#   docker compose -f .omniqa/serve/compose.yaml up -d\n"), text);
  const { version } = JSON.parse(await readFile(join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };
  const compose = parseYaml(text) as { name: string; services: unknown };
  assert.match(compose.name, /^omniqa-omniqa-init-[a-z0-9]+$/, "a compose project of its own, named after the product: compose would name it serve after the folder");
  assert.deepEqual(compose.services, { omniqa: { image: `ghcr.io/iaros-iaros/omniqa:${version}`, init: true, restart: "unless-stopped", volumes: ["../..:/app"], ports: ["127.0.0.1:8788:8788"] } }, "the project folder mounted, the reports on that machine alone, no webhook port without a changelog; no platform: Docker takes the image of the machine's processor");
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  assert.match(config, /\n  \/\/ changelog: \{ host: "github", repo: "org\/web", branch: "main" \},   \/\/ PRODUCT_REPO_TOKEN reads a private product repository; webhookSecretEnv: "GITHUB_WEBHOOK_SECRET" for omniqa serve\n/);
  assert.doesNotMatch(config, /notify|PRODUCT_GITHUB_TOKEN/, "nothing to uncomment: the two names work by convention");
  assert.match(config, /\n  \/\/ scope: \{ e2e: true, api: false \}/);
  assert.doesNotMatch(config, /trackers|chat:|ticketBot/);
  assert.equal((await loadConfig(dir)).changelog, undefined);
  const example = await readFile(join(dir, ".env.example"), "utf8");
  for (const name of ["GITHUB_WEBHOOK_SECRET", "GITLAB_WEBHOOK_SECRET"]) assert.match(example, new RegExp(`\\n# ${name}=\\n`));
  assert.doesNotMatch(example, /JIRA|SLACK_(?!WEBHOOK_URL=)/, "no tracker or chat-bot credentials; the notifications' webhook only");
});

test("init writes a tiered product.yaml: staging is dev, prod replays like it, with its read-only and deny switches commented next to it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes", "--prod-url", "https://demo.test"], dir)).code, 0);
  const text = await readFile(join(dir, ".omniqa", "product.yaml"), "utf8");
  assert.match(text, /\n  staging:\n    url: https:\/\/staging\.example\.com\n    tier: dev/);
  assert.match(text, /\n  production:\n    url: https:\/\/demo\.test\n    tier: prod.*\n    replay: \{ desktop: true \} +# each device's own [^\n]*: true: .*\n    # mutations: false .*read-only.*\n    # deny: \[\/checkout, "Delete account"\] .*never acts on/);
  assert.match(text, /\n    replay: \{ desktop: true \} +# each device's own \(a project of omniqa\.config\.ts by its name\): true: replay the recordings, model calls only for a step without one or one that misses; false: every run plans each step and verifies each assert through the models, the recordings stay the reference \(omniqa test --replay or --no-replay switches one run\)\n/, "every device replays as init writes it, the comment says what both values mean");
  assert.match(text, /\n    # cookies: \[\{ name: hideNewsModal, value: "1" \}\][^\n]*only shows now and then[^\n]*a notice every visitor answers[^\n]*is a step of the test[^\n]*\n    # localStorage: \[\{ key: hidePromo, value: "1" \}\]/, "the overlay knob is shown under the first environment, for what no step can answer");
  assert.match(await readFile(join(dir, ".omniqa", "instructions.md"), "utf8"), /\nA notice every visitor answers \(cookies, an age to confirm\) needs no line here: a test answers it in a step, as a visitor does\.\n/);
  const product = await loadProduct(dir, {});
  assert.deepEqual(product.environments.staging, { url: "https://staging.example.com", tier: "dev", replay: { desktop: true }, noReplay: [], explore: true, mutations: true, deny: [], cookies: [], localStorage: [], api: { mode: "request" } });
  assert.deepEqual(product.environments.production, { url: "https://demo.test", tier: "prod", replay: { desktop: true }, noReplay: [], explore: true, mutations: true, deny: [], cookies: [], localStorage: [], api: { mode: "page" } });
  assert.match(text, /\n    # api: \{ mode: page \}[^\n]*bot management/, "the production example names the page mode");
  const without = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(without);
  assert.equal((await runCli(["init", "--yes"], without)).code, 0);
  const commented = await readFile(join(without, ".omniqa", "product.yaml"), "utf8");
  assert.match(commented, /\n  # production:\n  #   url: https:\/\/example\.com\n  #   tier: prod[^\n]*\n  #   replay: \{ desktop: true \} [^\n]*true: replay the recordings[^\n]*\n  #   # mutations: false [^\n]*read-only[^\n]*\n  #   # deny: \[\/checkout, "Delete account"\] [^\n]*never acts on here\n/, "the commented production example replays, with both switches next to it");
  const uncommented = commented.replace(/^  # (production:|  url: https:\/\/example\.com|  tier: prod|  replay: \{ desktop: true \}|  # mutations: false|  # deny:)/gm, (_, line: string) => `  ${line.replace("# ", "")}`);
  assert.deepEqual(parseProduct(uncommented, {}).environments.production, { url: "https://example.com", tier: "prod", replay: { desktop: true }, noReplay: [], explore: true, mutations: false, deny: ["/checkout", "Delete account"], cookies: [], localStorage: [], api: { mode: "page" } }, "uncommented, the example loads with both switches on");
  assert.deepEqual(Object.keys((await loadProduct(without, {})).environments), ["staging"]);
});

test("init's commented mobile project names a vendored device and says it is emulated on the pinned Chrome; no file init writes, nor its Next block, says npx playwright, which fetches another Playwright from npm", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes"], dir);
  assert.equal(r.code, 0, r.stderr);
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  const example = /\/\/ \{ name: "mobile", device: "([^"]+)" \},\s+\/\/ (.*)/.exec(config);
  assert.ok(example, "the mobile example is there");
  assert.ok((example[1] as string) in devices, `${example[1]} is a vendored device`);
  assert.match(example[2]!, /emulated on the pinned Chrome/);
  const written = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && !relative(dir, e.parentPath).startsWith("node_modules"));
  assert.ok(written.length >= 10, written.map((e) => e.name).join(", "));
  for (const e of written) assert.doesNotMatch(await readFile(join(e.parentPath, e.name), "utf8"), /npx playwright/, e.name);
  assert.doesNotMatch(r.stdout, /npx playwright/);
});

test("init writes .mcp.json for Claude Code and keeps the other servers of an existing one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const first = await runCli(["init", "--yes"], dir);
  assert.equal(first.code, 0, first.stderr);
  assert.match(flat(first.stdout), / \.mcp\.json the omniqa MCP server /);
  assert.deepEqual(JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8")), { mcpServers: { omniqa: { command: "omniqa", args: ["mcp"] } } });
  await writeFile(join(dir, ".mcp.json"), '{ "mcpServers": { "other": { "command": "x" } } }\n');
  assert.equal((await runCli(["init", "--yes", "--force"], dir)).code, 0);
  assert.deepEqual(JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8")), { mcpServers: { other: { command: "x" }, omniqa: { command: "omniqa", args: ["mcp"] } } });
  // The entry an OmniQA from npm wrote started the server through npx: it is written again. One changed by hand stays.
  await writeFile(join(dir, ".mcp.json"), '{ "mcpServers": { "omniqa": { "command": "npx", "args": ["omniqa", "mcp"] } } }\n');
  assert.equal((await runCli(["init", "--yes", "--force"], dir)).code, 0);
  assert.deepEqual(JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8")), { mcpServers: { omniqa: { command: "omniqa", args: ["mcp"] } } });
  await writeFile(join(dir, ".mcp.json"), '{ "mcpServers": { "omniqa": { "command": "/opt/omniqa/bin/omniqa", "args": ["mcp"] } } }\n');
  assert.equal((await runCli(["init", "--yes", "--force"], dir)).code, 0);
  assert.deepEqual(JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8")), { mcpServers: { omniqa: { command: "/opt/omniqa/bin/omniqa", args: ["mcp"] } } });
  await writeFile(join(dir, ".mcp.json"), "{ not json");
  const bad = await runCli(["init", "--yes", "--force"], dir);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /omniqa init: \.mcp\.json is not valid JSON/);
});

test("init's comments on tier, explore and mutations say what each value means, so a value flipped by hand never contradicts its comment; explore is a line only where it is off", () => {
  const a = defaultsFrom(tmpdir(), { name: "Demo", "prod-url": "https://demo.test" });
  a.environments.push({ name: "qa", url: "https://qa.demo.test", tier: "dev", explore: false, mutations: false });
  const lines = (render(a)[".omniqa/product.yaml"] as string).split("\n");
  const comments = (key: string) => lines.filter((l) => new RegExp(`^ {4}(# )?${key}: `).test(l)).map((l) => l.slice(l.lastIndexOf("# ") + 2).replace(/--allow-explore \S+/, "--allow-explore <name>"));
  const tier = comments("tier");
  assert.equal(tier.length, 3, "staging, production and qa");
  assert.equal(new Set(tier).size, 1, `one comment for dev and production: ${tier.join(" | ")}`);
  assert.match(tier[0] as string, /^dev: .*; prod: .*pull requests only/);
  const example = (render(defaultsFrom(tmpdir(), { name: "Demo" }))[".omniqa/product.yaml"] as string).split("\n").find((l) => l.startsWith("  #   tier: "));
  assert.equal(example?.slice(example.lastIndexOf("# ") + 2), tier[0], "the commented production example says the same");
  const explore = comments("explore");
  assert.equal(explore.length, 1, `qa alone, which is replay only: ${lines.join("\n")}`);
  assert.match(explore[0] as string, /^true: .*; false: replay only/);
  assert.match(lines.join("\n"), /\n  qa:\n    url: [^\n]+\n    tier: dev[^\n]*\n    explore: false +# [^\n]+\n    replay: true +# true: replay the recordings/, "a replay-only environment has one value for every device: none can be switched to agentic runs without explore");
  const mutations = comments("mutations");
  assert.equal(mutations.length, 2, "qa's mutations: false and production's commented example");
  assert.equal(new Set(mutations).size, 1);
  assert.match(mutations[0] as string, /^true: .*; false: read-only/);
});

test("init's commented device projects and apps example load once uncommented", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\nNext:\n  1\. omniqa doctor {13}# Bun, Chrome and the model key\n/, "Chromium comes with install.sh; npx playwright would fetch another Playwright from npm");
  assert.match(r.stdout, /\n  3\. the same names under Settings → Secrets and variables → Actions {3}# CI \(GITHUB_TOKEN comes from Actions\)\n  4\. omniqa test\n  5\. agent-device doctor {7}# device projects only/, "the agent-device install.sh links next to omniqa; npx would fetch one from npm");
  assert.match(await readFile(join(dir, "omniqa.config.ts"), "utf8"), /\/\/ Native apps run through agent-device \(agent-device doctor checks this machine; install\.sh links it next to omniqa\)/);
  const config = (await readFile(join(dir, "omniqa.config.ts"), "utf8")).replace(/\/\/ (\{ name: "(ios|android|android-web|ios-safari)", (platform|android):)/g, "$1").replace(/^  \/\/ (  (ios|android|macos|linux):|devices: \{|\},)/gm, "  $1");
  await writeFile(join(dir, "omniqa.config.ts"), config);
  const loaded = await loadConfig(dir);
  assert.deepEqual(loaded.projects.map((p) => p.platform), [undefined, undefined, "ios", "ios", "android"]);
  assert.deepEqual(loaded.projects.slice(1, 3), [{ name: "android-web", android: {} }, { name: "ios-safari", platform: "ios", app: "com.apple.mobilesafari", device: "iPhone 17" }]);
  assert.equal(loaded.projects[4]?.device, "Pixel_9");
  assert.deepEqual(runnerFor(loaded, "android"), { runner: "remote", url: "https://vps.example/agent-device", tokenEnv: "AGENT_DEVICE_DAEMON_AUTH_TOKEN" });
  assert.deepEqual(runnerFor(loaded, "macos"), { runner: "cloud", provider: "browserstack", tokenEnv: "BROWSERSTACK_ACCESS_KEY" });
  assert.match(await readFile(join(dir, ".env.example"), "utf8"), /\n# AGENT_DEVICE_DAEMON_AUTH_TOKEN=\n/);
  const product = (await readFile(join(dir, ".omniqa", "product.yaml"), "utf8")).replace(/# (apps:|  ios:|  android:)/g, "$1");
  assert.deepEqual(parseProduct(product, {}).environments.staging?.apps, { ios: "com.example.app", android: "com.example.app" });
});

/** The interview's answers with one repository; `deploy` answers the deploy-from question, asked only when the repository url names a host. */
const ANSWERS = (repo: string, ...deploy: string[]) => ["Shop", "staging", "https://staging.test/", "dev", "y", "production", "https://p.test", "prod", "n", "", repo, "", ...deploy, "", "guide.md", "", "", "", "maybe", "e2e, api", "", "none", "4", "http://127.0.0.1:1/v1", "OMNIQA_TEST_KEY", "anthropic/claude-sonnet-5.5", "anthropic/claude-sonnet-5.5 fast", "anthropic/claude-sonnet-5.5 medium", "anthropic/claude-opus-5.5", "", "", "", "production signs in through Google only", "test accounts have no payment method", ""];

test("the interview writes every file from the answers, records the onboarding stage and stops at plan without the model key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const repo = await mkdtemp(join(tmpdir(), "omniqa-repo-"));
  await writeFile(join(dir, "guide.md"), "# Guide\n");
  const r = await runCliWith(["init"], dir, ANSWERS(repo));
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(flat(r.stdout), /Product name › \[omniqa-init-[^\]]+\] /);
  assert.match(flat(r.stdout), /Environment 1 name A key of \.omniqa\/product\.yaml, and what --env takes\. › \[staging\] /);
  assert.match(flat(r.stdout), /Allow mutations\? mutations y the agent may also fill, select, press and click: data changes here n read-only: [^›]*› \[y\] /);
  assert.ok(flat(r.stdout).includes(`${TIER_Q} › [prod] Allow mutations? mutations `), "an environment is asked its tier and whether data may change there");
  assert.doesNotMatch(r.stdout, /exploration|explore/i, "explore is not asked for: it is on, and a line of product.yaml for whoever wants replay only");
  assert.match(flat(r.stdout), /Environment 2 name Enter when there are no more\. › /);
  assert.match(flat(r.stdout), /Environment 3 name Enter when there are no more\. › /);
  assert.ok(flat(r.stdout).includes(`${DOCS_Q} › `));
  assert.match(flat(r.stdout), /Native apps none, or platforms among [^›]*› \[none\] 6\/7 Models ─+ Model provider /, "no question about accounts: the plan stage looks for them in the repository and the documents first");
  assert.ok(flat(r.stdout).includes(`${KINDS_Q} › [1] ${KINDS_HINT} › [1] `), "a wrong answer is asked again; e2e, api means API tests with e2e");
  assert.match(flat(r.stdout), /executor each step of a test › \[anthropic\/claude-sonnet-5\.5\] ! please answer a model id and, optionally, an effort: none, low, medium, high, xhigh, max executor each step of a test › \[anthropic\/claude-sonnet-5\.5\] /, "an effort the API does not know is asked again, not dropped (another API suggests no executor: the default model shows)");
  assert.match(flat(r.stdout), /7\/7 Last details ─+ Anything else the agents should know\? A note on each line, Enter when done, e\.g\. production signs in through Google only\. Written to \.omniqa\/instructions\.md, which every model prompt carries\. › /, "the notes come last, after every predefined question");
  assert.doesNotMatch(r.stdout, /test id/i, "no test id attribute is asked for: a recording keeps none");
  for (const f of EXPECTED) assert.ok(existsSync(join(dir, f)), `${f} should exist`);
  assert.equal(parseInstructions(await readFile(join(dir, ".omniqa", "instructions.md"), "utf8")), "production signs in through Google only\ntest accounts have no payment method", "the notes land outside the comment of instructions.md, where every model prompt reads them");
  const config = await loadConfig(dir);
  assert.deepEqual(config.models.default, { provider: "openai-compatible", model: "anthropic/claude-sonnet-5.5", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "OMNIQA_TEST_KEY" });
  assert.deepEqual(config.models.executor, { provider: "openai-compatible", model: "anthropic/claude-sonnet-5.5", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "OMNIQA_TEST_KEY", effort: "medium" }, "the default model with an effort is still written");
  assert.deepEqual(config.models.reviewer, { provider: "openai-compatible", model: "anthropic/claude-opus-5.5", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "OMNIQA_TEST_KEY" });
  assert.equal(config.models.writer, undefined);
  assert.deepEqual([config.scope.api, config.projects.map((p) => p.name)], [true, ["desktop"]]);
  assert.doesNotMatch(await readFile(join(dir, "omniqa.config.ts"), "utf8"), /testId/, "the config init writes names no test id attribute");
  const product = await loadProduct(dir, {});
  assert.deepEqual(product.environments.staging, { url: "https://staging.test/", tier: "dev", replay: { desktop: true }, noReplay: [], explore: true, mutations: true, deny: [], cookies: [], localStorage: [], api: { mode: "request" } });
  assert.deepEqual(product.environments.production, { url: "https://p.test", tier: "prod", replay: { desktop: true }, noReplay: [], explore: true, mutations: false, deny: [], cookies: [], localStorage: [], api: { mode: "page" } }, "read-only, and exploring like every environment the interview writes");
  assert.doesNotMatch(await readFile(join(dir, ".omniqa", "product.yaml"), "utf8"), /^ *(# +)?explore:/m, "no explore line where it is on");
  assert.deepEqual([product.repos, product.docs, product.roles, product.accounts], [[repo], ["guide.md"], [], {}]);
  const yaml = await readFile(join(dir, ".omniqa", "product.yaml"), "utf8");
  assert.doesNotMatch(yaml, /^accounts:/m, "the accounts are not product.yaml's any more");
  assert.match(yaml, /\nroles: \[\] +# the roles of the accounts, which are in \.omniqa\/test-accounts\.yaml \(omniqa init looks for them and asks before it adds one\)\n/);
  assert.ok(!existsSync(join(dir, ".omniqa", "test-accounts.yaml")), "the file is written with its first account");
  const example = await readFile(join(dir, ".env.example"), "utf8");
  assert.match(example, /^# Copy to \.env and fill in\. Never commit \.env\.\nOMNIQA_TEST_KEY=\n# OMNIQA_FREE_EMAIL=\n# OMNIQA_FREE_PASSWORD=\n/);
  const state = JSON.parse(await readFile(join(dir, ".omniqa", "state.json"), "utf8")) as { onboarding: { stage: string; answers: { name: string; accounts: unknown[]; notes: string[] }; updatedAt: string } };
  assert.equal(state.onboarding.stage, "plan");
  assert.equal(state.onboarding.answers.name, "Shop");
  assert.deepEqual(state.onboarding.answers.notes, ["production signs in through Google only", "test accounts have no payment method"]);
  assert.deepEqual(state.onboarding.answers.accounts, []);
  assert.match(r.stdout, /OmniQA project ready for Shop\./);
  assert.match(r.stdout, /\n\n  Model key\n  Add this line to \.env \(cp \.env\.example \.env makes one\)\. Then press Enter; Ctrl-D stops here\.\n    OMNIQA_TEST_KEY=<your key for http:\/\/127\.0\.0\.1:1\/v1>\n  › \nomniqa init: stage plan needs OMNIQA_TEST_KEY in \.env \(the writer and reviewer models\); set it and run omniqa init again\n$/);
  assert.match(flat(r.stdout), new RegExp(`${literal(DOCS_Q)} (› )+4/7 CI ─+ CI of this project's repository github, gitlab, none › \\[github\\] Publish the scheme page on GitHub Pages\\? Public unless the organization is on GitHub Enterprise; a private repository needs a paid plan\\. › \\[n\\] 5/7 What to test ─+ Testing kinds`), "the CI question follows the sources, with GitHub Actions as the default for a local repository path, then the Pages question, no by default");
  assert.ok(!existsSync(join(dir, ".omniqa", "ci")), "the workflow is written in place, not as a copy to install by hand");
  const ci = await readFile(join(dir, ".github", "workflows", "omniqa.yml"), "utf8");
  assert.doesNotMatch(ci, /Copy to|working-directory/, "a repository of its own: no working directory");
  assert.doesNotMatch(ci, /git clone|install\.sh|npx |npm /, "it installs nothing itself: a tier's workflow does");
  // The workflow starts a workflow per tier and runs nothing itself; a tier's holds a job per test type.
  assert.match(ci, /\njobs:\n  dev:\n    uses: \.\/\.github\/workflows\/omniqa-dev\.yml\n    secrets: inherit\n  prod:\n    uses: \.\/\.github\/workflows\/omniqa-prod\.yml\n    secrets: inherit\n$/, "a tier's job only starts the tier's workflow");
  const dev = await readFile(join(dir, ".github", "workflows", "omniqa-dev.yml"), "utf8");
  assert.doesNotMatch(dev, /Copy to|working-directory|git clone|npx |npm |setup-node/, "no Node and no npm: the download brings its Bun");
  assert.match(dev, /\n      - uses: actions\/checkout@v7\n      - run: curl -fsSL https:\/\/github\.com\/iaros-iaros\/omniqa\/releases\/latest\/download\/install\.sh \| sh\n      - run: omniqa install --with-deps\n      - run: omniqa test dev e2e /, "the newest release, nothing to bump by hand; a step of its own, since the installer puts omniqa on the PATH of the steps after it");
  // Once per push, on the branch itself. A pull_request trigger beside it ran a branch with an open pull request twice
  // (the models paid twice), on GitHub's merge commit, which a heal was then committed on top of.
  assert.match(ci, /\non:\n  push:\n    paths:\n      - tests\/\*\*\/\*\.ts\n  workflow_dispatch:\npermissions:\n/, "the tests run when a push touches a test file, or by hand; anything else runs nothing on its own");
  assert.deepEqual([runsTwice(ci), runsTwice(ci.replace("  workflow_dispatch:\n", "  pull_request:\n  workflow_dispatch:\n")), runsTwice("on: [push, pull_request]\njobs: {}\n"), runsTwice("on:\n  pull_request:\n    types: [edited]\njobs: {}\n")], [false, true, true, false]);
  assert.match(flat(r.stdout), / \.github\/workflows\/omniqa\.yml the tests on every push that touches a test file.* To do nothing here stops init 1 add under Settings → Secrets and variables → Actions: OMNIQA_TEST_KEY \(GITHUB_TOKEN comes from Actions\) 2 allow GitHub Actions to create and approve pull requests /, "what the job asks for is a numbered list under the files: every secret it reads and where it goes");
  assert.match(dev, /\nname: omniqa dev\non:\n  workflow_call:\njobs:\n  e2e-groups:\n    name: e2e groups\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read       # it lists the groups and changes nothing\n    outputs:\n      groups: \$\{\{ steps\.groups\.outputs\.groups \}\}\n    steps:\n      - uses: actions\/checkout@v7\n      - run: curl -fsSL https:\/\/github\.com\/iaros-iaros\/omniqa\/releases\/latest\/download\/install\.sh \| sh\n      - id: groups\n        run: omniqa test dev e2e --groups\n        env:\n          OMNIQA_TEST_KEY: \$\{\{ secrets\.OMNIQA_TEST_KEY \}\}\n  e2e:\n    name: \$\{\{ matrix\.group\.name \}\}\n    needs: e2e-groups\n    strategy:\n      fail-fast: false\n      matrix:\n        group: \$\{\{ fromJSON\(needs\.e2e-groups\.outputs\.groups\) \}\}\n    runs-on: ubuntu-latest\n    steps:\n/, "started by omniqa.yml alone; the e2e job is a job for each group of tests its e2e groups job listed, none stopped when another fails; the job that lists installs no browser, since it runs no test");
  assert.match(dev, /\n      - run: omniqa test dev e2e --group "\$OMNIQA_GROUP" --pass-with-no-tests\n        env:\n          OMNIQA_GROUP: \$\{\{ matrix\.group\.name \}\}\n          OMNIQA_TEST_KEY: \$\{\{ secrets\.OMNIQA_TEST_KEY \}\}\n          GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}\n      - if: failure\(\)\n        uses: actions\/upload-artifact@v7\n        with:\n          name: omniqa-dev-e2e-\$\{\{ matrix\.group\.slug \}\}-results\n          path: \|\n            report\n            !report\/omniqa-dev-e2e-\$\{\{ matrix\.group\.slug \}\}-report\.html\n            test-results\n            \.omniqa\/runs\n          if-no-files-found: ignore\n      - if: failure\(\)\n        uses: actions\/upload-artifact@v7\n        with:\n          path: report\/omniqa-dev-e2e-\$\{\{ matrix\.group\.slug \}\}-report\.html\n          archive: false\n          if-no-files-found: ignore\n  api:\n/, "every name of .env.example comes from the secret store; a group's failed job keeps its results under a name of its own, and its report's page in one file as an artifact that opens in the browser; the group reaches the command through a variable, never as text of the script");
  assert.match(dev, /\n      - run: omniqa test dev api --pass-with-no-tests\n        env:\n          OMNIQA_TEST_KEY: \$\{\{ secrets\.OMNIQA_TEST_KEY \}\}\n      - if: failure\(\)\n        uses: actions\/upload-artifact@v7\n        with:\n          name: omniqa-dev-api-results\n[\s\S]*          if-no-files-found: ignore\n$/, "the API tests are a job of their own, which cannot push");
  assert.match(await readFile(join(dir, ".github", "workflows", "omniqa-prod.yml"), "utf8"), /\n      - run: omniqa test prod e2e --group "\$OMNIQA_GROUP" --pass-with-no-tests\n/, "the prod tier's tests run in its own workflow");
  const again = await runCliWith(["init"], dir, []);
  assert.equal(again.code, 1, again.stdout + again.stderr);
  assert.match(again.stdout, /^omniqa init: resuming at stage plan\n/);
  assert.equal((await loadProduct(dir, {})).name, "Shop", "a resume rewrites nothing");
});

test("the interview takes the defaults on empty answers (the url has none), and --force re-runs it over an existing project", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCliWith(["init"], dir, ["", "", "http://127.0.0.1:9000"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const product = await loadProduct(dir, {});
  assert.deepEqual(Object.keys(product.environments), ["staging"]);
  assert.deepEqual(product.environments.staging, { url: "http://127.0.0.1:9000", tier: "dev", replay: { desktop: true }, noReplay: [], explore: true, mutations: true, deny: [], cookies: [], localStorage: [], api: { mode: "request" } });
  assert.deepEqual([product.accounts, product.repos, product.docs], [{}, undefined, undefined]);
  const config = await loadConfig(dir);
  assert.deepEqual([config.models.default.provider, config.models.default.model, config.models.default.effort, config.scope.api, Object.keys(config.models)], ["anthropic", "claude-sonnet-5-5", "high", false, ["default", "executor", "reviewer"]]);
  assert.deepEqual([config.models.reviewer?.model, config.models.reviewer?.effort], ["claude-opus-5-5", "high"], "Sonnet everywhere but the reviewer, Opus there, all at effort high");
  assert.ok(flat(r.stdout).includes(`${PROVIDER_Q} › [1] `), "the providers are numbered");
  assert.ok(flat(r.stdout).includes(`${ROLES_Q} default every role not named below › [claude-sonnet-5-5 high] executor each step of a test › [claude-sonnet-5-5 medium] reviewer every review: plan, tests, heals › [claude-opus-5-5 high] writer the planner, the test writer, the fixer › [claude-sonnet-5-5 high] analyst the knowledge base › [claude-sonnet-5-5 high] chat omniqa chat, omniqa ask, MCP › [claude-sonnet-5-5 high] `), "every role says what it does and shows the model and the effort Enter writes");
  assert.ok(flat(r.stdout).includes("Model key Make a key at platform.claude.com/settings/keys and add this line to .env (cp .env.example .env makes one). Then press Enter; Ctrl-D stops here. ANTHROPIC_API_KEY=<your key> ›"), "the question says where the provider's keys are made");
  assert.match(await readFile(join(dir, "omniqa.config.ts"), "utf8"), /\n  \/\/ scope: \{ e2e: true, api: false \}/);
  assert.match(r.stdout, /stage plan needs ANTHROPIC_API_KEY in \.env/);
  assert.doesNotMatch(r.stdout, /Key env var name/, "Anthropic's key is always ANTHROPIC_API_KEY: there is no name to ask");
  const forced = await runCliWith(["init", "--force"], dir, ["Other", "", "http://127.0.0.1:9000"]);
  assert.equal(forced.code, 1, forced.stdout + forced.stderr);
  assert.doesNotMatch(forced.stdout, /resuming/);
  assert.equal((await loadProduct(dir, {})).name, "Other");
});

test("the interview asks again for a name that product.yaml could not hold or that is taken, and for a url that carries a password or a token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const answers = [
    "Shop",
    "stage:1", // a key of product.yaml that would end at its colon
    "staging",
    "https://owner:hunter22@staging.test/", // written to product.yaml and state.json, shown to the models
    "https://staging.test/?token=abc123", // the same, and no page under the url would carry it
    "http://127.0.0.1:9000",
    "", "", // tier, mutations
    "staging", // taken: two keys of one name are a file nothing loads
    "", // no second environment
  ];
  const r = await runCliWith(["init"], dir, answers, { OPENROUTER_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(flat(r.stdout), /Environment 1 name [^›]*› \[staging\] ! a name of letters, digits, \., _ and - that no other environment has \(a key of \.omniqa\/product\.yaml, and what --env takes\) › \[staging\] /);
  assert.match(flat(r.stdout), / ! a url without a name and a password before its host \(user:password@\): the url is written to \.omniqa\/product\.yaml and \.omniqa\/state\.json, which git keeps, printed by omniqa status and shown to the models\. A site behind an HTTP sign-in gets its url as it is here, and httpAuth: \{ username, password: \$VAR \} on its environment in \.omniqa\/product\.yaml afterwards › /);
  assert.match(flat(r.stdout), / ! a url without a query or a fragment: pages are opened under the url and neither is carried to them, and a token there would be written to \.omniqa\/product\.yaml and \.omniqa\/state\.json, which git keeps, and shown to the models › /);
  assert.match(flat(r.stdout), /Environment 2 name Enter when there are no more\. › ! a name of letters, digits, \., _ and - that no other environment has /);
  const product = await loadProduct(dir, {});
  assert.deepEqual([Object.keys(product.environments), product.environments.staging?.url], [["staging"], "http://127.0.0.1:9000"]);
  for (const file of [".omniqa/product.yaml", ".omniqa/state.json", ".env.example"]) assert.doesNotMatch(await readFile(join(dir, file), "utf8"), /hunter22|abc123|owner/, file);
  // The flags' urls are held to the same.
  const flagged = await runCli(["init", "--yes", "--url", "https://owner:hunter22@staging.test/"], await mkdtemp(join(tmpdir(), "omniqa-init-")));
  assert.equal(flagged.code, 1);
  assert.match(flagged.stderr, /--url takes a url without a name and a password before its host/);
  assert.doesNotMatch(flagged.stdout + flagged.stderr, /hunter22/);
});

test("a repeated init does not cost the interview: a project that is there is named before the first question, --force offers the stored answers and keeps what it overwrites, a resumed init refuses a flag it would not read, and an init stopped while it set the project up goes on from its answers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const repo = await mkdtemp(join(tmpdir(), "omniqa-repo-"));
  await writeFile(join(dir, "guide.md"), "# Guide\n");
  const keys = { OPENROUTER_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" };
  const first = await runCliWith(["init"], dir, ANSWERS(repo), keys);
  assert.equal(first.code, 1, first.stdout + first.stderr);
  const yaml = join(dir, ".omniqa", "product.yaml");
  const written = await readFile(yaml, "utf8");

  // A flag answers the interview, which a resumed init does not ask: it was ignored without a word, and the stages ran.
  const flagged = await runCliWith(["init", "--url", "http://127.0.0.1:9001"], dir, [], keys);
  assert.equal(flagged.code, 1);
  assert.equal(flagged.stderr, "omniqa init: --url answers the interview, and this project is past it (stage plan): omniqa init goes on from that stage, omniqa init --force asks the interview again\n");
  assert.equal(flagged.stdout, "");

  // --force asks again with the stored answers as its defaults: it offered none, so every answer was typed a second time.
  await writeFile(yaml, `${written}# deny lists I added by hand\n`);
  const forced = await runCliWith(["init", "--force"], dir, [], keys);
  assert.equal(forced.code, 1, forced.stdout + forced.stderr);
  assert.match(flat(forced.stdout), /^omniqa init --force: your answers of \d{4}-\d\d-\d\d are the defaults \(Enter keeps each\) omniqa init a few questions, then the plan; Enter takes the answer in \[brackets\] 1\/7 Product ─+ Product name › \[Shop\] 2\/7 Environments where the product runs ─+ Environment 1 name [^›]*› \[staging\] URL [^›]*› \[https:\/\/staging\.test\/\] /);
  assert.doesNotMatch(forced.stdout, /Account name/);
  assert.equal(await readFile(yaml, "utf8"), written, "the same answers write the same file");
  // What it overwrote that was not what it writes is kept, and said: a file changed by hand was lost without a word.
  const kept = flat(forced.stdout).match(/ \.omniqa\/product\.yaml as it was is kept in (\.omniqa\/runs\/[^/\s]+-init)\/ what was changed in it by hand is there, not in the new file /);
  assert.ok(kept, forced.stdout);
  assert.equal(await readFile(join(dir, kept[1] as string, ".omniqa", "product.yaml"), "utf8"), `${written}# deny lists I added by hand\n`);
  assert.doesNotMatch(forced.stdout, /omniqa\.config\.ts as it was is kept/, "a file that is rewritten as it was is not a copy to keep");

  // An init stopped while it set the project up (the answers taken, the files not all written) goes on from the answers.
  // Those an older OmniQA stored hold the accounts its interview asked for: they go to the file, and nothing is asked.
  const stored = (await readState(dir)).onboarding?.answers as Record<string, unknown>;
  await recordOnboarding(dir, "interview", { ...stored, accounts: [{ name: "free", role: "member", fields: { email: "OMNIQA_FREE_EMAIL", password: "OMNIQA_FREE_PASSWORD" } }, { name: "boss", role: "admin", fields: { email: "OMNIQA_BOSS_EMAIL" } }] });
  await rm(join(dir, "omniqa.config.ts"));
  const on = await runCliWith(["init"], dir, [], keys);
  assert.equal(on.code, 1, on.stdout + on.stderr);
  assert.match(flat(on.stdout), /^omniqa init: going on from the interview answered on \d{4}-\d\d-\d\d \(omniqa init --force asks it again\) ─+ ✔ OmniQA project ready for Shop\. Written /);
  assert.doesNotMatch(on.stdout, /Product name \[|Account name/);
  assert.ok(existsSync(join(dir, "omniqa.config.ts")));
  assert.equal((await readState(dir)).onboarding?.stage, "plan");
  assert.match(await readFile(join(dir, ".omniqa", "test-accounts.yaml"), "utf8"), /^# The accounts OmniQA signs in with: [^\n]+\n# [^\n]+\n# [^\n]+\n# [^\n]+\nfree: \{ email: \$OMNIQA_FREE_EMAIL, password: \$OMNIQA_FREE_PASSWORD \} {3}# role member\nboss: \{ email: \$OMNIQA_BOSS_EMAIL \} {3}# role admin\n$/);
  assert.match(flat(on.stdout), / \.omniqa\/test-accounts\.yaml the accounts OmniQA signs in with, as names of variables: free, boss; their values go in \.env /);
  const moved = await loadProduct(dir, { OMNIQA_FREE_EMAIL: "e", OMNIQA_FREE_PASSWORD: "p", OMNIQA_BOSS_EMAIL: "b" });
  assert.deepEqual([moved.accounts, moved.roles], [{ free: { email: "e", password: "p" }, boss: { email: "b" } }, ["member", "admin"]]);
  assert.match(await readFile(join(dir, ".env.example"), "utf8"), /\nOMNIQA_FREE_EMAIL=\nOMNIQA_FREE_PASSWORD=\nOMNIQA_BOSS_EMAIL=\n/, "their variables are named for .env as they were");
  await rm(join(dir, ".omniqa", "test-accounts.yaml"));
  await recordOnboarding(dir, "plan", stored);

  // A folder that holds a project of which state.json knows nothing: said before the first question, not after the last.
  await rm(join(dir, ".omniqa", "state.json"));
  const there = await runCliWith(["init"], dir, [], keys);
  assert.equal(there.code, 1);
  assert.equal(there.stdout, "");
  assert.match(there.stderr, /^omniqa init: omniqa\.config\.ts, \.omniqa\/product\.yaml[^\n]* already exists\. Re-run with --force to overwrite\.\n$/);
});

test("the interview asks again for a base url or a key env var name that is not one, so a key pasted by mistake is never written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const secret = "sk-or-v1-secret";
  // Enter at the product and the environment's name, its url (the one answer without a default), then ten Enters take the rest of the environment, the sources, the CI,
  // the Pages question, the testing kind, the devices and the apps; then another OpenAI-compatible API, Enter at its base url, the url, the key as the key name, Enter, the model, and
  // the input ends. The key variables are blank, so the keys gate stops it before any model call.
  const answers = ["", "", "http://127.0.0.1:9000", ...Array(11).fill(""), "4", "", "https://llm.example.test/v1", secret, "", "my-model"];
  const r = await runCliWith(["init"], dir, answers, { OPENROUTER_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(flat(r.stdout), /API base url › ! the API's base url, starting with http:\/\/ or https:\/\/ \(e\.g\. http:\/\/localhost:11434\/v1\) › /, "another API's url has no default");
  assert.match(flat(r.stdout), /Key env var name The name only; the key itself goes in \.env › \[OPENAI_API_KEY\] ! the name of the env var that holds the model key \(A-Z, 0-9 and _, e\.g\. OPENAI_API_KEY\), not the key itself › \[OPENAI_API_KEY\] /, "the wrong answer gets the hint and the same prompt again");
  assert.match(flat(r.stdout), /default every role not named below › (?!\[)/, "nor its model");
  assert.deepEqual((await loadConfig(dir)).models, { default: { provider: "openai-compatible", model: "my-model", baseUrl: "https://llm.example.test/v1", apiKeyEnv: "OPENAI_API_KEY" } }, "a model typed without an effort is written without one, and every role falls back to it");
  assert.match(r.stdout, /omniqa init: stage plan needs OPENAI_API_KEY in \.env/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(secret), "the answer is not repeated or printed");
  const written = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && !relative(dir, e.parentPath).startsWith("node_modules"));
  assert.ok(written.length >= 10, written.map((e) => e.name).join(", "));
  for (const e of written) assert.doesNotMatch(await readFile(join(e.parentPath, e.name), "utf8"), new RegExp(secret), `${e.name} holds the secret`);
});

test("the provider question takes a number or a name: OpenAI and OpenRouter come with their url, key name and models at effort high; another API stops when the input ends before its url", async () => {
  const run = async (answers: string[]) => {
    const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
    await linkOmniqa(dir);
    return { dir, r: await runCliWith(["init"], dir, ["", "", "http://127.0.0.1:9000", ...Array(11).fill(""), ...answers], { OPENROUTER_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }) };
  };
  const openai = await run(["5", "2"]);
  assert.ok(flat(openai.r.stdout).includes(`${PROVIDER_Q} › [1] ! please answer a number from 1 to 4 › [1] `), openai.r.stdout);
  assert.doesNotMatch(openai.r.stdout, /API base url|Key env var name/, "OpenAI's url and key name are known");
  const models = (await loadConfig(openai.dir)).models;
  const api = { provider: "openai-compatible", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", effort: "high" };
  assert.deepEqual([models.default, models.reviewer], [{ ...api, model: "gpt-6.1-sol" }, { ...api, model: "gpt-6-astra" }]);
  assert.ok(flat(openai.r.stdout).includes("Model key Make a key at platform.openai.com/api-keys and add this line to .env (cp .env.example .env makes one). Then press Enter; Ctrl-D stops here. OPENAI_API_KEY=<your key> ›"));
  const openRouter = await run(["openrouter"]);
  assert.ok(flat(openRouter.r.stdout).includes("Model key Make a key at openrouter.ai/keys and add this line to .env (cp .env.example .env makes one). Then press Enter; Ctrl-D stops here. OPENROUTER_API_KEY=<your key> ›"));
  const routed = (await loadConfig(openRouter.dir)).models;
  assert.deepEqual([routed.default.model, routed.default.effort, routed.default.baseUrl, routed.default.apiKeyEnv, routed.reviewer?.model, routed.reviewer?.effort], ["moonshotai/kimi-k3.1-pro", "high", "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", "anthropic/claude-opus-5.5", "high"]);
  assert.deepEqual([routed.executor?.model, routed.executor?.effort, routed.executor?.apiKeyEnv], ["~deepseek/deepseek-flash-latest", "high", "OPENROUTER_API_KEY"], "the executor on its own model, at high");
  const other = await run(["4"]);
  assert.equal(other.r.code, 1, other.r.stdout + other.r.stderr);
  assert.match(other.r.stderr, /^omniqa init: the input ended before "API base url" was answered\n$/, "piped input that ends is not asked forever");
  assert.equal(existsSync(join(other.dir, "omniqa.config.ts")), false, "nothing is written");
});

const URL_QUESTION = "URL Where the product is running now. A local run works too, e.g. http://127.0.0.1:9000 › ";
const URL_HINT = "an http:// or https:// url where the product is running (a local run too, e.g. http://127.0.0.1:9000); not example.com, the documentation's placeholder";
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

test("the url question has no default and says what it needs: Enter and an example.com host are asked again until a url is given, and piped input that ends there stops the interview", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCliWith(["init"], dir, ["", "", "", "https://staging.example.com", "http://127.0.0.1:9000"], { ANTHROPIC_API_KEY: "" });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.ok(flat(r.stdout).includes(`${URL_QUESTION}! ${URL_HINT} › ! ${URL_HINT} › ${TIER_Q} › [dev] `), "Enter and the placeholder get the hint and the prompt again");
  assert.doesNotMatch(r.stdout, /\[https:\/\/staging\.example\.com\]/, "no placeholder default");
  assert.equal((await loadProduct(dir, {})).environments.staging?.url, "http://127.0.0.1:9000");
  assert.match(r.stdout, /omniqa init: stage plan needs ANTHROPIC_API_KEY in \.env/);
  // (Asked again with --force, the url given before is the default: the question without one is a first init's.)
  const fresh = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  const ended = await runCliWith(["init"], fresh, ["Other", "staging"], { ANTHROPIC_API_KEY: "" });
  assert.equal(ended.code, 1, ended.stdout + ended.stderr);
  assert.equal(ended.stderr, 'omniqa init: the input ended before "URL" was answered\n');
  assert.equal(existsSync(join(fresh, ".omniqa")), false, "nothing is written");
});

test("init refuses --url and --prod-url that are not a url where the product runs: an example.com host is the documentation's placeholder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  for (const [flag, url] of [["--url", "https://staging.example.com"], ["--prod-url", "http://example.com/"], ["--url", "shop.test"]] as const) {
    const r = await runCli(["init", "--yes", flag, url], dir);
    assert.equal(r.code, 1, `${flag} ${url} is refused`);
    assert.equal(r.stderr, `${flag} takes ${URL_HINT}\n`);
    assert.equal(existsSync(join(dir, "omniqa.config.ts")), false, "and nothing is written");
  }
  const ok = await runCli(["init", "--yes", "--url", "http://127.0.0.1:9000", "--prod-url", "https://shop.test"], dir);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(Object.values((await loadProduct(dir, {})).environments).map((e) => e.url), ["http://127.0.0.1:9000", "https://shop.test"]);
});

test("init gives a folder in no repository a git repository with nothing committed, on main or init.defaultBranch; a qa/ folder of a repository gets none", async () => {
  const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes", "--name", "Demo", "--url", "https://staging.demo.test"], dir, env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(await gitIn(dir, "rev-parse", "--is-inside-work-tree"), "true");
  assert.equal(await gitIn(dir, "symbolic-ref", "--short", "HEAD"), "main");
  await assert.rejects(gitIn(dir, "rev-parse", "--verify", "HEAD"), "nothing is committed: the first commit is the user's");
  assert.match(flat(r.stdout), / \.git a new repository on main: commit these files and add the remote where the tests will live, git remote add origin <url>; /);

  const repo = await mkdtemp(join(tmpdir(), "omniqa-init-repo-"));
  await gitIn(repo, "init", "-q", "-b", "trunk");
  const qa = join(repo, "qa");
  await mkdir(qa);
  await linkOmniqa(qa);
  const inRepo = await runCli(["init", "--yes", "--name", "Demo", "--url", "https://staging.demo.test"], qa, env);
  assert.equal(inRepo.code, 0, inRepo.stderr);
  assert.ok(!existsSync(join(qa, ".git")), "no repository nested in a folder of one");
  assert.doesNotMatch(inRepo.stdout, /\.git \(/);

  const gitconfig = join(repo, "gitconfig");
  await writeFile(gitconfig, "[init]\n\tdefaultBranch = trunk\n");
  const trunk = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(trunk);
  const t = await runCli(["init", "--yes", "--name", "Demo", "--url", "https://staging.demo.test"], trunk, { ...env, GIT_CONFIG_GLOBAL: gitconfig });
  assert.equal(t.code, 0, t.stderr);
  assert.equal(await gitIn(trunk, "symbolic-ref", "--short", "HEAD"), "trunk", "init.defaultBranch is respected");
});

test("ciDefault reads the host off the project's remote first, then the repository urls; a local path or an unknown host means GitHub Actions", () => {
  assert.equal(ciDefault(["https://gitlab.com/org/web.git"]), "gitlab");
  assert.equal(ciDefault(["git@github.com:org/web.git"]), "github");
  assert.equal(ciDefault(["../web", "https://gitlab.example.com/org/web"]), "gitlab");
  assert.equal(ciDefault(["../web"]), "github");
  assert.equal(ciDefault([]), "github");
  assert.equal(ciDefault(["https://gitlab.com/org/web"], "git@github.com:org/qa.git"), "github", "CI runs where this project lives");
  assert.equal(ciDefault(["https://bitbucket.org/org/web"]), "github");
});

test("init --pages writes the Pages workflow on GitHub and the pages job on GitLab, says which setting to flip, and the README links the site; without it nothing is published", async () => {
  const url = "https://staging.demo.test";
  const gh = await mkdtemp(join(tmpdir(), "omniqa-init-pages-"));
  await gitIn(gh, "init", "-q");
  await gitIn(gh, "remote", "add", "origin", "https://github.com/Acme/Shop.git");
  const r = await runCli(["init", "--yes", "--url", url, "--ci", "github", "--pages"], gh);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const workflow = await readFile(join(gh, ".github", "workflows", "omniqa-pages.yml"), "utf8");
  assert.match(workflow, /^# OmniQA: the product scheme page \(\.omniqa\/knowledge\/scheme\.html, written with the README\) on GitHub Pages after every push to the default\n# branch that changes it\. Enable Pages under Settings → Pages with GitHub Actions as the source\. The site is public unless the\n# organization is on GitHub Enterprise, and a private repository needs a paid plan; delete this file to stop publishing\.\nname: omniqa pages\non:\n  push:\n    paths: \[\.omniqa\/knowledge\/scheme\.html, \.github\/workflows\/omniqa-pages\.yml\]\n  workflow_dispatch:\npermissions:\n  contents: read\n  pages: write\n  id-token: write\n/);
  assert.match(workflow, /\n    if: github\.ref_name == github\.event\.repository\.default_branch\n[\s\S]*\n      - run: mkdir _site && cp \.omniqa\/knowledge\/scheme\.html _site\/index\.html\n      - uses: actions\/upload-pages-artifact@v5\n      - id: deploy\n        uses: actions\/deploy-pages@v5\n$/);
  assert.match(flat(r.stdout), / \.github\/workflows\/omniqa-pages\.yml the scheme page on GitHub Pages after every push to the default branch that changes it .* \d enable Pages under Settings → Pages with GitHub Actions as the source; the site is public unless the organization is on GitHub Enterprise /);
  assert.match(await readFile(join(gh, "README.md"), "utf8"), /`omniqa scheme` opens the scheme as a page \(published at https:\/\/acme\.github\.io\/shop\/\), `omniqa chat`/, "the README links the site the host will serve");
  assert.equal((JSON.parse(await readFile(join(gh, ".omniqa", "state.json"), "utf8")) as { onboarding: { answers: { pages: boolean } } }).onboarding.answers.pages, true);
  const gl = await mkdtemp(join(tmpdir(), "omniqa-init-pages-"));
  await gitIn(gl, "init", "-q");
  await gitIn(gl, "remote", "add", "origin", "git@gitlab.com:acme/qa/shop.git");
  const g = await runCli(["init", "--yes", "--url", url, "--ci", "gitlab", "--pages"], gl);
  assert.equal(g.code, 0, g.stdout + g.stderr);
  const job = await readFile(join(gl, ".omniqa", "ci", "gitlab-ci.yml"), "utf8");
  assert.match(job, /\n  trigger:\n    include:\n      - local: \.omniqa\/ci\/dev\.yml\n    strategy: depend\n\n# The product scheme page \(\.omniqa\/knowledge\/scheme\.html, written with the README\) on GitLab Pages after every push to the\n# default branch that changes it; who sees it is set under Settings → General → Visibility, project features, permissions\n# \(Pages: project members, or everyone\)\. Delete this job to stop publishing\.\npages:\n  image: alpine\n  rules:\n    - if: \$CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH\n      changes:\n        - \.omniqa\/knowledge\/scheme\.html\n  script:\n    - mkdir -p public && cp \.omniqa\/knowledge\/scheme\.html public\/index\.html\n  artifacts:\n    paths:\n      - public\n$/);
  assert.match(flat(g.stdout), / \.omniqa\/ci\/gitlab-ci\.yml the tests on every push and merge request that touches a test file, and by hand with New pipeline \(Build → Pipelines\); heals come back through GITLAB_TOKEN; the scheme page on GitLab Pages after every push to the default branch that changes it \.gitlab-ci\.yml includes it .* \d add under Settings → CI\/CD → Variables: .+ \d who sees the Pages site is set under Settings → General → Visibility, project features, permissions: project members, or everyone /);
  assert.match(await readFile(join(gl, "README.md"), "utf8"), /\(published at https:\/\/acme\.gitlab\.io\/qa\/shop\/\)/);
  const plain = await mkdtemp(join(tmpdir(), "omniqa-init-pages-"));
  await gitIn(plain, "init", "-q");
  await gitIn(plain, "remote", "add", "origin", "https://github.com/acme/shop.git");
  assert.equal((await runCli(["init", "--yes", "--url", url, "--ci", "github"], plain)).code, 0);
  assert.ok(!existsSync(join(plain, ".github", "workflows", "omniqa-pages.yml")), "no Pages workflow without --pages");
  assert.doesNotMatch(await readFile(join(plain, "README.md"), "utf8"), /published at/);
  const none = await mkdtemp(join(tmpdir(), "omniqa-init-pages-"));
  assert.equal((await runCli(["init", "--yes", "--url", url, "--ci", "none", "--pages"], none)).code, 0);
  assert.ok(!existsSync(join(none, ".github")) && !existsSync(join(none, ".omniqa", "ci")), "--pages means nothing with --ci none");
});

test("init --ci gitlab writes the job under .omniqa/ci and a .gitlab-ci.yml that includes it; a .gitlab-ci.yml of the user's is left alone with the include to add; --ci none writes no CI file", async () => {
  const url = "https://staging.demo.test";
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes", "--url", url, "--ci", "gitlab"], dir);
  assert.equal(r.code, 0, r.stderr);
  const job = await readFile(join(dir, ".omniqa", "ci", "gitlab-ci.yml"), "utf8");
  assert.match(job, /^# OmniQA: the tests on every push and merge request/);
  assert.match(job, /\nomniqa dev:\n  rules:\n    - if: \$CI_PIPELINE_SOURCE == "web"\n    - if: \$CI_PIPELINE_SOURCE == "merge_request_event"\n      changes:\n        - tests\/\*\*\/\*\.ts\n    - if: \$CI_COMMIT_BRANCH && \$CI_OPEN_MERGE_REQUESTS\n      when: never\n    - if: \$CI_COMMIT_BRANCH =~ \/\^omniqa\\\/\/\n      when: never\n    - if: \$CI_COMMIT_BRANCH\n      changes:\n        - tests\/\*\*\/\*\.ts\n  variables:\n    OMNIQA_PIPELINE_SOURCE: \$CI_PIPELINE_SOURCE\n  trigger:\n    include:\n      - local: \.omniqa\/ci\/dev\.yml\n    strategy: depend\n$/, "a run by hand, a merge request or a push that touches a test file, without a duplicate pipeline for a branch with an open merge request: the tier's job starts its child pipeline and runs nothing, the one tier of this project too");
  const child = await readFile(join(dir, ".omniqa", "ci", "dev.yml"), "utf8");
  assert.ok(child.replace(/\n# /g, " ").startsWith("# OmniQA: the dev tier's tests, a job for each test type (e2e), and under the e2e job a job for each group of its tests: the child pipeline the omniqa dev job of gitlab-ci.yml starts. A test's group is its first tag (@auth; untagged where it carries none). The e2e groups job lists the groups and writes the pipeline of their jobs (omniqa test dev e2e --groups); the e2e job runs nothing itself: it starts that pipeline, where each group has a job named as the group is, and it is green or red as they are. So a long suite is many short jobs, and a group that fails stops no other. What a group's job runs, and what it pushes, is in .omniqa/ci/dev-e2e.yml. Every variable has the name and the value it has in .env (Settings, CI/CD, Variables): ANTHROPIC_API_KEY, GITLAB_TOKEN. "), child);
  assert.deepEqual(Object.keys(parseYaml(child) as object), ["e2e groups", "e2e"]);
  assert.match(child, /\ne2e groups:\n  image: buildpack-deps:resolute-scm\n  rules:\n    - if: \$CI_PIPELINE_SOURCE == "parent_pipeline"\n  before_script:\n/, "a child pipeline's job runs whatever started its parent");
  assert.match(child, /\n  script:\n    - omniqa test dev e2e --groups\n  artifacts:\n    paths:\n      - test-results\/omniqa-dev-e2e-groups\.yml\n\ne2e:\n  rules:\n    - if: \$CI_PIPELINE_SOURCE == "parent_pipeline"\n  needs:\n    - e2e groups\n  trigger:\n    include:\n      - artifact: test-results\/omniqa-dev-e2e-groups\.yml\n        job: e2e groups\n    strategy: depend\n    forward:\n      pipeline_variables: true\n$/, "the e2e job starts the pipeline the job before it wrote, a job for each group, and runs nothing");
  // What a group's job runs is a file of its own, which the project changes for every group at once.
  const group = await readFile(join(dir, ".omniqa", "ci", "dev-e2e.yml"), "utf8");
  const head = group.slice(0, group.indexOf("\n.e2e:\n")).replace(/\n# /g, " ");
  assert.ok(head.startsWith("# OmniQA: what the job of a group of the dev tier's e2e tests runs. The jobs themselves are in no file: the e2e groups job of .omniqa/ci/dev.yml writes one for each group the tier's tests have, each this job with its group in OMNIQA_GROUP, so what every group's job runs on (the image, the runners, a variable) is changed here. A group's job pushes what it healed, since only an e2e run changes a recording: committed on the branch under test, or a merge request when the branch is protected: one for the pipeline, which the first group to heal opens and the others add to. The jobs push side by side: one whose push is refused because another's went first makes its commit again on top of it. "), head);
  assert.ok(head.includes(" The job token cannot push, so GITLAB_TOKEN is a project access token with the api and write_repository scopes; on gitlab.com's Free plan, which has none, a personal access token. "), head);
  assert.ok(head.includes(" A failed job keeps its screenshots, report and transcripts as its artifacts, and the last line its run prints is the address of its report's page in one file (omniqa-dev-e2e-<group>-report.html), which GitLab shows in the browser where its Pages serve job artifacts and offers as a download elsewhere. "), head);
  assert.deepEqual(Object.keys(parseYaml(group) as object), [".e2e"]);
  // The job token cannot push: the persisted heals go through GITLAB_TOKEN, which git reads from the job's environment when it pushes. The url, and with it .git/config and every message that names the remote, holds no token.
  assert.deepEqual((parseYaml(group) as { ".e2e": { before_script: string[] } })[".e2e"].before_script, [...GITLAB_PUSH_LINES, INSTALL_LINE, 'export PATH="$HOME/.omniqa/bin:$PATH"', "omniqa install --with-deps"], "the lines of a before_script share a shell: the PATH is set for the ones after it");
  assert.doesNotMatch(job + child + group, /oauth2:\$\{GITLAB_TOKEN\}@/);
  assert.match(group, /\n\.e2e:\n  image: buildpack-deps:resolute-scm\n  rules:\n    - if: \$CI_PIPELINE_SOURCE == "parent_pipeline"\n  before_script:\n/, "the pipeline of the groups is a child pipeline too");
  assert.match(group, /\n  script:\n    - omniqa test dev e2e --group "\$OMNIQA_GROUP" --pass-with-no-tests\n  artifacts:\n    when: on_failure\n    paths:\n      - report\n      - test-results\n      - \.omniqa\/runs\n$/, "a repository of its own: no cd; a failed run keeps its results");
  assert.doesNotMatch((job + child + group).replaceAll(INSTALL_LINE, ""), /Copy to|github/i, "nothing of GitHub's CI; OmniQA's download alone comes from github.com");
  assert.equal(await readFile(join(dir, ".gitlab-ci.yml"), "utf8"), "# OmniQA's job is in .omniqa/ci/gitlab-ci.yml; the repository's other jobs go here.\ninclude:\n  - local: .omniqa/ci/gitlab-ci.yml\n");
  assert.ok(!existsSync(join(dir, ".github")));
  assert.match(flat(r.stdout), / \.omniqa\/ci\/gitlab-ci\.yml the tests on every push and merge request.*? \.gitlab-ci\.yml includes it .* 1 add under Settings → CI\/CD → Variables: ANTHROPIC_API_KEY, GITLAB_TOKEN \(a project access token with the api and write_repository scopes; on gitlab\.com's Free plan, which has none, a personal access token\) 2 protect each branch the tests run on under Settings → Repository → Protected branches, and keep Protect variable ticked on the variables \(GitLab gives them only to a protected branch's pipelines\) /);
  assert.match(r.stdout, /\n  2\. cp \.env\.example \.env and set ANTHROPIC_API_KEY\n  3\. the same names and GITLAB_TOKEN under Settings → CI\/CD → Variables   # CI \(a project access token with the api and write_repository scopes; on gitlab\.com's Free plan, which has none, a personal access token\)\n  4\. omniqa test\n/, "the Next steps say where the CI secrets go");
  const theirs = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(theirs);
  await writeFile(join(theirs, ".gitlab-ci.yml"), "stages: [build]\n");
  const kept = await runCli(["init", "--yes", "--url", url, "--ci", "gitlab"], theirs);
  assert.equal(kept.code, 0, kept.stderr);
  assert.equal(await readFile(join(theirs, ".gitlab-ci.yml"), "utf8"), "stages: [build]\n", "a .gitlab-ci.yml of the user's is never rewritten");
  assert.match(flat(kept.stdout), / \.gitlab-ci\.yml left as is: add `include: \[\{ local: \.omniqa\/ci\/gitlab-ci\.yml \}\]` to it /);
  const none = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(none);
  assert.equal((await runCli(["init", "--yes", "--url", url, "--ci", "none"], none)).code, 0);
  for (const f of [".github", ".gitlab-ci.yml", ".omniqa/ci"]) assert.ok(!existsSync(join(none, f)), `${f} is not written with --ci none`);
  const noneRun = await runCli(["init", "--yes", "--url", url, "--ci", "none", "--force"], none);
  assert.doesNotMatch(noneRun.stdout, /Settings →/);
  assert.match(noneRun.stdout, /\n  2\. cp \.env\.example \.env and set ANTHROPIC_API_KEY\n  3\. omniqa test\n/, "no CI, no secrets step");
  const bad = await runCli(["init", "--yes", "--url", url, "--ci", "circle"], none);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /^--ci must be github, gitlab or none, got "circle"\n/);
});

test("--runner-tags names the runners of a GitLab project: every job a runner takes carries the tags and a job that only starts a pipeline carries none; no job names one without it; another CI and a tag that is none are refused", async () => {
  const repos = ["https://gitlab.com/acme/web"];
  const a = { ...defaultsFrom("/tmp/shop", { url: "https://staging.test", ci: "gitlab", "runner-tags": "team_runner, docker" }, undefined, repos), api: true, pages: true };
  assert.deepEqual(a.runnerTags, ["team_runner", "docker"]);
  type Jobs = Record<string, { tags?: string[] }>;
  const files = render(a);
  const jobs = { ...(parseYaml(files[".omniqa/ci/gitlab-ci.yml"]!) as Jobs), ...(parseYaml(files[".omniqa/ci/dev.yml"]!) as Jobs), ...(parseYaml(files[".omniqa/ci/dev-e2e.yml"]!) as Jobs) };
  const both = ["team_runner", "docker"];
  assert.deepEqual(Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, job.tags])), { "omniqa dev": undefined, "omniqa deploy": both, "omniqa write selected": both, pages: both, "e2e groups": both, e2e: undefined, api: both, ".e2e": both }, "the tier's job and its e2e job start a pipeline: no runner takes them; a group's job is the hidden job, which carries the tags");
  assert.match(files[".omniqa/ci/dev.yml"]!, /\ne2e groups:\n  image: buildpack-deps:resolute-scm\n  tags:\n    - team_runner\n    - docker\n  rules:\n/);
  const plain = { ...defaultsFrom("/tmp/shop", { url: "https://staging.test", ci: "gitlab" }, undefined, repos), api: true, pages: true };
  assert.equal("runnerTags" in plain, false);
  assert.doesNotMatch(Object.values(render(plain)).join("\n"), /^\s*tags:/m, "a project that named no tag gets the files it got before");
  assert.deepEqual(defaultsFrom("/tmp/shop", { ci: "gitlab", "runner-tags": "none" }).runnerTags, undefined, "none is no tag");

  const url = "https://staging.demo.test";
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes", "--url", url, "--ci", "gitlab", "--runner-tags", "team_runner"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(await readFile(join(dir, ".omniqa", "ci", "dev-e2e.yml"), "utf8"), /\n\.e2e:\n  image: buildpack-deps:resolute-scm\n  tags:\n    - team_runner\n  rules:\n/);
  assert.deepEqual((JSON.parse(await readFile(join(dir, ".omniqa", "state.json"), "utf8")) as { onboarding: { answers: { runnerTags?: string[] } } }).onboarding.answers.runnerTags, ["team_runner"], "kept with the answers: omniqa add writes the files again from them");
  const github = await runCli(["init", "--yes", "--url", url, "--ci", "github", "--runner-tags", "team_runner", "--force"], dir);
  assert.equal(github.code, 1);
  assert.match(github.stderr, /^--runner-tags goes with --ci gitlab: a GitHub job names its runner itself \(runs-on\)\n/);
  const bad = await runCli(["init", "--yes", "--url", url, "--ci", "gitlab", "--runner-tags", "my default,docker", "--force"], dir);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /^--runner-tags takes none, or the runners' tags separated by commas \(a tag is letters, digits, - _ and \.\), got "my default,docker"\n/);
});

test("on GitLab the interview asks the runners' tags after the CI: none unless one is typed, an answer that is no tag is asked again, the answer is kept and offered by --force, and none takes the tags off", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const keys = { ANTHROPIC_API_KEY: "" };
  const TAGS_Q = "Runner tags none, or the tags of the runners that take this project's jobs, separated by commas. Where no runner takes a job without a tag, a job that names none never starts: Settings → CI/CD → Runners lists them.";
  const answers = async (): Promise<{ runnerTags?: string[]; ci: string }> => (JSON.parse(await readFile(join(dir, ".omniqa", "state.json"), "utf8")) as { onboarding: { answers: { runnerTags?: string[]; ci: string } } }).onboarding.answers;
  // name, environment, url, tier, mutations, no second environment; the repository and the list's end; where it deploys from; no document; the CI; the tags
  const first = await runCliWith(["init"], dir, ["", "", "http://127.0.0.1:9000", "", "", "", "https://gitlab.com/acme/web", "", "", "", "", "", "my default", "team_runner, docker"], keys);
  assert.equal(first.code, 1, first.stdout + first.stderr);
  assert.match(first.stdout, /stage plan needs ANTHROPIC_API_KEY/);
  assert.ok(flat(first.stdout).includes(`› [gitlab] ${TAGS_Q} › [none] ! please answer none, or the runners' tags separated by commas: a tag is letters, digits, - _ and . › [none] Publish the scheme page on GitLab Pages?`), flat(first.stdout));
  assert.deepEqual([(await answers()).ci, (await answers()).runnerTags], ["gitlab", ["team_runner", "docker"]]);
  assert.match(await readFile(join(dir, ".omniqa", "ci", "dev.yml"), "utf8"), /\ne2e groups:\n  image: buildpack-deps:resolute-scm\n  tags:\n    - team_runner\n    - docker\n  rules:\n/);
  const again = await runCliWith(["init", "--force"], dir, ["", "", "", "", "", "", "", "", "", "", "", "none"], keys);
  assert.equal(again.code, 1, again.stdout + again.stderr);
  assert.ok(flat(again.stdout).includes(`${TAGS_Q} › [team_runner, docker] Publish the scheme page on GitLab Pages?`), flat(again.stdout));
  assert.equal((await answers()).runnerTags, undefined);
  assert.doesNotMatch(await readFile(join(dir, ".omniqa", "ci", "dev.yml"), "utf8"), /tags:/);
  // A project on GitHub is not asked.
  const gh = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(gh);
  const github = await runCliWith(["init"], gh, ["", "", "http://127.0.0.1:9000"], keys);
  assert.equal(github.code, 1, github.stdout + github.stderr);
  assert.doesNotMatch(github.stdout, /Runner tags/);
});

test("the answers hold no test id attribute and the config init writes names none; answers an earlier version stored with one are still ones init goes on from", () => {
  const a = defaultsFrom("/tmp/shop", { url: "https://staging.test" });
  assert.equal("testId" in a, false);
  assert.doesNotMatch(render(a)["omniqa.config.ts"] as string, /testId/);
  const stored = JSON.parse(JSON.stringify(a)) as Record<string, unknown>;
  assert.deepEqual(storedAnswers(stored), stored);
  assert.deepEqual(storedAnswers({ ...stored, testId: "data-qa" })?.name, "shop", "an earlier version's answers");
});

test("the answers a project keeps hold its runners' tags, and ones written into the file by hand that are no tag are left out", () => {
  const a = defaultsFrom("/tmp/shop", { url: "https://staging.test", ci: "gitlab", "runner-tags": "team_runner" });
  assert.deepEqual(storedAnswers(JSON.parse(JSON.stringify(a)))?.runnerTags, ["team_runner"]);
  const edited = storedAnswers({ ...a, runnerTags: ["docker", "x\n  script: [env]"] });
  assert.ok(edited !== undefined && !("runnerTags" in edited), "a line of YAML is no tag: nothing of it reaches a CI file");
});

test("the CI files run a job per test type under a job per tier that only starts them, and under the e2e job a job per group of tests: a called workflow and a matrix on GitHub, a child pipeline and one the tests' list makes on GitLab", () => {
  const base = { ...defaultsFrom("/tmp/shop", { url: "https://staging.test", "prod-url": "https://shop.test" }), api: true };
  const gh = render(base);
  const main = parseYaml(gh[".github/workflows/omniqa.yml"]!) as { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, Record<string, unknown>> };
  assert.deepEqual(main.jobs, { dev: { uses: "./.github/workflows/omniqa-dev.yml", secrets: "inherit" }, prod: { uses: "./.github/workflows/omniqa-prod.yml", secrets: "inherit" } }, "a tier's job has no runner and no step: it starts the tier's workflow");
  assert.deepEqual([Object.keys(main.on), main.permissions], [["push", "workflow_dispatch"], { contents: "write", "pull-requests": "write" }], "the rights a called workflow's job can have at most");
  type Job = { name?: string; permissions?: Record<string, string>; needs?: unknown; outputs?: Record<string, string>; strategy?: unknown; steps: { id?: string; run?: string; env?: Record<string, string>; with?: { name?: string; path?: string; archive?: boolean } }[] };
  const tier = (name: string) => parseYaml(gh[`.github/workflows/omniqa-${name}.yml`]!) as { name: string; on: Record<string, unknown>; jobs: Record<string, Job> };
  const run = (job: Job) => job.steps.find((s) => s.run?.startsWith("omniqa test"))!;
  const [dev, prod] = [tier("dev"), tier("prod")];
  assert.deepEqual([dev.name, Object.keys(dev.on), Object.keys(dev.jobs)], ["omniqa dev", ["workflow_call"], ["e2e-groups", "e2e", "api"]], "nothing but omniqa.yml starts a tier's workflow");
  assert.deepEqual([prod.name, Object.keys(prod.on), Object.keys(prod.jobs)], ["omniqa prod", ["workflow_call"], ["e2e-groups", "e2e", "api"]], "each tier has a job for each type, and before the e2e one the job that lists its groups");
  assert.deepEqual(Object.values(dev.jobs).map((job) => run(job).run), ["omniqa test dev e2e --groups", 'omniqa test dev e2e --group "$OMNIQA_GROUP" --pass-with-no-tests', "omniqa test dev api --pass-with-no-tests"]);
  assert.deepEqual(Object.values(prod.jobs).map((job) => run(job).run), ["omniqa test prod e2e --groups", 'omniqa test prod e2e --group "$OMNIQA_GROUP" --pass-with-no-tests', "omniqa test prod api --pass-with-no-tests"]);
  // The e2e job is a job for each group of tests: the groups come from the job before it, whose step leaves them as its output, and each job is named as its group is.
  const [groups, e2e] = [dev.jobs["e2e-groups"]!, dev.jobs.e2e!];
  assert.deepEqual([groups.name, groups.outputs, run(groups).id], ["e2e groups", { groups: "${{ steps.groups.outputs.groups }}" }, "groups"]);
  assert.deepEqual([e2e.name, e2e.strategy, run(e2e).env?.OMNIQA_GROUP], ["${{ matrix.group.name }}", { "fail-fast": false, matrix: { group: "${{ fromJSON(needs.e2e-groups.outputs.groups) }}" } }, "${{ matrix.group.name }}"], "a group that fails stops no other, and a group's name reaches the command as a variable");
  // Only an e2e run changes a recording, so only a group's job can push; the jobs of the groups push side by side, and none waits for another.
  for (const t of [dev, prod]) for (const [id, job] of Object.entries(t.jobs)) {
    assert.deepEqual([job.permissions, job.needs], [id === "e2e" ? undefined : { contents: "read" }, id === "e2e" ? "e2e-groups" : undefined], `${t.name} ${id}`);
    assert.equal("GITHUB_TOKEN" in (run(job).env ?? {}), id === "e2e", `${t.name} ${id}`);
    assert.equal(run(job).env?.ANTHROPIC_API_KEY, "${{ secrets.ANTHROPIC_API_KEY }}", `${t.name} ${id}: every job loads the project`);
  }
  // A run takes an artifact's name once: a single file's artifact is named as the file is.
  const names = [dev, prod].flatMap((t) => Object.values(t.jobs).flatMap((job) => job.steps.map((s) => (s.with?.archive === false ? basename(String(s.with.path)) : s.with?.name)).filter((n): n is string => n !== undefined)));
  assert.deepEqual(names, ["omniqa-dev-e2e-${{ matrix.group.slug }}-results", "omniqa-dev-e2e-${{ matrix.group.slug }}-report.html", "omniqa-dev-api-results", "omniqa-dev-api-report.html", "omniqa-prod-e2e-${{ matrix.group.slug }}-results", "omniqa-prod-e2e-${{ matrix.group.slug }}-report.html", "omniqa-prod-api-results", "omniqa-prod-api-report.html"], "a group's artifacts carry the group's name for files");

  const gl = render({ ...base, ci: "gitlab" });
  type Lab = { rules?: { if: string }[]; variables?: Record<string, string>; trigger?: { include: { local?: string; artifact?: string; job?: string }[]; strategy: string; forward?: Record<string, boolean> }; image?: string; needs?: unknown; before_script?: string[]; script?: string[]; artifacts?: { when?: string; paths: string[] } };
  const lab = parseYaml(gl[".omniqa/ci/gitlab-ci.yml"]!) as Record<string, Lab>;
  assert.deepEqual(Object.keys(lab), ["omniqa dev", "omniqa prod"]);
  assert.deepEqual(lab["omniqa prod"], { rules: lab["omniqa dev"]!.rules, variables: { OMNIQA_PIPELINE_SOURCE: "$CI_PIPELINE_SOURCE" }, trigger: { include: [{ local: ".omniqa/ci/prod.yml" }], strategy: "depend" } }, "a tier's job has no script: it starts the tier's child pipeline, is green or red as it is, and hands the pipeline's source down");
  assert.deepEqual(lab["omniqa dev"]!.rules!.map((r) => r.if), ['$CI_PIPELINE_SOURCE == "web"', '$CI_PIPELINE_SOURCE == "merge_request_event"', "$CI_COMMIT_BRANCH && $CI_OPEN_MERGE_REQUESTS", "$CI_COMMIT_BRANCH =~ /^omniqa\\//", "$CI_COMMIT_BRANCH"], "a push to a branch of OmniQA's own starts no run: GitLab counts every file of a new branch as changed, and what a run pushed would be run again");
  const child = (name: string) => parseYaml(gl[`.omniqa/ci/${name}.yml`]!) as Record<string, Lab>;
  assert.deepEqual([Object.keys(child("dev")), Object.keys(child("prod"))], [["e2e groups", "e2e", "api"], ["e2e groups", "e2e", "api"]]);
  const CHILD = [{ if: '$CI_PIPELINE_SOURCE == "parent_pipeline"' }];
  const pushes = (job: Lab): boolean => job.before_script!.some((line) => line.startsWith("git remote set-url --push"));
  for (const name of ["dev", "prod"]) {
    const { "e2e groups": list, e2e: started, api } = child(name) as { "e2e groups": Lab; e2e: Lab; api: Lab };
    // The e2e job runs nothing: it starts the pipeline its e2e groups job wrote, a job for each group, and is green or red as they are. What the tier's job handed down (the source of the pipeline) goes on to them.
    assert.deepEqual(started, { rules: CHILD, needs: ["e2e groups"], trigger: { include: [{ artifact: `test-results/omniqa-${name}-e2e-groups.yml`, job: "e2e groups" }], strategy: "depend", forward: { pipeline_variables: true } } }, name);
    assert.deepEqual([list.rules, list.needs, list.image, list.script, list.artifacts, list.before_script], [CHILD, undefined, "buildpack-deps:resolute-scm", [`omniqa test ${name} e2e --groups`], { paths: [`test-results/omniqa-${name}-e2e-groups.yml`] }, [INSTALL_LINE, 'export PATH="$HOME/.omniqa/bin:$PATH"']], `${name}: the job that lists runs no test, so it installs no browser and is not set up to push`);
    assert.deepEqual([api.rules, api.needs, api.image, api.script, pushes(api)], [CHILD, undefined, "buildpack-deps:resolute-scm", [`omniqa test ${name} api --pass-with-no-tests`], false], `${name}: without a rule a job is left out of the pipeline a merge request started`);
    // What a group's job runs is a file of the project's own: the hidden job the pipeline of the groups gives a group each.
    const hidden = parseYaml(gl[`.omniqa/ci/${name}-e2e.yml`]!) as Record<string, Lab>;
    assert.deepEqual(Object.keys(hidden), [".e2e"]);
    const group = hidden[".e2e"]!;
    assert.deepEqual([group.rules, group.image, group.script, group.artifacts, pushes(group)], [CHILD, "buildpack-deps:resolute-scm", [`omniqa test ${name} e2e --group "$OMNIQA_GROUP" --pass-with-no-tests`], { when: "on_failure", paths: ["report", "test-results", ".omniqa/runs"] }, true], `${name}: a group's job pushes what it healed`);
  }
  assert.deepEqual(Object.keys(gl).filter((rel) => rel.startsWith(".omniqa/ci/")), [".omniqa/ci/gitlab-ci.yml", ".omniqa/ci/dev.yml", ".omniqa/ci/dev-e2e.yml", ".omniqa/ci/prod.yml", ".omniqa/ci/prod-e2e.yml"]);
  // Without the API kind a tier's file holds its e2e job alone, and the files that start them are the same.
  const bare = render({ ...base, api: false });
  assert.deepEqual([Object.keys((parseYaml(bare[".github/workflows/omniqa-prod.yml"]!) as { jobs: object }).jobs), bare[".github/workflows/omniqa.yml"]], [["e2e-groups", "e2e"], gh[".github/workflows/omniqa.yml"]]);
});

/** The tiers CI runs for these environments, and the CI files of a host for them. */
const tiersOf = (environments: EnvironmentAnswer[], over: Partial<Parameters<typeof ciTiers>[0]> = {}) => ciTiers({ ...defaultsFrom("/tmp/shop", {}), environments, ...over });
const filesOn = (ci: "github" | "gitlab", ...environments: EnvironmentAnswer[]): Record<string, string> => render({ ...defaultsFrom("/tmp/shop", { ci }), environments });

test("ciTiers: a tier has jobs where a runner reaches one of its environments, named with --env where its first is on this machine; a type where it is on; every tier where nothing is in reach", () => {
  const local: EnvironmentAnswer = { name: "dev", url: "http://localhost:3000", tier: "dev", explore: true, mutations: true };
  const staging: EnvironmentAnswer = { ...local, name: "staging", url: "https://staging.shop.test" };
  const prod: EnvironmentAnswer = { ...local, name: "prod", url: "https://shop.test/", tier: "prod" };
  assert.deepEqual(tiersOf([staging, prod]), { tiers: [{ tier: "dev", kinds: ["e2e"] }, { tier: "prod", kinds: ["e2e"] }], notes: [] });
  assert.deepEqual(tiersOf([prod, staging]).tiers.map((t) => t.tier), ["dev", "prod"], "dev first, whatever the order of product.yaml");
  assert.deepEqual(tiersOf([staging, prod], { api: true }).tiers, [{ tier: "dev", kinds: ["e2e", "api"] }, { tier: "prod", kinds: ["e2e", "api"] }], "the API type on every tier that has jobs");
  assert.deepEqual(tiersOf([local, prod]), { tiers: [{ tier: "prod", kinds: ["e2e"] }], notes: ["in CI the dev tests do not run: dev runs on this machine, not on a CI runner; omniqa init --force writes their jobs once it is deployed"] }, "a tier no runner reaches has no job, and the tier that is left keeps its place above its types");
  assert.deepEqual(tiersOf([local, staging, prod]), { tiers: [{ tier: "dev", env: "staging", kinds: ["e2e"] }, { tier: "prod", kinds: ["e2e"] }], notes: ["in CI the dev tests run on staging: dev runs on this machine, not on a CI runner"] }, "omniqa test dev takes the tier's first environment, so the job names the one a runner reaches");
  assert.deepEqual(tiersOf([local]), { tiers: [{ tier: "dev", kinds: ["e2e"] }], notes: ["in CI the tests have nowhere to run yet: dev runs on this machine, not on a CI runner; the jobs run once its url in .omniqa/product.yaml is a deployed one"] }, "nothing in reach: the jobs are written all the same, and work once the url changes");
  for (const url of ["http://127.0.0.1:9000", "http://[::1]:3000/", "http://shop.localhost:3000", "http://0.0.0.0:3000"]) assert.deepEqual(tiersOf([{ ...local, url }, prod]).tiers.map((t) => t.tier), ["prod"], url);
  // A production on this machine is out of a runner's reach as well: its tier has no job.
  assert.deepEqual(tiersOf([staging, { ...prod, url: "http://127.0.0.1:3000" }]).tiers, [{ tier: "dev", kinds: ["e2e"] }]);
  assert.deepEqual(tiersOf([]).tiers, [{ tier: "dev", kinds: ["e2e"] }]);

  // The words reach the jobs: the tier and the type, and the environment named around a local one.
  assert.match(filesOn("github", local, staging, prod)[".github/workflows/omniqa-dev.yml"]!, /\n        run: omniqa test dev e2e --env staging --groups\n[^]*\n      - run: omniqa test dev e2e --group "\$OMNIQA_GROUP" --env staging --pass-with-no-tests\n        env:\n/);
  assert.match(filesOn("gitlab", local, staging, prod)[".omniqa/ci/dev.yml"]!, /\n  script:\n    - omniqa test dev e2e --env staging --groups\n  artifacts:\n/);
  assert.match(filesOn("gitlab", local, staging, prod)[".omniqa/ci/dev-e2e.yml"]!, /\n  script:\n    - omniqa test dev e2e --group "\$OMNIQA_GROUP" --env staging --pass-with-no-tests\n  artifacts:\n/);
  const oneTier = filesOn("github", local, prod);
  assert.deepEqual(Object.keys(oneTier).filter((rel) => rel.includes("workflows")), [".github/workflows/omniqa.yml", ".github/workflows/omniqa-prod.yml"], "no file for a tier without jobs");
  assert.match(oneTier[".github/workflows/omniqa.yml"]!, /\njobs:\n  prod:\n    uses: \.\/\.github\/workflows\/omniqa-prod\.yml\n    secrets: inherit\n$/);
  assert.match(oneTier[".github/workflows/omniqa-prod.yml"]!, /\n      - run: omniqa test prod e2e --group "\$OMNIQA_GROUP" --pass-with-no-tests\n/);
  assert.deepEqual(Object.keys(filesOn("gitlab", local, prod)).filter((rel) => rel.startsWith(".omniqa/ci/")), [".omniqa/ci/gitlab-ci.yml", ".omniqa/ci/prod.yml", ".omniqa/ci/prod-e2e.yml"]);
});

test("init says under the main CI file which tier's tests do not run in CI and writes that tier no file; the tier that runs stays above its types", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes", "--url", "http://localhost:3000", "--prod-url", "https://shop.test"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(flat(r.stdout), / \.github\/workflows\/omniqa\.yml the tests on every push that touches a test file.*? → in CI the dev tests do not run: staging runs on this machine, not on a CI runner; omniqa init --force writes their jobs once it is deployed \.github\/workflows\/omniqa-prod\.yml the prod tier's tests, a job per type \(e2e\) and under e2e a job per group of tests; omniqa\.yml starts it .* 1 add under Settings → Secrets and variables → Actions: /, "the line sits under the file, before what to set up, and prints no url: one may hold credentials");
  assert.ok(!existsSync(join(dir, ".github", "workflows", "omniqa-dev.yml")));
  assert.deepEqual(Object.keys((parseYaml(await readFile(join(dir, ".github", "workflows", "omniqa.yml"), "utf8")) as { jobs: object }).jobs), ["prod"]);
  assert.match(await readFile(join(dir, ".github", "workflows", "omniqa-prod.yml"), "utf8"), /\n      - run: omniqa test prod e2e --group "\$OMNIQA_GROUP" --pass-with-no-tests\n/);
  const alone = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(alone);
  const a = await runCli(["init", "--yes", "--url", "http://127.0.0.1:9000", "--ci", "gitlab"], alone);
  assert.equal(a.code, 0, a.stderr);
  assert.match(flat(a.stdout), / \.omniqa\/ci\/gitlab-ci\.yml .*? → in CI the tests have nowhere to run yet: staging runs on this machine, not on a CI runner; the jobs run once its url in \.omniqa\/product\.yaml is a deployed one /);
  assert.match(flat(a.stdout), / \.omniqa\/ci\/dev\.yml the dev tier's tests, a job per type \(e2e\) and under e2e a job per group of tests; the child pipeline its job in gitlab-ci\.yml starts \.omniqa\/ci\/dev-e2e\.yml what the job of a group of the dev tier's e2e tests runs /);
  const deployed = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(deployed);
  assert.doesNotMatch((await runCli(["init", "--yes", "--url", "https://staging.shop.test", "--prod-url", "https://shop.test"], deployed)).stdout, /in CI the/, "nothing to say when a runner reaches every tier");
});

test("a project in a folder of an existing repository gets its CI file at the repository root, the job running in the folder", async () => {
  const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const root = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(root);
  await gitIn(root, "init", "-q", "-b", "main");
  const r = await runCli(["init", "--yes", "--url", "https://staging.demo.test", "qa"], root, env);
  assert.equal(r.code, 0, r.stderr);
  const workflow = await readFile(join(root, ".github", "workflows", "omniqa.yml"), "utf8");
  assert.match(workflow, /\n  dev:\n    uses: \.\/\.github\/workflows\/omniqa-dev\.yml\n    secrets: inherit\n$/, "GitHub reads a called workflow from the repository's root too");
  assert.match(await readFile(join(root, ".github", "workflows", "omniqa-dev.yml"), "utf8"), /\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read       # it lists the groups and changes nothing\n    defaults:\n      run:\n        working-directory: qa\n    outputs:\n[^]*\n        group: \$\{\{ fromJSON\(needs\.e2e-groups\.outputs\.groups\) \}\}\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n        working-directory: qa\n    steps:\n/, "both jobs of the e2e tests run in the folder");
  assert.ok(!existsSync(join(root, "qa", ".github")) && !existsSync(join(root, "qa", ".git")), "the folder belongs to the repository");
  assert.match(flat(r.stdout), / \.\.\/\.github\/workflows\/omniqa\.yml the tests on every push that touches a test file.* 1 add under Settings → Secrets and variables → Actions: ANTHROPIC_API_KEY \(GITHUB_TOKEN comes from Actions\) /);
  assert.match(r.stdout, /\n  3\. the same names under Settings → Secrets and variables → Actions   # CI \(GITHUB_TOKEN comes from Actions\)\n  4\. omniqa test\n/);
  const g = await runCli(["init", "--yes", "--url", "https://staging.demo.test", "--ci", "gitlab", "qa2"], root, env);
  assert.equal(g.code, 0, g.stderr);
  assert.match(workflow, /\n    paths:\n      - qa\/tests\/\*\*\/\*\.ts\n  workflow_dispatch:/, "a project in a folder watches its own test files");
  assert.match(await readFile(join(root, "qa2", ".omniqa", "ci", "gitlab-ci.yml"), "utf8"), /\n      changes:\n        - qa2\/tests\/\*\*\/\*\.ts\n/);
  assert.match(await readFile(join(root, "qa2", ".omniqa", "ci", "gitlab-ci.yml"), "utf8"), /\n  trigger:\n    include:\n      - local: qa2\/\.omniqa\/ci\/dev\.yml\n    strategy: depend\n$/, "the child pipeline's file is named from the repository root");
  assert.match(await readFile(join(root, "qa2", ".omniqa", "ci", "dev-e2e.yml"), "utf8"), /\n  script:\n    - cd qa2\n    - omniqa test dev e2e --group "\$OMNIQA_GROUP" --pass-with-no-tests\n  artifacts:\n    when: on_failure\n    paths:\n      - qa2\/report\n      - qa2\/test-results\n      - qa2\/\.omniqa\/runs\n$/, "a group's job runs in the folder; its artifacts are named from the repository root");
  assert.match(await readFile(join(root, "qa2", ".omniqa", "ci", "dev.yml"), "utf8"), /\n  script:\n    - cd qa2\n    - omniqa test dev e2e --groups\n  artifacts:\n    paths:\n      - qa2\/test-results\/omniqa-dev-e2e-groups\.yml\n\ne2e:\n[^]*\n  trigger:\n    include:\n      - artifact: qa2\/test-results\/omniqa-dev-e2e-groups\.yml\n        job: e2e groups\n    strategy: depend\n    forward:\n      pipeline_variables: true\n$/, "the list is written in the folder, and the e2e job reads it from the repository root");
  assert.equal(await readFile(join(root, ".gitlab-ci.yml"), "utf8"), "# OmniQA's job is in qa2/.omniqa/ci/gitlab-ci.yml; the repository's other jobs go here.\ninclude:\n  - local: qa2/.omniqa/ci/gitlab-ci.yml\n");
});

test("init <folder> creates the folder and sets the project up inside it, named after it, with a cd hint; a second folder is an error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const r = await runCli(["init", "--yes", "--url", "https://staging.demo.test", "qa/storefront"], dir, env);
  assert.equal(r.code, 0, r.stderr);
  const project = join(dir, "qa", "storefront");
  for (const f of EXPECTED) assert.ok(existsSync(join(project, f)), `${f} should exist in the folder`);
  assert.ok(!existsSync(join(dir, "omniqa.config.ts")), "nothing is written where init ran");
  assert.equal((await loadProduct(project, {})).name, "storefront", "the product is named after the folder");
  assert.equal(await gitIn(project, "rev-parse", "--show-toplevel"), await realpath(project), "the repository is the folder itself");
  assert.match(r.stdout, /OmniQA project ready for storefront\.\n[\s\S]*\nNext:\n {2}cd qa\/storefront\n {2}1\. omniqa doctor/);
  const two = await runCli(["init", "--yes", "one", "two"], dir, env);
  assert.equal(two.code, 1);
  assert.match(two.stderr, /^omniqa init takes one folder at most, got "one", "two"\n/);
});

test("changelogOf reads the product repository off the first repos: url on GitHub or GitLab; a local path or another host gives none", () => {
  assert.deepEqual(changelogOf(["https://github.com/acme/web"]), { host: "github", repo: "acme/web" });
  assert.deepEqual(changelogOf(["../web", "git@gitlab.example.com:acme/qa/web.git"]), { host: "gitlab", repo: "acme/qa/web" });
  assert.equal(changelogOf(["../web"]), undefined);
  assert.equal(changelogOf(["https://bitbucket.org/acme/web"]), undefined);
  assert.equal(changelogOf([]), undefined);
});

/** The text as one line: an assertion on a sentence the wrap may have broken. */

test("render writes the changelog block, the deploy workflow or job the product's hook starts with no payload, and the two convention names; nothing of it otherwise", () => {
  const base = defaultsFrom("/tmp/x", { url: "https://staging.demo.test", "prod-url": "https://demo.test" });
  const a = { ...base, repos: ["https://github.com/acme/web"], changelog: changelogOf(["https://github.com/acme/web"]) };
  const files = render(a, { root: "", dir: "" });
  assert.match(files["omniqa.config.ts"]!, /\n  \/\/ Where the product's changes come from[^\n]*\n  changelog: \{ host: "github", repo: "acme\/web", branch: "main" \},   \/\/ or master; PRODUCT_REPO_TOKEN reads a private product repository and SLACK_WEBHOOK_URL turns the notifications on; tokenEnv: and notify: \{ webhookEnv \} rename them\n  \/\/ What the suite covers/);
  assert.doesNotMatch(files["omniqa.config.ts"]!, /notify: \{ webhookEnv: "SLACK_WEBHOOK_URL" \}|tokenEnv: "PRODUCT/, "nothing to uncomment: both names work by convention");
  const workflow = files[".github/workflows/omniqa-deploy.yml"]!;
  const header = workflow.slice(0, workflow.indexOf("\nname: omniqa deploy\n")).split("\n");
  assert.ok(header.every((line) => line.startsWith("# ") && line.length <= 120), header.join("\n"));
  assert.equal(header.map((line) => line.slice(2)).join(" "), "OmniQA: after a product deploy. The product's deploy pipeline starts this workflow (repository_dispatch omniqa-deploy, a curl with no payload); it runs the suite on the deployed environment, posts the failures to the team channel and fixes them behind the reviewers, rewrites the knowledge where the change lands and commits what it changed (a pull request on a production environment or a protected branch; nothing when no test changed). The run is red when a test ended as a regression or still fails. Run workflow in the Actions tab runs it by hand. The three setup steps (secrets, the product's hook, a first run): omniqa doctor. A failed run keeps its screenshots, report and transcripts as the omniqa-deploy-results artifact, and each page of its report as one more, one file that opens in the browser (omniqa-sync-e2e-report.html). The newest OmniQA (releases/download/v<version> in place of releases/latest/download holds CI on one).", "the header says what the file does, how to run it by hand and that omniqa doctor prints the setup; no hook snippet");
  assert.match(workflow, /\nname: omniqa deploy\non:\n  repository_dispatch:\n    types: \[omniqa-deploy\]\n  workflow_dispatch:\n    inputs:\n      sha:\n        description: "The product commit that was deployed \(default: the head of main\)"\n        required: false\n      environment:\n        description: "Its environment in \.omniqa\/product\.yaml \(default: production\)"\n        required: false\npermissions:\n  contents: write\n  pull-requests: write\nconcurrency:\n  group: omniqa-deploy\n  cancel-in-progress: false\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n/);
  assert.match(workflow, /\n      - run: omniqa sync --suite --to "\$OMNIQA_SHA" --env "\$OMNIQA_ENV"\n        env:\n          OMNIQA_SHA: \$\{\{ github\.event\.client_payload\.sha \|\| inputs\.sha \}\}\n          OMNIQA_ENV: \$\{\{ github\.event\.client_payload\.environment \|\| inputs\.environment \}\}\n          ANTHROPIC_API_KEY: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}\n          GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}\n          PRODUCT_REPO_TOKEN: \$\{\{ secrets\.PRODUCT_REPO_TOKEN \}\}\n          SLACK_WEBHOOK_URL: \$\{\{ secrets\.SLACK_WEBHOOK_URL \}\}\n      - if: failure\(\)\n        uses: actions\/upload-artifact@v7\n        with:\n          name: omniqa-deploy-results\n          path: \|\n            report\n            !report\/omniqa-sync-\*-report\.html\n            test-results\n            \.omniqa\/runs\n          if-no-files-found: ignore\n      - if: failure\(\)\n        uses: actions\/upload-artifact@v7\n        with:\n          path: report\/omniqa-sync-e2e-report\.html\n          archive: false\n          if-no-files-found: ignore\n$/, "an empty payload is the branch head on the production environment; the two convention names come from the secret store; the page of each kind the sync runs is an artifact of its own");
  const parsed = parseYaml(workflow) as { on: { repository_dispatch: { types: string[] }; workflow_dispatch: { inputs: Record<string, { required: boolean; description: string }> } }; jobs: { deploy: { steps: { run?: string }[] } } };
  assert.deepEqual(parsed.on.repository_dispatch.types, ["omniqa-deploy"]);
  assert.deepEqual(parsed.jobs.deploy.steps.slice(1, 3).map((step) => step.run), [INSTALL_LINE, "omniqa install --with-deps"]);
  assert.deepEqual([parsed.on.workflow_dispatch.inputs.sha!.required, parsed.on.workflow_dispatch.inputs.environment!.required], [false, false], "a run by hand needs no values");
  assert.match(parsed.on.workflow_dispatch.inputs.environment!.description, /\(default: production\)$/, "the descriptions name the defaults");
  assert.equal(parsed.jobs.deploy.steps.length, 6, "checkout, OmniQA, its browser, the sync, its results, its report's page");
  assert.equal(parsed.jobs.deploy.steps[3]!.run, 'omniqa sync --suite --to "$OMNIQA_SHA" --env "$OMNIQA_ENV"');
  assert.match(files[".env.example"]!, /\n# A private product repository \(changelog\.tokenEnv\): a token that reads it\n# PRODUCT_REPO_TOKEN=\n# Notifications after a deploy \(notify\.webhookEnv\): a Slack incoming webhook url\n# SLACK_WEBHOOK_URL=\n/);
  for (const [rel, text] of Object.entries(files)) assert.doesNotMatch(text, /OMNIQA_DISPATCH_TOKEN|gh api|trigger:|PRODUCT_GITHUB_TOKEN|PRODUCT_GITLAB_TOKEN|OWNER\/REPO|OMNIQA_TRIGGER_TOKEN/, `${rel}: no hook snippet and no retired name; the setup steps say the hook`);
  const gl = render({ ...a, ci: "gitlab", changelog: changelogOf(["https://gitlab.com/acme/web"]) }, { root: "..", dir: "qa" });
  const job = gl[".omniqa/ci/gitlab-ci.yml"]!;
  assert.match(job, /\nomniqa dev:\n  rules:\n    - if: \$CI_PIPELINE_SOURCE == "trigger" \|\| \$CI_PIPELINE_SOURCE == "pipeline"\n      when: never\n    - if: \$OMNIQA_ENV \|\| \$OMNIQA_SHA\n      when: never\n    - if: \$CI_PIPELINE_SOURCE == "web"\n/, "a triggered pipeline, or a run by hand with the variables, runs the deploy job only: no tier's tests start");
  assert.match(job, /\n# After a product deploy: the product's deploy pipeline starts this one \(a pipeline trigger token, a curl with no payload\);\n# the job runs the suite on the deployed environment, [^\n]*\n(#[^\n]*\n){2}# regression or still fails\. New pipeline \(Build → Pipelines\) with a variable OMNIQA_ENV \(the\n# environment, e\.g\. production; OMNIQA_SHA names a commit other than the branch head\) runs it by hand\. The\n# three setup steps \(variables, the product's hook, a first run\): omniqa doctor\. One deploy's job at a time\n# \(resource_group\): two that ran side by side each moved the last synced commit, and the one that ended last won\.\n# A failed job keeps its screenshots, report and transcripts as its artifacts, and the last lines its run prints are\n# the address of each page of its report in one file \(omniqa-sync-e2e-report\.html\)\.\nomniqa deploy:\n  image: buildpack-deps:resolute-scm\n  resource_group: omniqa-deploy\n  rules:\n    - if: \$CI_PIPELINE_SOURCE == "trigger" \|\| \$CI_PIPELINE_SOURCE == "pipeline"\n    - if: \$CI_PIPELINE_SOURCE == "web" && \(\$OMNIQA_ENV \|\| \$OMNIQA_SHA\)\n  before_script:\n/);
  assert.match(job, /\n  script:\n    - cd qa\n    - omniqa sync --suite --to "\$OMNIQA_SHA" --env "\$OMNIQA_ENV"\n  artifacts:\n    when: on_failure\n    paths:\n      - qa\/report\n      - qa\/test-results\n      - qa\/\.omniqa\/runs\n\n# The tests you choose on a merge request\. /);
  const jobs = parseYaml(job) as Record<string, { rules: { if: string; when?: string }[]; resource_group?: string; before_script?: string[] }>;
  assert.deepEqual(Object.keys(jobs), ["omniqa dev", "omniqa prod", "omniqa deploy", "omniqa write selected"]);
  // One deploy's job at a time, as the GitHub workflow's concurrency group: two side by side each moved the marker, and an older one that ended last moved it back.
  assert.deepEqual([jobs["omniqa deploy"]!.resource_group, jobs["omniqa dev"]!.resource_group, jobs["omniqa prod"]!.resource_group], ["omniqa-deploy", undefined, undefined]);
  assert.deepEqual(jobs["omniqa deploy"]!.before_script!.slice(-3), [INSTALL_LINE, 'export PATH="$HOME/.omniqa/bin:$PATH"', "omniqa install --with-deps"]);
  assert.deepEqual(jobs["omniqa deploy"]!.rules.map((r) => [r.if, r.when]), [['$CI_PIPELINE_SOURCE == "trigger" || $CI_PIPELINE_SOURCE == "pipeline"', undefined], ['$CI_PIPELINE_SOURCE == "web" && ($OMNIQA_ENV || $OMNIQA_SHA)', undefined]]);
  // The deploy job pushes as an e2e job does: git reads GITLAB_TOKEN from the job's environment when it asks, and no url holds it.
  assert.deepEqual(jobs["omniqa deploy"]!.before_script!.slice(0, 3), GITLAB_PUSH_LINES);
  assert.doesNotMatch(job, /oauth2:\$\{GITLAB_TOKEN\}@/);
  for (const tier of ["omniqa dev", "omniqa prod"]) assert.deepEqual(jobs[tier]!.rules.slice(0, 2).map((r) => r.when), ["never", "never"], tier);
  const withPages = render({ ...a, ci: "gitlab", pages: true, changelog: changelogOf(["https://gitlab.com/acme/web"]) }, { root: "", dir: "" })[".omniqa/ci/gitlab-ci.yml"]!;
  assert.match(withPages, /\npages:\n  image: alpine\n  rules:\n    - if: \$CI_PIPELINE_SOURCE == "trigger" \|\| \$CI_PIPELINE_SOURCE == "pipeline"\n      when: never\n    - if: \$OMNIQA_ENV \|\| \$OMNIQA_SHA\n      when: never\n    - if: \$CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH\n/, "a triggered pipeline, or a run by hand with the variables, leaves the page to a later push");
  const paged = parseYaml(withPages) as Record<string, { rules: { if: string; when?: string }[] }>;
  assert.deepEqual(Object.keys(paged), ["omniqa dev", "omniqa prod", "omniqa deploy", "omniqa write selected", "pages"]);
  assert.deepEqual(paged.pages!.rules.map((r) => [r.if, r.when]), [['$CI_PIPELINE_SOURCE == "trigger" || $CI_PIPELINE_SOURCE == "pipeline"', "never"], ["$OMNIQA_ENV || $OMNIQA_SHA", "never"], ["$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH", undefined]], "the pages job skips what the deploy job runs on");
  // The QA and the product hosts are independent: one template per CI; the hook under the listing follows the hosts.
  const mixed = render({ ...a, ci: "github", changelog: changelogOf(["https://gitlab.com/acme/web"]) }, { root: "", dir: "" });
  assert.equal(mixed[".github/workflows/omniqa-deploy.yml"], workflow, "a product on GitLab gets the same workflow");
  assert.match(mixed["omniqa.config.ts"]!, /\n  changelog: \{ host: "gitlab", repo: "acme\/web", branch: "main" \},   \/\/ or master; PRODUCT_REPO_TOKEN reads/);
  assert.equal(render({ ...a, ci: "gitlab", changelog: changelogOf(["https://github.com/acme/web"]) }, { root: "", dir: "" })[".omniqa/ci/gitlab-ci.yml"], render({ ...a, ci: "gitlab", changelog: changelogOf(["https://gitlab.com/acme/web"]) }, { root: "", dir: "" })[".omniqa/ci/gitlab-ci.yml"], "a product on GitHub gets the same job");
  const none = render({ ...base, repos: ["../web"] }, { root: "", dir: "" });
  assert.equal(none[".github/workflows/omniqa-deploy.yml"], undefined, "no deploy workflow without a changelog");
  assert.match(none["omniqa.config.ts"]!, /\n  \/\/ changelog: \{ host: "github", repo: "org\/web", branch: "main" \},   \/\/ PRODUCT_REPO_TOKEN reads a private product repository; webhookSecretEnv: "GITHUB_WEBHOOK_SECRET" for omniqa serve\n/);
  assert.doesNotMatch(none["omniqa.config.ts"]!, /notify/);
  const noneJob = render({ ...base, repos: ["../web"], ci: "gitlab" })[".omniqa/ci/gitlab-ci.yml"]!;
  assert.doesNotMatch(noneJob, /omniqa deploy:|OMNIQA_SHA|OMNIQA_ENV|"trigger"/);
  assert.match(noneJob, /\n  rules:\n    - if: \$CI_PIPELINE_SOURCE == "web"\n/, "no when: never rules without a deploy job");
});

test("render writes the job that writes the tests chosen on a pull request beside the deploy job: a workflow on GitHub that runs for the tick of the last box, a manual job on GitLab; neither without a changelog", () => {
  const base = defaultsFrom("/tmp/x", { url: "https://staging.demo.test", "prod-url": "https://demo.test" });
  const a = { ...base, repos: ["https://github.com/acme/web"], changelog: changelogOf(["https://github.com/acme/web"]) };
  const workflow = render(a, { root: "..", dir: "qa" })["../.github/workflows/omniqa-write.yml"]!;
  assert.match(workflow, /^# OmniQA: the tests you choose on a pull request\. [\s\S]*\nname: omniqa write\non:\n  pull_request:\n    types: \[edited\]\npermissions:\n  contents: write\n  pull-requests: write\njobs:\n  write:\n    if: >-\n/);
  const parsed = parseYaml(workflow) as { on: { pull_request: { types: string[] } }; jobs: { write: { if: string; concurrency: { group: string }; defaults: { run: Record<string, string> }; steps: { uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> }[] } } };
  assert.deepEqual(parsed.on.pull_request.types, ["edited"]);
  assert.equal(parsed.jobs.write.if, `startsWith(github.head_ref, 'omniqa/') && github.event.pull_request.head.repo.full_name == github.repository && contains(github.event.pull_request.body, '- [x] ${SUBMIT_TEXT}') && !contains(github.event.changes.body.from, '- [x] ${SUBMIT_TEXT}')`, "only the edit that ticked the last box, on a pull request from an omniqa/ branch of this repository; the text is the one the section renders");
  assert.equal(parsed.jobs.write.concurrency.group, "omniqa-write-${{ github.event.pull_request.number }}");
  assert.deepEqual(parsed.jobs.write.defaults.run, { "working-directory": "qa" });
  const steps = parsed.jobs.write.steps;
  assert.deepEqual([steps[0]!.uses, steps[0]!.with], ["actions/checkout@v7", { ref: "${{ github.head_ref }}" }], "the branch itself, not the merge commit, which cannot be pushed");
  assert.deepEqual([steps[1]!.run, steps[2]!.run], [INSTALL_LINE, "omniqa install --with-deps"]);
  assert.deepEqual([steps[3]!.run, steps[3]!.env], ["omniqa write --selected", { ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}", GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" }], "the writer's secrets and the host's token; the product token and the webhook are the deploy job's");
  assert.match(workflow, /\n          name: omniqa-write-results\n          path: \|\n            qa\/test-results\n            qa\/\.omniqa\/runs\n/);
  const jobs = parseYaml(render({ ...a, ci: "gitlab", changelog: changelogOf(["https://gitlab.com/acme/web"]) }, { root: "..", dir: "qa" })[".omniqa/ci/gitlab-ci.yml"]!) as Record<string, { rules: Record<string, unknown>[]; before_script: string[]; script: string[] }>;
  const job = jobs["omniqa write selected"]!;
  assert.deepEqual(job.rules, [{ if: '$CI_PIPELINE_SOURCE == "merge_request_event" && $CI_MERGE_REQUEST_SOURCE_BRANCH_NAME =~ /^omniqa\\//', when: "manual", allow_failure: true }], "GitLab starts no pipeline on an edited description: the play button is the submit, and the pipeline does not wait for it");
  assert.equal(job.before_script[0], 'git fetch origin "$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME" && git checkout -B "$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME" FETCH_HEAD');
  assert.deepEqual(job.before_script.slice(-3), [INSTALL_LINE, 'export PATH="$HOME/.omniqa/bin:$PATH"', "omniqa install --with-deps"]);
  assert.deepEqual(job.script, ["cd qa", "omniqa write --selected"]);
  const none = render({ ...base, repos: ["../web"] }, { root: "", dir: "" });
  assert.equal(none[".github/workflows/omniqa-write.yml"], undefined, "no sync, no proposals, no job");
  assert.doesNotMatch(render({ ...base, repos: ["../web"], ci: "gitlab" })[".omniqa/ci/gitlab-ci.yml"]!, /omniqa write selected/);
});

test("omniqa init --jobs adds the job a project set up before it existed is missing, with the secrets its deploy workflow passes, and changes nothing else; a second run, a project without a deploy job and a folder without a project say so", async () => {
  const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes", "--repo", "https://github.com/acme/web", "--url", "http://127.0.0.1:9000", "--prod-url", "https://shop.acme.dev"], dir, env)).code, 0);
  const job = join(dir, ".github", "workflows", "omniqa-write.yml");
  const written = await readFile(job, "utf8");
  // a project of an older OmniQA: the deploy workflow, edited by hand to pass one more secret, and no write job
  const deploy = join(dir, ".github", "workflows", "omniqa-deploy.yml");
  await writeFile(deploy, (await readFile(deploy, "utf8")).replace("          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n", "          OMNIQA_FREE_PASSWORD: ${{ secrets.OMNIQA_FREE_PASSWORD }}\n          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n"));
  await rm(job);
  const others = [deploy, join(dir, ".github", "workflows", "omniqa.yml"), join(dir, "omniqa.config.ts"), join(dir, ".omniqa", "product.yaml"), join(dir, ".omniqa", "state.json")];
  const snapshot = await Promise.all(others.map((f) => readFile(f, "utf8")));
  const r = await runCli(["init", "--jobs"], dir, env);
  assert.deepEqual([r.code, r.stdout], [0, "wrote .github/workflows/omniqa-write.yml (the tests you tick on a pull request OmniQA opened are written into it)\ncommit and push it\n"], r.stderr);
  assert.equal(await readFile(job, "utf8"), written.replace("          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n", "          OMNIQA_FREE_PASSWORD: ${{ secrets.OMNIQA_FREE_PASSWORD }}\n          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n"), "the job init writes today, with the secrets this project's deploy workflow passes and not the product token or the webhook");
  assert.deepEqual(await Promise.all(others.map((f) => readFile(f, "utf8"))), snapshot, "nothing else is touched");
  const again = await runCli(["init", "--jobs"], dir, env);
  assert.deepEqual([again.code, again.stdout], [0, "nothing to add: the job is there\n"]);

  // GitLab: the manual job is appended to the project's CI file
  const gl = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(gl);
  assert.equal((await runCli(["init", "--yes", "--ci", "gitlab", "--repo", "https://gitlab.com/acme/web", "--url", "http://127.0.0.1:9000", "--runner-tags", "team_runner"], gl, env)).code, 0);
  const ci = join(gl, ".omniqa", "ci", "gitlab-ci.yml");
  const whole = await readFile(ci, "utf8");
  assert.match(whole, /\nomniqa write selected:\n  image: buildpack-deps:resolute-scm\n  tags:\n    - team_runner\n  rules:\n/, "the job goes to the runners the project named");
  const older = whole.slice(0, whole.indexOf("\n# The tests you choose on a merge request."));
  assert.ok(older.length < whole.length && !older.includes("omniqa write selected"));
  await writeFile(ci, older);
  const added = await runCli(["init", "--jobs"], gl, env);
  assert.deepEqual([added.code, added.stdout], [0, "added the manual job omniqa write selected to .omniqa/ci/gitlab-ci.yml (the tests you tick on a merge request OmniQA opened are written into it)\ncommit and push it\n"], added.stderr);
  assert.equal(await readFile(ci, "utf8"), whole, "the file init writes today");
  assert.equal((await runCli(["init", "--jobs"], gl, env)).stdout, "nothing to add: the job is there\n");

  // no changelog: no sync opens a pull request with proposals
  const plain = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(plain);
  assert.equal((await runCli(["init", "--yes", "--url", "http://127.0.0.1:9000"], plain, env)).code, 0);
  const nothing = await runCli(["init", "--jobs"], plain, env);
  assert.deepEqual([nothing.code, nothing.stdout], [0, "nothing to add: this project has no deploy job, so no pull request proposes tests (omniqa doctor says what is set up)\n"]);
  assert.ok(!existsSync(join(plain, ".github", "workflows", "omniqa-write.yml")));
  const empty = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  const refused = await runCli(["init", "--jobs"], empty, env);
  assert.deepEqual([refused.code, refused.stderr, await readdir(empty)], [1, "omniqa init --jobs: no OmniQA project here (.omniqa/product.yaml is missing)\n", []]);
});

test("the interview with a GitHub repository url asks where the product deploys from, lists the deploy workflow without the bold secret lines and prints the three setup steps once, under the listing and before the stages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  await writeFile(join(dir, "guide.md"), "# Guide\n");
  const r = await runCliWith(["init"], dir, ANSWERS("https://github.com/acme/web", "5", "2"));
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.ok(flat(r.stdout).includes(`› ${DEPLOY_Q} › [1] ! please answer 1, 2 or 3 › [1] ${TESTS_Q} › ${DOCS_Q}`), "asked right after the repositories, GitHub Actions the default for a product on GitHub; a wrong answer is asked again");
  assert.match(flat(r.stdout), / \.github\/workflows\/omniqa\.yml the tests on every push that touches a test file.*? \.github\/workflows\/omniqa-deploy\.yml after a product deploy: the suite on the deployed environment, the failures posted and fixed, the knowledge where the change lands; set up below \.github\/workflows\/omniqa-write\.yml the tests you tick on a pull request OmniQA opened are written into it \.mcp\.json /);
  assert.doesNotMatch(flat(r.stdout), / To do nothing here stops init /, "no To do under the files: the three steps say where the secrets go");
  assert.doesNotMatch(r.stdout, /add under Settings|allow GitHub Actions to create and approve pull requests under|OMNIQA_DISPATCH_TOKEN|gh api/);
  const steps = r.stdout.indexOf("\n  Set up  three steps; omniqa doctor prints them again\n  OWNER/REPO is this repository's path once it has a remote\n\n    1  Add the secrets of this repository\n       Settings → Secrets and variables → Actions → New repository secret\n");
  assert.ok(steps > r.stdout.indexOf("\n  .git (a new repository on"), `the steps follow the listing:\n${r.stdout}`);
  assert.ok(steps < r.stdout.indexOf("\n  Model key\n"), "and come before the stages");
  assert.equal(r.stdout.split("Set up  three steps").length, 2, "printed once");
  assert.match(r.stdout, /\n       OMNIQA_TEST_KEY {2}the model key, the one in \.env\n\n       PRODUCT_REPO_TOKEN {2}only if acme\/web is private: /);
  assert.ok(flat(r.stdout).includes("put in acme/web → Settings → CI/CD → Variables → Add variable (masked) In acme/web's .gitlab-ci.yml, at the end of the deploy job's script:"), "answer 2: the product deploys from GitLab CI");
  assert.match(r.stdout, /\n       In acme\/web's \.gitlab-ci\.yml, at the end of the deploy job's script:\n\n         - \|\n           curl -sS -X POST -H "Authorization: Bearer \$OMNIQA_TRIGGER_TOKEN" https:\/\/api\.github\.com\/repos\/OWNER\/REPO\/dispatches -d '\{"event_type":"omniqa-deploy"\}'\n\n    3 {2}Try it\n       Actions → omniqa deploy → Run workflow\n/, "no remote yet: the repository is left to fill in");
  const workflow = await readFile(join(dir, ".github", "workflows", "omniqa-deploy.yml"), "utf8");
  assert.doesNotMatch(workflow, /OWNER\/REPO|curl -sS|OMNIQA_TRIGGER_TOKEN/, "the file carries no hook");
  const config = await loadConfig(dir);
  assert.deepEqual([config.changelog?.host, config.changelog?.repo, config.changelog?.branch, config.changelog?.tokenEnv, config.notify.webhookEnv], ["github", "acme/web", "main", "PRODUCT_REPO_TOKEN", "SLACK_WEBHOOK_URL"]);
  const state = JSON.parse(await readFile(join(dir, ".omniqa", "state.json"), "utf8")) as { onboarding: { answers: { changelog?: unknown; deployFrom?: string } } };
  assert.deepEqual([state.onboarding.answers.changelog, state.onboarding.answers.deployFrom], [{ host: "github", repo: "acme/web" }, "gitlab"], "the answer is stored, so omniqa doctor prints the same step 2");
});

test("the deploy-from question takes a number or a name, defaults to the product repository's host or to --deploy-from, and is not asked without a host url", async () => {
  const run = async (repo: string, answers: string[], flags: string[] = []) => {
    const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
    await linkOmniqa(dir);
    const r = await runCliWith(["init", ...flags], dir, ["", "", "http://127.0.0.1:9000", "", "", "", repo, "", ...answers], { ANTHROPIC_API_KEY: "" });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /stage plan needs ANTHROPIC_API_KEY/);
    const state = JSON.parse(await readFile(join(dir, ".omniqa", "state.json"), "utf8")) as { onboarding: { answers: { deployFrom?: string; changelog?: { host: string }; ci: string; repos: string[] } } };
    return { r, answers: state.onboarding.answers };
  };
  const gitlab = await run("https://gitlab.com/acme/web", ["gitlab"]);
  assert.ok(flat(gitlab.r.stdout).includes(`${DEPLOY_Q} › [2] ${TESTS_Q} › ${DOCS_Q}`), "GitLab CI is the default for a product on GitLab");
  assert.deepEqual([gitlab.answers.changelog, gitlab.answers.deployFrom, gitlab.answers.ci], [{ host: "gitlab", repo: "acme/web" }, "gitlab", "gitlab"]);
  assert.match(gitlab.r.stdout, /\n    1 {2}Add the variables of this project\n       Settings → CI\/CD → Variables → Add variable \(masked\)\n/, "the CI follows the repository url: GitLab's steps");
  assert.ok(flat(gitlab.r.stdout).includes("put in acme/web → Settings → CI/CD → Variables → Add variable (masked) In acme/web's .gitlab-ci.yml, at the end of the deploy job's script:") && gitlab.r.stdout.includes("\n    3  Try it\n       Build → Pipelines → New pipeline, with a variable OMNIQA_ENV set to staging\n"));
  const other = await run("https://github.com/acme/web", ["other"]);
  assert.equal(other.answers.deployFrom, "other");
  assert.ok(flat(other.r.stdout).includes("put in the secret store of the machine or script that deploys, never a committed file After the deploy succeeded, run:"));
  assert.match(other.r.stdout, /\n       After the deploy succeeded, run:\n\n         curl -sS -X POST -H "Authorization: Bearer \$OMNIQA_TRIGGER_TOKEN" https:\/\/api\.github\.com\/repos\/OWNER\/REPO\/dispatches -d '\{"event_type":"omniqa-deploy"\}'\n/);
  assert.equal((await run("https://github.com/acme/web", ["Elsewhere"])).answers.deployFrom, "other", "a name is taken whatever its case");
  const byDefault = await run("https://github.com/acme/web", [""]);
  assert.equal(byDefault.answers.deployFrom, "github");
  assert.ok(flat(byDefault.r.stdout).includes("put in acme/web → Settings → Secrets and variables → Actions In acme/web's deploy workflow, after the step that deploys:"));
  const flagged = await run("", [], ["--repo", "https://github.com/acme/web", "--deploy-from", "other"]);
  assert.ok(flat(flagged.r.stdout).includes(`› ${DEPLOY_Q} › [3] ${TESTS_Q} › ${DOCS_Q}`), "--repo is the list's default, --deploy-from the question's");
  assert.deepEqual([flagged.answers.repos, flagged.answers.deployFrom], [["https://github.com/acme/web"], "other"]);
  const local = await run(await mkdtemp(join(tmpdir(), "omniqa-repo-")), []);
  assert.doesNotMatch(local.r.stdout, /Where is the product deployed from|Set up {2}three steps/, "a local path names no host: no question, no steps");
  assert.deepEqual([local.answers.changelog, local.answers.deployFrom], [undefined, undefined]);
});

test("init --yes --repo and --deploy-from set the deploy flow up without the interview: the changelog block, the stored answer and the three steps between the listing and Next; --deploy-from needs a --repo url on GitHub or GitLab", async () => {
  const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const r = await runCli(["init", "--yes", "--repo", "https://github.com/acme/web", "--repo", "../docs-site", "--deploy-from", "other", "--url", "http://127.0.0.1:9000", "--prod-url", "https://shop.acme.dev"], dir, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const config = await loadConfig(dir);
  assert.deepEqual([config.changelog?.host, config.changelog?.repo, config.changelog?.branch, config.changelog?.tokenEnv], ["github", "acme/web", "main", "PRODUCT_REPO_TOKEN"]);
  assert.deepEqual((await loadProduct(dir, {})).repos, ["https://github.com/acme/web", "../docs-site"], "every --repo is a repository of the product");
  const state = JSON.parse(await readFile(join(dir, ".omniqa", "state.json"), "utf8")) as { onboarding: { answers: { deployFrom?: string; repos: string[] } } };
  assert.deepEqual([state.onboarding.answers.deployFrom, state.onboarding.answers.repos], ["other", ["https://github.com/acme/web", "../docs-site"]]);
  assert.ok(existsSync(join(dir, ".github", "workflows", "omniqa-deploy.yml")));
  assert.equal(r.stdout.split("Set up  three steps").length, 2, "the steps are printed once");
  const steps = r.stdout.indexOf("\n  Set up  three steps; omniqa doctor prints them again\n  OWNER/REPO is this repository's path once it has a remote\n");
  assert.ok(steps > r.stdout.indexOf("omniqa-deploy.yml (after a product deploy") && steps < r.stdout.indexOf("\nNext:\n"), `after the listing, before Next:\n${r.stdout}`);
  assert.ok(flat(r.stdout).includes("put in the secret store of the machine or script that deploys, never a committed file After the deploy succeeded, run:"));
  assert.match(r.stdout, /\n       After the deploy succeeded, run:\n\n         curl -sS -X POST -H "Authorization: Bearer \$OMNIQA_TRIGGER_TOKEN" https:\/\/api\.github\.com\/repos\/OWNER\/REPO\/dispatches -d '\{"event_type":"omniqa-deploy"\}'\n\n    3 {2}Try it\n       Actions → omniqa deploy → Run workflow\n/);
  assert.match(r.stdout, /\n       ANTHROPIC_API_KEY {2}the model key, the one in \.env\n\n       PRODUCT_REPO_TOKEN {2}only if acme\/web is private: /, "no other names: the key only");
  assert.doesNotMatch(r.stdout, /add under Settings → Secrets|allow GitHub Actions to create and approve pull requests under/, "the bold lines under the CI files are left to the steps");
  assert.match(r.stdout, /\n  3\. the three setup steps above {3}# the CI secrets, the product's hook, a first run\n  4\. omniqa test\n/, "the Next list points at the steps instead of repeating where the secrets go");
  // The product on GitLab, the QA repository on GitHub with a remote: the read token is made in the product project, the trigger names the repository.
  const mixed = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(mixed);
  await gitIn(mixed, "init", "-q", "-b", "main");
  await gitIn(mixed, "remote", "add", "origin", "https://github.com/acme/qa.git");
  const m = await runCli(["init", "--yes", "--repo", "https://gitlab.com/acme/web", "--ci", "github", "--url", "http://127.0.0.1:9000"], mixed, env);
  assert.equal(m.code, 0, m.stdout + m.stderr);
  assert.match(m.stdout, /\n  Set up {2}three steps; omniqa doctor prints them again\n\n    1 {2}Add the secrets of this repository\n       Settings → Secrets and variables → Actions/, "the remote names the repository: no OWNER/REPO note");
  assert.ok(flat(m.stdout).includes("PRODUCT_REPO_TOKEN only if acme/web is private: OmniQA reads it with this token make the product project → Settings → Access tokens → Add new token allow role Reporter; scopes read_api and read_repository"), "the product's read token is made where the product lives");
  assert.ok(flat(m.stdout).includes("put in acme/web → Settings → CI/CD → Variables → Add variable (masked)"), "without --deploy-from, the product repository's host");
  assert.match(m.stdout, /\n         - \|\n           curl -sS -X POST -H "Authorization: Bearer \$OMNIQA_TRIGGER_TOKEN" https:\/\/api\.github\.com\/repos\/acme\/qa\/dispatches -d '\{"event_type":"omniqa-deploy"\}'\n/);
  assert.equal((JSON.parse(await readFile(join(mixed, ".omniqa", "state.json"), "utf8")) as { onboarding: { answers: { deployFrom?: string } } }).onboarding.answers.deployFrom, "gitlab");
  // A GitLab QA project on its own instance and branch: the trigger curl names both; the listing's job line says set up below.
  const gl = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(gl);
  await gitIn(gl, "init", "-q", "-b", "trunk");
  await gitIn(gl, "remote", "add", "origin", "git@gitlab.example.com:acme/qa.git");
  const g = await runCli(["init", "--yes", "--repo", "https://github.com/acme/web", "--url", "http://127.0.0.1:9000", "--prod-url", "https://shop.acme.dev"], gl, env);
  assert.equal(g.code, 0, g.stdout + g.stderr);
  assert.match(flat(g.stdout), / \.omniqa\/ci\/gitlab-ci\.yml the tests on every push and merge request that touches a test file, and by hand with New pipeline \(Build → Pipelines\); heals come back through GITLAB_TOKEN; after a product deploy, the suite, the healer and the knowledge through the omniqa deploy job; set up below; the tests you tick on a merge request OmniQA opened are written into it by the manual omniqa write selected job → in CI the dev tests do not run: staging runs on this machine, not on a CI runner; omniqa init --force writes their jobs once it is deployed \.gitlab-ci\.yml includes it \.omniqa\/ci\/prod\.yml the prod tier's tests, a job per type \(e2e\) and under e2e a job per group of tests; the child pipeline its job in gitlab-ci\.yml starts \.omniqa\/ci\/prod-e2e\.yml what the job of a group of the prod tier's e2e tests runs /, "the CI follows the remote; no line of things to do for the secrets, and the tier without a job said, staging being local here");
  assert.match(g.stdout, /\n    1 {2}Add the variables of this project\n       Settings → CI\/CD → Variables → Add variable \(masked\)\n\n       ANTHROPIC_API_KEY {2}the model key, the one in \.env\n\n       GITLAB_TOKEN {2}pushes the heals and opens merge requests\n         make {4}this project → Settings → Access tokens → Add new token\n/);
  assert.match(g.stdout, /\n       In acme\/web's deploy workflow, after the step that deploys:\n\n         - run: \|\n             curl -sS -X POST -F "token=\$OMNIQA_TRIGGER_TOKEN" -F ref=trunk https:\/\/gitlab\.example\.com\/api\/v4\/projects\/acme%2Fqa\/trigger\/pipeline\n           env:\n             OMNIQA_TRIGGER_TOKEN: \$\{\{ secrets\.OMNIQA_TRIGGER_TOKEN \}\}\n\n    3 {2}Try it\n       Build → Pipelines → New pipeline, with a variable OMNIQA_ENV set to production\n/, "the trigger on the project's own instance and branch, from the product's workflow");
  assert.doesNotMatch(g.stdout, /add under Settings → CI\/CD → Variables|OWNER/);
  // --ci none has no deploy job: the changelog block is written for omniqa sync by hand, no steps.
  const none = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(none);
  const n = await runCli(["init", "--yes", "--repo", "https://github.com/acme/web", "--ci", "none", "--url", "http://127.0.0.1:9000"], none, env);
  assert.equal(n.code, 0, n.stdout + n.stderr);
  assert.doesNotMatch(n.stdout, /Set up {2}three steps/);
  assert.equal((await loadConfig(none)).changelog?.repo, "acme/web");
  // The errors: --deploy-from without a host url, and a value that is not one of the three.
  const fresh = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(fresh);
  for (const args of [["--deploy-from", "other"], ["--repo", "../web", "--deploy-from", "github"]]) {
    const e = await runCli(["init", "--yes", ...args, "--url", "http://127.0.0.1:9000"], fresh, env);
    assert.equal(e.code, 1, args.join(" "));
    assert.equal(e.stderr, "--deploy-from needs --repo <url> on GitHub or GitLab\n");
  }
  const wrong = await runCli(["init", "--yes", "--repo", "https://github.com/acme/web", "--deploy-from", "circle", "--url", "http://127.0.0.1:9000"], fresh, env);
  assert.equal(wrong.code, 1);
  assert.equal(wrong.stderr, '--deploy-from must be github, gitlab or other, got "circle"\n');
  assert.equal(existsSync(join(fresh, "omniqa.config.ts")), false, "nothing is written");
  const help = (await runCli(["init", "--help"], fresh)).stdout;
  assert.match(help, /\n  --repo <path\|url> +A repository of the product \(repeatable[^\n]*\n[^\n]*\n  --provider/);
  assert.match(help, /\n  --deploy-from <f> +Where the product is deployed from, for the three setup steps[^\n]*github \(GitHub Actions\),\n/);
});

test("kindsOf reads the kinds question's answer: 1, 2 or 3, several at once, or the names e2e, api and visual; the names of a kind it no longer offers are no answer", () => {
  assert.deepEqual([kindsOf("1"), kindsOf("2"), kindsOf("3")], [{ api: false, visual: false }, { api: true, visual: false }, { api: false, visual: true }], "e2e is always on: the answer says which kinds come with it");
  assert.deepEqual(["e2e", "E2E"].map((answer) => kindsOf(answer)?.api), [false, false]);
  assert.deepEqual(["api", "API", "both", "e2e and api", "e2e, api", "1,2", "1 2"].map((answer) => kindsOf(answer)), Array.from({ length: 7 }, () => ({ api: true, visual: false })), "both is e2e and api, as it was");
  assert.deepEqual(["2 3", "2,3", "api and visual", "all"].map((answer) => kindsOf(answer)), Array.from({ length: 4 }, () => ({ api: true, visual: true })));
  assert.deepEqual(["visual", "e2e, visual", "1 3"].map((answer) => kindsOf(answer)), Array.from({ length: 3 }, () => ({ api: false, visual: true })));
  // The security kind's name it took until it was removed, and what it never took: no answer, so it is asked again.
  for (const answer of ["security", "4", "api security", "maybe", "5", "", "e2e and ui", "screenshots"]) assert.equal(kindsOf(answer), undefined, JSON.stringify(answer));
  assert.deepEqual(["1", "sitemap", "2", "List", "", "3"].map(visualPagesOf), [{ sitemap: true }, { sitemap: true }, { sitemap: false }, { sitemap: false }, undefined, undefined], "the pages question: the sitemap or a list");
});

test("the smoke test answers the interview's questions in their order: the quickstart gets its API kind", async () => {
  // The answers as scripts/smoke-install.sh prints them, one a line, with the shop's url in place.
  const script = await readFile(join(import.meta.dirname, "..", "..", "..", "scripts", "smoke-install.sh"), "utf8");
  const body = /\nanswers\(\) \{\n([\s\S]*?)\n\}\n/.exec(script)?.[1];
  assert.ok(body !== undefined, "scripts/smoke-install.sh has an answers() function");
  const lines = execFileSync("bash", ["-c", `shop=http://127.0.0.1:3000\nanswers() {\n${body}\n}\nanswers`], { encoding: "utf8" }).split("\n").slice(0, -1);
  const dir = await mkdtemp(join(tmpdir(), "omniqa-smoke-answers-"));
  const r = await runCliWith(["init"], dir, lines, { OPENROUTER_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" });
  assert.match(r.stdout + r.stderr, /omniqa init: stage plan needs OPENROUTER_API_KEY in \.env/, "the interview ends where the smoke test expects it: at the key");
  assert.doesNotMatch(r.stdout, /please answer/, `no answer met a question it was not written for: ${r.stdout}`);
  assert.match(await readFile(join(dir, "omniqa.config.ts"), "utf8"), /\n  scope: \{ e2e: true, api: true \},\n/);
  assert.match(flat(r.stdout), /Native apps [^›]*› \[none\] 6\/7 Models ─+ Model provider [^›]*› \[1\] Model and effort of each role [^›]*default every role not named below › \[moonshotai\/kimi-k3\.1-pro high\] /, "the provider's answer met the provider's question");
});

test("the interview asks for the tests a team already has after the product's repositories and before the documentation: they land under test_repos, and the changelog still follows the product's repository", async (t) => {
  // Two environments from the flags, Enter through them; the product's repository, GitHub Actions; two repositories of tests.
  const typed = [...Array.from({ length: 10 }, () => ""), "https://github.com/acme/shop", "", "", "https://github.com/acme/shop-e2e", "/work/legacy-e2e", "", ""];
  let printed = "";
  const write = t.mock.method(process.stdout, "write", (chunk: string) => ((printed += chunk), true));
  const answers = await interview({ question: async (prompt) => ((printed += prompt), typed.shift()), close: () => undefined }, defaultsFrom(tmpdir(), { url: "https://staging.test", "prod-url": "https://shop.test" })).finally(() => write.mock.restore());
  assert.ok(flat(printed).includes(`${DEPLOY_Q} › [1] ${TESTS_Q} › › › ${DOCS_Q}`), flat(printed));
  assert.deepEqual([answers.repos, answers.testRepos, answers.changelog], [["https://github.com/acme/shop"], ["https://github.com/acme/shop-e2e", "/work/legacy-e2e"], { host: "github", repo: "acme/shop" }]);
  const yaml = render(answers)[".omniqa/product.yaml"] as string;
  assert.match(yaml, /\ntest_repos: +# the tests your team already has, apart from the product's: omniqa plan reads their titles \(nothing is installed or run\) and plans each flow they check; local paths, or git urls cloned shallowly into \.omniqa\/repos\/\n  - "https:\/\/github\.com\/acme\/shop-e2e"\n  - "\/work\/legacy-e2e"\n/);
  assert.deepEqual(parseProduct(yaml, {}).test_repos, ["https://github.com/acme/shop-e2e", "/work/legacy-e2e"]);
  assert.doesNotMatch(render({ ...answers, testRepos: [] })[".omniqa/product.yaml"] as string, /test_repos/, "none given, no line");
  const { testRepos: _, ...before } = answers;
  assert.deepEqual(storedAnswers(JSON.parse(JSON.stringify(before)))?.testRepos, undefined, "answers of before the question still load");
  assert.equal(storedAnswers({ ...before, testRepos: "e2e" }), undefined, "a list it is not, it is not taken");
});

test("an https url of the team's tests that asks for a sign-in is offered as its ssh url where this machine's key reads that, and is kept with TEST_REPO_TOKEN in the To do where it does not or where the https url is wanted", async (t) => {
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="tests"' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const https = `http://127.0.0.1:${(server.address() as AddressInfo).port}/group/shop-e2e.git`;
  const ssh = "git@127.0.0.1:group/shop-e2e.git";
  // Stand-ins for ssh: one runs the command git asks of the server here, where group/shop-e2e.git is a repository; one is refused.
  const root = await mkdtemp(join(tmpdir(), "omniqa-ssh-"));
  execFileSync("git", ["init", "-q", "--bare", join(root, "group", "shop-e2e.git")]);
  const reads = join(root, "ssh-reads.sh");
  await writeFile(reads, `#!/bin/sh\nfor last; do :; done\ncd ${JSON.stringify(root)} && PATH="$(git --exec-path):$PATH" exec sh -c "$last"\n`, { mode: 0o755 });
  const refused = join(root, "ssh-refused.sh");
  await writeFile(refused, "#!/bin/sh\necho 'Permission denied (publickey).' >&2\nexit 255\n", { mode: 0o755 });
  // No askpass program and none of this machine's credential helpers.
  const quiet = { GIT_ASKPASS: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const ask = async (tests: string[], env: NodeJS.ProcessEnv): Promise<{ testRepos: string[] | undefined; printed: string; toDos: string[] }> => {
    const typed = [...Array.from({ length: 10 }, () => ""), "https://github.com/acme/shop", "", "", ...tests, "", ""];
    let printed = "";
    const toDos: string[] = [];
    const write = t.mock.method(process.stdout, "write", (chunk: string) => ((printed += chunk), true));
    const answers = await interview({ question: async (prompt) => ((printed += prompt), typed.shift()), close: () => undefined }, defaultsFrom(tmpdir(), { url: "https://staging.test", "prod-url": "https://shop.test" }), { env: () => env, toDos }).finally(() => write.mock.restore());
    return { testRepos: answers.testRepos, printed: flat(printed), toDos };
  };
  const token = "add TEST_REPO_TOKEN=<token> to .env: a token that reads";
  const offered = await ask([https, ""], { ...quiet, GIT_SSH_COMMAND: reads });
  assert.deepEqual(offered.testRepos, [ssh], "Enter takes the ssh url in its place");
  assert.ok(offered.printed.includes(`Reading shop-e2e ${https} asks for a sign-in. ${ssh} reads with this machine's ssh key.`), offered.printed);
  assert.ok(offered.printed.includes("1 take the ssh url 2 keep the https url: TEST_REPO_TOKEN in .env, a token that reads it, goes in the To do › [1]"), offered.printed);
  assert.deepEqual(offered.toDos, []);
  const kept = await ask([https, "2"], { ...quiet, GIT_SSH_COMMAND: reads, TEST_REPO_TOKEN: "tests-token" });
  assert.deepEqual(kept.testRepos, [https], "2 keeps the https url");
  assert.ok(seen.includes(`basic ${Buffer.from("oauth2:tests-token").toString("base64")}`), "the https url was tried with the tests' token");
  assert.equal(kept.toDos.length, 1);
  assert.ok(kept.toDos[0]?.startsWith(`${token} ${https} (the tests' project → Settings → Access tokens → Add new token; role Reporter, scope read_repository)`), kept.toDos[0]);
  const alone = await ask([https], { ...quiet, GIT_SSH_COMMAND: refused });
  assert.deepEqual(alone.testRepos, [https], "no ssh key reads it either: the https url is kept, with no question");
  assert.doesNotMatch(alone.printed, /Reading shop-e2e/);
  assert.ok(alone.printed.includes(`this machine's ssh key does not read ${ssh} either`), alone.printed);
  assert.equal(alone.toDos.length, 1);
});

test("a documentation url OmniQA cannot read is said at once and not taken: a page behind a sign-in, one that answers an error", async (t) => {
  const site = await shopSite();
  try {
    const typed = [...Array.from({ length: 12 }, () => ""), `${site.url}/account`, `${site.url}/gone`, "guide.md", ""];
    let printed = "";
    const write = t.mock.method(process.stdout, "write", (chunk: string) => ((printed += chunk), true));
    const answers = await interview({ question: async (prompt) => ((printed += prompt), typed.shift()), close: () => undefined }, defaultsFrom(tmpdir(), { url: "https://staging.test", "prod-url": "https://shop.test" })).finally(() => write.mock.restore());
    assert.ok(flat(printed).includes(`${DOCS_Q} › ! ${site.url}/account opens a sign-in page, so OmniQA can't read it. Save the page as a PDF or markdown file in this folder and give its path instead. › ! ${site.url}/gone answered HTTP 404, so OmniQA can't read it. Check the url, or save the page as a PDF or markdown file in this folder and give its path instead. › › `), flat(printed));
    assert.deepEqual(answers.docs, ["guide.md"], "a path is taken as it is; the urls it cannot read are not");
  } finally {
    site.close();
  }
});

test("a link in a note is said not to be opened, and the note is kept as text for the agents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const repo = await mkdtemp(join(tmpdir(), "omniqa-repo-"));
  await writeFile(join(dir, "guide.md"), "# Guide\n");
  const note = "the flows are written up at https://wiki.example.test/qa";
  const r = await runCliWith(["init"], dir, ANSWERS(repo).map((a) => (a === "test accounts have no payment method" ? note : a)));
  assert.ok(flat(r.stdout).includes(`› ! Notes are not opened, so the agents read this link as text. List a repository under repos: or test_repos:, or a page under docs:, in .omniqa/product.yaml: omniqa plan reads them. › `), flat(r.stdout));
  assert.equal(parseInstructions(await readFile(join(dir, ".omniqa", "instructions.md"), "utf8")), `production signs in through Google only\n${note}`);
});

/** Enter through the interview of a project with staging and production from the flags, up to the kinds question. */
const TO_KINDS = Array.from({ length: 15 }, () => "");

test("the kinds question takes 1, 2 or 3, several as 2 3: a kind it no longer offers is asked again, and visual asks where its pages come from", async (t) => {
  const typed = [...TO_KINDS, "security", "4", "scan", "2 3", "", "both", "2", "", "cloud", "docker"];
  let printed = "";
  const write = t.mock.method(process.stdout, "write", (chunk: string) => ((printed += chunk), true));
  const answers = await interview({ question: async (prompt) => ((printed += prompt), typed.shift()), close: () => undefined }, defaultsFrom(tmpdir(), { url: "https://staging.test", "prod-url": "https://shop.test" })).finally(() => write.mock.restore());
  assert.ok(flat(printed).includes(`${KINDS_Q} › [1] ${`${KINDS_HINT} › [1] `.repeat(3)}${E2E_DEVICES_Q} › [1] Pages of the visual tests 1 every page of the product's sitemap (/sitemap.xml), and the language versions it names 2 only the pages you list in .omniqa/visual-pages.yaml › [1] ! please answer 1 for the sitemap or 2 for a list › [1] ${VISUAL_DEVICES_Q} › [1] Where will the visual tests run? 1 this machine (omniqa serve) 2 in Docker, on this machine or another › [1] ! please answer 1 for this machine or 2 for Docker › [1] Native apps`), printed);
  assert.deepEqual([answers.api, answers.visual], [true, { sitemap: false, devices: ["desktop"], docker: true }], "the fourth answer is the one it takes, the pages question takes a list, and the visual tests run in Docker");
});

const E2E_DEVICES_Q = "Devices of the e2e tests 1 desktop a desktop browser window 2 mobile a phone: the iPhone 17, emulated on the pinned Chrome 3 both each case on both; the plan's page takes a device off a case";
const VISUAL_DEVICES_Q = "Devices of the visual tests 1 desktop every page in a desktop browser window 2 mobile every page on the phone: the iPhone 17, emulated on the pinned Chrome 3 both every page on each";
const DEVICES_HINT = "! please answer 1 for desktop, 2 for mobile or 3 for both";

test("devicesOf reads a devices question's answer: 1, 2 or 3, or the names desktop, mobile and both", () => {
  assert.deepEqual(["1", "desktop", "Desktop"].map(devicesOf), [["desktop"], ["desktop"], ["desktop"]]);
  assert.deepEqual(["2", "mobile"].map(devicesOf), [["mobile"], ["mobile"]]);
  assert.deepEqual(["3", "both", "1 2", "desktop and mobile", "mobile, desktop"].map(devicesOf), Array.from({ length: 5 }, () => ["desktop", "mobile"]));
  for (const answer of ["", "4", "tablet", "phone", "all", "desktop tablet"]) assert.equal(devicesOf(answer), undefined, JSON.stringify(answer));
});

test("the interview asks the devices of the e2e tests after the kinds and the devices of the visual tests among their questions, each until it has an answer; Enter keeps desktop", async (t) => {
  const run = async (typed: string[]): Promise<{ printed: string; answers: Awaited<ReturnType<typeof interview>> }> => {
    let printed = "";
    const write = t.mock.method(process.stdout, "write", (chunk: string) => ((printed += chunk), true));
    const answers = await interview({ question: async (prompt) => ((printed += prompt), typed.shift()), close: () => undefined }, defaultsFrom(tmpdir(), { url: "https://staging.test", "prod-url": "https://shop.test" })).finally(() => write.mock.restore());
    return { printed: flat(printed), answers };
  };
  // visual tests too; the e2e tests on both, said at the second try; the sitemap; the visual tests on the phone; this machine
  const both = await run([...TO_KINDS, "3", "tablet", "both", "1", "2", "1"]);
  assert.ok(both.printed.includes(`${KINDS_Q} › [1] ${E2E_DEVICES_Q} › [1] ${DEVICES_HINT} › [1] Pages of the visual tests`), both.printed);
  assert.ok(both.printed.includes(`.omniqa/visual-pages.yaml › [1] ${VISUAL_DEVICES_Q} › [1] Where will the visual tests run?`), both.printed);
  assert.deepEqual([both.answers.devices, both.answers.visual], [["desktop", "mobile"], { sitemap: true, devices: ["mobile"], docker: false }]);
  const entered = await run([...TO_KINDS, "3"]);
  assert.deepEqual([entered.answers.devices, entered.answers.visual], [["desktop"], { sitemap: true, devices: ["desktop"], docker: false }], "Enter keeps desktop, for each");
  const plain = await run([...TO_KINDS]);
  assert.ok(plain.printed.includes(`${E2E_DEVICES_Q} › [1] Native apps`), "no visual tests: their devices are not asked");
  assert.deepEqual([plain.answers.devices, plain.answers.visual], [["desktop"], undefined]);
});

test("init writes a project for each device its answers name, replay per device under each environment and the visual tests' devices in their pages file; --yes keeps desktop", async () => {
  const yes = defaultsFrom(tmpdir(), { url: "https://staging.test" });
  assert.deepEqual(yes.devices, ["desktop"]);
  const one = render(yes);
  assert.match(one["omniqa.config.ts"] as string, /\n  projects: \[\n    \{ name: "desktop" \},\n    \/\/ \{ name: "mobile", device: "iPhone 17" \},   \/\/ /);
  assert.match(one[".omniqa/product.yaml"] as string, /\n    replay: \{ desktop: true \} +# each device's own \(a project of omniqa\.config\.ts by its name\): true: replay the recordings, /);
  assert.deepEqual(parseProduct(one[".omniqa/product.yaml"] as string, {}).environments.staging?.replay, { desktop: true });
  // the e2e tests on both, the visual tests on the phone
  const two = render({ ...yes, devices: ["desktop", "mobile"], visual: { sitemap: true, devices: ["mobile"] } });
  assert.match(two["omniqa.config.ts"] as string, /\n  projects: \[\n    \{ name: "desktop" \},\n    \{ name: "mobile", device: "iPhone 17" \},   \/\/ /);
  assert.deepEqual(parseProduct(two[".omniqa/product.yaml"] as string, {}).environments.staging?.replay, { desktop: true, mobile: true });
  assert.deepEqual(parseVisualPages(two[".omniqa/visual-pages.yaml"] as string).devices, ["mobile"]);
  // the e2e tests on desktop and the visual tests on the phone: the phone is a project, and no e2e test is planned for it
  const apart = render({ ...yes, visual: { sitemap: false, devices: ["mobile"] } });
  assert.match(apart["omniqa.config.ts"] as string, /\n    \{ name: "desktop" \},\n    \{ name: "mobile", device: "iPhone 17" \},/);
  assert.deepEqual(parseProduct(apart[".omniqa/product.yaml"] as string, {}).environments.staging?.replay, { desktop: true }, "replay names the devices of the e2e tests");
  // the phone alone
  const phone = render({ ...yes, devices: ["mobile"] });
  assert.match(phone["omniqa.config.ts"] as string, /\n  projects: \[\n    \/\/ \{ name: "desktop" \},\n    \{ name: "mobile", device: "iPhone 17" \},/);
  assert.deepEqual(parseProduct(phone[".omniqa/product.yaml"] as string, {}).environments.staging?.replay, { mobile: true });
  // an environment without explore replays on every device
  const frozen = render({ ...yes, devices: ["desktop", "mobile"], environments: yes.environments.map((e) => ({ ...e, explore: false })) });
  assert.match(frozen[".omniqa/product.yaml"] as string, /\n    replay: true +# /);
  // answers of before the question: desktop
  const { devices: _none, ...before } = yes;
  assert.deepEqual(parseProduct(render(before)[".omniqa/product.yaml"] as string, {}).environments.staging?.replay, { desktop: true });
});

test("an interview that takes visual tests writes the pages file it chose, lists it with the note on .omniqa/visual-hooks.ts, and lifts the list to fill in to the To do", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const repo = await mkdtemp(join(tmpdir(), "omniqa-repo-"));
  const answers = ANSWERS(repo);
  // From the kinds to the native apps: visual tests, the e2e tests on both devices, the pages a list, the visual tests on the phone, in Docker.
  answers.splice(answers.indexOf("maybe"), 3, "3", "both", "2", "mobile", "2");
  // The visual roles follow the other roles: Enter keeps the judge's own models, another answer is a model of the provider above.
  answers.splice(answers.indexOf("production signs in through Google only"), 0, "", "", "moonshotai/kimi-k3.1-pro low");
  const r = await runCliWith(["init"], dir, answers, { SLACK_WEBHOOK_URL: "" });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(flat(r.stdout), /visual the judge of a changed page › \[~deepseek\/deepseek-flash-latest low\] visualProber checks what the judge says › \[~deepseek\/deepseek-flash-latest none\] visualConfirmer confirms what the prober saw › \[~moonshotai\/kimi-latest low\] /);
  const models = (await loadConfig(dir)).models;
  assert.deepEqual([models.visual?.baseUrl, models.visual?.apiKeyEnv, models.visual?.hosts, models.visual?.deadline, Array.isArray(models.visual?.fallback) ? models.visual.fallback.length : 0], ["https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", ["inference-net/fp8", "pareto-inference/fp8", "primalabs"], 125, 2]);
  assert.deepEqual([models.visualProber?.model, models.visualProber?.effort, models.visualProber?.deadline], ["~deepseek/deepseek-flash-latest", "none", 50]);
  assert.deepEqual(models.visualConfirmer, { provider: "openai-compatible", model: "moonshotai/kimi-k3.1-pro", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "OMNIQA_TEST_KEY", effort: "low" }, "an answer of its own is a model of the project's provider");
  assert.match(await readFile(join(dir, ".env.example"), "utf8"), /\nOMNIQA_TEST_KEY=\n# The visual tests' models \(omniqa\.config\.ts\), on the machine that runs them\nOPENROUTER_API_KEY=\n/);
  assert.ok(flat(r.stdout).includes(`.omniqa/visual-pages.yaml the pages visual tests capture: the pages listed in it, the start page to begin with → ${HOOKS_NOTE}`), r.stdout);
  assert.match(flat(r.stdout), / To do nothing here stops init 1 list the pages visual tests capture under pages: in \.omniqa\/visual-pages\.yaml 2 /);
  assert.match(flat(r.stdout), / \d+ set when the visual tests run: schedule: in \.omniqa\/visual-pages\.yaml, each project's times of day, as mobile: \[10:30\] \d+ add SLACK_WEBHOOK_URL=<url> to \.env: a Slack message after each scheduled run; .*? \d+ Docker on the machine that runs the visual tests, this one or another: .*? \d+ docker compose -f \.omniqa\/serve\/compose\.yaml up -d # in the project's folder there: /, "the schedule's To do ends the list, its example the device the pages are captured on, with the steps of Docker");
  assert.ok(!flat(r.stdout).includes("omniqa serve # keep it running on this machine"), "not this machine's step");
  assert.deepEqual((await readState(dir)).onboarding?.answers?.visual, { sitemap: false, devices: ["mobile"], docker: true }, "omniqa init --force asks with Docker");
  assert.deepEqual((await readState(dir)).onboarding?.answers?.devices, ["desktop", "mobile"]);
  assert.deepEqual((await loadConfig(dir)).projects, [{ name: "desktop" }, { name: "mobile", device: "iPhone 17" }], "a project for each device that was named");
  assert.deepEqual((await loadProduct(dir, {})).environments.staging?.replay, { desktop: true, mobile: true }, "replay is each e2e device's own, on for both");
  assert.match(await readFile(join(dir, ".omniqa", "visual-pages.yaml"), "utf8"), /\ndevices: \[mobile\] +# the projects of omniqa\.config\.ts the pages are captured on\n/);
  assert.match(await readFile(join(dir, ".env.example"), "utf8"), /\n# Notifications after a deploy and after each scheduled visual run \(notify\.webhookEnv\): a Slack incoming webhook url\n# SLACK_WEBHOOK_URL=\n# The visual reports at a public https address \(omniqa serve\), and the password they then ask for: 16 characters or more\n# OMNIQA_REPORT_URL=\n# OMNIQA_REPORT_PASSWORD=\n/);
  assert.deepEqual((await loadConfig(dir)).scope, { e2e: true, api: false, visual: true });
  assert.match(await readFile(join(dir, ".omniqa", "visual-pages.yaml"), "utf8"), /\nsitemap: false /);
  assert.ok((await readFile(join(dir, ".omniqa", "visual-pages.yaml"), "utf8")).includes(`\ntimezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`), "the schedule keeps the zone of the machine that wrote it");
  assert.ok((await readFile(join(dir, ".gitignore"), "utf8")).split("\n").includes(".omniqa/visual/"), "the baselines stay on the machine");
});

test("an init that goes on from the answers an older OmniQA stored, with its security kind, its agent scan and their two models, sets the project up without them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-init-"));
  await linkOmniqa(dir);
  const now = { ...defaultsFrom(dir, { name: "Shop", url: "https://staging.test", "prod-url": "https://shop.test" }), api: true };
  const scan = { model: "claude-opus-5-5", effort: "high", fallback: "claude-opus-4-8" } as const;
  const older = { ...now, security: true, securityActive: true, models: { ...now.models, security: scan, securityReviewer: scan } };
  assert.deepEqual(storedAnswers(older), older, "the answers are still ones init goes on from");
  assert.deepEqual(render(older), render(now), "and nothing reads what they say of security");
  await recordOnboarding(dir, "interview", older);
  const r = await runCliWith(["init"], dir, [], { OPENROUTER_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(flat(r.stdout), /^omniqa init: going on from the interview answered on \d{4}-\d\d-\d\d \(omniqa init --force asks it again\) ─+ ✔ OmniQA project ready for Shop\. /);
  assert.match(r.stdout, /stage plan needs ANTHROPIC_API_KEY in \.env/, "the stages follow as ever");
  const config = await loadConfig(dir);
  assert.deepEqual([config.scope, Object.keys(config.models)], [{ e2e: true, api: true, visual: false }, ["default", "executor", "reviewer"]]);
  assert.deepEqual((await readdir(join(dir, ".github", "workflows"))).toSorted(), ["omniqa-dev.yml", "omniqa-prod.yml", "omniqa.yml"]);
  for (const rel of [...Object.keys(render(now)), ".gitignore"]) assert.doesNotMatch(await readFile(join(dir, rel), "utf8"), /secur|interceptor/i, rel);
});

test("what init wrote is listed in two columns, a file's notes under it and a sentence on its own line; what the files ask for is a numbered To do", () => {
  const listed = ["a.ts", "ci.yml (the tests on every push that touches a test file, and by hand)", "  in CI the tests run on staging", "  ! add the key under Settings", "node_modules/omniqa → /a/long/path/to/packages/omniqa (linked)", "b.yml left as is: add it", "it failed: why (try again)", "  ! enable Pages"];
  assert.deepEqual(readyLines("Shop", listed, 60), [
    "",
    "─".repeat(60),
    "✔ OmniQA project ready for Shop.",
    "",
    "  Written",
    "    a.ts",
    "    ci.yml  the tests on every push that touches a test",
    "            file, and by hand",
    "            → in CI the tests run on staging",
    "    node_modules/omniqa → /a/long/path/to/packages/omniqa",
    "            linked",
    "    b.yml left as is: add it",
    "    it failed: why (try again)",
    "",
    "  To do  nothing here stops init",
    "    1  add the key under Settings",
    "    2  enable Pages",
    "",
  ]);
  assert.ok(!readyLines("Shop", ["a.ts"]).some((line) => line.includes("To do")), "no To do where nothing is asked");
});

test("init writes prod for the tier, and reads an older answer", () => {
  const a = defaultsFrom("/tmp/shop", { url: "https://staging.shop.example", "prod-url": "https://shop.example" });
  assert.deepEqual(a.environments.map((e) => [e.name, e.tier]), [["staging", "dev"], ["production", "prod"]]);
  const older = storedAnswers({ ...a, environments: [{ name: "live", url: "https://shop.example", tier: "production", explore: true, mutations: true }] });
  assert.equal(older?.environments[0]?.tier, "prod");
});
