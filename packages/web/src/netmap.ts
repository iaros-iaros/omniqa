import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PageLike, RequestLike } from "./driver.ts";
import { stampKnowledge } from "@omniqa/core";
import { pageKey, type PageFacts } from "./crawl.ts";
import { flattenSourceMapLeaves, sourceMapJsonText } from "./vendor/sourcemap-envelope.ts";

/** One request as the capture keeps it: HAR-shaped names, no bodies, no header values (presence only). */
export interface NetEntry {
  startedDateTime: string;
  time: number;
  /** The route of the page that triggered it. */
  pageref: string;
  as: string;
  phase: "crawl" | "login";
  request: {
    method: string;
    url: string;
    /** The path with ids replaced, as `pageKey` does. */
    pattern: string;
    resourceType: string;
    auth: { authorization: boolean; cookie: boolean };
  };
  response: {
    /** 0 when the request failed. */
    status: number;
    content: { mimeType: string; size: number };
    setsCookie: boolean;
  };
  redirectURL: string;
}

export interface NetPage {
  route: string;
  as: string;
  title: string;
  status: number | undefined;
  /** The route the browser ended on, when it differs from `route`. */
  redirectedTo?: string;
  links: { to: string; text: string }[];
  forms: { description: string; method: string; action: string; fields: string; submit: string }[];
}

export interface NetScript {
  url: string;
  size: number;
  sourceMappingURL?: string;
}

export interface LoginFlow {
  as: string;
  ok: boolean;
  cookieNames: string[];
  /** The route and title of the first page loaded after the login. */
  firstPage?: { route: string; title: string };
}

export interface NetMap {
  readonly baseUrl: string;
  readonly entries: NetEntry[];
  readonly pages: NetPage[];
  readonly scripts: Map<string, NetScript>;
  readonly logins: LoginFlow[];
  /** Record every request and response of `page` until detach. */
  attach(page: PageLike): () => void;
  setActor(as: string): void;
  /** What is asked from here on is this page's. */
  setPage(route: string): void;
  /** The requests until endLogin are the login flow of `as`. */
  beginLogin(as: string): void;
  endLogin(as: string, cookieNames: string[], ok: boolean): void;
  addPage(facts: PageFacts): void;
  /** The page file's Requests section: this page's requests as this actor, api calls first. */
  requestLines(route: string, as: string): string[];
  /** Wait for the in-flight response handlers. */
  settle(): Promise<void>;
}

const ASSET = new Set(["script", "stylesheet", "image", "font", "media", "manifest", "texttrack", "eventsource"]);
const MAX_SCRIPT_BYTES = 5_000_000;
const MAX_MAP_BYTES = 10_000_000;
/** Requests per page file at most: api calls first, then assets. */
const MAX_PAGE_REQUESTS = 60;

const short = (mime: string): string => {
  const m = mime.split(";")[0]?.trim() ?? "";
  if (m === "") return "unknown";
  if (/json/.test(m)) return "json";
  if (/javascript|ecmascript/.test(m)) return "javascript";
  if (/html/.test(m)) return "html";
  return m.split("/").pop() ?? m;
};

const pathOf = (url: string): string => {
  try {
    const u = new URL(url);
    return u.pathname.replace(/\/+$/, "") || "/";
  } catch {
    return url;
  }
};

/** `form 1 (POST /login): fields: text "Email" (name=email); submit: Log in` → its parts; `form 1 (no form element)` has no method or action. */
function parseForm(description: string): NetPage["forms"][number] {
  const m = /^form \d+ \((?:(\w+) ([^)]*)|no form element)\): fields: (.*); submit: (.*)$/.exec(description);
  if (m === null) return { description, method: "GET", action: "", fields: "", submit: "" };
  return { description: description.split(":")[0] as string, method: m[1] ?? "", action: m[2] ?? "", fields: m[3] as string, submit: m[4] as string };
}

const isIp = (host: string) => /^[\d.]+$|:/.test(host);
/** The same host, or two hosts under one registrable domain (cdn.example.com and www.example.com). ponytail: the last two labels; public suffixes like co.uk are not known. */
export function sameSite(a: string, b: string): boolean {
  const ha = new URL(a).hostname;
  const hb = new URL(b).hostname;
  if (ha === hb) return true;
  if (isIp(ha) || isIp(hb)) return false;
  return ha.split(".").slice(-2).join(".") === hb.split(".").slice(-2).join(".");
}

export function createNetMap(baseUrl: string): NetMap {
  const origin = new URL(baseUrl).origin;
  const entries: NetEntry[] = [];
  const pages: NetPage[] = [];
  const scripts = new Map<string, NetScript>();
  const logins: LoginFlow[] = [];
  const pending = new Set<Promise<void>>();
  let actor = "guest";
  let route = "";
  let phase: NetEntry["phase"] = "crawl";
  let loginIndex = -1;

  const track = (p: Promise<void>) => {
    const guarded = p.catch(() => undefined).finally(() => pending.delete(guarded));
    pending.add(guarded);
  };

  /** Where each request was asked: the page the walk was on when it started. Its answer may come pages later. */
  const asked = new WeakMap<RequestLike, string>();
  const onStarted = (r: RequestLike): void => void asked.set(r, route);

  const record = async (request: RequestLike, failed: boolean): Promise<void> => {
    const url = request.url();
    if (!/^https?:/.test(url)) return;
    // One that started before the capture was attached is taken for the page the walk is on.
    const at = asked.get(request) ?? route;
    const response = failed ? null : await request.response().catch(() => null);
    const requestHeaders = await request.allHeaders().catch(() => request.headers());
    const responseHeaders = response === null ? {} : await response.allHeaders().catch(() => response.headers());
    const sizes = await request.sizes().catch(() => undefined);
    const timing = request.timing();
    const entry: NetEntry = {
      startedDateTime: new Date(timing.startTime > 0 ? timing.startTime : Date.now()).toISOString(),
      time: timing.responseEnd > 0 ? Math.round(timing.responseEnd) : 0,
      pageref: at,
      as: actor,
      phase,
      request: {
        method: request.method(),
        url: url.split("#")[0] as string,
        pattern: pageKey(new URL(url)),
        resourceType: request.resourceType(),
        auth: { authorization: "authorization" in requestHeaders, cookie: "cookie" in requestHeaders },
      },
      response: {
        status: response?.status() ?? 0,
        content: { mimeType: short(responseHeaders["content-type"] ?? ""), size: sizes?.responseBodySize ?? Number(responseHeaders["content-length"] ?? 0) },
        setsCookie: "set-cookie" in responseHeaders,
      },
      redirectURL: response !== null && response.status() >= 300 && response.status() < 400 ? pathOf(new URL(responseHeaders.location ?? "", url).href) : "",
    };
    entries.push(entry);
    // Same-site scripts (the origin and its CDN subdomains) are opened in memory for the map declaration; nothing of them is kept.
    if (response !== null && request.resourceType() === "script" && sameSite(url, baseUrl) && entry.response.status === 200 && !scripts.has(entry.request.url)) {
      const script: NetScript = { url: entry.request.url, size: entry.response.content.size };
      const header = responseHeaders.sourcemap ?? responseHeaders["x-sourcemap"];
      if (header !== undefined) script.sourceMappingURL = new URL(header, url).href;
      else if (entry.response.content.size <= MAX_SCRIPT_BYTES) {
        const text = await response.text().catch(() => "");
        const m = /\/[/*][#@]\s*sourceMappingURL=(\S+)/.exec(text.slice(-500));
        if (m !== null) script.sourceMappingURL = new URL(m[1] as string, url).href;
        if (script.size === 0) script.size = Buffer.byteLength(text);
      }
      scripts.set(script.url, script);
    }
  };

  const onFinished = (r: RequestLike) => track(record(r, false));
  const onFailed = (r: RequestLike) => track(record(r, true));

  return {
    baseUrl,
    entries,
    pages,
    scripts,
    logins,
    attach(page) {
      page.on("request", onStarted);
      page.on("requestfinished", onFinished);
      page.on("requestfailed", onFailed);
      return () => {
        page.off("request", onStarted);
        page.off("requestfinished", onFinished);
        page.off("requestfailed", onFailed);
      };
    },
    setActor: (as) => {
      actor = as;
    },
    setPage: (r) => {
      route = r;
    },
    beginLogin(as) {
      actor = as;
      phase = "login";
      route = "(login)";
      loginIndex = logins.push({ as, ok: false, cookieNames: [] }) - 1;
    },
    endLogin(as, cookieNames, ok) {
      phase = "crawl";
      actor = ok ? as : "guest";
      const flow = logins[loginIndex];
      if (flow !== undefined) {
        flow.ok = ok;
        flow.cookieNames = cookieNames;
      }
    },
    addPage(facts) {
      const page: NetPage = {
        route: facts.route,
        as: facts.as,
        title: facts.title,
        status: facts.status,
        links: facts.links.same.map((l) => ({ to: pageKey(new URL(l.href)), text: l.text })),
        forms: facts.forms.map(parseForm),
      };
      const landed = pageKey(new URL(facts.url));
      if (landed !== facts.route) {
        page.redirectedTo = landed;
        // the requests after a redirect belong to the page the browser landed on; the redirecting document itself stays with the requested route
        for (const e of entries) if (e.pageref === facts.route && e.as === facts.as && e.phase === "crawl" && !(e.request.resourceType === "document" && e.redirectURL !== "")) e.pageref = landed;
      }
      pages.push(page);
      const flow = logins[loginIndex];
      if (flow !== undefined && flow.ok && flow.as === facts.as && flow.firstPage === undefined) flow.firstPage = { route: facts.route, title: facts.title };
    },
    requestLines(r, as) {
      const own = entries.filter((e) => e.pageref === r && e.as === as && e.phase === "crawl");
      const api = own.filter((e) => !ASSET.has(e.request.resourceType));
      const assets = own.filter((e) => ASSET.has(e.request.resourceType));
      const lines = [...api, ...assets].slice(0, MAX_PAGE_REQUESTS).map((e) => `- ${describe(e, origin)}`);
      if (own.length > MAX_PAGE_REQUESTS) lines.push(`- … and ${own.length - MAX_PAGE_REQUESTS} more`);
      return lines.length === 0 ? ["- none"] : lines;
    },
    settle: async () => {
      while (pending.size > 0) await Promise.all(pending);
    },
  };
}

const describe = (e: NetEntry, origin?: string): string => {
  const auth = [...(e.request.auth.cookie ? ["cookie"] : []), ...(e.request.auth.authorization ? ["authorization"] : [])];
  const u = new URL(e.request.url);
  const target = origin === undefined || u.origin === origin ? e.request.pattern : `${u.host}${e.request.pattern}`;
  const status = e.response.status === 0 ? "failed" : e.redirectURL !== "" ? `${e.response.status} → ${e.redirectURL}` : String(e.response.status);
  const detail = [e.request.resourceType === "document" ? "document" : e.response.content.mimeType, ...(e.response.content.size > 0 ? [`${e.response.content.size} bytes`] : []), ...auth];
  return `${e.request.method} ${target} → ${status} (${detail.join(", ")})`;
};

export interface NetMapCounts {
  requests: number;
  endpoints: number;
  scripts: number;
  sourceMaps: number;
  forms: number;
  edges: number;
  loginRequests: number;
  thirdPartyHosts: number;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();

/** `api/endpoints.md`, `api/auth.md`, `crawl/scripts.md`, `crawl/navigation.md`, `crawl/forms.md` from the capture; every file stamped. */
export async function writeNetMap(map: NetMap, knowledgeDir: string, stamp: string, o: { fetch?: typeof fetch; log?: (line: string) => void; /** Applied to every file before it is written (the product's account values). */ redact?: (text: string) => string } = {}): Promise<NetMapCounts> {
  await map.settle();
  const origin = new URL(map.baseUrl).origin;
  const sameOrigin = (url: string) => new URL(url).origin === origin;
  const pageRoutes = new Set(map.pages.map((p) => p.route));
  const write = async (rel: string, text: string) => {
    const file = join(knowledgeDir, rel);
    await mkdir(join(file, ".."), { recursive: true });
    const stamped = stampKnowledge(text, stamp);
    await writeFile(file, o.redact === undefined ? stamped : o.redact(stamped));
  };

  // endpoints: same-origin api calls, grouped by path prefix; a page load (a GET document) is a page, not an endpoint, and a form post to a crawled page route neither
  const api = map.entries.filter((e) => sameOrigin(e.request.url) && !ASSET.has(e.request.resourceType) && !(e.request.resourceType === "document" && (e.request.method === "GET" || pageRoutes.has(e.request.pattern))));
  const byKey = new Map<string, NetEntry[]>();
  for (const e of api) {
    const key = `${e.request.method} ${e.request.pattern}`;
    (byKey.get(key) ?? byKey.set(key, []).get(key))!.push(e);
  }
  const groups = new Map<string, string[]>();
  for (const [key, list] of [...byKey].toSorted((a, b) => (a[0].split(" ")[1]! < b[0].split(" ")[1]! ? -1 : a[0] < b[0] ? -1 : 1))) {
    const pattern = key.split(" ")[1] as string;
    // the group is the path minus its last segment, three segments at most, so no endpoint sits alone under its own name
    const segments = pattern.split("/").slice(1);
    const prefix = `/${segments.slice(0, Math.min(3, Math.max(1, segments.length - 1))).join("/")}`;
    const pages = [...new Set(list.map((e) => e.pageref).filter((p) => p !== "" && p !== "(login)"))].toSorted();
    const actors = [...new Set(list.map((e) => e.as))];
    const statuses = actors.map((as) => {
      const counts = new Map<number, number>();
      for (const e of list.filter((x) => x.as === as)) counts.set(e.response.status, (counts.get(e.response.status) ?? 0) + 1);
      return `${as}: ${[...counts].toSorted((a, b) => a[0] - b[0]).map(([s, n]) => `${s === 0 ? "failed" : s} ×${n}`).join(", ")}`;
    });
    const auth = [...(list.some((e) => e.request.auth.cookie) ? ["cookie"] : []), ...(list.some((e) => e.request.auth.authorization) ? ["authorization"] : [])];
    (groups.get(prefix) ?? groups.set(prefix, []).get(prefix))!.push(`- \`${key}\` — pages: ${pages.join(", ") || "none"}; ${statuses.join("; ")}; auth: ${auth.join("+") || "none"}`);
  }
  const hosts = new Map<string, number>();
  const siteHosts = new Map<string, number>();
  for (const e of map.entries) {
    if (sameOrigin(e.request.url)) continue;
    const host = new URL(e.request.url).host;
    const bucket = sameSite(e.request.url, map.baseUrl) ? siteHosts : hosts;
    bucket.set(host, (bucket.get(host) ?? 0) + 1);
  }
  const actorsSeen = [...new Set(map.entries.map((e) => e.as))];
  const endpointLines = [
    "# API endpoints",
    "",
    `Same-origin requests the crawl of ${map.baseUrl} observed as ${actorsSeen.join(" and ") || "guest"}, grouped by path prefix: the pages that called each endpoint, the status codes per actor and whether the requests carried a cookie or an authorization header. Ids in paths are replaced by {n} and {id}; query strings are dropped; no request or response body and no header value is kept.`,
  ];
  for (const [prefix, rows] of [...groups].toSorted()) endpointLines.push("", `## ${prefix}`, "", ...rows);
  if (groups.size === 0) endpointLines.push("", "## (none)", "", "- no api calls observed");
  if (siteHosts.size > 0) endpointLines.push("", "## Same-site hosts", "", "Other hosts of the product's own domain (CDN, media, api subdomains); their scripts count as first-party.", "", ...[...siteHosts].toSorted((a, b) => b[1] - a[1]).map(([h, n]) => `- ${h}: ${plural(n, "request")}`));
  endpointLines.push("", "## Third-party hosts", "", ...(hosts.size === 0 ? ["- none"] : [...hosts].toSorted((a, b) => b[1] - a[1]).map(([h, n]) => `- ${h}: ${plural(n, "request")}`)), "");
  await write("api/endpoints.md", endpointLines.join("\n"));

  // auth: the login flow(s) and the pages guests did not reach
  const authLines = ["# Auth flow", "", "What the crawl observed while logging in through the login form (the requests between the submit and the first authenticated page) and which pages a guest did not reach. Cookie and header values are never recorded, only their names."];
  let loginRequests = 0;
  let loginRoute: string | undefined;
  for (const flow of map.logins) {
    const all = map.entries.filter((e) => e.phase === "login" && e.as === flow.as);
    const steps = all.filter((e) => !ASSET.has(e.request.resourceType));
    loginRequests += all.length;
    loginRoute ??= steps.find((e) => e.request.resourceType === "document" && e.request.method === "GET")?.request.pattern;
    authLines.push("", `## Login as ${flow.as}`, "", flow.ok ? "The password field was gone after the submit: the login succeeded." : "The password field was still shown after the submit: the login failed; the crawl went on as a guest.", "");
    steps.slice(0, 60).forEach((e, i) => authLines.push(`${i + 1}. ${describe(e, origin)}${e.response.setsCookie ? " (sets a cookie)" : ""}`));
    if (steps.length > 60) authLines.push(`… and ${steps.length - 60} more`);
    if (steps.length === 0) authLines.push("- no requests recorded");
    authLines.push("", `- ${all.length - steps.length} asset requests (scripts, styles, fonts, images, media) omitted`, `- cookies after login: ${flow.cookieNames.join(", ") || "none"}`);
    if (flow.firstPage !== undefined) authLines.push(`- first authenticated page: ${flow.firstPage.route} — ${flow.firstPage.title || "(no title)"}`);
  }
  if (map.logins.length === 0) authLines.push("", "## Login", "", "- no account was configured; the crawl ran as a guest only");
  const byRoute = new Map<string, NetPage[]>();
  for (const p of map.pages) (byRoute.get(p.route) ?? byRoute.set(p.route, []).get(p.route))!.push(p);
  const gated: string[] = [];
  const anyAccount = map.pages.some((p) => p.as !== "guest");
  for (const [r, views] of [...byRoute].toSorted()) {
    const guest = views.find((v) => v.as === "guest");
    if (guest === undefined) continue;
    const refused = guest.redirectedTo !== undefined || (guest.status !== undefined && guest.status >= 400);
    if (!refused) continue;
    // a redirect every actor takes is a plain redirect; a gate is where an account got through and the guest did not
    const reached = views.filter((v) => v.as !== "guest" && v.redirectedTo === undefined && (v.status ?? 0) < 400);
    if (anyAccount && reached.length === 0) continue;
    const others = views.filter((v) => v.as !== "guest").map((v) => `${v.as} ${v.status ?? "none"}${v.redirectedTo === undefined ? "" : ` → ${v.redirectedTo}`}`);
    const docs = map.entries.filter((e) => e.pageref === r && e.as === "guest" && e.request.resourceType === "document" && e.redirectURL !== "");
    const guestText = docs.length > 0 ? `${docs[0]!.response.status} → ${docs[0]!.redirectURL}` : guest.redirectedTo !== undefined ? `→ ${guest.redirectedTo}` : String(guest.status);
    gated.push(`- \`${r}\`: guest ${guestText}${others.length === 0 ? "" : `; ${others.join("; ")}`}`);
  }
  authLines.push("", "## Pages guests do not reach", "", ...(gated.length === 0 ? [anyAccount ? "- none observed: no crawled page let an account through where it redirected or refused the guest" : "- none observed: every crawled page answered a guest without a redirect or an error (no account crawled, so redirects cannot be told from gates)"] : gated), "");
  await write("api/auth.md", authLines.join("\n"));

  // scripts and their source maps
  const fetchImpl = o.fetch ?? globalThis.fetch;
  let sourceMaps = 0;
  const scriptLines = ["# First-party scripts", "", `Scripts served from ${origin} and the hosts of its domain that the crawled pages loaded, with their declared source map when the response or a sourceMappingURL comment named one. A map that could be fetched lists its original source files (names only, never their content).`, ""];
  for (const s of [...map.scripts.values()].toSorted((a, b) => (a.url < b.url ? -1 : 1))) {
    let note = "no source map declared";
    if (s.sourceMappingURL !== undefined) {
      const mapPath = new URL(s.sourceMappingURL).origin === origin ? pathOf(s.sourceMappingURL) : `${new URL(s.sourceMappingURL).origin}${pathOf(s.sourceMappingURL)}`;
      if (!sameSite(s.sourceMappingURL, map.baseUrl)) note = `source map: ${s.sourceMappingURL} declared but not fetched (off-site)`;
      else {
        try {
          const response = await fetchImpl(s.sourceMappingURL);
          const text = response.ok ? (await response.text()).slice(0, MAX_MAP_BYTES) : "";
          const leaves = response.ok ? flattenSourceMapLeaves(JSON.parse(sourceMapJsonText(text))) : undefined;
          if (leaves === undefined) note = `source map: ${mapPath} declared but ${response.ok ? "not a version 3 map" : `HTTP ${response.status}`}`;
          else {
            const sources = leaves.flatMap((l) => (Array.isArray(l.sources) ? (l.sources as unknown[]).filter((x): x is string => typeof x === "string") : []));
            sourceMaps++;
            note = `source map: ${mapPath} exposed; sources: ${sources.slice(0, 200).join(", ") || "none listed"}${sources.length > 200 ? `, … and ${sources.length - 200} more` : ""}`;
          }
        } catch (err) {
          note = `source map: ${mapPath} declared but not fetched (${(err as Error).message.split("\n")[0]})`;
        }
      }
    }
    const shown = new URL(s.url).origin === origin ? pathOf(s.url) : `${new URL(s.url).origin}${pathOf(s.url)}`;
    scriptLines.push(`- \`${shown}\` (${s.size} bytes) — ${note}`);
  }
  if (map.scripts.size === 0) scriptLines.push("- none");
  await write("crawl/scripts.md", `${scriptLines.join("\n")}\n`);

  // navigation: the page graph
  const edges = new Map<string, string>();
  for (const p of map.pages) for (const l of p.links) if (!edges.has(`${p.route}→${l.to}`)) edges.set(`${p.route}→${l.to}`, l.text);
  const edgeRows = [...edges].slice(0, 2000).map(([k, text]) => `| ${cell(k.split("→")[0] as string)} | ${cell(text)} | ${cell(k.split("→")[1] as string)} |`);
  await write("crawl/navigation.md", ["# Navigation", "", `The page graph of the crawl: which page links to which, with the link text (${plural(edges.size, "edge")} over ${plural(byRoute.size, "page")}; ids replaced as in the page routes).`, "", "| from | link text | to |", "|---|---|---|", ...(edgeRows.length === 0 ? ["| none | | |"] : edgeRows), ...(edges.size > 2000 ? [`| … and ${edges.size - 2000} more | | |`] : []), ""].join("\n"));

  // forms and the submit the crawl observed (the login form only; the crawl submits nothing else)
  const formRows: string[] = [];
  const seenForms = new Set<string>();
  for (const p of map.pages) {
    for (const f of p.forms) {
      const key = `${p.route}|${p.as}|${f.description}`;
      if (seenForms.has(key)) continue;
      seenForms.add(key);
      // a <form> is matched by its method and action; a form without a <form> element on the login page took the first non-GET login request
      const submitted = f.method === ""
        ? (p.route === loginRoute ? map.entries.find((e) => e.phase === "login" && e.as === p.as && e.request.method !== "GET") : undefined)
        : map.entries.find((e) => e.phase === "login" && e.as === p.as && e.request.method === f.method.toUpperCase() && e.request.pattern === pageKey(new URL(f.action || "/", map.baseUrl)));
      formRows.push(`| ${cell(p.route)} | ${cell(p.as)} | ${cell(f.description)} | ${cell(f.fields)} | ${cell(f.submit)} | ${submitted === undefined ? "not submitted" : cell(describe(submitted).replace(/ \(.*$/, ""))} |`);
    }
  }
  await write("crawl/forms.md", ["# Forms", "", "Every form the crawl saw, per page and actor, with its fields and submit control, and the request the submit produced when the crawl submitted it (only the login form is ever submitted).", "", "| page | as | form | fields | submit | submit observed |", "|---|---|---|---|---|---|", ...(formRows.length === 0 ? ["| none | | | | | |"] : formRows), ""].join("\n"));

  const counts: NetMapCounts = { requests: map.entries.length, endpoints: byKey.size, scripts: map.scripts.size, sourceMaps, forms: formRows.length, edges: edges.size, loginRequests, thirdPartyHosts: hosts.size };
  o.log?.(`netmap: ${plural(counts.requests, "request")}, ${plural(counts.endpoints, "endpoint")}, ${plural(counts.scripts, "script")} (${counts.sourceMaps} with a source map), ${plural(counts.forms, "form")}, ${plural(counts.edges, "link")}`);
  return counts;
}
