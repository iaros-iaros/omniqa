import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { isScheduled, JOBS_FILE, loadConfig, openQueue, readVisualPages, recordPendingChange, runWorkers, secretMatches, signatureMatches, VISUAL_PAGES_FILE, type ChangeEvent, type ChangelogConfig, type ParsedChange } from "@omniqa/core";
import { parseChangeEvent as parseGitHub } from "@omniqa/github";
import { parseChangeEvent as parseGitLab } from "@omniqa/gitlab";
import { posix } from "../devices.ts";
import { runSync } from "../sync.ts";
import { DEFAULT_REPORT_PORT, startVisualSchedule } from "../visual-schedule.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa serve [options]

  The change listener, where omniqa.config.ts has a changelog: receives the product's change webhooks from GitHub (push to
  the changelog branch, release published, pull request merged) or GitLab (Push Hook on the branch, Release Hook, Merge
  Request Hook merged), verifies each delivery with the secret named by changelog.webhookSecretEnv, queues one sync job per
  delivery (.omniqa/jobs.sqlite, idempotent on the delivery id) and runs the workers: each job runs the changelog pipeline
  (omniqa sync) and persists what it changed. A job the pipeline cannot run keeps its change under pendingChanges in
  .omniqa/state.json for omniqa sync to drain. Routes: POST /webhooks/github, POST /webhooks/gitlab; GET /healthz.

  The visual tests' schedule, where .omniqa/visual-pages.yaml has one and scope.visual is on: at each project's times of
  day its pages are checked as omniqa test visual --project <name> checks them, one run at a time; a time this machine
  slept through is skipped. The times are on the clock of the file's timezone: (Europe/Berlin), else of this machine.
  Each run's report is served with Accept on 127.0.0.1, or behind OMNIQA_REPORT_PASSWORD at the https address
  OMNIQA_REPORT_URL, and one Slack message goes to notify.webhookEnv (SLACK_WEBHOOK_URL) with the counts and a button to
  the report; a run that could not happen says why instead.

  --port <n>            port of the change webhooks (default: 8787)
  --host <addr>         address the change webhooks bind, and the reports where OMNIQA_REPORT_PASSWORD is set
                        (default: 0.0.0.0)
  --report-port <n>     port of the visual reports (default: ${DEFAULT_REPORT_PORT})
  --report-host <addr>  address the visual reports bind (default: 127.0.0.1, or --host where OMNIQA_REPORT_PASSWORD is
                        set): 0.0.0.0 in a container whose port is published on the machine's 127.0.0.1
  --workers <n>         kept for older command lines: the jobs of a project run one after the other (two syncs in one
                        folder share its work tree, its report file and its index)
`;

const OPTIONS = {
  port: { type: "string" },
  host: { type: "string" },
  "report-port": { type: "string" },
  "report-host": { type: "string" },
  workers: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export const DEFAULT_PORT = 8787;

export interface ServeOptions {
  cwd: string;
  host: string;
  /** 0 picks a free port. */
  port: number;
  workers: number;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** How long a sender has to send its body (default BODY_MS). */
  bodyMs?: number;
  /** The visual reports' port (default DEFAULT_REPORT_PORT); 0 picks a free one. */
  reportPort?: number;
  /** Where the visual reports bind, with a password or without (default: 127.0.0.1, or `host` where a password is set). */
  reportHost?: string;
  /** The visual schedule's clock and how often it is read, in ms: for tests. */
  now?: () => Date;
  tickMs?: number;
}

/** GitHub's own cap on a webhook's payload: a push of many commits is megabytes, and at 1 MB its sync never started. */
const MAX_BODY = 25 * 1024 * 1024;
/** How long a sender has to send its body. Past it the connection is closed: the server's own limit is five minutes. */
const BODY_MS = 30_000;
/** The bodies read at once: what the listener holds at most of senders it has not verified yet (MAX_READING × MAX_BODY). */
const MAX_READING = 8;

/** How long a connection stays open after a body over the limit was answered: long enough for the sender to read the answer. */
const LINGER_MS = 1000;
/** How long after a change its other delivery (a merge's push, a push's merge) is taken for the same change. */
const TWIN_MS = 15 * 60_000;

/**
 * The request's body, MAX_BODY bytes at most: the listener answers before it knows who is sending, so past the limit
 * nothing is kept. What still arrives is read and dropped, because a connection closed on what its sender is still writing
 * may lose the answer on the way; the caller closes it LINGER_MS after it answered. The bytes are put together before they
 * are read as text, so a character of several bytes that falls on a chunk boundary is the character the sender signed.
 */
function readBody(req: IncomingMessage, ms: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    const refuse = (status: number, message: string): void => {
      chunks = [];
      size = MAX_BODY + 1;
      reject(Object.assign(new Error(message), { status }));
    };
    const timer = setTimeout(() => refuse(408, "body not sent in time"), ms);
    req.on("data", (chunk: Buffer) => {
      if (size > MAX_BODY) return;
      size += chunk.length;
      if (size <= MAX_BODY) return void chunks.push(chunk);
      clearTimeout(timer);
      refuse(413, "body too large");
    });
    req.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString());
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

type Headers = Record<string, string | undefined>;

/** Both hosts are served whatever changelog.host says, against the same secret. ponytail: one secret; per-host secrets when someone runs both hosts at once. */
const HOSTS: Record<ChangeEvent["host"], { verify(secret: string, headers: Headers, body: string): string | undefined; parse(headers: Headers, body: string): ParsedChange }> = {
  github: { verify: (secret, headers, body) => (signatureMatches(secret, body, headers["x-hub-signature-256"]) ? undefined : "bad signature"), parse: parseGitHub },
  gitlab: { verify: (secret, headers) => (secretMatches(secret, headers["x-gitlab-token"]) ? undefined : "bad token"), parse: parseGitLab },
};

/**
 * Start what the project has: the change listener and its workers where omniqa.config.ts has a changelog, the visual tests'
 * schedule and their reports where .omniqa/visual-pages.yaml has one. `url` is the listener's, `reports` the reports' server
 * on this machine; `lines` say what the schedule runs. `close` stops taking webhooks, lets running jobs finish and closes the queue, and stops a visual run that goes on.
 */
export async function startServe(o: ServeOptions): Promise<{ url?: string; reports?: string; lines: string[]; close(): Promise<void> }> {
  const config = await loadConfig(o.cwd);
  const pages = config.scope.visual ? await readVisualPages(o.cwd) : undefined;
  const schedule = Object.fromEntries(Object.entries(pages?.schedule ?? {}).filter(([, times]) => times.length > 0));
  if (config.changelog === undefined && Object.keys(schedule).length === 0) throw new Error(`nothing to serve: no changelog in omniqa.config.ts (changelog.host, changelog.repo) for the change webhooks, and no schedule: in ${posix(VISUAL_PAGES_FILE)} for the visual tests`);
  // The schedule's times are on the clock of the machine that wrote them, whichever runs them (a container is on UTC): the
  // process takes that clock, and so does the browser it starts.
  if (Object.keys(schedule).length > 0 && pages?.timezone !== undefined) process.env.TZ = pages.timezone;
  const visual = Object.keys(schedule).length === 0 ? undefined : await startVisualSchedule({ cwd: o.cwd, env: o.env, config, schedule, host: o.host, ...(o.reportHost === undefined ? {} : { reportHost: o.reportHost }), port: o.reportPort ?? DEFAULT_REPORT_PORT, log: o.log, ...(o.now === undefined ? {} : { now: o.now }), ...(o.tickMs === undefined ? {} : { tickMs: o.tickMs }) });
  let webhooks: Awaited<ReturnType<typeof listen>> | undefined;
  try {
    webhooks = config.changelog === undefined ? undefined : await listen(o, config.changelog);
  } catch (err) {
    await visual?.close();
    throw err;
  }
  return {
    ...(webhooks === undefined ? {} : { url: webhooks.url }),
    ...(visual === undefined ? {} : { reports: visual.url }),
    lines: visual?.lines ?? [],
    async close() {
      await webhooks?.close();
      await visual?.close();
    },
  };
}

/** The change listener and its workers; `close` stops taking webhooks, lets running jobs finish and closes the queue. */
async function listen(o: ServeOptions, changelog: ChangelogConfig): Promise<{ url: string; close(): Promise<void> }> {
  const branchRef = `refs/heads/${changelog.branch}`;
  const queue = openQueue(join(o.cwd, JOBS_FILE));
  const controller = new AbortController();
  let reading = 0;

  const server = createServer(async (req, res) => {
    const reply = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "GET" && path === "/healthz") {
      const jobs = queue.list();
      const count = (state: string) => jobs.filter((j) => j.state === state).length;
      reply(200, { ok: true, queued: count("queued"), running: count("running") });
      return;
    }
    const route = /^\/webhooks\/(github|gitlab)$/.exec(path);
    const host = route?.[1] as ChangeEvent["host"] | undefined;
    if (req.method !== "POST" || host === undefined) {
      reply(404, { message: "not found" });
      return;
    }
    // The sender may still be writing: it is answered, and the connection is closed a moment later whatever it goes on sending.
    const refuse = (status: number, message: string): void => {
      reply(status, { message });
      setTimeout(() => req.destroy(), LINGER_MS).unref();
    };
    const headers = req.headers as Headers;
    const secret = o.env[changelog.webhookSecretEnv];
    if (!secret) {
      o.log(`${host} webhook: 401 ${changelog.webhookSecretEnv} is not set`);
      return refuse(401, `${changelog.webhookSecretEnv} is not set; the webhook needs it`);
    }
    // What can be judged without the body is judged before it is read: a sender nobody verified is not owed 25 MB.
    // GitLab's token is a header; GitHub's signature is over the body, and one that is missing or not a signature signs none.
    const unsigned = host === "gitlab" ? HOSTS.gitlab.verify(secret, headers, "") : /^sha256=[0-9a-f]{64}$/i.test(headers["x-hub-signature-256"] ?? "") ? undefined : "bad signature";
    if (unsigned !== undefined) {
      o.log(`${host} webhook: 401 ${unsigned}`);
      return refuse(401, unsigned);
    }
    if (Number(headers["content-length"] ?? 0) > MAX_BODY) return refuse(413, "body too large");
    if (reading >= MAX_READING) return refuse(503, "busy: deliver it again");
    let body: string;
    reading++;
    try {
      body = await readBody(req, o.bodyMs ?? BODY_MS);
    } catch (err) {
      return refuse((err as { status?: number }).status ?? 400, (err as Error).message);
    } finally {
      reading--;
    }
    const rejected = HOSTS[host].verify(secret, headers, body);
    if (rejected !== undefined) {
      o.log(`${host} webhook: 401 ${rejected}`);
      reply(401, { message: rejected });
      return;
    }
    let parsed: ParsedChange;
    try {
      parsed = HOSTS[host].parse(headers, body);
    } catch {
      reply(400, { message: "body is not JSON" });
      return;
    }
    // The secret may be shared by several repositories, and a host sends every branch's events: a change is this product's when
    // it is in the changelog's repository and, for a push or a merge, on its branch.
    if ("event" in parsed) {
      const e = parsed.event;
      if (e.host !== changelog.host || e.repo.toLowerCase() !== changelog.repo.toLowerCase()) parsed = { ignored: `${e.kind} in ${e.repo}${e.host === changelog.host ? "" : ` on ${e.host}`}, not ${changelog.repo}${e.host === changelog.host ? "" : ` on ${changelog.host}`}` };
      else if (e.kind !== "release" && e.ref !== branchRef) parsed = { ignored: `${e.kind} ${e.kind === "push" ? "to" : "into"} ${e.ref ?? "an unknown ref"}, not ${branchRef}` };
    }
    if ("ignored" in parsed) {
      o.log(`${host} webhook: ignored ${parsed.ignored}`);
      reply(202, { message: "ignored", reason: parsed.ignored });
      return;
    }
    // A merge is two deliveries: the merged request, and the push it makes on the branch. Both name the commit the branch
    // now stands at, and the second is that change again, not another sync of it. (Within a quarter of an hour: a branch
    // put back to a commit it once stood at is a change of its own.)
    const e = parsed.event;
    const twin = e.after === undefined || e.ref === undefined ? undefined : queue.list().find((j) => {
      const other = JSON.parse(j.payload) as ChangeEvent;
      return other.kind !== e.kind && other.host === e.host && other.repo.toLowerCase() === e.repo.toLowerCase() && other.ref === e.ref && other.after === e.after && Date.now() - Date.parse(j.createdAt) < TWIN_MS;
    });
    if (twin !== undefined) {
      const message = `already queued: the ${(JSON.parse(twin.payload) as ChangeEvent).kind} of the same commit on ${e.repo} is job ${twin.id}`;
      o.log(`${host} webhook: 202 ${message}`);
      reply(202, { message, created: false });
      return;
    }
    // A change is known by its body, which is what was signed: the delivery's id is a header anybody may write, and a
    // captured delivery sent again under another one would start the same sync again.
    const job = queue.enqueue({ eventId: `${host}:${createHash("sha256").update(body).digest("hex")}`, kind: "sync", payload: JSON.stringify(parsed.event) });
    const message = `${job.created ? "queued" : "already queued"} ${parsed.event.kind} on ${parsed.event.repo} as job ${job.id}`;
    o.log(`${host} webhook: 202 ${message}`);
    reply(202, { message, created: job.created });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(o.port, o.host, resolve);
    });
  } catch (err) {
    queue.close();
    throw err;
  }
  const port = (server.address() as { port: number }).port;
  // The port is this listener's now, so no other one is running this project's jobs. A job the last listener was running when
  // it stopped has no worker any more: it failed there, like any job that did not end, with its change kept, and takes the retry.
  for (const job of queue.list().filter((j) => j.state === "running")) {
    queue.update(job.id, "failed", "the listener stopped while this job ran");
    await recordPendingChange(o.cwd, JSON.parse(job.payload) as ChangeEvent, job.eventId);
  }
  const retried = queue.retry(2);
  if (retried > 0) o.log(`re-queued ${retried} failed job${retried === 1 ? "" : "s"} for another attempt`);

  // One job at a time: a sync works in the project's folder, and two of them share its work tree (each commits), its
  // report and options files and its scratch index.
  if (o.workers > 1) o.log(`--workers ${o.workers} is run as 1: the jobs of a project run one after the other, since two syncs in one folder share its work tree, its report file and its index`);
  const workers = runWorkers(
    queue,
    1,
    async (job) => {
      const event = JSON.parse(job.payload) as ChangeEvent;
      const line = (l: string) => o.log(`job ${job.id}: ${l}`);
      try {
        const outcomes = await runSync(o.cwd, o.env, { kind: "event", event, eventId: job.eventId }, { persist: true, scheduled: isScheduled(o.env), out: line, log: line });
        const stopped = outcomes.find((x) => x.stopped !== undefined);
        if (stopped !== undefined) throw new Error(`stopped: ${stopped.stopped}`);
      } catch (err) {
        await recordPendingChange(o.cwd, event, job.eventId);
        throw err;
      }
    },
    { signal: controller.signal, log: o.log },
  );

  return {
    url: `http://${o.host}:${port}`,
    async close() {
      controller.abort();
      // A sender that sits in the middle of a body is not waited for: close() used to return when it went away.
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await workers;
      queue.close();
    },
  };
}

function positive(flag: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} must be a non-negative integer`);
  return n;
}

const log = (line: string) => stderr.write(`omniqa serve: ${line}\n`);

export async function serve(args: string[], cwd: string): Promise<number> {
  let values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];
  try {
    values = parseArgs({ args, strict: true, options: OPTIONS }).values;
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  let running: Awaited<ReturnType<typeof startServe>>;
  let workers: number;
  try {
    workers = Math.max(1, positive("--workers", values.workers, 1));
    running = await startServe({ cwd, host: values.host ?? "0.0.0.0", port: positive("--port", values.port, DEFAULT_PORT), reportPort: positive("--report-port", values["report-port"], DEFAULT_REPORT_PORT), ...(values["report-host"] === undefined ? {} : { reportHost: values["report-host"] }), workers, env: runEnv(cwd, { heal: false }), log });
    if (running.url !== undefined) stdout.write(`omniqa serve: listening on ${running.url} (webhooks: /webhooks/github, /webhooks/gitlab; workers: ${workers})\n`);
    for (const line of running.lines) stdout.write(`omniqa serve: ${line}\n`);
  } catch (err) {
    stderr.write(`omniqa serve: ${(err as Error).message}\n`);
    return 1;
  }
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
  log("stopping: nothing new is taken; the running jobs finish, and a visual run is stopped");
  await running.close();
  return 0;
}
