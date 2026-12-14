import { join } from "node:path";
import { stderr, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { collectProjectCoverage, SCHEME_PAGE, writeSchemePage } from "@omniqa/core";
import { openInBrowser } from "./plan-review.ts";

const USAGE = `omniqa scheme [--no-open]

  The product scheme as a page in your browser, written from .omniqa/knowledge/scheme.md, the repo maps, the crawl and the
  plan without a model call: the tiers (frontend, backend, datastore, third party) as blocks, each opening into its parts,
  each part into what it does, who it talks to, its pages and routes, the endpoints it serves, its entities and its tests
  with their status. The page is ${SCHEME_PAGE}, refreshed wherever README.md's block is (plan, write, test, knowledge
  build, sync) and committed with it.

  --no-open   Write the page without opening it
`;

/** Refresh the page from the project's files and open it; exit 1 without a scheme. */
export async function scheme(args: string[], cwd: string): Promise<number> {
  let flags: { "no-open"?: boolean; help?: boolean };
  try {
    flags = parseArgs({ args, options: { "no-open": { type: "boolean" }, help: { type: "boolean", short: "h" } }, strict: true, allowPositionals: false }).values;
  } catch (err) {
    stderr.write(`omniqa scheme: ${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (flags.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  const coverage = await collectProjectCoverage(cwd).catch(() => undefined);
  if (!(await writeSchemePage(cwd, coverage))) {
    stderr.write("omniqa scheme: no scheme yet; omniqa knowledge build writes .omniqa/knowledge/scheme.md\n");
    return 1;
  }
  const opened = flags["no-open"] !== true && openInBrowser(pathToFileURL(join(cwd, SCHEME_PAGE)).href);
  stdout.write(`Scheme: ${opened ? "opened" : "wrote"} ${SCHEME_PAGE} (the tiers and their parts, how they connect, each part's pages, endpoints and tests; refreshed with README.md)\n`);
  return 0;
}
