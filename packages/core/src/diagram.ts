import type { SchemeOutline } from "./dissect/scheme.ts";

/** README.md's picture of the parts, next to the scheme it draws: written with the README block and committed with it. */
export const SCHEME_IMAGE = ".omniqa/knowledge/scheme.svg";

const KIND_TITLE: Record<string, string> = { frontend: "Frontend", backend: "Backend", datastore: "Datastore", thirdparty: "Third party" };
/** `Third party` for thirdparty, else the kind with its first letter up. */
export const kindTitle = (kind: string): string => KIND_TITLE[kind] ?? `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;

// Three columns, left to right: what users touch, what serves them, what that reads and calls. Datastores and third parties
// share the last column, so a backend's arrows to its data and its services never cross a column; a kind outside the four
// (a hand-edited scheme) joins the last column as a group of its own.
const COLUMN: Record<string, number> = { frontend: 0, backend: 1, datastore: 2, thirdparty: 2 };
const KIND_ORDER = ["frontend", "backend", "datastore", "thirdparty"];

const CARD_H = 40;
const CARD_GAP = 16;
const PAD = 12;
const HEAD = 26;
const GROUP_GAP = 20;
const COLUMN_GAP = 84;
const MARGIN = 16;
const RAIL = 28;
const BRACKET = 36;
const MIN_W = 140;
const MAX_W = 240;
// ponytail: an image cannot measure text, so a 13px semibold system font is taken at this average glyph width; a name wider than the widest card ends in an ellipsis.
const GLYPH = 7.4;

// Dark by default, light where the system prefers it: the panel, card, name and arrow colors of each theme, then an accent per kind for the heading and the dot.
const NEUTRAL = [
  ".panel{fill:#10141b;stroke:#1c2330}.card{fill:#161b24;stroke:#2b3342}.name{fill:#e6edf3}.edge{stroke:#3a4350}#arrow path{fill:#3a4350}",
  ".panel{fill:#f6f8fa;stroke:#d0d7de}.card{fill:#ffffff;stroke:#d0d7de}.name{fill:#1f2328}.edge{stroke:#8c959f}#arrow path{fill:#8c959f}",
];
const ACCENT: Record<string, [string, string]> = { frontend: ["#60a5fa", "#0969da"], backend: ["#34d399", "#1a7f37"], datastore: ["#fbbf24", "#9a6700"], thirdparty: ["#c084fc", "#8250df"], other: ["#94a3b8", "#57606a"] };

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fit = (name: string, w: number): string => (name.length * GLYPH <= w - 20 ? name : `${name.slice(0, Math.max(1, Math.floor((w - 20) / GLYPH) - 1))}…`);
const accents = (theme: 0 | 1): string => Object.entries(ACCENT).map(([k, a]) => `.k-${k} .accent{fill:${a[theme]}}`).join("");
const STYLE = `text{font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}.head{font-size:11px;font-weight:700;letter-spacing:.1em}.name{font-size:13px;font-weight:600}.panel{stroke-width:1}.card{stroke-width:1.25}.k-thirdparty .card{stroke-dasharray:4 3}.edge{fill:none;stroke-width:1.5;stroke-linecap:round}${NEUTRAL[0]}${accents(0)}@media (prefers-color-scheme:light){${NEUTRAL[1]}${accents(1)}}`;

interface Card { name: string; column: number; x: number; y: number; w: number }

/** A group's panel: its heading, its cards and the gaps between, padded. */
const groupH = (cards: number): number => 2 * PAD + HEAD + cards * CARD_H + (cards - 1) * CARD_GAP;

/**
 * The picture of a scheme, an SVG that scales with the page: the parts as cards in columns grouped by kind, an arrow per
 * connection with its head at the part called (one arrow with two heads for a pair, none to a part the scheme does not
 * list), dark unless the viewer's system prefers light. Empty without parts.
 */
export function renderSchemeSvg(o: SchemeOutline, title = "How the parts connect"): string {
  if (o.parts.length === 0) return "";
  const kinds = [...KIND_ORDER, ...o.parts.map((p) => p.kind)].filter((k, i, all) => all.indexOf(k) === i && o.parts.some((p) => p.kind === k));
  const groups = kinds.map((kind) => ({ kind, column: COLUMN[kind] ?? 2, names: [...new Set(o.parts.filter((p) => p.kind === kind).map((p) => p.name))] }));
  const columns = [...new Set(groups.map((g) => g.column))].toSorted((a, b) => a - b).map((c) => groups.filter((g) => g.column === c));
  // ponytail: one barycenter pass, left to right: a card settles level with its neighbours in the column before; sweeping back and forth would untangle more.
  const linked = (name: string): string[] => o.connections.flatMap((c) => (c.from === name ? [c.to] : c.to === name ? [c.from] : []));
  let before: string[] = [];
  for (const column of columns) {
    if (before.length > 0) {
      for (const g of column) {
        const key = (name: string, i: number): number => {
          const at = linked(name).map((n) => before.indexOf(n)).filter((n) => n >= 0);
          return at.length === 0 ? i : at.reduce((a, b) => a + b, 0) / at.length;
        };
        g.names = g.names.map((name, i) => ({ name, key: key(name, i) })).toSorted((a, b) => a.key - b.key).map((x) => x.name);
      }
    }
    before = column.flatMap((g) => g.names);
  }
  const columnOf = new Map(columns.flatMap((column, i) => column.flatMap((g) => g.names.map((n) => [n, i] as const))));
  const links = o.connections.filter((c) => columnOf.has(c.from) && columnOf.has(c.to) && c.from !== c.to);
  const rails = links.some((c) => Math.abs((columnOf.get(c.from) as number) - (columnOf.get(c.to) as number)) > 1);
  // The widest name plus the padding and the dot's room, within bounds.
  const widths = columns.map((column) => Math.min(MAX_W, Math.max(MIN_W, Math.ceil(Math.max(...column.flatMap((g) => g.names).map((n) => n.length)) * GLYPH) + 40)));
  const heights = columns.map((column) => column.reduce((s, g) => s + groupH(g.names.length), 0) + (column.length - 1) * GROUP_GAP);
  const top = MARGIN + (rails ? RAIL : 0);
  const H = Math.max(...heights);
  const cards = new Map<string, Card>();
  const boxes: string[] = [];
  let x = MARGIN;
  columns.forEach((column, i) => {
    const w = widths[i] as number;
    let y = top + Math.floor((H - (heights[i] as number)) / 2);
    for (const g of column) {
      boxes.push(`<g class="k-${ACCENT[g.kind] === undefined ? "other" : g.kind}">`, `<rect class="panel" x="${x}" y="${y}" width="${w + 2 * PAD}" height="${groupH(g.names.length)}" rx="12"/>`, `<text class="head accent" x="${x + PAD}" y="${y + PAD + 11}">${esc(kindTitle(g.kind).toUpperCase())}</text>`);
      g.names.forEach((name, n) => {
        const cy = y + PAD + HEAD + n * (CARD_H + CARD_GAP);
        cards.set(name, { name, column: i, x: x + PAD, y: cy, w });
        boxes.push(`<rect class="card" x="${x + PAD}" y="${cy}" width="${w}" height="${CARD_H}" rx="8"/>`, `<text class="name" x="${x + PAD + w / 2 + 6}" y="${cy + CARD_H / 2}" dy="0.35em" text-anchor="middle">${esc(fit(name, w - 12))}</text>`, `<circle class="dot accent" cx="${x + PAD + 16}" cy="${cy + CARD_H / 2}" r="3.5"/>`);
      });
      boxes.push("</g>");
      y += groupH(g.names.length) + GROUP_GAP;
    }
    x += w + 2 * PAD + COLUMN_GAP;
  });
  const W = x - COLUMN_GAP + MARGIN;
  const total = top + H + (rails ? RAIL : 0) + MARGIN;
  // One arrow per pair of parts, `a` the left or upper one: a connection each way gives it two heads.
  const pairs = new Map<string, { a: Card; b: Card; forward: boolean; backward: boolean }>();
  for (const c of links) {
    const from = cards.get(c.from) as Card;
    const to = cards.get(c.to) as Card;
    const ahead = from.column < to.column || (from.column === to.column && from.y < to.y);
    const [a, b] = ahead ? [from, to] : [to, from];
    const pair = pairs.get(`${a.name}\n${b.name}`) ?? { a, b, forward: false, backward: false };
    if (ahead) pair.forward = true;
    else pair.backward = true;
    pairs.set(`${a.name}\n${b.name}`, pair);
  }
  const rail = { top: top - RAIL / 2, bottom: top + H + RAIL / 2 };
  /** From a's right to b's left: an S-curve to the next column; within a column a straight drop between neighbours, else a bracket on the right; over a column, along a rail. */
  const path = (a: Card, b: Card): string => {
    const [ax, ay, bx, by] = [a.x + a.w, a.y + CARD_H / 2, b.x, b.y + CARD_H / 2];
    if (a.column === b.column) {
      if (b.y - a.y - CARD_H <= CARD_GAP) return `M${a.x + a.w / 2},${a.y + CARD_H}L${b.x + b.w / 2},${b.y}`;
      return `M${ax},${ay}C${ax + BRACKET},${ay} ${ax + BRACKET},${by} ${ax},${by}`;
    }
    const k = COLUMN_GAP / 2;
    if (b.column === a.column + 1) return `M${ax},${ay}C${ax + k},${ay} ${bx - k},${by} ${bx},${by}`;
    // ponytail: an arrow over a column runs along a rail above or below the picture, whichever is nearer, rather than through the cards between.
    const y = ay + by < 2 * top + H ? rail.top : rail.bottom;
    const [g1, g2, q] = [ax + k, bx - k, k / 2];
    return `M${ax},${ay}C${ax + q},${ay} ${g1 - q},${y} ${g1},${y}L${g2},${y}C${g2 + q},${y} ${bx - q},${by} ${bx},${by}`;
  };
  const edges = [...pairs.values()].map((p) => `<path class="edge" d="${path(p.a, p.b)}"${p.forward ? ' marker-end="url(#arrow)"' : ""}${p.backward ? ' marker-start="url(#arrow)"' : ""}/>`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${total}" viewBox="0 0 ${W} ${total}" role="img" aria-label="${esc(title)}">`,
    `<title>${esc(title)}</title>`,
    `<style>${STYLE}</style>`,
    '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,1.5L9,5L0,8.5z"/></marker></defs>',
    ...edges,
    ...boxes,
    "</svg>",
    "",
  ].join("\n");
}
