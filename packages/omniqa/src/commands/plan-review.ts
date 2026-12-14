import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { applyReview, loadConfig, planPath, readPlan, readState, renameTags, setDevices, TAG, writeCoverageFile, writePlan, type Plan } from "@omniqa/core";
import { servePage } from "../page.ts";
import { renderPlanPage, type PlanPageOptions } from "../plan-page.ts";
import { lineReader } from "../prompt.ts";
import { dim, promptLine, width, wrap } from "../ui.ts";
import { remarkTest, retagTest } from "../writer.ts";
import { planStage, reviewerText, type StageOptions } from "./plan.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa plan review [--port <n>] [--static] [--timeout <minutes>]

  Renders tests/plan.md as one page (no external assets) served on 127.0.0.1 and opens it in your browser: the cases
  where their tests stand, a level at a time (a card per tier, then per kind, then a group for each tag), a checkbox
  per group and per case, live counts per tier and priority, the plan's tags with a field each, a feedback box. Apply
  writes the unchecked cases as "skipped" to tests/plan.md (a re-checked skipped case is planned again) and a tag given
  another name on every case that carries it, and in the test of a case that is written; it runs one planner and
  reviewer round when feedback was given, prints the new summary and stops; Cancel or the timeout leave the plan as it
  is. The writer writes a skipped case only when omniqa write --case names it.

  --port <n>           Port to listen on (default: a free one)
  --static             Write tests/plan.html for a read-only look, without a server
  --timeout <minutes>  Give up waiting after this long (default: 30)
`;

export const DEFAULT_REVIEW_MINUTES = 30;

/** Apply's answer: the cases unchecked, the feedback, the tags given another name on the page (`{ "@auth": "@login" }`), and the devices of the cases whose devices were changed there (`{ "auth-1": ["mobile"] }`). */
export type ReviewOutcome = { kind: "applied"; unchecked: string[]; feedback: string; renames: Record<string, string>; devices: Record<string, string[]> } | { kind: "cancelled" } | { kind: "timeout" };

export interface ReviewServer {
  /** `http://127.0.0.1:<port>/` */
  url: string;
  /** Apply, Cancel or the timeout, whichever comes first; close() settles it as cancelled. */
  outcome: Promise<ReviewOutcome>;
  close(): Promise<void>;
}

/**
 * The page on a loopback port: GET / serves it, POST /apply takes `{ unchecked: string[], feedback: string, renames?: { "@old": "@new" },
 * devices?: { "<case id>": ["mobile"] } }`, POST /cancel ends the review. `devices` are the projects an e2e case may run on, which
 * the page shows where there are two or more.
 */
export async function startReviewServer(plan: Plan, o: { port?: number; timeoutMs?: number; devices?: string[]; page?: Pick<PlanPageOptions, "approval" | "reviewer" | "leftOut" | "round"> } = {}): Promise<ReviewServer> {
  const html = renderPlanPage(plan, { interactive: true, ...(o.devices === undefined ? {} : { devices: o.devices }), ...o.page });
  const ids = new Set(plan.suites.flatMap((s) => s.cases.map((c) => c.id)));
  const shown = (o.devices ?? []).length > 1 ? (o.devices as string[]) : [];
  const e2e = new Set(plan.suites.flatMap((s) => s.cases.filter((c) => c.type === "e2e").map((c) => c.id)));
  let settle!: (outcome: ReviewOutcome) => void;
  const outcome = new Promise<ReviewOutcome>((resolve) => {
    let settled = false;
    settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
  });
  const server = await servePage({
    html: () => html,
    post: {
      "/cancel": async () => {
        settle({ kind: "cancelled" });
        return { status: 200, body: { ok: true } };
      },
      "/apply": async (body) => {
        const b = (typeof body === "object" && body !== null ? body : {}) as { unchecked?: unknown; feedback?: unknown; renames?: unknown; devices?: unknown };
        const unchecked = b.unchecked;
        if (!Array.isArray(unchecked) || unchecked.some((x) => typeof x !== "string" || !ids.has(x)) || typeof b.feedback !== "string") return { status: 400, body: { message: "expected { unchecked: string[] of case ids, feedback: string }" } };
        // A page of before the tags sends none. A name that is not a tag's would leave a plan the next command cannot read.
        const renames = b.renames ?? {};
        if (typeof renames !== "object" || renames === null || Array.isArray(renames) || Object.values(renames).some((to) => typeof to !== "string" || !TAG.test(to))) return { status: 400, body: { message: "expected renames: a tag for each tag renamed, @ and lowercase letters, digits and dashes (@auth, @check-out)" } };
        // A page of before the devices, and one of a project with one, send none.
        const said = b.devices ?? {};
        if (typeof said !== "object" || said === null || Array.isArray(said) || Object.entries(said).some(([id, list]) => !e2e.has(id) || !Array.isArray(list) || list.length === 0 || list.some((d) => !shown.includes(d as string)))) return { status: 400, body: { message: `expected devices: for a case of the page the devices it runs on, one at least, among ${shown.join(", ") || "none: this page shows no device"}` } };
        const devices = Object.fromEntries(Object.entries(said as Record<string, string[]>).map(([id, list]) => [id, shown.filter((d) => list.includes(d))]));
        settle({ kind: "applied", unchecked: unchecked as string[], feedback: b.feedback, renames: renames as Record<string, string>, devices });
        return { status: 200, body: { ok: true } };
      },
    },
  }, o.port === undefined ? {} : { port: o.port });
  const timer = setTimeout(() => settle({ kind: "timeout" }), o.timeoutMs ?? DEFAULT_REVIEW_MINUTES * 60_000);
  return {
    url: server.url,
    outcome,
    async close() {
      clearTimeout(timer);
      settle({ kind: "cancelled" });
      await server.close();
    },
  };
}

/** The devices the plan's page shows for an e2e case: the projects of omniqa.config.ts, by their names. */
const pageDevices = async (cwd: string): Promise<string[]> => (await loadConfig(cwd)).projects.map((p) => p.name);

/** Open `url` with the platform's opener (open, xdg-open, start), detached; false when none applies or OMNIQA_NO_OPEN is set. */
export function openInBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  if (process.env.OMNIQA_NO_OPEN) return false;
  const command = platform === "darwin" ? ["open", url] : platform === "win32" ? ["cmd", "/c", "start", "", url] : platform === "linux" ? ["xdg-open", url] : undefined;
  if (command === undefined) return false;
  try {
    const child = spawn(command[0] as string, command.slice(1), { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Apply's selection: unchecked cases skipped, re-checked ones planned, a tag given another name renamed on every case that
 * carries it and in the test of a case that has one (a run reads the tag there), the devices of a case set in its row and as
 * the marks of its test, tests/plan.md written, the coverage file and the README refreshed. `shown` is the plan the page showed; the selection goes into the plan as it is now, since the page stays open
 * for minutes and omniqa write or omniqa plan add may have changed the file meanwhile: written from `shown`, it undid them.
 */
export async function writeSelection(cwd: string, file: string, shown: Plan, unchecked: string[], log: (line: string) => void, renames: Record<string, string> = {}, devices: Record<string, string[]> = {}): Promise<{ skipped: string[]; restored: string[]; renamed: string[]; devices: string[] }> {
  const plan = (await readPlan(file)) ?? shown;
  const has = new Set(plan.suites.flatMap((s) => s.cases.map((c) => c.id)));
  const applied = applyReview(plan, unchecked.filter((id) => has.has(id)), shown.suites.flatMap((s) => s.cases.map((c) => c.id)));
  // A case ticked again that has its test is written again, or needs a human where that is how the writer left it.
  const outcomes = (await readState(cwd)).tests?.cases ?? {};
  for (const c of applied.plan.suites.flatMap((s) => s.cases)) if (applied.restored.includes(c.id) && c.status === "written" && outcomes[c.id]?.status === "needs-human") c.status = "needs-human";
  const tagged = renameTags(applied.plan, renames);
  const carried = (tag: string): number => applied.plan.suites.flatMap((s) => s.cases).filter((c) => (c.tags ?? []).includes(tag)).length;
  const renamed = Object.entries(renames).filter(([from, to]) => from !== to && carried(from) > 0).map(([from, to]) => `${from} to ${to} on ${carried(from)} case${carried(from) === 1 ? "" : "s"}`);
  // The devices of a case the plan still has, as an e2e case.
  const kept = new Set(tagged.plan.suites.flatMap((s) => s.cases.filter((c) => c.type === "e2e").map((c) => c.id)));
  const moved = setDevices(tagged.plan, Object.fromEntries(Object.entries(devices).filter(([id]) => kept.has(id))));
  await writePlan(file, moved.plan);
  // ponytail: the rename reaches the test of a row it changed. A test outside the plan, and one whose file carries a tag its row
  // does not, keep the old name until a hand renames it there; every spec file of the test folder is the upgrade, once a hand's test may be rewritten.
  for (const c of moved.plan.suites.flatMap((s) => s.cases)) {
    const [retag, remark] = [tagged.changed.includes(c.id), moved.changed.includes(c.id)];
    if ((!retag && !remark) || c.file === undefined) continue;
    const source = await readFile(join(cwd, c.file), "utf8").catch(() => undefined);
    if (source === undefined) continue;
    const retagged = retag ? retagTest(source, c.id, renames) : source;
    // A run reads where a test runs in its file: the marks of a written test follow its row.
    const next = remark ? remarkTest(retagged, c.id, c.devices ?? []) : retagged;
    if (next !== source) await writeFile(join(cwd, c.file), next);
  }
  await writeCoverageFile(cwd).catch((err: Error) => log(`coverage: ${err.message.split("\n")[0]}`));
  return { skipped: applied.skipped, restored: applied.restored, renamed, devices: moved.changed };
}

/** "skipped a, b; restored c; renamed @auth to @login on 4 cases; the devices of 2 cases changed", or "no change". */
export const selectionLine = (r: { skipped: string[]; restored: string[]; renamed?: string[]; devices?: string[] }): string => [...(r.skipped.length === 0 ? [] : [`skipped ${r.skipped.join(", ")}`]), ...(r.restored.length === 0 ? [] : [`restored ${r.restored.join(", ")}`]), ...(r.renamed ?? []).map((line) => `renamed ${line}`), ...((r.devices ?? []).length === 0 ? [] : [`the devices of ${r.devices?.length} case${r.devices?.length === 1 ? "" : "s"} changed`])].join("; ") || "no change";

export interface PageAsk {
  out: (line: string) => void;
  log: (line: string) => void;
  /** Default: open the url with the platform opener. */
  open?: boolean;
  port?: number;
  timeoutMs?: number;
  /** The approval stage: the Approve button and its note; Apply otherwise. */
  approval?: boolean;
  /** The reviewer's verdict line for the page. */
  reviewer?: string;
  /** What the planner left out of the plan, for the page. */
  leftOut?: string[];
  /** What the last round with feedback added and dropped, for the page. */
  round?: PlanPageOptions["round"];
}

/** The page until Apply (or Approve), Cancel or the timeout: the url is printed (at the approval with whether the browser opened it), and on Apply the selection is written and its summary printed. The outcome carries the feedback. */
export async function askOnPage(cwd: string, file: string, plan: Plan, o: PageAsk): Promise<ReviewOutcome> {
  const timeoutMs = o.timeoutMs ?? DEFAULT_REVIEW_MINUTES * 60_000;
  const server = await startReviewServer(plan, { port: o.port, timeoutMs, devices: await pageDevices(cwd), page: { approval: o.approval, reviewer: o.reviewer, leftOut: o.leftOut, round: o.round } });
  try {
    const opened = o.open !== false && openInBrowser(server.url);
    const minutes = `${timeoutMs / 60_000} minutes`;
    // The approval is a stage's turn for the user: where the page is, as the line they act on, and what its buttons do under it.
    if (o.approval === true) {
      o.out("");
      o.out(`${promptLine()}Review and approve it at ${server.url}${opened ? ` ${dim("(opened in your browser)")}` : ""}`);
      for (const line of wrap(`Approve writes the unchecked cases as skipped and approves the plan; with feedback, one planner round comes first and the page reopens; Cancel or ${minutes} leave a draft.`, width() - 4)) o.out(`    ${dim(line)}`);
    } else o.out(`Plan review: open ${server.url} (Apply writes the selection to ${relative(cwd, file)}; Cancel or ${minutes} leave it as it is)`);
    const outcome = await server.outcome;
    if (outcome.kind === "applied") o.out(`${o.approval === true ? "  " : ""}Plan review: ${selectionLine(await writeSelection(cwd, file, plan, outcome.unchecked, o.log, outcome.renames, outcome.devices))}`);
    return outcome;
  } finally {
    await server.close();
  }
}

export interface ReviewPlanOptions extends StageOptions {
  port?: number;
}

/** The review flow of the CLI and the tests stage: the page, the selection written, one planner round on feedback, which prints its row and the plan it made. */
export async function reviewPlan(cwd: string, env: NodeJS.ProcessEnv, o: ReviewPlanOptions): Promise<ReviewOutcome> {
  const file = planPath(join(cwd, (await loadConfig(cwd)).testDir));
  const plan = await readPlan(file);
  if (plan === undefined) throw new Error(`no plan at ${relative(cwd, file)}; run omniqa plan first`);
  const ps = (await readState(cwd)).plan;
  const outcome = await askOnPage(cwd, file, plan, { out: o.out, log: o.log, open: o.open, port: o.port, timeoutMs: o.timeoutMs, reviewer: reviewerText(ps, { full: true }), leftOut: ps?.leftOut });
  if (outcome.kind !== "applied") {
    o.out(`Plan review: no selection applied (${outcome.kind === "cancelled" ? "cancelled" : "timed out"})`);
    return outcome;
  }
  const feedback = outcome.feedback.trim();
  // The round ends on the plan it made, as a table.
  if (feedback !== "") await planStage(cwd, env, "approval", { ...o, feedback, inPlace: true });
  return outcome;
}

/** `omniqa plan review` */
export async function planReview(args: string[], cwd: string): Promise<number> {
  let values: { port?: string; static?: boolean; timeout?: string; help?: boolean };
  try {
    values = parseArgs({ args, strict: true, options: { port: { type: "string" }, static: { type: "boolean" }, timeout: { type: "string" }, help: { type: "boolean", short: "h" } } }).values;
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  const port = values.port === undefined ? undefined : Number(values.port);
  const minutes = values.timeout === undefined ? undefined : Number(values.timeout);
  if ((port !== undefined && (!Number.isInteger(port) || port < 0)) || (minutes !== undefined && !(minutes > 0))) {
    stderr.write("omniqa plan review: --port must be a non-negative integer and --timeout a positive number of minutes\n");
    return 1;
  }
  try {
    if (values.static === true) {
      const file = planPath(join(cwd, (await loadConfig(cwd)).testDir));
      const plan = await readPlan(file);
      if (plan === undefined) throw new Error(`no plan at ${relative(cwd, file)}; run omniqa plan first`);
      const html = join(cwd, (await loadConfig(cwd)).testDir, "plan.html");
      const ps = (await readState(cwd)).plan;
      await writeFile(html, renderPlanPage(plan, { interactive: false, message: "Static view: run omniqa plan review without --static to change the selection.", reviewer: reviewerText(ps, { full: true }), leftOut: ps?.leftOut, devices: await pageDevices(cwd) }));
      stdout.write(`Plan review: wrote ${relative(cwd, html)} (a static view: run omniqa plan review without --static to change the selection)\n`);
      return 0;
    }
    const reader = lineReader();
    try {
      await reviewPlan(cwd, runEnv(cwd, { heal: false }), { reader, out: (line) => stdout.write(`${line}\n`), log: (line) => stderr.write(`omniqa plan review: ${line}\n`), command: "plan", ...(port === undefined ? {} : { port }), ...(minutes === undefined ? {} : { timeoutMs: minutes * 60_000 }) });
    } finally {
      reader.close();
    }
    return 0;
  } catch (err) {
    stderr.write(`omniqa plan review: ${(err as Error).message.split("\n")[0]}\n`);
    return 1;
  }
}

export interface ReviewPage {
  url: string;
  /** What a tool returns: where to open the page and what Apply does. */
  line: string;
  close(): Promise<void>;
}

/**
 * The review page for the QA agent and MCP: the server starts, the browser opens, and the outcome is applied in the background
 * (the statuses written; with feedback, `replan` runs a planner round) while the caller goes on. close() ends it.
 */
export async function reviewPage(cwd: string, o: { log: (line: string) => void; replan?: (feedback: string) => Promise<void>; open?: boolean }): Promise<ReviewPage> {
  const file = planPath(join(cwd, (await loadConfig(cwd)).testDir));
  const plan = await readPlan(file);
  if (plan === undefined) throw new Error(`no plan at ${relative(cwd, file)} yet: run omniqa plan first`);
  const server = await startReviewServer(plan, { devices: await pageDevices(cwd) });
  if (o.open !== false) openInBrowser(server.url);
  void server.outcome.then(async (outcome) => {
    try {
      if (outcome.kind !== "applied") return;
      const applied = await writeSelection(cwd, file, plan, outcome.unchecked, o.log, outcome.renames, outcome.devices);
      o.log(`plan review: skipped ${applied.skipped.join(", ") || "none"}; restored ${applied.restored.join(", ") || "none"}${applied.renamed.map((line) => `; renamed ${line}`).join("")}${applied.devices.length === 0 ? "" : `; the devices of ${applied.devices.length} case${applied.devices.length === 1 ? "" : "s"} changed`}`);
      const feedback = outcome.feedback.trim();
      if (feedback !== "" && o.replan !== undefined) await o.replan(feedback);
    } catch (err) {
      o.log(`plan review: ${(err as Error).message.split("\n")[0]}`);
    } finally {
      await server.close();
    }
  });
  return { url: server.url, line: `Plan review page: open ${server.url} (Apply writes the selection to ${relative(cwd, file)} and, with feedback, one planner round follows; Cancel or ${DEFAULT_REVIEW_MINUTES} minutes leave it as it is)`, close: () => server.close() };
}
