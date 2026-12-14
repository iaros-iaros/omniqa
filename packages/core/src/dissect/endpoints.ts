import { endpointGroup } from "../impact.ts";
import type { Endpoint } from "./xref.ts";

/** The `api/endpoints.md` row `parseEndpoints` reads back. */
export const renderEndpointRow = (e: Endpoint): string => `- \`${e.method} ${e.pattern}\` — pages: ${e.pages.join(", ") || "none"}; ${e.statuses}; auth: ${e.auth}`;

const key = (e: Endpoint) => `${e.method} ${e.pattern}`;
const HOST_SECTION = /^## (Same-site hosts|Third-party hosts)$/m;

/**
 * `api/endpoints.md` after a crawl of `pages` only: their rows (`fresh`, narrowed to those pages; a row without pages, such as the login,
 * counts too) replace what those pages owned before, the other pages' rows stay, a row only those pages called and the fresh crawl no
 * longer shows is dropped, and the host sections are kept as they were. The result carries no stamp.
 */
export function mergeEndpoints(previous: string, fresh: Endpoint[], pages: string[]): string {
  const targets = new Set(pages);
  const lines = previous.split("\n");
  const firstHeading = lines.findIndex((l) => l.startsWith("## "));
  const intro = (firstHeading < 0 ? lines : lines.slice(0, firstHeading)).filter((l) => !/^# |^<!-- knowledge:/.test(l)).join("\n").trim() || "Same-origin requests the crawl observed, grouped by path prefix: the pages that called each endpoint, the status codes per actor and whether the requests carried a cookie or an authorization header. Ids in paths are replaced by {n} and {id}; query strings are dropped; no request or response body and no header value is kept.";
  const hostAt = previous.search(HOST_SECTION);
  const tail = hostAt < 0 ? "" : previous.slice(hostAt).trimEnd();
  const rows = new Map<string, Endpoint>();
  for (const old of previous.split("\n").flatMap((l) => (l.startsWith("- `") ? [l] : [])).map((l) => parseRow(l)).filter((e): e is Endpoint => e !== undefined)) {
    const kept = old.pages.filter((p) => !targets.has(p));
    if (old.pages.length > 0 && kept.length === 0) continue;
    rows.set(key(old), { ...old, pages: kept });
  }
  for (const f of fresh) {
    const own = f.pages.filter((p) => targets.has(p));
    if (f.pages.length > 0 && own.length === 0) continue;
    const old = rows.get(key(f));
    rows.set(key(f), { ...f, pages: [...new Set([...(old?.pages ?? []), ...own])].toSorted() });
  }
  const groups = new Map<string, Endpoint[]>();
  for (const e of [...rows.values()].toSorted((a, b) => (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : key(a) < key(b) ? -1 : 1))) {
    const g = endpointGroup(e.pattern);
    (groups.get(g) ?? groups.set(g, []).get(g))!.push(e);
  }
  const body = groups.size === 0 ? ["", "## (none)", "", "- no api calls observed"] : [...groups].toSorted().flatMap(([g, es]) => ["", `## ${g}`, "", ...es.map(renderEndpointRow)]);
  return `${["# API endpoints", "", intro, ...body, ...(tail === "" ? [] : ["", tail])].join("\n")}\n`;
}

function parseRow(line: string): Endpoint | undefined {
  const m = /^- `([A-Z]+) ([^`]+)` — pages: ([^;\n]*); (.*?); auth: (\S+)$/.exec(line);
  if (m === null) return undefined;
  const pages = (m[3] as string).trim();
  return { method: m[1] as string, pattern: m[2] as string, pages: pages === "none" || pages === "" ? [] : pages.split(",").map((p) => p.trim()), statuses: m[4] as string, auth: m[5] as string };
}
