/**
 * The request client of the `api` fixture, the writer's captures and the generated tests/<tier>/api/_auth.ts: Bun's fetch with a
 * cookie jar, what Playwright's APIRequestContext gave them. Cookies are kept across requests and across the hops of a
 * redirect (followed, or with `maxRedirects: 0` answered as it is); JSON and form bodies, query params and a timeout per request. The subset those callers use; `storageState()`
 * answers the jar (no origins: nothing of this client runs in a browser). `pageApi` of @omniqa/web answers the same surface
 * from inside a page.
 */
import type { Cookie } from "./context.ts";

export interface ApiCallOptions {
  /** Default GET. */
  method?: string;
  /** An object is sent as JSON (content-type application/json unless one is given), a string as is. */
  data?: unknown;
  /** Sent as application/x-www-form-urlencoded. */
  form?: Record<string, string>;
  headers?: Record<string, string>;
  /** Added to the url's query string. */
  params?: Record<string, string | number | boolean>;
  /** Milliseconds for the whole call, redirects included. Default 30 000. */
  timeout?: number;
  /** Redirects followed at most; one more is an error. Default 20. 0 follows none: the redirect itself is the answer, with its status and its `location` header, the cookies it set kept. */
  maxRedirects?: number;
}

export interface APIResponse {
  status(): number;
  ok(): boolean;
  /** The url that answered, after redirects. */
  url(): string;
  /** Names lower-cased; repeated set-cookie lines joined with a newline (other repeated headers with a comma, as Headers does). */
  headers(): Record<string, string>;
  text(): Promise<string>;
  /** `any`, as Playwright's: the generated tests index the answer and list its keys. */
  json(): Promise<any>;
}

export type ApiCall = (url: string, options?: ApiCallOptions) => Promise<APIResponse>;

export interface StorageState {
  cookies: Cookie[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
}

/** What a test's `api` fixture, a generated `_auth.ts` and the writer's captures call. */
export interface APIRequestContext {
  /** The method from the options, GET by default. */
  fetch: ApiCall;
  get: ApiCall;
  post: ApiCall;
  put: ApiCall;
  patch: ApiCall;
  delete: ApiCall;
  head: ApiCall;
  storageState(): Promise<StorageState>;
  dispose(): Promise<void>;
}

const MAX_REDIRECTS = 20;
const REDIRECTS = [301, 302, 303, 307, 308];

/** RFC 6265's default path: the request path up to its last slash, `/` for a path without a directory. */
const defaultPath = (pathname: string): string => (pathname.lastIndexOf("/") > 0 ? pathname.slice(0, pathname.lastIndexOf("/")) : "/");

/** One Set-Cookie line as the jar keeps it; undefined for a line without a name or with a Domain the request's host is not under (RFC 6265 ignores such a cookie). Max-Age wins over Expires; a Domain attribute is kept with a leading dot (it covers subdomains), a host-only cookie as the bare host. */
export function parseSetCookie(line: string, url: URL): Cookie | undefined {
  const [pair = "", ...attributes] = line.split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return undefined;
  const cookie: Cookie = { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain: url.hostname, path: defaultPath(url.pathname), expires: -1, httpOnly: false, secure: false, sameSite: "Lax" };
  let maxAge: number | undefined;
  for (const attribute of attributes) {
    const [name = "", ...rest] = attribute.trim().split("=");
    const value = rest.join("=").trim();
    switch (name.toLowerCase()) {
      case "domain": {
        const domain = value.replace(/^\./, "").toLowerCase();
        if (domain === "") break;
        if (url.hostname !== domain && !url.hostname.endsWith(`.${domain}`)) return undefined;
        cookie.domain = `.${domain}`;
        break;
      }
      case "path":
        if (value.startsWith("/")) cookie.path = value;
        break;
      case "max-age":
        if (/^-?\d+$/.test(value)) maxAge = Number(value);
        break;
      case "expires": {
        // An HTTP date names its month; a bare number (Expires=0) is not one, though Date.parse would read it as a year.
        const t = /[a-z]/i.test(value) ? Date.parse(value) : Number.NaN;
        if (!Number.isNaN(t)) cookie.expires = Math.floor(t / 1000);
        break;
      }
      case "secure":
        cookie.secure = true;
        break;
      case "httponly":
        cookie.httpOnly = true;
        break;
      case "samesite":
        cookie.sameSite = ({ strict: "Strict", lax: "Lax", none: "None" } as const)[value.toLowerCase()] ?? "Lax";
        break;
    }
  }
  if (maxAge !== undefined) cookie.expires = maxAge <= 0 ? 0 : Math.floor(Date.now() / 1000) + maxAge;
  return cookie;
}

/** Whether `cookie` goes to `url`: its domain (a dotted one covers subdomains), its path, not expired, a secure one over https only. */
function matches(cookie: Cookie, url: URL, now: number): boolean {
  const host = url.hostname;
  const domain = cookie.domain.startsWith(".") ? host === cookie.domain.slice(1) || host.endsWith(cookie.domain) : host === cookie.domain;
  const path = url.pathname === cookie.path || (url.pathname.startsWith(cookie.path) && (cookie.path.endsWith("/") || url.pathname[cookie.path.length] === "/"));
  return domain && path && (cookie.expires === -1 || cookie.expires > now) && (!cookie.secure || url.protocol === "https:");
}

function toResponse(r: Response, bytes: ArrayBuffer): APIResponse {
  const buffer = Buffer.from(bytes);
  const headers: Record<string, string> = {};
  for (const [name, value] of r.headers) headers[name] = name in headers ? `${headers[name]}\n${value}` : value;
  return { status: () => r.status, ok: () => r.ok, url: () => r.url, headers: () => headers, text: async () => buffer.toString("utf8"), json: async () => JSON.parse(buffer.toString("utf8")) };
}

/**
 * A request client; relative urls resolve against `baseURL`. `signIn` is the site's HTTP sign-in (an environment behind HTTP
 * authentication): sent as a browser sends it once it was asked, with every request to the base url's origin that names no
 * Authorization of its own, and to no other host.
 */
export function requestApi(baseURL?: string, signIn?: { username: string; password: string }): APIRequestContext {
  const basic = signIn === undefined || baseURL === undefined ? undefined : { origin: new URL(baseURL).origin, header: `Basic ${Buffer.from(`${signIn.username}:${signIn.password}`).toString("base64")}` };
  let jar: Cookie[] = [];
  const store = (cookie: Cookie): void => {
    jar = jar.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
    if (cookie.expires === -1 || cookie.expires > Date.now() / 1000) jar.push(cookie);
  };
  const call = async (path: string, o: ApiCallOptions = {}): Promise<APIResponse> => {
    let url = new URL(path, baseURL);
    for (const [k, v] of Object.entries(o.params ?? {})) url.searchParams.set(k, String(v));
    let method = (o.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = Object.fromEntries(Object.entries(o.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    let body: string | undefined;
    if (method !== "GET" && method !== "HEAD") {
      if (o.form !== undefined) {
        body = new URLSearchParams(o.form).toString();
        headers["content-type"] ??= "application/x-www-form-urlencoded";
      } else if (o.data !== undefined) {
        body = typeof o.data === "string" ? o.data : JSON.stringify(o.data);
        if (typeof o.data !== "string") headers["content-type"] ??= "application/json";
      }
    }
    const signal = AbortSignal.timeout(o.timeout ?? 30_000);
    const maxRedirects = o.maxRedirects ?? MAX_REDIRECTS;
    // Redirects by hand: fetch would follow them by itself, without the cookies each hop sets (a login that answers 302 with its session cookie).
    for (let hop = 0; ; hop++) {
      const now = Date.now() / 1000;
      // The caller's own Cookie header first, the jar's cookies after it.
      const cookie = [headers.cookie, ...jar.filter((c) => matches(c, url, now)).map((c) => `${c.name}=${c.value}`)].filter((c) => c !== undefined && c !== "").join("; ");
      let response: Response;
      let bytes: ArrayBuffer;
      try {
        const authorization: Record<string, string> = basic !== undefined && headers.authorization === undefined && url.origin === basic.origin ? { authorization: basic.header } : {};
        response = await fetch(url, { method, headers: { ...authorization, ...headers, ...(cookie === "" ? {} : { cookie }) }, body, redirect: "manual", signal });
        bytes = await response.arrayBuffer();
      } catch (err) {
        const cause = (err as { cause?: Error }).cause ?? (err as Error);
        throw new Error(`${method} ${url.href}: ${cause.message}`, { cause: err });
      }
      for (const line of response.headers.getSetCookie()) {
        const c = parseSetCookie(line, url);
        if (c !== undefined) store(c);
      }
      const location = response.headers.get("location");
      if (!REDIRECTS.includes(response.status) || location === null || maxRedirects === 0) return toResponse(response, bytes);
      if (hop === maxRedirects) throw new Error(`${method} ${url.href}: more than ${maxRedirects} redirects`);
      if (!URL.canParse(location, url)) throw new Error(`${method} ${url.href}: redirected to an invalid url ${JSON.stringify(location)}`);
      const next = new URL(location, url);
      // What the caller gave for the first host is not the next one's: as the Fetch standard drops a request's own credentials
      // on a redirect to another origin. The jar's cookies go by their domain, as before.
      if (next.origin !== url.origin) for (const name of ["authorization", "cookie", "proxy-authorization"]) delete headers[name];
      url = next;
      // The Fetch standard's method change: 301 and 302 turn a POST into a GET, 303 turns everything but GET and HEAD into one; the body goes with it.
      if (((response.status === 301 || response.status === 302) && method === "POST") || (response.status === 303 && method !== "GET" && method !== "HEAD")) {
        method = "GET";
        body = undefined;
        delete headers["content-type"];
      }
    }
  };
  const withMethod = (method: string): ApiCall => (path, o) => call(path, { ...o, method });
  return {
    fetch: (path, o) => call(path, o),
    get: withMethod("GET"),
    post: withMethod("POST"),
    put: withMethod("PUT"),
    patch: withMethod("PATCH"),
    delete: withMethod("DELETE"),
    head: withMethod("HEAD"),
    // ponytail: the jar's cookies and no origins (nothing of this client runs in a browser); a jar shared with a browser context is one cookies/addCookies round trip when a test needs both sides on one session.
    storageState: async () => ({ cookies: jar.filter((c) => c.expires === -1 || c.expires > Date.now() / 1000), origins: [] }),
    dispose: async () => {
      jar = [];
    },
  };
}
