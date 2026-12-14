import { join, relative } from "node:path";
import { stderr, stdout } from "node:process";
import { parseArgs } from "node:util";
import { createModels, ingest as ingestRepo, ingestDocs, KNOWLEDGE_DIR, loadConfig, loadProduct, readState, recordKnowledge, repoDocSources, stampMaps, type Models } from "@omniqa/core";
import { indexProject } from "./reindex.ts";
import { dotenv } from "./test.ts";

const USAGE = `omniqa ingest [--deep] <path|git-url>...

  Writes .omniqa/knowledge/repos/<name>/map.md per repository, reads its README.md and the markdown under its docs/ into
  .omniqa/knowledge/docs/<name>/ (what a docs: entry of product.yaml already names is left to that entry), then rebuilds the index.
  Re-ingest is incremental: unchanged when the commit is the recorded one, otherwise rewritten with the diff listed.

  --deep    Ask the writer model for an overview section (needs omniqa.config.ts and its key)
`;

export async function ingest(args: string[], cwd: string): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: { deep: { type: "boolean" }; help: { type: "boolean"; short: "h" } }; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args, strict: true, allowPositionals: true, options: { deep: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  } catch (err) {
    stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (parsed.values.help === true) {
    stdout.write(USAGE);
    return 0;
  }
  if (parsed.positionals.length === 0) {
    stderr.write(USAGE);
    return 1;
  }
  const knowledgeDir = join(cwd, KNOWLEDGE_DIR);
  let models: Models | undefined;
  if (parsed.values.deep === true) {
    try {
      models = createModels((await loadConfig(cwd)).models, { env: { ...dotenv(cwd), ...process.env } });
    } catch (err) {
      stderr.write(`omniqa ingest: ${(err as Error).message}\n`);
      return 1;
    }
  }
  const names: string[] = [];
  for (const source of parsed.positionals) {
    try {
      const r = await ingestRepo({ source, knowledgeDir, deep: parsed.values.deep === true, models, log: (line) => stderr.write(`omniqa ingest: ${line}\n`) });
      stdout.write(`ingested ${r.name}: ${relative(cwd, r.file)} (${r.status}, ${r.files} files)\n`);
      names.push(r.name);
    } catch (err) {
      stderr.write(`omniqa ingest: ${source}: ${(err as Error).message}\n`);
      return 1;
    }
  }
  const stamp = await stampMaps(knowledgeDir);
  // ponytail: a product.yaml that does not load (an account's $VAR unset) means no docs: entries to leave files to; a file both name is then read twice.
  const product = await loadProduct(cwd, { ...dotenv(cwd), ...process.env }).catch(() => undefined);
  for (const source of await repoDocSources(cwd, { repos: parsed.positionals, ...(product?.docs === undefined ? {} : { docs: product.docs }) })) {
    try {
      const d = await ingestDocs({ ...source, knowledgeDir, stamp });
      for (const note of d.notes) stderr.write(`omniqa ingest: docs ${d.name}: ${note}\n`);
      stdout.write(`docs ${d.name}: ${d.files} files (${d.written} written, ${d.unchanged} unchanged) → ${relative(cwd, d.dir)}/\n`);
    } catch (err) {
      stderr.write(`omniqa ingest: docs ${source.label}: ${(err as Error).message.split("\n")[0]}; skipped\n`);
    }
  }
  const known = (await readState(cwd)).knowledge?.repos ?? [];
  await recordKnowledge(cwd, { lastIngest: new Date().toISOString(), repos: [...new Set([...known, ...names])].toSorted() });
  const { files, chunks } = await indexProject(cwd);
  stdout.write(`indexed ${chunks} chunks from ${files} files\n`);
  return 0;
}
