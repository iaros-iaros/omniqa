import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { CASE_TYPES, collectProjectCoverage, filterCoverage, PRIORITIES, renderCoverageTree, TAG, TIERS, tierOf, writeCoverageFile, type CaseAddition, type CaseType, type Priority, type Tier } from "@omniqa/core";
import { renderCoveragePage } from "../coverage-page.ts";
import { servePage, type PageServer } from "../page.ts";
import { addLines, addToPlan, writeCommand } from "./plan-add.ts";
import { DEFAULT_REVIEW_MINUTES, openInBrowser } from "./plan-review.ts";
import { pageByDefault } from "./plan.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa coverage [--tree] [--json] [--md] [--page] [--tier dev|prod] [--feature <slug>] [--port <n>] [--timeout <minutes>]

  What is covered, from the test files first (every test() with its plan id, tags and recorded steps, hand-written ones
  included), the plan second (feature, tier, priority, knowledge and routes) and the state (the last run's result):
  Product → scheme part → feature → test file → test, then what no case cites (scheme parts, crawled routes, endpoints)
  and the counts per status, tier and priority. The line of a case that needs a human ends with why, which is what the
  comment above its test.fixme says.

  At a terminal the coverage opens as a page in your browser (--page); --tree prints the tree here instead, as does a run
  without a person at the terminal (piped or redirected output, CI, OMNIQA_NO_OPEN=1) and one narrowed by --tier or --feature.

  --tree              Print the tree in the terminal
  --json              The model as JSON
  --md                Write tests/coverage.md and refresh README.md's block with it (also done by omniqa plan, plan add,
                      the plan review page, knowledge build, knowledge review, write and sync)
  --page              Serve the coverage as a page on 127.0.0.1 and open it, wherever the command runs: the tests where they stand (a card
                      per tier, then per kind, then a group for each tag, which folds), a status filter, the uncovered list, and an Add test line
                      per group whose Apply appends the case to tests/plan.md on that tier, with that kind and that tag,
                      anchors it in one planner round and prints the omniqa write command here
  --tier <tier>       Only the tests of that tier
  --feature <slug>    Only that feature (a plan suite or a test file); the uncovered list is left out
  --port <n>          The page's port (default: a free one)
  --timeout <minutes> Close the page after this long (default: ${DEFAULT_REVIEW_MINUTES})
`;

/** The tree for the QA agent and MCP: a feature or a tier narrows it, the uncovered list comes only with the whole product. */
export async function coverageText(cwd: string, a: { feature?: string; tier?: string }): Promise<string> {
  const all = await collectProjectCoverage(cwd);
  if (a.tier !== undefined && tierOf(a.tier) === undefined) throw new Error(`tier must be ${TIERS.join(" or ")}`);
  const c = filterCoverage(all, { ...(a.feature === undefined ? {} : { feature: a.feature }), ...(a.tier === undefined ? {} : { tier: tierOf(a.tier) as Tier }) });
  if (a.feature !== undefined && c.features.length === 0) throw new Error(`no feature ${JSON.stringify(a.feature)} (features: ${all.features.map((f) => f.slug).join(", ") || "none"})`);
  return renderCoverageTree(c, { uncovered: a.feature === undefined });
}

export interface CoverageServer extends PageServer {
  /** Resolves when the timeout ends the page or close() is called. */
  done: Promise<"timeout" | "closed">;
}

/** The coverage page on a loopback port: GET / renders it from disk on every visit, POST /add takes `{ suite, title, type?, tier?, tags?, priority?, note? }` and appends the case through `addToPlan` (one planner round), answering the rows added, the lines printed and the write command. */
export async function startCoverageServer(cwd: string, env: NodeJS.ProcessEnv, o: { port?: number; timeoutMs: number; out: (line: string) => void; log: (line: string) => void }): Promise<CoverageServer> {
  let settle!: (why: "timeout" | "closed") => void;
  const done = new Promise<"timeout" | "closed">((resolve) => {
    settle = resolve;
  });
  const server = await servePage({
    html: async () => renderCoveragePage(await collectProjectCoverage(cwd), { interactive: true }),
    post: {
      "/add": async (body) => {
        const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
        if (typeof b.suite !== "string" || typeof b.title !== "string" || b.title.trim() === "") return { status: 400, body: { message: "expected { suite, title, type?, tier?, tags?, priority?, note? }" } };
        // The form stands in a group: its tier (dev where it sends none), its kind and its tag are the case's; without a tag the case takes the one its suite shares.
        const tier = tierOf(b.tier);
        if (b.tags !== undefined && (!Array.isArray(b.tags) || b.tags.some((t) => typeof t !== "string" || !TAG.test(t)))) return { status: 400, body: { message: "tags must be tags: @ and lowercase letters, digits and dashes (@auth, @check-out)" } };
        const addition: CaseAddition = { suite: b.suite, title: b.title, ...(CASE_TYPES.includes(b.type as CaseType) ? { type: b.type as CaseType } : {}), ...(tier === undefined ? {} : { tiers: [tier] }), ...(b.tags === undefined ? {} : { tags: b.tags as string[] }), ...(PRIORITIES.includes(b.priority as Priority) ? { priority: b.priority as Priority } : {}), ...(typeof b.note === "string" ? { note: b.note } : {}) };
        const result = await addToPlan(cwd, env, [addition], { log: o.log });
        const lines = addLines(result);
        for (const line of lines) o.out(line);
        return { status: 200, body: { added: result.added, anchored: result.anchored, lines, command: writeCommand(result.added) } };
      },
    },
  }, o.port === undefined ? {} : { port: o.port });
  const timer = setTimeout(() => settle("timeout"), o.timeoutMs);
  return {
    url: server.url,
    done,
    async close() {
      clearTimeout(timer);
      settle("closed");
      await server.close();
    },
  };
}

/**
 * What omniqa coverage shows: the page when asked for, and by default for a person at the terminal who asked for nothing else;
 * nothing after --md alone (it writes the file); the JSON; else the tree, which --tree asks for by name and a view narrowed by
 * --tier or --feature gets (the page shows the whole product), as does a run without a terminal.
 */
export function coverageView(v: { json?: boolean; md?: boolean; page?: boolean; tree?: boolean; tier?: string; feature?: string }, atTerminal: boolean): "page" | "json" | "tree" | "none" {
  if (v.page === true) return "page";
  if (v.md === true) return "none";
  if (v.json === true) return "json";
  if (v.tree === true || v.tier !== undefined || v.feature !== undefined) return "tree";
  return atTerminal ? "page" : "tree";
}

const OPTIONS = { json: { type: "boolean" }, md: { type: "boolean" }, page: { type: "boolean" }, tree: { type: "boolean" }, tier: { type: "string" }, feature: { type: "string" }, port: { type: "string" }, timeout: { type: "string" }, help: { type: "boolean", short: "h" } } as const;

/** `omniqa coverage` */
export async function coverage(args: string[], cwd: string): Promise<number> {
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
  if (values.page === true && values.tree === true) {
    stderr.write("omniqa coverage: --page and --tree are two views of the coverage: pass one\n");
    return 1;
  }
  if (values.tier !== undefined && tierOf(values.tier) === undefined) {
    stderr.write(`omniqa coverage: --tier must be ${TIERS.join(" or ")}\n`);
    return 1;
  }
  const port = values.port === undefined ? undefined : Number(values.port);
  const minutes = values.timeout === undefined ? undefined : Number(values.timeout);
  if ((port !== undefined && (!Number.isInteger(port) || port < 0)) || (minutes !== undefined && !(minutes > 0))) {
    stderr.write("omniqa coverage: --port must be a non-negative integer and --timeout a positive number of minutes\n");
    return 1;
  }
  try {
    const all = await collectProjectCoverage(cwd);
    const c = filterCoverage(all, { ...(values.tier === undefined ? {} : { tier: tierOf(values.tier) as Tier }), ...(values.feature === undefined ? {} : { feature: values.feature }) });
    if (values.feature !== undefined && c.features.length === 0) throw new Error(`no feature ${JSON.stringify(values.feature)} (features: ${all.features.map((f) => f.slug).join(", ") || "none"})`);
    if (values.md === true) stdout.write(`Coverage: ${(await writeCoverageFile(cwd, all)).line}\n`);
    // A person at the terminal reads the tree's output there too: a piped or redirected stdout wants the text.
    const view = coverageView(values, pageByDefault() && stdout.isTTY === true);
    if (view === "page") {
      const timeoutMs = (minutes ?? DEFAULT_REVIEW_MINUTES) * 60_000;
      const server = await startCoverageServer(cwd, runEnv(cwd, { heal: false }), { ...(port === undefined ? {} : { port }), timeoutMs, out: (line) => stdout.write(`${line}\n`), log: (line) => stderr.write(`omniqa coverage: ${line}\n`) });
      openInBrowser(server.url);
      stdout.write(`Coverage page: open ${server.url} (Add test appends to tests/plan.md and prints the write command here; Ctrl-C or ${timeoutMs / 60_000} minutes end it)\n`);
      if (values.page !== true) stdout.write("omniqa coverage --tree prints the tree here instead\n");
      const stop = () => void server.close();
      process.once("SIGINT", stop);
      const why = await server.done;
      process.off("SIGINT", stop);
      await server.close();
      stdout.write(`Coverage page: closed (${why === "timeout" ? "timed out" : "stopped"})\n`);
      return 0;
    }
    if (view === "none") return 0;
    stdout.write(view === "json" ? `${JSON.stringify(c, null, 2)}\n` : `${renderCoverageTree(c, { uncovered: values.feature === undefined })}\n`);
    return 0;
  } catch (err) {
    stderr.write(`omniqa coverage: ${(err as Error).message.split("\n")[0]}\n`);
    return 1;
  }
}
