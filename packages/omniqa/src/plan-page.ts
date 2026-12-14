import { CASE_TYPES, caseTier, PRIORITIES, TAG, TIERS, type CaseStatus, type CaseType, type Plan, type PlanCase, type Tier } from "@omniqa/core";
import { CARDS_SCRIPT, esc, htmlPage } from "./page.ts";

export interface PlanPageOptions {
  /** With the feedback box and the bar of the Apply and Cancel buttons (a server answers them); false for `--static`. */
  interactive: boolean;
  /** Shown above the cases: the static note, or a done message. */
  message?: string;
  /** The approval stage of omniqa init and omniqa plan: the button reads Approve and approves the plan; with feedback, one planner round comes first and the page reopens. */
  approval?: boolean;
  /** The reviewer's verdict line (the terminal's reviewer row, in full), shown in a block of its own under the summary. */
  reviewer?: string;
  /** What the planner left out of the plan (state.json's plan.leftOut), a numbered line each, in a block of its own under the reviewer's; none, no block. */
  leftOut?: string[];
  /** What the last planner round did to the plan the page shows: the ids of the cases it added, and the cases it dropped (their titles). The added ones are marked, their groups stand open, the cards that lead to them say how many, and a block names both. */
  round?: { added: string[]; dropped: string[] };
  /** The devices an e2e case may run on, the projects of omniqa.config.ts by their names (desktop, mobile). Where there are two or more, an e2e case has a toggle for each under its title, on for the ones it runs on, and its group has one for each in its header. */
  devices?: string[];
}

/** On top of the shared stylesheet (page.ts): the reviewer's block and, in its shape, the block of what the plan leaves out and the one of what the last round did (edged in the pale purple of what is open, as the mark of a case that round added is), the row of the tags with a field each, a group's header with its box, the columns of a case, the struck-through unchecked rows, the devices of a case as toggles (page.ts's, in the accent's colour while on; in a group's header hollow and dashed in that colour where some of its cases run on the device, a half-set box being no checked one to a stylesheet), the feedback box and the bar of the actions. */
const CSS = `main{padding-bottom:120px}
.summary{grid-template-columns:minmax(230px,1.2fr) 1fr 1.3fr 1.3fr}
.summary.five{grid-template-columns:minmax(210px,1.1fr) .9fr 1.2fr 1.2fr 1.3fr}
.reviewer,.leftout,.round{margin-top:16px;padding:14px 18px;border:1px solid var(--line);border-left:3px solid var(--warn);border-radius:10px;background:var(--panel)}
.reviewer.ok{border-left-color:var(--ok)}
.reviewer.none{border-left-color:var(--edge)}
.round{border-left-color:var(--open)}
div.reviewer,.reviewer summary,.leftout,.round{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px}
.round .lines{flex:1 1 60ch;max-width:110ch;color:var(--soft)}
.round .lines div+div{margin-top:6px}
.round b{margin-right:8px;color:var(--fg);font-weight:600}
.round a{margin-right:10px;color:var(--open);font-size:12.5px;text-decoration:none;border-bottom:1px solid color-mix(in srgb,var(--open) 40%,transparent)}
.round a:hover{border-bottom-color:var(--open)}
.chip.new{height:20px;padding:0 7px;color:var(--open);border-color:color-mix(in srgb,var(--open) 45%,transparent);background:color-mix(in srgb,var(--open) 10%,transparent);font-size:10.5px;font-weight:700;letter-spacing:.07em;text-transform:uppercase}
td.case .chip.new{margin-right:8px;vertical-align:1px}
tr.new>td:first-child{box-shadow:inset 2px 0 0 color-mix(in srgb,var(--open) 70%,transparent)}
tr.off .chip.new{opacity:.45}
tr.flash{animation:flash 1.8s ease-out}
@keyframes flash{from{background:color-mix(in srgb,var(--open) 18%,transparent)}to{background:transparent}}
.reviewer summary{cursor:pointer;list-style:none}
.reviewer summary::-webkit-details-marker{display:none}
.reviewer summary::after{content:"Show";margin-left:auto;font-size:12px;color:var(--muted)}
.reviewer[open] summary::after{content:"Hide"}
.reviewer .verdict{font-weight:600}
.reviewer p{margin:8px 0 0;max-width:110ch;color:var(--soft)}
.leftout ol{flex:1 1 60ch;max-width:110ch;margin:0;padding:0 0 0 2.2em;color:var(--soft)}
.leftout li{padding-left:4px}
.leftout li::marker{color:var(--muted);font-variant-numeric:tabular-nums}
.leftout li+li{margin-top:10px}
.tags{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:16px;padding:12px 18px;border:1px solid var(--line);border-radius:10px;background:var(--panel)}
.tags .eyebrow{margin-right:4px}
.tags .note{flex-basis:100%;font-size:12.5px;color:var(--muted)}
.tags .note.bad{color:var(--warn)}
.tags code{font-size:12px;background:var(--code);border:1px solid var(--line);border-radius:4px;padding:1px 5px}
.pill{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 10px;border:1px solid var(--edge);border-radius:8px;background:var(--code);font-size:12.5px;color:var(--muted);cursor:text}
.pill b{padding-left:9px;border-left:1px solid var(--edge);font-weight:500;line-height:16px;font-variant-numeric:tabular-nums}
.pen{flex:none;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linejoin:round}
label.pill:hover .pen,label.pill:focus-within .pen{color:var(--fg)}
.pill input,.pill .tag{padding:0;border:0;background:none;color:var(--tag);font-size:12.5px;font-weight:600;line-height:26px}
.pill input:focus-visible{outline:none}
label.pill:hover{border-color:var(--muted)}
label.pill:focus-within{border-color:var(--accent);outline:2px solid color-mix(in srgb,var(--accent) 35%,transparent)}
.pill.renamed{border-color:color-mix(in srgb,var(--tag) 60%,transparent)}
label.pill.bad{border-color:var(--warn)}.pill.bad input{color:var(--warn)}
.pill.same{opacity:.5}
span.pill{cursor:default}
.tag{font-size:12px;color:var(--tag);white-space:nowrap}
.pre .tag{margin-right:8px}
col.c-check{width:44px}col.c-mode{width:104px}col.c-status{width:126px}
td.check{padding-top:13px}
td.case>label{display:block;cursor:pointer}
tr.off td.case>label{color:var(--muted);text-decoration:line-through}
tr.off .chip,tr.off .status,tr.off .plain,tr.off .pre,tr.off .tag,tr.off td.id{opacity:.45}
.runs{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:7px}
.toggle.dv{height:22px;padding:0 9px;background:none;font-size:12px;font-weight:600;letter-spacing:0;color:var(--muted)}
.toggle.dv:hover{filter:brightness(1.2)}
.toggle.dv:has(input:checked){color:var(--accent);border-color:color-mix(in srgb,var(--accent) 40%,transparent);background:color-mix(in srgb,var(--accent) 10%,transparent)}
.toggle.dv:has(input:indeterminate){color:var(--accent);border-color:color-mix(in srgb,var(--accent) 40%,transparent)}
.toggle.dv:has(input:disabled){cursor:default;filter:none}
.group>summary .devs{display:inline-flex;gap:6px;margin-left:auto}
.group>summary .devs+.tally{margin-left:14px}
.feedback{margin-top:18px;padding:16px 18px;border:1px solid var(--line);border-radius:12px;background:var(--panel)}
.feedback .head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.feedback .head span{font-size:12.5px}
textarea{display:block;width:100%;min-height:84px;margin-top:10px;padding:10px 12px;border:1px solid var(--edge);border-radius:8px;background:var(--code);color:var(--fg);font:inherit;resize:vertical}
textarea::placeholder{color:#5c6675}
.bar{position:fixed;left:0;right:0;bottom:0;z-index:6;border-top:1px solid var(--line);background:color-mix(in srgb,var(--panel) 90%,transparent);backdrop-filter:blur(10px)}
.bar .in{display:flex;align-items:center;gap:16px;max-width:1280px;margin:0 auto;padding:12px 28px}
.bar .sel{white-space:nowrap}.bar .sel b{font-weight:650}
.bar .hint{min-width:0;font-size:12.5px;color:var(--muted)}
.bar .actions{display:flex;gap:10px;margin-left:auto}
#apply{border-color:var(--accent);background:var(--accent);color:#06101f}
#apply:hover{filter:brightness(1.08)}`;

/** Under 900px the box of a case sits at the left of its block, and a group's devices stand on a line of their own in its header, above its tally. */
const NARROW = `.bar .in{padding-left:16px;padding-right:16px}
main{padding-bottom:132px}
.bar .hint{display:none}
tr{padding-left:44px}
td.check{position:absolute;left:14px;top:13px}
.group>summary .devs{order:1;flex-basis:100%;margin-left:0}.group>summary .devs+.tally{margin-left:0}`;

const script = (approval: boolean): string => `const APPROVAL = ${approval};
const TIERS = ${JSON.stringify(TIERS)}, PRIORITIES = ${JSON.stringify(PRIORITIES)}, TAG = ${String(TAG)};
const boxes = () => [...document.querySelectorAll("input.case")];
const rows = (group) => [...document.querySelectorAll('tr[data-group="' + group + '"] input.case')];
const n = (list, f) => list.filter(f).length;
const text = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
const names = () => [...document.querySelectorAll("input.tagname")];
// The tags given another name on the page: { "@auth": "@login" }.
const renames = () => Object.fromEntries(names().filter((i) => i.dataset.now !== i.dataset.tag).map((i) => [i.dataset.tag, i.dataset.now]));
const plural = (k, word) => k + " " + word + (k === 1 ? "" : "s");
// The devices' toggles: of every case, and of each case by its id.
const devs = () => [...document.querySelectorAll("input.dev")];
const devsBy = () => { const m = new Map(); for (const d of devs()) m.set(d.dataset.case, [...(m.get(d.dataset.case) ?? []), d]); return m; };
// The checked cases whose devices are no longer the plan's: { "shop-1": ["desktop"] }.
const devices = () => { const on = new Set(boxes().filter((b) => b.checked).map((b) => b.dataset.id)); return Object.fromEntries([...devsBy()].filter(([id, list]) => on.has(id) && list.some((d) => d.checked !== d.defaultChecked)).map(([id, list]) => [id, list.filter((d) => d.checked).map((d) => d.dataset.device)])); };
function count() {
  const all = boxes(); const on = all.filter((b) => b.checked);
  const hasTier = (t) => (b) => b.dataset.tier === t;
  const tier = (t) => t + " " + n(on, hasTier(t)) + " of " + n(all, hasTier(t));
  const prio = (p) => p + " " + n(on, (b) => b.dataset.priority === p) + " of " + n(all, (b) => b.dataset.priority === p);
  text("counts", on.length + " of " + all.length + " cases checked — " + TIERS.map(tier).join(", ") + "; " + PRIORITIES.map(prio).join(", "));
  for (const el of document.querySelectorAll("[data-on]")) el.textContent = on.length;
  for (const t of TIERS) text("tier-" + t, n(on, hasTier(t)));
  for (const p of PRIORITIES) text("prio-" + p, n(on, (b) => b.dataset.priority === p));
  // A tag's count is of the name it has now: two tags given one name are one group, and the field of the one that took the other's name is dimmed.
  const fields = names();
  for (const el of document.querySelectorAll("[data-count]")) {
    const own = fields.find((i) => i.dataset.tag === el.dataset.count);
    const same = own ? fields.filter((i) => i.dataset.now === own.dataset.now) : [];
    const tags = own ? same.map((i) => i.dataset.tag) : [el.dataset.count];
    el.textContent = n(on, (b) => b.dataset.tags.split(" ").some((t) => tags.includes(t)));
    if (own) own.closest(".pill").classList.toggle("same", (same.find((i) => i.dataset.tag === i.dataset.now) ?? same[0]) !== own);
  }
  for (const b of all) b.closest("tr").classList.toggle("off", !b.checked);
  for (const s of document.querySelectorAll("input.group")) {
    const r = rows(s.dataset.group); const k = n(r, (x) => x.checked);
    s.checked = k > 0; s.indeterminate = k > 0 && k < r.length;
    text("tally-" + s.dataset.group, k + " of " + r.length + " selected");
  }
  // A device's toggle is its case's: an unchecked case runs nowhere. A device's count is of the checked cases that run on it, and a group's toggle is half set where some of its checked cases do.
  const checked = new Set(on.map((b) => b.dataset.id)); const toggles = devs();
  for (const d of toggles) d.disabled = !checked.has(d.dataset.case);
  for (const el of document.querySelectorAll("[data-dev]")) el.textContent = n(toggles, (d) => d.dataset.device === el.dataset.dev && d.checked && !d.disabled);
  for (const s of document.querySelectorAll("input.devall")) {
    const r = toggles.filter((d) => d.dataset.group === s.dataset.group && d.dataset.device === s.dataset.device && !d.disabled); const k = n(r, (d) => d.checked);
    s.checked = k > 0; s.indeterminate = k > 0 && k < r.length; s.disabled = r.length === 0;
  }
  // On a tier's card and on a kind's: "dev" and "dev e2e".
  for (const el of document.querySelectorAll("[data-tally]")) {
    const [tier, type] = el.dataset.tally.split(" ");
    const mine = all.filter((b) => b.dataset.tier === tier && (!type || b.dataset.type === type));
    el.textContent = n(mine, (b) => b.checked) + " of " + mine.length + " selected";
  }
  hint();
}
function hint() {
  const feedback = document.getElementById("feedback"); const apply = document.getElementById("apply");
  if (!feedback || !apply) return;
  const off = n(boxes(), (b) => !b.checked); const renamed = Object.keys(renames()).length;
  const moved = Object.keys(devices()).length;
  const skipped = (off === 0 ? "" : off + " unchecked case" + (off === 1 ? "" : "s") + " will be marked skipped. ") + (renamed === 0 ? "" : plural(renamed, "tag") + " renamed. ") + (moved === 0 ? "" : "The devices of " + plural(moved, "case") + " changed. ");
  const withFeedback = feedback.value.trim() !== "";
  apply.textContent = APPROVAL ? (withFeedback ? "Send feedback" : "Approve") : "Apply";
  text("hint", skipped + (withFeedback ? "The planner revises the plan with your feedback" + (APPROVAL ? " and it opens here again." : ".") : APPROVAL ? "Approving lets omniqa go on in the terminal." : ""));
}
document.addEventListener("change", (e) => {
  const t = e.target;
  if (t.classList.contains("group")) for (const r of rows(t.dataset.group)) r.checked = t.checked;
  const mine = devsBy();
  // A group's toggle of a device: that device on every checked case of the group. Taken off, it stays on the cases that run on it alone: a group's toggle drops no case.
  // Where some of them run on it, a click puts it on all of them (a box that is half set unsets on a click, by itself).
  if (t.classList.contains("devall")) {
    const list = devs().filter((d) => d.dataset.group === t.dataset.group && d.dataset.device === t.dataset.device && !d.disabled);
    const to = !list.every((d) => d.checked);
    for (const d of list) if (to || mine.get(d.dataset.case).some((x) => x !== d && x.checked)) d.checked = to;
  }
  // A case runs on one device at least: one whose last device is taken off is unchecked, and one checked with none runs on all of them.
  for (const b of boxes()) {
    const list = mine.get(b.dataset.id) ?? [];
    if (!b.checked || list.length === 0 || list.some((d) => d.checked)) continue;
    if (t.dataset.case === b.dataset.id) b.checked = false;
    else if (t === b || (t.classList.contains("group") && t.dataset.group === list[0].dataset.group)) for (const d of list) d.checked = true;
  }
  count();
});
// A device's toggle in a group's header is a label there: its click sets the toggle and is not the header's, which would fold the group.
document.addEventListener("click", (e) => {
  const label = e.target.closest("summary label");
  if (!label || e.target.tagName === "INPUT") return;
  e.preventDefault(); label.querySelector("input").click();
});
document.getElementById("feedback")?.addEventListener("input", hint);
// A tag's field: a name of the form is shown on every case that carries the tag as it is typed; another is marked, and the field goes back to the last good name when it is left. Escape drops what was typed.
function retag(input) {
  const ok = TAG.test(input.value); const pill = input.closest(".pill");
  input.style.width = Math.max(input.value.length, 2) + "ch";
  if (ok) {
    input.dataset.now = input.value;
    for (const el of document.querySelectorAll("span[data-tag]")) if (el.dataset.tag === input.dataset.tag) el.textContent = input.value;
    // Two tags given one name are one: a case says a tag besides its group's once, and not at all where it is its group's now.
    const now = Object.fromEntries(names().map((i) => [i.dataset.tag, i.dataset.now]));
    for (const line of document.querySelectorAll(".also, .taglist")) {
      const seen = new Set(line.dataset.own ? [now[line.dataset.own]] : []);
      for (const el of line.querySelectorAll(".tag")) { el.hidden = seen.has(el.textContent); seen.add(el.textContent); }
      line.hidden = [...line.querySelectorAll(".tag")].every((el) => el.hidden);
    }
  }
  pill.classList.toggle("bad", !ok); pill.classList.toggle("renamed", input.dataset.now !== input.dataset.tag);
  document.getElementById("tagnote").hidden = !ok; document.getElementById("tagform").hidden = ok;
  count();
}
for (const input of names()) {
  input.dataset.now = input.value;
  input.addEventListener("focus", () => { input.dataset.before = input.dataset.now; input.select(); });
  input.addEventListener("input", () => retag(input));
  input.addEventListener("blur", () => { if (!TAG.test(input.value)) { input.value = input.dataset.now; retag(input); } });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") input.blur();
    if (e.key === "Escape") { input.value = input.dataset.before; retag(input); input.blur(); }
  });
}
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error("HTTP " + r.status);
}
function show(message) {
  const m = document.getElementById("message"); m.textContent = message; m.hidden = false; m.scrollIntoView({ block: "center" });
  for (const el of document.querySelectorAll("button, input, textarea")) el.disabled = true;
}
function done(message) { show(message); window.close(); }
document.getElementById("apply")?.addEventListener("click", async () => {
  const unchecked = boxes().filter((b) => !b.checked).map((b) => b.dataset.id);
  const feedback = document.getElementById("feedback").value;
  const to = renames(); const renamed = Object.keys(to).length;
  const on = devices(); const moved = Object.keys(on).length;
  const k = unchecked.length + " case" + (unchecked.length === 1 ? "" : "s") + " unchecked" + (renamed === 0 ? "" : ", " + plural(renamed, "tag") + " renamed") + (moved === 0 ? "" : ", the devices of " + plural(moved, "case") + " changed");
  const tail = "; omniqa goes on in the terminal. You can close this tab.";
  try {
    await post("/apply", { unchecked, feedback, renames: to, devices: on });
    done(APPROVAL ? (feedback.trim() ? "Feedback sent to the planner: " + k + "; the revised plan opens in a new tab in a moment" + tail : "Approved: " + k + tail) : "Applied: " + k + (feedback.trim() ? ", feedback sent to the planner" : "") + tail);
  } catch (err) { show("Could not " + (APPROVAL ? "approve" : "apply") + ": " + err.message + ". Is omniqa still running?"); }
});
document.getElementById("cancel")?.addEventListener("click", async () => {
  try { await post("/cancel", {}); } catch {}
  done("Cancelled: the plan is unchanged. You can close this tab.");
});
count();
// A round's new cases are what the page is opened for: where no place is asked for and they stand under one kind, the page opens there.
const fresh = [...new Set([...document.querySelectorAll("tr.new")].map((r) => r.closest("[data-in]").dataset.in))];
if (!location.hash && fresh.length === 1) history.replaceState(null, "", "#" + fresh[0]);
// A case named in the round's block: its tier and kind open, then its group, and the row is brought into view.
for (const a of document.querySelectorAll("a[data-case]")) a.addEventListener("click", (e) => {
  e.preventDefault();
  const r = document.getElementById("c-" + a.dataset.case).closest("tr");
  history.pushState(null, "", "#" + r.closest("[data-in]").dataset.in); place();
  r.closest("details").open = true;
  r.scrollIntoView({ block: "center" });
  r.classList.remove("flash"); void r.offsetWidth; r.classList.add("flash");
});
${CARDS_SCRIPT}`;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const STATUS_LABEL: Record<CaseStatus, string> = { planned: "planned", written: "written", skipped: "skipped", "needs-human": "needs a human" };

/**
 * One case of a group: its box, its id, its title (the label of the box) with, under it, the tags it carries besides its group's,
 * its preconditions and, with `devices`, the devices it runs on (a toggle each, on for the ones its row names, for all where it
 * names none), then priority, mode and status as labels; a case that changes data on production is flagged. Its tier, its kind
 * and its first tag are where it stands.
 */
function row(group: string, own: string | undefined, c: PlanCase, isNew: boolean, devices: string[]): string {
  const also = (c.tags ?? []).filter((t) => t !== own).map((t) => `<span class="tag mono" data-tag="${esc(t)}">${esc(t)}</span>`).join("");
  const live = c.mutating && c.tiers.includes("prod");
  const box = `c-${esc(c.id)}`;
  const runs = devices.length === 0 ? "" : `<div class="pre runs"><b>Runs on</b>${devices.map((d) => deviceToggle(`class="dev" data-case="${esc(c.id)}" data-group="${group}"`, d, `${c.id} on ${d}`, c.devices === undefined || c.devices.includes(d))).join("")}</div>`;
  return [
    `<tr data-group="${group}"${isNew ? ' class="new"' : ""}>`,
    `<td class="check"><input type="checkbox" class="case" id="${box}" data-id="${esc(c.id)}" data-tier="${caseTier(c)}" data-type="${c.type}" data-tags="${esc((c.tags ?? []).join(" "))}" data-priority="${c.priority}"${c.status === "skipped" ? "" : " checked"}></td>`,
    `<td class="id mono">${esc(c.id)}</td>`,
    `<td class="case"><label for="${box}">${isNew ? NEW : ""}${esc(c.title)}</label>${also === "" ? "" : `<div class="pre also"${own === undefined ? "" : ` data-own="${esc(own)}"`}><b>Also</b>${also}</div>`}${c.preconditions === "" ? "" : `<div class="pre"><b>Needs</b>${esc(c.preconditions)}</div>`}${runs}</td>`,
    `<td class="meta"><span class="chip ${c.priority.toLowerCase()}">${c.priority}</span></td>`,
    `<td class="meta">${c.mutating ? `<span class="chip mut${live ? ' live" title="This case changes data on production' : ""}">mutating</span>` : '<span class="plain">read-only</span>'}</td>`,
    `<td class="meta"><span class="status ${c.status}">${STATUS_LABEL[c.status]}</span></td>`,
    "</tr>",
  ].join("\n");
}

/** A device's name as a toggle: a label over a box that is not drawn (page.ts's `.toggle`), of a case (`dev`) or of a group's cases (`devall`). */
const deviceToggle = (attributes: string, device: string, label: string, on: boolean): string => `<label class="toggle dv"><input type="checkbox" ${attributes} data-device="${esc(device)}" aria-label="${esc(label)}"${on ? " checked" : ""}>${esc(device)}</label>`;

/** The mark of a case the last round added. */
const NEW = '<span class="chip new">new</span>';
/** `3 new`, on what leads to them: a card, a group's header; nothing where there is none. */
const news = (n: number): string => (n === 0 ? "" : `<span class="chip new">${n} new</span>`);

const COLS = '<colgroup><col class="c-check"><col class="c-id"><col><col class="c-prio"><col class="c-mode"><col class="c-status"></colgroup>';
const HEAD = '<thead><tr><th><span class="sr">Covered</span></th><th>Id</th><th>Case</th><th>Priority</th><th>Mode</th><th>Status</th></tr></thead>';

/** A group of a tier and a kind: the cases whose first tag is `tag`, or, where a case has no tag, the cases of its suite. `titles` are the suites its cases come from. */
interface Group {
  tag?: string;
  titles: string[];
  cases: PlanCase[];
}

/** The plan as its tests stand in their folders: the tiers, the kinds of each, the groups of each in the order the plan first names them. */
function tree(plan: Plan): { tier: Tier; kinds: { type: CaseType; groups: Group[] }[] }[] {
  return TIERS.map((tier) => ({
    tier,
    kinds: CASE_TYPES.map((type) => {
      const groups = new Map<string, Group>();
      for (const s of plan.suites) {
        for (const c of s.cases.filter((x) => caseTier(x) === tier && x.type === type)) {
          const tag = c.tags?.[0];
          const key = tag ?? `suite ${s.slug}`;
          const g = groups.get(key) ?? { ...(tag === undefined ? {} : { tag }), titles: [], cases: [] };
          if (!g.titles.includes(s.title)) g.titles.push(s.title);
          g.cases.push(c);
          groups.set(key, g);
        }
      }
      return { type, groups: [...groups.values()] };
    }).filter((k) => k.groups.length > 0),
  })).filter((t) => t.kinds.length > 0);
}

/** The pencil of a field that renames: drawn here, no asset. */
const PEN = '<svg class="pen" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M11.5 2.5l2 2-8 8-3 1 1-3z"/></svg>';

/** The plan's tags in the order the plan first names them, a field with its pencil each on the interactive page: a name typed there is the tag's on every case that carries it. Nothing for a plan without tags. */
function tagsBlock(cases: PlanCase[], interactive: boolean): string[] {
  const tags = [...new Set(cases.flatMap((c) => c.tags ?? []))];
  if (tags.length === 0) return [];
  const count = (t: string): string => `<b data-count="${esc(t)}">${cases.filter((c) => c.status !== "skipped" && (c.tags ?? []).includes(t)).length}</b>`;
  return [
    '<section class="tags" aria-label="Tags">',
    '<span class="eyebrow">Tags</span>',
    ...tags.map((t) => interactive
      ? `<label class="pill"><input class="tagname mono" data-tag="${esc(t)}" value="${esc(t)}" style="width:${t.length}ch" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="Rename ${esc(t)}">${PEN}${count(t)}</label>`
      : `<span class="pill"><span class="tag mono">${esc(t)}</span>${count(t)}</span>`),
    `<span class="note" id="tagnote">${interactive ? "Click a name to rename the tag on every case. " : ""}A tag is a group of tests: <code>omniqa test <span data-tag="${esc(tags[0] as string)}">${esc(tags[0] as string)}</span></code> runs the ones that carry it.</span>`,
    ...(interactive ? ['<span class="note bad" id="tagform" hidden>A tag is @ and lowercase letters, digits and dashes: @auth, @check-out.</span>'] : []),
    "</section>",
  ];
}

/** `12 cases`, of these groups. */
const howMany = (groups: Group[]): string => plural(groups.flatMap((g) => g.cases).length, "case");

/** The reviewer's line as a block: the verdict as its heading, the text after the first `; ` under it, folded once the plan is approved; a verdict without a text has nothing to fold. */
function reviewerBlock(line: string): string[] {
  const kind = line.startsWith("approved") ? " ok" : line.startsWith("no review") ? " none" : "";
  const [verdict, ...rest] = line.split("; ");
  const head = `<span class="eyebrow">Reviewer</span><span class="verdict">${esc(verdict as string)}</span>`;
  if (rest.length === 0) return [`<div class="reviewer${kind}">${head}</div>`];
  return [`<details class="reviewer${kind}"${kind === " ok" ? "" : " open"}>`, `<summary>${head}</summary>`, `<p>${esc(rest.join("; "))}</p>`, "</details>"];
}

/** What the plan leaves out, beside its heading: a numbered line each, as the planner wrote them; nothing where it left nothing out. */
const leftOutBlock = (lines: string[]): string[] => lines.length === 0 ? [] : ['<section class="leftout" aria-label="Left out">', '<span class="eyebrow">Left out</span>', "<ol>", ...lines.map((line) => `<li>${esc(line)}</li>`), "</ol>", "</section>"];

/** What the last round did, beside its heading: the cases it added, each a link that opens the way to its row, and the titles of the ones it dropped; nothing where it did neither. */
function roundBlock(round: { added: string[]; dropped: string[] }): string[] {
  if (round.added.length + round.dropped.length === 0) return [];
  return [
    '<section class="round" aria-label="Last round">',
    '<span class="eyebrow">Last round</span>',
    '<div class="lines">',
    ...(round.added.length === 0 ? [] : [`<div><b>${plural(round.added.length, "case")} added</b>${round.added.map((id) => `<a class="mono" href="#" data-case="${esc(id)}">${esc(id)}</a>`).join("")}</div>`]),
    ...(round.dropped.length === 0 ? [] : [`<div><b>${plural(round.dropped.length, "case")} dropped</b>${round.dropped.map(esc).join("; ")}</div>`]),
    "</div>",
    "</section>",
  ];
}

/**
 * `tests/plan.md` as one page: a header with the product and the plan's stamp, a summary (the cases selected, per tier and per
 * priority, live; per status), the reviewer's verdict, what the planner left out, what the last round with feedback added and
 * dropped (its added cases marked where they stand, their groups open, the cards that lead to them saying how many), the plan's tags (a field each, where a tag is
 * renamed), then the cases where their tests stand, a level at a time: a card per tier, which opens a card per kind of it, which
 * opens that kind's groups, each a panel that unfolds its cases (a group is the tag its cases carry first, with the suites they
 * come from, or the suite itself for cases without a tag; a checkbox per group and per case, and in a project with two devices
 * or more the devices of an e2e case under its title and of a group's cases in its header, each a name that is a toggle); the
 * feedback box and a bar with the actions that stays in view; inline CSS and script only.
 */
export function renderPlanPage(plan: Plan, o: PlanPageOptions): string {
  const cases = plan.suites.flatMap((s) => s.cases);
  const of = (f: (c: PlanCase) => boolean): number => cases.filter(f).length;
  const stamp = [plan.date || "undated", ...(plan.productCommit === undefined ? [] : [`product commit ${plan.productCommit}`]), ...(plan.knowledgeCommit === undefined ? [] : [`knowledge commit ${plan.knowledgeCommit}`])];
  const approval = o.approval === true;
  /** `dev <b>26</b> of 26`: the script keeps the bold number at what is checked. */
  const pair = (id: string, label: string, total: number): string => `<span class="pair">${label} <b id="${id}">${total}</b> of ${total}</span>`;
  const statuses = (Object.keys(STATUS_LABEL) as CaseStatus[]).filter((s) => of((c) => c.status === s) > 0).map((s) => `<span class="pair"><span class="status ${s}">${STATUS_LABEL[s]}</span> <b>${of((c) => c.status === s)}</b></span>`);
  const added = new Set(o.round?.added ?? []);
  const fresh = (list: PlanCase[]): number => list.filter((c) => added.has(c.id)).length;
  let panels = 0;
  // The devices' toggles stand on the e2e cases, in a project with two devices or more: an API test has no device, and one device leaves nothing to choose.
  const e2e = cases.filter((c) => c.type === "e2e");
  const devices = (o.devices ?? []).length > 1 && e2e.length > 0 ? (o.devices as string[]) : [];
  /** A group as a panel that folds, shut unless it is its kind's one group: its box (which selects its cases, opened or not), its tag, the suites its cases come from, the devices of its cases, how many are selected. */
  const panel = (g: Group, alone: boolean, type: CaseType): string => {
    const key = `g${panels++}`;
    const own = type === "e2e" ? devices : [];
    const all = own.length === 0 ? "" : `<span class="devs">${own.map((d) => deviceToggle(`class="devall" data-group="${key}"`, d, `Every case of the group on ${d}`, false)).join("")}</span>`;
    return [
      `<details class="group" data-group="${key}"${alone || fresh(g.cases) > 0 ? " open" : ""}>`,
      `<summary><input type="checkbox" class="group" data-group="${key}" aria-label="${esc(`The cases of ${g.tag ?? g.titles.join(", ")}`)}"${g.cases.some((c) => c.status !== "skipped") ? " checked" : ""}>${g.tag === undefined ? "" : `<span class="slug mono" data-tag="${esc(g.tag)}">${esc(g.tag)}</span>`}<span class="name">${esc(g.titles.join(" · "))}</span>${news(fresh(g.cases))}${all}<span class="tally" id="tally-${key}"></span></summary>`,
      `<table>${COLS}${HEAD}<tbody>`,
      ...g.cases.map((c) => row(key, g.tag, c, added.has(c.id), own)),
      "</tbody></table>",
      "</details>",
    ].join("\n");
  };
  const tiers = tree(plan);
  const sections = [
    // A card a tier, with how many of its cases are selected (the script's) and its kinds.
    '<nav class="cards tiers" aria-label="Tiers">',
    ...tiers.map(({ tier, kinds }) => `<a class="card" href="#${tier}" data-open="${tier}"><h2>${tier}${news(fresh(kinds.flatMap((k) => k.groups.flatMap((g) => g.cases))))}<span class="n">${howMany(kinds.flatMap((k) => k.groups))}</span></h2><div class="meta" data-tally="${tier}"></div><div class="meta">${kinds.map((k) => `${k.type} ${k.groups.flatMap((g) => g.cases).length}`).join(" · ")}</div></a>`),
    "</nav>",
    ...tiers.flatMap(({ tier, kinds }) => [
      // What a tier's card opens, in one box: the cards of its kinds, each with the tags that head its groups, then the open kind's groups.
      `<div class="tray" data-in="${tier}" hidden>`,
      `<nav class="cards kinds" aria-label="Kinds of ${tier} cases">`,
      ...kinds.map(({ type, groups }) => `<a class="card" href="#${tier}/${type}" data-open="${tier}/${type}"><h2>${type}${news(fresh(groups.flatMap((g) => g.cases)))}<span class="n">${howMany(groups)}</span></h2><div class="meta" data-tally="${tier} ${type}"></div>${groups.some((g) => g.tag !== undefined) ? `<div class="meta taglist">${groups.flatMap((g) => (g.tag === undefined ? [] : [`<span class="tag mono" data-tag="${esc(g.tag)}">${esc(g.tag)}</span>`])).join("")}</div>` : ""}</a>`),
      "</nav>",
      ...kinds.flatMap(({ type, groups }) => [`<section class="leaf" data-in="${tier}/${type}" aria-label="${tier} ${type} cases" hidden>`, ...groups.map((g) => panel(g, groups.length === 1, type)), "</section>"]),
      "</div>",
    ]),
  ];
  const form = o.interactive
    ? ['<section class="feedback">', '<div class="head"><label class="eyebrow" for="feedback">Feedback for the planner</label><span class="muted">Optional. The planner and the reviewer go one more round with it.</span></div>', '<textarea id="feedback" placeholder="e.g. add a case for the password reset; drop the referral suite"></textarea>', "</section>"]
    : [];
  const bar = o.interactive
    ? ['<footer class="bar"><div class="in">', `<span class="sel"><b data-on>0</b> of ${cases.length} cases selected</span><span class="hint" id="hint"></span>`, `<span class="actions"><button id="cancel" type="button">Cancel</button><button id="apply" type="button">${approval ? "Approve" : "Apply"}</button></span>`, "</div></footer>"]
    : [];
  const note = `Open a tier, one of its kinds, then a group to see its cases. Uncheck the cases that should not be covered; a group's box toggles its cases. ${approval
    ? "Approve writes them as <code>skipped</code> to tests/plan.md and approves the plan; with feedback, one planner round comes first and the page reopens with the revised plan."
    : "Apply writes them as <code>skipped</code> to tests/plan.md."}${devices.length === 0 ? "" : ` An e2e case runs on the devices that are lit under its title (${devices.map(esc).join(", ")}): click one to take it off or to put it back, and one in a group's header for the group's cases.`}`;
  return htmlPage({
    title: `Test plan: ${plan.product}`,
    eyebrow: "Test plan",
    heading: plan.product,
    stamp: stamp.join(" · "),
    ids: cases.map((c) => c.id),
    css: CSS,
    narrow: NARROW,
    body: [
      `<section class="summary${devices.length === 0 ? "" : " five"}" aria-label="Summary">`,
      `<div><div class="big"><b data-on>0</b><span class="muted">of ${cases.length} cases selected</span></div></div>`,
      `<div><span class="eyebrow">Tier</span><div class="pairs">${TIERS.filter((t) => of((c) => caseTier(c) === t) > 0).map((t) => pair(`tier-${t}`, t, of((c) => caseTier(c) === t))).join("")}</div></div>`,
      ...(devices.length === 0 ? [] : [`<div><span class="eyebrow">Device</span><div class="pairs">${devices.map((d) => `<span class="pair">${esc(d)} <b data-dev="${esc(d)}">${e2e.filter((c) => c.status !== "skipped" && (c.devices === undefined || c.devices.includes(d))).length}</b> of ${e2e.length} e2e</span>`).join("")}</div></div>`]),
      `<div><span class="eyebrow">Priority</span><div class="pairs">${PRIORITIES.map((p) => pair(`prio-${p}`, p, of((c) => c.priority === p))).join("")}</div></div>`,
      `<div><span class="eyebrow">Status</span><div class="pairs">${statuses.join("")}</div></div>`,
      "</section>",
      '<p id="counts" class="sr" aria-live="polite"></p>',
      ...(o.reviewer === undefined ? [] : reviewerBlock(o.reviewer)),
      ...leftOutBlock(o.leftOut ?? []),
      ...(o.round === undefined ? [] : roundBlock(o.round)),
      ...tagsBlock(cases, o.interactive),
      `<p class="help">${note}</p>`,
      `<p id="message" role="status"${o.message === undefined ? " hidden" : ""}>${esc(o.message ?? "")}</p>`,
      ...sections,
      ...form,
    ],
    bar,
    script: script(approval),
  });
}
