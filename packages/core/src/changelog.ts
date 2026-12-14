import type { ChangeCommit, ChangeFile, ChangeSet } from "./adapters.ts";
import { git } from "./git.ts";

/** A file's hunks beyond this are cut: the fixer reads them, the impact needs their headers. */
export const MAX_PATCH = 20_000;

/** The old-side ranges of every `@@ -a,b +c,d @@` header; a pure insertion (`-a,0`) counts as one line at `a`. */
export function hunksOf(patch: string): { from: number; count: number }[] {
  return [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)].map((m) => ({ from: Number(m[1]), count: Math.max(1, Number(m[2] ?? 1)) }));
}

/** `git diff` output split per `diff --git a/x b/y` block: the new path → the text from its first `@@` (capped); a block without hunks is left out. */
export function parseUnifiedDiff(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  // ponytail: paths with spaces or quotes (git quotes them) are not unescaped; a product with such source paths gets them as git prints them.
  for (const block of text.split(/^(?=diff --git )/m)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(block);
    if (header === null) continue;
    const at = block.search(/^@@ /m);
    if (at < 0) continue;
    const hunks = block.slice(at);
    out[header[2] as string] = (hunks.endsWith("\n") ? hunks : `${hunks}\n`).slice(0, MAX_PATCH);
  }
  return out;
}

/** `o/r` → `r`, `/path/to/r.git/` → `r`. */
export const repoNameOf = (repo: string): string => repo.replace(/\/+$/, "").replace(/\.git$/, "").split("/").pop() || repo;

const STATUS: Record<string, ChangeFile["status"]> = { A: "added", M: "modified", D: "removed", R: "renamed", C: "added", T: "modified" };

/** The change set between two commits of a repository on disk: `git diff --name-status`, the hunks, the commits oldest first. */
export async function localChangeSet(repoDir: string, repo: string, before: string, after: string, kind: ChangeSet["kind"] = "manual"): Promise<ChangeSet> {
  for (const sha of [before, after]) {
    await git(repoDir, ["cat-file", "-e", `${sha}^{commit}`]).catch(() => {
      throw new Error(`unknown commit ${sha} in ${repoDir}`);
    });
  }
  const names = await git(repoDir, ["diff", "--name-status", "-M", before, after]);
  const patches = parseUnifiedDiff(await git(repoDir, ["diff", "-U0", "-M", before, after]));
  const files: ChangeFile[] = [];
  for (const line of names.split("\n").filter((l) => l !== "")) {
    const [code, a, b] = line.split("\t") as [string, string, string | undefined];
    const status = STATUS[code[0] as string] ?? "modified";
    const path = status === "renamed" ? (b as string) : a;
    const file: ChangeFile = { path, status };
    if (status === "renamed") file.from = a;
    if (patches[path] !== undefined) file.patch = patches[path];
    files.push(file);
  }
  files.sort((x, y) => (x.path < y.path ? -1 : 1));
  const log = before === after ? "" : await git(repoDir, ["log", "--reverse", "--format=%H%x09%s", `${before}..${after}`]);
  const commits: ChangeCommit[] = log.split("\n").filter((l) => l !== "").map((l) => ({ sha: l.slice(0, l.indexOf("\t")), title: l.slice(l.indexOf("\t") + 1) }));
  const c: ChangeSet = { host: "local", repo, kind, before, after, files, commits };
  const last = commits.at(-1);
  if (last !== undefined) c.title = last.title;
  return c;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A change set's hunks as a prompt shows them: `--- <path>` and the file's hunks, the `first` paths first, `only` these when given; cut at `cap` characters, where the last line says how many files did not fit. */
export function changeHunks(c: ChangeSet, o: { first?: string[]; only?: Set<string>; cap: number }): string {
  const withHunks = c.files.filter((f) => f.patch !== undefined && (o.only === undefined || o.only.has(f.path)));
  const first = new Set(o.first ?? []);
  const files = [...withHunks.filter((f) => first.has(f.path)), ...withHunks.filter((f) => !first.has(f.path))];
  let text = "";
  for (const [i, f] of files.entries()) {
    text += `--- ${f.path}\n${f.patch}`;
    if (text.length > o.cap) return `${text.slice(0, o.cap)}\n… truncated${i === files.length - 1 ? "" : `; ${plural(files.length - 1 - i, "more file")}`}`;
  }
  return text.trimEnd() || "none";
}

/** `push on o/r (abc1234..def5678): 2 commits, 3 files` */
export const describeChangeSet = (c: ChangeSet): string => `${c.kind} on ${c.repo} (${c.before.slice(0, 7)}..${c.after.slice(0, 7)}): ${plural(c.commits.length, "commit")}, ${plural(c.files.length, "file")}`;

/** The change set as reports and prompts show it: the line with its title, the last ten commits, the files with their statuses. */
export function changeSetLines(c: ChangeSet): string[] {
  const commits = c.commits.slice(-10).map((x) => `  ${x.sha.slice(0, 7)} ${x.title}`);
  const more = c.commits.length - 10;
  const files = c.files.slice(0, 20).map((f) => `${f.path} (${f.status}${f.from === undefined ? "" : ` from ${f.from}`})`);
  return [`${describeChangeSet(c)}${c.title === undefined ? "" : ` — ${c.title}`}`, ...(more > 0 ? [`  … ${more} earlier commits`] : []), ...commits, `  files: ${files.join(", ") || "none"}${c.files.length > 20 ? `, … and ${c.files.length - 20} more` : ""}`];
}
