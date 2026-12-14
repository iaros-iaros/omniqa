import { createServer, type IncomingMessage } from "node:http";

/** What the plan review page and the coverage page share: the escaping, the stylesheet, the document shell and the loopback server. */

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

/**
 * The look of the pages, in the scheme page's dark tokens: a sticky header, the summary's cells, the cards that open a tier
 * and a kind of it (the open one marked in a pale purple, and what it opened in a box of that colour whose top edge points
 * up at it), a panel per group that folds, whose table has fixed columns (so they line up from panel to panel; the id
 * column carries its cells' font, so the `ch` of the width htmlPage gives it is a character of an id), labels for the
 * categorical cells (priority, status), the line under a title, the buttons, a toggle (a label over a box that is not drawn:
 * hollow and dashed while off). The report's pages take this stylesheet too,
 * and `.tag` is another thing there than a tag here: the two pages that show tags style it themselves.
 * ponytail: one stylesheet, no framework, dark only like the scheme page; a light theme is a second set of tokens on :root under
 * prefers-color-scheme when someone asks.
 */
export const PAGE_CSS = `:root{color-scheme:dark;--bg:#0b0e14;--panel:#10141b;--line:#1c2330;--edge:#2b3342;--fg:#e6edf3;--soft:#c9d1dc;--muted:#8b95a5;--chip:#1b212c;--code:#0f131a;--accent:#60a5fa;--tag:#c084fc;--open:#ded6ff;--ok:#34d399;--warn:#fbbf24;--bad:#f87171}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
code,.mono,col.c-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.eyebrow{white-space:nowrap;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
.muted{color:var(--muted)}
.sr{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
.top{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;padding:14px 28px;border-bottom:1px solid var(--line);background:color-mix(in srgb,var(--bg) 86%,transparent);backdrop-filter:blur(10px)}
.top h1{margin:0;font-size:16px;font-weight:650;letter-spacing:-.01em}
.top .stamp{margin-left:auto;font-size:12px;color:var(--muted)}
main{max-width:1280px;margin:0 auto;padding:24px 28px 64px}
.summary{display:grid;gap:1px;border:1px solid var(--line);border-radius:12px;overflow:hidden;background:var(--line)}
.summary>div{background:var(--panel);padding:16px 18px}
.summary .big{display:flex;align-items:baseline;gap:10px}
.summary .big b{font-size:32px;line-height:1;font-weight:650;letter-spacing:-.03em}
.pairs{display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:9px}
.pair{display:inline-flex;align-items:baseline;gap:6px;font-size:13px;color:var(--muted);white-space:nowrap}
.pair b{color:var(--fg);font-weight:600}
.help{margin:16px 2px 0;font-size:13px;color:var(--muted)}
.help code{font-size:12px;background:var(--code);border:1px solid var(--line);border-radius:4px;padding:1px 5px}
#message{margin:16px 0 0;padding:12px 16px;border-radius:10px;border:1px solid color-mix(in srgb,var(--accent) 45%,transparent);background:color-mix(in srgb,var(--accent) 10%,transparent)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-top:18px}
.kinds a.card{padding:12px 16px}.kinds a.card h2{font-size:15px}
a.card{position:relative;display:block;padding:15px 18px;border:1px solid var(--line);border-radius:12px;background:var(--panel);color:inherit;text-decoration:none}
a.card:hover{border-color:var(--edge)}
a.card.on{border-color:color-mix(in srgb,var(--open) 80%,transparent);background:color-mix(in srgb,var(--open) 9%,var(--panel))}
a.card h2{display:flex;align-items:baseline;gap:10px;margin:0;font-size:17px;font-weight:650;letter-spacing:-.015em}
a.card h2 .n{margin-left:auto;font-size:12.5px;font-weight:500;letter-spacing:0;color:var(--muted);white-space:nowrap}
a.card .meta{margin-top:6px;font-size:12.5px;color:var(--muted)}
a.card .taglist{display:flex;flex-wrap:wrap;gap:2px 9px}
.tray{position:relative;margin-top:20px;padding:14px;border:1px solid color-mix(in srgb,var(--open) 42%,transparent);border-radius:14px;background:color-mix(in srgb,var(--open) 4%,var(--bg))}
.tray .cards{margin-top:0}
.leaf{position:relative;margin-top:22px;padding-top:6px;border-top:1px solid color-mix(in srgb,var(--open) 42%,transparent)}
.tray::before,.leaf::before{content:"";position:absolute;left:calc(var(--at,50%) - 9px);top:-10px;width:18px;height:18px;border:solid color-mix(in srgb,var(--open) 70%,transparent);border-width:1px 0 0 1px;border-top-left-radius:3px;background:color-mix(in srgb,var(--open) 4%,var(--bg));transform:rotate(45deg)}
.group,.panel{border:1px solid var(--line);border-radius:12px;background:var(--panel);overflow:hidden}
.group{margin-top:12px}
.group>summary{display:flex;align-items:center;gap:11px;padding:13px 16px 13px 14px;font-size:16px;font-weight:650;letter-spacing:-.015em;cursor:pointer;list-style:none}
.group>summary::-webkit-details-marker{display:none}
.group>summary::after{content:"";flex:none;width:7px;height:7px;margin:0 4px 0 2px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(-45deg);transition:transform .15s}
.group[open]>summary::after{transform:rotate(45deg)}
.group>summary .name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.group>summary .tally{font-weight:400;letter-spacing:0}
.slug{font-size:12px;font-weight:600;letter-spacing:0;color:var(--tag);background:color-mix(in srgb,var(--tag) 14%,transparent);border-radius:6px;padding:3px 8px}
.tally{margin-left:auto;font-size:12.5px;color:var(--muted);white-space:nowrap}
input[type=checkbox]{width:16px;height:16px;margin:0;accent-color:var(--accent);cursor:pointer;flex:none}
.toggle{position:relative;display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px 0 9px;border:1px solid var(--edge);border-radius:999px;background:var(--chip);font-size:12.5px;cursor:pointer;user-select:none}
.toggle input[type=checkbox]{position:absolute;opacity:0;pointer-events:none}
.toggle:has(input:not(:checked)){background:transparent;border-style:dashed}
.toggle:has(input:not(:checked))>:not(input){opacity:.45}
.toggle:has(input:focus-visible){outline:2px solid var(--accent);outline-offset:2px}
table{width:100%;border-collapse:collapse;table-layout:fixed}
col.c-id{width:104px;font-size:12.5px}col.c-prio{width:84px}
th{padding:8px 10px;border-top:1px solid var(--line);text-align:left;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);background:color-mix(in srgb,var(--bg) 45%,var(--panel))}
td{padding:11px 10px;border-top:1px solid var(--line);vertical-align:top}
th:first-child,td:first-child{padding-left:14px}
tbody tr:hover{background:color-mix(in srgb,var(--fg) 3.5%,transparent)}
td.id{padding-top:12px;font-size:12.5px;color:var(--muted);white-space:nowrap}
.pre{margin-top:4px;font-size:12.5px;color:var(--muted)}
.pre b{margin-right:7px;font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
[hidden]{display:none!important}
.chip{display:inline-flex;align-items:center;height:22px;padding:0 8px;border:1px solid var(--edge);border-radius:999px;background:var(--chip);color:var(--soft);font-size:12px;font-weight:600;white-space:nowrap}
.chip+.chip{margin-left:5px}
.chip.p0{color:var(--fg);border-color:#4a5568}
.chip.p2{color:var(--muted);border-color:var(--line)}
.chip.prod{color:var(--accent);border-color:color-mix(in srgb,var(--accent) 40%,transparent);background:color-mix(in srgb,var(--accent) 10%,transparent)}
.chip.mut{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,transparent);background:color-mix(in srgb,var(--warn) 9%,transparent)}
.chip.mut.live{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 45%,transparent);background:color-mix(in srgb,var(--bad) 10%,transparent)}
.plain{display:inline-flex;align-items:center;height:22px;font-size:12.5px;color:var(--muted);white-space:nowrap}
.status{display:inline-flex;align-items:center;gap:7px;height:22px;font-size:12.5px;color:var(--soft);white-space:nowrap}
.status::before{content:"";width:7px;height:7px;border-radius:50%;background:transparent;box-shadow:inset 0 0 0 1.5px var(--muted)}
.status.written::before{background:var(--ok);box-shadow:none}
.status.needs-human::before{background:var(--warn);box-shadow:none}
.status.planned,.status.skipped{color:var(--muted)}
button{height:36px;padding:0 16px;border:1px solid var(--edge);border-radius:8px;background:var(--chip);color:var(--fg);font:inherit;font-size:13.5px;font-weight:600;white-space:nowrap;cursor:pointer}
button:hover{border-color:var(--muted)}
button:disabled,input:disabled,textarea:disabled{opacity:.5;cursor:default}`;

/** Under 900px a table's row stacks into a block: the id, the title, then the labels. */
const NARROW_CSS = `.top{padding-left:16px;padding-right:16px}.top .stamp{flex-basis:100%;margin-left:0}
main{padding:16px 16px 64px}
.summary{grid-template-columns:1fr 1fr}
table,tbody{display:block}colgroup,thead,.tray::before,.leaf::before{display:none}
.tray{padding:10px}
.group>summary{flex-wrap:wrap}.group>summary .name{flex:1 1 0;white-space:normal}.group>summary .tally{order:1;flex-basis:100%;margin-left:0}
tr{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;padding:12px 14px;border-top:1px solid var(--line)}
td,td:first-child{padding:0;border:0}
td.id,td.case{flex:1 0 100%}`;

/**
 * The cards of both pages, in the page's script: a tier's card opens the cards of its kinds and a kind's opens its tests, the
 * rest of the page staying where it is; the address keeps both (`#dev/e2e`), so a reload and the browser's back know them.
 * One tier is open by itself, and so is a tier's one kind. A card says what it opens in `data-open`, and what it opens says
 * the same in `data-in`. What is open points up at the card that opened it (the stylesheet draws the pointer): where the
 * middle of that card is, is measured here.
 */
export const CARDS_SCRIPT = `function place() {
  const opens = (list) => [...document.querySelectorAll(list + " .card")].map((a) => a.dataset.open);
  let [tier, kind] = decodeURIComponent(location.hash.slice(1)).split("/");
  const tiers = opens(".tiers");
  if (!tiers.includes(tier)) tier = tiers.length === 1 ? tiers[0] : "";
  const kinds = opens('.tray[data-in="' + tier + '"]');
  const at = kinds.includes(tier + "/" + kind) ? tier + "/" + kind : kinds.length === 1 ? kinds[0] : "";
  for (const el of document.querySelectorAll("[data-in]")) el.hidden = el.dataset.in !== tier && el.dataset.in !== at;
  for (const a of document.querySelectorAll(".card")) {
    const on = a.dataset.open === tier || a.dataset.open === at;
    a.classList.toggle("on", on);
    if (on) a.setAttribute("aria-current", "true"); else a.removeAttribute("aria-current");
  }
  for (const el of document.querySelectorAll("[data-in]:not([hidden])")) {
    const r = document.querySelector(".card.on[data-open=" + JSON.stringify(el.dataset.in) + "]").getBoundingClientRect();
    el.style.setProperty("--at", r.left + r.width / 2 - el.getBoundingClientRect().left - el.clientLeft + "px");
  }
}
addEventListener("hashchange", place);
addEventListener("resize", place);
place();`;

export interface PageShell {
  title: string;
  /** The header: what the page is (`Test plan`), the product, and a line at its right end. */
  eyebrow: string;
  heading: string;
  stamp: string;
  /** The ids in the id column of the page's tables: the column is as wide as the longest of them (a suite's slug and a number, of any length), and never narrower than without them. */
  ids?: string[];
  /** The page's own rules, after the shared ones; `narrow` are its rules under 900px. */
  css?: string;
  narrow?: string;
  body: string[];
  /** After main: a bar that stays at the bottom of the window. */
  bar?: string[];
  script: string;
}

/** One self-contained document: inline CSS and script only, no external asset. */
export function htmlPage(o: PageShell): string {
  const idColumn = o.ids === undefined || o.ids.length === 0 ? [] : [`col.c-id{width:max(104px,${Math.max(...o.ids.map((id) => id.length))}ch + 20px)}`];
  const css = [PAGE_CSS, ...idColumn, ...(o.css === undefined ? [] : [o.css]), "@media (max-width:900px){", NARROW_CSS, ...(o.narrow === undefined ? [] : [o.narrow]), "}"].join("\n");
  return [
    "<!doctype html>",
    '<html lang="en">',
    `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(o.title)}</title><style>${css}</style></head>`,
    "<body>",
    `<header class="top"><span class="eyebrow">${esc(o.eyebrow)}</span><h1>${esc(o.heading)}</h1><span class="stamp">${esc(o.stamp)}</span></header>`,
    "<main>",
    ...o.body,
    "</main>",
    ...(o.bar ?? []),
    `<script>${o.script}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}

const MAX_BODY = 1024 * 1024;

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
      if (body.length > MAX_BODY) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

export interface PageServer {
  /** `http://127.0.0.1:<port>/` */
  url: string;
  close(): Promise<void>;
}

export interface PageRoutes {
  /** GET / */
  html(): string | Promise<string>;
  /** POST handlers by path. A request of another site is refused before they run (servePage), a body that is not JSON is a 400; a thrown error is a 400 carrying the message's first line. */
  post: Record<string, (body: unknown) => Promise<{ status: number; body: unknown }>>;
}

/** A page on a loopback port with its POST routes; everything else is a 404. */
export async function servePage(routes: PageRoutes, o: { port?: number } = {}): Promise<PageServer> {
  const server = createServer(async (req, res) => {
    // Every response closes its connection: a client's kept-alive socket to a server that has since closed (the next page round can land on the same port) would fail its next POST.
    const reply = (status: number, body: string, type = "application/json") => {
      res.writeHead(status, { "content-type": type, connection: "close" });
      res.end(body);
    };
    // The page is this machine's own, and a script of any website open in the same browser can send a request here. What
    // such a script can send without the browser asking this server first (and it is given no leave) is refused: a name that
    // only resolves to this machine, whose pages would read the plan and post as the page does; another site's Origin; a
    // body that is not declared JSON.
    const { port } = server.address() as { port: number };
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return reply(403, '{"message":"this page answers at 127.0.0.1 only"}');
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "GET" && path === "/") return reply(200, await routes.html(), "text/html; charset=utf-8");
    const handler = req.method === "POST" ? routes.post[path] : undefined;
    if (handler === undefined) return reply(404, '{"message":"not found"}');
    if (req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`) return reply(403, '{"message":"a request of another site"}');
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return reply(415, '{"message":"the body must be declared application/json"}');
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return reply(400, '{"message":"body is not JSON"}');
    }
    try {
      const r = await handler(body);
      return reply(r.status, JSON.stringify(r.body));
    } catch (err) {
      return reply(400, JSON.stringify({ message: (err as Error).message.split("\n")[0] }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
    // Idle connections are cut; a request in flight (Apply, Cancel) gets its reply first, and its socket closes with it.
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
    }),
  };
}
