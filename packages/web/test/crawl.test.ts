import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { answerWithin } from "@omniqa/browser";
import { isFirefox, launchBrowser } from "./helpers.ts";
import { DEFAULT_CRAWL_EXCLUDES } from "@omniqa/core";
import { collectFormsAndLinks, createFrontier, crawlSite, expectLogin, logIn, pageKey, signsIn, slug, type CrawlOptions } from "../src/crawl.ts";
import { linkedHostsOf } from "../src/hosts.ts";
import { createNetMap } from "../src/netmap.ts";

test("the frontier keeps to the origin, dedupes pages, excludes risky links and caps depth and pages", () => {
  const f = createFrontier({ baseUrl: "https://app.test", maxPages: 4, maxDepth: 2, exclude: [...DEFAULT_CRAWL_EXCLUDES, "/admin"] });
  assert.equal(f.add("https://app.test/", 0), true);
  assert.equal(f.add("https://other.test/x", 1), false);
  assert.equal(f.add("https://app.test/a#top", 1), true);
  assert.equal(f.add("https://app.test/a?x=1", 1), false);
  assert.equal(f.add("https://app.test/a/", 1), false);
  assert.equal(f.add("/items/1", 1), true);
  assert.equal(f.add("https://app.test/items/2", 1), false);
  assert.equal(f.add("https://app.test/deep", 3), false);
  for (const path of ["/logout", "/account/delete", "/pay/now", "/payments", "/admin/users"]) assert.equal(f.add(`https://app.test${path}`, 1), false, path);
  assert.equal(f.add("https://app.test/settings", 1, "Log out"), false);
  assert.equal(f.add("https://app.test/profile", 1, "Delete account"), false);
  assert.equal(f.add("mailto:x@y.z", 1), false);
  assert.equal(f.add("https://app.test/player", 1), true);
  assert.equal(f.add("https://app.test/more", 1), false, "page budget");
  assert.equal(f.seen, 4);
  assert.deepEqual([f.next(), f.next(), f.next(), f.next(), f.next()], [
    { url: "https://app.test/", depth: 0 },
    { url: "https://app.test/a", depth: 1 },
    { url: "https://app.test/items/1", depth: 1 },
    { url: "https://app.test/player", depth: 1 },
    undefined,
  ]);
  assert.equal(pageKey(new URL("https://app.test/post/12/edit/")), "/post/{n}/edit");
  assert.equal(pageKey(new URL("https://app.test/product/Ada-4b1e9c07a2d85f3e6c10")), "/product/{id}", "a name-hash slug is an id");
  assert.equal(pageKey(new URL("https://app.test/u/3f9a8b7c6d5e4f3a2b1c")), "/u/{id}", "a long hex segment is an id");
  assert.equal(pageKey(new URL("https://app.test/categories/new_arrivals")), "/categories/new_arrivals");
  assert.equal(slug("/"), "home");
  assert.equal(slug("/chips/history"), "chips__history");
  assert.equal(slug("/post/{n}"), "post__n");
  assert.equal(slug("/product/{id}"), "product__id");
});

test("the frontier always takes the base url, whatever the seeds before it used up; pages a caller listed are not capped by their siblings", () => {
  // Five seeds under one parent fill that parent's share: the base url, a sixth, is the page the walk is of.
  const seeds = [1, 2, 3, 4, 5].map((n) => `/settings/tab${n}`);
  const capped = createFrontier({ baseUrl: "https://app.test/settings/billing", maxPages: 6, maxDepth: 1, exclude: [], seeds });
  assert.equal(capped.add("https://app.test/settings/billing", 0), true);
  assert.deepEqual(capped.next(), { url: "https://app.test/settings/billing", depth: 0 });
  // The same when the seeds used up the page budget.
  const full = createFrontier({ baseUrl: "https://app.test/a", maxPages: 2, maxDepth: 1, exclude: [], seeds: ["/b", "/c"] });
  assert.equal(full.add("https://app.test/a", 0), true);
  // What the lists keep the crawl from stays out, base url or not.
  assert.equal(createFrontier({ baseUrl: "https://app.test/logout", maxPages: 5, maxDepth: 1, exclude: ["/logout"] }).add("https://app.test/logout", 0), false);
  // A sync's impacted pages are the caller's choice: seven under one parent are seven pages.
  const listed = createFrontier({ baseUrl: "https://app.test/settings/a", maxPages: 7, maxDepth: 1, exclude: [], seeds: ["b", "c", "d", "e", "f", "g"].map((x) => `/settings/${x}`), listed: true });
  assert.equal(listed.add("https://app.test/settings/a", 0), true);
  assert.equal(listed.seen, 7);
});

test("the frontier caps siblings under one parent and takes seeds right after the base url", () => {
  const f = createFrontier({ baseUrl: "https://app.test", maxPages: 20, maxDepth: 2, exclude: [], seeds: ["/chips", "/settings/"] });
  assert.equal(f.add("https://app.test/", 0), true);
  for (let i = 1; i <= 7; i++) assert.equal(f.add(`https://app.test/categories/cat${i}`, 1), i <= 5, `category ${i}`);
  assert.equal(f.add("https://app.test/categories", 1), true, "the parent itself is not a sibling");
  assert.deepEqual([f.next(), f.next(), f.next(), f.next()?.url], [
    { url: "https://app.test/", depth: 0 },
    { url: "https://app.test/chips", depth: 1 },
    { url: "https://app.test/settings", depth: 1 },
    "https://app.test/categories/cat1",
  ]);
});

const html = (title: string, body: string) => `<!doctype html><title>${title}</title><body>${body}</body>`;
let removeItems = false;
let aboutButton = false;
const requested: string[] = [];
/** Every request with its method and its whole address: what a walk asked for, query included. */
const asked: string[] = [];
/** What was posted, the sign-in aside: its path and its body. */
const posted: string[] = [];

function site(path: string, loggedIn: boolean, cookie = "none"): string | undefined {
  switch (path) {
    case "/seeded":
      return html(`Seeded ${cookie}`, '<a href="/" id="ls">storage: none</a><script>document.getElementById("ls").textContent = "storage: " + (localStorage.getItem("news") ?? "none")</script>');
    case "/":
      return html(loggedIn ? "Home (tester)" : "Home", `<nav><a href="/about">About</a>${removeItems ? "" : '<a href="/items/1">One</a><a href="/items/2">Two</a>'}<a href="/login">Log in</a><a href="/logout">Log out</a><a href="/account/delete">Delete account</a><a href="/pay/now">Pay</a><a href="https://example.org/x">Example</a><a href="/deep1">Deep</a><a href="/about#top">About again</a><a href="/about?x=1">About query</a><a href="/away">Away</a></nav>`);
    case "/about":
      return html("About", `<h1>About</h1><form action="/subscribe" method="post"><input type="hidden" name="method" value="put"><label>Email <input name="email" type="email"></label><select name="plan"><option>Free</option></select><button type="submit">Subscribe</button></form>${aboutButton ? "<button>New thing</button>" : ""}<script>console.error("boom")</script>`);
    case "/items/1":
    case "/items/2":
      return html("Item", '<p>An item</p><a href="/">Home</a><div><label>Note <input name="note"></label><button>Save</button></div>');
    case "/login":
      return html("Login", '<form method="post" action="/login"><input name="user" placeholder="Username"><input name="password" type="password" placeholder="Password"><button type="submit">Log in</button></form>');
    case "/deep1":
      return html("Deep 1", '<a href="/deep2">Deeper</a>');
    case "/deep2":
      // A form whose button is a picture alone: it is named by its label.
      return html("Deep 2", '<a href="/deep3">Deepest</a><form method="post" action="/flag"><label>Why <input name="why"></label><button aria-label="Flag this page"><svg width="10" height="10"></svg></button></form><form method="post" action="/star"><input name="n"><button><svg width="10" height="10"></svg></button></form>');
    case "/deep3":
      return html("Deep 3", "bottom");
    // A page nothing links to: two links with a query, a search box, a form that writes and one whose button signs out.
    case "/shelf":
      return html("Shelf", '<a href="/books?genre=poetry">Poetry</a><a href="/books?genre=crime&page=2">Crime</a><form action="/find"><label>Find <input name="q"></label><button>Find</button></form><form method="post" action="/subscribe"><input name="email"><button>Subscribe</button></form><form action="/session"><input name="next"><button>Log out</button></form>');
    case "/books":
      return html("Books", "<p>Books</p>");
    default:
      return undefined;
  }
}

let server: Server;
let elsewhere: Server;
let browser: BrowserLike;
let baseUrl: string;
let outDir: string;

before(async () => {
  elsewhere = createServer((_req, res) => res.end(html("Elsewhere", "<a href='/x'>X</a>")));
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  const elsewhereUrl = `http://127.0.0.1:${(elsewhere.address() as { port: number }).port}`;
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    requested.push(path);
    asked.push(`${req.method} ${req.url}`);
    if (path === "/away") {
      res.writeHead(302, { location: `${elsewhereUrl}/` });
      res.end();
      return;
    }
    if (req.method === "POST" && path === "/login") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        const ok = body.includes("user=tester") && body.includes("password=pw");
        if (!ok) {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(`${site("/login", false)}<p role="alert">2026-10-22T22:42:57Z</p><p role="alert">Wrong username or password</p>`);
          return;
        }
        res.writeHead(302, { location: "/", "set-cookie": "session=1; Path=/" });
        res.end();
      });
      return;
    }
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        posted.push(`${path} ${body}`);
        res.writeHead(200, { "content-type": "text/html" });
        res.end(html("Thanks", "<p>Thanks</p>"));
      });
      return;
    }
    const page = site(path, (req.headers.cookie ?? "").includes("session=1"), req.headers.cookie);
    res.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html" });
    res.end(page ?? html("Missing", "nothing here"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await launchBrowser();
  outDir = join(await mkdtemp(join(tmpdir(), "omniqa-crawl-")), "crawl");
});
after(async () => {
  await browser.close();
  server.close();
  elsewhere.close();
});

const options = () => ({ baseUrl, outDir, maxPages: 10, maxDepth: 2, exclude: DEFAULT_CRAWL_EXCLUDES, account: { name: "tester", fields: { username: "tester", password: "pw" }, loginPath: "/login" } });
const read = (name: string) => readFile(join(outDir, name), "utf8");

test("logIn reports whether the login held and the error the page shows otherwise; a password override replaces the account's", async () => {
  const page = await browser.newPage();
  try {
    assert.deepEqual(await logIn(page, baseUrl, "/login", { username: "tester", password: "nope" }), { ok: false, error: "Wrong username or password" });
    assert.deepEqual(await logIn(page, baseUrl, "/login", { username: "tester", password: "pw" }, { password: "nope" }), { ok: false, error: "Wrong username or password" });
    assert.deepEqual(await logIn(page, baseUrl, "/login", { username: "tester", password: "pw" }), { ok: true, error: "" });
  } finally {
    await page.close();
  }
});

/** A product that signs in without a password, four ways: a phone and a code on one page, a phone then a code on the next, a code typed a box a digit, and an email then a code behind a field the page starts with a country's code. */
function codeProduct(): { server: Server; posted: string[] } {
  const posted: string[] = [];
  const PHONE = "+15550100";
  const CODE = "4321";
  const page = (title: string, body: string): string => `<!doctype html><title>${title}</title>${body}`;
  const onePage = (alert = "") => page("Sign in", `<form action="/search"><input name="q" placeholder="Search"></form>${alert}<form method="post" action="/one"><label>Phone <input type="tel" name="phone"></label><label>Code <input name="code" autocomplete="one-time-code"></label><button>Sign in</button></form>`);
  const askPhone = page("Sign in", '<form method="post" action="/two"><input type="tel" name="phone" placeholder="Your phone"><button>Get the code</button></form>');
  const askCode = (phone: string, alert = "") => page("Enter the code", `${alert}<form method="post" action="/two/code"><input type="hidden" name="phone" value="${phone}"><input name="otp" inputmode="numeric"><button>Sign in</button></form>`);
  // A page of scripts: the phone field starts with the country's code and keeps it before whatever is typed after it (a whole
  // number typed over it gets the code twice), and the code is four boxes that send themselves when the last is filled.
  const boxes = page("Sign in", `<div id="app"><input id="phone" type="tel" value="+1 "><button id="next">Next</button></div><script>
    const app = document.getElementById("app");
    const phone = document.getElementById("phone");
    phone.addEventListener("input", () => { phone.value = "+1 " + (phone.value.startsWith("+1 ") ? phone.value.slice(3) : phone.value).replace(/[^0-9]/g, ""); });
    document.getElementById("next").addEventListener("click", ask);
    phone.addEventListener("keydown", (e) => { if (e.key === "Enter") ask(); });
    function ask() {
      const number = "+" + phone.value.replace(/[^0-9]/g, "");
      app.innerHTML = '<p id="said"></p>' + [0, 1, 2, 3].map(() => '<input maxlength="1" inputmode="numeric" class="box">').join("");
      const inputs = [...app.querySelectorAll(".box")];
      inputs.forEach((input, i) => input.addEventListener("input", async () => {
        if (i < 3) return inputs[i + 1].focus();
        const answer = await fetch("/boxes/verify", { method: "POST", body: JSON.stringify({ phone: number, code: inputs.map((x) => x.value).join("") }) });
        if (answer.ok) location.href = "/";
        else document.getElementById("said").outerHTML = '<p role="alert">Wrong code</p>';
      }));
    }
  </script>`);
  const askEmail = page("Sign in", '<form method="post" action="/email"><input type="email" name="email"><button>Continue</button></form>');
  // A sign-in that goes on to something that is no code: two fields of a profile.
  const askOdd = page("Sign in", '<form method="post" action="/odd"><input type="tel" name="phone"><button>Continue</button></form>');
  const server = createServer((req, res) => {
    const member = /(^|; )member=1/.test(req.headers.cookie ?? "");
    const send = (status: number, body: string, headers: Record<string, string> = {}) => res.writeHead(status, { "content-type": "text/html", ...headers }).end(body);
    const signedIn = { location: "/", "set-cookie": "member=1; Path=/" };
    const url = (req.url ?? "").split("?")[0];
    if (req.method !== "POST") {
      if (url === "/one") return send(200, onePage());
      if (url === "/two") return send(200, askPhone);
      if (url === "/boxes") return send(200, boxes);
      if (url === "/email") return send(200, askEmail);
      if (url === "/odd") return send(200, askOdd);
      return send(200, page("Shop", member ? "<p>Signed in</p>" : '<a href="/one">Sign in</a>'));
    }
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      posted.push(url ?? "");
      const sent = url === "/boxes/verify" ? new URLSearchParams(JSON.parse(body) as Record<string, string>) : new URLSearchParams(body);
      const right = sent.get("phone") === PHONE && (sent.get("code") ?? sent.get("otp")) === CODE;
      if (url === "/one") return right ? send(302, "", signedIn) : send(200, onePage('<p role="alert">Wrong phone or code</p>'));
      if (url === "/two") return send(200, askCode(sent.get("phone") ?? ""));
      if (url === "/two/code") return right ? send(302, "", signedIn) : send(200, askCode(sent.get("phone") ?? "", '<p role="alert">Wrong code</p>'));
      if (url === "/boxes/verify") return right ? send(200, "{}", { "set-cookie": "member=1; Path=/" }) : send(401, "{}");
      // The email alone is asked for a code too.
      if (url === "/email") return send(200, page("Enter the code", '<form method="post" action="/email/code"><input name="code"><button>Sign in</button></form>'));
      if (url === "/email/code") return sent.get("code") === CODE ? send(302, "", signedIn) : send(200, page("Enter the code", '<p role="alert">Wrong code</p><form method="post" action="/email/code"><input name="code"><button>Sign in</button></form>'));
      if (url === "/odd") return send(200, page("Your profile", '<form method="post" action="/odd/profile"><input name="first" placeholder="First name"><input name="last" placeholder="Last name"><button>Save</button></form>'));
      return send(404, "");
    });
  });
  return { server, posted };
}

test("logIn signs in without a password, with what the account holds: its phone or its email, then its one-time code, on one page, on the next, or a box a digit behind a field that starts with the country's code; a wrong code is the failure a wrong password is", async (t) => {
  const { server: product, posted } = codeProduct();
  t.after(() => {
    product.closeAllConnections();
    product.close();
  });
  await new Promise<void>((resolve) => product.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(product.address() as { port: number }).port}`;
  const phone = { phone: "+15550100", code: "4321" };
  /** A sign-in in a context of its own, and whether the product then knows its visitor. */
  const signIn = async (path: string, fields: Record<string, string>, o: { password?: string } = {}) => {
    const page = await browser.newPage();
    try {
      const result = await logIn(page, url, path, fields, o);
      await page.goto(`${url}/`);
      return [result, (await page.locator("p").allInnerTexts()).join("")];
    } finally {
      await page.close();
    }
  };
  for (const path of ["/one", "/two", "/boxes"]) {
    assert.deepEqual(await signIn(path, phone), [{ ok: true, error: "" }, "Signed in"], path);
    // The password option of a wrongPassword step is a wrong code here: one of the code's own shape, which a box a digit takes.
    assert.deepEqual(await signIn(path, phone, { password: "wrong-password" }), [{ ok: false, error: path === "/one" ? "Wrong phone or code" : "Wrong code" }, ""], path);
  }
  assert.deepEqual(await signIn("/email", { email: "member@example.test", code: "4321" }), [{ ok: true, error: "" }, "Signed in"]);
  // What a test's or a session's logIn says of it: the page's own words, with no password field to speak of.
  const said = await browser.newPage();
  try {
    await assert.rejects(expectLogin(said, url, "/two", phone, "caller", { password: "wrong-password" }), /^Error: could not log in as caller: Wrong code$/);
    assert.equal(await expectLogin(said, url, "/two", phone, "caller", { password: "wrong-password", expect: "failure" }), "Wrong code");
    assert.equal(await expectLogin(said, url, "/two", phone, "caller"), "");
  } finally {
    await said.close();
  }
  // (On /one a search box comes before the form: the phone went into the field of its kind, not the first of the page.)
  // The code goes into a field that asks for one, or into the only field there is: a page that goes on to something else (two fields of a profile) gets nothing typed and nothing sent.
  assert.deepEqual(await signIn("/odd", phone), [{ ok: false, error: "no field for the one-time code after who signs in was sent" }, ""]);
  assert.ok(!posted.includes("/odd/profile"), posted.join(", "));
  // The crawl walks as such an account as it does as one with a password.
  const walker = await browser.newPage();
  try {
    const walked = await crawlSite(walker, { baseUrl: url, outDir: join(await mkdtemp(join(tmpdir(), "omniqa-crawl-code-")), "crawl"), maxPages: 2, maxDepth: 1, exclude: DEFAULT_CRAWL_EXCLUDES, account: { name: "caller", fields: phone, loginPath: "/two" } });
    assert.deepEqual([walked.as, walked.unreachable], ["caller", undefined]);
  } finally {
    await walker.close();
  }
  // An account with nobody to sign in as, or nothing to prove it with, is none a sign-in can be made with: said before any page is opened.
  await assert.rejects(signIn("/one", { phone: "+15550100" }), /^Error: the account has no password and no one-time code \(code\) to sign in with$/);
  await assert.rejects(signIn("/one", { code: "4321" }), /^Error: the account has no email, username, login, user or phone to sign in as$/);
});

test("signsIn says whether a sign-in can be made with an account: somebody to sign in as, and a password or a one-time code to prove it", () => {
  assert.deepEqual([{ email: "e", password: "p" }, { phone: "+1", password: "p" }, { phone: "+1", code: "1" }, { email: "e", code: "1" }, { username: "u", password: "p" }].map(signsIn), [true, true, true, true, true]);
  assert.deepEqual([{ email: "e" }, { phone: "+1" }, { password: "p" }, { code: "1" }, {}].map(signsIn), [false, false, false, false, false]);
});

test("a product that sends a wrong password back to its start page reads as signed in, its password field being gone; where the product's owner names what a signed-in visitor alone sees, a page or a text, a sign-in that does not show it is none", async (t) => {
  const form = '<!doctype html><title>Sign in</title><form method="post" action="/login"><input name="username"><input type="password" name="password"><button>Sign in</button></form>';
  const product = createServer((req, res) => {
    const member = /(^|; )member=1/.test(req.headers.cookie ?? "");
    const send = (status: number, body: string, headers: Record<string, string> = {}) => res.writeHead(status, { "content-type": "text/html", ...headers }).end(body);
    if (req.url === "/login" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      // A wrong password says nothing: the visitor is back on the start page, a guest as before.
      return void req.on("end", () => send(302, "", { location: "/", ...(new URLSearchParams(body).get("password") === "pw" ? { "set-cookie": "member=1; Path=/" } : {}) }));
    }
    if (req.url === "/login") return send(200, form);
    if (req.url === "/account") return member ? send(200, "<!doctype html><title>Account</title>") : send(302, "", { location: "/login" });
    return send(200, `<!doctype html><title>Shop</title>${member ? '<a href="/logout">Sign out</a>' : '<a href="/login">Sign in</a>'}`);
  });
  t.after(() => {
    product.closeAllConnections();
    product.close();
  });
  await new Promise<void>((resolve) => product.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(product.address() as { port: number }).port}`;
  /** A sign-in in a context of its own: who signed in before is nobody here. */
  const signIn = async (password: string, signedIn?: string) => {
    const page = await browser.newPage();
    try {
      return [await logIn(page, url, "/login", { username: "tester", password }, signedIn === undefined ? {} : { signedIn }), new URL(page.url()).pathname];
    } finally {
      await page.close();
    }
  };
  // Nothing named: the password field is gone, and that is all there is to go by.
  assert.deepEqual(await signIn("nope"), [{ ok: true, error: "" }, "/"]);
  for (const sign of ["/account", "Sign out"]) {
    assert.deepEqual(await signIn("nope", sign), [{ ok: false, error: `no sign of a signed-in visitor after the sign-in: ${JSON.stringify(sign)} is not there (crawl.signed_in in product.yaml names it)` }, "/"], sign);
    // The member is let in, and the look for the sign opens nothing: the page is where the sign-in left it.
    assert.deepEqual(await signIn("pw", sign), [{ ok: true, error: "" }, "/"], sign);
  }
});

test("the crawler seeds the environment's cookies and localStorage on its context before the first page", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "omniqa-crawl-seed-")), "crawl");
  const page = await browser.newPage();
  try {
    await crawlSite(page, { baseUrl, outDir: dir, maxPages: 2, maxDepth: 1, exclude: DEFAULT_CRAWL_EXCLUDES, seeds: ["/seeded"], seed: { cookies: [{ name: "banner", value: "hidden" }], localStorage: [{ key: "news", value: "off" }] } });
  } finally {
    await page.close();
  }
  const text = await readFile(join(dir, "seeded.md"), "utf8");
  assert.match(text, /- title: Seeded banner=hidden/);
  assert.match(text, /\| link \| storage: off/);
});

test("crawlSite logs in, walks same-origin links breadth-first and writes one inventory per page", async () => {
  const page = await browser.newPage();
  const result = await crawlSite(page, options());
  await page.close();
  assert.equal(result.as, "tester");
  assert.ok(result.pages >= 6 && result.pages <= 10, `${result.pages} pages`);
  const index = await read("index.md");
  assert.match(index, /as tester/);
  for (const route of ["/", "/about", "/items/{n}", "/login", "/deep1", "/deep2"]) assert.match(index, new RegExp(`\\n- \`${route.replace(/[{}]/g, "\\$&")}\` — `), route);
  // A button is named by what it says, or by its label where it is a picture alone; one that says nothing is `submit`.
  assert.match(await read("deep2.md"), /\n### Forms\n\n- form 1 \(POST \/flag\): fields: text "Why" \(name=why\); submit: Flag this page\n- form 2 \(POST \/star\): fields: text "" \(name=n\); submit: submit\n/);
  const home = await read("home.md");
  assert.match(home, /^# \/ — Home \(tester\)\n/);
  assert.match(home, /\n- title: Home \(tester\)\n- depth: 0\n- status: 200\n/);
  assert.match(home, /\n### Elements\n\ne\d+ \| link \| About\n/);
  assert.doesNotMatch(home, /^## /m, "a page is one chunk: its parts are H3");
  const about = await read("about.md");
  assert.match(about, /\n### Forms\n\n- form 1 \(POST \/subscribe\): fields: email "Email" \(name=email\), select "" \(name=plan\); submit: Subscribe\n/);
  assert.match(about, /\n### Links\n\n- same-origin: none\n- outbound: none\n/);
  assert.match(about, /\n### Console errors\n\n- boom\n/);
  assert.match(home, /\n- outbound: example\.org\n/);
  assert.match(home, /\n- `\/items\/1` "One"\n/);
  assert.match(await read("items__n.md"), /\n### Forms\n\n- form 1 \(no form element\): fields: text "Note" \(name=note\); submit: Save\n/, "inputs outside any <form> are one form, as React apps render them");
  for (const missing of ["deep3.md", "logout.md", "account__delete.md", "pay__now.md", "away.md"]) assert.ok(!existsSync(join(outDir, missing)), missing);
  assert.ok(requested.includes("/away"), "the redirecting link is opened, then skipped once it leaves the origin");
  assert.doesNotMatch(index, /\/away/);
  for (const path of ["/logout", "/account/delete", "/pay/now", "/deep3"]) assert.ok(!requested.includes(path), `${path} must never be requested`);
  assert.ok(requested.includes("/login"));
  assert.deepEqual(result.added.length, result.pages);
  assert.deepEqual(result.removed, []);
});

/** A walk of the shelf and what it leads to, as a guest unless an account is given: how many pages it inventoried, every address it asked for, what it posted, what it said and its index. */
async function walkShelf(o: Pick<CrawlOptions, "account"> = {}): Promise<{ pages: number; asked: string[]; posted: string[]; said: string[]; index: string }> {
  const page = await browser.newPage();
  asked.length = 0;
  posted.length = 0;
  const said: string[] = [];
  const out = join(await mkdtemp(join(tmpdir(), "omniqa-crawl-shelf-")), "crawl");
  const result = await crawlSite(page, { baseUrl: `${baseUrl}/shelf`, outDir: out, maxPages: 10, maxDepth: 1, exclude: DEFAULT_CRAWL_EXCLUDES, log: (line) => said.push(line), ...o });
  await page.close();
  return { pages: result.pages, asked: asked.filter((line) => !line.endsWith("/favicon.ico")), posted: [...posted], said, index: await readFile(join(out, "index.md"), "utf8") };
}

test("a walk follows links and sends no form: a link is opened without its query, a form is neither followed nor sent, and the crawl's index says so", async () => {
  const walk = await walkShelf();
  assert.deepEqual([walk.pages, walk.asked, walk.posted], [2, ["GET /shelf", "GET /books"], []]);
  assert.match(walk.index, /2 pages, depth up to 1, budget 10\. Read-only: links followed, nothing clicked or submitted\./);
});

test("inputs in no form element are the forms their buttons make: the inputs up to a button are that button's, a button before any input is nobody's", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<button>Menu</button><label>Search <input type="search" name="q"></label><button>Search</button><label>Name <input name="name"></label><label>Email <input type="email" name="email"></label><button>Send</button><button>Delete account</button>');
    assert.deepEqual((await page.evaluate(collectFormsAndLinks)).forms, ['form 1 (no form element): fields: search "Search" (name=q); submit: Search', 'form 2 (no form element): fields: text "Name" (name=name), email "Email" (name=email); submit: Send']);
  } finally {
    await page.close();
  }
});

/** Every file of the crawl folder with what it holds. */
const snapshot = async (): Promise<Record<string, string>> => Object.fromEntries(await Promise.all((await readdir(outDir)).toSorted().map(async (name) => [name, await read(name)] as const)));

test("a walk whose account has a password and does not sign in is not made: a guest's walk into the account's folder would remove the pages only the account saw", async () => {
  const before = await snapshot();
  assert.match(before["home.md"] ?? "", /^# \/ — Home \(tester\)\n/, "the folder holds what tester's last walk saw");
  const page = await browser.newPage();
  try {
    const logged: string[] = [];
    const result = await crawlSite(page, { ...options(), account: { name: "tester", fields: { username: "tester", password: "nope" }, loginPath: "/login" }, log: (line) => logged.push(line) });
    assert.deepEqual([result.unreachable, result.cause], ["could not sign in as tester (Wrong username or password)", "sign-in"]);
    assert.deepEqual([result.pages, result.as, result.added, result.removed, result.changed], [0, "guest", [], [], []]);
    assert.deepEqual(await snapshot(), before, "nothing written, nothing removed");
    assert.deepEqual(logged, ["could not sign in as tester (Wrong username or password): this walk is not made, and what an earlier one wrote stays"]);
  } finally {
    await page.close();
  }
});

test("an account with nothing to prove who it is, neither a password nor a one-time code (a product that sends a link to a mailbox), is walked as a guest, as before", async () => {
  const fallen = await walkShelf({ account: { name: "caller", fields: { phone: "+15550100" }, loginPath: "/login" } });
  assert.ok(fallen.said.includes("caller has no password or one-time code (code), and an email, user name or phone, to sign in with; crawling as a guest"), fallen.said.join("\n"));
  assert.equal(fallen.pages, 2);
});

test("a crawl file keeps nothing a page only showed its visitor: no field's value, and no value of a query in the page's address, in a form's action or in a console line", async () => {
  // A page that shows a key in a field, was reached with a session in its address, posts to an invite link and logs a url with a key.
  const showing = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/" && !u.searchParams.has("session")) return void res.writeHead(302, { location: "/?session=s3ss10n-id&tab=keys" }).end();
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html("Keys", `<label>Key <input readonly value="sk_live_abc123"></label><form method="post" action="/join?invite=tok3n-123#top"><label>Name <input name="n"></label><button>Join</button></form><script>console.error("could not load https://cdn.test/a.js?key=k3y-456&v=2 (blocked)")</script>`));
  });
  await new Promise<void>((resolve) => showing.listen(0, "127.0.0.1", resolve));
  const own = await mkdtemp(join(tmpdir(), "omniqa-crawl-shown-"));
  const page = await browser.newPage();
  try {
    const { account: _noLogin, ...guest } = options();
    const origin = `http://127.0.0.1:${(showing.address() as { port: number }).port}`;
    const result = await crawlSite(page, { ...guest, baseUrl: origin, outDir: own });
    assert.equal(result.pages, 1, JSON.stringify(result));
    const text = (await Promise.all((await readdir(own)).map((name) => readFile(join(own, name), "utf8")))).join("\n");
    assert.doesNotMatch(text, /sk_live_abc123|s3ss10n-id|tok3n-123|k3y-456/, text);
    assert.ok(text.includes(`\n- url: ${origin}/?session=…&tab=…\n`), text);
    assert.match(text, /\ne\d+ \| textbox \| Key\n/, "the field, without what it holds");
    assert.match(text, /\n- form 1 \(POST \/join\?invite=…\): /);
    assert.match(text, /\n- could not load https:\/\/cdn\.test\/a\.js\?key=…&v=… \(blocked\)\n/);
  } finally {
    await page.close();
    showing.close();
  }
});

test("a walk that a page cuts short writes nothing: a page that stops answering after it loaded, or that never finishes loading on a tab that answers nothing more, ends the walk by its name, and the earlier crawl is as it was, the pages before that one too", async () => {
  let version = 1;
  // A word, not a number: the crawl's diff reads past digits (a counter, a price).
  const label = () => (version === 1 ? "Buy" : "Order");
  // "after": busy from its load event on; "before": a script that never lets it finish loading.
  let busy: "no" | "after" | "before" = "no";
  const stuck = { after: `<script>addEventListener("load", () => setTimeout(() => { const end = Date.now() + 20000; while (Date.now() < end); }, 0));</script>`, before: `<script>const end = Date.now() + 20000; while (Date.now() < end);</script>` };
  const shop = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(path === "/" ? html(`Home ${version}`, `<a href="/a">A</a><a href="/b">B</a><a href="/c">C</a><button>${label()}</button>`) : html(`${path.slice(1).toUpperCase()} ${version}`, `<button>${label()}</button>${path === "/b" && busy !== "no" ? stuck[busy] : ""}`));
  });
  await new Promise<void>((resolve) => shop.listen(0, "127.0.0.1", resolve));
  const own = await mkdtemp(join(tmpdir(), "omniqa-crawl-cut-"));
  const files = async () => Object.fromEntries(await Promise.all((await readdir(own)).toSorted().map(async (name) => [name, await readFile(join(own, name), "utf8")])));
  const { account: _noLogin, ...guest } = options();
  const walk = async () => {
    const page = await browser.newPage();
    try {
      return await crawlSite(page, { ...guest, baseUrl: `http://127.0.0.1:${(shop.address() as { port: number }).port}`, outDir: own, pageTimeout: 1_500 });
    } finally {
      await page.close();
    }
  };
  try {
    assert.equal((await walk()).pages, 4);
    const first = await files();
    assert.match(first["a.md"] as string, /^# \/a — A 1\n/);
    // Everything changed, and the third page of the walk stops answering.
    version = 2;
    // Three seconds: on a busy machine an ordinary command takes a while too.
    answerWithin(3_000);
    for (busy of ["after", "before"] as const) {
      await assert.rejects(walk(), busy === "after" ? /^Error: \/b stopped answering \(.*no answer within 3000 ms/ : /^Error: \/b stopped answering \(Timeout 1500ms exceeded/);
      assert.deepEqual(await files(), first, `busy ${busy} its load: no page of the walk that was cut short is written, not the ones it had read either`);
    }
    busy = "no";
    answerWithin(0);
    const whole = await walk();
    assert.deepEqual([whole.pages, whole.changed.toSorted()], [4, ["/", "/a", "/b", "/c"]], "the next whole walk says every change");
  } finally {
    answerWithin(0);
    shop.close();
  }
});

test("a start page that answers an error is no site to walk: a 502, a 404 or a 401 is reported like a page that did not load, and nothing is written", async () => {
  let status = 502;
  const failing = createServer((_req, res) => res.writeHead(status, { "content-type": "text/html" }).end(html("Bad gateway", "<a href='/more'>More</a>")));
  await new Promise<void>((resolve) => failing.listen(0, "127.0.0.1", resolve));
  const failingUrl = `http://127.0.0.1:${(failing.address() as { port: number }).port}`;
  const { account: _noLogin, ...guest } = options();
  try {
    for (status of [502, 404, 401]) {
      const before = await snapshot();
      const page = await browser.newPage();
      try {
        const logged: string[] = [];
        const result = await crawlSite(page, { ...guest, baseUrl: failingUrl, log: (line) => logged.push(line) });
        assert.deepEqual([result.unreachable, result.cause, result.status, result.pages], [`its start page answered HTTP ${status}`, "status", status, 0]);
        assert.deepEqual(await snapshot(), before, `nothing written, nothing removed (${status})`);
        assert.deepEqual(logged, [`${failingUrl} did not load: its start page answered HTTP ${status}`]);
      } finally {
        await page.close();
      }
    }
  } finally {
    failing.close();
  }
});

test("a walk that would open no page is not made either: a start page that sends its visitor to another site, or one the crawl may not open, keeps the earlier crawl as a site that is down does; the look before (probe) says the same", async () => {
  const provider = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(html("Sign in to go on", "<form><input name='email'></form>")));
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const elsewhereUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  // An access gateway, or an identity provider: every page of the site sends a guest there.
  const gated = createServer((req, res) => {
    if (req.url === "/public") return void res.writeHead(200, { "content-type": "text/html" }).end(html("Public", "<p>Words</p>"));
    if (req.url === "/missing" || req.url === "/broken") return void res.writeHead(req.url === "/missing" ? 404 : 502, { "content-type": "text/html" }).end(html("Error", ""));
    res.writeHead(302, { location: `${elsewhereUrl}/login?to=shop&token=s3cret` }).end();
  });
  await new Promise<void>((resolve) => gated.listen(0, "127.0.0.1", resolve));
  const gatedUrl = `http://127.0.0.1:${(gated.address() as { port: number }).port}`;
  const { account: _noLogin, ...guest } = options();
  const walk = async (over: Record<string, unknown>) => {
    const page = await browser.newPage();
    try {
      const logged: string[] = [];
      const result = await crawlSite(page, { ...guest, log: (line) => logged.push(line), ...over });
      return { result, logged };
    } finally {
      await page.close();
    }
  };
  try {
    const earlier = await snapshot();
    assert.ok(Object.keys(earlier).length > 3, "the folder holds an earlier crawl");
    for (const probe of [false, true]) {
      const sent = await walk({ baseUrl: gatedUrl, probe });
      assert.deepEqual([sent.result.unreachable, sent.result.cause, sent.result.pages, sent.result.removed], [`its start page sends a visitor to ${elsewhereUrl}`, "elsewhere", 0, []], `the site it leads to, not the address with what that carries (probe ${probe})`);
      // An address the environment's own lists keep the crawl from (a deny entry that matches the host, an exclude that matches the path).
      const denied = await walk({ deny: ["127.0.0.1"], probe });
      assert.deepEqual([denied.result.unreachable, denied.result.cause, denied.result.pages, denied.result.removed], ["crawl.exclude or the environment's deny list keeps the crawl from its start page", "excluded", 0, []], `probe ${probe}`);
      assert.deepEqual(await snapshot(), earlier, `nothing written, nothing removed (probe ${probe})`);
    }
    // A page the product lists for the crawl that does not load, or answers an error, is no page that makes a walk: with
    // nothing else opened, the earlier crawl stays, and the look before says the same.
    for (const seed of ["/missing", "/broken"]) {
      for (const probe of [false, true]) {
        const lost = await walk({ baseUrl: gatedUrl, seeds: [seed], probe });
        assert.deepEqual([lost.result.unreachable, lost.result.cause, lost.result.pages, lost.result.removed], [`its start page sends a visitor to ${elsewhereUrl}`, "elsewhere", 0, []], `${seed}, probe ${probe}`);
      }
    }
    assert.deepEqual(await snapshot(), earlier, "nothing written, nothing removed");
    // A start page that sends a guest away and a page the product lists for the crawl (crawl.seeds): that page is a walk.
    const scratch = join(await mkdtemp(join(tmpdir(), "omniqa-crawl-gated-")), "crawl");
    const seeded = await walk({ baseUrl: gatedUrl, outDir: scratch, seeds: ["/public"] });
    assert.deepEqual([seeded.result.unreachable, seeded.result.pages], [undefined, 1]);
    assert.equal((await walk({ baseUrl: gatedUrl, outDir: scratch, seeds: ["/public"], probe: true })).result.unreachable, undefined, "and the look before finds it");
  } finally {
    provider.close();
    gated.close();
  }
});

test("a walk of pages the caller listed (a sync's impacted pages) takes an error of the first one as that page's own: the others are walked, and only a first page that does not load at all means there is no site", async () => {
  let broken = false;
  const listedSite = createServer((req, res) => {
    if (broken) return void res.writeHead(502, { "content-type": "text/html" }).end(html("502 Bad Gateway", ""));
    const gone = req.url === "/orders/17";
    res.writeHead(gone ? 404 : 200, { "content-type": "text/html" }).end(html(gone ? "Not found" : `Page ${req.url}`, "<p>Words</p>"));
  });
  await new Promise<void>((resolve) => listedSite.listen(0, "127.0.0.1", resolve));
  const listedUrl = `http://127.0.0.1:${(listedSite.address() as { port: number }).port}`;
  const dead = createServer((req) => req.socket.destroy());
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
  const { account: _noLogin, ...guest } = options();
  const walk = async (first: string, over: Record<string, unknown>) => {
    const scratch = join(await mkdtemp(join(tmpdir(), "omniqa-crawl-listed-")), "crawl");
    const page = await browser.newPage();
    try {
      const result = await crawlSite(page, { ...guest, baseUrl: first, outDir: scratch, maxPages: 3, maxDepth: 1, seeds: ["/pricing", "/help"], ...over });
      return { result, files: (await readdir(scratch).catch(() => [])).filter((name) => !["index.md", "changed-pages.md"].includes(name)).toSorted(), scratch };
    } finally {
      await page.close();
    }
  };
  try {
    // The first of a sync's impacted pages is one a deploy removed: the two others are still walked, and the page is written as what it now answers.
    const listed = await walk(`${listedUrl}/orders/17`, { listed: true });
    assert.deepEqual([listed.result.unreachable, listed.result.pages, listed.files], [undefined, 3, ["help.md", "orders__n.md", "pricing.md"]]);
    assert.match(await readFile(join(listed.scratch, "orders__n.md"), "utf8"), /\n- status: 404\n/);
    // The same address as a site's start page is no site to walk.
    const start = await walk(`${listedUrl}/orders/17`, {});
    assert.deepEqual([start.result.unreachable, start.result.pages, start.files], ["its start page answered HTTP 404", 0, []]);
    // A first page that does not load at all: nothing answers there, listed or not.
    const none = await walk(`http://127.0.0.1:${(dead.address() as { port: number }).port}/orders/17`, { listed: true });
    assert.match(none.result.unreachable ?? "", new RegExp(`^${isFirefox ? "NS_ERROR_" : "net::ERR_"}[A-Z_]+ at `));
    assert.deepEqual([none.result.pages, none.files], [0, []]);
    // The same with more pages under one parent than a walk follows by itself: the first of them is still the one asked first.
    const many = await walk(`http://127.0.0.1:${(dead.address() as { port: number }).port}/settings/a`, { listed: true, maxPages: 6, seeds: ["b", "c", "d", "e", "f"].map((x) => `/settings/${x}`) });
    assert.deepEqual([many.result.cause, many.result.pages, many.files], ["no-answer", 0, []]);
    // A 5xx is the product failing (a deploy still rolling out), not what the page answers: nothing is written over the earlier pages.
    broken = true;
    const rolling = await walk(`${listedUrl}/pricing`, { listed: true, seeds: ["/help"] });
    assert.deepEqual([rolling.result.unreachable, rolling.result.cause, rolling.result.status, rolling.result.pages, rolling.files], ["the first of its pages answered HTTP 502", "status", 502, 0, []]);
    broken = false;
  } finally {
    listedSite.close();
    dead.close();
  }
});

test("a walk that only looks (probe) signs in, opens the start page and writes nothing: what the knowledge build asks before it rewrites anything", async () => {
  const scratch = join(await mkdtemp(join(tmpdir(), "omniqa-crawl-probe-")), "crawl");
  const probe = async (over: Record<string, unknown>) => {
    const page = await browser.newPage();
    try {
      requested.length = 0;
      return await crawlSite(page, { ...options(), outDir: scratch, probe: true, ...over });
    } finally {
      await page.close();
    }
  };
  const fine = await probe({});
  assert.deepEqual([fine.unreachable, fine.as, fine.pages], [undefined, "tester", 0]);
  assert.deepEqual(requested.filter((path) => !["/login", "/", "/favicon.ico"].includes(path)), [], "no page beyond the sign-in and the start page is asked for");
  assert.deepEqual(await readdir(scratch).catch(() => []), [], "and nothing is written");
  assert.equal((await probe({ account: { name: "tester", fields: { username: "tester", password: "nope" }, loginPath: "/login" } })).unreachable, "could not sign in as tester (Wrong username or password)");
  assert.deepEqual(await readdir(scratch).catch(() => []), []);
});

/** A request as the capture reads one: what it asks for, and no answer. */
const fakeRequest = (url: string) => ({ url: () => url, method: () => "POST", resourceType: () => "fetch", headers: () => ({}), allHeaders: async () => ({}), timing: () => ({ startTime: 0, responseEnd: 0 }), sizes: async () => ({ requestBodySize: 0, responseBodySize: 0 }), response: async () => null, failure: () => null });

test("what a page asks for is recorded as the page's it was asked on, whenever its answer comes", async () => {
  const handlers = new Map<string, (payload: unknown) => void>();
  const page = { on: (event: string, handler: (payload: unknown) => void) => void handlers.set(event, handler), off: () => undefined } as unknown as PageLike;
  const capture = createNetMap("http://shop.test");
  capture.attach(page);
  capture.setPage("/contact");
  const slow = fakeRequest("http://shop.test/api/messages");
  handlers.get("request")?.(slow);
  // The walk is on another page by the time the answer comes.
  capture.setPage("/about");
  const next = fakeRequest("http://shop.test/api/about");
  handlers.get("request")?.(next);
  handlers.get("requestfinished")?.(slow);
  handlers.get("requestfinished")?.(next);
  await capture.settle();
  assert.deepEqual(capture.entries.map((entry) => [entry.request.pattern, entry.pageref]), [["/api/messages", "/contact"], ["/api/about", "/about"]]);
});

test("a re-crawl diffs against the previous run and drops pages that disappeared", async () => {
  removeItems = true;
  aboutButton = true;
  const page = await browser.newPage();
  const result = await crawlSite(page, options());
  await page.close();
  assert.deepEqual(result.removed, ["/items/{n}"]);
  assert.deepEqual(result.changed, ["/", "/about"], "home lost its item links too");
  assert.deepEqual(result.added, []);
  const diff = await read("changed-pages.md");
  assert.match(diff, /\n## Added\n\n- none\n/);
  assert.match(diff, /\n## Removed\n\n- `\/items\/\{n\}`\n/);
  assert.match(diff, /\n- `\/about`: \d+ → \d+ elements\n  \+ e\d+ \| button \| New thing\n/);
  assert.ok(!existsSync(join(outDir, "items__n.md")));
});

test("the frontier refuses urls and link texts matching the environment's deny list", () => {
  const f = createFrontier({ baseUrl: "https://app.test", maxPages: 10, maxDepth: 2, exclude: [], deny: ["/billing", "danger"] });
  assert.equal(f.add("/billing/history", 1), false);
  assert.equal(f.add("/zone", 1, "Danger zone"), false);
  assert.equal(f.add("/safe", 1, "Safe"), true);
});

test("a base url that does not load is reported, not crawled: no page is written and the previous crawl stays", async () => {
  const dead = createServer((req) => req.socket.destroy());
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
  const deadUrl = `http://127.0.0.1:${(dead.address() as { port: number }).port}`;
  const page = await browser.newPage();
  try {
    const before = (await readdir(outDir)).toSorted();
    const logged: string[] = [];
    const { account: _noLogin, ...guest } = options();
    const result = await crawlSite(page, { ...guest, baseUrl: deadUrl, log: (l) => logged.push(l) });
    // Chrome's net::ERR_* name, Firefox's NS_ERROR_* one.
    assert.match(result.unreachable ?? "", new RegExp(`^${isFirefox ? "NS_ERROR_" : "net::ERR_"}[A-Z_]+ at ${deadUrl.replace(/\./g, "\\.")}/$`));
    assert.deepEqual([result.cause, result.pages, result.added, result.removed, result.changed], ["no-answer", 0, [], [], []]);
    assert.deepEqual((await readdir(outDir)).toSorted(), before, "nothing written, nothing removed");
    assert.match(await read("home.md"), /\n- status: 200\n/, "the previous crawl's home page is kept");
    assert.deepEqual(logged, [`${deadUrl} did not load: ${result.unreachable}`]);
  } finally {
    await page.close();
    dead.close();
  }
});

test("a walk reads a page's frames of another site and acts in none: their elements and forms are in the page's file, a frame inside one too, and no form there is sent, no link there followed", async (t) => {
  let port = 0;
  const asked: string[] = [];
  const site = createServer((request, response) => {
    asked.push(`${request.method} ${request.headers.host?.split(":")[0]} ${request.url}`);
    const html = (body: string): void => void response.writeHead(200, { "content-type": "text/html" }).end(body);
    // The page is on 127.0.0.1, its frame on localhost (the payment provider's), and the frame inside that one on 127.0.0.1 again.
    if (request.url === "/pay") return html(`<form method="post" action="/charge"><label>Card number <input name="card"></label><button>Pay now</button></form><a href="https://bank.test/terms">Terms</a><a href="http://127.0.0.1:${port}/secret">Back to the shop</a><iframe src="http://127.0.0.1:${port}/inner"></iframe>`);
    if (request.url === "/inner") return html("<button>Confirm</button>");
    html(`<title>Checkout</title><h1>Checkout</h1><iframe src="http://localhost:${port}/pay" style="width:600px;height:400px"></iframe>`);
  });
  await new Promise<void>((resolve) => void site.listen(0, "127.0.0.1", resolve));
  t.after(() => void site.close());
  port = (site.address() as { port: number }).port;
  const page = await browser.newPage();
  t.after(() => page.close());
  const out = await mkdtemp(join(tmpdir(), "omniqa-crawl-frames-"));
  const result = await crawlSite(page, { baseUrl: `http://127.0.0.1:${port}`, outDir: out, maxPages: 3, maxDepth: 1, exclude: DEFAULT_CRAWL_EXCLUDES });
  assert.equal(result.pages, 1, "the link in the frame led the walk nowhere");
  const file = await readFile(join(out, "home.md"), "utf8");
  const part = (heading: string): string => new RegExp(`^### ${heading}\\n\\n([\\s\\S]*?)\\n(?=\\n### |$)`, "m").exec(file)?.[1] ?? "";
  assert.deepEqual(part("Elements").split("\n").map((line) => line.replace(/^e\d+ \| /, "")), ["textbox | Card number", "button | Pay now", "link | Terms", "link | Back to the shop", "button | Confirm"]);
  assert.equal(part("Forms"), "- none", "the frame's form is none of the page's own");
  assert.equal(part("Frames"), `- http://localhost:${port}: form 1 (POST /charge): fields: text "Card number" (name=card); submit: Pay now`);
  assert.match(part("Links"), /^- outbound: bank\.test$/m);
  assert.deepEqual(result.seen.outbound, ["bank.test"]);
  assert.deepEqual(asked.filter((line) => !line.endsWith("/favicon.ico") && !/^GET (127\.0\.0\.1 \/|localhost \/pay|127\.0\.0\.1 \/inner)$/.test(line)), [], "nothing but the page and its frames was asked for: no form was sent, no link of the frame opened");
});

test("crawlSite names the hosts the product's pages link to or ask beside its own, as .omniqa/approved-hosts.yaml names them", async (t) => {
  let port = 0;
  const site = createServer((request, response) => {
    if (request.url === "/pixel.gif") return void response.writeHead(200, { "content-type": "image/gif" }).end(Buffer.from("R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", "base64"));
    // The same machine under its other name is another host; so is a partner's site, linked and never opened.
    response.writeHead(200, { "content-type": "text/html" }).end(`<title>Home</title><a href="/more">More</a><a href="https://partner.test/offers">Partner</a><img src="http://localhost:${port}/pixel.gif" alt="">`);
  });
  await new Promise<void>((resolve) => void site.listen(0, "127.0.0.1", resolve));
  t.after(() => void site.close());
  port = (site.address() as { port: number }).port;
  const page = await browser.newPage();
  t.after(() => page.close());
  const result = await crawlSite(page, { baseUrl: `http://127.0.0.1:${port}`, outDir: await mkdtemp(join(tmpdir(), "omniqa-crawl-hosts-")), maxPages: 2, maxDepth: 1, exclude: DEFAULT_CRAWL_EXCLUDES });
  assert.equal(result.pages, 2);
  // What the walk saw, the product's own among it; which of it is not the product's is read off that.
  assert.deepEqual(result.seen, { asked: [`http://127.0.0.1:${port}`, `http://localhost:${port}`], outbound: ["partner.test"] });
  assert.deepEqual(linkedHostsOf(`http://127.0.0.1:${port}`, result.seen.asked, result.seen.outbound), [`localhost:${port}`, "partner.test"]);
});
