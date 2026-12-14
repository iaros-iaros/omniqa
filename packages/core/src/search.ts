import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { DatabaseSync } from "./sqlite.ts";

export const KNOWLEDGE_DIR = join(".omniqa", "knowledge");
export const INDEX_FILE = join(".omniqa", "index.sqlite");

export interface Chunk {
  heading: string;
  body: string;
}

/** Split markdown on `## ` lines outside code fences. Text before the first H2 becomes a chunk headed by the H1, else by `fallbackHeading`. */
export function chunkMarkdown(text: string, fallbackHeading: string): Chunk[] {
  const chunks: Chunk[] = [];
  let heading: string | undefined;
  let h1: string | undefined;
  let lines: string[] = [];
  let fenced = false;
  const flush = () => {
    const body = lines.join("\n").trim();
    if (heading !== undefined || body !== "") chunks.push({ heading: heading ?? h1 ?? fallbackHeading, body });
    lines = [];
  };
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    if (!fenced && line.startsWith("## ")) {
      flush();
      heading = line.slice(3).trim();
    } else if (!fenced && heading === undefined && h1 === undefined && line.startsWith("# ")) {
      h1 = line.slice(2).trim();
    } else {
      lines.push(line);
    }
  }
  flush();
  return chunks;
}

/** `"buy" OR "widgets"`: every word of two or more letters, so a natural-language question still matches; bm25 ranks the chunks with more of them first. */
export function ftsQuery(text: string): string {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((w) => w.length >= 2);
  return [...new Set(words)].map((w) => `"${w}"`).join(" OR ");
}

export interface Hit {
  /** Posix path relative to the knowledge directory. */
  file: string;
  heading: string;
  /** The matched words in context, bracketed. */
  snippet: string;
  /** The whole chunk. */
  body: string;
}

export type Search = (query: string, limit?: number) => Hit[];

const SCHEMA = "CREATE VIRTUAL TABLE chunks USING fts5(file, heading, body, tokenize='porter unicode61')";

async function markdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/"))
    .toSorted();
}

/** Rebuild the FTS5 table from every `*.md` under `knowledgeDir`. The database is disposable: gitignored, rebuilt from the files. */
export async function buildIndex(opts: { knowledgeDir: string; dbFile: string }): Promise<{ files: number; chunks: number }> {
  const files = await markdownFiles(opts.knowledgeDir);
  await mkdir(dirname(opts.dbFile), { recursive: true });
  const db = new DatabaseSync(opts.dbFile);
  try {
    db.exec("DROP TABLE IF EXISTS chunks");
    db.exec(SCHEMA);
    const insert = db.prepare("INSERT INTO chunks (file, heading, body) VALUES (?, ?, ?)");
    let chunks = 0;
    db.exec("BEGIN");
    for (const file of files) {
      for (const chunk of chunkMarkdown(await readFile(join(opts.knowledgeDir, file), "utf8"), file)) {
        insert.run(file, chunk.heading, chunk.body);
        chunks++;
      }
    }
    db.exec("COMMIT");
    return { files: files.length, chunks };
  } finally {
    db.close();
  }
}

/** Open an index built by `buildIndex`. `search` is synchronous: node:sqlite is. `count` is the number of indexed chunks. */
export function openIndex(dbFile: string): { search: Search; count(): number; close(): void } {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  // Headings weigh four times a body word: "## Cart" should beat a page that merely mentions the cart.
  const query = db.prepare("SELECT file, heading, body, snippet(chunks, 2, '[', ']', '…', 24) AS snippet FROM chunks WHERE chunks MATCH ? ORDER BY bm25(chunks, 1, 4, 1) LIMIT ?");
  return {
    search(text, limit = 5) {
      const match = ftsQuery(text);
      if (match === "") return [];
      // At most two chunks per file: a crawled page or a repo map would otherwise fill every slot by itself.
      const perFile = new Map<string, number>();
      return (query.all(match, limit * 4) as unknown as Hit[]).filter((h) => {
        const n = perFile.get(h.file) ?? 0;
        perFile.set(h.file, n + 1);
        return n < 2;
      }).slice(0, limit);
    },
    count: () => (db.prepare("SELECT count(*) AS n FROM chunks").get() as { n: number }).n,
    close: () => db.close(),
  };
}
