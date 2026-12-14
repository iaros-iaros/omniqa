import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "./sqlite.ts";

export const JOBS_FILE = join(".omniqa", "jobs.sqlite");

export type JobState = "queued" | "running" | "done" | "failed";

export interface Job {
  id: number;
  /** The vendor's delivery id: a webhook delivered twice is queued once. */
  eventId: string;
  /** What the worker runs: `sync` for a change event (the changelog pipeline, which updates the knowledge and the tests). */
  kind: string;
  /** The job's input as JSON, e.g. a ChangeEvent. */
  payload: string;
  state: JobState;
  attempts: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Queue {
  enqueue(job: { eventId: string; kind: string; payload: string }): Job & { created: boolean };
  /** The oldest queued job, now running with one more attempt; undefined when none is queued. */
  claim(): Job | undefined;
  update(id: number, state: JobState, error?: string): void;
  get(id: number): Job | undefined;
  list(): Job[];
  /** Failed jobs with fewer than `maxAttempts` attempts go back to queued; returns how many. */
  retry(maxAttempts: number): number;
  close(): void;
}

interface Row {
  id: number;
  event_id: string;
  kind: string;
  payload: string;
  state: JobState;
  attempts: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const now = () => new Date().toISOString();

function toJob(row: Row): Job {
  const job: Job = { id: row.id, eventId: row.event_id, kind: row.kind, payload: row.payload, state: row.state, attempts: row.attempts, createdAt: row.created_at, updatedAt: row.updated_at };
  if (row.error !== null) job.error = row.error;
  return job;
}

/** The serve queue: one SQLite file, WAL so the webhook listener and the workers share it without blocking each other. */
export function openQueue(file: string): Queue {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  // ponytail: the ticket-bot table (tracker, ticket_id) is dropped on sight; a real migration table when a second schema change comes.
  const columns = (db.prepare("PRAGMA table_info(jobs)").all() as unknown as { name: string }[]).map((c) => c.name);
  if (columns.includes("ticket_id")) db.exec("DROP TABLE jobs");
  db.exec(SCHEMA);
  const byId = db.prepare("SELECT * FROM jobs WHERE id = ?");
  const get = (id: number): Job | undefined => {
    const row = byId.get(id) as unknown as Row | undefined;
    return row === undefined ? undefined : toJob(row);
  };
  return {
    enqueue(j) {
      const stamp = now();
      const result = db.prepare("INSERT OR IGNORE INTO jobs (event_id, kind, payload, state, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?)").run(j.eventId, j.kind, j.payload, stamp, stamp);
      const row = db.prepare("SELECT * FROM jobs WHERE event_id = ?").get(j.eventId) as unknown as Row;
      return { ...toJob(row), created: result.changes > 0 };
    },
    claim() {
      // BEGIN IMMEDIATE takes the write lock first, so two workers never claim the same row.
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare("UPDATE jobs SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE id = (SELECT id FROM jobs WHERE state = 'queued' ORDER BY id LIMIT 1) RETURNING *").get(now()) as unknown as Row | undefined;
        db.exec("COMMIT");
        return row === undefined ? undefined : toJob(row);
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    update(id, state, error) {
      db.prepare("UPDATE jobs SET state = ?, error = ?, updated_at = ? WHERE id = ?").run(state, error ?? null, now(), id);
    },
    get,
    list: () => (db.prepare("SELECT * FROM jobs ORDER BY id").all() as unknown as Row[]).map(toJob),
    retry: (maxAttempts) => Number(db.prepare("UPDATE jobs SET state = 'queued', updated_at = ? WHERE state = 'failed' AND attempts < ?").run(now(), maxAttempts).changes),
    close: () => db.close(),
  };
}

export type JobHandler = (job: Job) => Promise<void>;

export interface WorkerOptions {
  /** How long an idle worker sleeps before looking again. Default 1000. */
  pollMs?: number;
  /** Aborting stops the loops after their current job. */
  signal: AbortSignal;
  log?: (line: string) => void;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/** `count` loops over the queue: claim, run the handler, mark done or failed with the error message. Resolves when the signal aborts and every loop has finished its job. */
export async function runWorkers(queue: Queue, count: number, handler: JobHandler, o: WorkerOptions): Promise<void> {
  const log = o.log ?? (() => undefined);
  // ponytail: workers poll the table; a notify channel (EventEmitter from enqueue) would wake them sooner if the poll interval ever matters.
  const loop = async () => {
    while (!o.signal.aborted) {
      const job = queue.claim();
      if (job === undefined) {
        await sleep(o.pollMs ?? 1000, o.signal);
        continue;
      }
      log(`job ${job.id}: ${job.kind} (attempt ${job.attempts})`);
      try {
        await handler(job);
        queue.update(job.id, "done");
        log(`job ${job.id}: done`);
      } catch (err) {
        const message = (err as Error).message;
        queue.update(job.id, "failed", message);
        log(`job ${job.id}: failed: ${message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: count }, loop));
}
