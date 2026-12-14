// The report page of a visual run, one per project and run, in the look and with the behaviour of the visual tester these
// tests replace. Its rows sit in four columns (Failed, Skipped, Passed, New baselines); Compare opens both pictures side by side
// in one viewer that zooms them together; Accept and Accept selected replace baselines through omniqa visual report, which
// serves the page; the language chips filter the columns and Hide accepted folds away what is done. One self-contained file.

/** One page of a visual run. */
export interface VisualResult {
  url: string;
  /** The page's file name, in the run's folder and in baseline/. */
  slug: string;
  /** The hreflang of a language version. */
  lang?: string;
  status: "PASS" | "FAIL" | "SKIP" | "NEW";
  reason: string;
  /** What the page's model calls cost, in dollars. */
  aiCost?: number;
  modelVersion?: string;
  aiProvider?: string;
  reasonSource?: string;
  thought_process?: string;
  verification_trail?: string;
  routineNotes?: string[];
  redAreaNotes?: string[];
}

export interface ReportInput {
  /** The project's name, which titles the report. */
  project: string;
  at: Date;
  results: VisualResult[];
  /** The language of a page that names none. */
  primaryLang: string;
}

/** Stands for the token in the page on disk; omniqa visual report writes its own in as it serves the page. */
export const TOKEN_PLACEHOLDER = "__OMNIQA_VISUAL_TOKEN__";

const escapeHtml = (s: unknown): string => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// A value placed inside an inline <script>: JSON is a valid JS literal, and "<" is escaped so no value can close the script early.
const jsValue = (v: unknown): string => JSON.stringify(v).replace(/</g, "\\u003c");
const langName = (code: string): string => {
  try {
    return new Intl.DisplayNames([code], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
};

// Inline icons (stroke = currentColor), so the report stays one self-contained file.
const svg = (paths: string, cls?: string): string =>
  `<svg class="ic${cls ? " " + cls : ""}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
const ICON = {
  fail: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
  pass: svg('<path d="M20 6 9 17l-5-5"/>'),
  done: svg('<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5.5"/>'),
  skip: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.01"/>'),
  added: svg('<path d="M12 5v14M5 12h14"/>'),
  spend: svg('<circle cx="12" cy="12" r="9"/><path d="M15 8.5h-4.25a1.75 1.75 0 0 0 0 3.5h2.5a1.75 1.75 0 0 1 0 3.5H9"/><path d="M12 6.5v11"/>'),
  compare: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>'),
  image: svg('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>', 'i-sun'),
  moon: svg('<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>', 'i-moon'),
  logo: svg('<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><rect x="7.5" y="7.5" width="9" height="9" rx="1.5"/>'),
};

/** "https://host/path" as its host and path. */
const splitUrl = (u: string): { host: string; path: string } => {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)(.*)$/i.exec(String(u || ""));
  return m ? { host: m[1], path: m[2] || "/" } : { host: "", path: String(u || "") };
};

const usd = (x: number, d = 2): string => (x === 0 ? '$0' : x < Math.pow(10, -d) ? `<$${Math.pow(10, -d).toFixed(d)}` : `$${x.toFixed(d)}`);
const pagesText = (n: number): string => `${n} page${n === 1 ? '' : 's'}`;

type Status = VisualResult["status"];
type Stats = Record<Status, number> & { total: number };

/** The report page of one project's run. */
export function visualReportHtml(o: ReportInput): string {
  const groupResults = o.results;
  const primaryLang = o.primaryLang.toLowerCase();
  const langOf = (data: VisualResult): string => String(data.lang || primaryLang).toLowerCase();
  const date = o.at;
  const timestamp = date.toISOString().replace(/[:.]/g, "-");
  const reportEpoch = date.getTime(); // Accept refuses a page captured again after this
  const deviceLabel = o.project.charAt(0).toUpperCase() + o.project.slice(1);
  const utcLabel = date.toISOString().slice(0, 16).replace("T", " ") + " UTC";

  // On-demand screenshot viewer: a row carries only a button, and its pictures load on click into a full-viewport overlay. A
  // FAIL pair is stitched side by side inside one scroll container with a red seam between the halves, both at equal rendered
  // width: they come from the same native page width, so equal width is equal scale, and one scroll moves both halves together.

  const viewerBlock = `
  <script>
    (function () {
      var ov, stack, row, labels, pane, pct, links, title, msg;
      var zoom = 1, base = 0;
      var SEAM = 3;      // px, the divider between the two halves
      var MAXFIT = 2;    // never auto-upscale past 2x on open

      function build() {
        ov = document.createElement('div');
        ov.className = 'vt-ov';
        ov.innerHTML =
          '<div class="vt-bar">' +
            '<span class="vt-title"></span>' +
            '<span class="vt-grp">' +
              '<button type="button" class="vt-b" data-z="out" title="Zoom out">&minus;</button>' +
              '<span class="vt-pct"></span>' +
              '<button type="button" class="vt-b" data-z="in" title="Zoom in">+</button>' +
            '</span>' +
            '<button type="button" class="vt-b" data-z="fit" title="Fit to width">Fit</button>' +
            '<span class="vt-sp"></span>' +
            '<span class="vt-links"></span>' +
            '<button type="button" class="vt-b" data-vt-close="1">&times; Close</button>' +
          '</div>' +
          '<div class="vt-pane"><div class="vt-stack">' +
            '<div class="vt-labels"></div><div class="vt-row"></div><div class="vt-msg"></div>' +
          '</div></div>';
        document.body.appendChild(ov);
        stack = ov.querySelector('.vt-stack'); row = ov.querySelector('.vt-row');
        labels = ov.querySelector('.vt-labels'); pane = ov.querySelector('.vt-pane');
        pct = ov.querySelector('.vt-pct'); links = ov.querySelector('.vt-links');
        title = ov.querySelector('.vt-title'); msg = ov.querySelector('.vt-msg');
        ov.addEventListener('click', function (e) {
          var t = e.target;
          if (!t || !t.closest) return;
          var z = t.closest('[data-z]');
          if (z) { setZoom(z.getAttribute('data-z')); return; }
          if (t.closest('[data-vt-close]') || t === ov || t === pane || t === stack) close();
        });
        window.addEventListener('resize', apply);
      }

      // Read the pane's padding rather than hardcoding it: the phone breakpoint
      // narrows it, and fit-to-width has to agree with whatever the CSS says.
      function paneW() {
        var cs = getComputedStyle(pane);
        return pane.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      }

      function fitZoom() { return Math.max(0.02, paneW() / base); }

      function apply() {
        if (!base) return;
        var w = Math.max(40, Math.round(base * zoom));
        stack.style.width = w + 'px';
        stack.style.margin = w <= paneW() ? '0 auto' : '0';
        pct.textContent = Math.round(zoom * 100) + '%';
      }

      function setZoom(kind) {
        if (!base) return;
        if (kind === 'in') zoom = Math.min(8, zoom * 1.25);
        else if (kind === 'out') zoom = Math.max(0.02, zoom / 1.25);
        else zoom = fitZoom();
        apply();
      }

      function isOpen() { return ov && ov.style.display === 'flex'; }

      function close() {
        if (!ov) return;
        ov.style.display = 'none';
        row.innerHTML = ''; labels.innerHTML = ''; links.innerHTML = '';
        base = 0;
        document.body.style.overflow = '';
      }

      function open(btn) {
        if (!ov) build();
        var srcs = [], names = [];
        if (btn.dataset.vtA) { srcs.push(btn.dataset.vtA); names.push(btn.dataset.vtLa || 'Baseline'); }
        if (btn.dataset.vtB) { srcs.push(btn.dataset.vtB); names.push(btn.dataset.vtLb || 'New'); }
        if (!srcs.length) return;

        title.textContent = btn.dataset.vtTitle || '';
        labels.innerHTML = '';
        links.innerHTML = '';
        row.innerHTML = '';
        stack.style.width = '';
        base = 0; zoom = 1;
        pct.textContent = '';
        msg.style.display = '';
        msg.textContent = 'Loading' + (srcs.length > 1 ? ' both captures' : '') + '\u2026';

        names.forEach(function (n) {
          var el = document.createElement('span');
          el.textContent = n;
          labels.appendChild(el);
        });
        srcs.forEach(function (src, i) {
          var a = document.createElement('a');
          a.href = src; a.target = '_blank'; a.rel = 'noopener';
          var lx = document.createElement('span');
          lx.className = 'vt-lx';
          lx.textContent = 'original: ';
          a.appendChild(lx);
          a.appendChild(document.createTextNode(names[i].split(' ')[0].toLowerCase() + ' \u2197'));
          links.appendChild(a);
        });

        var left = srcs.length;
        srcs.forEach(function (src) {
          var img = document.createElement('img');
          img.alt = '';
          img.onload = function () {
            if (--left) return;
            var n = row.children.length, nat = 1;
            for (var i = 0; i < n; i++) nat = Math.max(nat, row.children[i].naturalWidth || 1);
            base = nat * n + SEAM * (n - 1);   // equal width per half, so equal scale
            zoom = Math.min(MAXFIT, fitZoom());
            msg.style.display = 'none';
            apply();
          };
          img.onerror = function () { msg.textContent = 'Could not load ' + src; };
          img.src = src;
          row.appendChild(img);
        });

        ov.style.display = 'flex';
        document.body.style.overflow = 'hidden';
      }

      document.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('button[data-vt-a]') : null;
        if (b) { e.preventDefault(); open(b); }
      });
      document.addEventListener('keydown', function (e) {
        if (!isOpen()) return;
        if (e.key === 'Escape') close();
        else if (e.key === '+' || e.key === '=') setZoom('in');
        else if (e.key === '-') setZoom('out');
        else if (e.key === '0') setZoom('fit');
      });
    })();
  </script>
  `;

  // Review and bulk accept: every FAIL row has a checkbox (unchecked), the FAIL header has select-all and Accept selected, and a
  // text filter narrows the rows first. Select-all takes only visible rows and a filter change unchecks every row it hides, so a
  // hidden row is never accepted by surprise. Accept selected asks once, then accepts three at a time through the same request
  // as a row's button; a refused row says why and stays selected. A baseline's Last-Modified after the report's time marks its
  // row accepted for every viewer (one HEAD a FAIL row). The language chips filter every column, the choice in the URL hash
  // (#lang=es); Hide accepted, remembered per browser like the theme, folds the accepted rows away. A page opened from its file
  // cannot accept: its rows say so.
  // This script sits inside a template literal: no backticks, no dollar-brace, no backslashes.
  const appBlock = `
  <script>
    (function () {
      var WEBHOOK = 'accept';
      var TOKEN = ${jsValue(TOKEN_PLACEHOLDER)};
      var BASE = '../..';
      const REPORT_TS = ${reportEpoch};
      var CONCURRENCY = 3;
      var ICON_DONE = ${jsValue(ICON.done)};

      var failRows = [], allRows = [], selAll, acceptBtn, acceptN, selInfo, statusEl, qEl, prog, bar, hideBtn, accN, emptyEl;
      var state = { lang: 'all', q: '' };
      var busy = false, lastIdx = -1, qTimer = null;
      var hideAcc = false, shiftAt = 0, FOLD_MS = 1500, SHIELD_MS = 700;

      function qsa(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
      function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
      function box(r) { return r.querySelector('input.sel'); }
      function eligible(r) { return !!r.getAttribute('data-slug') && !r.classList.contains('is-accepted') && !r.classList.contains('is-busy'); }
      function isAcc(r) { return r.classList.contains('is-accepted'); }

      function setTheme(t) {
        document.documentElement.setAttribute('data-theme', t);
        try { localStorage.setItem('vt-theme', t); } catch (e) {}
        var b = document.querySelector('.theme-btn');
        if (b) b.setAttribute('aria-label', t === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
      }

      function setStatus(text, kind) {
        if (!statusEl) return;
        statusEl.textContent = text || '';
        statusEl.className = 'st-msg' + (kind ? ' st-' + kind : '');
      }

      function progress(done, total) {
        if (!prog) return;
        prog.style.width = total ? Math.round(done / total * 100) + '%' : '0';
        prog.parentNode.hidden = !total;
      }

      function updateSel() {
        var vis = failRows.filter(function (r) { return !r.hidden && eligible(r); });
        var visSel = vis.filter(function (r) { return box(r).checked; }).length;
        var sel = failRows.filter(function (r) { var c = box(r); return c && c.checked && eligible(r); });
        if (selAll) {
          selAll.disabled = busy || !vis.length;
          selAll.checked = !!vis.length && visSel === vis.length;
          selAll.indeterminate = visSel > 0 && visSel < vis.length;
        }
        if (acceptBtn) {
          acceptBtn.disabled = busy || !sel.length;
          acceptN.textContent = String(sel.length);
        }
        if (selInfo) selInfo.textContent = sel.length ? sel.length + ' selected' : '';
        failRows.forEach(function (r) { var c = box(r); r.classList.toggle('is-selected', !!(c && c.checked)); });
        return sel;
      }

      function applyFilters() {
        var all = state.lang === 'all', q = state.q, accHidden = 0;
        allRows.forEach(function (el) {
          var show = all || el.getAttribute('data-lang') === state.lang;
          var isFail = el.classList.contains('r-fail');
          if (show && q && isFail) show = el.getAttribute('data-q').indexOf(q) !== -1;
          // A row accepted a moment ago stays until it has folded away (see fold).
          if (show && isFail && hideAcc && isAcc(el) && !el.classList.contains('is-fresh')) { show = false; accHidden++; }
          el.hidden = !show;
          if (!show && isFail) { var c = box(el); if (c) c.checked = false; }
        });
        qsa('.panel[data-kind]').forEach(function (p) {
          var rows = qsa('.r', p);
          var shown = rows.filter(function (r) { return !r.hidden; }).length;
          var n = p.querySelector('.p-count');
          if (n) n.textContent = shown === rows.length ? String(rows.length) : shown + ' of ' + rows.length;
          var empty = p.querySelector('.p-empty');
          if (empty) empty.hidden = shown > 0;
        });
        if (emptyEl) emptyEl.innerHTML = accHidden
          ? 'Nothing left to review: every ' + (all && !q ? '' : 'matching ') + 'failure is accepted &middot; <a href="#" data-show-acc="1">show ' + (accHidden === 1 ? 'it' : 'all ' + accHidden) + '</a>'
          : 'No failures match the filter.';
        if (bar) {
          qsa('.lang-chip', bar).forEach(function (c) {
            c.setAttribute('aria-pressed', String(c.getAttribute('data-lang') === state.lang));
          });
          var hidden = all ? 0 : failRows.filter(function (r) { return r.getAttribute('data-lang') !== state.lang && !(hideAcc && isAcc(r)); }).length;
          var note = bar.querySelector('.lang-note');
          note.hidden = !hidden;
          note.innerHTML = hidden ? hidden + ' FAIL' + (hidden > 1 ? 's' : '') + ' in other languages hidden by this filter &middot; <a href="#" data-lang-show="all">show all</a>' : '';
        }
        var qn = document.getElementById('vt-qnote');
        if (qn) {
          var m = q ? failRows.filter(function (r) { return !r.hidden; }).length + accHidden : 0;
          qn.hidden = !q;
          qn.innerHTML = q ? m + (m === 1 ? ' match' : ' matches') + ' &middot; <a href="#" data-clear-q="1">clear filter</a>' : '';
        }
        lastIdx = -1;
        updateSel();
      }

      function setRowMsg(r, html) {
        var m = r.querySelector('.r-msg');
        if (!m) return;
        m.innerHTML = html || '';
        m.hidden = !html;
      }

      function markAccepted(r, when, earlier) {
        r.classList.remove('is-busy');
        r.classList.remove('is-error');
        r.classList.add('is-accepted');
        var c = box(r);
        if (c) { c.checked = false; c.disabled = true; }
        var t = new Date(when).toLocaleString();
        var slot = r.querySelector('.acc-slot');
        var hm = new Date(when).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        if (slot) slot.innerHTML = '<span class="acc-done" title="Baseline updated ' + esc(t) + '">' + ICON_DONE + '<span>Accepted</span><span class="acc-time">' + esc(hm) + '</span></span>';
        setRowMsg(r, earlier ? 'Baseline already updated ' + esc(t) + ', after this report was generated.' : '');
        countAccepted();
        if (!hideAcc) return;
        if (earlier) { moved(r); applyFilters(); } else fold(r);
      }

      // Hiding a row moves every row under it up. When that happens on screen, the per-row Accept
      // ignores clicks for a moment: the click was aimed before the move (see the click handler).
      function moved(r) { if (r.getBoundingClientRect().top < window.innerHeight) shiftAt = Date.now(); }

      function countAccepted() {
        if (accN) accN.textContent = String(failRows.filter(isAcc).length);
      }

      function setHide(on, save) {
        hideAcc = !!on;
        if (save) { try { localStorage.setItem('vt-hide-accepted', hideAcc ? '1' : '0'); } catch (e) {} }
        if (hideBtn) hideBtn.setAttribute('aria-checked', String(hideAcc));
        // The switch applies at once, to rows still waiting to fold as well.
        failRows.forEach(function (r) {
          r.classList.remove('is-fresh');
          if (r._fold) { r._fold.cancel(); r._fold = null; r.style.overflow = ''; }
        });
        applyFilters();
      }

      // A row accepted while Hide accepted is on keeps its Accepted status on screen for a moment,
      // then folds away.
      function fold(r) {
        r.classList.add('is-fresh');
        setTimeout(function () {
          if (!hideAcc || !r.classList.contains('is-fresh')) return;
          function gone() { r._fold = null; r.style.overflow = ''; r.classList.remove('is-fresh'); moved(r); applyFilters(); }
          var still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          if (r.hidden || still || !r.animate) { gone(); return; }
          moved(r);
          r.style.overflow = 'hidden';
          var a = r._fold = r.animate([
            { height: r.offsetHeight + 'px', opacity: 1 },
            { height: '0px', opacity: 0, paddingTop: '0px', paddingBottom: '0px', borderTopWidth: '0px' }
          ], { duration: 220, easing: 'ease-in', fill: 'forwards' });
          a.onfinish = function () { gone(); a.cancel(); };
        }, FOLD_MS);
      }

      function acceptOne(r) {
        var slug = r.getAttribute('data-slug');
        var btn = r.querySelector('[data-accept-slug]');
        r.classList.add('is-busy');
        r.classList.remove('is-error');
        setRowMsg(r, '');
        if (btn) { btn.disabled = true; btn.setAttribute('data-label', btn.innerHTML); btn.textContent = 'Accepting…'; }
        var url = WEBHOOK + '?slug=' + encodeURIComponent(slug) + '&token=' + encodeURIComponent(TOKEN) + '&reportTs=' + REPORT_TS;
        var asked = location.protocol === 'file:' ? Promise.reject(new Error('this page was opened from its file: open it with omniqa visual report to accept')) : fetch(url, { cache: 'no-store' });
        return asked.then(function (res) {
          return res.json().catch(function () { return null; }).then(function (body) {
            if (!res.ok || (body && body.status === 'error')) throw new Error(body && body.message ? body.message : 'Server returned ' + res.status);
            markAccepted(r, Date.now(), false);
            return true;
          });
        }).catch(function (err) {
          r.classList.remove('is-busy');
          r.classList.add('is-error');
          if (btn) { btn.disabled = false; btn.innerHTML = btn.getAttribute('data-label') || 'Accept'; }
          setRowMsg(r, 'Not accepted: ' + esc(err && err.message ? err.message : String(err)));
          return false;
        });
      }

      function acceptMany(list) {
        var total = list.length, done = 0, ok = 0, next = 0;
        if (!total) return;
        busy = true;
        updateSel();
        progress(0, total);
        setStatus('Accepting 0 of ' + total + '…', '');
        function finish() {
          busy = false;
          var bad = total - ok;
          progress(0, 0);
          setStatus(bad
            ? ok + ' accepted, ' + bad + ' not. Each refused row says why and stays selected; Accept selected retries it.'
            : ok + ' accepted.', bad ? 'err' : 'ok');
          updateSel();
          if (bad) { var first = failRows.filter(function (r) { return r.classList.contains('is-error'); })[0]; if (first) first.scrollIntoView({ block: 'center' }); }
        }
        function pump() {
          if (next >= total) return;
          var r = list[next++];
          acceptOne(r).then(function (good) {
            done++;
            if (good) ok++;
            progress(done, total);
            if (done === total) finish();
            else { setStatus('Accepting ' + done + ' of ' + total + '…', ''); pump(); }
          });
        }
        for (var k = 0; k < Math.min(CONCURRENCY, total); k++) pump();
      }

      function confirmAccept(n, go) {
        var d = document.getElementById('vt-confirm');
        var what = n + ' new version' + (n === 1 ? '' : 's');
        if (!d || typeof d.showModal !== 'function') {
          if (window.confirm('Accept ' + what + '? Their baselines are replaced with the captures in this report.')) go();
          return;
        }
        d.querySelector('[data-n]').textContent = what;
        d.querySelector('[data-go]').textContent = 'Accept ' + n;
        d.returnValue = '';
        d.onclose = function () { d.onclose = null; if (d.returnValue === 'ok') go(); };
        d.showModal();
      }

      // Already accepted since this report was generated (see above).
      function checkAccepted() {
        var list = failRows.filter(function (r) { return r.getAttribute('data-slug'); });
        var i = 0;
        function next() {
          if (i >= list.length) return;
          var r = list[i++];
          fetch(BASE + '/baseline/' + encodeURIComponent(r.getAttribute('data-slug')) + '.png?v=' + Date.now(), { method: 'HEAD', cache: 'no-store' })
            .then(function (res) {
              if (!res.ok) return;
              var lm = Date.parse(res.headers.get('Last-Modified') || '');
              if (lm && lm > REPORT_TS && !r.classList.contains('is-accepted') && !r.classList.contains('is-busy')) {
                markAccepted(r, lm, true);
                updateSel();
              }
            })
            .catch(function () {})
            .then(next);
        }
        for (var k = 0; k < 6; k++) next();
      }

      document.addEventListener('click', function (e) {
        var t = e.target;
        if (!t || !t.closest) return;
        if (t.matches('input.sel')) {
          var r = t.closest('.r-fail'), idx = failRows.indexOf(r);
          // Shift-click checks or unchecks the whole visible range since the last click.
          if (e.shiftKey && lastIdx >= 0 && idx >= 0 && idx !== lastIdx) {
            for (var k = Math.min(lastIdx, idx); k <= Math.max(lastIdx, idx); k++) {
              if (!failRows[k].hidden && eligible(failRows[k])) box(failRows[k]).checked = t.checked;
            }
          }
          lastIdx = idx;
          updateSel();
          return;
        }
        var acc = t.closest('[data-accept-slug]');
        if (acc) {
          e.preventDefault();
          // A row that just dropped out (Hide accepted) moved the next row's Accept to where the pointer
          // was, so a click in that moment was aimed at something else: it must not accept a page unseen.
          if (Date.now() - shiftAt < SHIELD_MS) return;
          if (!busy && !acc.disabled) {
            setStatus('', '');
            acceptOne(acc.closest('.r-fail')).then(updateSel);
          }
          return;
        }
        var chip = t.closest('.lang-chip, [data-lang-show]');
        if (chip) {
          e.preventDefault();
          var lang = chip.getAttribute('data-lang') || chip.getAttribute('data-lang-show');
          history.replaceState(null, '', lang === 'all' ? location.pathname + location.search : '#lang=' + lang);
          state.lang = lang;
          applyFilters();
          return;
        }
        if (t.closest('[data-clear-q]')) {
          e.preventDefault();
          if (qEl) qEl.value = '';
          state.q = '';
          applyFilters();
          return;
        }
        if (t.closest('#vt-hide, [data-show-acc]')) {
          e.preventDefault();
          setHide(t.closest('[data-show-acc]') ? false : !hideAcc, true);
          return;
        }
        if (t.closest('.theme-btn')) {
          setTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light');
        }
      });

      document.addEventListener('DOMContentLoaded', function () {
        failRows = qsa('.r-fail');
        allRows = qsa('.r');
        selAll = document.getElementById('vt-all');
        acceptBtn = document.getElementById('vt-accept');
        acceptN = document.getElementById('vt-n');
        selInfo = document.getElementById('vt-selinfo');
        statusEl = document.getElementById('vt-status');
        qEl = document.getElementById('vt-q');
        prog = document.getElementById('vt-prog');
        bar = document.querySelector('.lang-bar');
        hideBtn = document.getElementById('vt-hide');
        accN = document.getElementById('vt-accn');
        emptyEl = document.getElementById('vt-empty');
        setTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark');
        try { hideAcc = localStorage.getItem('vt-hide-accepted') === '1'; } catch (e) {}
        if (hideBtn) hideBtn.setAttribute('aria-checked', String(hideAcc));

        if (selAll) selAll.addEventListener('change', function () {
          var on = selAll.checked;
          failRows.forEach(function (r) { if (!r.hidden && eligible(r)) box(r).checked = on; });
          lastIdx = -1;
          setStatus('', '');
          updateSel();
        });
        if (acceptBtn) acceptBtn.addEventListener('click', function () {
          var sel = updateSel();
          if (busy || !sel.length) return;
          confirmAccept(sel.length, function () { acceptMany(sel); });
        });
        if (qEl) qEl.addEventListener('input', function () {
          clearTimeout(qTimer);
          qTimer = setTimeout(function () { state.q = qEl.value.trim().toLowerCase(); applyFilters(); }, 120);
        });

        var m = /lang=([a-z-]+)/i.exec(location.hash);
        state.lang = m ? m[1].toLowerCase() : 'all';
        if (!bar || !bar.querySelector('.lang-chip[data-lang="' + state.lang + '"]')) state.lang = 'all';

        qsa('time[data-local]').forEach(function (el) {
          var d = new Date(el.getAttribute('datetime'));
          if (!isNaN(d.getTime())) el.textContent = d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
        });
        applyFilters();
        checkAccepted();
      });
    })();
  </script>
  `;

  // 2. Build the rows
  // Every row is {lang, html}: the row is tagged with its language so the language bar can
  // filter the columns in the browser, and langStats feeds the bar's chips. A FAIL row's
  // data-q is what the text filter searches: its URL and reason, nothing else.
  type Row = { lang: string; html: string };
  const failRows: Row[] = [], passRows: Row[] = [], skipRows: Row[] = [], newRows: Row[] = [];
  const langStats: Record<string, Stats> = {};
  const rowHtml = (kind: string, lang: string, inner: string, attrs?: string): string =>
    `<div class="r r-${kind}" data-lang="${escapeHtml(lang)}"${attrs || ''}>${inner}</div>`;

  for (const data of groupResults) {
    const lang = langOf(data);
    const st = langStats[lang] || (langStats[lang] = { total: 0, PASS: 0, FAIL: 0, SKIP: 0, NEW: 0 });
    st.total++;
    if (st[data.status] !== undefined) st[data.status]++;
    const tag = lang !== primaryLang
      ? `<span class="lang-tag" title="${escapeHtml(langName(lang))}">${escapeHtml(lang.toUpperCase())}</span>`
      : '';
    const u = splitUrl(data.url);
    const urlLine = `<div class="r-url">${tag}<a href="${escapeHtml(data.url)}" target="_blank" rel="noopener" title="${escapeHtml(data.url)}"><span class="u-host">${escapeHtml(u.host)}</span><span class="u-path">${escapeHtml(u.path)}</span></a></div>`;
    const reason = String(data.reason || '');

    if (data.status === 'PASS') {
      const imageUrl = `../../baseline/${encodeURIComponent(data.slug)}.png?v=${timestamp}`;
      passRows.push({ lang, html: rowHtml('pass', lang, `
        ${urlLine}
        <button type="button" class="btn btn-sm btn-ghost" data-vt-a="${escapeHtml(imageUrl)}" data-vt-la="Baseline" data-vt-title="${escapeHtml(data.url)}">${ICON.image}View</button>`) });
    }
    else if (data.status === 'FAIL') {
      const crashed = reason.startsWith('Screenshot crashed');
      const newImageUrl = `${encodeURIComponent(data.slug)}.new.jpg`;
      // The run's own copy of the baseline as it was compared, never the live file Accept overwrites.
      const baselineImageUrl = `${encodeURIComponent(data.slug)}.baseline.jpg`;
      // What changed in the highlighted regions the verdict did not name (reshuffled cards, a rotated
      // row, content pushed down), so every box on the evidence image has a word next to it.
      // A large red box (a whole card grid) also gets a reddish line for what else changed inside it.
      const notes = Array.isArray(data.routineNotes) ? data.routineNotes.filter(Boolean) : [];
      const redNotes = Array.isArray(data.redAreaNotes) ? data.redAreaNotes.filter(Boolean) : [];
      const routine = (redNotes.length ? `<p class="r-routine r-redarea"><span class="rt-l">Other changes:</span> ${redNotes.map(n => escapeHtml(n)).join(' ')}</p>` : '')
        + (notes.length ? `<p class="r-routine"><span class="rt-l">Possible noise:</span> ${notes.map(n => escapeHtml(n)).join(' ')}</p>` : '');
      const meta = [];
      if (data.modelVersion || data.reasonSource) {
        meta.push(`<span>AI model: ${escapeHtml(data.modelVersion || 'n/a')}${data.aiProvider && data.aiProvider !== 'primary' ? ' via ' + escapeHtml(data.aiProvider) : ''}</span>`);
        if (data.reasonSource && data.reasonSource !== 'model') meta.push(`<span>reason source: ${escapeHtml(data.reasonSource)}</span>`);
      }
      // The verification trail rides along, so a questionable verdict is diagnosable from the report alone.
      const more = (data.thought_process ? `<details><summary>AI reasoning</summary><div class="more-body">${escapeHtml(data.thought_process)}</div></details>` : '')
        + (data.verification_trail ? `<details><summary>Verification trail</summary><div class="more-body mono">${escapeHtml(data.verification_trail)}</div></details>` : '');
      // A crashed capture has nothing to compare or accept, so its checkbox stays disabled.
      const actions = crashed ? '' : `
          <button type="button" class="btn btn-sm" data-vt-a="${escapeHtml(baselineImageUrl)}" data-vt-b="${escapeHtml(newImageUrl)}" data-vt-la="Baseline" data-vt-lb="New (highlighted)" data-vt-title="${escapeHtml(data.url)}">${ICON.compare}Compare</button>
          <span class="acc-slot"><button type="button" class="btn btn-sm btn-ok" data-accept-slug="${escapeHtml(data.slug)}" title="Replace this page's baseline with the new capture">${ICON.pass}Accept</button></span>`;
      failRows.push({ lang, html: rowHtml('fail', lang, `
        <label class="pick" title="${crashed ? 'Nothing to accept: the capture failed' : 'Select this page'}"><input type="checkbox" class="sel" aria-label="Select ${escapeHtml(data.url)}"${crashed ? ' disabled' : ''}></label>
        <div class="r-main">
          ${urlLine}
          <p class="r-reason">${escapeHtml(reason)}</p>
          ${routine}
          ${meta.length ? `<div class="r-meta">${meta.join('')}</div>` : ''}
          ${more ? `<div class="r-more">${more}</div>` : ''}
          <div class="r-msg" role="status" hidden></div>
        </div>
        <div class="r-acts">${actions}
        </div>`, `${crashed ? '' : ` data-slug="${escapeHtml(data.slug)}"`} data-q="${escapeHtml((data.url + ' ' + reason.replace(/<[^>]*>/g, ' ')).toLowerCase())}"`) });
    }
    else if (data.status === 'SKIP') {
      skipRows.push({ lang, html: rowHtml('skip', lang, `
        ${urlLine}
        <p class="r-reason">${escapeHtml(reason || 'Skipped')}</p>`) });
    }
    else if (data.status === 'NEW') {
      newRows.push({ lang, html: rowHtml('new', lang, urlLine) });
    }
  }

  // Language bar: one chip per language, its dot coloured by the worst result in
  // that language, so a FAIL in any language is visible at a glance; clicking a chip filters
  // the columns to that language. "All" is the default view. Only rendered when the run
  // covers more than one language.
  const langCodes = Object.keys(langStats).toSorted((a, b) =>
    (a === primaryLang ? -1 : b === primaryLang ? 1 : a.localeCompare(b)));
  const STATUSES: Status[] = ['FAIL', 'SKIP', 'NEW', 'PASS'];
  const worst = (s: Stats): string => STATUSES.find(k => s[k] > 0) || 'PASS';
  const chip = (code: string, label: string, title: string, s: Stats): string => {
    const w = worst(s);
    const n = s.total > 1 ? `<span class="lc-n">${s.total}</span>` : '';
    const fails = s.FAIL > 0 ? `<span class="lc-fail">${s.FAIL} FAIL</span>` : '';
    return `<button type="button" class="lang-chip st-${w.toLowerCase()}" data-lang="${escapeHtml(code)}" aria-pressed="false" title="${escapeHtml(title)}"><span class="lc-dot"></span>${escapeHtml(label)}${n}${fails}</button>`;
  };
  const describe = (s: Stats): string => STATUSES.filter(k => s[k] > 0).map(k => `${s[k]} ${k}`).join(', ');
  const allStats: Stats = { total: groupResults.length, PASS: 0, FAIL: 0, SKIP: 0, NEW: 0 };
  for (const s of Object.values(langStats)) for (const k of STATUSES) allStats[k] += s[k];
  const langBar = langCodes.length > 1 ? `
      <nav class="card lang-bar" aria-label="Filter by language">
        <div class="lang-head"><strong>Languages (${langCodes.length})</strong><span class="lang-hint">Dot = worst result in that language &middot; click to filter</span></div>
        <div class="lang-chips">
          ${chip('all', 'All', `All languages: ${describe(allStats)}`, allStats)}
          ${langCodes.map(c => chip(c, c.toUpperCase(),
              `${langName(c)}: ${langStats[c].total} page${langStats[c].total > 1 ? 's' : ''}, ${describe(langStats[c])}`, langStats[c])).join('')}
        </div>
        <div class="lang-note" hidden></div>
      </nav>` : '';

  // Summary: one tile per outcome (icon + label + count, so no outcome is told by colour alone)
  // and a thin bar splitting the run into the same parts in the same order.
  const total = groupResults.length;
  const share = (n: number): string => total ? `${Math.round(n / total * 1000) / 10}%` : '0%';
  const parts: [string, string, number, string][] = [
    ['fail', 'Failed', failRows.length, ICON.fail],
    ['skip', 'Skipped', skipRows.length, ICON.skip],
    ['pass', 'Passed', passRows.length, ICON.pass],
    ['new', 'New baselines', newRows.length, ICON.added],
  ];
  const tiles = parts.filter(p => p[0] !== 'new' || p[2] > 0).map(([k, label, n, icon]) =>
    `<a class="tile t-${k}${n ? '' : ' is-zero'}" href="#${k}"><span class="t-ic">${icon}</span><span class="t-txt"><span class="t-v">${n}</span><span class="t-l">${label}</span></span></a>`).join('');
  // AI spend: what this run's AI calls cost, summed from each page's aiCost. Not a link: there is no list of costs to jump to.
  const costed = groupResults.filter(item => typeof item.aiCost === 'number');
  const spent = costed.reduce((s, item) => s + (item.aiCost ?? 0), 0);
  const uncosted = groupResults.filter(item => typeof item.aiCost !== 'number' && item.modelVersion).length;
  const spendTitle = `What this run's AI calls cost, as billed by OpenRouter: the verdicts, retries and verification checks for the ${pagesText(costed.length)} that went to the AI`
    + (costed.length ? ` (${usd(spent / costed.length, 3)} per page on average).` : '.')
    + ' A call that never answered has no known cost and is not included.'
    + (uncosted ? ` ${pagesText(uncosted)} checked by AI reported no cost.` : '');
  const spendTile = `<div class="tile t-spend${costed.length ? '' : ' is-zero'}" title="${escapeHtml(spendTitle)}"><span class="t-ic">${ICON.spend}</span><span class="t-txt"><span class="t-v">${usd(spent)}</span><span class="t-l">AI spend &middot; ${pagesText(costed.length)}</span></span></div>`;
  const shown = parts.filter(p => p[2] > 0);
  const segbar = shown.length ? `<div class="segbar" role="img" aria-label="${escapeHtml(shown.map(p => `${p[1]}: ${p[2]} (${share(p[2])})`).join(', '))}">${
    shown.map(p => `<span class="seg s-${p[0]}" style="flex-grow:${p[2]}" title="${p[1]}: ${p[2]} (${share(p[2])})"></span>`).join('')}</div>` : '';

  // 3. The panels. FAIL is the only one you act on, so it gets the wide column (first on a
  // phone) and its header stays pinned while you scroll its rows.
  const failControls = failRows.length ? `
          <label class="selall" title="Select every visible failure"><input type="checkbox" id="vt-all" aria-label="Select all visible failures"><span class="selall-t">Select all</span></label>` : '';
  const failTools = failRows.length ? `
          <div class="p-tools">
            <label class="search">${ICON.search}<input type="search" id="vt-q" placeholder="Filter by URL or reason" aria-label="Filter failures by URL or reason" autocomplete="off" spellcheck="false"></label>
            <button type="button" class="btn tgl" id="vt-hide" role="switch" aria-checked="false" title="Show only the failures that are not accepted yet"><span class="sw" aria-hidden="true"></span>Hide accepted<span class="btn-n" id="vt-accn">0</span></button>
          </div>
          <button type="button" class="btn btn-ok" id="vt-accept" disabled>Accept selected<span class="btn-n" id="vt-n">0</span></button>` : '';
  const failPanel = `
      <section class="panel p-fail" id="fail" data-kind="fail">
        <div class="p-head">
          <div class="p-row">${failControls}
            <h2 class="p-title"><span class="p-ic">${ICON.fail}</span>Failed<span class="p-count">${failRows.length}</span></h2>${failTools}
          </div>
          ${failRows.length ? `<div class="p-sub">
            <span class="p-msgs"><span id="vt-selinfo"></span><span id="vt-qnote" hidden></span><span id="vt-status" class="st-msg" role="status" aria-live="polite"></span></span>
            <span class="legend">In Compare: <i class="lg lg-red"></i>reported change <i class="lg lg-amber"></i>other change</span>
          </div>
          <div class="p-progress" hidden><span id="vt-prog"></span></div>` : ''}
        </div>
        <div class="p-body">${failRows.map(r => r.html).join('')}
          <div class="p-empty"${failRows.length ? ' id="vt-empty" hidden' : ''}>${failRows.length ? 'No failures match the filter.' : 'No failures in this run.'}</div>
        </div>
      </section>`;
  const sidePanel = (kind: string, label: string, icon: string, rows: Row[], emptyText: string): string => `
      <section class="panel p-${kind}" id="${kind}" data-kind="${kind}">
        <div class="p-head"><div class="p-row"><h2 class="p-title"><span class="p-ic">${icon}</span>${label}<span class="p-count">${rows.length}</span></h2></div></div>
        <div class="p-body">${rows.map(r => r.html).join('')}
          <div class="p-empty"${rows.length ? ' hidden' : ''}>${rows.length ? 'None in this language.' : emptyText}</div>
        </div>
      </section>`;


  // 4. Generate HTML
  // Dark by default; the toggle in the header switches to light and is remembered per browser.
  // The colours are tokens on :root, redefined once for light.
  return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="dark light">
    <title>${deviceLabel} report &middot; ${utcLabel}</title>
    <script>try { var t = localStorage.getItem('vt-theme'); if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t); } catch (e) {}</script>
    <style>
      :root {
        color-scheme: dark;
        --bg:#161a22; --surface:#1d222c; --surface-2:#232935; --surface-3:#2c3341;
        --border:#333b4b; --border-2:#434d61;
        --text:#f0f3f8; --text-2:#c7cdd8; --text-3:#9aa3b5;
        --accent:#93b9ff; --accent-2:#5590ff;
        --fail:#ff6b63; --skip:#f0b43c; --pass:#3cc98b; --new:#6aa5ff;
        --fail-soft:rgba(255,107,99,.17); --skip-soft:rgba(240,180,60,.18); --pass-soft:rgba(60,201,139,.17); --new-soft:rgba(106,165,255,.18);
        --spend:#b9a4ff; --spend-soft:rgba(167,139,250,.2); --red-note:#ec9a92;
        --fail-text:#ffa39c; --pass-text:#74e3b2;
        --ok-btn:#36c486; --ok-btn-hover:#2fb078; --on-ok:#08140e; --ok-n-bg:rgba(0,0,0,.16);
        --row-hover:rgba(255,255,255,.035); --row-selected:rgba(147,185,255,.11);
        --url:#a5c6ff; --tag-fg:#ddd2ff; --tag-bg:rgba(167,139,250,.26); --tag-border:rgba(180,160,255,.65);
        --shadow:0 1px 2px rgba(0,0,0,.25), 0 10px 28px rgba(0,0,0,.2);
        --radius:14px;
        --font:ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
        --mono:ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
      }
      :root[data-theme="light"] {
        color-scheme: light;
        --bg:#f3f5f8; --surface:#ffffff; --surface-2:#f7f8fa; --surface-3:#eef1f5;
        --border:#e3e7ee; --border-2:#cdd4df;
        --text:#151922; --text-2:#454f62; --text-3:#687286;
        --accent:#2f6fdf; --accent-2:#2f6fdf;
        --fail:#d43d3d; --skip:#b87d0b; --pass:#1e9160; --new:#2f6fdf;
        --fail-soft:rgba(212,61,61,.09); --skip-soft:rgba(184,125,11,.11); --pass-soft:rgba(30,145,96,.10); --new-soft:rgba(47,111,223,.10);
        --spend:#6b4fd8; --spend-soft:rgba(107,79,216,.10); --red-note:#b5524b;
        --fail-text:#b42323; --pass-text:#17784e;
        --ok-btn:#1e8754; --ok-btn-hover:#176f45; --on-ok:#ffffff; --ok-n-bg:rgba(255,255,255,.22);
        --row-hover:rgba(16,24,40,.025); --row-selected:rgba(47,111,223,.07);
        --url:#1d5bd6; --tag-fg:#5b21b6; --tag-bg:rgba(124,58,237,.10); --tag-border:rgba(124,58,237,.40);
        --shadow:0 1px 2px rgba(16,24,40,.05), 0 8px 24px rgba(16,24,40,.06);
      }
      * { box-sizing:border-box; }
      [hidden] { display:none !important; }
      html { -webkit-text-size-adjust:100%; }
      body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 var(--font); -webkit-font-smoothing:antialiased; }
      a { color:var(--accent); text-decoration:none; }
      a:hover { text-decoration:underline; }
      :focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
      .ic { display:block; flex:0 0 auto; }
      .wrap { max-width:1440px; margin:0 auto; padding:24px 24px 72px; }

      /* header */
      .top { display:flex; align-items:center; justify-content:space-between; gap:16px; margin-bottom:18px; }
      .brand { display:flex; align-items:center; gap:12px; min-width:0; }
      .logo { width:42px; height:42px; border-radius:12px; display:grid; place-items:center; flex:0 0 auto; color:#fff;
              background:linear-gradient(135deg, #3d7bfd, #7c5cf6); box-shadow:0 6px 18px rgba(61,123,253,.3); }
      .logo .ic { width:22px; height:22px; }
      h1 { margin:0; font-size:20px; line-height:1.25; font-weight:650; letter-spacing:-.01em; display:flex; flex-wrap:wrap; align-items:center; gap:4px 10px; }
      .dev { font-size:11.5px; font-weight:650; letter-spacing:.06em; text-transform:uppercase; padding:2px 9px; border-radius:999px;
             color:var(--text-2); background:var(--surface-3); border:1px solid var(--border); }
      .sub { margin-top:3px; font-size:13px; color:var(--text-3); }
      .icon-btn { width:40px; height:40px; flex:0 0 auto; display:grid; place-items:center; border-radius:11px; cursor:pointer;
                  color:var(--text-2); background:var(--surface); border:1px solid var(--border); }
      .icon-btn:hover { color:var(--text); background:var(--surface-2); border-color:var(--border-2); }
      .theme-btn .i-moon { display:none; }
      :root[data-theme="light"] .theme-btn .i-sun { display:none; }
      :root[data-theme="light"] .theme-btn .i-moon { display:block; }

      .card, .panel { background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); box-shadow:var(--shadow); }
      .summary { padding:14px; margin-bottom:14px; }
      .tiles { display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:10px; }
      .tile { display:flex; align-items:center; gap:12px; padding:11px 13px; border-radius:11px; color:var(--text);
              background:var(--surface-2); border:1px solid var(--border); }
      .tile:hover { text-decoration:none; border-color:var(--border-2); }
      .t-ic { width:34px; height:34px; border-radius:10px; display:grid; place-items:center; flex:0 0 auto; }
      .t-fail .t-ic, .p-fail .p-ic { background:var(--fail-soft); color:var(--fail); }
      .t-skip .t-ic, .p-skip .p-ic { background:var(--skip-soft); color:var(--skip); }
      .t-pass .t-ic, .p-pass .p-ic { background:var(--pass-soft); color:var(--pass); }
      .t-new .t-ic, .p-new .p-ic { background:var(--new-soft); color:var(--new); }
      .t-spend .t-ic { background:var(--spend-soft); color:var(--spend); }
      .t-spend { cursor:default; }
      .t-txt { display:flex; flex-direction:column; min-width:0; }
      .t-v { font-size:22px; line-height:1.15; font-weight:650; font-variant-numeric:tabular-nums; }
      .t-l { font-size:12.5px; color:var(--text-2); }
      .tile.is-zero .t-v { color:var(--text-3); }
      .segbar { display:flex; gap:2px; height:8px; margin-top:14px; border-radius:999px; overflow:hidden; }
      .seg { flex:1 1 0; min-width:4px; }
      .s-fail { background:var(--fail); } .s-skip { background:var(--skip); } .s-pass { background:var(--pass); } .s-new { background:var(--new); }

      /* language bar + per-row language tag */
      .lang-bar { padding:12px 14px; margin-bottom:14px; }
      .lang-head { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 12px; margin-bottom:10px; font-size:13px; }
      .lang-head strong { font-weight:600; }
      .lang-hint { font-size:12px; color:var(--text-3); }
      .lang-chips { display:flex; flex-wrap:wrap; gap:6px; }
      .lang-chip { display:inline-flex; align-items:center; gap:7px; padding:5px 11px; border-radius:999px; cursor:pointer; white-space:nowrap;
                   font:inherit; font-size:12.5px; font-weight:600; color:var(--text); background:var(--surface-2); border:1px solid var(--border); }
      .lang-chip:hover { background:var(--surface-3); border-color:var(--border-2); }
      .lang-chip[aria-pressed="true"] { background:var(--text); border-color:var(--text); color:var(--bg); }
      .lc-dot { width:8px; height:8px; border-radius:50%; flex:0 0 auto; background:var(--pass); }
      .st-fail .lc-dot { background:var(--fail); } .st-skip .lc-dot { background:var(--skip); } .st-new .lc-dot { background:var(--new); }
      .lc-n { font-weight:500; color:var(--text-3); }
      .lang-chip[aria-pressed="true"] .lc-n { color:inherit; opacity:.7; }
      .lc-fail { padding:0 7px; border-radius:999px; font-size:11px; line-height:18px; color:var(--fail-text); background:var(--fail-soft); }
      .lang-chip[aria-pressed="true"] .lc-fail { color:#fff; background:var(--fail); }
      .lang-note { margin-top:10px; font-size:12.5px; color:var(--fail-text); }
      .lang-note a { color:inherit; text-decoration:underline; }
      .lang-warn { margin-bottom:14px; padding:11px 14px; border-radius:var(--radius); font-size:13.5px;
                   color:var(--text); background:var(--skip-soft); border:1px solid var(--skip); }
      .lang-tag { flex:0 0 auto; padding:0 7px; border-radius:6px; font-size:11px; font-weight:700; line-height:20px; letter-spacing:.05em;
                  color:var(--tag-fg); background:var(--tag-bg); border:1px solid var(--tag-border); }

      /* layout + panels */
      .layout { display:grid; grid-template-columns:minmax(0, 1fr) 360px; gap:14px; align-items:start; }
      .side { display:flex; flex-direction:column; gap:14px; min-width:0; }
      .panel { min-width:0; }
      .p-head { padding:12px 16px; border-bottom:1px solid var(--border); border-radius:var(--radius) var(--radius) 0 0; background:var(--surface); }
      .p-fail .p-head { position:sticky; top:0; z-index:5; padding-left:20px;
                        background:color-mix(in srgb, var(--surface) 90%, transparent); -webkit-backdrop-filter:blur(10px); backdrop-filter:blur(10px); }
      .p-row { display:flex; flex-wrap:wrap; align-items:center; gap:10px 12px; }
      .p-title { margin:0; display:flex; align-items:center; gap:9px; font-size:15px; font-weight:650; flex:0 0 auto; }
      .p-ic { width:26px; height:26px; border-radius:8px; display:grid; place-items:center; }
      .p-count { padding:1px 8px; border-radius:999px; font-size:12px; font-weight:600; font-variant-numeric:tabular-nums;
                 color:var(--text-2); background:var(--surface-3); }
      .selall { display:flex; align-items:center; gap:8px; cursor:pointer; font-size:13px; color:var(--text-2); user-select:none; }
      input[type="checkbox"] { width:17px; height:17px; margin:0; cursor:pointer; accent-color:var(--accent-2); }
      input[type="checkbox"]:disabled { cursor:not-allowed; opacity:.4; }
      .search { flex:1 1 220px; min-width:0; height:36px; display:flex; align-items:center; gap:8px; padding:0 11px; border-radius:10px;
                color:var(--text-3); background:var(--surface-2); border:1px solid var(--border); }
      .search:focus-within { border-color:var(--accent); box-shadow:0 0 0 3px var(--new-soft); }
      .search input { flex:1 1 auto; min-width:0; border:0; outline:0; background:transparent; color:var(--text); font:inherit; font-size:13.5px; }
      .search input::placeholder { color:var(--text-3); }
      .p-tools { display:contents; }
      /* Hide accepted is a switch, so on and off read at a glance. */
      .tgl { gap:9px; padding:0 12px 0 10px; }
      .tgl .sw { position:relative; width:28px; height:16px; flex:0 0 auto; border-radius:999px; background:var(--border-2); transition:background .15s; }
      .tgl .sw::after { content:""; position:absolute; top:2px; left:2px; width:12px; height:12px; border-radius:50%; background:var(--text-2); transition:transform .15s, background .15s; }
      .tgl[aria-checked="true"], .tgl[aria-checked="true"]:hover:not(:disabled) { border-color:var(--accent-2); background:var(--row-selected); }
      .tgl[aria-checked="true"] .sw { background:var(--accent-2); }
      .tgl[aria-checked="true"] .sw::after { transform:translateX(12px); background:#fff; }
      .tgl .btn-n { color:var(--text-2); background:var(--surface-2); }
      /* Too narrow for one line: the filter and the switch take a line of their own under the title,
         and Accept selected stays at the right end of the first. */
      .p-fail .p-head { container-type:inline-size; }
      @container (max-width:880px) {
        .p-tools { order:5; flex:1 1 100%; display:flex; gap:8px; min-width:0; }
        .p-tools .search { flex:1 1 0; }
        #vt-accept { margin-left:auto; }
      }
      .p-sub { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:4px 16px; margin-top:8px; min-height:18px;
               font-size:12.5px; color:var(--text-3); }
      .p-msgs { display:flex; flex-wrap:wrap; gap:2px 14px; }
      #vt-selinfo { color:var(--text); font-weight:600; }
      .p-msgs a { color:var(--accent); }
      .st-ok { color:var(--pass-text); font-weight:600; }
      .st-err { color:var(--fail-text); font-weight:600; }
      .legend { white-space:nowrap; }
      .lg { display:inline-block; width:15px; height:10px; margin:0 5px 0 8px; border-radius:2px; vertical-align:-1px; }
      .lg-red { border:2px solid rgb(255,20,20); background:rgba(240,65,65,.3); }
      .lg-amber { border:2px dashed rgb(255,170,30); background:rgba(255,170,30,.12); }
      .p-progress { position:absolute; left:0; right:0; bottom:-1px; height:2px; overflow:hidden; }
      .p-progress span { display:block; width:0; height:100%; background:var(--pass); transition:width .2s ease; }
      .p-empty { padding:28px 16px; text-align:center; font-size:13px; color:var(--text-3); }

      /* buttons */
      .btn { display:inline-flex; align-items:center; justify-content:center; gap:7px; height:36px; padding:0 14px; border-radius:10px; cursor:pointer;
             white-space:nowrap; font:inherit; font-size:13px; font-weight:600; color:var(--text); background:var(--surface-3); border:1px solid var(--border-2); }
      .btn:hover:not(:disabled) { border-color:var(--text-3); }
      .btn:disabled { opacity:.5; cursor:not-allowed; }
      .btn-sm { height:31px; padding:0 11px; font-size:12.5px; border-radius:9px; }
      .btn-ghost { background:transparent; border-color:var(--border); }
      .btn-ok { color:var(--on-ok); background:var(--ok-btn); border-color:transparent; }
      .btn-ok:hover:not(:disabled) { background:var(--ok-btn-hover); border-color:transparent; }
      .btn-n { min-width:22px; padding:0 7px; border-radius:999px; font-size:12px; line-height:20px; text-align:center; font-variant-numeric:tabular-nums;
               background:var(--ok-n-bg); }
      .btn-ok-ghost { color:var(--pass-text); background:transparent; border-color:color-mix(in srgb, var(--pass) 55%, transparent); }
      .btn-ok-ghost:hover:not(:disabled) { background:var(--pass-soft); border-color:var(--pass); }
      .pill { display:inline-flex; align-items:center; justify-content:center; gap:6px; height:31px; padding:0 11px; border-radius:999px;
              font-size:12.5px; font-weight:600; white-space:nowrap; }
      .pill-ok { color:var(--pass-text); background:var(--pass-soft); }
      /* Accept is the row's action (solid, as wide as Compare); Accepted is a status, not a button:
         no border or fill, a check in a circle, the time, and a green edge on the row. */
      .acc-slot { display:flex; justify-content:center; }
      .acc-slot .btn { flex:1 1 auto; }
      .acc-done { display:inline-flex; align-items:center; gap:6px; height:31px; white-space:nowrap;
                  font-size:12.5px; font-weight:650; color:var(--pass-text); }
      .acc-done .ic { width:18px; height:18px; color:var(--pass); }
      .acc-time { font-weight:500; color:var(--text-3); }

      /* rows */
      .r { border-top:1px solid var(--border); }
      .r-url { display:flex; align-items:center; gap:8px; min-width:0; font-size:13px; }
      .r-url a { min-width:0; color:var(--text); overflow-wrap:anywhere; }
      .u-host { color:var(--text-3); }
      .u-path { font-weight:600; }
      /* A failure's URL is its title: bigger, the path in link blue, an arrow to say it opens the page. */
      .r-fail .r-url { font-size:15px; }
      .r-fail .r-url a { color:var(--url); }
      .r-fail .r-url a:hover { text-decoration:underline; text-underline-offset:3px; }
      .r-fail .r-url a::after { content:"↗"; margin-left:5px; font-size:.8em; color:var(--text-3); }
      .r-fail .u-host { color:var(--text-2); font-weight:500; }
      .r-fail .u-path { font-weight:700; }
      .r-reason { margin:6px 0 0; font-size:14px; line-height:1.55; color:var(--text); overflow-wrap:anywhere; }
      .r-routine { margin:4px 0 0; font-size:13px; line-height:1.5; color:var(--text-2); overflow-wrap:anywhere; }
      .r-routine .rt-l { font-weight:600; color:var(--skip); }
      .r-redarea .rt-l { color:var(--red-note); }
      .r-fail { display:grid; grid-template-columns:44px minmax(0, 1fr) auto; padding:14px 16px 14px 6px; transition:background .12s; }
      .r-fail:hover { background:var(--row-hover); }
      .r-fail.is-selected { background:var(--row-selected); box-shadow:inset 3px 0 0 var(--accent-2); }
      .pick { display:flex; justify-content:center; padding-top:2px; cursor:pointer; }
      .r-main { min-width:0; }
      .r-meta { display:flex; flex-wrap:wrap; gap:2px 14px; margin-top:8px; font:11.5px/1.45 var(--mono); color:var(--text-3); }
      .r-more { display:flex; flex-wrap:wrap; gap:4px 16px; margin-top:6px; }
      .r-more details[open] { flex:1 1 100%; }
      .r-more summary { display:inline-flex; align-items:center; gap:7px; cursor:pointer; list-style:none; user-select:none; font-size:12.5px; color:var(--text-2); }
      .r-more summary::-webkit-details-marker { display:none; }
      .r-more summary::before { content:""; width:6px; height:6px; border-right:1.5px solid currentColor; border-bottom:1.5px solid currentColor;
                                transform:rotate(-45deg); transition:transform .15s; }
      .r-more details[open] > summary::before { transform:rotate(45deg); }
      .r-more summary:hover { color:var(--text); }
      .more-body { margin-top:8px; padding:10px 12px; border-radius:10px; white-space:pre-wrap; overflow-wrap:anywhere;
                   font-size:12.5px; color:var(--text-2); background:var(--surface-2); border:1px solid var(--border); }
      .more-body.mono { font:11.5px/1.55 var(--mono); }
      .r-msg { margin-top:8px; font-size:12.5px; color:var(--text-3); }
      .r-fail.is-error .r-msg { color:var(--fail-text); font-weight:600; }
      .r-fail.is-error { box-shadow:inset 3px 0 0 var(--fail); }
      .r-fail.is-accepted .r-main { opacity:.55; }
      .r-fail.is-accepted { box-shadow:inset 3px 0 0 var(--pass); }
      .r-acts { display:flex; flex-direction:column; align-items:stretch; gap:8px; padding-left:14px; width:164px; }
      .r-pass { display:flex; align-items:center; gap:10px; padding:10px 14px; }
      .r-pass .r-url { flex:1 1 auto; }
      .r-skip, .r-new { padding:11px 16px; }
      .r-skip .r-reason { font-size:13px; color:var(--text-2); }
      .p-body > .r:first-child { border-top:0; }

      /* confirm dialog */
      .dlg { width:min(460px, calc(100vw - 32px)); padding:22px; border-radius:16px; color:var(--text); background:var(--surface);
             border:1px solid var(--border-2); box-shadow:0 24px 64px rgba(0,0,0,.45); }
      .dlg::backdrop { background:rgba(6,8,12,.6); }
      .dlg h3 { margin:0 0 8px; font-size:17px; font-weight:650; }
      .dlg p { margin:0 0 20px; font-size:13.5px; color:var(--text-2); }
      .dlg-acts { display:flex; justify-content:flex-end; gap:10px; }

      @media (max-width:1100px) {
        .layout { grid-template-columns:minmax(0, 1fr); }
      }
      @media (max-width:640px) {
        .wrap { padding:16px 12px 56px; }
        h1 { font-size:18px; }
        .logo { width:38px; height:38px; }
        .tiles { grid-template-columns:repeat(2, minmax(0, 1fr)); gap:8px; }
        .t-v { font-size:19px; }
        .p-head { padding:10px 12px; }
        .p-fail .p-head { padding-left:13px; }
        .selall-t { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; }
        .legend { display:none; }
        .tgl .btn-n { display:none; }
        .p-sub { margin-top:6px; min-height:0; }
        .r-fail { grid-template-columns:40px minmax(0, 1fr); padding:12px 12px 12px 2px; }
        .r-acts { grid-column:2; flex-direction:row; flex-wrap:wrap; padding:10px 0 0; width:auto; }
        .lang-chip { padding:7px 12px; font-size:13.5px; }
      }

      /* on-demand screenshot viewer: always dark, it frames screenshots */
      .vt-ov { display:none; position:fixed; top:0; right:0; bottom:0; left:0; z-index:9999; background:rgba(9,11,15,0.95); flex-direction:column; }
      .vt-bar { display:flex; flex-wrap:wrap; align-items:center; gap:10px; padding:10px 14px; background:#151922; color:#e6e9ef;
                font-size:13px; flex:0 0 auto; border-bottom:1px solid #2b3242; }
      .vt-bar .vt-title { font-weight:600; max-width:34%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .vt-bar .vt-sp { flex:1 1 auto; }
      .vt-bar .vt-links a { color:#8cb6ff; margin-left:14px; }
      /* The controls used to be #2b323b on a #1c2026 bar -- a 1.3:1 surface
         contrast that read as "disabled" rather than "button". Raised to a
         surface that is plainly lighter than the bar, with a border and label
         to match, and the zoom trio bound into one segmented control. */
      .vt-b { background:#323b4d; color:#f4f7fa; border:1px solid #4d586d; border-radius:8px; padding:6px 13px;
              font:inherit; font-size:13px; font-weight:600; line-height:1.4; cursor:pointer; }
      .vt-b:hover { background:#3f4a60; border-color:#66728a; }
      .vt-b:active { transform:translateY(1px); }
      .vt-b:focus-visible { outline:2px solid #8cb6ff; outline-offset:2px; }
      .vt-b[data-vt-close]:hover { background:#d64545; border-color:#e76b6b; color:#fff; }
      .vt-grp { display:flex; align-items:stretch; background:#323b4d; border:1px solid #4d586d; border-radius:8px; overflow:hidden; }
      .vt-grp .vt-b { background:none; border:0; border-radius:0; }
      .vt-grp .vt-b:hover { background:#3f4a60; }
      .vt-grp .vt-b[data-z="out"], .vt-grp .vt-b[data-z="in"] { font-size:17px; padding:2px 14px; }
      .vt-pct { display:flex; align-items:center; justify-content:center; min-width:52px; padding:0 4px;
                border-left:1px solid #4d586d; border-right:1px solid #4d586d;
                color:#e6ebf1; font-weight:600; font-variant-numeric:tabular-nums; }
      .vt-pane { flex:1 1 auto; overflow:auto; -webkit-overflow-scrolling:touch; padding:0 12px 12px; }
      .vt-labels { display:flex; position:sticky; top:0; z-index:1; }
      .vt-labels span { flex:1 1 0; min-width:0; padding:5px 8px; background:#232a37; color:#e6e9ef; font-size:12px; font-weight:600; text-align:center; }
      .vt-labels span + span { border-left:3px solid #e5534b; }
      .vt-row { display:flex; align-items:flex-start; }
      .vt-row img { flex:1 1 0; min-width:0; height:auto; display:block; background:#fff; }
      .vt-row img + img { border-left:3px solid #e5534b; }
      .vt-msg { padding:24px; color:#b4bbc8; font-size:13px; text-align:center; }

      /* Narrow windows and tablets. The bar fits on one line down to ~840px
         (font-dependent); below that it has to wrap, and the tidy break is the
         links onto a line of their own -- otherwise the spacer fills line 1 and
         Close is orphaned at the left of line 2. Only .vt-links needs an explicit
         order: everything else defaults to 0, so ordering it 1 alone moves it
         past Close. Breakpoint set conservatively above the measured threshold,
         which shifts with the platform's font metrics. */
      @media (max-width: 880px) {
        .vt-bar .vt-links { order:1; flex:1 0 100%; }
        .vt-bar .vt-links a { margin-left:0; margin-right:18px; }
      }

      /* Phones (2026-09-01): the viewer bar wraps into three lines -- page title, the
         zoom cluster with Close pushed right, then the original-image links -- and the
         controls grow to a tappable size. */
      @media (max-width: 760px) {
        .vt-bar { gap:6px 8px; padding:8px 10px; }
        .vt-bar .vt-title { flex:1 0 100%; max-width:100%; white-space:normal; overflow-wrap:anywhere;
                            display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
        .vt-bar .vt-links a { display:inline-block; padding:3px 0; font-size:13px; }
        .vt-bar .vt-links .vt-lx { display:none; }   /* "original: baseline" -> "baseline" */
        .vt-b { min-height:42px; padding:8px 16px; font-size:14px; }
        .vt-grp .vt-b[data-z="out"], .vt-grp .vt-b[data-z="in"] { font-size:19px; padding:2px 18px; }
        .vt-pct { min-width:58px; font-size:14px; }
        .vt-pane { padding:0 8px 8px; }
        .vt-labels span, .vt-msg { font-size:13px; }
      }
    </style>
    ${viewerBlock}
    ${appBlock}
  </head>
  <body>
    <div class="wrap">
      <header class="top">
        <div class="brand">
          <div class="logo">${ICON.logo}</div>
          <div>
            <h1>Visual test report <span class="dev">${escapeHtml(deviceLabel)}</span></h1>
            <div class="sub"><time data-local datetime="${date.toISOString()}">${utcLabel}</time> &middot; ${total} page${total === 1 ? '' : 's'}${langCodes.length > 1 ? ` &middot; ${langCodes.length} languages` : ''}</div>
          </div>
        </div>
        <button type="button" class="icon-btn theme-btn" aria-label="Switch to light theme" title="Switch theme">${ICON.sun}${ICON.moon}</button>
      </header>
      <section class="card summary" aria-label="Run summary">
        <div class="tiles">${tiles}${spendTile}</div>
        ${segbar}
      </section>
      ${langBar}
      <div class="layout">
        ${failPanel}
        <aside class="side">
          ${sidePanel('skip', 'Skipped', ICON.skip, skipRows, 'No pages skipped.')}
          ${sidePanel('pass', 'Passed', ICON.pass, passRows, 'No pages passed.')}
          ${newRows.length ? sidePanel('new', 'New baselines', ICON.added, newRows, '') : ''}
        </aside>
      </div>
    </div>
    <dialog class="dlg" id="vt-confirm" aria-labelledby="vt-confirm-h">
      <form method="dialog">
        <h3 id="vt-confirm-h">Accept <span data-n></span>?</h3>
        <p>Each selected page's baseline is replaced with its capture from this report, and the old baseline is not kept. A page that was re-captured after this report is refused, and its row says so.</p>
        <div class="dlg-acts">
          <button type="submit" value="cancel" class="btn btn-ghost" autofocus>Cancel</button>
          <button type="submit" value="ok" class="btn btn-ok" data-go>Accept</button>
        </div>
      </form>
    </dialog>
  </body>
</html>`;
}
