import type { Film } from "./film.ts";
import { esc, htmlPage } from "./page.ts";

/**
 * The pages of a run's report (report/): one over the kinds of test the run had, and one per kind. A kind's page lists
 * its failed tests, each a row that opens into the whole of it, then the tests that passed only on a retry with the
 * attempt that failed, then the others as a list. Only an e2e test has pictures: its frames played beside its steps, and
 * in a view that fills the window. A kind's page in one file carries its pictures in itself.
 */

export type Kind = "e2e" | "api";

/** A kind's page and what it is called on the pages. */
export const KINDS: Record<Kind, { page: string; name: string }> = {
  e2e: { page: "e2e.html", name: "End-to-end" },
  api: { page: "api.html", name: "API" },
};

/** A test of the run as a page shows it. */
export interface ReportTest {
  kind: Kind;
  /** The spec file, relative to the test directory. */
  file: string;
  title: string;
  project: string;
  status: "failed" | "flaky" | "passed" | "skipped";
  ms: number;
  calls: number;
  attempts: number;
  /** The error of the attempt that failed, whole. */
  error?: string;
  /** Why a skipped test did not run. */
  skipped?: string;
  /** The film of the attempt that failed. */
  film?: Film;
  /** Its pictures in the report's folder, a frame each (an empty name where a frame has none), and their animation. */
  pictures?: { stills: string[]; animation?: string };
  /** Why the test has no pictures, or no animation, where one would be expected. */
  unpictured?: string;
  /** The command that runs the test again. */
  again: string;
}

export interface ReportRun {
  /** The product's name, where the project names one. */
  name?: string;
  /** `desktop on staging`. */
  where: string;
  at: Date;
  ms: number;
  tests: ReportTest[];
}

const CSS = `.summary{grid-template-columns:repeat(4,1fr)}
.summary .big b.bad{color:var(--bad)}.summary .big b.ok{color:var(--ok)}
.back{display:inline-flex;align-items:center;height:38px;margin:0 0 18px;padding:0 16px;border:1px solid var(--edge);border-radius:8px;background:var(--chip);color:var(--fg);font-size:15px;font-weight:600;text-decoration:none}.back:hover{border-color:var(--muted)}
h2.part{display:flex;align-items:center;gap:10px;margin:30px 2px 0;font-size:13px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--soft)}
h2.part .n{font-weight:600;letter-spacing:0;color:var(--muted)}
.kinds{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;margin-top:18px}
a.kind{display:block;padding:18px 20px;color:inherit;text-decoration:none}
a.kind:hover{border-color:var(--edge)}
a.kind h2{display:flex;align-items:baseline;gap:10px;margin:0;font-size:17px;font-weight:650;letter-spacing:-.015em}
a.kind h2 .go{margin-left:auto;font-size:12.5px;font-weight:500;letter-spacing:0;color:var(--accent)}
a.kind ul{margin:12px 0 0;padding:0;list-style:none;font-size:13px}
a.kind li{display:flex;gap:8px;padding:5px 0;border-top:1px solid var(--line);color:var(--soft)}
a.kind li span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mark{flex:none;font-weight:700}.mark.bad{color:var(--bad)}.mark.ok{color:var(--ok)}.mark.flaky{color:var(--warn)}.mark.skip{color:var(--muted)}
.test{margin-top:14px;scroll-margin-top:70px}
.test>summary{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 14px;padding:18px 20px 14px;cursor:pointer;list-style:none}
.test>summary::-webkit-details-marker{display:none}
.test:not([open])>summary:hover{background:color-mix(in srgb,var(--fg) 3.5%,transparent)}
.test>summary h3{flex:1 1 100%;display:flex;align-items:baseline;gap:10px;margin:0;font-size:18px;font-weight:650;letter-spacing:-.015em}
.test>summary h3::after{content:"";flex:none;align-self:center;margin-left:auto;width:8px;height:8px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(-45deg);transition:transform .15s}
.test[open]>summary h3::after{transform:rotate(45deg)}
.meta{font-size:12.5px;color:var(--muted)}.meta b{color:var(--soft);font-weight:600}
.error{margin:0 20px 18px;padding:13px 16px;border:1px solid color-mix(in srgb,var(--bad) 40%,transparent);border-radius:10px;background:color-mix(in srgb,var(--bad) 8%,transparent)}
.error pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;color:#fecaca}
.error pre.at{margin-top:6px;font-size:12.5px;color:var(--muted)}
.film{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(300px,1fr);gap:1px;border-top:1px solid var(--line);background:var(--line)}
.film.one{grid-template-columns:1fr}.film.one .screen{max-width:760px}
.film>div{background:var(--panel);min-width:0}
.screen{padding:18px 20px 16px}
.screen .stage{border:1px solid var(--edge);border-radius:10px;overflow:hidden;background:#000;line-height:0}
.screen img{width:100%;height:auto;display:block}
.controls{display:flex;align-items:center;gap:8px;margin-top:12px}
.controls button{height:30px;padding:0 12px;font-size:12.5px}
.controls button[aria-pressed=true]{border-color:var(--accent);color:var(--accent)}
.controls .count{font-size:12.5px;color:var(--muted);min-width:9ch}
.controls .full{display:inline-flex;align-items:center;gap:7px;margin-left:auto}
.controls a{margin-left:4px;font-size:12.5px;color:var(--accent);text-decoration:none}.controls a:hover{text-decoration:underline}
html:has(dialog.big[open]){overflow:hidden}
dialog.big{width:100vw;height:100dvh;max-width:none;max-height:none;margin:0;padding:0;border:0;background:var(--bg);color:var(--fg)}
dialog.big[open]{display:flex;flex-direction:column;align-items:center}
dialog.big form{position:absolute;top:10px;right:16px;margin:0}
dialog.big .shut{width:36px;padding:0}
dialog.big .screen{flex:1;min-height:0;display:flex;flex-direction:column;width:min(1920px,100vw);padding:0}
dialog.big .controls{order:-1;min-height:36px;margin:10px 68px 10px 16px}
dialog.big .controls button{height:36px;font-size:13.5px}
dialog.big .controls a{margin-left:auto}
dialog.big .full{display:none}
dialog.big .stage{flex:1;min-height:0;border-width:1px 0 0;border-radius:0}
dialog.big img{height:100%;object-fit:contain}
.note{margin:0;padding:12px 20px;border-top:1px solid var(--line);font-size:12.5px;color:var(--muted)}
.steps{list-style:none;margin:0;padding:8px 0}
.steps>li{padding:10px 18px 10px 16px;border-left:2px solid transparent}
.steps>li.failed{border-left-color:var(--bad);background:color-mix(in srgb,var(--bad) 6%,transparent)}
.steps .head{display:flex;align-items:baseline;gap:9px}
.steps .n{flex:none;width:2.2ch;text-align:right;font-size:12.5px;color:var(--muted)}
.steps .say{flex:1;min-width:0;font-weight:600}
.steps .cost{flex:none;font-size:12px;color:var(--muted);white-space:nowrap}
.steps .acts{display:flex;flex-wrap:wrap;gap:6px;margin:7px 0 0 calc(2.2ch + 9px + 15px + 9px)}
.steps .why{margin:6px 0 0 calc(2.2ch + 9px + 15px + 9px);font-size:13px;color:#fecaca;overflow-wrap:anywhere}
.act{height:26px;max-width:100%;padding:0 10px;border:1px solid var(--edge);border-radius:7px;background:var(--chip);color:var(--soft);font:inherit;font-size:12.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.act:hover{border-color:var(--muted)}.act[aria-current=true]{border-color:var(--accent);color:var(--fg);background:color-mix(in srgb,var(--accent) 14%,transparent)}
.act.failed{border-color:color-mix(in srgb,var(--bad) 55%,transparent);color:#fecaca}
span.act{display:inline-flex;align-items:center;cursor:default}
.tag{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--muted);border:1px solid var(--edge);border-radius:999px;padding:1px 7px;margin-left:8px}
details.more{border-top:1px solid var(--line)}
details.more>summary{display:flex;align-items:center;gap:10px;padding:13px 20px;font-size:13px;font-weight:600;color:var(--soft);cursor:pointer;list-style:none}
details.more>summary::-webkit-details-marker{display:none}
details.more>summary::before{content:"";flex:none;width:6px;height:6px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(-45deg);transition:transform .15s}
details.more[open]>summary::before{transform:rotate(45deg)}
details.more .tally{font-weight:400}
.lines{margin:0;padding:0 20px 16px;list-style:none;font-size:12.5px}
.lines li{display:flex;gap:12px;padding:4px 0;border-top:1px solid var(--line);color:var(--soft);overflow-wrap:anywhere}
.lines li:first-child{border-top:0}
.lines .s{flex:none;width:4ch;color:var(--ok)}.lines .s.bad{color:var(--bad)}.lines .m{flex:none;width:7ch;color:var(--muted)}
.again{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:13px 20px;border-top:1px solid var(--line);font-size:12.5px;color:var(--muted)}
.again code{font-size:12.5px;background:var(--code);border:1px solid var(--line);border-radius:6px;padding:4px 9px;color:var(--soft);overflow-wrap:anywhere}
.rows{margin-top:12px}
.rows .row{display:flex;align-items:baseline;gap:10px;padding:11px 16px;border-top:1px solid var(--line)}
.rows .row .t{flex:1;min-width:0}.rows .row .why{font-size:12.5px;color:var(--muted)}
.rows .file{padding:9px 16px;border-top:1px solid var(--line);font-size:12.5px;color:var(--soft);background:color-mix(in srgb,var(--bg) 45%,var(--panel))}
.rows>:first-child{border-top:0}`;
const NARROW = `.summary{grid-template-columns:1fr 1fr}.film{grid-template-columns:1fr}`;

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const sentence = (text: string): string => text.slice(0, 1).toUpperCase() + text.slice(1);
const count = (tests: ReportTest[], status: ReportTest["status"]): number => tests.filter((t) => t.status === status).length;
const MARK: Record<ReportTest["status"], string> = { failed: '<span class="mark bad">✘</span>', flaky: '<span class="mark flaky">✓</span>', passed: '<span class="mark ok">✓</span>', skipped: '<span class="mark skip">–</span>' };

/** `3 passed · 1 failed · 1 flaky · 1 skipped`, what is none left out but the passed. */
const counts = (tests: ReportTest[]): string =>
  [`${count(tests, "passed")} passed`, ...(["failed", "flaky", "skipped"] as const).flatMap((s) => (count(tests, s) === 0 ? [] : [`${count(tests, s)} ${s}`]))].join(" · ");

const stamp = (run: ReportRun): string => `${run.where} · ${run.at.toISOString().slice(0, 16).replace("T", " ")} UTC · ${counts(run.tests)}`;

function cells(tests: ReportTest[], ms: number, of: string): string[] {
  const calls = tests.reduce((n, t) => n + t.calls, 0);
  return [
    '<section class="summary">',
    `<div><span class="eyebrow">Failed</span><div class="big"><b class="${count(tests, "failed") === 0 ? "" : "bad"}">${count(tests, "failed")}</b><span class="muted">of ${plural(tests.length, of)}</span></div></div>`,
    `<div><span class="eyebrow">Passed</span><div class="big"><b class="ok">${count(tests, "passed")}</b><span class="muted">${[...(count(tests, "flaky") === 0 ? [] : [`${count(tests, "flaky")} more on a retry`]), ...(count(tests, "skipped") === 0 ? [] : [`${count(tests, "skipped")} skipped`])].join(", ")}</span></div></div>`,
    `<div><span class="eyebrow">Time</span><div class="big"><b>${(ms / 1000).toFixed(1)}</b><span class="muted">seconds</span></div></div>`,
    `<div><span class="eyebrow">Model calls</span><div class="big"><b>${calls}</b></div></div>`,
    "</section>",
  ];
}

/** A test's place on its kind's page: what the main page links to. */
const anchor = (tests: ReportTest[], t: ReportTest): string => `t${tests.indexOf(t) + 1}`;

/** The page over the kinds: the run's counts, a card per kind with its counts and its failed tests by name. */
export function mainPage(run: ReportRun): string {
  const kinds = (Object.keys(KINDS) as Kind[]).filter((kind) => run.tests.some((t) => t.kind === kind));
  const cards = kinds.map((kind) => {
    const tests = run.tests.filter((t) => t.kind === kind);
    const failed = tests.filter((t) => t.status === "failed");
    return [
      `<a class="panel kind" href="${KINDS[kind].page}">`,
      `<h2>${failed.length === 0 ? MARK.passed : MARK.failed}${esc(KINDS[kind].name)}<span class="go">${esc(plural(tests.length, "test"))} →</span></h2>`,
      `<div class="meta" style="margin-top:6px">${esc(counts(tests))}</div>`,
      ...(failed.length === 0 ? [] : ["<ul>", ...failed.map((t) => `<li>${MARK.failed}<span>${esc(t.title)}</span></li>`), "</ul>"]),
      "</a>",
    ].join("");
  });
  return htmlPage({ title: `Test run${run.name === undefined ? "" : ` · ${run.name}`}`, eyebrow: "Test run", heading: run.name ?? "All tests", stamp: stamp(run), css: CSS, narrow: NARROW, body: [...cells(run.tests, run.ms, "test"), `<div class="kinds">${cards.join("")}</div>`], script: "" });
}

/** The steps of a film, each with the actions its frames show; an action whose frame has a picture is a button that shows it. */
function steps(film: Film, stills: string[]): string {
  const act = (i: number, text: string, failed: boolean): string =>
    (stills[i] ?? "") === "" ? `<span class="act${failed ? " failed" : ""}">${esc(text)}</span>` : `<button class="act${failed ? " failed" : ""}" data-frame="${i}">${esc(text)}</button>`;
  const rows = film.steps.map((s) => {
    const cost = [...(s.how === "" ? [] : [s.how]), ...(s.calls === 0 ? [] : [plural(s.calls, "model call")]), seconds(s.ms)].join(" · ");
    const acts = film.frames.flatMap((f, i) => (f.step !== s.n ? [] : [act(i, f.failed === true && f.caption.startsWith("✗") ? "The page when it failed" : f.caption, f.failed === true)]));
    return [
      `<li class="${s.ok ? "" : "failed"}">`,
      // A step of a steps function by its number there, as the run's lines say it, with the function beside its words.
      `<div class="head"><span class="n mono">${s.at ?? s.n}</span>${s.ok ? MARK.passed : MARK.failed}<span class="say">${esc(sentence(s.sentence))}${s.kind === "assert" ? '<span class="tag">assert</span>' : ""}${s.of === undefined ? "" : `<span class="tag">${esc(s.of)}</span>`}</span><span class="cost">${esc(cost)}</span></div>`,
      ...(s.reason === undefined ? [] : [`<p class="why">${esc(sentence(s.reason))}</p>`]),
      ...(acts.length === 0 ? [] : [`<div class="acts">${acts.join("")}</div>`]),
      "</li>",
    ].join("");
  });
  // The page as the test ended, where it failed outside its steps.
  const outside = film.frames.flatMap((f, i) => (f.step === undefined ? [act(i, "The page when it failed", true)] : []));
  return `<ol class="steps">${rows.join("")}${outside.length === 0 ? "" : `<li class="failed"><div class="acts" style="margin-left:0">${outside.join("")}</div></li>`}</ol>`;
}

const FULL = '<button class="full"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M9.5 2H14v4.5M14 2 9 7M6.5 14H2V9.5M2 14l5-5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>Full screen</button>';
/** The view a test's pictures open in at the window's size, with its button to close it; Escape closes it too. */
const BIG = '<dialog class="big"><form method="dialog"><button class="shut" aria-label="Close full screen">✕</button></form></dialog>';

/**
 * A failed test, a row until it is opened: then its error, and what its kind has to show. `inline` has its pictures as
 * data: URLs, for a page in one file: there it has no animation to download.
 */
function panel(t: ReportTest, id: string, testDir: string, inline?: Map<string, string>): string {
  const [message = "", ...rest] = (t.error ?? "").split(/\n(?=\s+at )/);
  // Of the stack, the lines in the project's own test files, each by its path in the project.
  const own = (line: string): string => {
    const at = line.indexOf(`/${testDir}/`);
    return `${line.slice(0, Math.max(line.lastIndexOf(" ", at), line.lastIndexOf("(", at)) + 1)}${line.slice(at + 1)}`;
  };
  const stack = rest.join("\n").split("\n").filter((l) => l.includes(`/${testDir}/`) && !l.includes("node_modules")).map((l) => own(l.trim()));
  const film = t.film;
  const stills = (t.pictures?.stills ?? []).map((s) => inline?.get(s) ?? s);
  const pictured = stills.some((s) => s !== "");
  /** More than one frame: something to play and step through. */
  const several = stills.filter((s) => s !== "").length > 1;
  // A film that plays starts on its first frame; one picture is the page when the test failed.
  const start = (several ? stills.find((s) => s !== "") : stills.findLast((s) => s !== "")) ?? "";
  const animation = inline === undefined ? t.pictures?.animation : undefined;
  const lines = film?.console ?? [];
  const network = film?.network ?? [];
  const requests = film?.requests ?? [];
  const refused = network.filter((r) => r.status === undefined || r.status >= 400).length;
  return [
    `<details class="panel test" id="${id}">`,
    `<summary><h3>${MARK[t.status]}${esc(t.title)}</h3><span class="meta"><b>${esc(`${testDir}/${t.file}`)}</b></span><span class="meta">${esc(t.project)}</span><span class="meta">${seconds(t.ms)}</span>${t.calls === 0 ? "" : `<span class="meta">${esc(plural(t.calls, "model call"))}</span>`}<span class="meta">${t.status === "flaky" ? `passed on attempt ${t.attempts}; this is the attempt that failed` : `${plural(t.attempts, "attempt")}`}</span></summary>`,
    `<div class="error"><pre>${esc(message.replace(/^Error: /, ""))}</pre>${stack.length === 0 ? "" : `<pre class="at mono">${esc(stack.join("\n"))}</pre>`}</div>`,
    ...(film === undefined || (film.steps.length === 0 && !pictured)
      ? []
      : [
          `<div class="film${pictured && film.steps.length > 0 ? "" : " one"}"${several ? ` data-frames="${esc(JSON.stringify(stills))}"` : ""}>`,
          ...(pictured
            ? [
                '<div class="screen">',
                // Loaded when the test is opened: a page of thirty failed tests does not fetch thirty pictures.
                `<div class="stage"><img alt="The steps of the test, a frame an action" src="${esc(start)}" loading="lazy"></div>`,
                `<div class="controls">${several ? `<button class="play" aria-pressed="true">▶ Play</button><button class="prev" aria-label="The frame before">‹</button><button class="next" aria-label="The next frame">›</button><span class="count">${plural(stills.filter((s) => s !== "").length, "frame")}</span>` : ""}${FULL}${animation === undefined ? "" : `<a href="${esc(animation)}" download>steps.webp</a>`}</div>`,
                "</div>",
              ]
            : []),
          ...(film.steps.length === 0 ? [] : [`<div>${steps(film, several ? stills : [])}</div>`]),
          "</div>",
        ]),
    ...(t.unpictured === undefined ? [] : [`<p class="note">${esc(t.unpictured)}</p>`]),
    ...(requests.length === 0 ? [] : [`<details class="more" open><summary>Requests<span class="tally muted">${esc(plural(requests.length, "request"))} the test sent</span></summary><ul class="lines mono">${requests.map((r) => `<li><span class="s ${r.status >= 400 ? "bad" : ""}">${r.status}</span><span class="m">${esc(r.method)}</span><span>${esc(r.path)}</span></li>`).join("")}</ul></details>`]),
    ...(t.kind !== "e2e" || film === undefined
      ? []
      : [
          `<details class="more"><summary>Console<span class="tally muted">${lines.length === 0 ? "nothing was logged" : esc(plural(lines.length, "line"))}</span></summary><ul class="lines mono">${lines.map((l) => `<li><span class="m">${esc(l.type)}</span><span>${esc(l.text)}</span></li>`).join("")}</ul></details>`,
          `<details class="more"><summary>Network<span class="tally muted">${esc(plural(network.length, "request"))}, ${refused} refused or failed</span></summary><ul class="lines mono">${network.map((r) => `<li><span class="s ${r.status === undefined || r.status >= 400 ? "bad" : ""}">${r.status ?? "—"}</span><span class="m">${esc(r.method)}</span><span>${esc(r.url)}${r.failure === undefined ? "" : ` (${esc(r.failure)})`}</span></li>`).join("")}</ul></details>`,
        ]),
    `<div class="again">Run it again:<code>${esc(t.again)}</code></div>`,
    "</details>",
  ].join("\n");
}

/**
 * One panel's frames: they play while the test is open, each 1.5 s and the last 3 s, from the first again, as the
 * animation does; a click on an action shows its frame, the arrows step through, Play starts again. Full screen moves the
 * picture and its buttons into the page's dialog, and closing it puts them back; there the arrow keys step too.
 */
const SCRIPT = `for (const film of document.querySelectorAll(".film[data-frames]")) {
  const frames = JSON.parse(film.dataset.frames);
  const shown = frames.map((f, i) => (f === "" ? -1 : i)).filter((i) => i >= 0);
  const img = film.querySelector("img"), count = film.querySelector(".count"), play = film.querySelector(".play"), test = film.closest("details");
  let at = shown[0], timer;
  const show = (i) => {
    at = i;
    img.src = frames[i];
    count.textContent = "frame " + (shown.indexOf(i) + 1) + " of " + shown.length;
    for (const b of film.querySelectorAll("button.act")) b.setAttribute("aria-current", String(Number(b.dataset.frame) === i));
  };
  const run = (k) => {
    show(shown[k]);
    timer = setTimeout(() => run((k + 1) % shown.length), k === shown.length - 1 ? 3000 : 1500);
  };
  const start = () => {
    clearTimeout(timer);
    play.setAttribute("aria-pressed", "true");
    run(0);
  };
  const stop = () => {
    clearTimeout(timer);
    play.setAttribute("aria-pressed", "false");
  };
  const step = (by) => {
    stop();
    show(shown[(shown.indexOf(at) + by + shown.length) % shown.length]);
  };
  for (const b of film.querySelectorAll("button.act")) b.addEventListener("click", () => {
    stop();
    show(Number(b.dataset.frame));
  });
  play.addEventListener("click", start);
  film.querySelector(".prev").addEventListener("click", () => step(-1));
  film.querySelector(".next").addEventListener("click", () => step(1));
  test.addEventListener("toggle", () => (test.open && play.getAttribute("aria-pressed") === "true" ? start() : clearTimeout(timer)));
}
const big = document.querySelector("dialog.big");
for (const full of document.querySelectorAll(".full")) full.addEventListener("click", () => {
  const screen = full.closest(".screen"), home = screen.parentElement;
  big.append(screen);
  big.showModal();
  big.addEventListener("close", () => { home.prepend(screen); full.focus(); }, { once: true });
});
if (big) big.addEventListener("keydown", (e) => big.querySelector(e.key === "ArrowLeft" ? ".prev" : e.key === "ArrowRight" ? ".next" : "none")?.click());`;

/**
 * A kind's page: its failed tests, each a row that opens, the flaky ones with the attempt that failed, the others as a list
 * under their files. With `inline`, the pictures by their paths as data: URLs, it is a page in one file, which has no page
 * to go back to.
 */
export function kindPage(run: ReportRun, kind: Kind, testDir: string, inline?: Map<string, string>): string {
  const tests = run.tests.filter((t) => t.kind === kind);
  const of = (status: ReportTest["status"]): ReportTest[] => tests.filter((t) => t.status === status);
  const part = (title: string, shown: ReportTest[], note = ""): string[] => (shown.length === 0 ? [] : [`<h2 class="part">${esc(title)}<span class="n">${shown.length}${note === "" ? "" : ` · ${esc(note)}`}</span></h2>`, ...shown.map((t) => panel(t, anchor(tests, t), testDir, inline))]);
  const others = [...of("passed"), ...of("skipped")];
  const files = [...new Set(others.map((t) => t.file))];
  return htmlPage({
    title: `${KINDS[kind].name} tests${run.name === undefined ? "" : ` · ${run.name}`}`,
    eyebrow: `${KINDS[kind].name} tests`,
    heading: run.name ?? "Test run",
    stamp: `${run.where} · ${run.at.toISOString().slice(0, 16).replace("T", " ")} UTC · ${counts(tests)}`,
    css: CSS,
    narrow: NARROW,
    body: [
      ...(inline === undefined ? ['<a class="back" href="index.html">← Back</a>'] : []),
      ...cells(tests, tests.reduce((n, t) => n + t.ms, 0), `${kind === "api" ? "API" : "e2e"} test`),
      ...part("Failed", of("failed")),
      ...part("Flaky", of("flaky"), "passed on a retry"),
      ...(others.length === 0
        ? []
        : [
            `<h2 class="part">${of("failed").length + of("flaky").length === 0 ? "Tests" : "The rest"}<span class="n">${others.length}</span></h2>`,
            '<div class="panel rows">',
            ...files.flatMap((file) => [
              `<div class="file mono">${esc(file)}</div>`,
              ...others.filter((t) => t.file === file).map((t) => `<div class="row">${MARK[t.status]}<span class="t">${esc(t.title)}${t.skipped === undefined ? "" : `<div class="why">${esc(t.skipped)}</div>`}</span><span class="meta">${t.status === "skipped" ? "" : esc([seconds(t.ms), ...(t.calls === 0 ? [] : [plural(t.calls, "model call")])].join(" · "))}</span></div>`),
            ]),
            "</div>",
          ]),
    ],
    ...(tests.some((t) => (t.pictures?.stills ?? []).some((still) => still !== "")) ? { bar: [BIG] } : {}),
    script: SCRIPT,
  });
}
