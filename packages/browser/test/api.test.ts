import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { parseSetCookie, requestApi } from "../src/api.ts";

let server: Server;
let base: string;
/** Every request the site saw, in order. */
const seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[] = [];

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const url = new URL(req.url ?? "/", "http://x");
      const user = /(?:^|; )user=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
      const json = (status: number, data: unknown, extra: Record<string, string | string[]> = {}): void => {
        res.writeHead(status, { "content-type": "application/json", ...extra });
        res.end(JSON.stringify(data));
      };
      if (req.method === "POST" && url.pathname === "/login") {
        res.writeHead(302, { "set-cookie": [`user=${new URLSearchParams(body).get("email")}; Path=/`, "hs=1; Path=/; HttpOnly; SameSite=Strict"], location: "/me" });
        return res.end();
      }
      if (url.pathname === "/me") return user === undefined ? json(401, { error: "login required" }) : json(200, { email: user, method: req.method });
      if (req.method === "POST" && url.pathname === "/logout") return json(200, { ok: true }, { "set-cookie": "user=; Path=/; Max-Age=0" });
      if (url.pathname === "/303") {
        res.writeHead(303, { location: "/me" });
        return res.end();
      }
      if (url.pathname === "/loop") {
        res.writeHead(302, { location: "/loop" });
        return res.end();
      }
      if (url.pathname === "/scoped") return json(200, { ok: true }, { "set-cookie": "s=1; Path=/scoped" });
      if (url.pathname === "/slow") return void setTimeout(() => json(200, {}), 500);
      if (url.pathname === "/stall") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("partial");
        const timer = setTimeout(() => res.end(), 2_000);
        return void res.on("close", () => clearTimeout(timer));
      }
      if (url.pathname === "/badlocation") {
        res.writeHead(302, { location: "http://" });
        return res.end();
      }
      json(200, { path: url.pathname, query: Object.fromEntries(url.searchParams), type: req.headers["content-type"] ?? null, body }, { "set-cookie": ["e1=1", "e2=2"] });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

test("requestApi keeps cookies across requests and redirect hops, follows 302 and 303 as GET, drops an expired cookie, scopes cookies by path, stops a redirect loop and answers storageState from its jar", async () => {
  const api = requestApi(base);
  const login = await api.post("/login", { form: { email: "a@b.test" } });
  assert.deepEqual([login.status(), login.url(), await login.json()], [200, `${base}/me`, { email: "a@b.test", method: "GET" }], "the 302's cookie rode along to /me and the POST became a GET");
  assert.equal(seen.at(-2)?.headers["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual((await api.storageState()).cookies.map((c) => [c.name, c.domain, c.path, c.httpOnly, c.sameSite, c.expires]), [["user", "127.0.0.1", "/", false, "Lax", -1], ["hs", "127.0.0.1", "/", true, "Strict", -1]]);
  assert.equal((await api.get("/me")).ok(), true);
  assert.deepEqual(await (await api.post("/303", { data: { x: 1 } })).json(), { email: "a@b.test", method: "GET" }, "303 turns the POST into a GET without the body");
  await api.post("/logout");
  assert.deepEqual((await api.storageState()).cookies.map((c) => c.name), ["hs"], "Max-Age=0 removes the cookie");
  assert.equal((await api.get("/me")).status(), 401);
  await api.get("/scoped");
  await api.get("/scoped/deep");
  await api.get("/me");
  assert.deepEqual(seen.slice(-2).map((r) => r.headers.cookie), ["hs=1; s=1", "hs=1"], "a cookie scoped to /scoped goes under it only");
  await assert.rejects(api.get("/loop"), /^Error: GET http:\/\/127\.0\.0\.1:\d+\/loop: more than 20 redirects$/);
  await api.dispose();
  assert.deepEqual((await api.storageState()).cookies, []);
});

test("a redirect to another host is followed without the credentials the caller gave for the first: no Authorization, no Cookie of its own; a redirect on the same host keeps them", async () => {
  const got: IncomingMessage["headers"][] = [];
  const elsewhere = createServer((req, res) => {
    got.push(req.headers);
    res.end("{}");
  });
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  const hop = createServer((req, res) => {
    got.push(req.headers);
    if (req.url === "/away") return void res.writeHead(307, { location: `http://127.0.0.1:${(elsewhere.address() as { port: number }).port}/landed` }).end();
    if (req.url === "/near") return void res.writeHead(307, { location: "/here" }).end();
    res.end("{}");
  });
  await new Promise<void>((resolve) => hop.listen(0, "127.0.0.1", resolve));
  try {
    const api = requestApi(`http://127.0.0.1:${(hop.address() as { port: number }).port}`);
    const mine = { authorization: "Bearer first-host-token", cookie: "session=first-host", "proxy-authorization": "Basic cHJveHk=", "x-trace": "kept" };
    await api.post("/away", { headers: mine, data: { a: 1 } });
    assert.deepEqual(got.map((h) => [h.authorization, h.cookie, h["proxy-authorization"], h["x-trace"]]), [["Bearer first-host-token", "session=first-host", "Basic cHJveHk=", "kept"], [undefined, undefined, undefined, "kept"]]);
    got.length = 0;
    await api.post("/near", { headers: mine, data: { a: 1 } });
    assert.deepEqual(got.map((h) => [h.authorization, h.cookie]), [["Bearer first-host-token", "session=first-host"], ["Bearer first-host-token", "session=first-host"]]);
  } finally {
    hop.close();
    elsewhere.close();
  }
});

test("a client given a site's HTTP sign-in sends it as a browser does once it was asked: with every request to the base url's host, never to another one a redirect leads to, and not over an Authorization the caller names", async (t) => {
  const got: (string | undefined)[][] = [];
  const elsewhere = createServer((req, res) => {
    got.push(["elsewhere", req.url, req.headers.authorization]);
    res.end("{}");
  });
  t.after(() => elsewhere.close());
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  const staging = createServer((req, res) => {
    got.push(["staging", req.url, req.headers.authorization]);
    if (req.url === "/away") return void res.writeHead(307, { location: `http://127.0.0.1:${(elsewhere.address() as { port: number }).port}/landed` }).end();
    if (req.url === "/near") return void res.writeHead(307, { location: "/here" }).end();
    res.end("{}");
  });
  t.after(() => staging.close());
  await new Promise<void>((resolve) => staging.listen(0, "127.0.0.1", resolve));
  const basic = `Basic ${Buffer.from("preview:s3cret").toString("base64")}`;
  const api = requestApi(`http://127.0.0.1:${(staging.address() as { port: number }).port}`, { username: "preview", password: "s3cret" });
  await api.get("/api/items");
  await api.post("/near", { data: { a: 1 } });
  await api.get("/away");
  await api.get("/api/me", { headers: { Authorization: "Bearer product-token" } });
  assert.deepEqual(got, [["staging", "/api/items", basic], ["staging", "/near", basic], ["staging", "/here", basic], ["staging", "/away", basic], ["elsewhere", "/landed", undefined], ["staging", "/api/me", "Bearer product-token"]]);
  // Without one, as before: no Authorization of the client's own.
  got.length = 0;
  await requestApi(`http://127.0.0.1:${(staging.address() as { port: number }).port}`).get("/api/items");
  assert.deepEqual(got, [["staging", "/api/items", undefined]]);
});

test("maxRedirects: 0 answers the redirect itself, with its status, its Location and the cookies it set kept; a limit under 20 is an error past it", async () => {
  const api = requestApi(base);
  const r = await api.post("/login", { form: { email: "a@b.test" }, maxRedirects: 0 });
  assert.deepEqual([r.status(), r.ok(), r.url(), r.headers().location], [302, false, `${base}/login`, "/me"], "the 302 is the answer");
  assert.equal(seen.at(-1)?.url, "/login", "/me was not requested");
  assert.deepEqual((await api.storageState()).cookies.map((c) => c.name), ["user", "hs"], "the cookies the redirect set are in the jar");
  assert.equal((await api.get("/me")).status(), 200, "and the next request carries them");
  await assert.rejects(api.get("/loop", { maxRedirects: 2 }), /^Error: GET http:\/\/127\.0\.0\.1:\d+\/loop: more than 2 redirects$/);
});

test("requestApi sends JSON data with its content type, params in the query, the given headers and no Origin header; headers() lower-cases names and joins repeated set-cookie lines; HEAD has no body; a slow answer, a dead host and a relative url without a base fail with the reason", async () => {
  const api = requestApi(base);
  const r = await api.fetch("/echo", { method: "PUT", data: { a: 1 }, params: { q: "x y", n: 2 }, headers: { "X-Token": "t" } });
  assert.deepEqual(await r.json(), { path: "/echo", query: { q: "x y", n: "2" }, type: "application/json", body: '{"a":1}' });
  assert.equal(seen.at(-1)?.headers["x-token"], "t");
  assert.equal(seen.at(-1)?.headers.origin, undefined, "fetch sends no Origin, as Playwright's client did not");
  assert.deepEqual([r.headers()["content-type"], r.headers()["set-cookie"]], ["application/json", "e1=1\ne2=2"]);
  assert.deepEqual([(await api.head("/echo")).status(), await (await api.head("/echo")).text()], [200, ""]);
  assert.deepEqual(await (await api.get("/echo", { data: "raw text" })).json(), { path: "/echo", query: {}, type: null, body: "" }, "a GET sends no body (fetch refuses one)");
  await assert.rejects(api.get("/slow", { timeout: 100 }), /^Error: GET http:\/\/127\.0\.0\.1:\d+\/slow: The operation timed out\.$/);
  await assert.rejects(api.get("/stall", { timeout: 100 }), /^Error: GET http:\/\/127\.0\.0\.1:\d+\/stall: The operation timed out\.$/, "a body that stalls fails with the request named too");
  await assert.rejects(api.get("/badlocation"), /^Error: GET http:\/\/127\.0\.0\.1:\d+\/badlocation: redirected to an invalid url "http:\/\/"$/);
  await api.get("/echo", { headers: { Cookie: "manual=1" } });
  assert.equal(seen.at(-1)?.headers.cookie, "manual=1; e1=1; e2=2", "a caller's Cookie header goes first, the jar's cookies after it");
  const freed = createServer();
  await new Promise<void>((resolve) => freed.listen(0, "127.0.0.1", resolve));
  const port = (freed.address() as { port: number }).port;
  await new Promise<void>((resolve) => freed.close(() => resolve()));
  await assert.rejects(requestApi(`http://127.0.0.1:${port}`).get("/"), new RegExp(`^Error: GET http://127\\.0\\.0\\.1:${port}/: ECONNREFUSED`));
  await assert.rejects(requestApi().get("/relative"), /Invalid URL/);
});

test("parseSetCookie: the default path is the request's directory, Domain is kept dotted, Max-Age wins over Expires, a line without a name is dropped", () => {
  const url = new URL("http://shop.example.com/api/signup");
  assert.deepEqual(parseSetCookie("sid=abc; Domain=example.com; Secure; SameSite=None", url), { name: "sid", value: "abc", domain: ".example.com", path: "/api", expires: -1, httpOnly: false, secure: true, sameSite: "None" });
  assert.equal(parseSetCookie("t=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Max-Age=0", url)?.expires, 0);
  assert.equal(parseSetCookie("t=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT", url)?.expires, 1445412480);
  assert.equal(parseSetCookie("=nameless", url), undefined);
  assert.equal(parseSetCookie("x=1; Domain=evil.example", url), undefined, "a Domain the host is not under is ignored, as RFC 6265 says");
  assert.equal(parseSetCookie("x=1; Domain=.shop.example.com", url)?.domain, ".shop.example.com");
  assert.equal(parseSetCookie("t=1; Expires=0", url)?.expires, -1, "Expires without a date leaves a session cookie (Date.parse would read 0 as a year)");
  assert.equal(parseSetCookie("a=b", new URL("http://h/"))?.path, "/");
});
