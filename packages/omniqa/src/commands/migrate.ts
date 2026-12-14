import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { loadConfig } from "@omniqa/core";

const USAGE = `omniqa migrate

  Moves a project written for OmniQA's Playwright runner to its own runner: relative imports in the test files
  get their .ts extension, types imported from @playwright/test come from omniqa/test, playwright.config.ts goes when it
  is the one omniqa init wrote, and the lines that use what the runner no longer offers are listed for you to change.
`;

/** What omniqa init wrote before the runner moved. */
export const PLAYWRIGHT_CONFIG = 'import { playwrightConfig } from "omniqa/playwright";\nimport config from "./omniqa.config";\n\nexport default playwrightConfig(config);\n';
const DROPPED = /\b(expect\.soft|toHaveScreenshot|toMatchSnapshot|toMatchAriaSnapshot|describe\.(configure|serial|parallel|fixme)|test\.(slow|fail)|beforeAll|afterAll)\b/;
const RELATIVE_IMPORT = /((?:from|import)\s*\(?\s*["'])(\.\.?\/[^"']+)(["'])/g;
const hasExtension = (spec: string): boolean => /\.[cm]?[jt]sx?$|\.json$/.test(spec);

/** `./x` → `./x.ts` where `x.ts` exists next to the file (or `./x/index.ts`), `./x.js` → `./x.ts` where only the `.ts` exists (the TypeScript convention); anything else stays. */
function withExtension(spec: string, dir: string): string {
  if (spec.endsWith(".js") && !existsSync(resolve(dir, spec)) && existsSync(resolve(dir, spec.replace(/\.js$/, ".ts")))) return spec.replace(/\.js$/, ".ts");
  if (hasExtension(spec)) return spec;
  if (existsSync(resolve(dir, `${spec}.ts`))) return `${spec}.ts`;
  if (existsSync(resolve(dir, spec, "index.ts"))) return `${spec}/index.ts`;
  return spec;
}

/** One file's text migrated, with the lines (1-based) a human must look at. */
export function migrateSource(text: string, dir: string): { text: string; flagged: string[] } {
  const flagged: string[] = [];
  const lines = text.split("\n").map((line, i) => {
    const out = line
      .replace(RELATIVE_IMPORT, (_all, before: string, spec: string, after: string) => `${before}${withExtension(spec, dir)}${after}`)
      .replace(/(import\s+type\s+\{[^}]*\}\s+from\s+["'])@playwright\/test(["'])/, "$1omniqa/test$2");
    if (DROPPED.test(out)) flagged.push(`${i + 1}: ${out.trim()}`);
    return out;
  });
  return { text: lines.join("\n"), flagged };
}

function walk(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name === "node_modules" || entry.name === "__recordings__") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
}

/** The test files with a relative import migrate would rewrite: what the Playwright runner's Babel resolved. Relative to cwd. */
export function unmigratedSpecs(cwd: string, testDir: string): string[] {
  const files: string[] = [];
  walk(resolve(cwd, testDir), files);
  return files.filter((f) => [...readFileSync(f, "utf8").matchAll(RELATIVE_IMPORT)].some((m) => withExtension(m[2] as string, dirname(f)) !== m[2])).map((f) => relative(cwd, f));
}

export async function migrate(args: string[], cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    return 0;
  }
  if (args.length > 0) {
    stderr.write(`omniqa migrate: takes no arguments\n\n${USAGE}`);
    return 1;
  }
  let testDir: string;
  try {
    testDir = (await loadConfig(cwd)).testDir;
  } catch (err) {
    stderr.write(`omniqa migrate: ${(err as Error).message}\n`);
    return 1;
  }
  const files: string[] = [];
  walk(resolve(cwd, testDir), files);
  const lines: string[] = [];
  let changed = 0;
  for (const file of files) {
    const before = readFileSync(file, "utf8");
    const { text, flagged } = migrateSource(before, dirname(file));
    if (text !== before) {
      writeFileSync(file, text);
      changed++;
      lines.push(`  ${relative(cwd, file)}: imports updated`);
    }
    for (const f of flagged) lines.push(`  ${relative(cwd, file)}:${f} — not available on this runner`);
  }
  const config = join(cwd, "playwright.config.ts");
  if (existsSync(config)) {
    if (readFileSync(config, "utf8") === PLAYWRIGHT_CONFIG) {
      rmSync(config);
      lines.push("  playwright.config.ts: deleted (omniqa test reads omniqa.config.ts)");
    } else {
      lines.push("  playwright.config.ts: no longer read; it differs from the one omniqa init wrote, so it is kept for you to delete");
    }
  }
  stdout.write(`migrated ${changed} of ${files.length} test files\n${lines.join("\n")}${lines.length === 0 ? "" : "\n"}`);
  return 0;
}
