import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JOBS_FILE, openQueue, runWorkers, type Job } from "../src/queue.ts";
import { DatabaseSync } from "../src/sqlite.ts";

async function fresh() {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-queue-"));
  return { file: join(dir, "jobs.sqlite"), queue: openQueue(join(dir, "jobs.sqlite")) };
}

const job = (n: number) => ({ eventId: `d${n}`, kind: "sync", payload: JSON.stringify({ repo: "o/r", n }) });

test("JOBS_FILE lives under .omniqa", () => {
  assert.equal(JOBS_FILE, join(".omniqa", "jobs.sqlite"));
});

test("enqueue is idempotent on the event id", async () => {
  const { queue } = await fresh();
  const first = queue.enqueue(job(1));
  assert.equal(first.created, true);
  assert.equal(first.id, 1);
  assert.equal(first.state, "queued");
  assert.equal(first.attempts, 0);
  assert.equal(first.kind, "sync");
  assert.equal(first.payload, JSON.stringify({ repo: "o/r", n: 1 }));
  const again = queue.enqueue(job(1));
  assert.equal(again.created, false);
  assert.equal(again.id, 1);
  assert.equal(queue.list().length, 1);
  queue.close();
});

test("claim takes the oldest queued job once, counting the attempt", async () => {
  const { queue } = await fresh();
  queue.enqueue(job(1));
  queue.enqueue(job(2));
  const claimed = queue.claim();
  assert.equal(claimed?.id, 1);
  assert.equal(claimed?.state, "running");
  assert.equal(claimed?.attempts, 1);
  assert.equal(queue.claim()?.id, 2);
  assert.equal(queue.claim(), undefined);
  queue.close();
});

test("update records the state and the error, retry re-queues failed jobs under the attempt cap", async () => {
  const { queue, file } = await fresh();
  queue.enqueue(job(1));
  queue.claim();
  queue.update(1, "failed", "boom");
  assert.equal(queue.get(1)?.error, "boom");
  assert.equal(queue.retry(2), 1);
  assert.equal(queue.get(1)?.state, "queued");
  queue.claim();
  queue.update(1, "failed", "again");
  assert.equal(queue.retry(2), 0);
  assert.equal(queue.get(1)?.state, "failed");
  const second = openQueue(file);
  assert.equal(second.list()[0]?.attempts, 2);
  second.close();
  queue.close();
});

test("the queue module loads node:sqlite without the ExperimentalWarning", async () => {
  const url = new URL("../src/queue.ts", import.meta.url).href;
  const script = `await import(${JSON.stringify(url)}); process.emitWarning("still printed", "DeprecationWarning");`;
  const { stderr } = await new Promise<{ stderr: string }>((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", script], { cwd: fileURLToPath(new URL(".", import.meta.url)) }, (err, _stdout, errOut) => (err ? reject(err) : resolve({ stderr: errOut })));
  });
  assert.match(stderr, /DeprecationWarning: still printed/);
  assert.doesNotMatch(stderr, /ExperimentalWarning/);
});

test("runWorkers runs every queued job once and records failures", async () => {
  const { queue } = await fresh();
  for (const n of [1, 2, 3]) queue.enqueue(job(n));
  const seen: number[] = [];
  const controller = new AbortController();
  const done = runWorkers(
    queue,
    2,
    async (j: Job) => {
      seen.push(j.id);
      if (j.id === 2) throw new Error("boom");
      await new Promise((r) => setTimeout(r, 20));
    },
    { pollMs: 10, signal: controller.signal },
  );
  const deadline = Date.now() + 5000;
  while (queue.list().some((j) => j.state === "queued" || j.state === "running") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  await done;
  assert.deepEqual(seen.toSorted(), [1, 2, 3]);
  assert.deepEqual(queue.list().map((j) => [j.id, j.state, j.error]), [[1, "done", undefined], [2, "failed", "boom"], [3, "done", undefined]]);
  queue.close();
});

test("a ticket-bot queue file of an older OmniQA is dropped on open and the new schema takes over", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-queue-"));
  const file = join(dir, "jobs.sqlite");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, tracker TEXT NOT NULL, ticket_id TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
  old.prepare("INSERT INTO jobs (event_id, tracker, ticket_id, state, created_at, updated_at) VALUES ('d-0', 'github', 'o/r#1', 'done', 't', 't')").run();
  old.close();
  const queue = openQueue(file);
  assert.deepEqual(queue.list(), []);
  assert.equal(queue.enqueue(job(1)).created, true);
  assert.equal(queue.get(1)?.kind, "sync");
  queue.close();
});
