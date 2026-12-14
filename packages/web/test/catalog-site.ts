import { createServer, type Server } from "node:http";

let cdnUrl = "";
const page = (title: string, body: string) => `<!doctype html><title>${title}</title><body>${body}<script src="/app.js"></script><script src="${cdnUrl}/vendor.js"></script></body>`;
const VENDOR_JS = "window.vendor = 1;\n//# sourceMappingURL=vendor.js.map\n";
const VENDOR_MAP = JSON.stringify({ version: 3, sources: ["vendor/src/index.ts"], mappings: "" });
const APP_JS = `fetch("/api/items").then(() => 0);
fetch("/api/me").then(() => 0);
if (location.pathname.startsWith("/items/")) fetch("/api/items/" + location.pathname.split("/")[2]).then(() => 0);
if (location.pathname === "/account") fetch("/api/orders").then(() => 0);
//# sourceMappingURL=app.js.map
`;
const MAP = JSON.stringify({ version: 3, sources: ["src/app.ts", "src/api.ts"], sourcesContent: ["SECRET_SOURCE", null], mappings: "" });

export interface CatalogSite {
  url: string;
  /** A second server on the same host and another port: a CDN of the same site serving vendor.js and its map. */
  cdn: string;
  /** Every path requested, in order (both servers). */
  requests: string[];
  /** The paths a deploy removed since: each answers a 404 to everyone from the moment it is listed here. */
  gone: string[];
  /** While true the start page answers a guest 401: a product that is its members' alone. */
  guestsKeptOut: boolean;
  /** While set, the account page links to this url: a host the product did not link to before a deploy. */
  partner?: string;
  close(): void;
}

/**
 * A catalog on localhost for the runtime dissection: a home page linking two items, an account page and a login form; a
 * first-party script with an exposed source map that calls /api/items, /api/me (401 as a guest), /api/items/<n> and, on
 * the account page, /api/orders; POST /login sets a session cookie and redirects home (a wrong password shows the form again); /account redirects guests to /login.
 */
export async function catalogSite(): Promise<CatalogSite> {
  const requests: string[] = [];
  const gone: string[] = [];
  const site: CatalogSite = { url: "", cdn: "", requests, gone, guestsKeptOut: false, close: () => undefined };
  const cdn: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    requests.push(path);
    if (path === "/vendor.js") {
      res.writeHead(200, { "content-type": "application/javascript", "access-control-allow-origin": "*" });
      return res.end(VENDOR_JS);
    }
    if (path === "/vendor.js.map") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(VENDOR_MAP);
    }
    res.statusCode = 404;
    return res.end("nope");
  });
  await new Promise<void>((resolve) => cdn.listen(0, "127.0.0.1", resolve));
  cdnUrl = `http://127.0.0.1:${(cdn.address() as { port: number }).port}`;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    requests.push(path);
    const loggedIn = /(^|;\s*)session=1(;|$)/.test(req.headers.cookie ?? "");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && path === "/login") {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        // A wrong password shows the form again, with what was wrong.
        if (!body.includes("password=hunter22")) return void res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><title>Login</title><form method="post" action="/login"><label>Email <input name="email"></label><label>Password <input type="password" name="password"></label><button>Log in</button></form><p role="alert">Wrong email or password</p>');
        res.writeHead(302, { location: "/", "set-cookie": "session=1; Path=/; HttpOnly" });
        res.end();
      });
      return;
    }
    if (path === "/api/items") return json(200, [{ id: 1 }, { id: 2 }]);
    if (/^\/api\/items\/\d+$/.test(path)) return json(200, { id: Number(path.split("/")[3]) });
    if (path === "/api/me") return loggedIn ? json(200, { id: 7, email: "member@example.test" }) : json(401, { error: "unauthorized" });
    if (path === "/api/orders") return loggedIn ? json(200, [{ id: 1, total: 12 }]) : json(401, { error: "unauthorized" });
    if (path === "/app.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      return res.end(APP_JS);
    }
    if (path === "/app.js.map") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(MAP);
    }
    if (gone.includes(path)) return void res.writeHead(404, { "content-type": "text/html" }).end("<!doctype html><title>404</title><p>Not here</p>");
    if (site.guestsKeptOut && path === "/" && !loggedIn) return void res.writeHead(401, { "content-type": "text/html" }).end("<!doctype html><title>Members only</title><p>Sign in first</p>");
    if (path === "/account" && !loggedIn) {
      res.writeHead(302, { location: "/login" });
      return res.end();
    }
    if (path === "/promo") {
      res.writeHead(302, { location: "/items/1" });
      return res.end();
    }
    res.setHeader("content-type", "text/html");
    if (path === "/") return res.end(page("Catalog", '<h1>Catalog</h1><nav><a href="/items/1">Item one</a> <a href="/items/2">Item two</a> <a href="/account">Account</a> <a href="/login">Log in</a> <a href="/promo">Promo</a> <a href="/signup">Sign up</a></nav>'));
    if (path === "/signup") return res.end('<!doctype html><title>Sign up</title><div class="signup"><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label><label>Age <select name="age"><option>18+</option></select></label><button>Sign up</button></div>');
    if (/^\/items\/\d+$/.test(path)) return res.end(page("Item", `<h1>Item ${path.split("/")[2]}</h1><a href="/">Home</a>`));
    if (path === "/account") return res.end(page("Account", '<h1>Your account</h1><p>Orders below</p><a href="/settings">Signed in as member@example.test</a>' + (site.partner === undefined ? "" : `<a href="${site.partner}">Partner</a>`)));
    if (path === "/login") return res.end('<!doctype html><title>Login</title><form method="post" action="/login"><label>Email <input name="email"></label><label>Password <input type="password" name="password"></label><button>Log in</button></form>');
    res.statusCode = 404;
    return res.end("<!doctype html><title>404</title><p>Not here</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(site, { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, cdn: cdnUrl, close: () => { server.close(); cdn.close(); } });
}
