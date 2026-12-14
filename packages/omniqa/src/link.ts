import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The omniqa package this CLI runs from: the directory holding its package.json and dist/. */
export const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The omniqa a resolver finds from `cwd`: the nearest node_modules/omniqa with its package.json, in the folder or a parent,
 * as its real path. Checked on the file system, because a failed require.resolve caches the missing package.json and the
 * config's import then fails after the link exists.
 */
const resolved = (cwd: string): string | undefined => {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const found = join(dir, "node_modules", "omniqa");
    if (existsSync(join(found, "package.json"))) return realpathSync(found);
    if (dirname(dir) === dir) return undefined;
  }
};

/**
 * A project folder imports omniqa (omniqa.config.ts, the tests). There is no npm package to add, so the folder gets the
 * link a package manager would make: node_modules/omniqa to the package this CLI runs from. Nothing happens when the
 * omniqa that resolves from the folder is this one. A link to another one is replaced, a clone that moved or another
 * install on the machine: a test file would import that one's omniqa/test, and the runner of this one could not run it.
 * A real directory is never touched: omniqa installed into the project as a package stays the project's, and any other
 * makes the symlink fail with EEXIST. Returns the link it made.
 */
export async function linkOmniqa(cwd: string): Promise<string | undefined> {
  if (resolved(cwd) === realpathSync(PACKAGE_DIR)) return undefined;
  const link = join(cwd, "node_modules", "omniqa");
  if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) await rm(link);
  else if (existsSync(join(link, "package.json"))) return undefined;
  await mkdir(join(cwd, "node_modules"), { recursive: true });
  await symlink(PACKAGE_DIR, link, "junction");
  return link;
}
