import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";
import { launchBrowser } from "@omniqa/browser";
import { fileKind } from "@omniqa/core";
import { drawFilm, type DrawnFilm, type FilmFrame, type PageLike } from "@omniqa/web";
import type { ReportTest as JsonTest, Suite } from "./commands/generate.ts";
import { kindPage, KINDS, mainPage, type Kind, type ReportRun, type ReportTest } from "./report-page.ts";
import { stepNumber } from "./film.ts";
import type { FilmFile } from "./test.ts";

/**
 * The report of a run in which a test failed: a folder at the project's top with one page over the kinds of test the run
 * had and one page per kind, and for a failed e2e attempt its frames with their marks and their animation. Made after the
 * run from its JSON report and the films its failed attempts wrote. A kind's page can also be written as one file that
 * carries its pictures, for a CI job to keep: an artifact that opens in the browser on GitHub, a file among the job's
 * artifacts on GitLab.
 */

/** Where the report is, relative to the project: a folder of its own, which the jobs init writes keep as an artifact of a failed run. */
export const REPORT_DIR = "report";
/** The page that is the report's entry. */
export const REPORT_ENTRY = join(REPORT_DIR, "index.html");

/**
 * The folder's own .gitignore. It keeps the report out of git in a project whose .gitignore does not name the folder (one
 * set up before the report existed), and its first line is how a run knows the folder for a report: all it ever replaces.
 */
const MARK = "# OmniQA report";
const OWN = `${MARK}: written by omniqa test and replaced by its next run. This file keeps the folder out of git.\n*\n`;

/**
 * Remove the report a run left in `dir`. Answers false, and removes nothing, where the folder holds something that is not
 * a report: a project may have a report/ of its own.
 */
export async function removeReport(dir: string): Promise<boolean> {
  const names = await readdir(dir).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? [] : undefined));
  if (names === undefined || (names.length > 0 && !(await readFile(join(dir, ".gitignore"), "utf8").catch(() => "")).startsWith(MARK))) return false;
  await rm(dir, { recursive: true, force: true });
  return true;
}

/** A run in which everything fails is an environment that is down: its first failures say so, and thirty films are a report one can still open. */
const PICTURED = 30;

export interface ReportInput {
  report: Suite;
  films: FilmFile[];
  /** The product's name, where the project names one. */
  name?: string;
  /** The run's environment, where it has one: said on the pages, and in the command that runs a test again. */
  environment?: string;
  at: Date;
  ms: number;
  /** The test directory, relative to the project (`tests`). */
  testDir: string;
  /** Draws a film's frames with their marks, and their animation. Absent where there is no browser to draw in: the frames are then written as they were taken. */
  draw?: (frames: FilmFrame[]) => Promise<DrawnFilm>;
  /**
   * Where given, each kind's page is also written as one file with its pictures in it, `<oneFile>-<kind>-report.html`
   * (`omniqa-prod` gives `omniqa-prod-e2e-report.html`): a page whose link leads nowhere else, without the animation.
   */
  oneFile?: string;
  /** The run took the tests of one group: its name for files, which the page in one file carries after the kind (`omniqa-prod-e2e-auth-report.html`), as the job of each group keeps its own. */
  group?: string;
}

/** The films a run's failed attempts wrote into `dir`; one that cannot be read is left out, as a film that was never written is. */
export async function readFilms(dir: string): Promise<FilmFile[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const films: FilmFile[] = [];
  for (const name of names.filter((n) => n.endsWith(".json")).toSorted()) {
    try {
      films.push(JSON.parse(await readFile(join(dir, name), "utf8")) as FilmFile);
    } catch {
      // the test's panel then has its error and no film
    }
  }
  return films;
}

/** The pinned Chrome with a blank page to draw films in, or nothing where it is not installed or does not start. */
export async function drawer(): Promise<{ draw: (frames: FilmFrame[]) => Promise<DrawnFilm>; close(): Promise<void> } | undefined> {
  try {
    const browser = await launchBrowser();
    try {
      const page = (await browser.newPage()) as unknown as PageLike;
      return { draw: (frames) => drawFilm(page, frames), close: () => browser.close() };
    } catch {
      await browser.close();
      return undefined;
    }
  } catch {
    return undefined;
  }
}

const KIND: Record<string, Kind> = { e2e: "e2e", api: "api" };
const sentence = (text: string): string => text.slice(0, 1).toUpperCase() + text.slice(1);
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "");
/** The first line of an error, for a note. */
const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0] as string;

/** The tests of a JSON report as the pages show them, each failed or flaky one with the film of its attempt that failed. */
function testsOf(o: ReportInput): ReportTest[] {
  const left = [...o.films];
  const specs: NonNullable<Suite["specs"]> = [];
  const visit = (suite: Suite): void => {
    specs.push(...(suite.specs ?? []));
    for (const child of suite.suites ?? []) visit(child);
  };
  visit(o.report);
  const projects = new Set(specs.flatMap((spec) => (spec.tests ?? []).map((t) => t.projectName ?? "")));
  const tests: ReportTest[] = [];
  for (const spec of specs) {
    const kind = KIND[fileKind(spec.file) ?? "e2e"] ?? "e2e";
    for (const t of (spec.tests ?? []) as JsonTest[]) {
      const results = t.results ?? [];
      const status: ReportTest["status"] = t.status === "unexpected" ? "failed" : t.status === "flaky" ? "flaky" : t.status === "skipped" ? "skipped" : "passed";
      // The attempt a page shows: the one that failed, of a failed test the last.
      const shown = status === "failed" || status === "flaky" ? results.findLast((r) => r.status !== "passed" && r.status !== "skipped") ?? results.at(-1) : results.at(-1);
      const project = t.projectName ?? "";
      const at = status === "failed" || status === "flaky" ? left.findIndex((f) => f.file === spec.file && f.title === spec.title && f.project === project && f.retry === (shown?.retry ?? 0)) : -1;
      const film = at < 0 ? undefined : left.splice(at, 1)[0];
      const id = /^([\w-]+): /.exec(spec.title)?.[1];
      tests.push({
        kind,
        file: spec.file,
        title: spec.title,
        project,
        status,
        ms: shown?.duration ?? 0,
        calls: results.reduce((n, r) => n + Number((r.annotations ?? []).find((a) => a.type === "omniqa-calls")?.description ?? 0), 0),
        attempts: results.length,
        ...(shown?.error?.message === undefined || status === "passed" || status === "skipped" ? {} : { error: shown.error.message }),
        ...(status !== "skipped" ? {} : { skipped: ((shown?.annotations ?? t.annotations ?? []).findLast((a) => a.type === "skip")?.description ?? "").replace(/^omniqa: /, "") }),
        ...(film === undefined ? {} : { film }),
        again: ["omniqa test", `${o.testDir}/${spec.file}`, ...(id === undefined ? [] : [`--grep "${id}: "`]), ...(o.environment === undefined ? [] : [`--env ${o.environment}`]), ...(projects.size > 1 && project !== "" ? [`--project ${project}`] : []), ...(kind === "e2e" ? ["--headed"] : [])].join(" "),
      });
    }
  }
  return tests;
}

/** A failed e2e attempt's pictures in the report's folder: drawn with their marks and as an animation where there is a browser, else as they were taken. */
async function picture(dir: string, folder: string, t: ReportTest, draw: ReportInput["draw"]): Promise<void> {
  const film = t.film as FilmFile;
  const name = (i: number, ext: string): string => `${folder}/${String(i + 1).padStart(2, "0")}.${ext}`;
  await mkdir(join(dir, folder), { recursive: true });
  const plain = async (why: string): Promise<void> => {
    const stills: string[] = [];
    for (const [i, f] of film.frames.entries()) {
      if (f.picture === undefined) {
        stills.push("");
        continue;
      }
      stills.push(name(i, f.picture.type === "image/png" ? "png" : "jpg"));
      await writeFile(join(dir, stills[i] as string), Buffer.from(f.picture.data, "base64"));
    }
    t.pictures = { stills };
    t.unpictured = why;
  };
  if (draw === undefined) return plain("These frames are as they were taken. OmniQA's own Chrome draws the pointer and the captions on them and makes their animation: omniqa install.");
  try {
    const drawn = await draw(film.frames.map((f) => ({
      ...(f.picture === undefined ? {} : { picture: { data: f.picture.data, type: f.picture.type } }),
      ...(f.point === undefined ? {} : { point: f.point }),
      line1: f.step === undefined ? t.title : `${stepNumber(film.steps.find((s) => s.n === f.step) ?? { n: f.step })}. ${sentence(film.steps.find((s) => s.n === f.step)?.sentence ?? "")}`,
      line2: f.caption,
      failed: f.failed === true,
    })));
    const stills = drawn.stills.map((_, i) => name(i, "webp"));
    for (const [i, still] of drawn.stills.entries()) await writeFile(join(dir, stills[i] as string), still);
    // An animation of one frame shows nothing its picture does not.
    if (stills.length > 1) await writeFile(join(dir, `${folder}/steps.webp`), drawn.animation);
    t.pictures = { stills, ...(stills.length > 1 ? { animation: `${folder}/steps.webp` } : {}) };
  } catch (err) {
    await plain(`These frames are as they were taken: they could not be drawn (${firstLine(err)}).`);
  }
}

const TYPES: Record<string, string> = { ".webp": "image/webp", ".jpg": "image/jpeg", ".png": "image/png" };

/** Each picture of these tests by its path in the report's folder, as a data: URL a page can carry. */
async function inlined(dir: string, tests: ReportTest[]): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  for (const still of tests.flatMap((t) => t.pictures?.stills ?? []).filter((s) => s !== "")) {
    urls.set(still, `data:${TYPES[extname(still)]};base64,${(await readFile(join(dir, still))).toString("base64")}`);
  }
  return urls;
}

/**
 * Write the report's folder in place of the one a run before left: the pictures of the failed e2e attempts, a page per kind
 * of test the run had, the page over them, and the one-file pages `oneFile` asks for. Answers the entry page's path and the
 * one-file pages' names.
 */
export async function writeReport(dir: string, o: ReportInput): Promise<{ page: string; oneFiles: string[] }> {
  const tests = testsOf(o);
  if (!(await removeReport(dir))) throw new Error(`${basename(dir)}/ holds files that are not an OmniQA report (move the folder away)`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, ".gitignore"), OWN);
  let pictured = 0;
  for (const t of tests) {
    if (t.kind !== "e2e" || t.film === undefined || t.film.frames.length === 0) continue;
    if (!t.film.frames.some((f) => f.picture !== undefined)) t.unpictured = "This attempt has no pictures: the run was started with --screenshot off, or the screen could not be read.";
    else if (pictured >= PICTURED) t.unpictured = `Pictures are drawn for the first ${PICTURED} failed tests of a run.`;
    else await picture(dir, `e2e/${String(++pictured).padStart(2, "0")}-${slug(t.title)}`, t, o.draw);
  }
  const projects = [...new Set(tests.map((t) => t.project).filter((p) => p !== ""))];
  const run: ReportRun = { ...(o.name === undefined ? {} : { name: o.name }), where: `${projects.join(", ") || "tests"}${o.environment === undefined ? "" : ` on ${o.environment}`}`, at: o.at, ms: o.ms, tests };
  const oneFiles: string[] = [];
  for (const kind of (Object.keys(KINDS) as Kind[]).filter((k) => tests.some((t) => t.kind === k))) {
    await writeFile(join(dir, KINDS[kind].page), kindPage(run, kind, o.testDir));
    if (o.oneFile === undefined) continue;
    oneFiles.push(`${o.oneFile}-${kind}${o.group === undefined ? "" : `-${o.group}`}-report.html`);
    await writeFile(join(dir, oneFiles.at(-1) as string), kindPage(run, kind, o.testDir, await inlined(dir, tests.filter((t) => t.kind === kind))));
  }
  await writeFile(join(dir, "index.html"), mainPage(run));
  return { page: join(dir, "index.html"), oneFiles };
}

/** In a GitLab job, the folders that lead from the repository's top (the folder the job keeps files from) to the project in `cwd`: none where they are one, undefined for a project outside it. */
export async function jobFolder(cwd: string, env: NodeJS.ProcessEnv): Promise<string[] | undefined> {
  const here = await realpath(cwd);
  const top = env.CI_PROJECT_DIR ? await realpath(env.CI_PROJECT_DIR).catch(() => env.CI_PROJECT_DIR as string) : here;
  const dir = relative(top, here).split(sep).filter((part) => part !== "");
  return dir[0] === ".." ? undefined : dir;
}

/**
 * In a GitLab job, where each page in one file of the report in `cwd` is once the job has ended: the job's own address
 * of one file among its artifacts, by the file's path from the folder the job keeps files from. GitLab shows an .html
 * artifact in the browser where its Pages serve artifacts, and hands it over as a download elsewhere. None outside a
 * GitLab job (GitHub's artifact has no address before it is uploaded: the job summary names the file), for a report
 * without such a page, and for a project outside that folder.
 */
export async function pageAddresses(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (env.GITLAB_CI !== "true" || !env.CI_JOB_URL) return [];
  const names = (await readdir(join(cwd, REPORT_DIR)).catch(() => [] as string[])).filter((name) => /^omniqa-.+-report\.html$/.test(name)).toSorted();
  if (names.length === 0) return [];
  const dir = await jobFolder(cwd, env);
  if (dir === undefined) return [];
  return names.map((name) => `${env.CI_JOB_URL}/artifacts/file/${[...dir, REPORT_DIR, name].map(encodeURIComponent).join("/")}`);
}
