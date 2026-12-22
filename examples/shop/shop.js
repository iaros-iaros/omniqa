import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// The sample product of docs/install.md and the shop the test suite runs against (packages/omniqa/test/helpers.ts): one
// node:http request listener, no dependencies. The product's routes are in examples/shop/README.md, which the quickstart's
// planner reads; these exist only for OmniQA's own tests and stay out of it:
//   /seeded                                  echoes the cookies and the `news` localStorage item (an environment's seeding)
//   GET /api/handshake, then POST /api/login2  a two-step login: 403 without the handshake cookie
//   GET /api/secret                          403 unless a browser page that loaded / asks (what bot management does)
//   /account                                 a member's page: a guest is redirected to /login (what a page guard does).
//                                            Nothing links to it (a walk reaches it as a seed)
//   POST /account/delete                     what the form of that page sends: the member's account, named by its number, is
//                                            deleted. Only that member may send it, from the shop's own pages
//   /contact                                 a form that writes, on a page nothing links to (a walk reaches it as a seed): the
//                                            message is kept and shown back as text
//   /cart, GET /api/cart, POST /api/cart/coupon  a member's cart and its coupon, on a page nothing links to: a rule of the shop's
//                                            own (a coupon applies once)
//   POST /api/admin/users/{id}/plan, DELETE /api/admin/users/{id}  what the admin does to an account that signed up: a plan
//                                            ({ plan: "pro" | "team" }), which the member's home page then shows, and its
//                                            deletion, after which it signs in no more. The admin alone, from the shop's own pages
const SHOP = `<!doctype html><title>Shop</title><meta name="viewport" content="width=device-width, initial-scale=1">
<h1>Shop</h1>
<nav><button id="menu">Menu</button><a href="/about">About</a></nav>
<style>#menu { display: none } @media (max-width: 500px) { #menu { display: inline } nav a:not(.open) { display: none } }</style>
<p id="who">WHO</p>STATE
<ul><li>Widget <button>Add to cart</button></li></ul>
<p id="stock"></p>
<p id="cart">Cart: 0 items</p>
<script>let n = 0; document.getElementById('menu').onclick = () => document.querySelector('nav a').classList.add('open');
document.querySelector('li button').onclick = () => { n++; document.getElementById('cart').textContent = 'Cart: ' + n + ' item' + (n === 1 ? '' : 's'); };
fetch('/api/items').then((r) => r.json()).then(({ total }) => { document.getElementById('stock').textContent = total + ' item' + (total === 1 ? '' : 's') + ' in stock'; });</script>`;
const LOGIN = `<!doctype html><title>Login</title><meta name="viewport" content="width=device-width, initial-scale=1">
<form method="post" action="/login"><label>Email <input name="email"></label><label>Password <input type="password" name="password"></label><button>Log in</button></form>`;

const ORDERS = `<!doctype html><title>Orders</title><meta name="viewport" content="width=device-width, initial-scale=1">
<h1>Your orders</h1>
<p id="who"></p>
<ul id="orders"></ul>
<script>fetch('/api/me').then((r) => r.json()).then(({ email }) => { document.getElementById('who').textContent = 'Orders of ' + email; });
fetch('/api/orders').then((r) => r.json()).then(({ orders }) => Promise.all(orders.map((o) => fetch('/api/orders/' + o.id).then((r) => r.json()))))
  .then((orders) => { document.getElementById('orders').innerHTML = orders.map((o) => '<li>Order ' + o.id + ': ' + o.item + '</li>').join(''); });
fetch('/api/orders/seen', { method: 'POST' });
fetch('/api/token').then((r) => r.json()).then(({ token }) => fetch('/api/receipts', { headers: { Authorization: 'Bearer ' + token } }));</script>`;
const SEARCH = `<!doctype html><title>Search</title><meta name="viewport" content="width=device-width, initial-scale=1">
<h1>Search</h1>
<form action="/search"><label>Search <input name="q" value="VALUE"></label><button>Search</button></form>
<p id="for">Results for &quot;QUERY&quot;</p>
<ul id="results"></ul>
<script>const q = new URLSearchParams(location.search).get('q') ?? '';
fetch('/api/search?q=' + encodeURIComponent(q) + '&page=1').then((r) => r.json()).then(({ results = [] }) => { document.getElementById('results').innerHTML = results.map((item) => '<li>' + item.name + '</li>').join(''); });</script>`;
const CONTACT = `<!doctype html><title>Contact</title><meta name="viewport" content="width=device-width, initial-scale=1">
<h1>Contact</h1>
<form method="post" action="/contact"><label>Email <input type="email" name="email"></label><label>Phone <input type="tel" name="phone"></label><label>Message <textarea name="message"></textarea></label><button>Send</button></form>`;
const CART = `<!doctype html><title>Cart</title><meta name="viewport" content="width=device-width, initial-scale=1">
<h1>Your cart</h1>
<p id="total"></p>
<form id="coupon"><label>Coupon <input name="code"></label><button>Apply</button></form>
<p id="said"></p>
<script>const show = () => fetch('/api/cart').then((r) => r.json()).then(({ total }) => { document.getElementById('total').textContent = 'Total: ' + total; });
show();
document.getElementById('coupon').onsubmit = (event) => { event.preventDefault();
  fetch('/api/cart/coupon', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: event.target.code.value }) })
    .then((r) => r.json()).then(({ error }) => { document.getElementById('said').textContent = error ?? 'Coupon applied'; show(); }); };</script>`;
const ACCOUNT = `<!doctype html><title>Account</title><meta name="viewport" content="width=device-width, initial-scale=1"><p>Your account</p>
<form method="post" action="/account/delete"><input type="hidden" name="account_id" value="ID"><button>Delete my account</button></form>`;
const ADMIN = `<!doctype html><title>Users</title><meta name="viewport" content="width=device-width, initial-scale=1">
<h1>Users</h1>
<ul id="users"></ul>
<script>fetch('/api/admin/users').then((r) => r.json()).then(({ users }) => { document.getElementById('users').innerHTML = users.map((u) => '<li>' + u.email + ' (' + u.role + ')</li>').join(''); });</script>`;

/** The account the quickstart puts in .env. The shop keeps no user database: see `refused`. */
export const DEMO = { email: "demo@shop.test", password: "demo-password" };
/** A second member and an admin: who someone is follows from the email, as everything here. */
const PRO = "pro@shop.test";
const ADMIN_EMAIL = "admin@shop.test";
/** Each member has one order: the admin's is 3, the second member's 2, everyone else's 1. */
const orderOf = (email) => (email === ADMIN_EMAIL ? 3 : email === PRO ? 2 : 1);
/** Already registered: sign-up answers 409 for these (a@b.test is the test suite's account). */
const TAKEN = new Set(["a@b.test", DEMO.email]);

/** What the shop sells. */
const ITEMS = [{ id: 1, name: "Widget" }];
/** A cart holds one Widget at this price, and a coupon takes its amount off, once. */
const PRICE = 100;
const COUPONS = new Map([["WELCOME10", 10]]);
/** The plans the admin puts a member on. */
const PLANS = ["pro", "team"];
/** The files the shop hands out: by name, from this list and from nowhere else. */
const FILES = new Map([["terms.txt", "Terms of the sample shop: it sells one Widget, to anyone.\n"]]);
/** A path of the shop itself: where the shop sends a visitor on to. Another site's address, with its scheme or without, is not one. */
const LOCAL = /^\/(?![/\\])[\w\-./~%?=&]*$/;
/** What a visitor typed, as text in a page. */
const escaped = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

/** A login fails without an email or a password, with a password starting with "wrong" (so a wrong-password test has an error to find), and for a user that is no email: `admin` with `admin` is nobody's account. */
const refused = (email, password) => !email || !password || password.startsWith("wrong") || !email.includes("@");
/** The wrong passwords in a row one email may try before the shop stops looking at them. */
const ATTEMPTS = 5;
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

/** Another site's page made the browser send this: a browser says where a request comes from. */
const crossSite = (req) => req.headers.origin !== undefined && URL.parse(req.headers.origin)?.host !== req.headers.host;

const readBody = (req, done) => {
  let body = "";
  req.on("data", (c) => (body += c.toString()));
  req.on("end", () => done(body));
};

/** One shop with its own sign-ups: `handle` is the request listener, `accounts` the signed-up accounts not deleted yet (id → email), `messages` what its contact form was sent, `deleted` the members whose account the form of their account page deleted (their emails). */
export function createShop() {
  const accounts = new Map();
  const passwords = new Map();
  /** A member's account has a number, given the first time its account page is asked for: what the page's form names the account by. */
  const numbers = new Map();
  const numberOf = (email) => numbers.get(email) ?? numbers.set(email, numbers.size + 1).get(email);
  /** The members whose account was deleted: their session is over, and they sign in no more. */
  const deleted = new Set();
  /** What the contact form was sent: who wrote, the phone number they left when they left one, and what. */
  const messages = [];
  /** The members who signed out and have not signed in since: a session ends on the server, not only in the browser that held it. */
  const signedOut = new Set();
  /** The plan the admin put a member on, by email. */
  const plans = new Map();
  /** The coupons each member's cart has taken, in order: one that was applied twice is in it twice. */
  const applied = new Map();
  const totalOf = (email) => Math.max(0, PRICE - (applied.get(email) ?? []).reduce((off, code) => off + COUPONS.get(code), 0));
  let seq = 0;
  /** Wrong passwords in a row, per email; a sign-in that works starts the count again. */
  const failed = new Map();
  /** Whether this attempt is refused: a wrong one is counted, and past the limit none is looked at. A deleted account is nobody's, whatever its password. */
  const turnedAway = (email, password) => {
    if ((failed.get(email) ?? 0) >= ATTEMPTS) return "too many";
    if (!refused(email, password) && !deleted.has(email)) {
      failed.delete(email);
      return false;
    }
    failed.set(email, (failed.get(email) ?? 0) + 1);
    return "wrong";
  };
  /** The session cookie of a member who signs in. */
  const signIn = (email) => {
    signedOut.delete(email);
    return `user=${encodeURIComponent(email)}; Path=/`;
  };
  /** The receipts open to a token the shop signed, and to no other: a JSON Web Token, HS256, the key this shop's own. */
  const key = randomBytes(32);
  const sign = (head, payload) => createHmac("sha256", key).update(`${head}.${payload}`).digest("base64url");
  const tokenFor = (email) => {
    const [head, payload] = [b64({ alg: "HS256", typ: "JWT" }), b64({ sub: email })];
    return `${head}.${payload}.${sign(head, payload)}`;
  };
  const signedBy = (token) => {
    const [head = "", payload = "", signature = ""] = token.split(".");
    const [given, ours] = [Buffer.from(signature), Buffer.from(sign(head, payload))];
    return given.length === ours.length && timingSafeEqual(given, ours);
  };
  const handle = (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    const cookie = /user=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    const user = cookie === undefined || signedOut.has(decodeURIComponent(cookie)) || deleted.has(decodeURIComponent(cookie)) ? undefined : cookie;
    /** The signed-in member's email. */
    const member = user === undefined ? undefined : decodeURIComponent(user);
    if (req.method === "POST" && path === "/login") {
      if (/json/.test(req.headers["content-type"] ?? "")) {
        return readBody(req, (body) => {
          const { email, password } = JSON.parse(body || "{}");
          const away = turnedAway(email, password);
          if (away) return json(res, away === "wrong" ? 401 : 429, { error: away === "wrong" ? "bad credentials" : "too many attempts" });
          res.setHeader("set-cookie", signIn(email));
          json(res, 200, { ok: true });
        });
      }
      return readBody(req, (form) => {
        const fields = new URLSearchParams(form);
        const email = fields.get("email") ?? "";
        // A refused login shows the login page again with an alert, the password field still there.
        const away = turnedAway(email, fields.get("password") ?? "");
        if (away) {
          res.writeHead(away === "wrong" ? 200 : 429, { "content-type": "text/html" });
          res.end(`${LOGIN}<p role="alert">${away === "wrong" ? "Wrong email or password" : "Too many attempts"}</p>`);
          return;
        }
        res.writeHead(302, { "set-cookie": signIn(email), location: "/" });
        res.end();
      });
    }
    if (req.method === "POST" && path === "/api/signup") {
      return readBody(req, (body) => {
        const { email, password } = JSON.parse(body || "{}");
        if (!email || !password) return json(res, 400, { error: "email and password required" });
        if (TAKEN.has(email)) return json(res, 409, { error: `${email} is already registered` });
        const id = ++seq;
        accounts.set(String(id), email);
        passwords.set(String(id), password);
        res.setHeader("set-cookie", signIn(email));
        json(res, 201, { ok: true, email, user: { id } });
      });
    }
    if (req.method === "POST" && path === "/contact") {
      return readBody(req, (form) => {
        const fields = new URLSearchParams(form);
        const message = fields.get("message") ?? "";
        res.setHeader("content-type", "text/html");
        // What is no message is turned down, never kept.
        if (message === "" || message.length > 500) {
          res.statusCode = 400;
          return res.end(`${CONTACT}\n<p role="alert">A message of 500 characters at most</p>`);
        }
        // A phone number is kept when one was given: the form asks for none.
        messages.push({ email: fields.get("email") ?? "", ...(fields.get("phone") ? { phone: fields.get("phone") } : {}), message });
        // What was written is shown back as text.
        res.end(`${CONTACT}\n<p id="got">Thanks, we got: ${escaped(message)}</p>`);
      });
    }
    if (path === "/api/handshake") {
      res.setHeader("set-cookie", "hs=1; Path=/");
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/api/login2") {
      // A two-step login: the handshake cookie must precede it (what a config or CSRF call does on a real product).
      if (!/hs=1/.test(req.headers.cookie ?? "")) return json(res, 403, { error: "handshake first" });
      return readBody(req, (body) => {
        const { email, password } = JSON.parse(body || "{}");
        if (refused(email, password) || deleted.has(email)) return json(res, 401, { error: "bad credentials" });
        res.setHeader("set-cookie", signIn(email));
        json(res, 200, { ok: true });
      });
    }
    // Browsers only: the page's cookie and the Sec-Fetch-Site header a browser's own fetch sends (a bot-management layer's kind of check); a plain client such as OmniQA's request client (Bun's fetch) sends neither.
    if (path === "/api/secret") return /visited=1/.test(req.headers.cookie ?? "") && req.headers["sec-fetch-site"] === "same-origin" ? json(res, 200, { secret: "ok" }) : json(res, 403, { error: req.headers["sec-fetch-site"] === undefined ? "not a browser" : "browsers only" });
    const own = /^\/api\/users\/([^/]+)$/.exec(path);
    if (req.method === "DELETE" && own !== null) {
      // Self-deletion: only the account's own session deletes it, confirmed with its password.
      const id = own[1];
      return readBody(req, (body) => {
        const email = accounts.get(id);
        if (email === undefined) return json(res, 404, { error: "no such user" });
        if (user === undefined || decodeURIComponent(user) !== email) return json(res, 403, { error: "not your account" });
        if (JSON.parse(body || "{}").password !== passwords.get(id)) return json(res, 400, { error: "password does not match" });
        accounts.delete(id);
        json(res, 200, { isDeleted: true });
      });
    }
    if (path === "/logout") {
      if (member !== undefined) signedOut.add(member);
      res.setHeader("set-cookie", "user=; Path=/; Max-Age=0");
      // The page's Log out link ends where it started; the API's POST answers JSON.
      if (req.method === "POST") return json(res, 200, { ok: true });
      res.writeHead(302, { location: "/" });
      return res.end();
    }
    if (req.method === "POST" && path === "/api/orders/seen") {
      if (member === undefined) return json(res, 401, { error: "login required" });
      // It changes something of the member's, so only the shop's own pages may ask.
      if (crossSite(req)) return json(res, 403, { error: "cross-site request" });
      return json(res, 200, { ok: true });
    }
    // What the admin does to an account that signed up: a plan, its deletion.
    const managed = /^\/api\/admin\/users\/([^/]+)(\/plan)?$/.exec(path);
    if (managed !== null && (managed[2] === undefined ? req.method === "DELETE" : req.method === "POST")) {
      return readBody(req, (body) => {
        if (member === undefined) return json(res, 401, { error: "login required" });
        if (member !== ADMIN_EMAIL) return json(res, 403, { error: "admins only" });
        if (crossSite(req)) return json(res, 403, { error: "cross-site request" });
        const email = accounts.get(managed[1]);
        if (email === undefined) return json(res, 404, { error: "no such user" });
        if (managed[2] === undefined) {
          accounts.delete(managed[1]);
          deleted.add(email);
          return json(res, 200, { isDeleted: true });
        }
        const { plan } = JSON.parse(body || "{}");
        if (!PLANS.includes(plan)) return json(res, 422, { error: `no plan ${JSON.stringify(plan)}` });
        plans.set(email, plan);
        json(res, 200, { plan });
      });
    }
    // A member's account, deleted by the form of its account page: the member's own session alone, for the account the form names,
    // from the shop's own pages.
    if (req.method === "POST" && path === "/account/delete") {
      return readBody(req, (form) => {
        const named = new URLSearchParams(form).get("account_id") ?? "";
        const owner = [...numbers].find(([, number]) => String(number) === named)?.[0];
        if (member === undefined) return json(res, 401, { error: "login required" });
        if (crossSite(req)) return json(res, 403, { error: "cross-site request" });
        if (owner !== member) return json(res, 403, { error: "not your account" });
        deleted.add(owner);
        res.setHeader("content-type", "text/html");
        res.end(`<!doctype html><title>Account deleted</title><meta name="viewport" content="width=device-width, initial-scale=1"><p>Your account is deleted</p>`);
      });
    }
    if (path === "/api/token") return member === undefined ? json(res, 401, { error: "login required" }) : json(res, 200, { token: tokenFor(member) });
    if (path === "/api/receipts") {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      return token !== undefined && signedBy(token) ? json(res, 200, { receipts: [{ order: orderOf(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub), total: 12 }] }) : json(res, 401, { error: "a token of this shop is required" });
    }
    if (["/account", "/orders", "/admin"].includes(path) && user === undefined) {
      res.writeHead(302, { location: "/login" });
      return res.end();
    }
    // A member's orders: its own alone.
    const order = /^\/api\/orders\/(\d+)$/.exec(path);
    if (path === "/api/orders" || order !== null) {
      if (member === undefined) return json(res, 401, { error: "login required" });
      if (order === null) return json(res, 200, { orders: [{ id: orderOf(member), item: "Widget" }] });
      const id = Number(order[1]);
      const owner = [DEMO.email, PRO, ADMIN_EMAIL].find((email) => orderOf(email) === id);
      if (owner === undefined) return json(res, 404, { error: "no such order" });
      if (orderOf(member) !== id) return json(res, 403, { error: "not your order" });
      return json(res, 200, { id, item: "Widget", email: member });
    }
    if (path === "/api/admin/users") {
      if (member === undefined) return json(res, 401, { error: "login required" });
      if (member !== ADMIN_EMAIL) return json(res, 403, { error: "admins only" });
      return json(res, 200, { users: [{ email: DEMO.email, role: "member" }, { email: PRO, role: "member" }, { email: ADMIN_EMAIL, role: "admin" }] });
    }
    if (path === "/api/items") return json(res, 200, { items: ITEMS, total: ITEMS.length });
    if (path === "/api/search") {
      // A value that is not what the shop asks for is turned down, never looked up. No text lists everything.
      const q = url.searchParams.get("q") ?? "";
      if (q.length > 100) return json(res, 400, { error: "q is a text of 100 characters at most" });
      const page = url.searchParams.get("page") ?? "1";
      if (!/^[1-9]\d{0,3}$/.test(page)) return json(res, 400, { error: "page is a number from 1" });
      return json(res, 200, { results: page === "1" ? ITEMS.filter((item) => item.name.toLowerCase().includes(q.toLowerCase())) : [], page: Number(page) });
    }
    if (path === "/go") {
      // Sent on to a path of the shop alone: anything else goes home.
      const to = url.searchParams.get("to") ?? "";
      res.writeHead(302, { location: LOCAL.test(to) ? to : "/" });
      return res.end();
    }
    if (path === "/download") {
      // By name, from the shop's own list: a name is never a path.
      const file = FILES.get(url.searchParams.get("file") ?? "");
      if (file === undefined) return json(res, 404, { error: "no such file" });
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(file);
    }
    if (path === "/api/me") return user === undefined ? json(res, 401, { error: "login required" }) : json(res, 200, { email: decodeURIComponent(user), plan: "free" });
    if (req.method === "POST" && path === "/api/cart") return json(res, 201, { ok: true, count: 1 });
    if (path === "/api/cart") return member === undefined ? json(res, 401, { error: "login required" }) : json(res, 200, { items: 1, total: totalOf(member), coupons: [...new Set(applied.get(member) ?? [])] });
    // A coupon applies to a cart once.
    if (req.method === "POST" && path === "/api/cart/coupon") {
      if (member === undefined) return json(res, 401, { error: "login required" });
      return readBody(req, (body) => {
        const { code } = JSON.parse(body || "{}");
        if (!COUPONS.has(code)) return json(res, 404, { error: "no such coupon" });
        const taken = applied.get(member) ?? [];
        if (taken.includes(code)) return json(res, 409, { error: "coupon already applied" });
        applied.set(member, [...taken, code]);
        json(res, 200, { total: totalOf(member) });
      });
    }
    res.setHeader("content-type", "text/html");
    if (path === "/seeded") res.end(`<!doctype html><title>Seeded</title><meta name="viewport" content="width=device-width, initial-scale=1"><p>cookie: ${req.headers.cookie ?? "none"}</p><p id="ls"></p><script>document.getElementById("ls").textContent = "storage: " + (localStorage.getItem("news") ?? "none")</script>`);
    else if (path === "/login") res.end(LOGIN);
    else if (path === "/contact") res.end(CONTACT);
    else if (path === "/orders") res.end(ORDERS);
    else if (path === "/cart") {
      if (member === undefined) res.writeHead(302, { location: "/login" });
      res.end(member === undefined ? "" : CART);
    }
    else if (path === "/admin") {
      if (member !== ADMIN_EMAIL) res.statusCode = 403;
      res.end(member === ADMIN_EMAIL ? ADMIN : `<!doctype html><title>Admins only</title><meta name="viewport" content="width=device-width, initial-scale=1"><p>Admins only</p>`);
    } else if (path === "/account") res.end(ACCOUNT.replace("ID", String(numberOf(member))));
    else if (path === "/about") res.end(`<!doctype html><title>About</title><meta name="viewport" content="width=device-width, initial-scale=1"><p>About us</p>\n<p><a href="/search">Search</a></p>`);
    else if (path === "/search") {
      // What was searched for is shown as text.
      const q = url.searchParams.get("q") ?? "";
      // One pass over the page's two places: what was typed is never looked through for the second.
      res.end(SEARCH.replace(/VALUE|QUERY/g, () => escaped(q)));
    }
    else if (path === "/") {
      // A browser that loaded the page carries this cookie; GET /api/secret is for such clients only.
      res.setHeader("set-cookie", "visited=1; Path=/");
      // A member's links come last on the page, the admin's after them.
      res.end(SHOP.replace("WHO", member === undefined ? "Welcome, guest" : `Logged in as ${member}`).replace("STATE", member === undefined ? "" : `\n<p>Signed in</p>${plans.has(member) ? `\n<p>Plan: ${plans.get(member)}</p>` : ""}`) + (member === undefined ? "" : `\n<p><a href="/orders">Your orders</a>${member === ADMIN_EMAIL ? ' <a href="/admin">Users</a>' : ""} <a href="/logout">Log out</a></p>`));
    } else {
      res.statusCode = 404;
      res.end(`<!doctype html><title>404</title><meta name="viewport" content="width=device-width, initial-scale=1"><p>Not here</p>`);
    }
  };
  return { handle, accounts, messages, deleted };
}
