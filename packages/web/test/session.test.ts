import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devices } from "@omniqa/browser";
import { isFirefox, launchBrowser } from "./helpers.ts";
import type { BrowserLike } from "../src/driver.ts";
import { logIn } from "../src/crawl.ts";
import { contextOptionsFor } from "../src/seed.ts";
import { createBrowserSession } from "../src/session.ts";

const HOME = (user: string | undefined, deadUrl: string) => `<!doctype html><title>Shop</title>
<h1>Shop</h1>${user === undefined ? "<p>Welcome, guest</p>" : `<p>Logged in as ${user}</p>`}
<button id="b" style="position:fixed;left:0;top:0;width:200px;height:100px">Boom</button>
<script>document.getElementById("b").onclick = () => { console.error("boom"); fetch("/nope"); fetch("${deadUrl}/down").catch(() => {}); };</script>`;
const LOGIN = `<!doctype html><title>Login</title>
<form method="post" action="/login"><label>User <input name="u"></label><label>Password <input type="password" name="p"></label><button>Log in</button></form>`;

/** A notice a visitor answers before anything else: it lies over the whole page until its button is pressed, and stays away for the tab. */
const NOTICE = `<div id="notice" style="position:fixed;left:0;top:0;width:100%;height:100%;background:rgba(0,0,0,.8);color:#fff"><p>We use cookies. Are you 18 or older?</p><button id="agree">Accept</button></div>
<script>if (sessionStorage.getItem("agreed")) document.getElementById("notice").remove(); else document.getElementById("agree").onclick = () => { sessionStorage.setItem("agreed", "1"); document.getElementById("notice").remove(); };</script>`;

let site: Server;
/** How many sign-ins the site was sent. */
let posts = 0;
let baseUrl: string;
/** An origin nothing listens on (a port that was open and closed): refused on both browsers, where port 1 reaches no network event on Firefox. */
let deadUrl: string;
let browser: BrowserLike;
let dir: string;

before(async () => {
  const dead = createServer();
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
  deadUrl = `http://127.0.0.1:${(dead.address() as { port: number }).port}`;
  await new Promise<void>((resolve) => dead.close(() => resolve()));
  site = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "POST" && path === "/login") {
      posts++;
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        if (!/(^|&)p=pw(&|$)/.test(body)) {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(`${LOGIN}<p role="alert">Wrong user or password</p>`);
          return;
        }
        res.writeHead(302, { "set-cookie": "s=a@b; Path=/", location: "/" });
        res.end();
      });
      return;
    }
    res.setHeader("content-type", "text/html");
    if (path === "/login") res.end(LOGIN);
    else if (path === "/members/login") res.end(`${LOGIN}${NOTICE}`);
    else if (path === "/captioned/login") res.end(LOGIN.replace('<label>User <input name="u"></label>', '<div style="position:relative;width:300px"><input name="u" style="width:100%"><div style="position:absolute;left:0;top:0;width:100%;height:100%" onclick="this.previousElementSibling.focus()">User</div></div>'));
    else if (path === "/app") res.end(`<!doctype html><title>App</title><div style="position:fixed;left:0;top:0;width:100%;height:100%"><p>Inbox</p><button>New message</button></div>`);
    else if (path === "/width") res.end(`<!doctype html><title>W</title><meta name="viewport" content="width=device-width"><p id="w"></p><script>document.getElementById("w").textContent = "width " + innerWidth + (navigator.maxTouchPoints > 0 ? " touch" : "")</script>`);
    else if (path === "/seeded") res.end(`<!doctype html><title>Seeded</title><p>cookie: ${req.headers.cookie ?? "none"}</p><p id="ls"></p><script>document.getElementById("ls").textContent = "storage: " + (localStorage.getItem("news") ?? "none")</script>`);
    else if (path === "/") res.end(HOME(/s=([^;]+)/.exec(req.headers.cookie ?? "")?.[1], deadUrl));
    else {
      res.statusCode = 404;
      res.end("<!doctype html><title>404</title>");
    }
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  browser = await launchBrowser();
  dir = await mkdtemp(join(tmpdir(), "omniqa-session-"));
});
after(async () => {
  await browser.close();
  site.close();
});

test("what an environment asks of a browser context: its HTTP sign-in is answered on its own origin alone, its own certificate is taken; an environment that says neither changes nothing", () => {
  const httpAuth = { username: "preview", password: "s3cret" };
  assert.deepEqual(contextOptionsFor({ httpAuth, ownCertificate: true }, "https://staging.shop.test/app?x=1"), { httpCredentials: { username: "preview", password: "s3cret", origin: "https://staging.shop.test" }, ignoreHTTPSErrors: true });
  assert.deepEqual(contextOptionsFor({ httpAuth }, "http://127.0.0.1:8080/"), { httpCredentials: { ...httpAuth, origin: "http://127.0.0.1:8080" } });
  assert.deepEqual([contextOptionsFor({}, "https://shop.test"), contextOptionsFor(undefined, "https://shop.test")], [{}, {}]);
});

test("a session page captures console and network, logs in and closes", async () => {
  const sessions = createBrowserSession(browser, { testIdAttribute: "data-testid", rootDir: dir, accounts: { free: { email: "a@b", password: "pw" } }, loginPath: "/login", linkedHosts: ["partner.test"] });
  const page = await sessions.open({ baseUrl });
  await page.goto("/");
  const snap = await page.engine.snapshot();
  assert.match(snap.text, /Welcome, guest/);
  const button = snap.elements.find((e) => e.name === "Boom");
  assert.ok(button);
  await page.engine.perform({ verb: "click", ref: button.ref, value: "", x: 100, y: 50, by: "name", reason: "" }, snap);
  // The click's fetches land before the login's navigation would cancel them.
  await new Promise((r) => setTimeout(r, 300));
  await page.logIn("free");
  assert.match((await page.engine.snapshot()).text, /Logged in as a@b/);
  await assert.rejects(page.logIn("nope"), /account "nope" is not in product\.yaml/);
  // The session's engine knows the product it was opened on and the linked hosts its owner switched on: the model's navigate goes nowhere else.
  await assert.rejects(page.engine.perform({ verb: "navigate", ref: "", value: `${deadUrl.replace("127.0.0.1", "localhost")}/elsewhere`, x: -1, y: -1, by: "name", reason: "" }, snap), /^Error: navigate stays on the product \(127\.0\.0\.1\) and the hosts \.omniqa\/approved-hosts\.yaml says tests: true for \(partner\.test\): /);
  await new Promise((r) => setTimeout(r, 200));
  const logs = await page.close();
  assert.ok(logs.console.includes("console.error: boom"), logs.console.join("\n"));
  assert.ok(logs.network.includes(`HTTP 404 GET ${baseUrl}/nope`), logs.network.join("\n"));
  assert.ok(logs.network.some((l) => l.startsWith(`request failed: GET ${deadUrl}/down`)), logs.network.join("\n"));
});

test("a session's logIn takes a wrong password and returns the error the page shows when a failure is expected; an unexpected outcome throws", async () => {
  const sessions = createBrowserSession(browser, { testIdAttribute: "data-testid", rootDir: dir, accounts: { free: { email: "a@b", password: "pw" } }, loginPath: "/login" });
  const page = await sessions.open({ baseUrl });
  assert.equal(await page.logIn("free", { password: "nope", expect: "failure" }), "Wrong user or password");
  await assert.rejects(page.logIn("free", { password: "nope" }), /could not log in as free: the password field is still shown \(Wrong user or password\)/);
  await assert.rejects(page.logIn("free", { expect: "failure" }), /the login as free succeeded, but a failure was expected/);
  assert.equal(await page.logIn("free"), "");
  assert.match((await page.engine.snapshot()).text, /Logged in as a@b/);
  await page.close();
});

test("a sign-in stops at a login form something lies over: it says what a visitor answers first and sends nothing, whatever outcome is expected, and signs in once that is answered; a crawl's sign-in is no visitor's and goes on as it did", async () => {
  const sessions = createBrowserSession(browser, { testIdAttribute: "data-testid", rootDir: dir, accounts: { free: { email: "a@b", password: "pw" } }, loginPath: "/members/login" });
  const page = await sessions.open({ baseUrl });
  const sent = posts;
  const covered = /^Error: could not log in as free: the login form is covered by div "We use cookies\. Are you 18 or older\? Accept": a visitor answers that before signing in, so it is a step of the test before the login$/;
  await assert.rejects(page.logIn("free"), covered);
  await assert.rejects(page.logIn("free", { password: "nope", expect: "failure" }), covered, "a form nobody could type into is no refused sign-in");
  const snap = await page.engine.snapshot();
  assert.equal(posts, sent, "nothing was sent");
  assert.equal(snap.elements.find((e) => e.name === "User")?.value ?? "", "", "and nothing typed");
  const accept = snap.elements.find((e) => e.name === "Accept");
  assert.ok(accept?.at);
  await page.engine.perform({ verb: "click", ref: accept.ref, value: "", x: accept.at.x, y: accept.at.y, by: "name", reason: "" }, snap);
  assert.equal(await page.logIn("free"), "");
  assert.match((await page.engine.snapshot()).text, /Logged in as a@b/);
  await page.close();
  const context = await browser.newContext({ baseURL: baseUrl });
  assert.deepEqual(await logIn(await context.newPage(), baseUrl, "/members/login", { email: "a@b", password: "pw" }), { ok: true, error: "" });
  await context.close();
});

test("what a form shows within a field's own box (a caption that hands its click on) is part of the form: the sign-in types into the field", async () => {
  const sessions = createBrowserSession(browser, { testIdAttribute: "data-testid", rootDir: dir, accounts: { free: { email: "a@b", password: "pw" } }, loginPath: "/captioned/login" });
  const page = await sessions.open({ baseUrl });
  assert.equal(await page.logIn("free"), "");
  assert.match((await page.engine.snapshot()).text, /Logged in as a@b/);
  await page.close();
});

test("a session page says what lies over the whole of the page it has open: a layer fixed over the screen with the page's own words under it, never a page that fills the screen itself", async () => {
  const sessions = createBrowserSession(browser, { testIdAttribute: "data-testid", rootDir: dir, accounts: {}, loginPath: "/login" });
  const page = await sessions.open({ baseUrl });
  await page.goto("/");
  assert.equal(await page.cover(), "");
  await page.goto("/members/login");
  assert.equal(await page.cover(), 'div "We use cookies. Are you 18 or older? Accept"');
  await page.goto("/app");
  assert.equal(await page.cover(), "");
  await page.close();
});

test("a session seeds the environment's cookies and localStorage on its context before the first navigation", async () => {
  const sessions = createBrowserSession(browser, { testIdAttribute: "data-testid", rootDir: dir, accounts: {}, loginPath: "/login", seed: { cookies: [{ name: "banner", value: "hidden" }], localStorage: [{ key: "news", value: "off" }] } });
  const page = await sessions.open({ baseUrl });
  await page.goto("/seeded");
  const text = (await page.engine.snapshot()).text;
  assert.match(text, /cookie: banner=hidden/);
  assert.match(text, /storage: off/);
  await page.close();
  const plain = await createBrowserSession(browser, { testIdAttribute: "data-testid", rootDir: dir, accounts: {}, loginPath: "/login" }).open({ baseUrl });
  await plain.goto("/seeded");
  assert.match((await plain.engine.snapshot()).text, /cookie: none[\s\S]*storage: none/);
  await plain.close();
});

test("a session page opens with the project's device", { skip: isFirefox && "touch and mobile emulation are not on Firefox" }, async () => {
  const sessions = createBrowserSession(browser, { testIdAttribute: "data-testid", rootDir: dir, accounts: {}, loginPath: "/login", devices: { mobile: devices["Pixel 7"] } });
  const mobile = await sessions.open({ baseUrl, project: "mobile" });
  await mobile.goto("/width");
  assert.match((await mobile.engine.snapshot()).text, /^width 412 touch$/m);
  await mobile.close();
  const desktop = await sessions.open({ baseUrl, project: "desktop" });
  await desktop.goto("/width");
  assert.match((await desktop.engine.snapshot()).text, /^width 1280$/m);
  await desktop.close();
});
