import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse } from "yaml";
import type { Coverage } from "./coverage.ts";
import { parseSchemeDetails, parseSchemeOutline, schemeOverview, type SchemeEntity, type SchemeEntryPoint, type SchemeOutline } from "./dissect/scheme.ts";
import { readCrawl } from "./generate.ts";
import { readKnowledgeStamp } from "./knowledge.ts";
import { PRODUCT_FILE } from "./product.ts";
import { KNOWLEDGE_DIR } from "./search.ts";

/**
 * The product scheme as one self-contained page next to scheme.md: the tiers as blocks, each opening into its parts, each
 * part into what it does, who it talks to, its pages, endpoints, entities and tests. Written without a model call wherever
 * the README block is refreshed and committed with it; `omniqa scheme` opens it.
 */
export const SCHEME_PAGE = ".omniqa/knowledge/scheme.html";

export interface SchemePagePart {
  name: string;
  kind: string;
  responsibilities: string;
  citations: string[];
  /** The page routes of the repo maps this part owns, with the crawled title where the page was crawled. */
  routes: { route: string; title?: string; file?: string }[];
  /** The handlers of the repo maps this part serves. */
  endpoints: { endpoint: string; file: string }[];
}

export interface SchemePageCase {
  id?: string;
  title: string;
  status: string;
  priority?: string;
  lastRun?: { result: string; at: string };
}

/** What the page embeds: the scheme, the maps' routes and handlers dealt out to the parts, the plan's features dealt out the same way. */
export interface SchemeData {
  product: string;
  overview: string;
  /** The knowledge commit scheme.md carries; "" before a build stamps it. */
  commit: string;
  parts: SchemePagePart[];
  connections: SchemeOutline["connections"];
  entryPoints: SchemeEntryPoint[];
  entities: SchemeEntity[];
  limitations: string[];
  features: { slug: string; title: string; part?: string; cases: SchemePageCase[] }[];
  uncovered: { name: string; kind: string; reason: string }[];
}

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const section = (text: string, heading: string): string => (text.split(`\n## ${heading}\n`)[1] ?? "").split("\n## ")[0];
/** The `- \`GET /x\` (src/a.ts:4)` rows of a map section. */
const coded = (text: string): { key: string; file: string }[] => [...text.matchAll(/^- `([^`]+)`[^\n(]*(?:\(([^)]*)\))?/gm)].map((m) => ({ key: m[1] as string, file: m[2] ?? "" }));
const segments = (s: string): string[] => s.split("/").filter((x) => x !== "");
/** `/{district}/policy` owns `/downtown/policy` and itself; `/` owns only itself. */
const owns = (token: string, route: string): boolean => {
  if (token === "/") return route === "/";
  const t = segments(token);
  const r = segments(route);
  return t.length <= r.length && t.every((x, i) => x.startsWith("{") || x === r[i]);
};
// ponytail: a part owns the routes under the paths its description names (/app owns /app/login), the most literal path winning a tie; the analyst listing each part's routes is the upgrade.
const PATH = /(?<=[\s(])\/[\w{}[\]:.-]*(?:\/[\w{}[\]:.-]*)*/g;
const paths = (text: string): string[] => [...new Set([...text.matchAll(PATH)].map((m) => m[0].replace(/[.,:]+$/, "")))];
const literal = (token: string): number => segments(token).filter((x) => !x.startsWith("{")).length;
const beats = (a: number[], b: number[]): boolean => a.some((v, i) => v !== b[i] && v > (b[i] as number) && a.slice(0, i).every((w, j) => w === b[j]));

/** The scheme's parts with the paths each names. */
type Tokened = SchemeOutline["parts"][number] & { tokens: string[] };

/** The part that owns a route: the one naming its most literal, longest path; then the one with more paths under it, the one about fewer paths, a frontend. */
function owner(route: string, parts: Tokened[]): string | undefined {
  let best: { name: string; score: number[] } | undefined;
  for (const p of parts) for (const t of p.tokens) if (owns(t, route)) {
    const score = [literal(t), segments(t).length, p.tokens.filter((x) => owns(t, x)).length, -p.tokens.length, p.kind === "frontend" ? 1 : 0];
    if (best === undefined || beats(score, best.score)) best = { name: p.name, score };
  }
  return best?.name;
}

const majority = (xs: string[]): string | undefined => (xs.length === 0 ? undefined : [...new Set(xs)].toSorted((a, b) => xs.filter((x) => x === b).length - xs.filter((x) => x === a).length)[0]);

/** The product's name as product.yaml writes it, else the folder's. */
async function productName(cwd: string): Promise<string> {
  const doc = (parse(await readFile(join(cwd, PRODUCT_FILE), "utf8").catch(() => "")) ?? {}) as { name?: unknown };
  return typeof doc.name === "string" && doc.name !== "" ? doc.name : basename(cwd);
}

/** The page's data from the project's files: none without a scheme with parts. `coverage` brings the features and the uncovered parts. */
export async function schemeData(cwd: string, coverage?: Coverage): Promise<SchemeData | undefined> {
  const dir = join(cwd, KNOWLEDGE_DIR);
  const text = await readFile(join(dir, "scheme.md"), "utf8").catch(() => "");
  const outline = parseSchemeOutline(text);
  if (outline.parts.length === 0) return undefined;
  const maps = await Promise.all((await readdir(join(dir, "repos")).catch(() => [] as string[])).toSorted().map((name) => readFile(join(dir, "repos", name, "map.md"), "utf8").catch(() => "")));
  const routes = maps.flatMap((m) => coded(section(m, "Routes")));
  const handlers = maps.flatMap((m) => coded(section(m, "API endpoints")));
  const pages = await readCrawl(join(dir, "crawl")).catch(() => []);
  const parts: Tokened[] = outline.parts.map((p) => ({ ...p, tokens: paths(p.responsibilities) }));
  const backends = parts.filter((p) => p.kind === "backend");
  // A handler belongs to the backend part naming it, else to the one naming its path; the rest stay off the page.
  const handlerOwner = (key: string): string | undefined => backends.find((p) => p.responsibilities.includes(key))?.name ?? owner(key.replace(/^[A-Z]+ /, ""), backends);
  const features = (coverage?.features ?? []).map((f) => {
    // ponytail: a feature the coverage could not anchor goes to the part owning most of its routes, else to the part its name contains.
    const part = f.part ?? majority(f.routes.map((r) => owner(r, parts)).filter((p): p is string => p !== undefined)) ?? parts.find((p) => f.slug.includes(p.name) || f.title.toLowerCase().includes(p.name.toLowerCase()))?.name;
    const cases: SchemePageCase[] = f.suites.flatMap((s) => s.tests).map((t) => ({ ...(t.id === undefined ? {} : { id: t.id }), title: t.title, status: t.status, ...(t.priority === undefined ? {} : { priority: t.priority }), ...(t.lastRun === undefined ? {} : { lastRun: { result: t.lastRun.result, at: t.lastRun.at } }) }));
    return { slug: f.slug, title: f.title, ...(part === undefined ? {} : { part }), cases };
  });
  return {
    product: await productName(cwd),
    overview: schemeOverview(text),
    commit: readKnowledgeStamp(text)?.commit ?? "",
    parts: parts.map((p) => ({
      name: p.name,
      kind: p.kind,
      responsibilities: p.responsibilities.trim(),
      citations: p.citations,
      routes: routes.filter((r) => owner(r.key, parts) === p.name).map((r) => { const page = pages.find((x) => x.route === r.key); return { route: r.key, ...(page === undefined ? {} : { title: page.title }), ...(r.file === "" ? {} : { file: r.file }) }; }),
      endpoints: handlers.filter((h) => handlerOwner(h.key) === p.name).map((h) => ({ endpoint: h.key, file: h.file })),
    })),
    connections: outline.connections.map((c) => ({ ...c, how: c.how.trim() })),
    ...parseSchemeDetails(text),
    features,
    uncovered: coverage?.uncovered.parts ?? [],
  };
}

// The page's stylesheet and script are template literals: a backtick or ${ in them is escaped.
const STYLE = `:root{--bg:#0b0e14;--panel:#10141b;--panel-line:#1c2330;--card:#161b24;--card-line:#2b3342;--fg:#e6edf3;--muted:#8b95a5;--edge:#3a4350;--chip:#1b212c;--code:#0f131a;--frontend:#60a5fa;--backend:#34d399;--datastore:#fbbf24;--thirdparty:#c084fc;--other:#94a3b8;--ok:#34d399;--bad:#f87171}
*{box-sizing:border-box}
body{margin:0;height:100vh;display:flex;flex-direction:column;overflow:hidden;background:var(--bg);color:var(--fg);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{display:flex;align-items:center;gap:18px;padding:12px 24px;border-bottom:1px solid var(--panel-line)}
header h1{font-size:15px;font-weight:600;margin:0}
header .stamp{color:var(--muted);font-size:12px;font-weight:400}
header .legend{margin-left:auto;display:flex;gap:14px;font-size:12px;color:var(--muted)}
header .tools{display:flex;align-items:center;gap:8px}
#zoom{min-width:44px;text-align:center;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:1px}
button{font:inherit;font-size:12px;color:var(--fg);background:var(--chip);border:1px solid var(--card-line);border-radius:6px;padding:5px 10px;cursor:pointer}
button:hover{border-color:var(--muted)}
main{flex:1;min-height:0;display:flex}
#stage{flex:1;min-width:0;display:flex;flex-direction:column}
#hint{color:var(--muted);font-size:12px;margin:0;padding:14px 24px 0;text-align:center}
#board{flex:1;min-height:0;position:relative;overflow:hidden;cursor:grab}
#board.drag{cursor:grabbing}
#diagram{position:absolute;left:0;top:0;transform-origin:0 0}
#diagram svg{display:block;font-family:inherit;overflow:visible}
svg text{fill:var(--fg);pointer-events:none}
.panel{fill:var(--panel);stroke:var(--panel-line)}
.head{font-size:11px;font-weight:700;letter-spacing:.1em;fill:var(--accent)}
.tier .panel{stroke:var(--card-line)}
.tier:hover .panel,.tier.on .panel{stroke:var(--accent)}
.card{fill:var(--card);stroke:var(--card-line);stroke-width:1.25}
.name{font-size:14px;font-weight:600}
.count{font-size:11px;fill:var(--muted)}
.chip{fill:var(--chip)}
.chiptext{font-size:12px;fill:var(--muted)}
.node{cursor:pointer;transition:transform .35s cubic-bezier(.2,.7,.2,1),opacity .2s}
.node .accent{fill:var(--accent)}
.back rect{fill:var(--chip);stroke:var(--card-line);stroke-width:1.25}
.back path{fill:none;stroke:var(--fg);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.back:hover rect{stroke:var(--accent)}
.node:hover .card,.node.open .card,.node.on .card{stroke:var(--accent)}
.node.open .card{fill:color-mix(in srgb,var(--accent) 12%,var(--card))}
.node:hover .card,.node.open .card{filter:drop-shadow(0 0 7px color-mix(in srgb,var(--accent) 45%,transparent))}
.edge{fill:none;stroke:var(--edge);stroke-width:1.5;stroke-linecap:round;transition:opacity .2s,stroke .2s}
.focus .node:not(.on){opacity:.3}.focus .edge:not(.on){opacity:.12}
.edge.on{stroke:var(--accent);stroke-width:2}
.elabel{opacity:0;transition:opacity .15s}.elabel.on{opacity:1}
.elabel rect{fill:var(--bg);stroke:var(--card-line);rx:4}
.elabel text{font-size:11px;fill:var(--fg)}
.k-frontend{--accent:var(--frontend)}.k-backend{--accent:var(--backend)}.k-datastore{--accent:var(--datastore)}.k-thirdparty{--accent:var(--thirdparty)}.k-other{--accent:var(--other)}
.k-thirdparty .card{stroke-dasharray:4 3}
aside{width:0;flex:none;border-left:1px solid var(--panel-line);overflow:hidden auto;transition:width .25s ease;background:#0d1118}
aside.open{width:480px}
aside .inner{width:480px;padding:22px 24px 40px}
aside h2{font-size:20px;font-weight:650;margin:0 0 4px;display:flex;align-items:center;gap:10px}
aside h2 .close{margin-left:auto}
aside h3{font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);margin:26px 0 8px}
.badge{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--accent);border:1px solid color-mix(in srgb,var(--accent) 40%,transparent);border-radius:999px;padding:2px 8px}
.about{color:#c9d1dc;margin:10px 0 0}
.src{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}.src span{font-size:11px;color:var(--muted);background:var(--chip);border-radius:4px;padding:2px 6px}
.link{display:flex;gap:10px;padding:10px 0;border-top:1px solid var(--panel-line);align-items:flex-start}
.link:first-of-type{border-top:0}
.link .who{flex:none;min-width:110px}
.who button{background:transparent;border-color:var(--card-line);padding:3px 8px;font-weight:600}
.who button::before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--accent);margin-right:6px}
.link .how{color:#c9d1dc;font-size:13px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;background:var(--code);border:1px solid var(--panel-line);border-radius:4px;padding:1px 5px}
.codes{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
table{width:100%;border-collapse:collapse;font-size:13px}
td{padding:5px 6px 5px 0;border-top:1px solid var(--panel-line);vertical-align:top}
td.r{color:var(--muted);white-space:nowrap;text-align:right;padding-right:0}
td.g{width:1.5em;white-space:nowrap}
.ok{color:var(--ok)}.bad{color:var(--bad)}.mut{color:var(--muted)}
.feature{margin:0 0 14px}.feature .t{display:flex;gap:8px;align-items:baseline;margin-bottom:4px}.feature .t b{font-weight:600}.feature .t span{color:var(--muted);font-size:12px}
.empty{color:var(--muted);font-size:13px}
.mini{margin-top:14px;background:var(--panel);border:1px solid var(--panel-line);border-radius:12px;padding:8px}`;

const SCRIPT = `const KINDS = ["frontend", "backend", "datastore", "thirdparty"];
const COLUMN = { frontend: 0, backend: 1, datastore: 2, thirdparty: 2 };
const TITLE = { frontend: "Frontend", backend: "Backend", datastore: "Datastore", thirdparty: "Third party" };
const title = (k) => TITLE[k] ?? k.charAt(0).toUpperCase() + k.slice(1);
const kclass = (k) => \`k-\${KINDS.includes(k) ? k : "other"}\`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const CARD_H = 44, CARD_GAP = 14, PAD = 16, HEAD = 32, GROUP_GAP = 26, COL_GAP = 140, MARGIN = 24, RAIL = 34, BRACKET = 48, GLYPH = 7.8, MIN_W = 200, MAX_W = 280, CHIP_H = 26, CHIP_GAP = 7, BACK_W = 28, BACK_H = 24;
const part = new Map(D.parts.map((p) => [p.name, p]));
const kinds = [...KINDS, ...D.parts.map((p) => p.kind)].filter((k, i, a) => a.indexOf(k) === i && D.parts.some((p) => p.kind === k));
const groups = kinds.map((kind) => ({ kind, column: COLUMN[kind] ?? 2, names: D.parts.filter((p) => p.kind === kind).map((p) => p.name) }));
const columns = [...new Set(groups.map((g) => g.column))].sort((a, b) => a - b).map((c) => groups.filter((g) => g.column === c));
// one barycenter pass, left to right: a part sits level with its neighbours in the column before
const linked = (n) => D.connections.flatMap((c) => (c.from === n ? [c.to] : c.to === n ? [c.from] : []));
let before = [];
for (const column of columns) {
  if (before.length) for (const g of column) g.names = g.names.map((name, i) => { const at = linked(name).map((n) => before.indexOf(n)).filter((n) => n >= 0); return { name, key: at.length ? at.reduce((a, b) => a + b, 0) / at.length : i }; }).sort((a, b) => a.key - b.key).map((x) => x.name);
  before = column.flatMap((g) => g.names);
}
const state = { expanded: new Set(), open: null };
const prev = new Map();
// The board: the diagram at a scale and a place. While it is fitted (as it opens, and after Fit) it follows the window and the diagram's size; a zoom or a drag ends that.
const MIN_K = 0.25, MAX_K = 4, FIT_MAX = 2, GLIDE = "transform .35s cubic-bezier(.2,.7,.2,1)";
const view = { k: 1, x: 0, y: 0, fitted: true, w: 0, h: 0 };
const board = document.getElementById("board");
function place(glide) {
  const el = document.getElementById("diagram");
  el.style.transition = glide ? GLIDE : "none";
  el.style.transform = \`translate(\${view.x}px,\${view.y}px) scale(\${view.k})\`;
  document.getElementById("zoom").textContent = \`\${Math.round(view.k * 100)}%\`;
}
function fit(glide) {
  const bw = board.clientWidth, bh = board.clientHeight;
  if (!bw || !bh || !view.w) return;
  view.k = Math.max(MIN_K, Math.min(FIT_MAX, bw / view.w, bh / view.h));
  view.x = (bw - view.w * view.k) / 2; view.y = (bh - view.h * view.k) / 2;
  place(glide);
}
function zoomAt(x, y, factor) {
  const k = Math.max(MIN_K, Math.min(MAX_K, view.k * factor));
  view.x = x - (x - view.x) * (k / view.k); view.y = y - (y - view.y) * (k / view.k); view.k = k; view.fitted = false;
  place(false);
}

function layout() {
  const widths = columns.map((col) => Math.min(MAX_W, Math.max(MIN_W, Math.ceil(Math.max(...col.flatMap((g) => g.names).map((n) => n.length)) * GLYPH) + 28)));
  const chipW = (n) => Math.ceil(n.length * 7.2) + 18;
  const chips = (g, w) => { const out = []; let x = 0, row = 0; for (const n of g.names) { const cw = Math.min(chipW(n), w); if (x > 0 && x + cw > w) { x = 0; row++; } out.push({ name: n, x, y: row * (CHIP_H + CHIP_GAP), w: cw }); x += cw + CHIP_GAP; } return { out, rows: row + 1 }; };
  const groupH = (g, w) => state.expanded.has(g.kind) ? 2 * PAD + HEAD + g.names.length * CARD_H + (g.names.length - 1) * CARD_GAP : 2 * PAD + HEAD + chips(g, w).rows * (CHIP_H + CHIP_GAP) - CHIP_GAP;
  const heights = columns.map((col, i) => col.reduce((s, g) => s + groupH(g, widths[i]), 0) + (col.length - 1) * GROUP_GAP);
  const H = Math.max(...heights);
  const nodes = new Map();
  const columnOf = (n) => columns.findIndex((col) => col.some((g) => g.names.includes(n)));
  const visible = (n) => (part.has(n) ? (state.expanded.has(part.get(n).kind) ? \`part:\${n}\` : \`tier:\${part.get(n).kind}\`) : null);
  const rails = D.connections.some((c) => part.has(c.from) && part.has(c.to) && Math.abs(columnOf(c.from) - columnOf(c.to)) > 1 && visible(c.from) !== visible(c.to));
  const top = MARGIN + (rails ? RAIL : 0);
  let x = MARGIN;
  const boxes = [];
  columns.forEach((col, i) => {
    const w = widths[i];
    let y = top + Math.floor((H - heights[i]) / 2);
    for (const g of col) {
      const h = groupH(g, w);
      const open = state.expanded.has(g.kind);
      const id = \`tier:\${g.kind}\`;
      if (!open) {
        const c = chips(g, w);
        nodes.set(id, { id, kind: g.kind, tier: true, x, y, w: w + 2 * PAD, h, column: i, box: \`<rect class="panel" width="\${w + 2 * PAD}" height="\${h}" rx="14"/><text class="head" x="\${PAD}" y="\${PAD + 12}">\${esc(title(g.kind).toUpperCase())}</text><text class="count" x="\${w + PAD}" y="\${PAD + 12}" text-anchor="end">\${g.names.length} part\${g.names.length === 1 ? "" : "s"} ›</text>\${c.out.map((ch) => \`<rect class="chip" x="\${PAD + ch.x}" y="\${PAD + HEAD + ch.y}" width="\${ch.w}" height="\${CHIP_H}" rx="6"/><text class="chiptext" x="\${PAD + ch.x + ch.w / 2}" y="\${PAD + HEAD + ch.y + CHIP_H / 2}" dy="0.35em" text-anchor="middle">\${esc(ch.name)}</text>\`).join("")}\` });
      } else {
        boxes.push(\`<g class="\${kclass(g.kind)}" transform="translate(\${x},\${y})"><rect class="panel" width="\${w + 2 * PAD}" height="\${h}" rx="14"/><text class="head" x="\${PAD}" y="\${PAD + 12}">\${esc(title(g.kind).toUpperCase())}</text><g class="node tier back" data-id="\${esc(id)}" transform="translate(\${w + PAD - BACK_W},\${PAD - 5})"><title>Collapse</title><rect width="\${BACK_W}" height="\${BACK_H}" rx="6"/><path d="M\${BACK_W / 2 + 2.5},7L\${BACK_W / 2 - 2.5},\${BACK_H / 2}L\${BACK_W / 2 + 2.5},\${BACK_H - 7}"/></g></g>\`);
        g.names.forEach((name, n) => {
          const cy = y + PAD + HEAD + n * (CARD_H + CARD_GAP);
          nodes.set(\`part:\${name}\`, { id: \`part:\${name}\`, kind: g.kind, name, x: x + PAD, y: cy, w, h: CARD_H, column: i, box: \`<rect class="card" width="\${w}" height="\${CARD_H}" rx="10"/><circle class="accent" cx="16" cy="\${CARD_H / 2}" r="3.5"/><text class="name" x="\${w / 2 + 6}" y="\${CARD_H / 2}" dy="0.35em" text-anchor="middle">\${esc(name)}</text>\` });
        });
      }
      y += h + GROUP_GAP;
    }
    x += w + 2 * PAD + COL_GAP;
  });
  const W = x - COL_GAP + MARGIN;
  const total = top + H + (rails ? RAIL : 0) + MARGIN;
  const pairs = new Map();
  for (const c of D.connections) {
    const a0 = nodes.get(visible(c.from)), b0 = nodes.get(visible(c.to));
    if (!a0 || !b0 || a0 === b0) continue;
    const ahead = a0.column < b0.column || (a0.column === b0.column && a0.y < b0.y);
    const [a, b] = ahead ? [a0, b0] : [b0, a0];
    const key = \`\${a.id}|\${b.id}\`;
    const p = pairs.get(key) ?? { a, b, forward: false, backward: false, count: 0, labels: [] };
    p[ahead ? "forward" : "backward"] = true; p.count++; p.labels.push(...c.endpoints);
    pairs.set(key, p);
  }
  const rail = { top: top - RAIL / 2, bottom: top + H + RAIL / 2 };
  const path = (a, b) => {
    const ax = a.x + a.w, ay = a.y + a.h / 2, bx = b.x, by = b.y + b.h / 2;
    if (a.column === b.column) {
      if (b.y - a.y - a.h <= CARD_GAP) return { d: \`M\${a.x + a.w / 2},\${a.y + a.h}L\${b.x + b.w / 2},\${b.y}\`, lx: a.x + a.w / 2 + 10, ly: (a.y + a.h + b.y) / 2, anchor: "start" };
      return { d: \`M\${ax},\${ay}C\${ax + BRACKET},\${ay} \${ax + BRACKET},\${by} \${ax},\${by}\`, lx: ax + BRACKET * 0.8, ly: (ay + by) / 2, anchor: "start" };
    }
    const k = COL_GAP / 2;
    if (b.column === a.column + 1) return { d: \`M\${ax},\${ay}C\${ax + k},\${ay} \${bx - k},\${by} \${bx},\${by}\`, lx: (ax + bx) / 2, ly: (ay + by) / 2, anchor: "middle" };
    const y = ay + by < 2 * top + H ? rail.top : rail.bottom;
    const g1 = ax + k, g2 = bx - k, q = k / 2;
    return { d: \`M\${ax},\${ay}C\${ax + q},\${ay} \${g1 - q},\${y} \${g1},\${y}L\${g2},\${y}C\${g2 + q},\${y} \${bx - q},\${by} \${bx},\${by}\`, lx: (g1 + g2) / 2, ly: y, anchor: "middle" };
  };
  const edges = [...pairs.values()].map((p) => {
    const r = path(p.a, p.b);
    const label = p.labels.length ? [...new Set(p.labels)].slice(0, 3).join(", ") + (new Set(p.labels).size > 3 ? ", …" : "") : p.count > 1 ? \`\${p.count} connections\` : "";
    const lw = label.length * 6.6 + 12;
    const lx = r.anchor === "middle" ? r.lx - lw / 2 : r.lx;
    return \`<g class="\${kclass(p.a.kind)}"><path class="edge" data-a="\${esc(p.a.id)}" data-b="\${esc(p.b.id)}" d="\${r.d}"\${p.forward ? ' marker-end="url(#arrow)"' : ""}\${p.backward ? ' marker-start="url(#arrow)"' : ""}/>\${label ? \`<g class="elabel" data-a="\${esc(p.a.id)}" data-b="\${esc(p.b.id)}"><rect x="\${lx}" y="\${r.ly - 10}" width="\${lw}" height="20"/><text x="\${lx + lw / 2}" y="\${r.ly}" dy="0.35em" text-anchor="middle">\${esc(label)}</text></g>\` : ""}</g>\`;
  });
  return { W, total, nodes, boxes, edges };
}

function render() {
  const { W, total, nodes, boxes, edges } = layout();
  const svg = \`<svg width="\${W}" height="\${total}" viewBox="0 0 \${W} \${total}"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,1.5L9,5L0,8.5z" fill="context-stroke"/></marker></defs>\${boxes.join("")}\${edges.join("")}\${[...nodes.values()].map((n) => \`<g class="node \${n.tier ? "tier" : ""} \${kclass(n.kind)}\${state.open === n.name ? " open" : ""}" data-id="\${esc(n.id)}" transform="translate(\${n.x},\${n.y})">\${n.box}</g>\`).join("")}</svg>\`;
  const el = document.getElementById("diagram");
  el.innerHTML = svg;
  view.w = W; view.h = total;
  if (view.fitted) fit(prev.size > 0);
  // every node still on screen slides from where it was
  for (const g of el.querySelectorAll("g.node")) {
    const n = nodes.get(g.dataset.id), was = prev.get(g.dataset.id);
    if (n && was && (was.x !== n.x || was.y !== n.y)) { g.style.transition = "none"; g.setAttribute("transform", \`translate(\${was.x},\${was.y})\`); g.getBoundingClientRect(); g.style.transition = ""; g.setAttribute("transform", \`translate(\${n.x},\${n.y})\`); }
  }
  prev.clear(); for (const n of nodes.values()) prev.set(n.id, { x: n.x, y: n.y });
}

const stage = document.getElementById("diagram");
new ResizeObserver(() => { if (view.fitted) fit(false); }).observe(board);
// A scroll or a pinch (which arrives as a scroll with ctrlKey, in finer steps) zooms about the pointer; a line-mode wheel counts lines.
board.addEventListener("wheel", (e) => {
  e.preventDefault();
  const r = board.getBoundingClientRect();
  zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * (e.deltaMode === 1 ? 33 : 1) * (e.ctrlKey ? 0.01 : 0.002)));
}, { passive: false });
// ponytail: a mouse or a pen drags the board; a finger keeps the browser's own scroll and pinch. Two-pointer pinch on the board when someone reads a scheme on a tablet.
let drag = null, dragged = false;
board.addEventListener("pointerdown", (e) => { dragged = false; if (e.button === 0 && e.pointerType !== "touch") drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y }; });
board.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!dragged && Math.hypot(dx, dy) < 4) return;
  if (!dragged) { dragged = true; board.setPointerCapture(e.pointerId); board.classList.add("drag"); }
  view.x = drag.vx + dx; view.y = drag.vy + dy; view.fitted = false;
  place(false);
});
for (const type of ["pointerup", "pointercancel"]) board.addEventListener(type, () => { drag = null; board.classList.remove("drag"); });
// The click that ends a drag opens nothing.
board.addEventListener("click", (e) => { if (dragged) { dragged = false; e.stopPropagation(); } }, true);
const centre = (factor) => zoomAt(board.clientWidth / 2, board.clientHeight / 2, factor);
document.getElementById("zoomIn").onclick = () => centre(1.25);
document.getElementById("zoomOut").onclick = () => centre(0.8);
document.getElementById("fit").onclick = () => { view.fitted = true; fit(true); };
stage.addEventListener("click", (e) => {
  const g = e.target.closest("g.node"); if (!g) return;
  const id = g.dataset.id;
  if (id.startsWith("tier:")) { const k = id.slice(5); state.expanded.has(k) ? state.expanded.delete(k) : state.expanded.add(k); render(); }
  else openPart(id.slice(5));
});
stage.addEventListener("mouseover", (e) => {
  const g = e.target.closest("g.node"); if (!g) return;
  const id = g.dataset.id, svg = stage.querySelector("svg");
  svg.classList.add("focus"); g.classList.add("on");
  for (const edge of svg.querySelectorAll(".edge, .elabel")) if (edge.dataset.a === id || edge.dataset.b === id) { edge.classList.add("on"); const other = edge.dataset.a === id ? edge.dataset.b : edge.dataset.a; svg.querySelector(\`g.node[data-id="\${esc(other)}"]\`)?.classList.add("on"); }
});
stage.addEventListener("mouseout", (e) => { if (!e.target.closest("g.node")) return; const svg = stage.querySelector("svg"); svg.classList.remove("focus"); for (const x of svg.querySelectorAll(".on")) x.classList.remove("on"); });
document.getElementById("expand").onclick = () => { kinds.forEach((k) => state.expanded.add(k)); render(); };
document.getElementById("collapse").onclick = () => { state.expanded.clear(); render(); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });

const GLYPHS = { written: ["✓", "ok"], planned: ["○", "mut"], skipped: ["–", "mut"], "needs-human": ["✗", "bad"], unplanned: ["?", "mut"] };
function closeDrawer() { state.open = null; document.getElementById("drawer").classList.remove("open"); render(); }
function openPart(name) {
  const p = part.get(name); if (!p) return;
  state.open = name;
  if (!state.expanded.has(p.kind)) state.expanded.add(p.kind);
  render();
  const out = D.connections.filter((c) => c.from === name), inc = D.connections.filter((c) => c.to === name);
  const who = (n) => \`<span class="who \${kclass(part.get(n)?.kind ?? "other")}"><button data-part="\${esc(n)}">\${esc(n)}</button></span>\`;
  const codes = (xs) => xs.length ? \`<div class="codes">\${xs.map((x) => \`<code>\${esc(x)}</code>\`).join("")}</div>\` : "";
  const link = (c, other) => \`<div class="link">\${who(other)}<div><div class="how">\${esc(c.how || "Described in the scheme.")}</div>\${codes(c.endpoints)}</div></div>\`;
  const features = D.features.filter((f) => f.part === name);
  const tests = features.map((f) => { const written = f.cases.filter((t) => t.status === "written").length; return \`<div class="feature"><div class="t"><b>\${esc(f.title)}</b><span>\${written} of \${f.cases.filter((t) => t.status !== "unplanned").length} written</span></div><table>\${f.cases.map((t) => { const [g, cls] = GLYPHS[t.status] ?? ["?", "mut"]; return \`<tr><td class="g \${cls}">\${g}</td><td>\${t.id ? \`<code>\${esc(t.id)}</code> \` : ""}\${esc(t.title)}</td><td class="r">\${t.priority ?? ""}\${t.lastRun ? \` · <span class="\${t.lastRun.result === "passed" ? "ok" : t.lastRun.result === "failed" ? "bad" : "mut"}">\${esc(t.lastRun.result)}</span> \${esc(t.lastRun.at.slice(0, 10))}\` : " · never ran"}</td></tr>\`; }).join("")}</table></div>\`; }).join("");
  const uncovered = D.uncovered.find((u) => u.name === name);
  const entities = p.kind === "datastore" ? D.entities : [];
  const neighbours = (xs, side) => xs.map((n, i) => { const k = part.get(n)?.kind ?? "other"; return \`<g class="node mini \${kclass(k)}" data-part="\${esc(n)}" transform="translate(\${side === "l" ? 8 : 300},\${8 + i * 44})"><rect class="card" width="124" height="34" rx="8"/><circle class="accent" cx="13" cy="17" r="3"/><text class="name" x="68" y="17" dy="0.35em" text-anchor="middle" style="font-size:12px">\${esc(n.length > 15 ? n.slice(0, 14) + "…" : n)}</text></g>\`; }).join("");
  const ins = [...new Set(inc.map((c) => c.from))], outs = [...new Set(out.map((c) => c.to))];
  const rows = Math.max(ins.length, outs.length, 1);
  const mh = 16 + rows * 44 - 10, cy = mh / 2;
  const mini = \`<svg width="432" height="\${mh}" viewBox="0 0 432 \${mh}"><defs><marker id="marrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,1.5L9,5L0,8.5z" fill="context-stroke"/></marker></defs>\${ins.map((n, i) => \`<path class="edge on \${kclass(part.get(n)?.kind ?? "other")}" d="M132,\${8 + i * 44 + 17}C166,\${8 + i * 44 + 17} 158,\${cy} 192,\${cy}" marker-end="url(#marrow)"/>\`).join("")}\${outs.map((n, i) => \`<path class="edge on \${kclass(p.kind)}" d="M240,\${cy}C274,\${cy} 266,\${8 + i * 44 + 17} 300,\${8 + i * 44 + 17}" marker-end="url(#marrow)"/>\`).join("")}\${neighbours(ins, "l")}\${neighbours(outs, "r")}<g class="node open \${kclass(p.kind)}" transform="translate(154,\${cy - 20})"><rect class="card" width="124" height="40" rx="10"/><circle class="accent" cx="14" cy="20" r="3.5"/><text class="name" x="68" y="20" dy="0.35em" text-anchor="middle">\${esc(p.name.length > 14 ? p.name.slice(0, 13) + "…" : p.name)}</text></g></svg>\`;
  document.getElementById("drawerInner").innerHTML = \`<h2 class="\${kclass(p.kind)}">\${esc(p.name)} <span class="badge">\${esc(title(p.kind))}</span><button class="close" id="close">Close</button></h2><p class="about">\${esc(p.responsibilities)}</p><div class="src">\${p.citations.map((s) => \`<span>\${esc(s)}</span>\`).join("")}</div><div class="mini">\${mini}</div>\${out.length ? \`<h3>Talks to</h3>\${out.map((c) => link(c, c.to)).join("")}\` : ""}\${inc.length ? \`<h3>Called by</h3>\${inc.map((c) => link(c, c.from)).join("")}\` : ""}\${p.routes.length ? \`<h3>Pages and routes</h3><table>\${p.routes.map((r) => \`<tr><td><code>\${esc(r.route)}</code></td><td class="mut">\${esc(r.title ?? r.file ?? "")}</td></tr>\`).join("")}</table>\` : ""}\${p.endpoints.length ? \`<h3>Endpoints it serves</h3><table>\${p.endpoints.map((e) => \`<tr><td><code>\${esc(e.endpoint)}</code></td><td class="mut">\${esc(e.file)}</td></tr>\`).join("")}</table>\` : ""}\${entities.length ? \`<h3>Entities</h3><table>\${entities.map((e) => \`<tr><td><b>\${esc(e.name)}</b></td><td class="mut">\${esc(e.description)}</td></tr>\`).join("")}</table>\` : ""}<h3>Tests</h3>\${tests || \`<p class="empty">\${uncovered ? esc(uncovered.reason) : "No plan feature is anchored to this part."}</p>\`}\`;
  const drawer = document.getElementById("drawer");
  drawer.classList.add("open");
  drawer.scrollTop = 0;
  document.getElementById("close").onclick = closeDrawer;
  for (const b of drawer.querySelectorAll("[data-part]")) b.addEventListener("click", () => openPart(b.dataset.part));
}
render();`;

/** One self-contained page, dark, no external asset: the data embedded as JSON (a `<` escaped, so no text can close the script). */
export function renderSchemePage(d: SchemeData): string {
  const data = JSON.stringify(d).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Scheme: ${esc(d.product)}</title><style>${STYLE}</style></head>
<body>
<header><h1>${esc(d.product)} <span class="stamp">· scheme${d.commit === "" ? "" : ` · knowledge ${esc(d.commit)}`}</span></h1><div class="tools"><button id="expand">Expand all</button><button id="collapse">Collapse all</button></div><div class="tools"><button id="zoomOut" aria-label="Zoom out">−</button><span id="zoom">100%</span><button id="zoomIn" aria-label="Zoom in">+</button><button id="fit">Fit</button></div><div class="legend"><span><i class="dot" style="background:var(--frontend)"></i>Frontend</span><span><i class="dot" style="background:var(--backend)"></i>Backend</span><span><i class="dot" style="background:var(--datastore)"></i>Datastore</span><span><i class="dot" style="background:var(--thirdparty)"></i>Third party</span></div></header>
<main><div id="stage"><p id="hint">Click a tier to open its parts, a part for what it does, who it talks to, its pages, endpoints and tests. Hover anything to see its connections. Scroll to zoom, drag to move.</p><div id="board"><div id="diagram"></div></div></div><aside id="drawer"><div class="inner" id="drawerInner"></div></aside></main>
<script>const D = ${data};
${SCRIPT}</script>
</body>
</html>
`;
}

/** Write the page when the scheme has parts and the page changed; false without a scheme. */
export async function writeSchemePage(cwd: string, coverage?: Coverage): Promise<boolean> {
  const d = await schemeData(cwd, coverage);
  if (d === undefined) return false;
  const html = renderSchemePage(d);
  const file = join(cwd, SCHEME_PAGE);
  if ((await readFile(file, "utf8").catch(() => "")) !== html) await writeFile(file, html);
  return true;
}
