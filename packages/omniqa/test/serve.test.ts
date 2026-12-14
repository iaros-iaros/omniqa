import { before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, request } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOBS_FILE, openQueue, STATE_FILE } from "@omniqa/core";
import { startServe } from "../src/commands/serve.ts";
import { cleanEnv, linkOmniqa, runCli } from "./helpers.ts";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "omniqa-serve-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes"], dir)).code, 0);
  await writeFile(
    join(dir, "omniqa.config.ts"),
    `import { defineConfig } from "omniqa";
export default defineConfig({ models: { default: { provider: "anthropic", model: "m" } }, changelog: { host: "github", repo: "o/r", webhookSecretEnv: "HOOK_SECRET" } });
`,
  );
});

const push = (ref: string) => JSON.stringify({ ref, before: "a".repeat(40), after: "b".repeat(40), repository: { full_name: "o/r" }, head_commit: { message: "fix: x" }, compare: "https://github.com/o/r/compare/a...b" });
const sign = (body: string, secret = "sec") => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const gh = (body: string, delivery: string, event = "push", secret = "sec") => ({ method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": sign(body, secret) }, body });
const gl = (body: string, uuid: string, event = "Push Hook", token = "sec") => ({ method: "POST", headers: { "content-type": "application/json", "x-gitlab-event": event, "x-gitlab-event-uuid": uuid, "x-gitlab-token": token }, body });

/** Every job in the queue once none is queued or running any more. */
async function settled(file: string) {
  const queue = openQueue(file);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && queue.list().some((j) => j.state === "queued" || j.state === "running")) await new Promise((r) => setTimeout(r, 50));
  const jobs = queue.list();
  queue.close();
  return jobs;
}

test("serve verifies, filters and queues GitHub and GitLab change webhooks once per delivery; a job the pipeline cannot run fails and its change is kept under pendingChanges", async () => {
  const serve = await startServe({ cwd: dir, host: "127.0.0.1", port: 0, workers: 1, env: { ...cleanEnv, HOOK_SECRET: "sec" }, log: () => undefined });
  try {
    const body = push("refs/heads/main");
    const first = await fetch(`${serve.url}/webhooks/github`, gh(body, "d-1"));
    assert.equal(first.status, 202);
    assert.deepEqual(await first.json(), { message: "queued push on o/r as job 1", created: true });
    const again = await fetch(`${serve.url}/webhooks/github`, gh(body, "d-1"));
    assert.deepEqual([again.status, await again.json()], [202, { message: "already queued push on o/r as job 1", created: false }]);
    // The delivery's id is a header nobody signed: the same signed body under another id is the same change, not a second sync.
    const replayed = await fetch(`${serve.url}/webhooks/github`, gh(body, "d-1-sent-again"));
    assert.deepEqual([replayed.status, await replayed.json()], [202, { message: "already queued push on o/r as job 1", created: false }]);
    // A change of another repository under the same secret, and a merge into another branch, are not this product's.
    const other = await fetch(`${serve.url}/webhooks/github`, gh(body.replace('"full_name":"o/r"', '"full_name":"o/elsewhere"'), "d-7"));
    assert.deepEqual([other.status, await other.json()], [202, { message: "ignored", reason: "push in o/elsewhere, not o/r" }]);
    const aside = JSON.stringify({ action: "closed", pull_request: { merged: true, title: "T", html_url: "https://github.com/o/r/pull/2", merge_commit_sha: "d".repeat(40), base: { ref: "release", sha: "a".repeat(40) } }, repository: { full_name: "o/r" } });
    const sideways = await fetch(`${serve.url}/webhooks/github`, gh(aside, "d-8", "pull_request"));
    assert.deepEqual([sideways.status, await sideways.json()], [202, { message: "ignored", reason: "merge into refs/heads/release, not refs/heads/main" }]);
    const bad = await fetch(`${serve.url}/webhooks/github`, gh(body, "d-2", "push", "other"));
    assert.deepEqual([bad.status, await bad.json()], [401, { message: "bad signature" }]);
    const branch = await fetch(`${serve.url}/webhooks/github`, gh(push("refs/heads/feature"), "d-3"));
    assert.deepEqual([branch.status, await branch.json()], [202, { message: "ignored", reason: "push to refs/heads/feature, not refs/heads/main" }]);
    const ping = await fetch(`${serve.url}/webhooks/github`, gh(JSON.stringify({ zen: "x", repository: { full_name: "o/r" } }), "d-4", "ping"));
    assert.deepEqual([ping.status, await ping.json()], [202, { message: "ignored", reason: "ping event" }]);
    const release = JSON.stringify({ action: "published", release: { tag_name: "v1", name: "One", html_url: "https://github.com/o/r/releases/tag/v1" }, repository: { full_name: "o/r" } });
    assert.equal((await fetch(`${serve.url}/webhooks/github`, gh(release, "d-5", "release"))).status, 202);
    const merged = JSON.stringify({ action: "closed", pull_request: { merged: true, title: "T", html_url: "https://github.com/o/r/pull/1", merge_commit_sha: "c".repeat(40), base: { ref: "main", sha: "a".repeat(40) } }, repository: { full_name: "o/r" } });
    const mergedReply = await fetch(`${serve.url}/webhooks/github`, gh(merged, "d-6", "pull_request"));
    assert.equal(mergedReply.status, 202);
    const mergeJob = /^queued merge on o\/r as job (\d+)$/.exec(((await mergedReply.json()) as { message: string }).message)?.[1];
    assert.ok(mergeJob !== undefined);
    // A merge is two deliveries: the merged pull request, and the push it makes on the branch. Both name the commit the
    // branch now stands at: one change, not two syncs of it.
    const itsPush = JSON.stringify({ ref: "refs/heads/main", before: "a".repeat(40), after: "c".repeat(40), repository: { full_name: "o/r" }, head_commit: { message: "Merge pull request #1" }, compare: "https://github.com/o/r/compare/a...c" });
    const twin = await fetch(`${serve.url}/webhooks/github`, gh(itsPush, "d-6-push"));
    assert.deepEqual([twin.status, await twin.json()], [202, { message: `already queued: the merge of the same commit on o/r is job ${mergeJob}`, created: false }]);
    const glBody = JSON.stringify({ object_kind: "push", ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40), project: { path_with_namespace: "g/p", web_url: "https://gitlab.com/g/p" }, commits: [{ title: "fix: y", message: "fix: y" }] });
    // This listener's changelog is the GitHub repository: a GitLab project's push is another product's (a GitLab changelog is listened for below).
    const glFirst = await fetch(`${serve.url}/webhooks/gitlab`, gl(glBody, "u-1"));
    assert.deepEqual([glFirst.status, await glFirst.json()], [202, { message: "ignored", reason: "push in g/p on gitlab, not o/r on github" }]);
    const glBad = await fetch(`${serve.url}/webhooks/gitlab`, gl(glBody, "u-2", "Push Hook", "nope"));
    assert.deepEqual([glBad.status, await glBad.json()], [401, { message: "bad token" }]);
    const notJson = await fetch(`${serve.url}/webhooks/gitlab`, gl("{nope", "u-3"));
    assert.deepEqual([notJson.status, await notJson.json()], [400, { message: "body is not JSON" }]);
    assert.equal((await fetch(`${serve.url}/webhooks/jira`, { method: "POST", body: "{}" })).status, 404);
    const health = await fetch(`${serve.url}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as { ok: boolean }).ok, true);
    const jobs = await settled(join(dir, JOBS_FILE));
    assert.deepEqual(jobs.map((j) => [JSON.parse(j.payload).kind, j.kind, j.state, j.attempts]), [["push", "sync", "failed", 1], ["release", "sync", "failed", 1], ["merge", "sync", "failed", 1]]);
    for (const j of jobs) assert.match(j.eventId, /^github:[0-9a-f]{64}$/, "a change is known by its signed body");
    assert.match(jobs[0]!.error ?? "", /GITHUB_TOKEN is not set/, "no repository on disk, no token: the host cannot be asked");
    assert.match(jobs[1]!.error ?? "", /no earlier commit known for o\/r/);
    assert.deepEqual(JSON.parse(jobs[0]!.payload), { host: "github", repo: "o/r", kind: "push", before: "a".repeat(40), after: "b".repeat(40), ref: "refs/heads/main", title: "fix: x", url: "https://github.com/o/r/compare/a...b" });
  } finally {
    await serve.close();
  }
  const state = JSON.parse(await readFile(join(dir, STATE_FILE), "utf8")) as { version: number; pendingChanges: { eventId: string; kind: string; host: string }[] };
  assert.equal(state.version, 1);
  assert.deepEqual(state.pendingChanges.map((c) => [c.host, c.kind]), [["github", "push"], ["github", "release"], ["github", "merge"]]);
  // A product whose changelog is a GitLab project: its push is queued, by GitLab's token.
  const lab = await fresh();
  await writeFile(join(lab, "omniqa.config.ts"), `import { defineConfig } from "omniqa";\nexport default defineConfig({ models: { default: { provider: "anthropic", model: "m" } }, changelog: { host: "gitlab", repo: "g/p", webhookSecretEnv: "HOOK_SECRET" } });\n`);
  const gitlab = await startServe({ cwd: lab, host: "127.0.0.1", port: 0, workers: 1, env: { ...cleanEnv, HOOK_SECRET: "sec" }, log: () => undefined });
  try {
    const glBody = JSON.stringify({ object_kind: "push", ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40), project: { path_with_namespace: "g/p", web_url: "https://gitlab.com/g/p" }, commits: [{ title: "fix: y", message: "fix: y" }] });
    const queued = await fetch(`${gitlab.url}/webhooks/gitlab`, gl(glBody, "u-1"));
    assert.deepEqual([queued.status, await queued.json()], [202, { message: "queued push on g/p as job 1", created: true }]);
    const jobs = await settled(join(lab, JOBS_FILE));
    assert.match(jobs[0]!.error ?? "", /GITLAB_TOKEN is not set/);
  } finally {
    await gitlab.close();
  }
});

/** A push on o/r as a job of the queue. */
const event = (n: number) => ({ eventId: `d-${n}`, kind: "sync", payload: push("refs/heads/main").replace('"ref":"refs/heads/main",', '"host":"github","repo":"o/r","kind":"push","ref":"refs/heads/main",') });

/** A project of its own with the listener's config: a queue no other test has touched. */
async function fresh(): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "omniqa-serve-"));
  await linkOmniqa(project);
  assert.equal((await runCli(["init", "--yes"], project)).code, 0);
  await writeFile(join(project, "omniqa.config.ts"), await readFile(join(dir, "omniqa.config.ts"), "utf8"));
  return project;
}

test("serve runs one job at a time, whatever --workers says: two syncs in one folder share its work tree, its report file and its index, and each would write over the other's", async () => {
  const lines: string[] = [];
  const serve = await startServe({ cwd: dir, host: "127.0.0.1", port: 0, workers: 3, env: { ...cleanEnv, HOOK_SECRET: "sec" }, log: (line) => lines.push(line) });
  await serve.close();
  assert.deepEqual(lines.filter((line) => line.includes("--workers")), ["--workers 3 is run as 1: the jobs of a project run one after the other, since two syncs in one folder share its work tree, its report file and its index"]);
});

/** A sender that never ends its body: what it is answered, and whether its connection was closed, within three seconds. */
async function endless(url: string, headers: Record<string, string>, megabytes: boolean): Promise<{ status?: number; closed: boolean }> {
  const sent = request(url, { method: "POST", headers: { "content-type": "application/json", "transfer-encoding": "chunked", ...headers } });
  const megabyte = Buffer.alloc(1024 * 1024, "a");
  sent.write("{");
  const writing = megabytes ? setInterval(() => sent.write(megabyte), 5) : undefined;
  try {
    return await new Promise<{ status?: number; closed: boolean }>((resolve) => {
      let status: number | undefined;
      const timer = setTimeout(() => resolve({ status, closed: false }), 3000);
      sent.on("response", (response) => {
        status = response.statusCode;
        response.resume();
      });
      sent.on("close", () => {
        clearTimeout(timer);
        resolve({ status, closed: true });
      });
      sent.on("error", () => undefined);
    });
  } finally {
    clearInterval(writing);
    sent.destroy();
  }
}
/** A signature of the right shape that signs nothing: all a sender without the secret can offer. */
const SHAPED = { "x-hub-signature-256": `sha256=${"0".repeat(64)}` };

test("a webhook body may be as large as GitHub sends one (25 MB): a push with many commits was answered 413 at 1 MB and its sync never started", async () => {
  const serve = await startServe({ cwd: dir, host: "127.0.0.1", port: 0, workers: 1, env: { ...cleanEnv, HOOK_SECRET: "sec" }, log: () => undefined });
  try {
    const big = JSON.stringify({ ref: "refs/heads/feature", before: "a".repeat(40), after: "b".repeat(40), repository: { full_name: "o/r" }, commits: [{ message: "x".repeat(3 * 1024 * 1024) }] });
    const r = await fetch(`${serve.url}/webhooks/github`, gh(big, "d-big"));
    assert.deepEqual([r.status, await r.json()], [202, { message: "ignored", reason: "push to refs/heads/feature, not refs/heads/main" }]);
  } finally {
    await serve.close();
  }
});

test("a sender the listener cannot verify is owed little: no body is read without a signature or a token to check it against, one over the limit is answered 413, one that is not sent in time 408, and each connection is closed; closing the listener does not wait for a sender", async () => {
  const serve = await startServe({ cwd: dir, host: "127.0.0.1", port: 0, workers: 1, bodyMs: 400, env: { ...cleanEnv, HOOK_SECRET: "sec" }, log: () => undefined });
  try {
    // No signature at all, a token that is not the secret: answered before a byte of the body is kept.
    assert.deepEqual(await endless(`${serve.url}/webhooks/github`, {}, true), { status: 401, closed: true });
    assert.deepEqual(await endless(`${serve.url}/webhooks/gitlab`, { "x-gitlab-token": "nope" }, true), { status: 401, closed: true });
    // A body that says it is over the limit is not read; one that only turns out to be is dropped where it passes it.
    // Written by hand: a client of the runtime's own sends the length of the body it was given, whatever the header says.
    const declared = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(new URL(serve.url).port), "127.0.0.1", () => socket.write(`POST /webhooks/github HTTP/1.1\r\nhost: 127.0.0.1\r\nx-hub-signature-256: ${SHAPED["x-hub-signature-256"]}\r\ncontent-length: ${26 * 1024 * 1024}\r\n\r\nx`));
      socket.once("data", (chunk) => {
        socket.destroy();
        resolve(String(chunk).split("\r\n")[0] as string);
      });
      socket.once("error", reject);
    });
    assert.match(declared, /^HTTP\/1\.1 413 /);
    assert.deepEqual(await endless(`${serve.url}/webhooks/github`, SHAPED, true), { status: 413, closed: true });
    // A sender a few bytes into its body that sends no more: it held the connection until the server's own five minutes.
    assert.deepEqual(await endless(`${serve.url}/webhooks/github`, SHAPED, false), { status: 408, closed: true });
    assert.equal((await fetch(`${serve.url}/healthz`)).status, 200, "the listener is still there");
    // A body under the limit whose character of several bytes falls on a chunk boundary is the same bytes GitHub signed.
    const body = push("refs/heads/feature").replace("fix: x", "fix: é");
    const at = Buffer.from(body).indexOf(Buffer.from("é")) + 1;
    const split = request(`${serve.url}/webhooks/github`, { method: "POST", headers: gh(body, "d-split").headers });
    const answered = new Promise<number | undefined>((resolve) => split.on("response", (response) => resolve(response.resume().statusCode)));
    split.write(Buffer.from(body).subarray(0, at));
    await new Promise((r) => setTimeout(r, 50));
    split.end(Buffer.from(body).subarray(at));
    assert.equal(await answered, 202);
    // Closing the listener while a sender sits a few bytes into its body returns: it waited for that connection to end.
    const idle = request(`${serve.url}/webhooks/github`, { method: "POST", headers: { "content-type": "application/json", "transfer-encoding": "chunked", ...SHAPED } });
    idle.on("error", () => undefined);
    idle.write("{");
    await new Promise((r) => setTimeout(r, 100));
    const closed = await Promise.race([serve.close().then(() => "closed"), new Promise((r) => setTimeout(() => r("still open"), 300))]);
    idle.destroy();
    assert.equal(closed, "closed");
  } finally {
    await serve.close().catch(() => undefined);
  }
});

test("a job that was running when the listener stopped is run again by the next one; past its attempts it is failed with the reason and its change kept, not left running for good", async () => {
  const project = await fresh();
  const file = join(project, JOBS_FILE);
  // A listener that died in the middle of two jobs: the rows say running, and nobody runs them. The second had been tried twice.
  const left = openQueue(file);
  left.enqueue(event(1));
  left.enqueue(event(2));
  left.claim();
  left.claim();
  left.update(2, "failed", "boom");
  left.retry(2);
  left.claim();
  assert.deepEqual(left.list().map((j) => [j.state, j.attempts]), [["running", 1], ["running", 2]]);
  left.close();
  const serve = await startServe({ cwd: project, host: "127.0.0.1", port: 0, workers: 1, env: { ...cleanEnv, HOOK_SECRET: "sec" }, log: () => undefined });
  try {
    const jobs = await settled(file);
    assert.deepEqual(jobs.map((j) => [j.eventId, j.state, j.attempts]), [["d-1", "failed", 2], ["d-2", "failed", 2]]);
    assert.match(jobs[0]!.error ?? "", /GITHUB_TOKEN is not set/, "run again, and failed by the pipeline this time");
    assert.equal(jobs[1]!.error, "the listener stopped while this job ran");
  } finally {
    await serve.close();
  }
  const state = JSON.parse(await readFile(join(project, STATE_FILE), "utf8")) as { pendingChanges: { eventId: string }[] };
  assert.deepEqual(state.pendingChanges.map((c) => c.eventId).toSorted(), ["d-1", "d-2"]);
});

test("a listener that cannot have its port leaves the queue as it found it: the job the listener already there is running stays that listener's", async () => {
  const project = await fresh();
  const file = join(project, JOBS_FILE);
  const first = openQueue(file);
  first.enqueue(event(1));
  first.claim();
  first.close();
  // The first listener holds the port, and is in the middle of that job.
  const held = createServer();
  await new Promise<void>((resolve) => void held.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(startServe({ cwd: project, host: "127.0.0.1", port: (held.address() as AddressInfo).port, workers: 1, env: { ...cleanEnv, HOOK_SECRET: "sec" }, log: () => undefined }), { code: "EADDRINUSE" });
  } finally {
    held.close();
  }
  const after = openQueue(file);
  assert.deepEqual(after.list().map((j) => [j.state, j.attempts, j.error]), [["running", 1, undefined]]);
  after.close();
  assert.deepEqual((JSON.parse(await readFile(join(project, STATE_FILE), "utf8")) as { pendingChanges?: unknown[] }).pendingChanges ?? [], [], "and its change is not marked as pending");
});

test("serve needs a changelog or a visual schedule, and the webhooks a secret", async () => {
  const bare = await mkdtemp(join(tmpdir(), "omniqa-serve-"));
  await linkOmniqa(bare);
  assert.equal((await runCli(["init", "--yes"], bare)).code, 0);
  await assert.rejects(startServe({ cwd: bare, host: "127.0.0.1", port: 0, workers: 1, env: cleanEnv, log: () => undefined }), { message: "nothing to serve: no changelog in omniqa.config.ts (changelog.host, changelog.repo) for the change webhooks, and no schedule: in .omniqa/visual-pages.yaml for the visual tests" });
  const serve = await startServe({ cwd: dir, host: "127.0.0.1", port: 0, workers: 1, env: cleanEnv, log: () => undefined });
  try {
    const r = await fetch(`${serve.url}/webhooks/github`, gh(push("refs/heads/main"), "d-9"));
    assert.deepEqual([r.status, await r.json()], [401, { message: "HOOK_SECRET is not set; the webhook needs it" }]);
  } finally {
    await serve.close();
  }
});

test("omniqa serve is in the usage and has its own help", async () => {
  assert.match((await runCli(["--help"])).stdout, /\n  serve\s+Change webhooks for the changelog, and the visual tests on their schedule \(see omniqa serve --help\)\n/);
  const help = await runCli(["serve", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /POST \/webhooks\/github, POST \/webhooks\/gitlab; GET \/healthz/);
  const bad = await runCli(["serve", "--bogus"]);
  assert.equal(bad.code, 1);
});

test("a job on a repository the project has on disk runs the pipeline and records the sync", async () => {
  const { fixtureRepo } = await import("../../core/test/dissect-fixture.ts");
  const { fakeModelServer, fakeProject, gitIn } = await import("./helpers.ts");
  const { basename } = await import("node:path");
  const { readState } = await import("@omniqa/core");
  const models = await fakeModelServer();
  const repo = await fixtureRepo();
  await gitIn(repo, "init", "-q", "-b", "main");
  await gitIn(repo, "config", "user.name", "T");
  await gitIn(repo, "config", "user.email", "t@t.test");
  await gitIn(repo, "add", "-A");
  await gitIn(repo, "commit", "-q", "-m", "init");
  const c1 = await gitIn(repo, "rev-parse", "HEAD");
  const name = basename(repo);
  const project = await fakeProject("https://shop.test", models);
  try {
    await writeFile(join(project, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: https://shop.test, explore: true }\nrepos: [${JSON.stringify(repo)}]\n`);
    await writeFile(join(project, "omniqa.config.ts"), `import { defineConfig } from "omniqa";
export default defineConfig({ models: { default: { provider: "openai-compatible", model: "fake", baseUrl: ${JSON.stringify(models.url)}, apiKeyEnv: "OPENAI_API_KEY" } }, changelog: { host: "github", repo: "o/${name}", webhookSecretEnv: "HOOK_SECRET" } });
`);
    assert.equal((await runCli(["ingest", repo], project)).code, 0);
    await writeFile(join(repo, "README.md"), "# changed\n");
    await gitIn(repo, "add", "-A");
    await gitIn(repo, "commit", "-q", "-m", "docs: readme");
    const c2 = await gitIn(repo, "rev-parse", "HEAD");
    const lines: string[] = [];
    const serve = await startServe({ cwd: project, host: "127.0.0.1", port: 0, workers: 1, env: { ...cleanEnv, HOOK_SECRET: "sec", OPENAI_API_KEY: "fake" }, log: (l) => lines.push(l) });
    try {
      const body = JSON.stringify({ ref: "refs/heads/main", before: c1, after: c2, repository: { full_name: `o/${name}` }, head_commit: { message: "docs: readme" } });
      assert.equal((await fetch(`${serve.url}/webhooks/github`, gh(body, "d-local"))).status, 202);
      const jobs = await settled(join(project, JOBS_FILE));
      assert.deepEqual(jobs.map((j) => [j.eventId.replace(/[0-9a-f]{64}$/, "<body>"), j.state]), [["github:<body>", "done"]]);
    } finally {
      await serve.close();
    }
    assert.ok(lines.some((l) => new RegExp(`^job 1: sync: push on o/${name} \\(${c1.slice(0, 7)}\\.\\.${c2.slice(0, 7)}\\): 1 commit, 1 file`).test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith("job 1: impact: 0 sections, 0 routes, 0 pages, 0 endpoints, 0 cases; 1 unmapped file")), lines.join("\n"));
    assert.ok(lines.includes("job 1: omniqa persist: no commit yet (commit the project first); nothing persisted"), lines.join("\n"));
    const state = await readState(project);
    assert.deepEqual([state.pendingChanges.length, state.changelog?.syncs.length, state.changelog?.syncs[0]?.kind, state.changelog?.lastSeen[name]], [0, 1, "push", c2]);
  } finally {
    await models.close();
  }
});
