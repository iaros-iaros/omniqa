import { join } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { accountOn, KNOWLEDGE_DIR, loadProduct, onlyOn, recordKnowledge, redactor, resolveEnvironmentUrl, selectEnvironment, productSecrets } from "@omniqa/core";
import { contextOptionsFor, crawlSite, launchBrowser, type CrawlOptions } from "@omniqa/web";
import { gatherHosts } from "./knowledge.ts";
import { indexProject } from "./reindex.ts";
import { dotenv } from "./test.ts";

const USAGE = `omniqa crawl [options]

  Read-only crawl of the selected environment into .omniqa/knowledge/crawl/, then rebuilds the index.
  Follows same-origin links only; never clicks or submits. Logs in as the crawl account from product.yaml when there is one.
  A walk that cannot be made (the site does not answer, its start page is an error or sends the visitor to another site,
  crawl.exclude or the deny list keeps the crawl from it, the account does not sign in) writes nothing, keeps the earlier
  crawl and exits 1.

  --env <name>            product.yaml environment (default: the first with explore on, dev tier first, else the first)
  --max-pages <n>         page budget (default: crawl.max_pages, 50)
  --max-depth <n>         link depth from the base url (default: crawl.max_depth, 3)
  --account <name>        log in as this product.yaml account (default: crawl.account, else the first account, of those the environment has)
  --no-login              crawl as a guest
`;

const OPTIONS = {
  env: { type: "string" },
  "max-pages": { type: "string" },
  "max-depth": { type: "string" },
  account: { type: "string" },
  "no-login": { type: "boolean" },
  // Taken and ignored, so that an older command line still runs: the crawl needs no leave, since no model acts in it.
  "allow-explore": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

function positive(flag: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
  return n;
}

export async function crawl(args: string[], cwd: string): Promise<number> {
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
  const env = { ...dotenv(cwd), ...process.env };
  let options: CrawlOptions;
  try {
    const product = await loadProduct(cwd, env);
    const { name, environment } = selectEnvironment(product, values.env);
    const accountName = values["no-login"] === true ? undefined : (values.account ?? [product.crawl.account, ...Object.keys(product.accounts)].find((n) => n !== undefined && accountOn(product, n, name)));
    if (accountName !== undefined && product.accounts[accountName] === undefined) throw new Error(`account ${JSON.stringify(accountName)} is not in product.yaml`);
    if (accountName !== undefined && !accountOn(product, accountName, name)) throw new Error(`account ${JSON.stringify(accountName)} is ${onlyOn(product, accountName)}, not on ${name}`);
    options = {
      baseUrl: resolveEnvironmentUrl(environment, env.OMNIQA_BRANCH ? { branch: env.OMNIQA_BRANCH } : {}),
      outDir: join(cwd, KNOWLEDGE_DIR, "crawl"),
      maxPages: positive("--max-pages", values["max-pages"], product.crawl.maxPages),
      maxDepth: positive("--max-depth", values["max-depth"], product.crawl.maxDepth),
      exclude: product.crawl.exclude,
      deny: environment.deny,
      seeds: product.crawl.seeds,
      seed: environment,
      redact: redactor(productSecrets(product)),
      log: (line) => stderr.write(`omniqa crawl: ${line}\n`),
    };
    if (accountName !== undefined) options.account = { name: accountName, fields: product.accounts[accountName] as Record<string, string>, loginPath: product.crawl.loginPath, ...(product.crawl.signedIn === undefined ? {} : { signedIn: product.crawl.signedIn }) };
  } catch (err) {
    stderr.write(`omniqa crawl: ${(err as Error).message}\n`);
    return 1;
  }
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage(contextOptionsFor(options.seed, options.baseUrl));
    const r = await crawlSite(page, options);
    // A walk that was not made (the site did not answer, its start page is an error, the account did not sign in) is no crawl of 0 pages.
    if (r.unreachable !== undefined) {
      stderr.write(`omniqa crawl: ${options.baseUrl} was not crawled: ${r.unreachable}; what an earlier crawl wrote stays\n`);
      return 1;
    }
    stdout.write(`crawled ${r.pages} pages of ${options.baseUrl} as ${r.as}: ${r.added.length} added, ${r.removed.length} removed, ${r.changed.length} changed\n`);
    await recordKnowledge(cwd, { lastCrawl: new Date().toISOString(), pages: r.pages });
    const hosts = await gatherHosts(cwd, options.baseUrl, [r]);
    if (hosts !== undefined) stdout.write(`${hosts}\n`);
  } catch (err) {
    stderr.write(`omniqa crawl: ${(err as Error).message}\n`);
    return 1;
  } finally {
    await browser.close();
  }
  const { files, chunks } = await indexProject(cwd);
  stdout.write(`indexed ${chunks} chunks from ${files} files\n`);
  return 0;
}
