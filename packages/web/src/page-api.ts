import type { APIRequestContext, APIResponse, ApiCall, ApiCallOptions } from "@omniqa/browser";
import type { PageLike } from "./driver.ts";

/** What the page's fetch brings back, the body base64-encoded for the trip out of the browser. */
interface Fetched {
  status: number;
  url: string;
  headers: [string, string][];
  body: string;
}

/** Runs inside the page: the browser's own fetch, with its cookies, Origin and Referer, as the product's frontend makes it. Self-contained for page.evaluate. */
const inPage = async (o: { url: string; method: string; headers: Record<string, string>; body?: string }): Promise<Fetched> => {
  const r = await fetch(o.url, { method: o.method, headers: o.headers, body: o.body, credentials: "include" });
  const bytes = new Uint8Array(await r.arrayBuffer());
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return { status: r.status, url: r.url, headers: [...r.headers.entries()], body: btoa(binary) };
};

function toResponse(f: Fetched): APIResponse {
  const buffer = Buffer.from(f.body, "base64");
  const headers: Record<string, string> = {};
  for (const [k, v] of f.headers) {
    const name = k.toLowerCase();
    headers[name] = name in headers ? `${headers[name]}\n${v}` : v;
  }
  return { status: () => f.status, ok: () => f.status >= 200 && f.status < 300, url: () => f.url, headers: () => headers, text: async () => buffer.toString("utf8"), json: async () => JSON.parse(buffer.toString("utf8")) };
}

/**
 * The request client over the page's own fetch: every call runs in the browser, so it carries the page's cookies, user agent,
 * Origin and Referer and goes through the browser's network stack (a host behind bot management, or one that checks the Origin
 * header, answers it where a plain client is refused or stalls). What API tests and the generated helpers use is here: get,
 * post, put, patch, delete, head, fetch with data, form, headers and params, storageState. Redirects are always followed here:
 * `maxRedirects: 0` is refused.
 */
export function pageApi(page: PageLike, baseURL: string): APIRequestContext {
  const call: ApiCall = async (path, o: ApiCallOptions = {}) => {
    const url = new URL(path, baseURL);
    for (const [k, v] of Object.entries(o.params ?? {})) url.searchParams.set(k, String(v));
    const method = (o.method ?? "GET").toUpperCase();
    // A page's fetch follows a redirect itself, and one it is told not to follow comes back opaque: no status, no Location.
    if (o.maxRedirects === 0) throw new Error(`${method} ${url.pathname}: maxRedirects: 0 is not available where API requests go through a page (api: { mode: page } in product.yaml): the page's fetch hides a redirect's status and Location; run the test on an environment whose api.mode is request`);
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
    return toResponse(await page.evaluate(inPage, { url: url.href, method, headers, ...(body === undefined ? {} : { body }) }));
  };
  const withMethod = (method: string): ApiCall => (path, o) => call(path, { ...o, method });
  // ponytail: the methods tests and the generated helpers call; multipart bodies and a timeout are not here (the page's own fetch has none; the test's deadline bounds it).
  return { fetch: call, get: withMethod("GET"), post: withMethod("POST"), put: withMethod("PUT"), patch: withMethod("PATCH"), delete: withMethod("DELETE"), head: withMethod("HEAD"), storageState: () => page.context().storageState(), dispose: async () => undefined };
}
