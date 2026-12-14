import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { inCi, isScheduled } from "@omniqa/core";
import { pageAddresses } from "../report.ts";
import { DEFAULT_SYNC_BUDGET, runSync, type SyncRequest } from "../sync.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa sync [--suite] [--to <sha>] [--env <name>] [--from <sha>] [--repo <name>] [--poll] [--dry-run] [--budget N] [--persist|--no-persist]

  The changelog pipeline. A product change becomes a change set (the files with their hunks and the commits); the
  impacted cases (or the suite, --suite) run first on their environments (replay; a miss heals behind the reviewer's
  verdict); the change is mapped through the repository maps, xref.md and tests/plan.md to the knowledge sections,
  routes, pages, endpoints and cases it touches
  (.omniqa/runs/<ts>-impact.md); the impacted knowledge is rewritten (the dissection, a crawl of the impacted pages on
  --env or the dev tier, the cross-reference, the scheme revised by the analyst behind the reviewer); every failed case
  goes to the fixer behind the test reviewer; routes the change added become planned cases; when a test, a recording or
  the plan changed, everything the sync changed is persisted in one commit on the branch under test or a pull request
  (a sync that changed none commits nothing; the last synced commit is kept on the remote all the same). The report
  lands in .omniqa/runs/<ts>-sync.md and state.json, and one message says how the sync ended to notify.webhookEnv
  when it is set, whether a test failed or every one passed.

  Where the change comes from:
    --from <sha> [--to <sha>] [--repo <name>]   compare two commits of a repos: path of product.yaml (git on disk, no token; --to
                                                defaults to its HEAD) or of a repos: git url or changelog.repo through the git host
                                                (--to defaults to the head of changelog.branch); --from defaults to the last synced
                                                commit, else the commit the knowledge was built from (a deploy: --to <sha>)
    --poll                                      ask changelog.host what moved on changelog.repo since the last poll (the branch head,
                                                merged requests, releases); what a cron or a CI schedule calls
    (no flags)                                  drain the changes omniqa serve recorded under pendingChanges in .omniqa/state.json
                                                (--suite alone is a deploy of the branch head instead: below)

  --dry-run               Build the change set and the impact, then stop
  --suite                 Run the environment's whole suite first (every written case of --env's tier) instead of the impacted
                          cases: what the deploy job runs. Alone, a deploy of the branch head: --to defaults to the head of
                          changelog.branch through the host (the HEAD of a local repos: path), --env to the first production-tier
                          environment, else the product's default environment
  --budget N              Model calls at most per sync (default ${DEFAULT_SYNC_BUDGET}); the sync stops cleanly when it is reached
  --env <name>            The environment the deploy landed on: the suite runs there (--suite), the impacted pages are re-crawled
                          there, the production-only cases run there when it is a production tier (default with --suite: the first
                          production-tier environment, else the product's default one; otherwise each tier's first exploring environment)
  --persist, --no-persist Commit on the branch under test, or open a pull request when it is protected or the run is scheduled (default: on in CI)

  Exit 1 when a test ended as a regression or still fails (after everything above, the commit included), when the budget
  stopped the sync, or when a pass could not run.
`;

const OPTIONS = {
  from: { type: "string" },
  to: { type: "string" },
  repo: { type: "string" },
  poll: { type: "boolean" },
  "dry-run": { type: "boolean" },
  suite: { type: "boolean" },
  budget: { type: "string" },
  env: { type: "string" },
  persist: { type: "boolean" },
  "no-persist": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

/** `2 regressions (cart-3, auth-1)`, or nothing for none. */
const named = (what: string, ids: string[]): string[] => (ids.length === 0 ? [] : [`${ids.length} ${what} (${ids.join(", ")})`]);

export async function sync(args: string[], cwd: string): Promise<number> {
  const code = await run(args, cwd);
  // A GitLab job that failed keeps the report among its artifacts: the run's last line is where the page in one file opens.
  if (code !== 0) for (const url of await pageAddresses(cwd, runEnv(cwd, { heal: false }))) stdout.write(`omniqa sync: the report in one file: ${url}\n`);
  return code;
}

async function run(args: string[], cwd: string): Promise<number> {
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
  const budget = values.budget === undefined ? undefined : Number(values.budget);
  if (budget !== undefined && (!Number.isInteger(budget) || budget < 1)) {
    stderr.write("omniqa sync: --budget must be a positive integer\n");
    return 1;
  }
  // an empty --to or --env is no flag: the deploy job passes --to "$OMNIQA_SHA" --env "$OMNIQA_ENV", both empty when its hook sent no payload
  const to = values.to === "" ? undefined : values.to;
  const envName = values.env === "" ? undefined : values.env;
  const manual = values.from !== undefined || to !== undefined;
  if (values.poll === true && manual) {
    stderr.write("omniqa sync: --poll and --from/--to are two ways to build the change set; use one\n");
    return 1;
  }
  // --suite alone is a deploy of the branch head: a manual request with neither commit (--from the last synced one, --to the head)
  const request: SyncRequest = values.poll === true ? { kind: "poll" } : manual || values.suite === true ? { kind: "manual", ...(values.from === undefined ? {} : { from: values.from }), ...(to === undefined ? {} : { to }), ...(values.repo === undefined ? {} : { repo: values.repo }) } : { kind: "pending" };
  const env = runEnv(cwd, { heal: false });
  try {
    const outcomes = await runSync(cwd, env, request, {
      ...(envName === undefined ? {} : { env: envName }),
      ...(budget === undefined ? {} : { budget }),
      ...(values["dry-run"] === true ? { dryRun: true } : {}),
      ...(values.suite === true ? { suite: true } : {}),
      persist: values.persist === true || (values["no-persist"] !== true && inCi(env)),
      scheduled: isScheduled(env),
      out: (line) => stdout.write(`${line}\n`),
      log: (line) => stderr.write(`omniqa sync: ${line}\n`),
    });
    const stopped = outcomes.find((x) => x.stopped !== undefined);
    if (stopped !== undefined) {
      stdout.write(`omniqa sync: stopped: ${stopped.stopped}\n`);
      return 1;
    }
    // What the sync is run for after a deploy: a test the change broke, or one that fails where no fixer could look, ends the run red.
    // One that was healed, fixed, or handed to a human as a test.fixme does not: that is a change to the tests, in the commit.
    const cases = outcomes.flatMap((x) => x.cases);
    const regressions = cases.filter((c) => c.outcome === "regression").map((c) => c.id);
    const failing = cases.filter((c) => ["failed", "behaviour-changed", "unsure"].includes(c.outcome)).map((c) => c.id);
    const red = [...named(regressions.length === 1 ? "regression" : "regressions", regressions), ...named(failing.length === 1 ? "test still failing" : "tests still failing", failing)];
    if (red.length > 0) {
      stdout.write(`omniqa sync: failed: ${red.join(", ")}\n`);
      return 1;
    }
    return 0;
  } catch (err) {
    stderr.write(`omniqa sync: ${(err as Error).message.split("\n")[0]}\n`);
    return 1;
  }
}
