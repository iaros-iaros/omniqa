import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";

/** `.omniqa/visual-pages.yaml`: the pages visual tests capture and the live values they mask. */
export const VISUAL_PAGES_FILE = join(".omniqa", "visual-pages.yaml");
/** `.omniqa/visual-hooks.ts`: the product's own code a capture runs, for what cookies and localStorage cannot close. */
export const VISUAL_HOOKS_FILE = join(".omniqa", "visual-hooks.ts");
/** `.omniqa/visual/`: the baselines and the runs, kept on the machine that takes them (git ignores it). */
export const VISUAL_DIR = join(".omniqa", "visual");

export interface VisualPages {
  /** Every page of the environment's /sitemap.xml; false: the pages below alone. */
  sitemap: boolean;
  /** Pages whose language versions, as the sitemap names them (hreflang), are captured too. */
  translations: string[];
  /** Paths on the environment's url, or full urls: with the sitemap, pages it misses; without it, every page. `lang` names a language version. */
  pages: { path: string; lang?: string }[];
  /** The projects of omniqa.config.ts the pages are captured on, by their names (`[mobile]`); absent: every web project on Chrome. */
  devices?: string[];
  /** Paths left out: a page whose path starts with one of them. */
  exclude: string[];
  /** CSS selectors of live values (a counter, a countdown) drawn as ••• in their own font. */
  mask: string[];
  /** When omniqa serve runs the visual tests: a project's name and its times of day, `HH:MM` on the clock of `timezone`, in order. */
  schedule: Record<string, string[]>;
  /** The time zone of the schedule's times (`Europe/Berlin`), whichever machine runs them; absent: that machine's own. */
  timezone?: string;
}

const NAME = "visual-pages.yaml";
const SHAPE = "a mapping of sitemap, translations, pages, devices, exclude, mask, schedule and timezone";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function list(doc: Record<string, unknown>, key: string, what: string, fallback: string[]): string[] {
  const v = doc[key];
  if (v === undefined || v === null) return fallback;
  if (!Array.isArray(v) || v.some((item) => typeof item !== "string" || item.trim() === "")) throw new Error(`${NAME}: ${key} must be a list of ${what}`);
  return (v as string[]).map((item) => item.trim());
}

/** A path (`/pricing`) or an http(s) url: what a page of the file can be. */
function pageOf(key: string, item: string): string {
  if (item.startsWith("/") || /^https?:\/\/[^/\s]+/i.test(item)) return item;
  throw new Error(`${NAME}: ${key}: ${JSON.stringify(item)} is neither a path (/${item.replace(/^\/+/, "")}) nor a url`);
}

const PAGES_SHAPE = "pages must be a list of paths or urls, or of { path, lang } for a language version";

/** A page of the list: a path or url, or `{ path, lang }` for a language version the sitemap does not name. */
function pageItem(item: unknown): { path: string; lang?: string } {
  if (typeof item === "string" && item.trim() !== "") return { path: pageOf("pages", item.trim()) };
  if (isRecord(item) && typeof item.path === "string" && item.path.trim() !== "") {
    if (item.lang === undefined) return { path: pageOf("pages", item.path.trim()) };
    if (typeof item.lang === "string" && item.lang.trim() !== "") return { path: pageOf("pages", item.path.trim()), lang: item.lang.trim() };
  }
  throw new Error(`${NAME}: ${PAGES_SHAPE}`);
}

/** `schedule`: each project's times of day as `HH:MM`, in order; one time may stand without its list (`desktop: 10:30`). */
function scheduleOf(v: unknown): Record<string, string[]> {
  if (v === undefined || v === null) return {};
  if (!isRecord(v)) throw new Error(`${NAME}: schedule must map a project's name to its times of day, as desktop: [10:30]`);
  return Object.fromEntries(Object.entries(v).map(([project, times]) => {
    const given = Array.isArray(times) ? times : times === null ? [] : [times];
    const clock = given.map((t) => {
      const m = typeof t === "string" ? /^(\d{1,2}):(\d\d)$/.exec(t.trim()) : null;
      if (m === null || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`${NAME}: schedule: ${project}: ${JSON.stringify(String(t))} is no time of day: write it as 10:30`);
      return `${(m[1] as string).padStart(2, "0")}:${m[2]}`;
    });
    return [project, [...new Set(clock)].toSorted()];
  }));
}

/** `devices`: the names of the projects the pages are captured on, each once; undefined without the line. */
function devicesOf(doc: Record<string, unknown>): string[] | undefined {
  if (doc.devices === undefined || doc.devices === null) return undefined;
  const devices = [...new Set(list(doc, "devices", "the names of omniqa.config.ts's projects, as devices: [desktop, mobile]", []))];
  if (devices.length === 0) throw new Error(`${NAME}: devices names no project, so no page would be captured: name one, as devices: [desktop], or remove the line for every web project`);
  return devices;
}

/** `timezone`: a zone of the time zone database, as Intl takes it (`Europe/Berlin`, `UTC`). */
function timezoneOf(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const zone = String(v).trim();
  try {
    // Intl throws a RangeError on a zone it does not know.
    if (typeof v === "string" && zone !== "" && new Intl.DateTimeFormat("en", { timeZone: zone })) return zone;
  } catch {}
  throw new Error(`${NAME}: timezone: ${JSON.stringify(zone)} is no time zone: write it as Europe/Berlin`);
}

/** The text of `.omniqa/visual-pages.yaml`; an empty file is the defaults: the sitemap and the language versions of `/`. */
export function parseVisualPages(text: string): VisualPages {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (err) {
    throw new Error(`${NAME}: ${(err as Error).message.split("\n")[0]}; ${SHAPE}`, { cause: err });
  }
  if (doc === null || doc === undefined) doc = {};
  if (!isRecord(doc)) throw new Error(`${NAME}: ${SHAPE}`);
  if (doc.sitemap !== undefined && typeof doc.sitemap !== "boolean") throw new Error(`${NAME}: sitemap must be true or false`);
  if (doc.pages !== undefined && doc.pages !== null && !Array.isArray(doc.pages)) throw new Error(`${NAME}: ${PAGES_SHAPE}`);
  const pages = ((doc.pages ?? []) as unknown[]).map(pageItem);
  const sitemap = doc.sitemap !== false;
  if (!sitemap && pages.length === 0) throw new Error(`${NAME}: sitemap: false checks the pages listed under pages, and there are none`);
  const timezone = timezoneOf(doc.timezone);
  const devices = devicesOf(doc);
  return {
    sitemap,
    translations: list(doc, "translations", "paths or urls", ["/"]).map((p) => pageOf("translations", p)),
    pages,
    ...(devices === undefined ? {} : { devices }),
    exclude: list(doc, "exclude", "paths", []),
    mask: list(doc, "mask", "CSS selectors", []),
    schedule: scheduleOf(doc.schedule),
    ...(timezone === undefined ? {} : { timezone }),
  };
}

/** The pages file of a project; undefined without one. */
export async function readVisualPages(dir: string): Promise<VisualPages | undefined> {
  const text = await readFile(join(dir, VISUAL_PAGES_FILE), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  return text === undefined ? undefined : parseVisualPages(text);
}

/** The file omniqa init and omniqa add visual write: the sitemap, or a list that starts with the start page; the devices they were told; the zone of the machine that wrote it. */
export function visualPagesText(o: { sitemap: boolean; devices?: string[]; timezone?: string }): string {
  const head = "# The pages visual tests capture on each web project (omniqa test <tier> visual). Paths are on the environment's url;\n# a full url is taken as it is.\n";
  const tail = [
    ...(o.devices === undefined ? [] : [`${`devices: [${o.devices.join(", ")}]`.padEnd(20)} # the projects of omniqa.config.ts the pages are captured on`]),
    "exclude: []          # paths left out: a page whose path starts with one of them",
    "mask: []             # CSS selectors of live values (a counter, a countdown) drawn as ••• in their own font",
    `schedule: {}         # when omniqa serve runs the visual tests: each project's times of day, as ${o.devices?.[0] ?? "desktop"}: [10:30]`,
    ...(o.timezone === undefined ? [] : [`${`timezone: ${o.timezone}`.padEnd(20)} # the clock of those times, on whichever machine runs them`]),
    "# A cookie bar or a gate the environment's cookies and localStorage cannot close is closed by code in",
    "# .omniqa/visual-hooks.ts: ask omniqa chat to write it.",
    "",
  ].join("\n");
  return o.sitemap
    ? `${head}sitemap: true        # every page of /sitemap.xml\ntranslations: [/]    # and the language versions the sitemap names for these pages (hreflang)\npages: []            # pages the sitemap misses; a language version as { path: /de/, lang: de }\n${tail}`
    : `${head}sitemap: false       # only the pages below\npages:\n  - /\n${tail}`;
}
