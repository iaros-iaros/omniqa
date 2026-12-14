// A visual run: every page of .omniqa/visual-pages.yaml captured on each web project of the run and compared with its baseline.
// What it keeps sits in .omniqa/visual/<environment>/<project>/ on the machine that ran it: baseline/<slug>.png, and a folder a
// run under runs/ with its results.json, its report.html and, for a changed page, its capture (what Accept takes) and the two
// pictures the report shows. A first capture is the page's baseline; a page within the pixel gates passes; any other goes to the
// visual judge (visual-judge.ts), which passes it, fails it with what it reported boxed solid red and every other change dashed
// amber, or skips it when no model could judge it.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { createModels, importFile, loadConfig, loadProduct, parseVisualPages, PRODUCT_FILE, readVisualPages, resolveEnvironmentUrl, selectEnvironment, VISUAL_DIR, VISUAL_HOOKS_FILE, VISUAL_PAGES_FILE, type Models, type OmniqaConfig, type Project } from "@omniqa/core";
import { capturePage, changedBoxes, contextOptionsFor, decodePng, evidenceJpeg, launchBrowser, notPng, pageLayers, pixelGate, regionsOf, repeatsTop, seedContext, slugOf, visualPageList, type BrowserLike, type ContextOptions, type Layer, type PageLike, type Pixels, type Player, type Region, type VisualHooks, type VisualPage } from "@omniqa/web";
import { posix, resolveDevice, webContextOptions } from "./devices.ts";
import { terminalSinks } from "./progress.ts";
import { bad, bold, dim, good, key, section, width, wrap } from "./ui.ts";
import { judgePage } from "./visual-judge.ts";
import { visualReportHtml, type VisualResult } from "./visual-report.ts";

/**
 * Compositing on the CPU: on the GPU, macOS repeats a capture's top from 16,384 px down. XSLT off: a sitemap that names a
 * stylesheet would otherwise be read as the page the stylesheet draws, the browser's response body being that page.
 */
const CHROME_ARGS = ["--disable-gpu-compositing", "--force-gpu-mem-available-mb=1024", "--disable-blink-features=XSLT"];
/** The pages a project captures at a time. */
const AT_ONCE = 3;
// ponytail: a run's folder is kept a fixed 7 days; a setting if a team reviews less often.
const KEEP_MS = 7 * 24 * 3600 * 1000;

/** Where a project's baselines and runs are kept on an environment. */
export const visualDir = (cwd: string, environment: string, project: string): string => join(cwd, VISUAL_DIR, encodeURIComponent(environment), encodeURIComponent(project));
/** A run's folder name: its start time, `2026-12-05T09-30-00-000Z`. */
export const runStamp = (at: Date): string => at.toISOString().replace(/[:.]/g, "-");
const stampTime = (name: string): number => Date.parse(name.replace(/^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, "$1T$2:$3:$4.$5Z"));

/** What a run's results.json holds. */
export interface VisualRunFile {
  project: string;
  environment: string;
  at: string;
  primaryLang: string;
  results: VisualResult[];
}

/** A changed page's reason: the regions boxed, and how far its height moved. */
export function changeReason(baseline: Pixels, current: Pixels, dpr: number, regions: number): string {
  if (baseline.width !== current.width) return `Dimensions mismatch: the baseline is ${baseline.width} × ${baseline.height} px and the page ${current.width} × ${current.height} px now — compare the two pictures.`;
  const found = regions > 0 ? `Visual change detected in ${regions} region(s) — see highlighted region(s).` : "Visual change detected — compare the two pictures: no part of it is large enough to box.";
  const moved = Math.round((current.height - baseline.height) / dpr);
  return moved === 0 ? found : `${found} The page is ${Math.abs(moved)} px ${moved > 0 ? "taller" : "shorter"} than its baseline.`;
}

/** `.omniqa/visual-hooks.ts`'s default export, imported as its text is now; undefined without the file. */
export async function loadHooks(cwd: string): Promise<VisualHooks | undefined> {
  const file = join(cwd, VISUAL_HOOKS_FILE);
  const text = await readFile(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (text === undefined) return undefined;
  const name = posix(VISUAL_HOOKS_FILE);
  let hooks: unknown;
  try {
    hooks = (await importFile(file, text)).default;
  } catch (err) {
    throw new Error(`${name}: ${(err as Error).message.split("\n")[0]}`, { cause: err });
  }
  const own = hooks as Record<string, unknown> | null;
  if (typeof own !== "object" || own === null || (["afterLoad", "beforeShot"] as const).some((k) => own[k] !== undefined && typeof own[k] !== "function")) {
    throw new Error(`${name} must export default { afterLoad, beforeShot }, each an async function of (page, ctx) and either one optional`);
  }
  return own as VisualHooks;
}

/** A project's context in a visual run: its device and viewport, the environment's sign-in, and the pages file's clock, whichever machine runs it. */
const contextFor = (project: Project, auth: ContextOptions, timezone?: string): ContextOptions => ({ ...webContextOptions({ ...(project.device === undefined ? {} : { descriptor: resolveDevice(project.device, project.name) }), viewport: project.viewport }), ...auth, ...(timezone === undefined ? {} : { timezoneId: timezone }) });

/** Why a project takes no visual tests; undefined for a web project on Chrome. */
export function notCaptured(project: Project): string | undefined {
  if (project.android !== undefined) return "visual tests run in the pinned Chrome, not on an Android device";
  if (project.platform !== undefined) return "visual tests capture web pages, not a native app";
  if (project.device !== undefined && resolveDevice(project.device, project.name).defaultBrowserType === "firefox") return "visual tests run in the pinned Chrome, not in Firefox";
  return undefined;
}

/** The text at `url` as the browser reads it: through the machine's proxy, which OmniQA's own fetch does not follow. */
async function readThrough(browser: BrowserLike, options: ContextOptions, url: string): Promise<string> {
  const context = await browser.newContext(options);
  try {
    const response = await (await context.newPage()).goto(url, { timeout: 45_000 });
    if (response === null) throw new Error("no response");
    if (!response.ok()) throw new Error(`HTTP ${response.status()}`);
    return await response.text();
  } finally {
    await context.close().catch(() => undefined);
  }
}

export interface VisualRunOptions {
  cwd: string;
  /** The run's variables: OMNIQA_ENV names the environment and OMNIQA_BRANCH fills its url. */
  env: NodeJS.ProcessEnv;
  /** --project: only these projects; none: every project. */
  projects: string[];
  /** Where the lines go; default: stdout. */
  out?: (line: string) => void;
  /** The line that counts a project's pages as they are checked; default: a terminal's status line, none elsewhere. */
  status?: (line: string) => void;
  /** Where a project left out, a note on the pages and why the run stops go; default: stderr. */
  err?: (line: string) => void;
  /** Stops the run: its browser closes, no further page is taken and the run keeps no report. */
  signal?: AbortSignal;
}

/** A project's part of a run. */
export interface ProjectRun {
  name: string;
  results: VisualResult[];
  /** The run's report, relative to the project. */
  report: string;
}

/** What a run made. */
export interface VisualRunResult {
  /** 1 when a page changed, nothing could be captured, or the run could not start or was stopped. */
  code: number;
  /** Each project the run checked, with its report. */
  runs: ProjectRun[];
  /** Why the run did not happen: no report was written. */
  refused?: string;
}

const MARK: Record<VisualResult["status"], string> = { PASS: "✓", FAIL: "✘", NEW: "+", SKIP: "-" };
const PAINT: Record<VisualResult["status"], (text: string) => string> = { PASS: good, FAIL: bad, NEW: key, SKIP: dim };
const TIME_W = 6;

/** A page's line, as a test's: its mark, its path on the environment, its time; a failure's or a skip's reason under it. */
/** The page's path on the environment, its language after it. */
const pathOf = (r: VisualResult, origin: string): string => `${r.url.startsWith(`${origin}/`) || r.url === origin ? r.url.slice(origin.length) || "/" : r.url}${r.lang === undefined ? "" : ` (${r.lang})`}`;

export function pageLines(r: VisualResult, origin: string, ms: number, w = width()): string[] {
  const path = pathOf(r, origin);
  const room = w - 7 - 2 - TIME_W;
  const [first = "", ...rest] = wrap(path, room);
  const lines = [`    ${PAINT[r.status](MARK[r.status])}  ${first.padEnd(room)}  ${dim(`${(ms / 1000).toFixed(1)}s`.padStart(TIME_W))}`, ...rest.map((l) => `       ${l}`)];
  if (r.status === "FAIL" || r.status === "SKIP") lines.push(...wrap(r.reason, w - 9).map((l) => `         ${r.status === "FAIL" ? bad(l) : dim(l)}`));
  return lines;
}

const labelled = (label: string, text: string): string => `  ${dim(label.padEnd(6))}  ${text}`;
const took = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 100) / 10} s` : `${Math.floor(Math.round(ms / 1000) / 60)} min ${Math.round(ms / 1000) % 60} s`);

/** Pages counted by how they ended: passed always, failed, new and skipped where there are any. */
function counted(results: VisualResult[]): string {
  const count = (s: VisualResult["status"]): number => results.filter((r) => r.status === s).length;
  return [
    count("PASS") === 0 ? dim("0 passed") : bold(good(`${count("PASS")} passed`)),
    ...(count("FAIL") === 0 ? [] : [bold(bad(`${count("FAIL")} failed`))]),
    ...(count("NEW") === 0 ? [] : [key(`${count("NEW")} new`)]),
    ...(count("SKIP") === 0 ? [] : [dim(`${count("SKIP")} skipped`)]),
  ].join(dim(" · "));
}

/** A project's last line: its pages counted and its time. */
export const projectLine = (results: VisualResult[], ms: number): string => `    ${results.length} ${results.length === 1 ? "page" : "pages"} checked in ${took(ms)}: ${counted(results)}`;

/** What a visual run prints at its end: the pages counted, the time, each project's report and how to accept. */
export function visualSummary(runs: ProjectRun[], ms: number, w = width()): string[] {
  const all = runs.flatMap((r) => r.results);
  const failed = all.some((r) => r.status === "FAIL");
  return [
    ...section("Summary", { note: "visual", width: w }),
    labelled("Pages", counted(all)),
    labelled("Time", took(ms)),
    ...runs.map((r, i) => labelled(i === 0 ? "Report" : "", key(r.report))),
    ...(failed ? [labelled("", dim("omniqa visual report opens them with Accept"))] : []),
  ];
}

/** Capture and compare one page; never throws: what went wrong is the row's Skip. */
async function checkPage(p: VisualPage, o: { browser: BrowserLike; options: ContextOptions; seed: Parameters<typeof seedContext>[1]; envUrl: string; project: string; width: number; dpr: number; mobile: boolean; mask: string[]; hooks: VisualHooks | undefined; models: Models; roles: OmniqaConfig["models"]; cwd: string; dir: string; runDir: string; draw: () => Promise<PageLike> }): Promise<VisualResult> {
  const row = (status: VisualResult["status"], reason: string): VisualResult => ({ url: p.url, slug: p.slug, ...(p.lang === undefined ? {} : { lang: p.lang }), status, reason });
  try {
    const context = await o.browser.newContext(o.options);
    let shot: Awaited<ReturnType<typeof capturePage>>;
    try {
      await seedContext(context, o.seed, o.envUrl);
      shot = await capturePage(await context.newPage(), { url: p.url, project: o.project, ...(p.lang === undefined ? {} : { lang: p.lang }), width: o.width, dpr: o.dpr, mobile: o.mobile, mask: o.mask, ...(o.hooks === undefined ? {} : { hooks: o.hooks }) });
    } finally {
      await context.close().catch(() => undefined);
    }
    if ("skip" in shot) return row("SKIP", `Capture Error: ${shot.skip}`);
    const baselineFile = join(o.dir, "baseline", `${p.slug}.png`);
    const before = await readFile(baselineFile).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw err;
    });
    // The capture's file is its baseline's byte for byte, as Chrome writes the same pixels: nothing to decode or compare.
    // ponytail: equal bytes only. The same pixels in other bytes (a Chrome whose encoder writes them differently) are decoded and
    // compared as any page; if an update is seen to do that, the run can write the capture over such a baseline.
    if (before?.equals(shot.png) === true) return row("PASS", "Exact Pixel Match");
    const current = decodePng(shot.png);
    if (repeatsTop(current)) return row("SKIP", "Capture Error: the capture repeats the page's top from 16,384 px down, so it is not the page");
    if (before === undefined) {
      await mkdir(join(o.dir, "baseline"), { recursive: true });
      await writeFile(baselineFile, shot.png);
      return row("NEW", "Baseline Created");
    }
    const broken = notPng(before);
    if (broken !== undefined) return row("SKIP", `Capture Error: baseline screenshot: ${broken}; delete ${posix(relative(o.cwd, baselineFile))} and the next run takes a new one`);
    const baseline = decodePng(before);
    if (pixelGate(baseline, current, o.dpr).pass) return row("PASS", "Exact Pixel Match");
    const { judged, status, reason, ...ai } = await judgePage({ models: o.models, roles: o.roles, baseline, current, dpr: o.dpr });
    if (status !== "FAIL") return { ...row(status, reason), ...ai };
    const changes = changedBoxes(baseline, current, o.dpr, judged);
    const draw = await o.draw();
    await writeFile(join(o.runDir, `${p.slug}.png`), shot.png);
    await writeFile(join(o.runDir, `${p.slug}.new.jpg`), await evidenceJpeg(draw, current, changes.boxes));
    await writeFile(join(o.runDir, `${p.slug}.baseline.jpg`), await evidenceJpeg(draw, baseline));
    return { ...row("FAIL", reason), ...ai };
  } catch (err) {
    return row("SKIP", `Capture Error: ${(err as Error).message.split("\n")[0]}`);
  }
}

/** Runs older than a week go; so does an older run's capture of a page this run captured, which can no longer be accepted. */
async function prune(dir: string, stamp: string, captured: string[]): Promise<void> {
  const runs = join(dir, "runs");
  for (const name of await readdir(runs).catch(() => [] as string[])) {
    const at = stampTime(name);
    if (Number.isNaN(at) || name >= stamp) continue;
    if (Date.now() - at > KEEP_MS) await rm(join(runs, name), { recursive: true, force: true });
    else for (const slug of captured) await rm(join(runs, name, `${slug}.png`), { force: true });
  }
}

/** The visual tests of a run: what they made, with the exit code. */
export async function runVisual(o: VisualRunOptions): Promise<VisualRunResult> {
  const tell = o.err ?? ((line: string) => void process.stderr.write(`omniqa test: visual: ${line}\n`));
  /** The run was stopped: read through a call, since the signal turns while the run awaits. */
  const stopped = (): boolean => o.signal?.aborted === true;
  /** Says why the run stops. */
  const refuse = (message: string, runs: ProjectRun[] = []): VisualRunResult => {
    tell(message);
    return { code: 1, runs, ...(runs.length === 0 ? { refused: message } : {}) };
  };
  // At a terminal, a line at the bottom counts a project's pages as they are checked, and a failed or skipped page prints above it.
  const sinks = o.out === undefined ? terminalSinks("omniqa test: visual: ") : undefined;
  const out = o.out ?? (sinks as NonNullable<typeof sinks>).out;
  const status = o.status ?? (sinks !== undefined && process.stderr.isTTY === true ? sinks.progress : () => undefined);
  const started = Date.now();
  let setup: { environment: string; seed: Parameters<typeof seedContext>[1]; envUrl: string; file: NonNullable<Awaited<ReturnType<typeof readVisualPages>>>; hooks: VisualHooks | undefined; models: Models; roles: OmniqaConfig["models"]; projects: { project: Project; skip?: string }[] };
  try {
    const config = await loadConfig(o.cwd);
    const unknown = o.projects.filter((name) => !config.projects.some((p) => p.name === name));
    if (unknown.length > 0) throw new Error(`unknown project ${unknown.map((n) => JSON.stringify(n)).join(", ")}; omniqa.config.ts has ${config.projects.map((p) => p.name).join(", ")}`);
    if (!existsSync(join(o.cwd, PRODUCT_FILE))) throw new Error(`visual tests capture an environment's pages, and there is no ${posix(PRODUCT_FILE)} to name one: omniqa init writes it`);
    const { name, environment } = selectEnvironment(await loadProduct(o.cwd, o.env), o.env.OMNIQA_ENV || undefined);
    const file = await readVisualPages(o.cwd);
    if (file === undefined) throw new Error(`there is no ${posix(VISUAL_PAGES_FILE)} to name the pages: omniqa add visual writes it`);
    // A run that names no project takes the devices of the pages file; a file that names none, every project.
    const named = o.projects.length > 0 ? o.projects : file.devices ?? [];
    const strange = o.projects.length > 0 ? [] : named.filter((device) => !config.projects.some((p) => p.name === device));
    if (strange.length > 0) throw new Error(`${posix(VISUAL_PAGES_FILE)}: devices names ${strange.map((n) => JSON.stringify(n)).join(", ")}, and omniqa.config.ts has ${config.projects.map((p) => p.name).join(", ")}`);
    setup = {
      environment: name,
      seed: environment,
      envUrl: resolveEnvironmentUrl(environment, o.env.OMNIQA_BRANCH ? { branch: o.env.OMNIQA_BRANCH } : {}),
      file,
      hooks: await loadHooks(o.cwd),
      models: createModels(config.models, { env: o.env }),
      roles: config.models,
      projects: config.projects.filter((p) => named.length === 0 || named.includes(p.name)).map((project) => {
        const skip = notCaptured(project);
        return skip === undefined ? { project } : { project, skip };
      }),
    };
  } catch (err) {
    return refuse((err as Error).message);
  }
  for (const { project, skip } of setup.projects) if (skip !== undefined) tell(`project ${project.name} is left out: ${skip}`);
  const web = setup.projects.filter((p) => p.skip === undefined).map((p) => p.project);
  if (web.length === 0) return refuse("none of the run's projects is a web project on Chrome, where visual tests run");
  const at = new Date();
  const stamp = runStamp(at);
  const origin = new URL(setup.envUrl).origin;
  const runs: ProjectRun[] = [];
  let browser: BrowserLike | undefined;
  let drawPage: Promise<PageLike> | undefined;
  let stop: (() => void) | undefined;
  try {
    if (stopped()) return { code: 1, runs: [] };
    browser = await launchBrowser({ args: CHROME_ARGS });
    const open = browser;
    // A page being captured when the run is stopped ends as a skip at once; the run's folder goes below.
    stop = () => void open.close().catch(() => undefined);
    o.signal?.addEventListener("abort", stop, { once: true });
    const auth = contextOptionsFor(setup.seed, setup.envUrl);
    let list: Awaited<ReturnType<typeof visualPageList>>;
    try {
      list = await visualPageList(setup.file, setup.envUrl, (url) => readThrough(open, auth, url));
    } catch (err) {
      return refuse((err as Error).message);
    }
    for (const note of list.notes) tell(note);
    const draw = (): Promise<PageLike> => (drawPage ??= open.newContext().then((c) => c.newPage()));
    for (const project of web) {
      const options = contextFor(project, auth, setup.file.timezone);
      const dir = visualDir(o.cwd, setup.environment, project.name);
      const runDir = join(dir, "runs", stamp);
      await mkdir(runDir, { recursive: true });
      out(section("Visual", { note: `${project.name} on ${setup.environment}` }).join("\n"));
      const begunProject = Date.now();
      const common = { browser: open, options, seed: setup.seed, envUrl: setup.envUrl, project: project.name, width: options.viewport?.width ?? 1280, dpr: options.deviceScaleFactor ?? 1, mobile: options.isMobile ?? false, mask: setup.file.mask, hooks: setup.hooks, models: setup.models, roles: setup.roles, cwd: o.cwd, dir, runDir, draw };
      const results: VisualResult[] = Array.from({ length: list.pages.length });
      let next = 0;
      let checked = 0;
      const count = (last?: VisualResult): void => status(`${project.name}: ${checked} of ${list.pages.length} pages checked${last === undefined ? "" : ` · ${pathOf(last, origin)}`}`);
      count();
      await Promise.all(Array.from({ length: Math.min(AT_ONCE, list.pages.length) }, async () => {
        while (next < list.pages.length && !stopped()) {
          const i = next++;
          const begun = Date.now();
          const r = await checkPage(list.pages[i] as VisualPage, common);
          results[i] = r;
          checked++;
          // A passed or new page is only counted: a run of hundreds of pages prints what needs a look.
          if (r.status === "FAIL" || r.status === "SKIP") out(pageLines(r, origin, Date.now() - begun).join("\n"));
          count(r);
        }
      }));
      sinks?.done();
      if (stopped()) {
        await rm(runDir, { recursive: true, force: true });
        return { code: 1, runs: [] };
      }
      out(projectLine(results, Date.now() - begunProject));
      const run: VisualRunFile = { project: project.name, environment: setup.environment, at: at.toISOString(), primaryLang: list.primaryLang, results };
      await writeFile(join(runDir, "results.json"), `${JSON.stringify(run, null, 2)}\n`);
      await writeFile(join(runDir, "report.html"), visualReportHtml({ project: project.name, at, results, primaryLang: list.primaryLang }));
      await prune(dir, stamp, results.filter((r) => r.status !== "SKIP").map((r) => r.slug));
      runs.push({ name: project.name, results, report: posix(relative(o.cwd, join(runDir, "report.html"))) });
    }
  } catch (err) {
    // The browser did not start, or the disk refused a folder: no page can be judged.
    sinks?.done();
    return refuse((err as Error).message.split("\n")[0] as string);
  } finally {
    if (stop !== undefined) o.signal?.removeEventListener("abort", stop);
    await browser?.close().catch(() => undefined);
  }
  out(visualSummary(runs, Date.now() - started).join("\n"));
  const all = runs.flatMap((r) => r.results);
  if (all.some((r) => r.status === "FAIL")) return { code: 1, runs };
  if (all.length > 0 && all.every((r) => r.status === "SKIP")) return refuse("no page could be captured or judged: each one's reason is above", runs);
  return { code: 0, runs };
}

const n = (x: number): string => x.toLocaleString("en-US");
const quoted = (text: string, max = 120): string => JSON.stringify(text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** How code finds an element: page.getByRole where it finds it alone, then its selectors. */
const finders = (e: { role?: string; name?: string; selectors: string[] }): string => [...(e.role === undefined || e.name === undefined ? [] : [`page.getByRole(${JSON.stringify(e.role)}, { name: ${JSON.stringify(e.name)} })`]), ...e.selectors].join(", ");

/** The layers still over a page and its kinds of video player, in words. */
function layerLines(seen: { layers: Layer[]; locked: boolean; videos: Player[] }): string[] {
  const lines = seen.layers.length === 0 ? ["Once the hooks ran, nothing is fixed over the page."] : ["Once the hooks ran, still fixed over the page:"];
  seen.layers.forEach((l, i) => {
    lines.push(`  ${i + 1}. ${l.where}${l.dialog ? ", a dialog" : ""}, ${Math.round(l.share * 100)}% of it: ${quoted(l.text)}`, `     found by ${finders(l)}`);
    for (const c of l.controls) lines.push(`     ${c.name ?? c.text ? quoted(c.name ?? c.text, 40) : `a ${c.role ?? "control"} without words`}: ${finders(c)}`);
  });
  if (seen.locked) lines.push("An overlay keeps the page scroll-locked (one screen tall): a run tries Escape and a close button, then skips the page.");
  if (seen.videos.length > 0) lines.push("Video players, each kind once, with the controls over the video (shown while it is paused, so a capture may catch them):", ...seen.videos.map((v, i) => `  ${i + 1}. ${v.player}${v.count > 1 ? `, ${v.count} on the page` : ""}: ${v.controls.map((c) => `${c.selector}${c.shown ? "" : " (hidden now)"}`).join(", ")}`));
  return lines;
}

/** Changed regions in words: where each sits on the page and the element that holds it. */
const regionLines = (regions: Region[]): string[] =>
  regions.map(({ box, element }, i) => `  ${i + 1}. ${n(box.top)} px from the top, ${n(box.left)} px from the left, ${n(box.width)} × ${n(box.height)} px: ${element === undefined ? "no single element holds it" : `${element.tag}${element.text === "" ? "" : ` ${quoted(element.text, 80)}`}, found by ${element.selectors.join(", ")}`}`);

export interface TryVisualOptions {
  cwd: string;
  /** The process's variables: OMNIQA_ENV and OMNIQA_BRANCH as a run reads them. */
  env: NodeJS.ProcessEnv;
  /** A path of the environment (`/pricing`) or a whole url. */
  page: string;
  /** A product.yaml environment; default: the one a visual run takes. */
  environment?: string;
  /** A web project of omniqa.config.ts; default: the first on Chrome. */
  project?: string;
  /** The hreflang of a language version, which the hooks get as ctx.lang; default: the pages file's for that page. */
  lang?: string;
  /** Capture the page a second time and name the elements where the two captures differ. */
  twice?: boolean;
}

/**
 * One page captured as a visual run captures it, on one project, nothing kept, told in words for `omniqa chat`: what a run would
 * make of it against its baseline, what is still fixed over it once the hooks ran (each layer and control with what finds it
 * alone), and with `twice` the elements where two captures differ, which a live value's mask selector would cover.
 */
export async function tryVisual(o: TryVisualOptions): Promise<string> {
  const config = await loadConfig(o.cwd);
  const { name: environment, environment: seed } = selectEnvironment(await loadProduct(o.cwd, o.env), o.environment ?? (o.env.OMNIQA_ENV || undefined));
  const envUrl = resolveEnvironmentUrl(seed, o.env.OMNIQA_BRANCH ? { branch: o.env.OMNIQA_BRANCH } : {});
  const file = await readVisualPages(o.cwd);
  // No project named: the first one a visual run would take, by the devices of the pages file.
  const project = o.project === undefined ? config.projects.find((p) => notCaptured(p) === undefined && file?.devices?.includes(p.name) !== false) : config.projects.find((p) => p.name === o.project);
  if (project === undefined) throw new Error(o.project === undefined ? "no project of omniqa.config.ts is a web project on Chrome, where visual tests run" : `unknown project ${JSON.stringify(o.project)}; omniqa.config.ts has ${config.projects.map((p) => p.name).join(", ")}`);
  const left = notCaptured(project);
  if (left !== undefined) throw new Error(`project ${project.name} takes no visual tests: ${left}`);
  const url = new URL(o.page, envUrl).href;
  const lang = o.lang ?? file?.pages.find((p) => new URL(p.path, envUrl).href === url)?.lang;
  const hooks = await loadHooks(o.cwd);
  const testId = config.testIdAttribute;
  const options = contextFor(project, contextOptionsFor(seed, envUrl), file?.timezone);
  const cssWidth = options.viewport?.width ?? 1280;
  const dpr = options.deviceScaleFactor ?? 1;
  const browser = await launchBrowser({ args: CHROME_ARGS });
  try {
    const shoot = async () => {
      const context = await browser.newContext(options);
      await seedContext(context, seed, envUrl);
      const page = await context.newPage();
      let seen: Awaited<ReturnType<typeof pageLayers>> | undefined;
      const shot = await capturePage(page, { url, project: project.name, ...(lang === undefined ? {} : { lang }), width: cssWidth, dpr, mobile: options.isMobile ?? false, mask: file?.mask ?? [], ...(hooks === undefined ? {} : { hooks }), inspect: async (p) => {
        seen = await pageLayers(p, testId).catch(() => undefined);
      } });
      // A hook that ended the capture early: the page as it stopped.
      seen ??= await pageLayers(page, testId).catch(() => ({ layers: [], locked: false, videos: [] }));
      return { context, page, shot, seen };
    };
    const first = await shoot();
    const lines = [`${project.name} on ${environment}: ${url}${lang === undefined ? "" : ` (${lang})`}, ${cssWidth} px wide at ${dpr}×, ${hooks === undefined ? `no ${posix(VISUAL_HOOKS_FILE)}` : `with ${posix(VISUAL_HOOKS_FILE)}`}.`];
    if ("skip" in first.shot) lines.push(`Not captured: ${first.shot.skip}. A run skips the page.`);
    else {
      const current = decodePng(first.shot.png);
      lines.push(`Captured: ${n(current.width)} × ${n(current.height)} px.`);
      const before = await readFile(join(visualDir(o.cwd, environment, project.name), "baseline", `${slugOf(url)}.png`)).catch(() => undefined);
      if (before === undefined || notPng(before) !== undefined) lines.push("No baseline yet: a run takes this capture as the page's baseline.");
      else {
        const baseline = decodePng(before);
        if (pixelGate(baseline, current, dpr).pass) lines.push("Against its baseline: within the pixel gates, so a run passes the page.");
        else {
          const changes = changedBoxes(baseline, current, dpr);
          lines.push(`Against its baseline: ${changeReason(baseline, current, dpr, changes.regions)} A run asks the visual judge whether that is a defect.`, ...regionLines(await regionsOf(first.page, changes.boxes, current, dpr, testId)));
        }
      }
    }
    lines.push(...layerLines(first.seen));
    if (o.twice === true) {
      if ("skip" in first.shot) lines.push("No second capture: the first was none.");
      else {
        const second = await shoot();
        if ("skip" in second.shot) lines.push(`A second capture: not captured: ${second.shot.skip}.`);
        else if (second.shot.png.equals(first.shot.png)) lines.push("A second capture: the same, pixel for pixel.");
        else {
          const a = decodePng(first.shot.png);
          const b = decodePng(second.shot.png);
          if (pixelGate(a, b, dpr).pass) lines.push("A second capture: within the pixel gates of the first.");
          else {
            const changes = changedBoxes(a, b, dpr);
            lines.push(`A second capture differs from the first${a.height === b.height ? "" : ` (${n(b.height)} px tall, not ${n(a.height)})`}; a value that changes on its own (a count, a date, a price) is masked by its selector under mask: in ${posix(VISUAL_PAGES_FILE)}:`, ...regionLines(await regionsOf(second.page, changes.boxes, b, dpr, testId)));
          }
        }
        await second.context.close().catch(() => undefined);
      }
    }
    await first.context.close().catch(() => undefined);
    return lines.join("\n");
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** A layer's words that are not its buttons' and links', and the buttons' and links' own words. */
function wordsOf(l: Layer): { own: string; controls: string[] } {
  const controls = l.controls.map((c) => c.text || c.name || "").filter((t) => t !== "");
  let own = l.text;
  for (const t of controls) {
    const at = own.lastIndexOf(t);
    if (at >= 0) own = `${own.slice(0, at)} ${own.slice(at + t.length)}`;
  }
  return { own: own.replace(/\s+/g, " ").trim(), controls };
}

/**
 * A layer a visitor closes before seeing the page: a dialog, or one over half the screen, with words and a button or link; or a bar
 * at the bottom or in the middle with a sentence of its own and a button (a consent bar, an app banner). A header, a side menu, a
 * tab bar of links and a bare background are none.
 */
function closable(l: Layer): boolean {
  const { own, controls } = wordsOf(l);
  if (controls.length === 0 || l.text === "") return false;
  if (l.dialog || l.share >= 0.5) return true;
  return (l.where === "the bottom of the screen" || l.where === "the middle of the screen") && own.split(" ").length >= 3 && l.controls.some((c) => c.role === "button");
}

/** How long the start-page look may take before init goes on without it. */
const LOOK_MS = 30_000;

/**
 * What still covers each web project's start page once the environment's cookies and localStorage are set, as omniqa init and
 * omniqa add visual name it: `mobile: the start page still shows "Are you over 18? Yes · No": ask omniqa chat to close it`.
 * Nothing where a hooks file exists (its code closes what it was written for; try_visual says what is left), and nothing where the
 * browser or the page does not open within 30 s: a run says the same of every page.
 */
export async function startPageCovers(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (existsSync(join(cwd, VISUAL_HOOKS_FILE))) return [];
  let browser: BrowserLike | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const look = async (): Promise<string[]> => {
    const config = await loadConfig(cwd);
    const { environment: seed } = selectEnvironment(await loadProduct(cwd, env), env.OMNIQA_ENV || undefined);
    const envUrl = resolveEnvironmentUrl(seed, env.OMNIQA_BRANCH ? { branch: env.OMNIQA_BRANCH } : {});
    const devices = (await readVisualPages(cwd).catch(() => undefined))?.devices;
    const web = config.projects.filter((p) => notCaptured(p) === undefined && devices?.includes(p.name) !== false);
    if (web.length === 0) return [];
    const open = await launchBrowser({ args: CHROME_ARGS });
    browser = open;
    // The deadline passed while the browser started: it closes here, since the finally below has run.
    if (stopped) {
      await open.close().catch(() => undefined);
      return [];
    }
    const auth = contextOptionsFor(seed, envUrl);
    const shows = await Promise.all(web.map(async (project) => {
      try {
        const context = await open.newContext(contextFor(project, auth));
        await seedContext(context, seed, envUrl);
        const page = await context.newPage();
        await page.goto(envUrl, { waitUntil: "load", timeout: LOOK_MS });
        // A consent tool or an age gate shows itself a moment after the load.
        await page.waitForTimeout(2000);
        return (await pageLayers(page, config.testIdAttribute)).layers.filter(closable).map((l) => {
          // Its own words cut short, so its buttons stay in the line: the user knows a cover by both.
          const { own, controls } = wordsOf(l);
          return JSON.stringify([own.length > 60 ? `${own.slice(0, 59)}…` : own, controls.slice(0, 3).join(" · ")].filter((t) => t !== "").join(" "));
        });
      } catch {
        return [];
      }
    }));
    // The projects that see the same, on one line.
    const lines = new Map<string, string[]>();
    shows.forEach((seen, i) => {
      if (seen.length === 0) return;
      const tail = `the start page still shows ${seen.slice(0, 2).join(" and ")}: ask omniqa chat to close ${seen.length === 1 ? "it" : "them"}`;
      lines.set(tail, [...(lines.get(tail) ?? []), (web[i] as Project).name]);
    });
    return [...lines].map(([tail, names]) => `${names.join(", ")}: ${tail}`);
  };
  try {
    return await Promise.race([look(), new Promise<string[]>((resolve) => (timer = setTimeout(() => resolve([]), LOOK_MS + 5000)))]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    stopped = true;
    await (browser as BrowserLike | undefined)?.close().catch(() => undefined);
  }
}

/** The visual tests' two files as they are on disk. */
export async function readVisualFiles(cwd: string): Promise<string> {
  const read = (file: string): Promise<string> => readFile(join(cwd, file), "utf8").then((text) => `${posix(file)}:\n${text.trimEnd()}`, () => `${posix(file)}: none yet`);
  return `${await read(VISUAL_PAGES_FILE)}\n\n${await read(VISUAL_HOOKS_FILE)}`;
}

/** The lines `before` and `after` do not share, as - and + lines with a line of context; `…` where unchanged lines are left out. */
export function lineDiff(before: string, after: string): string {
  const a = before === "" ? [] : before.trimEnd().split("\n");
  const b = after.trimEnd().split("\n");
  // ponytail: a full LCS table, fine for a hooks or pages file; a Myers diff if a file runs to thousands of lines.
  const w = b.length + 1;
  const lcs = new Int32Array((a.length + 1) * w);
  const at = (i: number, j: number): number => lcs[i * w + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i * w + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  const ops: { kind: " " | "-" | "+"; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ kind: " ", line: a[i] as string });
      i++;
      j++;
    } else if (i < a.length && (j >= b.length || at(i + 1, j) >= at(i, j + 1))) ops.push({ kind: "-", line: a[i++] as string });
    else ops.push({ kind: "+", line: b[j++] as string });
  }
  const near = (k: number): boolean => ops.slice(Math.max(0, k - 1), k + 2).some((op) => op.kind !== " ");
  const out: string[] = [];
  ops.forEach((op, k) => {
    if (op.kind !== " " || near(k)) out.push(`${op.kind} ${op.line}`);
    else if (out.at(-1) !== "…") out.push("…");
  });
  return out.join("\n");
}

const lineCount = (text: string | undefined): number => (text === undefined ? 0 : text.trimEnd().split("\n").length);

/**
 * Writes `.omniqa/visual-hooks.ts` or `.omniqa/visual-pages.yaml` whole once the user says yes to the change: a pages file that
 * does not parse is refused before the question, a hooks file that does not load or exports no { afterLoad, beforeShot } after
 * it, the file then put back as it was.
 */
export async function writeVisual(cwd: string, which: "hooks" | "pages", text: string, confirm: ((question: string) => Promise<boolean>) | undefined): Promise<string> {
  const file = which === "hooks" ? VISUAL_HOOKS_FILE : VISUAL_PAGES_FILE;
  const name = posix(file);
  const path = join(cwd, file);
  const body = `${text.trimEnd()}\n`;
  if (which === "pages") parseVisualPages(body);
  const before = await readFile(path, "utf8").catch(() => undefined);
  if (before === body) return `${name} already holds that text: nothing written`;
  const ok = confirm === undefined ? false : await confirm(`${lineDiff(before ?? "", body)}\n${before === undefined ? "Create" : "Write"} ${name} with this change? [y/N] `);
  if (!ok) throw new Error(`refused: writing ${name} needs your yes in omniqa chat; nothing written`);
  await mkdir(join(cwd, ".omniqa"), { recursive: true });
  await writeFile(path, body);
  if (which === "hooks") {
    try {
      await loadHooks(cwd);
    } catch (err) {
      if (before === undefined) await rm(path, { force: true });
      else await writeFile(path, before);
      throw new Error(`refused: ${(err as Error).message}; ${name} is as it was`, { cause: err });
    }
  }
  return `wrote ${name} (${lineCount(body)} lines, ${lineCount(before)} before): try_visual shows what it does`;
}

