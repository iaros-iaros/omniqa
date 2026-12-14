import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistOutcome, selectGitHost } from "../src/commands/persist.ts";
import { changeSource } from "../src/sync.ts";
import { gitIn, gitProject } from "./helpers.ts";

test("persistence skips a folder that is no repository, a repository with no commit yet (what omniqa init makes) and one without a remote, each with one line and exit 0", async () => {
  const run = async (cwd: string) => {
    const lines: string[] = [];
    await writeFile(join(cwd, "plan.md"), "# plan\n");
    const r = await persistOutcome({ cwd, paths: ["plan.md"], title: () => "test: plan", body: "", scheduled: false, env: {}, out: (l) => lines.push(l) });
    return { code: r.code, lines };
  };
  const plain = await mkdtemp(join(tmpdir(), "omniqa-persist-"));
  assert.deepEqual(await run(plain), { code: 0, lines: ["omniqa persist: not a git repository; nothing persisted"] });
  const unborn = await mkdtemp(join(tmpdir(), "omniqa-persist-"));
  await gitIn(unborn, "init", "-q", "-b", "main");
  assert.deepEqual(await run(unborn), { code: 0, lines: ["omniqa persist: no commit yet (commit the project first); nothing persisted"] });
  // And a repository without a remote: a commit it could push nowhere, or (on main, a protected branch) a pull request it
  // had nowhere to open, exited 1 over green tests. What changed stays in the work tree.
  await gitIn(unborn, "config", "user.name", "T");
  await gitIn(unborn, "config", "user.email", "t@t.test");
  await writeFile(join(unborn, "README.md"), "# demo\n");
  await gitIn(unborn, "add", "README.md");
  await gitIn(unborn, "commit", "-q", "-m", "init");
  assert.deepEqual(await run(unborn), { code: 0, lines: ["omniqa persist: no remote yet (git remote add origin <url>, then git push); nothing persisted: what changed is in the work tree"] });
  assert.deepEqual([await gitIn(unborn, "log", "-1", "--format=%s"), await gitIn(unborn, "status", "--porcelain")], ["init", "?? plan.md"]);
});

test("a GitLab job whose push is refused while GITLAB_TOKEN is not set says so: a protected variable reaches only protected branches, and GitLab's own refusal reads as a wrong token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-persist-"));
  await writeFile(join(dir, "omniqa.config.ts"), 'export default { models: { default: { provider: "anthropic", model: "m" } } };\n');
  await writeFile(join(dir, "plan.md"), "# plan\n");
  await gitProject(dir);
  // Nowhere to push to: git's refusal stands in for the server's "Access denied".
  await gitIn(dir, "remote", "set-url", "--push", "origin", join(dir, "nowhere.git"));
  let n = 0;
  const refused = async (env: NodeJS.ProcessEnv): Promise<string> => {
    await writeFile(join(dir, "plan.md"), `# plan ${n++}\n`);
    const lines: string[] = [];
    const r = await persistOutcome({ cwd: dir, paths: ["plan.md"], title: () => "test: plan", body: "", scheduled: false, env, out: (l) => lines.push(l) });
    assert.deepEqual([r.code, lines], [1, [`omniqa persist: ${r.error}`]]);
    return r.error!;
  };
  const hint = "; GITLAB_TOKEN is not set in this job (Settings → CI/CD → Variables): a variable marked Protected reaches only the pipelines of protected branches and tags";
  const inJob = await refused({ GITLAB_CI: "true" });
  assert.match(inJob, /^git push failed: /);
  assert.ok(inJob.endsWith(hint), inJob);
  assert.ok(!(await refused({ GITLAB_CI: "true", GITLAB_TOKEN: "t0k" })).includes("GITLAB_TOKEN"), "a job that has the token: the refusal as it came");
  assert.ok(!(await refused({})).includes("GITLAB_TOKEN"), "no GitLab job");
});

test("a GitLab the config gives no address is the one the project is on, never gitlab.com for a project elsewhere, where its token would be sent: the tests' repository by its remote, the product's by its repos: url, a GitLab job by its own server", async (t) => {
  const asked: { url: string; token: string | null }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(url), token: new Headers(init?.headers).get("private-token") });
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  /** Where a project with this remote and these settings looks for its open merge request; undefined where it knows no host. */
  const where = async (remote: string, gitHosts: Record<string, unknown>, env: NodeJS.ProcessEnv = {}): Promise<string | undefined> => {
    const dir = await mkdtemp(join(tmpdir(), "omniqa-host-"));
    await gitIn(dir, "init", "-q", "-b", "main");
    await gitIn(dir, "remote", "add", "origin", remote);
    asked.length = 0;
    const host = await selectGitHost({ gitHosts } as never, dir, { GITLAB_TOKEN: "its-token", ...env });
    if (host === undefined) return undefined;
    await host.findPullRequest({ repoDir: dir, branch: "x" });
    assert.deepEqual(asked.map((call) => call.token), ["its-token"]);
    return asked[0]?.url;
  };
  const request = "merge_requests?state=opened&source_branch=x&per_page=1";
  assert.equal(await where("git@gitlab.example.test:team/qa.git", {}), `https://gitlab.example.test/api/v4/projects/team%2Fqa/${request}`);
  assert.equal(await where("git@gitlab.example.test:team/qa.git", { gitlab: { tokenEnv: "GITLAB_TOKEN" } }), `https://gitlab.example.test/api/v4/projects/team%2Fqa/${request}`, "settings that name no address");
  // A job says its server as it is, its port with it, and its remote is on GitLab whatever the host is called.
  assert.equal(await where("https://gitlab.example.test:8443/team/qa.git", {}, { GITLAB_CI: "true", CI_SERVER_URL: "https://gitlab.example.test:8443" }), `https://gitlab.example.test:8443/api/v4/projects/team%2Fqa/${request}`);
  assert.equal(await where("git@code.example.test:team/qa.git", {}, { GITLAB_CI: "true", CI_SERVER_URL: "https://code.example.test" }), `https://code.example.test/api/v4/projects/team%2Fqa/${request}`);
  assert.equal(await where("git@code.example.test:team/qa.git", {}), undefined, "outside a job a host of another name is no host that is known");
  // The address the config gives stands, and gitlab.com's projects are asked on gitlab.com.
  assert.equal(await where("git@gitlab.example.test:team/qa.git", { gitlab: { url: "https://code.example.test" } }, { GITLAB_CI: "true", CI_SERVER_URL: "https://gitlab.example.test" }), `https://code.example.test/api/v4/projects/team%2Fqa/${request}`);
  assert.equal(await where("git@gitlab.com:team/qa.git", {}), `https://gitlab.com/api/v4/projects/team%2Fqa/${request}`);
  // The product's repository, which a sync reads: the host of its repos: url.
  const sync = { config: { gitHosts: {}, changelog: { host: "gitlab", repo: "team/web", tokenEnv: "PRODUCT_REPO_TOKEN" } }, product: { repos: ["../docs", "git@gitlab.example.test:team/web.git"] }, env: { GITLAB_TOKEN: "its-token" } };
  asked.length = 0;
  await changeSource(sync as never).releases("team/web", "2000-01-01");
  assert.deepEqual(asked, [{ url: "https://gitlab.example.test/api/v4/projects/team%2Fweb/releases?per_page=50", token: "its-token" }]);
});
