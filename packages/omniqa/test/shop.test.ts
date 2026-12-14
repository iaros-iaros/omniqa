import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { devices, launchBrowser, type Request } from "@omniqa/browser";
import { pkgDir, shopSite } from "./helpers.ts";

test("bun examples/shop/server.js serves the sample shop the README describes: pages, the demo login and its greeting, a refused password, the JSON API", async () => {
  const child = spawn(process.execPath, [join(pkgDir, "..", "..", "examples", "shop", "server.js")], { env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
  try {
    const line = await new Promise<string>((resolve, reject) => {
      createInterface({ input: child.stdout }).once("line", resolve);
      child.once("exit", (code) => reject(new Error(`the shop exited ${code}: ${stderr}`)));
    });
    const url = /^Shop on (http:\/\/127\.0\.0\.1:\d+) \(demo account demo@shop\.test \/ demo-password; Ctrl-C stops it\)$/.exec(line)?.[1];
    assert.ok(url, line);
    assert.match(await (await fetch(url)).text(), /Welcome, guest/);
    assert.match(await (await fetch(`${url}/about`)).text(), /About us/);
    assert.match(await (await fetch(`${url}/login`)).text(), /<form method="post" action="\/login">/);

    const login = await fetch(`${url}/login`, { method: "POST", body: new URLSearchParams({ email: "demo@shop.test", password: "demo-password" }), redirect: "manual" });
    assert.equal(login.status, 302);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
    assert.match(await (await fetch(url, { headers: { cookie } })).text(), /Logged in as demo@shop\.test[\s\S]*Signed in/);
    const refused = await fetch(`${url}/login`, { method: "POST", body: new URLSearchParams({ email: "demo@shop.test", password: "wrong-password" }), redirect: "manual" });
    assert.match(await refused.text(), /<p role="alert">Wrong email or password<\/p>/);

    assert.deepEqual(await (await fetch(`${url}/api/items`)).json(), { items: [{ id: 1, name: "Widget" }], total: 1 });
    assert.equal((await fetch(`${url}/api/me`)).status, 401);
    assert.deepEqual(await (await fetch(`${url}/api/me`, { headers: { cookie } })).json(), { email: "demo@shop.test", plan: "free" });
    const taken = await fetch(`${url}/api/signup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "demo@shop.test", password: "x" }) });
    assert.deepEqual([taken.status, await taken.json()], [409, { error: "demo@shop.test is already registered" }]);
    const bad = await fetch(`${url}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "demo@shop.test", password: "wrong-password" }) });
    assert.equal(bad.status, 401, "the JSON login refuses the same passwords as the form");

    // A second member and an admin: each member's own order, another's refused, the users for the admin alone.
    const session = async (email: string): Promise<string> => ((await fetch(`${url}/login`, { method: "POST", body: new URLSearchParams({ email, password: "pw" }), redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0] as string;
    const get = async (path: string, as?: string): Promise<[number, unknown]> => {
      const r = await fetch(`${url}${path}`, { headers: as === undefined ? {} : { cookie: as }, redirect: "manual" });
      return [r.status, (r.headers.get("content-type") ?? "").includes("json") ? await r.json() : r.headers.get("location") ?? (await r.text())];
    };
    const [pro, admin] = [await session("pro@shop.test"), await session("admin@shop.test")];
    assert.deepEqual(await get("/api/orders"), [401, { error: "login required" }]);
    assert.deepEqual(await get("/api/orders", cookie), [200, { orders: [{ id: 1, item: "Widget" }] }]);
    assert.deepEqual(await get("/api/orders", pro), [200, { orders: [{ id: 2, item: "Widget" }] }]);
    assert.deepEqual(await get("/api/orders/1", cookie), [200, { id: 1, item: "Widget", email: "demo@shop.test" }]);
    assert.deepEqual(await get("/api/orders/2", pro), [200, { id: 2, item: "Widget", email: "pro@shop.test" }]);
    assert.deepEqual(await get("/api/orders/2", cookie), [403, { error: "not your order" }]);
    assert.deepEqual(await get("/api/orders/1", pro), [403, { error: "not your order" }]);
    assert.deepEqual(await get("/api/orders/1"), [401, { error: "login required" }]);
    assert.deepEqual(await get("/api/orders/9", cookie), [404, { error: "no such order" }]);
    assert.deepEqual(await get("/api/admin/users"), [401, { error: "login required" }]);
    assert.deepEqual(await get("/api/admin/users", pro), [403, { error: "admins only" }]);
    assert.deepEqual(await get("/api/admin/users", admin), [200, { users: [{ email: "demo@shop.test", role: "member" }, { email: "pro@shop.test", role: "member" }, { email: "admin@shop.test", role: "admin" }] }]);
    // Their pages: a guest is sent to the login, a member sees the orders, the admin page is the admin's.
    assert.deepEqual(await get("/orders"), [302, "/login"]);
    assert.match((await get("/orders", pro))[1] as string, /<h1>Your orders<\/h1>[\s\S]*fetch\('\/api\/me'\)[\s\S]*fetch\('\/api\/orders'\)/);
    assert.deepEqual(await get("/admin"), [302, "/login"]);
    assert.equal((await get("/admin", pro))[0], 403);
    assert.match((await get("/admin", admin))[1] as string, /<h1>Users<\/h1>[\s\S]*fetch\('\/api\/admin\/users'\)/);
    assert.match((await get("/", pro))[1] as string, /<a href="\/orders">Your orders<\/a>/);
    assert.doesNotMatch((await get("/"))[1] as string, /\/orders/);
    // What a member's page asks for with its session, each guarded the way its kind should be.
    const post = async (path: string, headers: Record<string, string>): Promise<number> => (await fetch(`${url}${path}`, { method: "POST", headers })).status;
    assert.equal(await post("/api/orders/seen", { cookie: pro }), 200);
    assert.equal(await post("/api/orders/seen", { cookie: pro, origin: url }), 200, "the shop's own origin");
    assert.equal(await post("/api/orders/seen", { cookie: pro, origin: "https://elsewhere.example" }), 403, "a request another site's page makes a browser send");
    assert.equal(await post("/api/orders/seen", {}), 401);
    // A signed token for the receipts: nothing but the shop's own signature opens them.
    const { token } = (await (await fetch(`${url}/api/token`, { headers: { cookie: pro } })).json()) as { token: string };
    const receipts = async (bearer?: string): Promise<number> => (await fetch(`${url}/api/receipts`, { headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` } })).status;
    const [head, payload] = token.split(".") as [string, string];
    assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url").toString()), { sub: "pro@shop.test" });
    assert.deepEqual([await receipts(token), await receipts(), await receipts(`${head}.${payload}.`), await receipts(`${Buffer.from('{"alg":"none"}').toString("base64url")}.${payload}.`), await receipts(`${head}.${Buffer.from('{"sub":"admin@shop.test"}').toString("base64url")}.${token.split(".")[2]}`)], [200, 401, 401, 401, 401]);
    assert.equal((await get("/api/token"))[0], 401);
    assert.match((await get("/orders", pro))[1] as string, /fetch\('\/api\/orders\/seen', \{ method: 'POST' \}\)[\s\S]*fetch\('\/api\/token'\)/);
    // What a visitor hands the shop in a parameter: a search that escapes what it echoes, an API that turns a bad value down,
    // a link that sends on to the shop's own pages alone, a download by name from the shop's own list.
    const text = async (path: string): Promise<string> => (await get(path))[1] as string;
    assert.match(await text("/about"), /<p>About us<\/p>\n<p><a href="\/search">Search<\/a><\/p>/);
    assert.match(await text("/search?q=widget"), /<h1>Search<\/h1>[\s\S]*<p id="for">Results for &quot;widget&quot;<\/p>[\s\S]*fetch\('\/api\/search\?q=' \+ encodeURIComponent\(q\) \+ '&page=1'\)/);
    assert.match(await text(`/search?q=${encodeURIComponent(`<i>"'&$&`)}`), /Results for &quot;&lt;i&gt;&quot;&#39;&amp;\$&amp;&quot;<\/p>/);
    assert.match(await text("/search"), /Results for &quot;&quot;<\/p>/);
    // What was searched for is shown as it was typed, whatever words of the page's own making it holds.
    assert.match(await text(`/search?q=${encodeURIComponent("a QUERY b VALUE")}`), /<input name="q" value="a QUERY b VALUE">[\s\S]*Results for &quot;a QUERY b VALUE&quot;<\/p>/);
    assert.deepEqual(await get("/api/search?q=wid&page=1"), [200, { results: [{ id: 1, name: "Widget" }], page: 1 }]);
    assert.deepEqual(await get("/api/search?q=gadget"), [200, { results: [], page: 1 }]);
    assert.deepEqual(await get("/api/search?q=widget&page=2"), [200, { results: [], page: 2 }]);
    for (const page of ["two", "0", "-1", "1.5", "", "'"]) assert.deepEqual(await get(`/api/search?q=widget&page=${encodeURIComponent(page)}`), [400, { error: "page is a number from 1" }], page);
    // Without a text the search lists everything, as the page does before anything is typed.
    for (const query of ["", "?q=", "?q[]=widget"]) assert.deepEqual(await get(`/api/search${query}`), [200, { results: [{ id: 1, name: "Widget" }], page: 1 }], query);
    assert.deepEqual(await get(`/api/search?q=${"A".repeat(101)}`), [400, { error: "q is a text of 100 characters at most" }]);
    assert.deepEqual(await get("/go?to=%2Flogin"), [302, "/login"]);
    for (const elsewhere of ["https://elsewhere.example/", "//elsewhere.example/", "/\\elsewhere.example", "login", "/x\r\nX-Split: 1", ""]) assert.deepEqual(await get(`/go?to=${encodeURIComponent(elsewhere)}`), [302, "/"], elsewhere);
    assert.deepEqual(await get("/go"), [302, "/"]);
    assert.deepEqual(await get("/download?file=terms.txt"), [200, "Terms of the sample shop: it sells one Widget, to anyone.\n"]);
    for (const outside of ["../shop.js", "/etc/passwd", "..%2f..%2fetc%2fpasswd", "nope.txt", "__proto__", ""]) assert.deepEqual(await get(`/download?file=${encodeURIComponent(outside)}`), [404, { error: "no such file" }], outside);
    // A user that is no email is nobody's account, whatever its password: admin with admin gets nowhere.
    const signIn = async (email: string, password: string): Promise<number> => (await fetch(`${url}/login`, { method: "POST", body: new URLSearchParams({ email, password }), redirect: "manual" })).status;
    assert.deepEqual([await signIn("admin", "admin"), await signIn("test", "test")], [200, 200], "the form again, not the redirect of a sign-in");
    // Wrong passwords in a row for one email are slowed: the sixth and the ones after it are not even looked at, until a sign-in that works.
    const tries: number[] = [];
    for (let i = 0; i < 7; i++) tries.push(await signIn("slow@shop.test", "wrong-again"));
    assert.deepEqual(tries, [200, 200, 200, 200, 200, 429, 429]);
    assert.equal(await signIn("other@shop.test", "wrong-again"), 200, "counted per email");
    // Signing out ends the session on the server: the cookie that was good is refused until that member signs in again.
    assert.equal((await fetch(`${url}/logout`, { method: "POST", headers: { cookie: pro } })).status, 200);
    assert.deepEqual(await get("/api/me", pro), [401, { error: "login required" }]);
    assert.equal((await get("/api/me", cookie))[0], 200, "another member's session is its own");
    await session("pro@shop.test");
    assert.equal((await get("/api/me", pro))[0], 200);
    // The member's home page has the link that does the same.
    assert.match((await get("/", pro))[1] as string, /<a href="\/logout">Log out<\/a>/);
    assert.deepEqual(await get("/logout", pro), [302, "/"]);
    assert.equal((await get("/api/me", pro))[0], 401);
  } finally {
    child.kill();
  }
});

test("a member's cart takes a coupon once", async () => {
  const site = await shopSite();
  const cookie = "user=coupon%40shop.test";
  const cart = async (): Promise<unknown> => (await fetch(`${site.url}/api/cart`, { headers: { cookie } })).json();
  const apply = async (code: string, as: string | null = cookie): Promise<[number, unknown]> => {
    const answer = await fetch(`${site.url}/api/cart/coupon`, { method: "POST", headers: { "content-type": "application/json", ...(as === null ? {} : { cookie: as }) }, body: JSON.stringify({ code }) });
    return [answer.status, await answer.json()];
  };
  try {
    assert.deepEqual(await cart(), { items: 1, total: 100, coupons: [] });
    assert.deepEqual(await apply("WELCOME10", null), [401, { error: "login required" }]);
    assert.deepEqual(await apply("NOPE"), [404, { error: "no such coupon" }]);
    assert.deepEqual(await apply("WELCOME10"), [200, { total: 90 }]);
    assert.deepEqual(await apply("WELCOME10"), [409, { error: "coupon already applied" }]);
    assert.deepEqual(await cart(), { items: 1, total: 90, coupons: ["WELCOME10"] });
    assert.equal((await fetch(`${site.url}/api/cart`)).status, 401);
    // Another member's cart is its own.
    assert.deepEqual(await apply("WELCOME10", "user=other%40shop.test"), [200, { total: 90 }]);
    // The cart page is a member's: its total, and the form that applies a coupon.
    const page = await (await fetch(`${site.url}/cart`, { headers: { cookie } })).text();
    assert.match(page, /<title>Cart<\/title>[\s\S]*<label>Coupon <input name="code"><\/label><button>Apply<\/button>/);
    assert.equal((await fetch(`${site.url}/cart`, { redirect: "manual" })).headers.get("location"), "/login");
  } finally {
    site.close();
  }
});

test("the shop's search shows its query as text, on the page and in the field", async () => {
  const site = await shopSite();
  const page = async (): Promise<string> => (await fetch(`${site.url}/search?q=${encodeURIComponent('<i>"')}`)).text();
  try {
    assert.match(await page(), /<p id="for">Results for &quot;&lt;i&gt;&quot;&quot;<\/p>/);
    assert.match(await page(), /<input name="q" value="&lt;i&gt;&quot;">/);
  } finally {
    site.close();
  }
});

test("the shop's contact page takes a message with its form: the shop keeps it and shows it back as text, and turns down what is no message", async () => {
  const site = await shopSite();
  const send = (fields: Record<string, string>): Promise<Response> => fetch(`${site.url}/contact`, { method: "POST", body: new URLSearchParams(fields) });
  try {
    assert.match(await (await fetch(`${site.url}/contact`)).text(), /<form method="post" action="\/contact"><label>Email <input type="email" name="email"><\/label><label>Phone <input type="tel" name="phone"><\/label><label>Message <textarea name="message"><\/textarea><\/label><button>Send<\/button><\/form>/);
    const sent = await send({ email: "a@b.test", message: '<i>"hello"' });
    assert.equal(sent.status, 200);
    assert.match(await sent.text(), /<p id="got">Thanks, we got: &lt;i&gt;&quot;hello&quot;<\/p>/);
    assert.deepEqual(site.messages, [{ email: "a@b.test", message: '<i>"hello"' }]);
    // No message, and one too long: turned down with a page that says so, and nothing is kept.
    for (const message of ["", "x".repeat(501)]) {
      const refused = await send({ email: "a@b.test", message });
      assert.equal(refused.status, 400);
      assert.match(await refused.text(), /<p role="alert">A message of 500 characters at most<\/p>/);
    }
    assert.equal(site.messages.length, 1);
    // A phone number is kept with the message when one was given.
    await send({ email: "a@b.test", phone: "+15550100", message: "call me" });
    assert.deepEqual(site.messages.at(-1), { email: "a@b.test", phone: "+15550100", message: "call me" });
    // Nothing links to the page: a walk reaches it as a seed (crawl.seeds in product.yaml).
    for (const path of ["/", "/about", "/search"]) assert.doesNotMatch(await (await fetch(`${site.url}${path}`)).text(), /\/contact/, path);
  } finally {
    site.close();
  }
});

test("the shop's account page has a form that deletes the member's account, named by its number: nobody but that member sends it, and no other site; a deleted account signs in no more", async () => {
  const site = await shopSite();
  const [free, pro] = ["user=free%40shop.test", "user=pro%40shop.test"];
  const page = async (cookie: string): Promise<string> => (await fetch(`${site.url}/account`, { headers: { cookie } })).text();
  const remove = async (id: string, headers: Record<string, string> = {}): Promise<[number, string]> => {
    const answer = await fetch(`${site.url}/account/delete`, { method: "POST", headers, body: new URLSearchParams({ account_id: id }) });
    return [answer.status, await answer.text()];
  };
  try {
    // Each member's page names its own account, by a number.
    assert.match(await page(free), /<p>Your account<\/p>\n<form method="post" action="\/account\/delete"><input type="hidden" name="account_id" value="1"><button>Delete my account<\/button><\/form>/);
    assert.match(await page(pro), /<input type="hidden" name="account_id" value="2">/);
    assert.match(await page(free), /name="account_id" value="1"/, "the number is the account's, whenever its page is asked for");
    assert.equal((await fetch(`${site.url}/account`, { redirect: "manual" })).headers.get("location"), "/login", "a guest has no account page");
    // Nobody, another member, and another site's page with the member's own session: each is refused, and nothing is deleted.
    assert.deepEqual(await remove("1"), [401, '{"error":"login required"}']);
    assert.deepEqual(await remove("1", { cookie: pro }), [403, '{"error":"not your account"}']);
    assert.deepEqual(await remove("1", { cookie: free, origin: "https://elsewhere.example" }), [403, '{"error":"cross-site request"}']);
    assert.deepEqual(await remove("9", { cookie: free }), [403, '{"error":"not your account"}'], "a number that is nobody's");
    assert.deepEqual([...site.deleted], []);
    // The shop keeps what it was asked, in order: what a test reads to know that a request never arrived.
    assert.deepEqual(site.requests.filter((line) => line.startsWith("POST ")), ["POST /account/delete", "POST /account/delete", "POST /account/delete", "POST /account/delete"]);
    assert.equal(site.requests[0], "GET /account");
    // The member itself, from the shop's own page: the account is gone, its session with it, and it signs in no more.
    const [status, said] = await remove("1", { cookie: free, origin: site.url });
    assert.equal(status, 200);
    assert.match(said, /<p>Your account is deleted<\/p>/);
    assert.deepEqual([...site.deleted], ["free@shop.test"]);
    assert.equal((await fetch(`${site.url}/api/me`, { headers: { cookie: free } })).status, 401);
    assert.match(await (await fetch(`${site.url}/login`, { method: "POST", body: new URLSearchParams({ email: "free@shop.test", password: "pw" }) })).text(), /<p role="alert">Wrong email or password<\/p>/);
    assert.equal((await fetch(`${site.url}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "free@shop.test", password: "pw" }) })).status, 401);
    assert.equal((await fetch(`${site.url}/api/me`, { headers: { cookie: pro } })).status, 200, "another member's account is its own");
    // Nothing links to the page: a walk reaches it as a seed (crawl.seeds in product.yaml).
    for (const path of ["/", "/about", "/orders"]) assert.doesNotMatch(await (await fetch(`${site.url}${path}`, { headers: { cookie: "user=a%40b.test" } })).text(), /\/account/, path);
  } finally {
    site.close();
  }
});

test("the shop's home page fetches GET /api/items and shows the stock it answers, so a crawl of the page records an API call", async () => {
  const site = await shopSite();
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    page.context().setDefaultTimeout(5_000);
    const items = new Promise<Request>((resolve, reject) => {
      page.on("request", (r) => new URL(r.url()).pathname === "/api/items" && resolve(r));
      setTimeout(() => reject(new Error("the home page made no request to /api/items")), 5_000).unref();
    });
    await page.goto(site.url);
    assert.equal((await items).method(), "GET");
    await page.getByText("1 item in stock").waitFor();
  } finally {
    await browser.close();
    site.close();
  }
});

test("the emulation tier on the sample shop: an iPhone and a Pixel descriptor lay the page out at the phone's width with a coarse pointer, five touch points, the device's platform and the client hints a phone sends", async () => {
  const site = await shopSite();
  const browser = await launchBrowser();
  try {
    for (const [name, width, platform, hintPlatform] of [["iPhone 15", 393, "iPhone", '"iOS"'], ["Pixel 7", 412, "Linux armv8l", '"Android"']] as const) {
      const page = await browser.newPage({ baseURL: site.url, ...devices[name] });
      page.context().setDefaultTimeout(5_000);
      const document = new Promise<Request>((resolve) => page.on("request", (r) => r.resourceType() === "document" && resolve(r)));
      await page.goto("/");
      const probe = await page.evaluate(() => [document.documentElement.clientWidth, matchMedia("(pointer: coarse)").matches, matchMedia("(hover: none)").matches, navigator.maxTouchPoints, navigator.platform]);
      assert.deepEqual(probe, [width, true, true, 5, platform], name);
      const headers = await (await document).allHeaders();
      assert.equal(headers["sec-ch-ua-mobile"], "?1", name);
      assert.equal(headers["sec-ch-ua-platform"], hintPlatform, name);
      // The brands behind a Chrome user agent (their version is the pinned Chrome's, left to the browser tests), none behind Safari's.
      if (name === "Pixel 7") assert.match(headers["sec-ch-ua"] ?? "", /^"Chromium";v="\d+", "Google Chrome";v="\d+", /, name);
      else assert.equal(headers["sec-ch-ua"], "", name);
      await page.close();
    }
  } finally {
    await browser.close();
    site.close();
  }
});
