#!/usr/bin/env -S bun --no-env-file
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { answerLimitFrom, answerWithin } from "@omniqa/browser";
import { CONFIG_FILES } from "@omniqa/core";
import { add } from "./commands/add.ts";
import { ask } from "./commands/ask.ts";
import { chat } from "./commands/chat.ts";
import { coverage } from "./commands/coverage.ts";
import { scheme } from "./commands/scheme.ts";
import { crawl } from "./commands/crawl.ts";
import { doctor } from "./commands/doctor.ts";
import { generate } from "./commands/generate.ts";
import { ingest } from "./commands/ingest.ts";
import { init } from "./commands/init.ts";
import { install } from "./commands/install.ts";
import { knowledge } from "./commands/knowledge.ts";
import { mcp } from "./commands/mcp.ts";
import { migrate } from "./commands/migrate.ts";
import { plan } from "./commands/plan.ts";
import { reindex } from "./commands/reindex.ts";
import { serve } from "./commands/serve.ts";
import { status } from "./commands/status.ts";
import { sync } from "./commands/sync.ts";
import { runTests } from "./commands/test.ts";
import { update } from "./commands/update.ts";
import { visual } from "./commands/visual.ts";
import { steps } from "./commands/steps.ts";
import { write } from "./commands/write.ts";
import { linkOmniqa, PACKAGE_DIR } from "./link.ts";

// Bun reads the .env files of the folder it starts in before any of this runs, .env.local and .env.development with them,
// and puts a variable's value where a value has a $: a password with one would reach the product changed. OmniQA reads a
// project's .env as it is written (dotenv), so it runs only where Bun was told to leave those files alone.
if (!process.execArgv.includes("--no-env-file")) {
  console.error("omniqa: start it as omniqa (or as bun --no-env-file <this file>): Bun otherwise reads this folder's .env files its own way, and a value with a $ in it arrives changed");
  process.exit(2);
}

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const USAGE = `omniqa <command> [options]

Commands
  init    Set up an OmniQA project in the current directory, or in a folder it creates (omniqa init <folder>): an interview, then the
            planning stages (see omniqa init --help)
  add     Turn a testing kind on in a project that exists: omniqa add api (deterministic API tests: the setting, the plan's
            cases, the tests and the CI files) or omniqa add visual (screenshot tests: the setting and the pages file), safe
            to repeat (see omniqa add --help)
  plan    Groundwork, the test plan with its reviewer, your approval and the keys gate on an existing project (see omniqa plan --help);
            omniqa plan review opens the plan as a page in your browser to uncheck what should not be covered
  write   The test writer: one test per planned case, walked in a browser session, run once, judged by the reviewer (see omniqa write --help)
  steps   The steps two or more approved tests share, two or more in a row, made a steps function in tests/steps/ that each of
            them calls, every changed test replayed once with no model call (see omniqa steps --help)
  knowledge  Build the knowledge base (maps with their dissection, docs, a crawl with network capture, xref, the scheme and its
             reviewer) behind a model call budget, or re-run the reviewer (see omniqa knowledge --help)
  test    Run the suite on OmniQA's runner (one process per file); files or directories narrow it
            --env <name>            product.yaml environment (default: the first with explore on, dev tier first, else the first)
            --heal                  re-plan on a replay miss even where explore is off
            --allow-explore <name>  allow first runs and heals on <name> for this run; logged
            --replay | --no-replay  this run replays the recordings, or plans every step and verifies every assert through
                                    the models (default: what product.yaml's replay and noReplay say, else a replay)
            --max-calls <n>         stop at n model calls: the tests that would make more are skipped and listed; exit 1
            --project <name>        run one project of omniqa.config.ts (repeatable); default: every project
            dev|prod                the tier: its tests, on the first environment of that tier unless --env says otherwise (--tier too)
            e2e|api|visual, @tag    only the tests of these kinds (visual: every page of .omniqa/visual-pages.yaml against its
                                    baseline); only the tests tagged so
            --persist | --no-persist  commit healed recordings on the branch under test, or open a PR (default: on in CI)
            --scheduled             persist through a pull request, as a scheduled run would
            runner flags: --grep, --grep-invert, --workers, --retries, --repeat-each, --timeout, --reporter list|line|dot|json,
                          --headed, --debug, --list, --shard i/n, --max-failures, -x, --screenshot
  visual  omniqa visual report: the latest visual run's report of each project, served on this machine, where Accept replaces
            a changed page's baseline with its new capture (see omniqa visual --help)
  migrate  Move a project written for the Playwright runner to this one: .ts import extensions, types from omniqa/test, no playwright.config.ts
  generate  Write agent.do tests from the crawl, a markdown spec file or a scenario, run them once, keep what passed (see omniqa generate --help)
  ingest  Map repositories into .omniqa/knowledge/repos/ (see omniqa ingest --help)
  crawl   Read-only crawl of an environment into .omniqa/knowledge/crawl/ (see omniqa crawl --help)
  index   Rebuild .omniqa/index.sqlite from .omniqa/knowledge/**/*.md
  status  Tests on disk, knowledge, last runs, pending changes and environments (--json)
  coverage  What is covered, as a page in your browser at a terminal: the scheme parts, features, test files and tests with status and
            last result, the uncovered parts, routes and endpoints, the counts; --tree prints it here, --json, --md
            (tests/coverage.md), --tier, --feature (see omniqa coverage --help)
  scheme  The product scheme as a page in your browser: the tiers and their parts, how they connect, each part's pages, endpoints
            and tests; .omniqa/knowledge/scheme.html, refreshed wherever the README block is (--no-open writes it only)
  doctor  Check Bun, config, product.yaml, model keys, browsers, git tokens, index and instructions; exit 1 with the problems;
            in a folder without a project: Bun, the omniqa build, Chrome for Testing, git and what the machine needs before omniqa init
  install  Download the Chrome for Testing build this OmniQA pins into ~/.cache/omniqa/browsers (firefox: the pinned Firefox instead; --with-deps: Linux libraries too; --force)
  update  Update this OmniQA to the newest release: says so when it is the newest, otherwise runs that release's installer on
            the folder this OmniQA is installed in
  ask     One question to the QA agent: omniqa ask "what is covered and what failed last?"
  chat    A conversation with the QA agent (/status, /runs, /quit); it can run tests and explain runs behind a reviewer
  sync    The changelog pipeline: a product change (a deploy's --to <sha>, a webhook, a poll of the git host or --from <sha>): the tests run first (the impacted cases, or the suite with --suite), failures are fixed, the knowledge rewritten where the change lands, what changed in the tests persisted, the channel told how it ended (see omniqa sync --help)
  serve   Change webhooks for the changelog, and the visual tests on their schedule (see omniqa serve --help)
  mcp     Serve the same tools to Claude Code, Cursor and friends over stdio (see omniqa mcp --help)

Options
  --version, -v   Print the version
  --help, -h      Show this help
`;

/** How long a browser may take to answer one command, in ms; `OMNIQA_ANSWER_TIMEOUT` sets another (0: no limit). */
const ANSWER_TIMEOUT = 120_000;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  // A command here has no deadline of its own (a crawl, a knowledge build, a sync, an MCP session): a page that stopped
  // answering held it for good. A test runs in a process of its own, with its timeout.
  answerWithin(answerLimitFrom(process.env.OMNIQA_ANSWER_TIMEOUT, ANSWER_TIMEOUT));
  // The project's config and tests import omniqa: a CI checkout or a moved clone leaves the link init made missing or dangling.
  if (command !== undefined && command !== "init" && !command.startsWith("-") && CONFIG_FILES.some((f) => existsSync(join(process.cwd(), f)))) {
    try {
      if ((await linkOmniqa(process.cwd())) !== undefined) process.stderr.write(`omniqa: linked node_modules/omniqa to ${PACKAGE_DIR} (the omniqa you run)\n`);
    } catch (err) {
      process.stderr.write(`omniqa: could not link node_modules/omniqa: ${(err as Error).message}\n`);
    }
  }
  switch (command) {
    case undefined:
      process.stdout.write(USAGE);
      return 1;
    case "--help":
    case "-h":
      process.stdout.write(USAGE);
      return 0;
    case "--version":
    case "-v":
      process.stdout.write(`${version}\n`);
      return 0;
    case "init":
      return init(rest, process.cwd());
    case "add":
      return add(rest, process.cwd());
    case "plan":
      return plan(rest, process.cwd());
    case "knowledge":
      return knowledge(rest, process.cwd());
    case "write":
      return write(rest, process.cwd());
    case "steps":
      return steps(rest, process.cwd());
    case "test":
      return runTests(rest, process.cwd());
    case "ingest":
      return ingest(rest, process.cwd());
    case "crawl":
      return crawl(rest, process.cwd());
    case "generate":
      return generate(rest, process.cwd());
    case "index":
      return reindex(rest, process.cwd());
    case "status":
      return status(rest, process.cwd());
    case "coverage":
      return coverage(rest, process.cwd());
    case "scheme":
      return scheme(rest, process.cwd());
    case "install":
      return install(rest, process.cwd());
    case "update":
      return update(rest, process.cwd());
    case "doctor":
      return doctor(rest, process.cwd());
    case "migrate":
      return migrate(rest, process.cwd());
    case "visual":
      return visual(rest, process.cwd());
    case "ask":
      return ask(rest, process.cwd());
    case "chat":
      return chat(rest, process.cwd());
    case "sync":
      return sync(rest, process.cwd());
    case "serve":
      return serve(rest, process.cwd());
    case "mcp":
      return mcp(rest, process.cwd());
    default:
      process.stderr.write(`Unknown command "${command}"\n\n${USAGE}`);
      return 1;
  }
}

process.exitCode = await main(process.argv.slice(2)).catch((err: unknown) => {
  // An error written for the user (a state.json that is not JSON) is its message; any other keeps its stack, which a report needs.
  process.stderr.write(err instanceof Error && err.constructor === Error ? `omniqa ${process.argv[2] ?? ""}: ${err.message.split("\n")[0]}\n` : `${err instanceof Error ? err.stack : String(err)}\n`);
  return 1;
});
