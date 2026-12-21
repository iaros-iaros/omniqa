import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recordedCommit } from "./ingest.ts";

/**
 * A citation of a crawled page (`crawl/signup.md › Page`) where the page is now. The knowledge build keeps a guest's pages in
 * the crawl's own folder while the environment has no account and in its guest/ folder once it has one, so a plan made before
 * the accounts cites the old place; the same page in the other place is the one it meant. A citation whose file is there, or
 * that names no crawled page, is as it was.
 * ponytail: the guest's pages alone; a page of an account's own pass, which moves when the accounts change order, stays cited where it was.
 */
export function currentRef(knowledgeDir: string, ref: string): string {
  const [file = "", ...section] = ref.split(" › ");
  if (!file.startsWith("crawl/") || existsSync(join(knowledgeDir, file))) return ref;
  const moved = /(^|\/)guest\/[^/]+$/.test(file) ? file.replace(/guest\/([^/]+)$/, "$1") : file.replace(/[^/]+$/, "guest/$&");
  return existsSync(join(knowledgeDir, moved)) ? [moved, ...section].join(" › ") : ref;
}

/** The version line every knowledge file carries after its H1: the repo commits it describes and when it was written. */
export const KNOWLEDGE_STAMP = /^<!-- knowledge: (.+?) (\d{4}-\d\d-\d\dT\S+) -->$/m;

export const knowledgeStamp = (commit: string, at: Date): string => `<!-- knowledge: ${commit} ${at.toISOString()} -->`;

/** `stamp` after the first line when it is an H1, else first; an existing stamp is replaced. */
export function stampKnowledge(text: string, stamp: string): string {
  const stripped = text.replace(new RegExp(`${KNOWLEDGE_STAMP.source}\n?`, "m"), "");
  const nl = stripped.indexOf("\n");
  const first = nl < 0 ? stripped : stripped.slice(0, nl);
  if (first.startsWith("# ")) return `${first}\n${stamp}${nl < 0 ? "\n" : stripped.slice(nl)}`;
  return `${stamp}\n${stripped}`;
}

export function readKnowledgeStamp(text: string): { commit: string; at: string } | undefined {
  const m = KNOWLEDGE_STAMP.exec(text);
  return m === null ? undefined : { commit: m[1] as string, at: m[2] as string };
}

/** `api f4d650d, web 9d7af12`: the repo maps' recorded commits by name; `no-repo` when there is no map with a commit. */
export async function knowledgeCommit(knowledgeDir: string): Promise<string> {
  const parts: string[] = [];
  for (const name of (await readdir(join(knowledgeDir, "repos")).catch(() => [])).toSorted()) {
    const commit = recordedCommit(await readFile(join(knowledgeDir, "repos", name, "map.md"), "utf8").catch(() => ""));
    if (commit !== undefined) parts.push(`${name} ${commit}`);
  }
  return parts.length === 0 ? "no-repo" : parts.join(", ");
}

/** Stamp every `repos/<name>/map.md` with the current knowledge commit; the commit of the maps themselves, so every map carries the same line. Returns the stamp. */
export async function stampMaps(knowledgeDir: string, at = new Date()): Promise<string> {
  const stamp = knowledgeStamp(await knowledgeCommit(knowledgeDir), at);
  for (const name of (await readdir(join(knowledgeDir, "repos")).catch(() => [])).toSorted()) {
    const file = join(knowledgeDir, "repos", name, "map.md");
    const text = await readFile(file, "utf8").catch(() => undefined);
    if (text !== undefined) await writeFile(file, stampKnowledge(text, stamp));
  }
  return stamp;
}
