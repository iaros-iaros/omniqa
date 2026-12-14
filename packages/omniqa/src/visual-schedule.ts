// The visual tests on omniqa serve: at each project's times of day in .omniqa/visual-pages.yaml its pages are checked as
// `omniqa test visual --project <name>` checks them, one run at a time; the runs' reports are served with Accept, and each run
// ends with one message to the notify webhook, the one the earlier visual tester posts: the counts and a button to the report.
import { relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { loadProduct, postMessage, selectEnvironment, VISUAL_DIR, VISUAL_PAGES_FILE, type OmniqaConfig } from "@omniqa/core";
import { visualServer } from "./commands/visual.ts";
import { posix } from "./devices.ts";
import { notCaptured, runVisual, type ProjectRun } from "./visual.ts";

/** The reports' port: a fixed one, so a link in Slack still opens after omniqa serve restarts. */
export const DEFAULT_REPORT_PORT = 8788;
/** How often the clock is read. */
const TICK_MS = 15_000;
/** A time the clock is read more than this after was slept through: it is skipped, as the earlier tester's schedule and cron skip it. */
const LATE_MS = 60_000;
/** The shortest password of reports others can open. */
const MIN_PASSWORD = 16;

/** The times of day of `times` (HH:MM on this machine's clock) after `from` and at or before `to`, in order. */
export function timesBetween(times: string[], from: Date, to: Date): Date[] {
  const found: Date[] = [];
  for (let day = new Date(from.getFullYear(), from.getMonth(), from.getDate()); day <= to; day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)) {
    for (const time of times) {
      const [h = 0, m = 0] = time.split(":").map(Number);
      const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
      if (at > from && at <= to) found.push(at);
    }
  }
  return found.toSorted((a, b) => a.getTime() - b.getTime());
}

const hhmm = (d: Date): string => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const spoken = (items: string[]): string => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** The earlier tester's message after a run: the counts and a button to the report. `text` is what a notification of it shows. */
export function visualMessage(run: Pick<ProjectRun, "name" | "results">, reportUrl: string): Record<string, unknown> {
  const count = (status: string): number => run.results.filter((r) => r.status === status).length;
  const title = `New Visual AI Test (${run.name.toUpperCase()})`;
  return {
    text: `${title}: ${count("FAIL")} failed, ${count("PASS")} passed, ${count("SKIP")} skipped of ${run.results.length}`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: `:eyes:  ${title}  :eyes:`, emoji: true } },
      { type: "divider" },
      { type: "section", fields: [`*Total*: ${run.results.length}`, `*Passed*: ${count("PASS")}`, `*Failed*: ${count("FAIL")}`, `*Skipped*: ${count("SKIP")}`].map((text) => ({ type: "mrkdwn", text })) },
      { type: "divider" },
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "View Full Report 📄", emoji: true }, style: "primary", url: reportUrl }] },
    ],
  };
}

/** The message of a run that could not happen. */
export const didNotRun = (project: string, reason: string): Record<string, unknown> => ({ text: `Visual AI Test (${project.toUpperCase()}) did not run: ${reason}` });

/** A run's report under the reports' address: its folders as they are on disk, each url-encoded once more, as the server decodes them. */
export const reportUrl = (base: string, report: string): string => `${base.replace(/\/+$/, "")}/${relative(VISUAL_DIR, report).split(/[\\/]/).map(encodeURIComponent).join("/")}`;

export interface VisualScheduleOptions {
  cwd: string;
  /** The process's variables with .env's: the environment a run takes, the reports' address and password, the notify webhook. */
  env: NodeJS.ProcessEnv;
  config: OmniqaConfig;
  /** Each project's times of day, as .omniqa/visual-pages.yaml has them. */
  schedule: Record<string, string[]>;
  /** The address the reports bind where they ask for a password; without one they answer on 127.0.0.1 alone. */
  host: string;
  /** Where the reports bind, with a password or without: a container's 0.0.0.0, whose port is published on the machine's 127.0.0.1. */
  reportHost?: string;
  /** The reports' port; 0 picks a free one. */
  port: number;
  log: (line: string) => void;
  /** The clock; default: the machine's. */
  now?: () => Date;
  /** How often the clock is read, in ms. */
  tickMs?: number;
}

/**
 * Serves the visual reports and runs each project's pages at its times: a time the machine slept through is skipped, one that
 * comes while another run goes on waits for it. `url` is the reports' server on this machine; `lines` say what was started,
 * for omniqa serve's first lines; `close` stops a
 * run that goes on (nothing is posted for it) and the server. Throws before anything starts on a schedule that names a
 * project the config does not have or one visual runs do not capture, and on a report address without its password.
 */
export async function startVisualSchedule(o: VisualScheduleOptions): Promise<{ url: string; lines: string[]; close(): Promise<void> }> {
  const entries = Object.entries(o.schedule).filter(([, times]) => times.length > 0);
  for (const [name] of entries) {
    const project = o.config.projects.find((p) => p.name === name);
    if (project === undefined) throw new Error(`${posix(VISUAL_PAGES_FILE)}: schedule names project ${JSON.stringify(name)}, which omniqa.config.ts does not have (${o.config.projects.map((p) => p.name).join(", ")})`);
    const left = notCaptured(project);
    if (left !== undefined) throw new Error(`${posix(VISUAL_PAGES_FILE)}: schedule names project ${name}, which takes no visual tests: ${left}`);
  }
  const password = o.env.OMNIQA_REPORT_PASSWORD || undefined;
  const address = o.env.OMNIQA_REPORT_URL || undefined;
  if (address !== undefined && !/^https:\/\/[^\s/]+/i.test(address)) throw new Error("OMNIQA_REPORT_URL must be an https address: the reports' password crosses the internet on it");
  if (address !== undefined && password === undefined) throw new Error("OMNIQA_REPORT_URL needs OMNIQA_REPORT_PASSWORD: Accept rewrites baselines, so reports others can open ask for a password");
  if (password !== undefined && password.length < MIN_PASSWORD) throw new Error(`OMNIQA_REPORT_PASSWORD must be ${MIN_PASSWORD} characters or more: openssl rand -base64 18 makes one`);
  // With a password the reports bind serve's --host, so a proxy in another container reaches them; --report-host sets them apart.
  const host = o.reportHost ?? (password === undefined ? undefined : o.host);
  const server = await visualServer(o.cwd, { port: o.port, ...(host === undefined ? {} : { host }), ...(password === undefined ? {} : { password }) });
  const base = address ?? server.url;
  const webhookEnv = o.config.notify.webhookEnv;
  const now = o.now ?? (() => new Date());
  const stop = new AbortController();
  const say = (project: string, line: string): void => o.log(`visual ${project}: ${line}`);

  const post = async (project: string, message: Record<string, unknown>): Promise<void> => {
    const url = o.env[webhookEnv];
    if (!url) return;
    const error = await postMessage(url, message);
    say(project, error === undefined ? "message sent" : `message not sent: ${error}`);
  };

  const runAt = async (project: string, at: Date): Promise<void> => {
    say(project, `the ${hhmm(at)} run starts`);
    let result: Awaited<ReturnType<typeof runVisual>>;
    try {
      result = await runVisual({
        cwd: o.cwd,
        env: o.env,
        projects: [project],
        signal: stop.signal,
        out: (text) => {
          for (const line of stripVTControlCharacters(text).split("\n")) if (line.trim() !== "") say(project, line.trim());
        },
        err: (line) => say(project, line),
      });
    } catch (err) {
      result = { code: 1, runs: [], refused: (err as Error).message.split("\n")[0] as string };
    }
    if (stop.signal.aborted) return say(project, `the ${hhmm(at)} run was stopped; nothing is posted`);
    if (result.runs.length === 0) return post(project, didNotRun(project, result.refused ?? "it stopped without a report"));
    for (const run of result.runs) {
      const url = reportUrl(base, run.report);
      say(project, `report ${url}`);
      await post(project, visualMessage(run, url));
    }
  };

  let chain = Promise.resolve();
  const waiting = new Set<string>();
  const enqueue = (project: string, at: Date): void => {
    if (waiting.has(project)) return say(project, `the ${hhmm(at)} run joins the one already waiting`);
    waiting.add(project);
    // A run that throws is said and the chain goes on: the times after it still run.
    chain = chain
      .then(async () => {
        waiting.delete(project);
        if (!stop.signal.aborted) await runAt(project, at);
      })
      .catch((err: Error) => say(project, (err.message ?? String(err)).split("\n")[0] as string));
  };

  let last = now();
  const timer = setInterval(() => {
    const at = now();
    for (const [project, times] of entries) {
      for (const due of timesBetween(times, last, at)) {
        if (at.getTime() - due.getTime() > LATE_MS) say(project, `the ${hhmm(due)} run is skipped: this machine was asleep then`);
        else enqueue(project, due);
      }
    }
    last = at;
  }, o.tickMs ?? TICK_MS);

  const environment = await loadProduct(o.cwd, o.env).then((p) => selectEnvironment(p, o.env.OMNIQA_ENV || undefined).name, () => undefined);
  const lines = [
    `visual tests at ${entries.map(([project, times]) => `${spoken(times)} (${project})`).join(", ")}${environment === undefined ? "" : ` on ${environment}`}, ${process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone} time; reports on ${base.replace(/\/*$/, "/")}`,
    ...(address === undefined ? ["the reports open on this machine only: OMNIQA_REPORT_URL and OMNIQA_REPORT_PASSWORD in .env open them elsewhere"] : []),
    ...(o.env[webhookEnv] ? [] : [`${webhookEnv} is not set: the scheduled runs post nothing`]),
  ];
  return {
    url: server.url,
    lines,
    async close() {
      clearInterval(timer);
      stop.abort();
      await chain;
      await server.close();
    },
  };
}
