import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { parse } from "yaml";
import { loadConfig } from "./config.ts";
import { collectProjectCoverage, COVERAGE_FILE, renderCoverageMarkdown, type Coverage } from "./coverage.ts";
import { renderSchemeSvg, SCHEME_IMAGE } from "./diagram.ts";
import { writeSchemePage } from "./scheme-page.ts";
import { parseSchemeOutline, schemeOverview, type SchemeOutline } from "./dissect/scheme.ts";
import { git, parseRemote, remoteUrl } from "./git.ts";
import { PRODUCT_FILE, tierOf } from "./product.ts";
import { KNOWLEDGE_DIR } from "./search.ts";
import { readState, type SchemeState } from "./state.ts";

/** The project's README, next to its config: a block about the product between two markers, the rest the user's. */
export const README_FILE = "README.md";
const BEGIN = "<!-- omniqa:begin: generated from .omniqa/product.yaml, the scheme and the plan; edits inside are replaced -->";
const END = "<!-- omniqa:end -->";
const BY_KNOWLEDGE = "Filled in by `omniqa knowledge build`.";
const SCHEME_NOTE: Partial<Record<SchemeState, string>> = {
  draft: "_Draft: the reviewer has not approved the scheme yet._",
  needsHuman: "_The reviewer did not approve the scheme; its feedback is in .omniqa/knowledge/review.md._",
};

export interface ReadmeEnvironment {
  name: string;
  url: string;
  tier: string;
  /** `read-only` (mutations off), `replay only` (explore off), both, or empty. */
  notes: string;
}

export interface ReadmeInputs {
  name: string;
  /** The scheme's Overview without its sources; empty before the knowledge build. */
  overview: string;
  /** `knowledge.scheme` in state.json; none recorded reads as a draft, as `omniqa status` reads it. */
  scheme?: SchemeState;
  environments: ReadmeEnvironment[];
  /** The scheme's parts and connections, drawn as `SCHEME_IMAGE`; no parts before the knowledge build. */
  outline: SchemeOutline;
  /** Where the host publishes the scheme page, once init wrote the Pages deployment. */
  site?: string;
  /** The config's test directory, relative to the project. */
  testDir: string;
  /** Tests on disk: none yet, and the block says what writes them. */
  tests: number;
}

/** written: created, replaced or appended; unchanged: the block was current; no markers: a README of the user's, left alone; begin without end: left alone. */
export type ReadmeOutcome = "written" | "unchanged" | "no markers" | "begin without end";

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
// ponytail: a part or connection label keeps its first sentence, one line per node; the whole text is in scheme.md. ICU sentence breaks cut after an abbreviation before a capital ("e.g. Stripe"); a splitter with abbreviation suppressions is the upgrade.
const firstSentence = (s: string): string => ([...sentences.segment(s.trim())][0]?.segment ?? "").trim();

const KIND_WORD: Record<string, string> = { thirdparty: "third party" };

/** Under the picture: each part with its kind and the first sentence of its responsibilities. */
const partLines = (o: SchemeOutline): string[] => o.parts.map((p) => `- **${p.name}** · ${KIND_WORD[p.kind] ?? p.kind} — ${firstSentence(p.responsibilities)}`);

/** The block between the markers: what the product is, its environments, how the parts connect as a picture with a line per part, how to work here. The coverage stays in tests/coverage.md, so a big product keeps a short README. */
export function renderReadmeBlock(i: ReadmeInputs): string {
  const note = SCHEME_NOTE[i.scheme ?? "draft"];
  const plan = `${i.testDir}/plan.md`;
  const coverage = `${i.testDir}/${COVERAGE_FILE}`;
  // An HTML comment from the model's Overview shows as text, so it can never carry a marker line.
  return [
    BEGIN,
    `## What ${i.name} is`,
    "",
    ...(i.overview === "" ? [BY_KNOWLEDGE] : [i.overview.replace(/<!--/g, "&lt;!--"), ...(note === undefined ? [] : ["", note])]),
    "",
    "## Environments",
    "",
    ...(i.environments.length === 0
      ? ["None in .omniqa/product.yaml yet."]
      : ["| environment | url | tier | notes |", "|---|---|---|---|", ...i.environments.map((e) => `| ${[e.name, e.url, e.tier, e.notes].map(cell).join(" | ")} |`)]),
    "",
    "## How the parts connect",
    "",
    ...(i.outline.parts.length === 0 ? [BY_KNOWLEDGE] : [`![How the parts of ${i.name} connect](${SCHEME_IMAGE})`, "", ...partLines(i.outline)]),
    "",
    "## Working here",
    "",
    ...(i.tests === 0 ? ["- No tests yet: `omniqa write` writes the planned cases (`--priority P0` for the P0 ones first)."] : []),
    `- \`omniqa test\` runs the tests, \`omniqa coverage\` shows what is covered, \`omniqa scheme\` opens the scheme as a page${i.site === undefined ? "" : ` (published at ${i.site})`}, \`omniqa chat\` answers questions about all three.`,
    "- `omniqa write --priority P1` writes the next planned cases; `omniqa sync` applies a product change to the knowledge and the tests.",
    `- [${plan}](${plan}): the test plan · [.omniqa/knowledge/scheme.md](.omniqa/knowledge/scheme.md): the product scheme with its sources · [${coverage}](${coverage}): coverage and the last results · [.omniqa/product.yaml](.omniqa/product.yaml): environments and accounts · [.omniqa/instructions.md](.omniqa/instructions.md): notes for the agents`,
    END,
  ].join("\n");
}

const intro = (name: string): string => `# ${name}\n\nQA project for ${name}, tested with [OmniQA](https://github.com/iaros-iaros/omniqa). Write your own notes outside the generated block below; OmniQA rewrites only what is between its markers.\n`;

/** The block's begin and end lines in a README, -1 when missing; an end line counts only after the begin line. */
const markers = (lines: string[]): { begin: number; end: number } => {
  const begin = lines.findIndex((l) => l.startsWith("<!-- omniqa:begin"));
  return { begin, end: begin < 0 ? -1 : lines.findIndex((l, n) => n > begin && l.trim() === END) };
};

/**
 * README.md's next text: created when missing, the block replaced between its markers, appended by init to a README without
 * them. Otherwise a README without markers is the user's, and one with a begin line but no end line is never touched.
 * ponytail: the block is replaced whole, so an edit inside the markers is lost; the intro says to write outside them. A hash of the last block written, kept in state.json, would let an edited block stand.
 */
export function mergeReadme(current: string | undefined, block: string, name: string, append: boolean): { outcome: ReadmeOutcome; text?: string } {
  if (current === undefined) return { outcome: "written", text: `${intro(name)}\n${block}\n` };
  const lines = current.split("\n");
  const { begin, end } = markers(lines);
  if (begin >= 0 && end < 0) return { outcome: "begin without end" };
  if (begin < 0) return append ? { outcome: "written", text: `${current.replace(/\n*$/, "\n")}\n${block}\n` } : { outcome: "no markers" };
  const text = [...lines.slice(0, begin), block, ...lines.slice(end + 1)].join("\n");
  return text === current ? { outcome: "unchanged" } : { outcome: "written", text };
}

// ponytail: only a file named exactly README.md is managed. Another case (readme.md) is the user's: on a case-insensitive
// filesystem README.md would open it while git tracks the other name, and on a case-sensitive one a second file would
// collide on checkout. Resolving the real name for reads, writes and commits is the upgrade; README.rst is not looked for.
const otherCase = async (cwd: string): Promise<boolean> =>
  (await readdir(cwd).catch(() => [] as string[])).some((n) => n !== README_FILE && n.toLowerCase() === README_FILE.toLowerCase());

/** Whether README.md holds the block: only then do OmniQA's commits carry it, since a README without the markers is the user's. */
export async function readmeHasBlock(cwd: string): Promise<boolean> {
  if (await otherCase(cwd)) return false;
  const text = await readFile(join(cwd, README_FILE), "utf8").catch(() => "");
  return markers(text.split("\n")).end >= 0;
}

/** product.yaml as written, `$VAR` references left unresolved: the name, and each environment's url (credentials, query and fragment removed: a share link carries a token), tier and switches. */
async function productFacts(cwd: string): Promise<{ name: string; environments: ReadmeEnvironment[] }> {
  const doc = (parse(await readFile(join(cwd, PRODUCT_FILE), "utf8").catch(() => "")) ?? {}) as { name?: unknown; environments?: Record<string, Record<string, unknown> | null> | null };
  return {
    name: typeof doc.name === "string" && doc.name !== "" ? doc.name : basename(cwd),
    environments: Object.entries(doc.environments ?? {}).map(([name, e]) => ({
      name,
      url: String(e?.url ?? "").trim().replace(/^([a-z][a-z\d+.-]*:)?\/\/[^/?#]*@/i, "$1//").replace(/[?#].*$/, ""),
      tier: tierOf(e?.tier) ?? "dev",
      notes: [e?.mutations === false ? "read-only" : "", e?.explore === false ? "replay only" : ""].filter((n) => n !== "").join(", "),
    })),
  };
}

/** Where GitHub Pages or GitLab Pages serves the scheme page: the hosted domains only, from the origin remote and the deployment init wrote. */
export function schemeSiteUrl(remote: string | undefined, deployed: { github: boolean; gitlab: boolean }): string | undefined {
  const r = parseRemote(remote ?? "");
  if (r === undefined) return undefined;
  const [owner, ...rest] = r.path.toLowerCase().split("/");
  // ponytail: a GitHub Enterprise or self-managed GitLab site has a domain of its own the README cannot guess; a site url in the config is the upgrade.
  if (deployed.github && r.host === "github.com") return rest.join("/") === `${owner}.github.io` ? `https://${owner}.github.io/` : `https://${owner}.github.io/${rest.join("/")}/`;
  if (deployed.gitlab && r.host === "gitlab.com") return `https://${owner}.gitlab.io/${rest.join("/")}/`;
  return undefined;
}

/** The published scheme page of a project in a repository with the Pages workflow at its root or the pages job in its GitLab file. */
async function schemeSite(cwd: string): Promise<string | undefined> {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  if (root === undefined) return undefined;
  const gitlab = await readFile(join(cwd, ".omniqa", "ci", "gitlab-ci.yml"), "utf8").catch(() => "");
  return schemeSiteUrl(await remoteUrl(cwd), { github: existsSync(join(root, ".github", "workflows", "omniqa-pages.yml")), gitlab: /^pages:/m.test(gitlab) });
}

/** The picture the block embeds, rendered from the scheme's parts; a README without the block has no use for it. */
async function writeSchemeImage(cwd: string, outline: SchemeOutline): Promise<void> {
  const svg = renderSchemeSvg(outline);
  if (svg === "") return;
  const file = join(cwd, SCHEME_IMAGE);
  if ((await readFile(file, "utf8").catch(() => "")) !== svg) await writeFile(file, svg);
}

/** Render the block from the project's files and merge it into README.md, with its picture and the scheme page; `coverage` is collected when not given, `append` (init) adds the block to a README without markers. */
export async function writeReadme(cwd: string, coverage?: Coverage, o: { append?: boolean } = {}): Promise<ReadmeOutcome> {
  if (await otherCase(cwd)) return "no markers";
  const file = join(cwd, README_FILE);
  // Only a missing README is created: one that exists but cannot be read is never overwritten.
  const bytes = await readFile(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  const product = await productFacts(cwd);
  const scheme = await readFile(join(cwd, KNOWLEDGE_DIR, "scheme.md"), "utf8").catch(() => "");
  const c = coverage ?? (await collectProjectCoverage(cwd).catch(() => undefined));
  const state = (await readState(cwd)).knowledge?.scheme;
  const outline = parseSchemeOutline(scheme);
  const site = await schemeSite(cwd);
  const block = renderReadmeBlock({
    name: product.name,
    overview: schemeOverview(scheme),
    ...(state === undefined ? {} : { scheme: state }),
    environments: product.environments,
    outline,
    ...(site === undefined ? {} : { site }),
    testDir: await loadConfig(cwd).then((config) => relative(cwd, join(cwd, config.testDir)).split(sep).join("/") || ".", () => "tests"),
    tests: c?.counts.tests ?? 0,
  });
  const merged = mergeReadme(bytes?.toString("utf8"), block, product.name, o.append === true);
  if (merged.text !== undefined) {
    // A README that is not UTF-8 is never rewritten: decoding it lossily would corrupt the user's own text.
    if (bytes !== undefined && !isUtf8(bytes)) throw new Error(`${README_FILE} is not UTF-8; left as is`);
    await writeFile(file, merged.text);
  }
  if (merged.outcome === "written" || merged.outcome === "unchanged") {
    await writeSchemeImage(cwd, outline);
    await writeSchemePage(cwd, c);
  }
  return merged.outcome;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Write `tests/coverage.md` from the current coverage (collected when not given), then refresh README.md's block: the file's path and the line `wrote tests/coverage.md (50 plan cases, 18 tests on disk) and README.md`. */
export async function writeCoverageFile(cwd: string, coverage?: Coverage, now = new Date()): Promise<{ file: string; line: string }> {
  const c = coverage ?? (await collectProjectCoverage(cwd));
  const file = join(cwd, (await loadConfig(cwd)).testDir, COVERAGE_FILE);
  await writeFile(file, renderCoverageMarkdown(c, now));
  let readme: string;
  try {
    const outcome = await writeReadme(cwd, c);
    readme = outcome === "written" ? ` and ${README_FILE}` : outcome === "begin without end" ? `; ${README_FILE} left as is: an omniqa:begin line without omniqa:end` : "";
  } catch (err) {
    readme = `; ${README_FILE} not refreshed: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`;
  }
  return { file, line: `wrote ${relative(cwd, file).split(sep).join("/")} (${plural(c.counts.cases, "plan case")}, ${plural(c.counts.tests, "test")} on disk)${readme}` };
}
