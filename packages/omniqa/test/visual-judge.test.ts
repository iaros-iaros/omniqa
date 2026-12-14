import { test } from "node:test";
import assert from "node:assert/strict";
import { ModelError, type ModelRef, type ModelRequest, type Models, type OmniqaConfig } from "@omniqa/core";
import { groundingOf, type Pixels } from "@omniqa/web";
import { judgePage, labelOf, nearMatch, type JudgeOutcome } from "../src/visual-judge.ts";

/** A page of text-like rows `width` px wide: each row of a segment is 48 cells of greys of its own, so every row has a signature. */
function page(segments: { seed: number; rows: number }[], width = 480): Pixels {
  const height = segments.reduce((s, g) => s + g.rows, 0);
  const data = new Uint8Array(width * height * 3);
  const cell = width / 48;
  let y = 0;
  for (const g of segments) {
    for (let r = 0; r < g.rows; r++, y++) {
      let state = (g.seed * 100_003 + r * 7_919) >>> 0;
      for (let c = 0; c < 48; c++) {
        state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
        data.fill((state >>> 16) & 0xff, (y * width + c * cell) * 3, (y * width + (c + 1) * cell) * 3);
      }
    }
  }
  return { width, height, channels: 3, data };
}
/** The page with black blocks. */
function withBlocks(p: Pixels, blocks: { x: number; y: number; w: number; h: number }[]): Pixels {
  const data = Uint8Array.from(p.data);
  for (const b of blocks) for (let y = b.y; y < b.y + b.h; y++) data.fill(0, (y * p.width + b.x) * 3, (y * p.width + b.x + b.w) * 3);
  return { ...p, data };
}

const openRouter = (model: string): ModelRef => ({ provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", model });
const roles: OmniqaConfig["models"] = {
  default: openRouter("vendor/default"),
  visual: { ...openRouter("deepseek/deepseek-v4.1-flash-1017"), fallback: [{ model: "deepseek/deepseek-v4.1-flash-1017", effort: "none" }, { model: "~moonshotai/kimi-latest", effort: "low" }] },
  visualProber: openRouter("~deepseek/deepseek-flash-latest"),
  visualConfirmer: openRouter("~moonshotai/kimi-latest"),
};

const question = (r: ModelRequest): string => String(r.parts?.[0] ?? "");
const imageWidth = (r: ModelRequest): number => {
  const png = r.parts?.find((p) => typeof p !== "string") as { png: string } | undefined;
  return png === undefined ? 0 : Buffer.from(png.png.slice(0, 64), "base64").readUInt32BE(16);
};
const PRESENCE_Q = /should (?:still )?be visible in this (?:previous|current) version/;
const inNew = (q: string): boolean => /CURRENT \(new\)/.test(q);

const FAIL_ANSWER = {
  thought_process: "stubbed confabulation for harness",
  status: "FAIL",
  reason: "Four links ('Shipping and returns', 'Track your order', 'Gift cards', 'Store locator') are missing from the bottom of the 'Help' footer column.",
  evidence: "Baseline shows four links at the bottom of the Help column; New Version does not.",
  present_in_baseline: true,
  present_in_new: false,
  defect_region: 0,
  box: { ymin: 975, xmin: 20, ymax: 995, xmax: 400 },
  other_changes: [],
};
const PASS_ANSWER = { thought_process: "stubbed corrected answer", status: "PASS", reason: "None", evidence: "None", present_in_baseline: true, present_in_new: true, defect_region: 0, box: { ymin: 0, xmin: 0, ymax: 0, xmax: 0 }, other_changes: [] };

type Scenario = "veto" | "removal" | "partial" | "found" | "regionpin" | "phantom" | "disagree" | "confdown" | "bothways" | "strips";

/** A request whose images go at full resolution, as the confirmer's strips do. */
const fullRes = (r: ModelRequest): boolean => imageWidth(r) >= 1900;

/**
 * The earlier tester's scripted harness of its AI vision check, as stubbed models: the judge answers `verdict` (PASS on the
 * corrective retry), the presence question as the scenario says, the first-line prober and the confirmer each as the tester's
 * stubs answered.
 */
function scripted(scenario: Scenario, verdict: object) {
  const calls = { mainFail: 0, retry: 0, fbLocal: 0, fbSweep: 0, primaryProbe: 0, presFirst: 0, presConfirm: 0, absNew: 0, localMinW: 99_999 };
  let retryFeedback = "";
  const presenceVisible = (confirmer: boolean, q: string): boolean => (scenario === "bothways" ? inNew(q) : scenario === "phantom" ? false : scenario === "disagree" || scenario === "confdown" ? confirmer : true);
  const answer = (role: string, r: ModelRequest): unknown => {
    if (role === "visual") {
      if (r.system.includes("## VERIFICATION FEEDBACK")) {
        calls.retry++;
        retryFeedback = r.system.slice(r.system.indexOf("## VERIFICATION FEEDBACK"));
        assert.equal(r.noFallback, true, "the corrective retry asks the judge's own model alone");
        return PASS_ANSWER;
      }
      calls.mainFail++;
      return verdict;
    }
    const q = question(r);
    if (role === "visualConfirmer") {
      if (PRESENCE_Q.test(q)) {
        calls.presConfirm++;
        if (scenario === "confdown") throw new Error("stub confirmer down");
        return { claimed_element_visible: presenceVisible(true, q), what_is_there: "stub confirmer presence answer" };
      }
      calls.primaryProbe++;
      if (inNew(q)) calls.absNew++;
      if (scenario === "bothways") return { claimed_element_visible: inNew(q), what_is_there: "stub primary prober answer" };
      if (scenario === "strips") return { claimed_element_visible: fullRes(r), what_is_there: "stub confirmer answer" };
      if (scenario === "partial") throw new Error("stub primary prober down");
      return { claimed_element_visible: scenario === "found", what_is_there: "stub primary prober answer" };
    }
    if (PRESENCE_Q.test(q)) {
      calls.presFirst++;
      return { claimed_element_visible: presenceVisible(false, q), what_is_there: "stub first-line presence answer" };
    }
    if (inNew(q)) calls.absNew++;
    if (!q.includes("ONE SECTION of")) {
      calls.fbLocal++;
      calls.localMinW = Math.min(calls.localMinW, imageWidth(r));
      if (scenario === "strips") return { claimed_element_visible: fullRes(r), what_is_there: "stub local answer" };
      return { claimed_element_visible: scenario === "bothways" && inNew(q), what_is_there: "Contact / Legal footer sections" };
    }
    calls.fbSweep++;
    if (scenario === "bothways") return { claimed_element_visible: inNew(q), what_is_there: "stub sweep answer" };
    if (scenario === "strips") return { claimed_element_visible: fullRes(r), what_is_there: "stub sweep answer" };
    if (scenario === "partial" && calls.fbSweep > 3) throw new Error("stub transient probe failure");
    return { claimed_element_visible: scenario === "found", what_is_there: scenario === "found" ? "the four Help-column footer links" : "grid tiles / text sections" };
  };
  const models = {
    async complete<T>(role: string, request: ModelRequest): Promise<T> {
      if (request.system.startsWith("You annotate")) return { notes: [] } as T;
      return answer(role, request) as T;
    },
  } as Models;
  return { calls, models, feedback: () => retryFeedback };
}

const judge = (models: Models, baseline: Pixels, current: Pixels, dpr = 1): Promise<JudgeOutcome> => judgePage({ models, roles, baseline, current, dpr, sleep: async () => {} });

// The tail pair: 60 rows inserted near the top, the bottom 412 px the same when aligned at the page bottom.
const tailBase = page([{ seed: 1, rows: 1000 }, { seed: 3, rows: 2000 }]);
const tailNew = page([{ seed: 1, rows: 1000 }, { seed: 2, rows: 60 }, { seed: 3, rows: 2000 }]);
// The removal pair: a block of four links near the bottom of an 8,000 px page (four sweep windows), gone from the new version.
const plain = page([{ seed: 1, rows: 8000 }]);
const links = withBlocks(plain, [{ x: 60, y: 7200, w: 360, h: 60 }]);
const linksBox = { ymin: 898, xmin: 110, ymax: 912, xmax: 890 };

test("the judge's guards, scenario by scenario as the earlier tester's scripted harness runs them: the proven bottom vetoes before any probe, a named region is probed instead, presence before absence, the sweep claim-first and fail-closed, a hit confirmed by two models, a claim read one way, the local rect in full-resolution strips", async (t) => {
  await t.test("veto: a claim boxed in the bottom proven unchanged is vetoed before any probe; the corrective retry's PASS stands", async () => {
    const s = scripted("veto", FAIL_ANSWER);
    const out = await judge(s.models, tailBase, tailNew);
    assert.match(out.verification_trail ?? "", /bottom-identity veto/);
    assert.deepEqual([s.calls.fbLocal, s.calls.fbSweep, s.calls.primaryProbe, s.calls.presFirst, s.calls.presConfirm], [0, 0, 0, 0, 0]);
    assert.equal(s.calls.retry, 1);
    assert.match(s.feedback(), /bottom-identity/);
    assert.deepEqual([out.status, out.reasonSource], ["PASS", "model-retry"]);
  });
  await t.test("regionpin: a claim that names a region goes to the probes, whatever its box", async () => {
    const s = scripted("regionpin", { ...FAIL_ANSWER, defect_region: 1 });
    const out = await judge(s.models, tailBase, tailNew);
    assert.doesNotMatch(out.verification_trail ?? "", /bottom-identity veto/);
    assert.ok(s.calls.fbLocal === 1 && s.calls.fbSweep > 0, JSON.stringify(s.calls));
    assert.deepEqual([out.status, out.reasonSource], ["FAIL", "model"]);
  });
  const removal = { ...FAIL_ANSWER, defect_region: 1, box: linksBox };
  await t.test("removal: shown in the baseline, not at its place nor anywhere on the new page: the claim is verified and stands", async () => {
    const s = scripted("removal", removal);
    const out = await judge(s.models, links, plain);
    const trail = out.verification_trail ?? "";
    assert.match(trail, /baseline presence check \(.*\): element visible \(deepseek, /);
    assert.ok(s.calls.presFirst >= 1 && s.calls.presConfirm === 0);
    assert.equal(s.calls.fbLocal, 1);
    assert.match(trail, /full-page new sweep \(\d+ windows, full coverage\): element not found — claim verified/);
    assert.equal(s.calls.retry, 0);
    assert.deepEqual([out.status, out.reasonSource, out.reason], ["FAIL", "model", removal.reason]);
  });
  await t.test("partial: windows no prober answered make the sweep incomplete, and the claim is not taken on trust", async () => {
    const s = scripted("partial", removal);
    const out = await judge(s.models, links, plain);
    const trail = out.verification_trail ?? "";
    const m = /sweep INCOMPLETE \((\d+)\/(\d+) windows probed\)/.exec(trail);
    assert.ok(m, trail);
    assert.match(trail, /claim NOT accepted on trust/);
    assert.ok(s.calls.fbSweep > Number(m[1]) + 2 * (Number(m[2]) - Number(m[1])), "the windows that errored were asked once more");
    assert.match(s.feedback(), /verification-unavailable/);
    assert.deepEqual([out.status, out.reasonSource], ["PASS", "model-retry"]);
  });
  await t.test("found: the sweep starts where the claim points and finds the element there", async () => {
    const s = scripted("found", removal);
    const out = await judge(s.models, links, plain);
    const m = /element FOUND at y≈(\d+)px/.exec(out.verification_trail ?? "");
    assert.ok(m && Number(m[1]) > plain.height / 2, out.verification_trail);
    assert.deepEqual([out.status, out.reasonSource], ["PASS", "model-retry"]);
  });
  await t.test("phantom: an element neither model sees where it should be is vetoed before any absence probe", async () => {
    const s = scripted("phantom", removal);
    const out = await judge(s.models, links, plain);
    assert.match(out.verification_trail ?? "", /presence check \(.*\): element NOT visible — deepseek and kimi agree/);
    assert.deepEqual([s.calls.fbLocal, s.calls.fbSweep, s.calls.primaryProbe], [0, 0, 0]);
    assert.equal(s.calls.retry, 1);
    assert.match(s.feedback(), /presence:/);
    assert.deepEqual([out.status, out.reasonSource], ["PASS", "model-retry"]);
  });
  for (const scenario of ["disagree", "confdown"] as const) {
    await t.test(`${scenario}: a presence veto needs both models, so the claim is kept and verified`, async () => {
      const s = scripted(scenario, removal);
      const out = await judge(s.models, links, plain);
      const trail = out.verification_trail ?? "";
      assert.match(trail, scenario === "disagree" ? /deepseek did not see the element, kimi did .* claim kept/ : /check is incomplete .* claim kept/);
      assert.match(trail, /full-page new sweep \(\d+ windows, full coverage\): element not found — claim verified/);
      assert.equal(s.calls.retry, 0);
      assert.deepEqual([out.status, out.reasonSource], ["FAIL", "model"]);
    });
  }
  await t.test("bothways: wording that reads both ways is checked as the judge marked it, an addition", async () => {
    const s = scripted("bothways", { ...removal, reason: "Four links were added to the bottom of the 'Help' footer column (absent in baseline, present in new version).", present_in_baseline: false, present_in_new: true });
    const out = await judge(s.models, plain, links);
    const trail = out.verification_trail ?? "";
    assert.match(trail, /claim checked as an addition only/);
    assert.match(trail, /new-version presence check \(.*\): element visible/);
    assert.doesNotMatch(trail, /baseline presence check/);
    assert.ok(s.calls.absNew === 0 && s.calls.fbLocal === 1, JSON.stringify(s.calls));
    assert.match(trail, /full-page baseline sweep \(\d+ windows, full coverage\): element not found — claim verified/);
    assert.equal(s.calls.retry, 0);
    assert.deepEqual([out.status, out.reasonSource], ["FAIL", "model"]);
  });
  await t.test("strips: on a 1× capture a local rect over the crop cap is probed in strips at full resolution", async () => {
    const wide = page([{ seed: 5, rows: 4000 }], 1920);
    const s = scripted("strips", { ...FAIL_ANSWER, reason: "The small round 'sale' sticker at the upper-right edge of the product grid is missing in the new version.", defect_region: 1, box: { ymin: 95, xmin: 960, ymax: 108, xmax: 1000 } });
    const out = await judge(s.models, withBlocks(wide, [{ x: 0, y: 300, w: 1920, h: 700 }]), wide);
    assert.ok(s.calls.fbLocal > 1 && s.calls.localMinW >= 1900, JSON.stringify(s.calls));
    assert.match(out.verification_trail ?? "", /local new probe \(y≈\d+-\d+px, via deepseek\): element VISIBLE at claim location \(confirmed\)/);
    assert.equal(s.calls.fbSweep, 0);
    assert.match(s.feedback(), /claimed missing IS visible/);
    assert.deepEqual([out.status, out.reasonSource], ["PASS", "model-retry"]);
  });
});

test("a judged page's row: no verdict is a SKIP with each model's reason, a further change it names reaches the reason and the picture, the other regions get notes, the cost is summed, a later model of the list is named", async () => {
  const blocks = withBlocks(plain, [{ x: 60, y: 1000, w: 360, h: 60 }, { x: 60, y: 3000, w: 360, h: 60 }, { x: 60, y: 5000, w: 360, h: 60 }]);
  const asked: { role: string; request: ModelRequest }[] = [];
  const verdict = { ...PASS_ANSWER, status: "FAIL", reason: "The first heading turned black.", defect_region: 1, box: { ymin: 124, xmin: 110, ymax: 134, xmax: 890 }, other_changes: [{ region: 2, kind: "changed", description: "The second heading turned black." }, { region: 9, kind: "added", description: "A banner that is nowhere." }] };
  const models = {
    async complete<T>(role: string, request: ModelRequest): Promise<T> {
      asked.push({ role, request });
      request.onUsage?.({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.001 });
      request.onAnswer?.({ model: role === "visual" ? "moonshotai/kimi-k3" : "stub", provider: "Parasail", ...(role === "visual" ? { step: 2 } : {}) });
      if (role === "visual") return verdict as T;
      if (request.system.startsWith("You annotate")) return { notes: [{ region: 3, description: "A third heading turned black" }] } as T;
      return { claimed_element_visible: true, what_is_there: "a black heading" } as T;
    },
  } as Models;
  const out = await judge(models, plain, blocks);
  assert.equal(out.status, "FAIL");
  assert.equal(out.reason, "The first heading turned black. Also: The second heading turned black.");
  assert.deepEqual([out.modelVersion, out.aiProvider, out.reasonSource], ["moonshotai/kimi-k3 (Parasail)", "kimi-fallback", "model"]);
  assert.match(out.verification_trail ?? "", /other change dropped \(Region 9\): not a listed region/);
  assert.match(out.verification_trail ?? "", /also reported \(Region 2, changed\): shown at the region in the new version/);
  assert.deepEqual(out.routineNotes, ["A third heading turned black."]);
  const regions = (await groundingOf(plain, blocks, 1)).promptRegions;
  assert.deepEqual(out.judged, { box: { top: 124, left: 110, width: 780, height: 10 }, region: regions[0], also: [regions[1]] }, "the failure picture draws regions 1 and 2 red");
  assert.equal(out.aiCost, 0.003, "the verdict, the presence probe of the further change and the notes");
  assert.deepEqual(asked.map((a) => [a.role, a.request.temperature, a.request.maxTokens]), [["visual", 0.1, null], ["visualProber", 0, null], ["visualProber", 0.1, null]]);
  assert.deepEqual(asked[0]?.request.parts?.filter((p) => typeof p === "string").slice(0, 2), ["Image 1 (Baseline):", "Image 2 (New Version):"]);

  const down = { complete: async () => Promise.reject(new ModelError("deepseek/deepseek-v4.1-flash-1017 (effort low): HTTP 503; ~moonshotai/kimi-latest (effort low): HTTP 503")) } as unknown as Models;
  assert.deepEqual(await judge(down, plain, blocks), { status: "SKIP", reason: "AI API Error: No verdict model answered: deepseek/deepseek-v4.1-flash-1017 (effort low): HTTP 503; ~moonshotai/kimi-latest (effort low): HTTP 503", judged: {}, aiCost: 0 });
});

test("labels and near-matches as the earlier visual tester reads them", () => {
  assert.deepEqual(["~moonshotai/kimi-latest", "deepseek/deepseek-v4.1-flash-1017", "~deepseek/deepseek-flash-latest", "claude-opus-5-5"].map(labelOf), ["kimi", "deepseek", "deepseek", "claude"]);
  const claim = "The banner 'Free delivery on every order today' is missing.";
  assert.deepEqual(nearMatch(claim, "Free delivery on every order"), { claim: "Free delivery on every order today", seen: "Free delivery on every order" }, "one word dropped from six: Dice 0.91, an answer without quotes read as the phrase");
  assert.ok(nearMatch(claim, "'Free delivery on every orders today'") === null, "one changed word of six is under 0.90");
  assert.deepEqual(nearMatch(claim, "Free delivery on every order now today"), { claim: "Free delivery on every order today", seen: "Free delivery on every order now today" });
  assert.equal(nearMatch(claim, "Free delivery on every order today"), null, "the claim's own words are an echo");
  assert.equal(nearMatch(claim, "there is no 'Free delivery on every order now today' here"), null, "a quote under a negative is no sighting");
});
