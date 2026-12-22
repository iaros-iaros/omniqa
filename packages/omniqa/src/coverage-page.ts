import { CASE_TYPES, COVERAGE_STATUSES, featureFacts, fileKind, PRIORITIES, testFacts, TIERS, type CaseType, type Coverage, type CoverageStatus, type CoverageSuite, type CoverageTest, type Tier } from "@omniqa/core";
import { CARDS_SCRIPT, esc, htmlPage } from "./page.ts";

export interface CoveragePageOptions {
  /** With an Add test form per feature (a server answers it); false for a static view. */
  interactive: boolean;
  /** Shown under the summary. */
  message?: string;
}

/** On top of the shared stylesheet (page.ts): the status toggles of the summary, a group as a panel that folds, the columns of a test, the Add test form and the panels of the uncovered list. */
const CSS = `.summary{grid-template-columns:minmax(230px,1fr) 1.5fr 1fr 1.2fr}
.summary .sub{margin-top:8px;font-size:12.5px;color:var(--muted)}
.summary .eyebrow+.pairs+.eyebrow{display:block;margin-top:14px}
a.pairs{color:inherit;text-decoration:none}a.pairs:hover b{text-decoration:underline}
.toggle b{font-weight:600;color:var(--fg)}
.toggles{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px}
h2.part{display:flex;align-items:center;gap:10px;margin:30px 2px 0;font-size:13px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--soft)}
h2.part .kind{font-size:11px;font-weight:600;letter-spacing:.06em;color:var(--muted);border:1px solid var(--edge);border-radius:999px;padding:1px 8px}
.adder>summary{padding:9px 14px;border-top:1px solid var(--line);font-size:12.5px;color:var(--muted);cursor:pointer;list-style:none}
.adder>summary::-webkit-details-marker{display:none}
.adder>summary::before{content:"+ "}
.adder>summary:hover,.adder[open]>summary{color:var(--fg)}
.adder[open]>summary{display:none}
.file{padding:9px 14px;border-top:1px solid var(--line);font-size:12.5px;color:var(--soft);background:color-mix(in srgb,var(--bg) 45%,var(--panel))}
.file+table th{border-top:0;padding-top:2px}
col.c-state{width:134px}col.c-line{width:56px}col.c-steps{width:62px}col.c-run{width:140px}
td.num,td.line{padding-top:13px;font-size:12.5px;color:var(--muted)}
.run{display:inline-flex;align-items:center;gap:7px;height:22px;font-size:12.5px;color:var(--muted);white-space:nowrap}
.run.passed,.run.failed{color:var(--soft)}
.run.passed::before,.run.failed::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--ok)}
.run.failed::before{background:var(--bad)}
.status.unplanned::before{box-shadow:inset 0 0 0 1.5px var(--tag)}
.status small{font-size:11.5px;color:var(--muted)}
.tag{font-size:12px;color:var(--tag);white-space:nowrap}
.pre{overflow-wrap:anywhere}
.pre .tag{margin-right:8px}
form.add{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:12px 14px;border-top:1px solid var(--line);background:color-mix(in srgb,var(--bg) 45%,var(--panel))}
form.add .eyebrow{margin-right:4px}
form.add input[type=text],form.add select{height:32px;padding:0 10px;border:1px solid var(--edge);border-radius:8px;background:var(--code);color:var(--fg);font:inherit;font-size:13px}
form.add input[name=title]{flex:2 1 300px}form.add input[name=note]{flex:1 1 200px}
form.add input::placeholder{color:#5c6675}
form.add button{height:32px}
form.add button[type=submit]{border-color:var(--accent);background:var(--accent);color:#06101f}
.result{flex-basis:100%;margin:2px 0 0;font-size:12.5px;white-space:pre-line}
.panel{margin-top:14px}
.panel>h3{display:flex;align-items:baseline;gap:8px;margin:0;padding:12px 14px;font-size:14px;font-weight:600}
.panel>h3 b{font-weight:600;color:var(--muted)}
.panel .none{margin:0;padding:0 14px 14px;font-size:13px;color:var(--muted)}
.panel td{font-size:13px;color:var(--soft)}.panel td:first-child{color:var(--fg)}
.panel th:nth-child(1){width:26%}.panel th:nth-child(2){width:18%}`;

/** Under 900px a test's block starts with its id and title; its line and steps say what they are. */
const NARROW = `td.id{order:-2}td.case{order:-1}
td.line:not(:empty)::before{content:"line "}td.num::before{content:"steps "}td.num,td.line{padding-top:0}
.panel td:first-child{flex-basis:100%}`;

const WORD: Record<CoverageStatus, string> = { written: "written", planned: "planned", skipped: "skipped", "needs-human": "needs a human", unplanned: "unplanned" };

/**
 * One test of a group: its status (with what testFacts adds to it: a draft on disk, a fixme), its id, its title with the tags it
 * carries besides its group's under it and, whole, why it needs a human, then its priority as a label, its line in the file, its
 * recorded steps and its last run. Its tier, its kind and its first tag are where it stands.
 */
const row = (t: CoverageTest, own: string | undefined): string => {
  const extra = (testFacts(t).split(" · ")[0] as string).slice(WORD[t.status].length).trim();
  const also = t.tags.filter((x) => x !== own).map((x) => `<span class="tag mono">${esc(x)}</span>`).join("");
  return [
    `<tr data-status="${esc(t.status)}">`,
    `<td class="meta"><span class="status ${t.status}">${WORD[t.status]}${extra === "" ? "" : ` <small>${esc(extra)}</small>`}</span></td>`,
    `<td class="id mono">${esc(t.id ?? "")}</td>`,
    `<td class="case">${esc(t.title)}${also === "" ? "" : `<div class="pre"><b>Also</b>${also}</div>`}${t.reason === undefined ? "" : `<div class="pre"><b>Why</b>${esc(t.reason)}</div>`}</td>`,
    `<td class="meta">${t.priority === undefined ? "" : `<span class="chip ${t.priority.toLowerCase()}">${t.priority}</span>`}</td>`,
    `<td class="meta line mono">${t.file === undefined ? "" : esc(String(t.line ?? ""))}</td>`,
    `<td class="meta num">${t.recordedSteps}</td>`,
    `<td class="meta">${t.lastRun === undefined ? '<span class="run">never ran</span>' : `<span class="run ${esc(t.lastRun.result)}">${esc(t.lastRun.result)} ${esc(t.lastRun.at.slice(0, 10))}</span>`}</td>`,
    "</tr>",
  ].join("");
};

/**
 * A group of a tier and a kind: the tests whose first tag is `tag`, or, where a test has none, the tests of its feature, by test
 * file. `titles` are the features its tests come from, and `suite` the first of them the plan has: where Add test adds a case.
 */
interface Group {
  tag?: string;
  titles: string[];
  suite?: string;
  files: CoverageSuite[];
}

/** Add test in a group, behind a line that unfolds it: the case joins the group's suite on the tier and with the kind and the tag of where the form stands. */
const form = (g: Group, tier: Tier, type: CaseType): string => [
  '<details class="adder"><summary>Add test</summary>',
  `<form class="add" data-suite="${esc(g.suite as string)}" data-tier="${tier}" data-type="${type}"${g.tag === undefined ? "" : ` data-tag="${esc(g.tag)}"`}>`,
  '<span class="eyebrow">Add test</span>',
  '<input type="text" name="title" placeholder="One sentence: the actor and the outcome, e.g. A guest sees the footer links" required>',
  `<select name="priority" aria-label="Priority">${PRIORITIES.map((p) => `<option${p === "P1" ? " selected" : ""}>${p}</option>`).join("")}</select>`,
  '<input type="text" name="note" placeholder="note: a precondition or a hint for the writer">',
  '<button type="submit">Apply</button>',
  '<p class="result muted" hidden></p>',
  "</form>",
  "</details>",
].join("\n");

const COLS = '<colgroup><col class="c-state"><col class="c-id"><col><col class="c-prio"><col class="c-line"><col class="c-steps"><col class="c-run"></colgroup>';
const HEAD = "<thead><tr><th>Status</th><th>Id</th><th>Case</th><th>Priority</th><th>Line</th><th>Steps</th><th>Last run</th></tr></thead>";

/** A group as a panel that folds, shut unless it is its kind's one group: its tag and the features its tests come from, its counts, a table per test file, and its Add test form where a case can be planned there (an e2e or api group of a plan suite). */
function panel(g: Group, tier: Tier | undefined, type: CaseType, interactive: boolean, alone: boolean): string {
  return [
    `<details class="group"${alone ? " open" : ""}><summary>${g.tag === undefined ? "" : `<span class="slug mono">${esc(g.tag)}</span>`}<span class="name">${esc(g.titles.join(" · "))}</span><span class="tally">${esc(featureFacts({ slug: "", title: "", unplanned: false, routes: [], suites: g.files }))}</span></summary>`,
    ...g.files.flatMap((f) => [
      `<div class="file mono">${esc(f.file)}</div>`,
      `<table>${COLS}${HEAD}<tbody>`,
      ...f.tests.map((t) => row(t, g.tag)),
      "</tbody></table>",
    ]),
    ...(interactive && g.suite !== undefined && tier !== undefined ? [form(g, tier, type)] : []),
    "</details>",
  ].join("\n");
}

/** The coverage as the tests stand in their folders: the tiers (last, the tests of files outside both tier folders), the kinds of each, the groups of each in the plan's order. */
function tree(c: Coverage): { tier: Tier | undefined; kinds: { type: CaseType; groups: Group[] }[] }[] {
  return [...TIERS, undefined].map((tier) => ({
    tier,
    kinds: CASE_TYPES.map((type) => {
      const groups = new Map<string, Group>();
      for (const x of c.features) {
        for (const s of x.suites) {
          for (const t of s.tests.filter((y) => y.tiers[0] === tier && (fileKind(s.file) ?? y.type) === type)) {
            const tag = t.tags[0];
            const key = tag ?? `feature ${x.slug}`;
            const g = groups.get(key) ?? { ...(tag === undefined ? {} : { tag }), titles: [], files: [] };
            if (!g.titles.includes(x.title)) g.titles.push(x.title);
            if (g.suite === undefined && !x.unplanned) g.suite = x.slug;
            const file = g.files.find((f) => f.file === s.file) ?? g.files[g.files.push({ file: s.file, tests: [] }) - 1] as CoverageSuite;
            file.tests.push(t);
            groups.set(key, g);
          }
        }
      }
      return { type, groups: [...groups.values()] };
    }).filter((k) => k.groups.length > 0),
  })).filter((t) => t.kinds.length > 0);
}

/** A list of the uncovered section as a panel: its title, how many, the rows. */
const table = (title: string, header: string[], rows: string[][]): string => [
  `<div class="panel"><h3>${esc(title)} <b>${rows.length}</b></h3>`,
  rows.length === 0 ? '<p class="none">none</p>' : `<table><thead><tr>${header.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("\n")}</tbody></table>`,
  "</div>",
].join("\n");

const SCRIPT = `const boxes = () => [...document.querySelectorAll("input.status")];
function filter() {
  const on = new Set(boxes().filter((b) => b.checked).map((b) => b.value));
  for (const tr of document.querySelectorAll("tr[data-status]")) tr.hidden = !on.has(tr.dataset.status);
}
document.addEventListener("change", (e) => { if (e.target.classList.contains("status")) filter(); });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || "HTTP " + r.status);
  return data;
}
document.addEventListener("submit", async (e) => {
  const form = e.target;
  if (!form.classList.contains("add")) return;
  e.preventDefault();
  const result = form.querySelector(".result");
  const button = form.querySelector("button");
  const data = new FormData(form);
  const body = { suite: form.dataset.suite, title: data.get("title"), type: form.dataset.type, tier: form.dataset.tier, ...(form.dataset.tag ? { tags: [form.dataset.tag] } : {}), priority: data.get("priority"), note: data.get("note") };
  button.disabled = true;
  result.hidden = false;
  result.textContent = "Adding: one planner round anchors the case…";
  try {
    const r = await post("/add", body);
    // The form sits in its own fold inside the group's panel: the new case is a row of the panel's last table.
    const tbody = [...form.closest("details.group").querySelectorAll("tbody")].at(-1);
    for (const c of r.added) {
      const tr = document.createElement("tr");
      tr.dataset.status = "planned";
      tr.innerHTML = '<td class="meta"><span class="status planned">planned</span></td><td class="id mono">' + esc(c.id) + '</td><td class="case">' + esc(c.title) + '</td><td class="meta"><span class="chip ' + esc(c.priority.toLowerCase()) + '">' + esc(c.priority) + '</span></td><td class="meta line mono"></td><td class="meta num">0</td><td class="meta"><span class="run">never ran</span></td>';
      tbody.appendChild(tr);
    }
    result.textContent = r.lines.join("\\n");
    form.reset();
  } catch (err) {
    result.textContent = "Could not add: " + err.message + ". Is omniqa coverage --page still running?";
  }
  button.disabled = false;
});
filter();`;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
/** The tests of files outside both tier folders are a tier of their own on the page: they run on every environment. */
const key = (tier: Tier | undefined): string => tier ?? "any";

/** `3 cases: 1 written, 2 planned; 1 unplanned test`, of a card's tests. */
const said = (groups: Group[]): string => esc(featureFacts({ slug: "", title: "", unplanned: false, routes: [], suites: groups.flatMap((g) => g.files) }));

/** How many tests these groups hold. */
const tests = (groups: Group[]): number => groups.flatMap((g) => g.files.flatMap((f) => f.tests)).length;
const count = (label: string, value: number): string => `<span class="pair">${label} <b>${value}</b></span>`;

/**
 * The coverage as one page in the plan review page's look: a summary (the cases written, the status toggles that filter the rows,
 * the counts per tier, priority and last run, how much is uncovered), then the tests where they stand, a level at a time: a card
 * per tier, which opens a card per kind of it, which opens that kind's groups, each a panel that unfolds its tests (a group is
 * the tag its tests carry first, or their feature where they carry none; an Add test form each); the uncovered list; inline
 * CSS and script only.
 */
export function renderCoveragePage(c: Coverage, o: CoveragePageOptions): string {
  const tiers = tree(c);
  const sections = [
    // A card a tier, with what its tests are and its kinds.
    '<nav class="cards tiers" aria-label="Tiers">',
    ...tiers.map(({ tier, kinds }) => `<a class="card" href="#${key(tier)}" data-open="${key(tier)}"><h2>${tier ?? "every tier"}<span class="n">${plural(tests(kinds.flatMap((k) => k.groups)), "test")}</span></h2><div class="meta">${tier === undefined ? "in files outside the tier folders: " : ""}${said(kinds.flatMap((k) => k.groups))}</div><div class="meta">${kinds.map((k) => `${k.type} ${tests(k.groups)}`).join(" · ")}</div></a>`),
    "</nav>",
    ...tiers.flatMap(({ tier, kinds }) => [
      // What a tier's card opens, in one box: the cards of its kinds, each with the tags that head its groups, then the open kind's groups.
      `<div class="tray" data-in="${key(tier)}" hidden>`,
      `<nav class="cards kinds" aria-label="Kinds of ${tier ?? "every tier's"} tests">`,
      ...kinds.map(({ type, groups }) => `<a class="card" href="#${key(tier)}/${type}" data-open="${key(tier)}/${type}"><h2>${type}<span class="n">${plural(tests(groups), "test")}</span></h2><div class="meta">${said(groups)}</div>${groups.some((g) => g.tag !== undefined) ? `<div class="meta taglist">${groups.flatMap((g) => (g.tag === undefined ? [] : [`<span class="tag mono">${esc(g.tag)}</span>`])).join("")}</div>` : ""}</a>`),
      "</nav>",
      ...kinds.flatMap(({ type, groups }) => [`<section class="leaf" data-in="${key(tier)}/${type}" aria-label="${tier ?? "every tier's"} ${type} tests" hidden>`, ...groups.map((g) => panel(g, tier, type, o.interactive, groups.length === 1)), "</section>"]),
      "</div>",
    ]),
  ];
  const u = c.uncovered;
  const n = c.counts;
  return htmlPage({
    title: `Coverage: ${c.product}`,
    eyebrow: "Coverage",
    heading: c.product,
    stamp: `${plural(n.tests, "test")} on disk for ${plural(n.cases, "plan case")}`,
    ids: c.features.flatMap((x) => x.suites.flatMap((s) => s.tests.map((t) => t.id ?? ""))),
    css: CSS,
    narrow: NARROW,
    body: [
      '<section class="summary" aria-label="Summary">',
      `<div><div class="big"><b>${n.byStatus.written}</b><span class="muted">of ${plural(n.cases, "case")} written</span></div><div class="sub">${plural(n.recorded, "test")} with recorded steps</div></div>`,
      `<div id="filter"><span class="eyebrow">Show</span><div class="toggles">${COVERAGE_STATUSES.map((s) => `<label class="toggle"><input type="checkbox" class="status" value="${s}" checked><span class="status ${s}">${WORD[s]}</span><b>${n.byStatus[s]}</b></label>`).join("")}</div></div>`,
      `<div><span class="eyebrow">Tier</span><div class="pairs">${TIERS.map((t) => count(t, n.byTier[t])).join("")}</div><span class="eyebrow">Priority</span><div class="pairs">${PRIORITIES.map((p) => count(p, n.byPriority[p])).join("")}</div></div>`,
      `<div><span class="eyebrow">Last run</span><div class="pairs">${count("passed", n.lastRun.passed)}${count("failed", n.lastRun.failed)}${count("skipped", n.lastRun.skipped)}${count("never ran", n.lastRun.none)}</div><span class="eyebrow">Uncovered</span><a class="pairs" href="#uncovered">${count("parts", u.parts.length)}${count("routes", u.routes.length)}${count("endpoints", u.endpoints.length)}</a></div>`,
      "</section>",
      ...(o.interactive ? ['<p class="help">Open a tier, one of its kinds, then a group to see its tests. Each group has an Add test line: Apply appends the case to tests/plan.md as planned, on the tier and with the kind and the tag of where the form stands, one planner round anchors it, and the omniqa write command to run follows.</p>'] : []),
      `<p id="message" role="status"${o.message === undefined ? " hidden" : ""}>${esc(o.message ?? "")}</p>`,
      ...sections,
      '<section id="uncovered">',
      '<h2 class="part">Uncovered</h2>',
      table("Scheme parts", ["part", "kind", "reason"], u.parts.map((p) => [p.name, p.kind, p.reason])),
      table("Routes", ["route", "page", "reason"], u.routes.map((r) => [r.route, r.title, r.reason])),
      table("Endpoints", ["endpoint", "pages", "reason"], u.endpoints.map((e) => [e.endpoint, e.pages.join(", "), e.reason])),
      "</section>",
    ],
    script: `${SCRIPT}\n${CARDS_SCRIPT}`,
  });
}
