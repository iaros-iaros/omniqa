import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Models } from "../src/model.ts";
import { collectFacts, fetchRepos, ingest, ingestTests, listFiles, recordedCommit, renderMap, SUITE_READ_HEADING, suiteReadOf, testTitles, withSuiteRead } from "../src/ingest.ts";
import { repoDocFiles } from "../src/docs.ts";
import { fixtureRepo } from "./dissect-fixture.ts";

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "shop-web", dependencies: { react: "19.3.0", "react-router-dom": "7.1.0", lodash: "4.17.21" }, devDependencies: { "@playwright/test": "1.64.1" } }),
  "composer.json": JSON.stringify({ name: "shop/api", require: { php: "~8.3.0", "league/route": "^5.1", "monolog/monolog": "^3" } }),
  "src/routes.tsx": "export const paths = ['/', '/chips', '/chips/history', '/login'];\nconst icon = '/static/icon.png';\nconst rel = './local';\nconst query = '/front?x=1';\nconst pattern = '/\\\\d+/';\n",
  "src/routes.test.ts": "expect(paths).toContain('/never');\n",
  "src/mailbox.api.ts": "fetch('/api/v1/message');\n",
  "src/zRoutes.ts": "export const zed = '/zed';\n",
  "src/components/Processor.tsx": "export const Processor = () => null;\n",
  "src/CurrentUserAuth.ts": "export const rule = 1;\n",
  "src/api.ts": "export const me = () => api.get('/users/me');\nexport const buy = () => api.post<Buy>('/users/tokens/buy', {});\n",
  "api/routes/UserRoute.php": "<?php\n$router->get('/users/{id}/tokens', [TokenController::class, 'get']);\n$router\n  ->post('/login', [AuthController::class, 'login']);\n",
  "src/components/BuyButton.tsx": "export const BuyButton = () => <button data-testid=\"buy-chips\">Buy</button>;\n",
  "src/components/Modal/index.tsx": "export const Modal = () => null;\n",
  "src/pages/Login.tsx": "export const Login = () => <form data-testid=\"login-form\" />;\n",
  "src/pages/Login.test.tsx": "test('x', () => {});\n",
  "playwright.config.ts": "export default { use: { testIdAttribute: 'data-testid' } };\n",
  "src/auth/session.ts": "export const session = 1;\n",
  "README.md": "# Shop\n",
  ".gitignore": "node_modules/\n",
  "node_modules/x/index.js": "ignored",
};

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).toString().trim();

async function fixture(withGit = true): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-repo-"));
  for (const [rel, content] of Object.entries(FILES)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  if (withGit) {
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "init");
  }
  return dir;
}

test("listFiles uses git ls-files in a work tree and a walk elsewhere", async () => {
  const repo = await fixture();
  const listed = await listFiles(repo);
  assert.ok(listed.files.includes("src/routes.tsx"));
  assert.ok(listed.files.includes("api/routes/UserRoute.php"));
  assert.ok(!listed.files.some((f) => f.startsWith("node_modules")));
  assert.match(listed.commit ?? "", /^[0-9a-f]{7,}$/);
  const plain = await listFiles(await fixture(false));
  assert.ok(plain.files.includes("src/routes.tsx"));
  assert.ok(!plain.files.some((f) => f.startsWith("node_modules")));
  assert.equal(plain.commit, undefined);
});

test("a link out of a repository is none of its files: a README, a docs folder or a source file that is a symlink to a file of the machine is neither mapped nor read as its documentation", async () => {
  // What a repository can carry to have a local file copied into the tracked knowledge of whoever maps it.
  const outside = await mkdtemp(join(tmpdir(), "omniqa-outside-"));
  await mkdir(join(outside, "notes"));
  await writeFile(join(outside, "key.md"), "# KEY\n\nsk_live_local\n");
  await writeFile(join(outside, "notes", "private.md"), "# Private\n");
  await writeFile(join(outside, "env.ts"), "export const TOKEN = 'local';\n");
  const repo = await mkdtemp(join(tmpdir(), "omniqa-linked-"));
  await mkdir(join(repo, "guide"));
  await writeFile(join(repo, "guide", "intro.md"), "# Intro\n");
  await writeFile(join(repo, "app.ts"), "export const app = 1;\n");
  await symlink(join(outside, "key.md"), join(repo, "README.md"));
  await symlink(join(outside, "notes"), join(repo, "docs"));
  await symlink(join(outside, "env.ts"), join(repo, "config.ts"));
  // A link that stays inside is the repository's own choice of where a file lives.
  await symlink("app.ts", join(repo, "main.ts"));
  assert.deepEqual(await repoDocFiles(repo), []);
  assert.deepEqual((await listFiles(repo)).files.toSorted(), ["app.ts", "guide/intro.md"], "a walk never follows a link");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "-A"], { cwd: repo });
  assert.deepEqual((await listFiles(repo)).files, ["app.ts", "guide/intro.md", "main.ts"], "git lists the links: the ones that leave the repository are dropped");
  const inner = await mkdtemp(join(tmpdir(), "omniqa-inner-"));
  await mkdir(join(inner, "manual"));
  await writeFile(join(inner, "manual", "README.md"), "# Manual\n");
  await symlink("manual", join(inner, "docs"));
  await symlink("manual/README.md", join(inner, "README.md"));
  assert.deepEqual(await repoDocFiles(inner), ["README.md", "docs/README.md"]);
});

test("collectFacts reads manifests, route files, components, test ids and auth from the tree", async () => {
  const repo = await fixture();
  const facts = await collectFacts(repo, "shop", repo, await listFiles(repo));
  assert.deepEqual(facts.manifests.map((m) => [m.file, m.name]), [["composer.json", "shop/api"], ["package.json", "shop-web"]]);
  assert.deepEqual(facts.manifests[1]?.hints, ["react 19.3.0", "react-router-dom 7.1.0", "@playwright/test 1.64.1"]);
  assert.deepEqual(facts.manifests[0]?.hints, ["php ~8.3.0", "league/route ^5.1"]);
  assert.deepEqual(facts.languages.slice(0, 2).map(([ext]) => ext), ["ts", "tsx"]);
  assert.deepEqual(facts.routes, [
    { path: "/", file: "src/routes.tsx" },
    { path: "/chips", file: "src/routes.tsx" },
    { path: "/chips/history", file: "src/routes.tsx" },
    { path: "/login", file: "src/routes.tsx" },
    { path: "/zed", file: "src/zRoutes.ts" },
    { path: "/api/v1/message", file: "src/mailbox.api.ts" },
  ], "route files first, api clients last");
  assert.deepEqual(facts.endpoints, [
    { method: "GET", path: "/users/{id}/tokens", file: "api/routes/UserRoute.php" },
    { method: "POST", path: "/login", file: "api/routes/UserRoute.php" },
    { method: "GET", path: "/users/me", file: "src/api.ts" },
    { method: "POST", path: "/users/tokens/buy", file: "src/api.ts" },
  ]);
  assert.deepEqual(facts.components, [
    { dir: "src/components", entries: ["BuyButton", "Modal/", "Processor"] },
    { dir: "src/pages", entries: ["Login", "Login.test"] },
  ]);
  assert.deepEqual(facts.testIds, [{ attribute: "data-testid", count: 2, files: 2, examples: ["buy-chips", "login-form"] }]);
  assert.deepEqual(facts.playwrightTestId, { attribute: "data-testid", file: "playwright.config.ts" });
  assert.deepEqual(facts.auth.files, ["src/CurrentUserAuth.ts", "src/auth/session.ts", "src/pages/Login.test.tsx", "src/pages/Login.tsx"], "camel-case Auth counts, Processor's sso does not");
  assert.deepEqual(facts.auth.paths, ["/login", "POST /login"]);
  assert.deepEqual(facts.layout.slice(0, 2).map((l) => l.dir), ["src/", "src/components/"]);
  assert.equal(facts.files, 18);
});

test("renderMap writes the documented sections and recordedCommit reads the commit back", async () => {
  const repo = await fixture();
  const facts = await collectFacts(repo, "shop", repo, await listFiles(repo));
  const map = renderMap(facts, new Date("2026-10-15T20:00:00Z"));
  const headings = map.split("\n").filter((l) => l.startsWith("## ")).map((l) => l.slice(3));
  assert.deepEqual(headings, ["Stack", "Directory layout", "Routes", "API endpoints", "Components", "Test ids", "Auth", "Ingest"]);
  assert.match(map, /^# shop\n/);
  assert.match(map, /\n- `\/chips` \(src\/routes\.tsx\)\n/);
  assert.match(map, /\n- `GET \/users\/me` \(src\/api\.ts\)\n/);
  assert.match(map, /\n- `src\/components\/`: BuyButton, Modal\/, Processor\n/);
  assert.match(map, /data-testid.*2 occurrences in 2 files.*buy-chips, login-form/);
  assert.match(map, /Playwright testIdAttribute: `data-testid` \(playwright\.config\.ts\)/);
  assert.match(map, /\n- `package\.json` shop-web: react 19\.3\.0, react-router-dom 7\.1\.0, @playwright\/test 1\.64\.1\n/);
  assert.match(map, /\n- `src\/` — \d+ files \(ts \d+, tsx \d+\)\n/);
  assert.equal(recordedCommit(map), facts.commit);
  assert.match(map, /- date: 2026-10-15\n/);
});

test("ingest writes the map once per commit and lists the diff when the commit moved", async () => {
  const repo = await fixture();
  const knowledgeDir = await mkdtemp(join(tmpdir(), "omniqa-kb-"));
  const first = await ingest({ source: repo, knowledgeDir });
  assert.equal(first.status, "written");
  assert.equal(first.file, join(knowledgeDir, "repos", first.name, "map.md"));
  assert.ok(existsSync(first.file));
  assert.equal((await ingest({ source: repo, knowledgeDir })).status, "unchanged");
  await writeFile(join(repo, "src", "routes.tsx"), "export const paths = ['/', '/chips', '/coins'];\n");
  git(repo, "commit", "-qam", "rename");
  const third = await ingest({ source: repo, knowledgeDir });
  assert.equal(third.status, "written");
  const map = await readFile(third.file, "utf8");
  assert.match(map, /\n## Changes since last ingest\n\n- from `[0-9a-f]+` to `[0-9a-f]+`: 1 files\n- src\/routes\.tsx\n/);
  assert.match(map, /`\/coins`/);
  assert.doesNotMatch(map, /`\/chips\/history`/);
  assert.equal(recordedCommit(map), third.commit);
});

test("ingest clones a git url into reposDir", async () => {
  const repo = await fixture();
  await writeFile(join(repo, "second.txt"), "2\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "second");
  const bare = `${repo}.git`;
  execFileSync("git", ["clone", "-q", "--bare", repo, bare]);
  const knowledgeDir = join(await mkdtemp(join(tmpdir(), "omniqa-kb-")), ".omniqa", "knowledge");
  const result = await ingest({ source: bare, knowledgeDir });
  assert.equal(result.status, "written");
  assert.ok(existsSync(join(dirname(knowledgeDir), "repos", result.name, "src", "routes.tsx")));
  assert.equal(git(join(dirname(knowledgeDir), "repos", result.name), "rev-list", "--count", "HEAD"), "1", "cloned shallowly");
  assert.match(await readFile(result.file, "utf8"), /- source: .*\.git\n/);
});

test("ingest --deep asks the writer model for an overview of the map", async () => {
  const repo = await fixture();
  const knowledgeDir = await mkdtemp(join(tmpdir(), "omniqa-kb-"));
  const prompts: string[] = [];
  const models: Models = {
    async complete<T>(role: string, request: { prompt: string }): Promise<T> {
      assert.equal(role, "writer");
      prompts.push(request.prompt);
      return { overview: "A shop.", gotchas: ["one"] } as T;
    },
  };
  const result = await ingest({ source: repo, knowledgeDir, deep: true, models });
  const map = await readFile(result.file, "utf8");
  assert.match(map, /^# [^\n]+\n\n[^\n]*\n\n## Overview\n\nA shop\.\n\nGotchas:\n\n- one\n\n## Stack\n/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /## Routes/);
});

test("ingest writes the dissection sections into the map, skips them with static: false, and asks the given role for the overview", async () => {
  const repo = await fixtureRepo();
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const knowledgeDir = await mkdtemp(join(tmpdir(), "omniqa-kb-"));
  const stamp = "<!-- knowledge: shop abc1234 2026-10-17T18:00:00.000Z -->";
  const result = await ingest({ source: repo, knowledgeDir, stamp });
  assert.equal(result.static?.handlers.length, 11);
  const map = await readFile(result.file, "utf8");
  assert.match(map, /^# [^\n]+\n<!-- knowledge: shop abc1234 2026-10-17T18:00:00\.000Z -->\n\nGenerated by/);
  const headings = map.split("\n").filter((l) => l.startsWith("## ")).map((l) => l.slice(3));
  assert.deepEqual(headings, ["Stack", "Directory layout", "Routes", "API endpoints", "Components", "Test ids", "Models", "Auth", "Flags", "Integrations", "Config", "Pipeline", "Tests", "Dissection", "Ingest"]);
  assert.match(map, /\n- `GET \/api\/v1\/users\/\{userId\}\/photos` \(api\/routes\/UserRoute\.php:7\) → PhotosController::listAction \[models: Album, Photo\]\n/);
  assert.match(map, /\n- `\/items\/\{id\}` \(src\/app\/routes\.tsx:3\) → ItemPage\n/);
  assert.doesNotMatch(map, /should-not-appear|real-secret/);
  const plain = await ingest({ source: repo, knowledgeDir: await mkdtemp(join(tmpdir(), "omniqa-kb-")), static: false });
  const plainMap = await readFile(plain.file, "utf8");
  assert.equal(plain.static, undefined);
  assert.deepEqual(plainMap.split("\n").filter((l) => l.startsWith("## ")).map((l) => l.slice(3)), ["Stack", "Directory layout", "Routes", "API endpoints", "Components", "Test ids", "Auth", "Ingest"]);
  const roles: string[] = [];
  const models: Models = {
    async complete<T>(role: string): Promise<T> {
      roles.push(role);
      return { overview: "A shop.", gotchas: [] } as T;
    },
  };
  await ingest({ source: repo, knowledgeDir: await mkdtemp(join(tmpdir(), "omniqa-kb-")), deep: true, models, role: "analyst" });
  await ingest({ source: repo, knowledgeDir: await mkdtemp(join(tmpdir(), "omniqa-kb-")), deep: true, models });
  assert.deepEqual(roles, ["analyst", "writer"]);
});

test("a map written before the dissection is rewritten although its commit did not move", async () => {
  const repo = await fixture();
  const knowledgeDir = await mkdtemp(join(tmpdir(), "omniqa-kb-"));
  const first = await ingest({ source: repo, knowledgeDir });
  const text = await readFile(first.file, "utf8");
  await writeFile(first.file, text.replace(/\n## Models[\s\S]*?(?=\n## Ingest)/, ""));
  assert.doesNotMatch(await readFile(first.file, "utf8"), /## Dissection/);
  const again = await ingest({ source: repo, knowledgeDir });
  assert.equal(again.status, "written");
  assert.match(await readFile(first.file, "utf8"), /\n## Dissection\n/);
  assert.equal((await ingest({ source: repo, knowledgeDir })).status, "unchanged");
  assert.equal((await ingest({ source: repo, knowledgeDir, static: false })).status, "unchanged", "without the dissection an old map is current");
  const current = await readFile(first.file, "utf8");
  assert.match(current, /\n- format: \d+\n/);
  await writeFile(first.file, current.replace(/\n- format: \d+\n/, "\n- format: 0\n"));
  assert.equal((await ingest({ source: repo, knowledgeDir })).status, "written", "a map of an older dissection format is rewritten");
  assert.match(await readFile(first.file, "utf8"), /\n- format: \d+\n/);
});

test("ingest keeps the map's overview without a model call when told to", async () => {
  const repo = await fixtureRepo();
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const knowledgeDir = await mkdtemp(join(tmpdir(), "omniqa-ingest-keep-"));
  let calls = 0;
  const models = { complete: async <T>() => { calls++; return { overview: "A shop.", gotchas: ["Routes live in src/app."] } as T; } };
  await ingest({ source: repo, knowledgeDir, deep: true, models });
  await writeFile(join(repo, "NOTE.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "note");
  const r = await ingest({ source: repo, knowledgeDir, keepOverview: true });
  assert.equal(r.status, "written");
  const map = await readFile(r.file, "utf8");
  assert.match(map, /\n## Overview\n\nA shop\.\n\nGotchas:\n\n- Routes live in src\/app\.\n\n## Stack\n/);
  assert.match(map, /\n## Changes since last ingest\n\n- from `[0-9a-f]+` to `[0-9a-f]+`: 1 files\n- NOTE\.md\n/);
  assert.equal(calls, 1, "the second ingest asked no model");
  assert.doesNotMatch(await (async () => { const again = await ingest({ source: repo, knowledgeDir: await mkdtemp(join(tmpdir(), "omniqa-ingest-none-")), keepOverview: true }); return readFile(again.file, "utf8"); })(), /## Overview/, "no previous overview, no overview");
});

test("a clone that fails says git's reason, not the command it ran", async () => {
  const knowledgeDir = join(await mkdtemp(join(tmpdir(), "omniqa-ingest-")), ".omniqa", "knowledge");
  const gone = `file://${join(tmpdir(), "omniqa-no-such-repository.git")}`;
  await assert.rejects(ingest({ source: gone, knowledgeDir }), (err: Error) => {
    // execFile's message starts with the command line ("Command failed: git clone -q --depth 1 …"), and a stage prints the first line.
    assert.match(err.message.split("\n")[0] as string, /^git clone failed: fatal: .*omniqa-no-such-repository\.git.* does not (appear to be a git repository|exist)/);
    return true;
  });
});

test("ingest hands gitEnv to the clone and the pull", async () => {
  const repo = await fixture();
  const bare = `${repo}.git`;
  execFileSync("git", ["clone", "-q", "--bare", repo, bare]);
  const knowledgeDir = join(await mkdtemp(join(tmpdir(), "omniqa-kb-")), ".omniqa", "knowledge");
  // An observable config: the clone's remote takes the name the env gives, so the env reached git.
  const gitEnv = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "clone.defaultRemoteName", GIT_CONFIG_VALUE_0: "product" };
  const result = await ingest({ source: bare, knowledgeDir, gitEnv });
  assert.equal(git(join(dirname(knowledgeDir), "repos", result.name), "remote"), "product");
  const lines: string[] = [];
  await ingest({ source: bare, knowledgeDir, gitEnv: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url./nonexistent/.insteadOf", GIT_CONFIG_VALUE_0: "file://" }, log: (l) => lines.push(l) });
  assert.ok(lines.some((l) => l.startsWith("pull failed")), `the env reached the pull: ${lines.join(" | ")}`);
});

test("a repository that asks for a sign-in stops the clone at once, with no question on the terminal, and the pull too: both name the variable whose token signs in", async (t) => {
  const server = createServer((_request, response) => response.writeHead(401, { "WWW-Authenticate": 'Basic realm="product"' }).end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const source = `http://127.0.0.1:${(server.address() as AddressInfo).port}/group/product.git`;
  // No askpass program and none of this machine's credential helpers: what is left to git is the terminal, which it must not ask.
  const gitEnv = { GIT_ASKPASS: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const knowledgeDir = join(await mkdtemp(join(tmpdir(), "omniqa-ingest-")), ".omniqa", "knowledge");
  await assert.rejects(ingest({ source, knowledgeDir, gitEnv, tokenEnv: "PRODUCT_REPO_TOKEN" }), (err: Error) => {
    assert.equal(err.message, `${source} asks for a sign-in: set PRODUCT_REPO_TOKEN to a token that can read it`);
    assert.match(String((err.cause as Error | undefined)?.message), /terminal prompts disabled/, "git was told not to ask on the terminal");
    return true;
  });
  await assert.rejects(ingest({ source, knowledgeDir, gitEnv }), /^Error: http:\/\/127\.0\.0\.1:\d+\/group\/product\.git asks for a sign-in, and omniqa has no token for it: clone it yourself and give its folder in repos:$/);
  // A clone that is there pulls from the same server, and is mapped as it is.
  const clone = join(dirname(knowledgeDir), "repos", "product");
  await mkdir(clone, { recursive: true });
  await writeFile(join(clone, "a.ts"), "export const a = 1;\n");
  git(clone, "init", "-q");
  git(clone, "add", "-A");
  git(clone, "-c", "commit.gpgsign=false", "commit", "-qm", "one");
  git(clone, "remote", "add", "origin", source);
  const lines: string[] = [];
  assert.equal((await ingest({ source, knowledgeDir, gitEnv, tokenEnv: "PRODUCT_REPO_TOKEN", log: (l) => lines.push(l) })).status, "written");
  assert.ok(lines.includes(`pull failed, mapping the clone as is: ${source} asks for a sign-in: set PRODUCT_REPO_TOKEN to a token that can read it`), lines.join(" | "));
});

test("a repository of tests that asks for a sign-in is told to give its ssh url, which this machine's key reads, or a product token that reads it too", async (t) => {
  const server = createServer((_request, response) => response.writeHead(401, { "WWW-Authenticate": 'Basic realm="tests"' }).end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const source = `http://127.0.0.1:${(server.address() as AddressInfo).port}/group/shop-e2e.git`;
  const gitEnv = { GIT_ASKPASS: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const knowledgeDir = join(await mkdtemp(join(tmpdir(), "omniqa-ingest-")), ".omniqa", "knowledge");
  const ssh = "give its ssh url, git@127.0.0.1:group/shop-e2e.git, under test_repos: in .omniqa/product.yaml (git reads it with this machine's ssh key)";
  await assert.rejects(ingestTests({ source, knowledgeDir, gitEnv, tokenEnv: "PRODUCT_REPO_TOKEN" }), (err: Error) => {
    assert.equal(err.message, `${source} asks for a sign-in: ${ssh}, or set PRODUCT_REPO_TOKEN to a token that reads it and the product's repository`);
    return true;
  });
  await assert.rejects(ingestTests({ source, knowledgeDir, gitEnv }), (err: Error) => {
    assert.equal(err.message, `${source} asks for a sign-in: ${ssh}`);
    return true;
  });
});

test("fetchRepos gives each repository's folder: a git url is cloned where it is not on disk, a clone that is there is left as it is, and what cannot be had is named", async () => {
  const work = await mkdtemp(join(tmpdir(), "omniqa-fetch-"));
  const origin = join(work, "web.git");
  const id = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const commit = (message: string): void => {
    for (const args of [["add", "."], ["-c", "commit.gpgsign=false", "commit", "-q", "-m", message]]) execFileSync("git", ["-C", origin, ...args], { env: id });
  };
  await mkdir(origin);
  execFileSync("git", ["-C", origin, "init", "-q"], { env: id });
  await writeFile(join(origin, "a.ts"), "export const a = 1;\n");
  commit("one");
  const cwd = join(work, "project");
  await mkdir(join(cwd, "local"), { recursive: true });
  const product = { repos: [origin, "local", "gone", join(work, "nowhere.git")] };
  assert.deepEqual(await fetchRepos(cwd, product), { dirs: { web: join(cwd, ".omniqa", "repos", "web"), local: join(cwd, "local") }, missing: ["gone", "nowhere"] });
  assert.equal(await readFile(join(cwd, ".omniqa", "repos", "web", "a.ts"), "utf8"), "export const a = 1;\n");
  // A clone that is there is not touched: no pull, no second clone.
  await writeFile(join(cwd, ".omniqa", "repos", "web", "kept.txt"), "x");
  await writeFile(join(origin, "b.ts"), "export const b = 2;\n");
  commit("two");
  await fetchRepos(cwd, product);
  assert.equal(existsSync(join(cwd, ".omniqa", "repos", "web", "kept.txt")), true);
  assert.equal(existsSync(join(cwd, ".omniqa", "repos", "web", "b.ts")), false);
});

test("testTitles reads the groups and tests of a test file with their nesting: describe, test and it in JavaScript and TypeScript, a feature's scenarios, test functions", () => {
  const ts = [
    "import { test } from '@playwright/test';",
    "test.describe.configure({ mode: 'serial' });",
    "test.describe('Checkout', () => {",
    "  test.use({ locale: 'en' });",
    "  test('A guest pays by card and sees the order number', async ({ page }) => {});",
    "  test.describe.skip(`Saved cards`, () => {",
    "    it(\"offers the member's saved card\", () => {});",
    "    test.fixme('removes a card it can\\'t charge', () => {});",
    "  });",
    "  test(",
    "    `buys the ${plan} plan`,",
    "    async () => {},",
    "  );",
    "});",
    "test('A guest signs up', async () => {});",
  ].join("\n");
  assert.deepEqual(testTitles(ts, "tests/checkout.spec.ts"), [
    { title: "Checkout", depth: 0, group: true },
    { title: "A guest pays by card and sees the order number", depth: 1, group: false },
    { title: "Saved cards", depth: 1, group: true },
    { title: "offers the member's saved card", depth: 2, group: false },
    { title: "removes a card it can't charge", depth: 2, group: false },
    { title: "buys the ${plan} plan", depth: 1, group: false },
    { title: "A guest signs up", depth: 0, group: false },
  ]);
  assert.deepEqual(testTitles("Feature: Checkout\n  Scenario: A guest pays by card\n    Given a cart\n  Scenario Outline: A member pays with <card>\n", "features/checkout.feature"), [
    { title: "Checkout", depth: 0, group: true },
    { title: "A guest pays by card", depth: 1, group: false },
    { title: "A member pays with <card>", depth: 1, group: false },
  ]);
  assert.deepEqual(testTitles("class TestCheckout:\n    def test_pays_by_card(self):\n        pass\n\ndef test_signs_up():\n    pass\n", "tests/test_checkout.py"), [
    { title: "Checkout", depth: 0, group: true },
    { title: "pays by card", depth: 1, group: false },
    { title: "signs up", depth: 0, group: false },
  ]);
  assert.deepEqual(testTitles("export const signIn = async (page) => {};\n", "tests/checkout.spec.ts"), [], "no title, no test");
});

test("ingestTests lists the tests of a repository the team already has in knowledge/tests/<name>.md, a section a test file: page objects and config are no test, and a file whose titles it cannot read is named", async () => {
  const repo = join(await mkdtemp(join(tmpdir(), "omniqa-suite-")), "shop-e2e");
  const files: Record<string, string> = {
    "playwright.config.ts": "export default {};\n",
    "tests/pages/CheckoutPage.ts": "export class CheckoutPage {}\n",
    "tests/checkout.spec.ts": "test.describe('Checkout', () => {\n  test('A guest pays by card', async () => {});\n  test('A member reuses a saved card', async () => {});\n});\n",
    "tests/plans.spec.ts": "for (const plan of plans) test(title(plan), async () => {});\n",
    "features/search.feature": "Feature: Search\n  Scenario: A guest finds a product by its name\n",
  };
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, file)), { recursive: true });
    await writeFile(join(repo, file), text);
  }
  const knowledgeDir = join(await mkdtemp(join(tmpdir(), "omniqa-kb-")), ".omniqa", "knowledge");
  const r = await ingestTests({ source: repo, knowledgeDir });
  assert.deepEqual(r, { name: "shop-e2e", file: join(knowledgeDir, "tests", "shop-e2e.md"), dir: repo, files: 3, tests: 3 });
  assert.equal(await readFile(r.file, "utf8"), [
    "# Tests the team already has: shop-e2e",
    "",
    `- source: ${repo}`,
    "- 3 tests in 3 files, read from their titles. Each test is a flow the team checks; an indented line is inside the group above it.",
    "",
    "## features/search.feature",
    "- Search",
    "  - A guest finds a product by its name",
    "",
    "## tests/checkout.spec.ts",
    "- Checkout",
    "  - A guest pays by card",
    "  - A member reuses a saved card",
    "",
    "## tests/plans.spec.ts",
    "- (no title it could read: the file's name is all there is)",
    "",
  ].join("\n"));
  // A git url is cloned shallowly beside the product's repositories, as ingest clones one, and its commit is said.
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "suite");
  const bare = `${repo}.git`;
  execFileSync("git", ["clone", "-q", "--bare", repo, bare]);
  const cloned = await ingestTests({ source: bare, knowledgeDir });
  assert.ok(existsSync(join(dirname(knowledgeDir), "repos", "shop-e2e", "tests", "checkout.spec.ts")));
  assert.match(await readFile(cloned.file, "utf8"), new RegExp(`\\n- source: ${bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n- commit: [0-9a-f]{7,}\\n`));
  assert.equal(cloned.dir, join(dirname(knowledgeDir), "repos", "shop-e2e"), "where the suite is read from");
  assert.match(cloned.commit ?? "", /^[0-9a-f]{7,}$/);
});

test("the tests file keeps what a read of the whole suite wrote, above the titles, when the titles are listed again", async () => {
  const repo = join(await mkdtemp(join(tmpdir(), "omniqa-suite-")), "shop-e2e");
  await mkdir(join(repo, "tests"), { recursive: true });
  await writeFile(join(repo, "tests", "cart.spec.ts"), "test('A member empties the cart', async () => {});\n");
  const knowledgeDir = join(await mkdtemp(join(tmpdir(), "omniqa-kb-")), ".omniqa", "knowledge");
  const r = await ingestTests({ source: repo, knowledgeDir });
  const titles = await readFile(r.file, "utf8");
  assert.equal(suiteReadOf(titles), undefined);
  const section = `${SUITE_READ_HEADING}\n\n- read from commit abc1234\n- practice: a test deletes only an account it signed up itself`;
  const read = withSuiteRead(titles, section);
  assert.equal(read, titles.replace("\n\n## tests/cart.spec.ts", `\n\n${section}\n\n## tests/cart.spec.ts`));
  assert.equal(suiteReadOf(read), section);
  assert.equal(withSuiteRead(read, `${SUITE_READ_HEADING}\n\n- read from commit def5678`), titles.replace("\n\n## tests/cart.spec.ts", `\n\n${SUITE_READ_HEADING}\n\n- read from commit def5678\n\n## tests/cart.spec.ts`), "a new read takes the old one's place");
  await writeFile(r.file, read);
  await writeFile(join(repo, "tests", "cart.spec.ts"), "test('A member empties the cart', async () => {});\ntest('A guest adds an item', async () => {});\n");
  await ingestTests({ source: repo, knowledgeDir });
  const again = await readFile(r.file, "utf8");
  assert.equal(suiteReadOf(again), section, "listed again, the titles keep the read");
  assert.match(again, /\n- A guest adds an item\n$/);
});
