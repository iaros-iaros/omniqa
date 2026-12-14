// The pages a visual run captures: the environment's /sitemap.xml with the language versions it names for some pages, plus
// the listed pages (or only those), less the excluded paths.
import type { VisualPages } from "@omniqa/core";

export interface VisualPage {
  url: string;
  /** The page's file name: see slugOf. */
  slug: string;
  /** The hreflang of a language version. */
  lang?: string;
}

/** The url without scheme, trailing slash and host, `/` written `-`; the site root is its bare host. */
export function slugOf(url: string): string {
  // ponytail: a query's `?` and `&` stay in the file name; encode them if a page with a query is listed.
  const s = url.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const cut = s.indexOf("/");
  return (cut === -1 ? s : s.slice(cut + 1)).replaceAll("/", "-") || "home";
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const xmlText = (s: string): string =>
  s
    .trim()
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ENTITIES[e])
    .trim();
const locOf = (body: string): string | undefined => {
  const m = /<loc>([\s\S]*?)<\/loc>/.exec(body);
  return m ? xmlText(m[1]) : undefined;
};
const attrOf = (attrs: string, name: string): string | undefined => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? xmlText(m[1] ?? m[2]) : undefined;
};

interface Entry {
  loc: string;
  alternates: { hreflang: string; href: string }[];
}

/** The <url> entries of a sitemap and the <sitemap> locations of a sitemap index. */
function parseSitemap(xml: string): { urls: Entry[]; sitemaps: string[] } {
  // ponytail: regular expressions over the sitemap protocol's few tags, no XML parser; a prefixed namespace (<ns:url>) is not read.
  const urls = [...xml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/g)].flatMap(([, body]) => {
    const loc = locOf(body);
    if (loc === undefined) return [];
    const alternates = [...body.matchAll(/<xhtml:link\b([^>]*)>/g)].flatMap(([, attrs]) => {
      const hreflang = attrOf(attrs, "hreflang");
      const href = attrOf(attrs, "href");
      return hreflang && href ? [{ hreflang, href }] : [];
    });
    return [{ loc, alternates }];
  });
  const sitemaps = [...xml.matchAll(/<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/g)].flatMap(([, body]) => locOf(body) ?? []);
  return { urls, sitemaps };
}

export interface PageList {
  pages: VisualPage[];
  /** What was left out and why, a line each. */
  notes: string[];
  /** The language of a page that names none: the hreflang the sitemap gives an entry's own url, else en. */
  primaryLang: string;
}

/**
 * The pages of the pages file on an environment. `fetchText` reads a url; a run passes one that reads through its browser,
 * which follows the machine's proxy where OmniQA's own fetch does not. A sitemap index is followed one level.
 */
export async function visualPageList(file: VisualPages, envUrl: string, fetchText: (url: string) => Promise<string>): Promise<PageList> {
  // ponytail: the sitemap's urls are taken as they are; a staging sitemap that names production urls captures production, rebase them on the environment if that turns up.
  const notes: string[] = [];
  const pages: VisualPage[] = [];
  let primaryLang = "en";
  const urls = new Set<string>();
  const slugs = new Map<string, string>();
  const add = (url: string, lang?: string): void => {
    let path: string;
    try {
      path = new URL(url).pathname;
    } catch {
      notes.push(`${url} is left out: not a url`);
      return;
    }
    if (urls.has(url) || file.exclude.some((p) => path.startsWith(p))) return;
    const slug = slugOf(url);
    const taken = slugs.get(slug);
    if (taken !== undefined) {
      notes.push(`${url} is left out: its file name "${slug}" is ${taken}'s`);
      return;
    }
    urls.add(url);
    slugs.set(slug, url);
    pages.push(lang === undefined ? { url, slug } : { url, slug, lang });
  };
  if (file.sitemap) {
    // A product without a sitemap is told what lists its pages instead.
    const instead = "; with sitemap: false in the pages file, the pages listed under pages: are captured instead";
    const read = async (url: string, hint = ""): Promise<string> => {
      try {
        return await fetchText(url);
      } catch (err) {
        throw new Error(`could not read ${url}: ${(err as Error).message}${hint}`, { cause: err });
      }
    };
    const at = `${new URL(envUrl).origin}/sitemap.xml`;
    const top = parseSitemap(await read(at, instead));
    const entries = top.urls;
    for (const child of top.sitemaps) {
      if (/\.gz$/i.test(child)) notes.push(`${child} is left out: a compressed sitemap is not read`);
      else entries.push(...parseSitemap(await read(child)).urls);
    }
    if (entries.length === 0) throw new Error(`${at} lists no page${instead}`);
    for (const e of entries) {
      add(e.loc);
      for (const alt of e.alternates) if (alt.href === e.loc && alt.hreflang !== "x-default") primaryLang = alt.hreflang.toLowerCase();
    }
    const expanded = (loc: string): boolean => file.translations.some((t) => (t.startsWith("/") ? URL.parse(loc)?.pathname === t : loc === t));
    for (const e of entries.filter((x) => expanded(x.loc))) {
      for (const alt of e.alternates) if (alt.hreflang !== "x-default") add(alt.href, alt.hreflang);
    }
  }
  for (const p of file.pages) add(new URL(p.path, envUrl).href, p.lang);
  return { pages, notes, primaryLang };
}
