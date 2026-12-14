import { existsSync } from "node:fs";
import { join } from "node:path";
import { stderr, stdout } from "node:process";
import { buildIndex, INDEX_FILE, KNOWLEDGE_DIR, recordKnowledge } from "@omniqa/core";

export const hasKnowledge = (cwd: string): boolean => existsSync(join(cwd, KNOWLEDGE_DIR));

/** Rebuild `.omniqa/index.sqlite` from `.omniqa/knowledge/**\/*.md` and note it in state.json. */
export async function indexProject(cwd: string): Promise<{ files: number; chunks: number }> {
  const r = await buildIndex({ knowledgeDir: join(cwd, KNOWLEDGE_DIR), dbFile: join(cwd, INDEX_FILE) });
  await recordKnowledge(cwd, { lastIndex: new Date().toISOString(), chunks: r.chunks });
  return r;
}

const USAGE = `omniqa index

  Rebuild ${INDEX_FILE} from ${KNOWLEDGE_DIR}/**/*.md: what the agents search. omniqa ingest, omniqa crawl, the
  knowledge build, omniqa test and omniqa sync rebuild it themselves; this is for a knowledge file edited by hand.
`;

/** `omniqa index` */
export async function reindex(args: string[], cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    return 0;
  }
  // A mistyped flag is said, not taken for nothing: the command would rebuild the index all the same.
  if (args.length > 0) {
    stderr.write(`omniqa index: takes no argument (${args.join(" ")}); omniqa index --help\n`);
    return 1;
  }
  if (!hasKnowledge(cwd)) {
    stderr.write(`omniqa index: no ${KNOWLEDGE_DIR}; run omniqa ingest or omniqa crawl first\n`);
    return 1;
  }
  const { files, chunks } = await indexProject(cwd);
  stdout.write(`indexed ${chunks} chunks from ${files} files\n`);
  return 0;
}
