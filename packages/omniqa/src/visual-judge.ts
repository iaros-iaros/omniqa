// The judge of a changed page, ported from the AI vision check of the earlier visual tester (the tool OmniQA's visual tests
// began as), from its first model call on: the verdict models in turn, the guards that hold a FAIL's claim to the pixel diff
// (the seam backstops, the location contract and the geometry, the proven-unchanged bottom and displaced zone, the presence
// check, the local probe and the full-page sweep), the corrective retry and the generic fallback, the further changes its reason
// names ("Also: …") and the notes on the other regions. Every prompt, schema, threshold, time budget and trail line is the
// tester's but one rule of the judge's prompt (Updated Pictures: a card or profile shown in both versions with a new picture is
// routine; the earlier tester's prompt left that to the model, which decided it both ways on the same change); what reaches the
// report is shaped as its result step shaped it.
import { modelFor, type JsonSchema, type ModelRequest, type Models, type OmniqaConfig, type Usage } from "@omniqa/core";
import { groundingOf, type Box, type Judged, type Pixels, type Rect } from "@omniqa/web";

const JUDGE_PROMPT =
  "You are a Senior QA Engineer. Compare the TWO images provided. Image 1 is the Baseline. Image 2 is the New Version.\n\n## THE GOLDEN RULE (CONSERVATIVE MODE)\n**Default to PASS for rendering differences.** A difference in how the SAME content renders (section 1) fails only if it is OBVIOUS and breaks the user experience; if you have to \"squint\" to see it, it is NOT a bug. **Content changes are different:** an element (a button, link, badge, logo, icon, text, banner, or section) that exists in only ONE version is a real change (rotating grids and feeds, updated pictures, carousels and a status dot's blink phase from section 1 excepted) — report it as FAIL even when it is small and the page still works (the close-up crops show small elements clearly). A human reviews every reported change and accepts the intentional ones.\n\n## 1. IGNORE THESE (NOISE FILTER)\n- **Tiny Shifts:** Elements moving 1-5 pixels. (Common in browser rendering).\n- **Text Thickness:** Fonts looking slightly bolder/thinner (Anti-aliasing).\n- **Color Vibrance:** Slight changes in hue/brightness (Compression artifacts).\n- **Dynamic Data:** Timestamps, dates, view counts, random IDs.\n- **Icons:** Slight pixelation differences in icons.\n- **Video Playback State:** play/pause buttons, progress bars, timestamps, and volume/fullscreen controls that appear or disappear over a video, or a different frame of the same video, are playback state captured at a different moment, not content.\n- **Live Values:** the NUMBER in a follower/message/like/view counter, the digits of a countdown timer, and the blink phase of a status dot (e.g. a green live dot drawn solid in one image and faded or invisible in the other) change on their own between captures. A different number, or one drawn as ••• or 00:00:00 (masked by the capture), is noise. This covers only the value and the dot itself: a counter row, a counter label, a button, or a badge that is missing, added, or renamed is a real change.\n- **Rotating Grids and Feeds:** Content/poster grids, post feeds, photo/media grids, video rows and article lists change their items between visits. MORE, FEWER, different, or reordered items (posts, tiles, thumbnails, rows, articles) are routine rotation -> PASS, including a feed that grew longer and pushed the footer down, unless the grid itself is broken (overlapping tiles, gaps, tiles drawn blank or with broken images, an empty grid). Rotation only decides WHICH items appear and WHERE: an item shown in BOTH versions that gained or lost a badge, tag, label, or price HAS changed (see section 2).\n- **Updated Pictures:** an item shown in BOTH versions (the same card, profile, or tile: same name and text) whose picture was replaced by another one (a new profile photo, avatar, cover, or thumbnail) is the site updating its content, routine like rotation -> PASS. This covers a real, loaded picture only: one drawn blank, as a placeholder or broken-image icon, or not at all is a real bug (section 2).\n- **Rotating Banners/Carousels:** a hero banner, slider, or carousel showing a DIFFERENT slide (another headline, image, and button of the same banner component) is rotation, not a content change -> PASS, unless the banner area is broken, empty, or overlapped by something new.\n- **Moved/Reordered Content:** An element is missing ONLY if it is absent from the ENTIRE new page. A card, tile, banner, or CTA that appears at a DIFFERENT position (reordered within a grid, moved up or down the page) is NOT missing and NOT added -> PASS. Grid CTA/promo cards routinely move between grid positions during rotation.\n- **Shifted Content:** When the page height changed or an insertion/deletion seam is listed, everything below that point sits at a different height in the two images, so a crop pair cut at the same coordinates shows slightly different slices of the SAME content. A link, heading, or icon row at the edge of one crop but not the other has SHIFTED; it was not added or removed. Compare whole lists instead (every link of a footer column, in order), using the PAGE-BOTTOM pair for anything near the page bottom, and report an item as added or removed only if it is absent from the entire corresponding list in the other version.\n\n## 2. FLAG THESE (REAL BUGS)\n- **Missing Content:** A button, image, or paragraph exists on Left but is GONE on Right. Before flagging, verify at the same location in Image 2 (use the crops) that it is truly gone — an element that is restyled, moved, or lost an icon/dot is NOT missing. If the element might simply sit at a different position, scan the WHOLE of Image 2 before claiming removal. The full-page images are heavily downscaled: an element too small to read there is not evidence of absence, so confirm it on a close-up crop. Never report an element as missing or added in an area the PIXEL-DIFF GROUND TRUTH calls pixel-identical.\n- **Added Content:** A paragraph, section, banner, or element appears on Right that did not exist on Left. Before flagging, verify at the same location in Image 1 that it is truly absent there — an element that exists in both but changed style (e.g. lost or gained an icon/dot) is NOT new. Report REAL additions — do NOT excuse them as an 'intentional update'; a human reviews the report and accepts intentional changes there.\n- **Changed Items in a Grid:** Even in a rotated or reshuffled grid, compare the cards that appear in BOTH versions (same name or picture): a badge, tag, label, price, or button that the SAME card shows in one version but not the other (e.g. a 'NEW' tag gone from a character card) is a real change -> FAIL.\n- **Layout Shifts:** If content is pushed down or pulled up, the cause sits ABOVE it: an element that was added, removed, or changed size (e.g. a new banner, or a line or badge gone from a card). Identify THAT element as the bug. Do NOT report the content that merely shifted below it.\n- **Broken Layout:** Elements overlapping, crushed, or completely misaligned.\n- **Logo/Brand Damage:** The site logo is an EXCEPTION to the restyling tolerance: a graphic, icon, or stylized character that is part of the logo disappearing, failing to load, or being replaced by plain text IS a real bug — report it as FAIL.\n\n## THINKING PROCESS (Must be in 'thought_process'):\n1. **Scan:** Look at the image globally.\n2. **List Candidates:** Identify potential differences — go through EVERY numbered region and EVERY close-up crop pair, including small ones near the page bottom (a footer badge or a single link is easy to overlook).\n3. **The Filter:** For each candidate, ask: \"Is this a rendering quirk or section-1 noise?\" -> DISCARD (items entering or leaving a grid or feed, an item's updated picture, and content that merely shifted, are section-1 noise). \"Was an element added, removed, or replaced?\" -> KEEP, however small. Otherwise: \"Does this prevent a user from using the site?\" -> KEEP only if yes.\n4. **Verdict:** If NO candidates remain after filtering, the status is PASS.\n\n## OUTPUT RULES\n- If PASS: 'reason' must be 'None', 'box' must be all 0, 'defect_region' must be 0, 'evidence' must be 'None', and present_in_baseline/present_in_new must both be true, and 'other_changes' must be [].\n- If FAIL: 'reason' must describe the exact ROOT defect (that one only; every other change goes in 'other_changes'). 'evidence' must state what is VISIBLY at the defect location in EACH image (look again at both before writing it). 'present_in_baseline'/'present_in_new' state whether the affected element is visible in each image. 'defect_region' MUST be the NUMBER of the pixel-diff region (from the numbered PIXEL-DIFF GROUND TRUTH list, when present) that contains the root defect — this is the PRIMARY location signal and drives where the report highlights the defect; re-read the region list and pick the one whose area contains the defect you described. Use 0 ONLY if no region list was provided or the defect lies outside every listed region (e.g. in the uncompared bottom area when one is noted). 'box' MUST be an object: {\"ymin\": ..., \"xmin\": ..., \"ymax\": ..., \"xmax\": ...} wrapping ONLY the root defect relative to Image 2 (New Version) using native 0-1000 scale.\n- 'other_changes' (FAIL only; it never changes the verdict): after deciding PASS/FAIL exactly as above, list every OTHER real content change in a DIFFERENT numbered region than defect_region: an element added, removed, or replaced, INCLUDING small ones (a badge, an icon, a logo, a single link) — a human reviews and accepts the page as a whole. One entry per change: {\"region\": <region number>, \"kind\": \"added\" | \"removed\" | \"changed\", \"description\": <one short sentence naming the element and what happened, e.g. \"An 'X' badge was added to the footer.\">}. Never list what the NOISE FILTER discards (rotation, reordering, moved content, dynamic data, rendering quirks). Use [] when there is nothing else.";
const PROBE_SYSTEM =
  "You are a precise visual inspector. Answer ONLY with JSON: {\"claimed_element_visible\": true or false, \"what_is_there\": \"...\"}";
const NOTES_PROMPT =
  "You annotate a visual comparison for a QA report. Image 1 is the Baseline, Image 2 the New Version. The report highlights numbered pixel-diff regions and the verdict is already decided. Return exactly one entry for EVERY region number you are asked about, none skipped. For each, write one short sentence saying what visibly changed there between the two versions, and why it is routine when it is (e.g. \"The character cards were reshuffled (rotation).\", \"A second row of trending videos was added (rotation).\", \"The footer moved down with the content above it.\", \"The countdown digits changed (live value).\"). When a region is named as holding the reported change, describe only what ELSE changed inside it besides that change (e.g. \"The other character cards were reshuffled (rotation).\"), or answer exactly \"nothing else\". Describe only what you actually see in that region; use its close-up crop when there is one.";
const VERDICT_SCHEMA: JsonSchema = {"type":"object","properties":{"thought_process":{"type":"string"},"status":{"type":"string","enum":["PASS","FAIL"]},"reason":{"type":"string"},"evidence":{"type":"string","description":"What is visibly present at the defect location in Image 1 and in Image 2"},"present_in_baseline":{"type":"boolean","description":"Is the affected element visible in Image 1 (Baseline)?"},"present_in_new":{"type":"boolean","description":"Is the affected element visible in Image 2 (New Version)?"},"defect_region":{"type":"integer","description":"Number of the pixel-diff region (from the numbered region list) containing the root defect; 0 if PASS, if no list was provided, or if the defect is outside every listed region"},"box":{"type":"object","description":"Bounding box of the root defect using native 0-1000 coordinates.","properties":{"ymin":{"type":"integer","description":"Top edge (0-1000 scale)"},"xmin":{"type":"integer","description":"Left edge (0-1000 scale)"},"ymax":{"type":"integer","description":"Bottom edge (0-1000 scale)"},"xmax":{"type":"integer","description":"Right edge (0-1000 scale)"}},"required":["ymin","xmin","ymax","xmax"],"additionalProperties":false},"other_changes":{"type":"array","description":"FAIL only: every OTHER real content change (added, removed or replaced element, small ones included) in a different numbered region than defect_region; [] for PASS or when there is none","items":{"type":"object","properties":{"region":{"type":"integer","description":"Number of the pixel-diff region containing this change"},"kind":{"type":"string","enum":["added","removed","changed"]},"description":{"type":"string","description":"One short sentence naming the element and what happened"}},"required":["region","kind","description"],"additionalProperties":false}}},"required":["thought_process","status","reason","evidence","present_in_baseline","present_in_new","defect_region","box","other_changes"],"additionalProperties":false};
const PROBE_SCHEMA: JsonSchema = {"type":"object","properties":{"claimed_element_visible":{"type":"boolean"},"what_is_there":{"type":"string"}},"required":["claimed_element_visible","what_is_there"],"additionalProperties":false};
const NOTES_SCHEMA: JsonSchema = {"type":"object","properties":{"notes":{"type":"array","items":{"type":"object","properties":{"region":{"type":"integer"},"description":{"type":"string"}},"required":["region","description"],"additionalProperties":false}}},"required":["notes"],"additionalProperties":false};

/** The judge's answer, as its schema asks it. */
interface Verdict {
  thought_process: string;
  status: "PASS" | "FAIL";
  reason: string;
  evidence: string;
  present_in_baseline: boolean;
  present_in_new: boolean;
  defect_region: number;
  box: RawBox | null;
  other_changes?: { region: number; kind: string; description: string }[];
}
type RawBox = { ymin: number; xmin: number; ymax: number; xmax: number } | number[];
interface Probe {
  claimed_element_visible: boolean;
  what_is_there: string;
}
type Target = "baseline" | "new";

/** What a judged page reports: the fields of a visual run's row, and where its failure picture draws what was reported. */
export interface JudgeOutcome {
  status: "PASS" | "FAIL" | "SKIP";
  reason: string;
  judged: Judged;
  modelVersion?: string;
  aiProvider?: string;
  reasonSource?: string;
  thought_process?: string;
  verification_trail?: string;
  routineNotes?: string[];
  redAreaNotes?: string[];
  /** What the page's model calls cost, in dollars; none when a provider did not say. */
  aiCost?: number;
}

export interface JudgeOptions {
  models: Models;
  /** The project's model roles: which models the trail names. */
  roles: OmniqaConfig["models"];
  baseline: Pixels;
  current: Pixels;
  /** The captures' device pixel ratio. */
  dpr: number;
  /** The clock of the time budgets, and the pause before a prober is asked again; tests set their own. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** A model as the trail names it, as the earlier visual tester named its models: the first word of its id ("deepseek", "kimi"). */
export const labelOf = (model: string): string => (model.replace(/^~/, "").split("/").at(-1) ?? model).split(/[-:]/)[0] || model;

// Near-match refutation: a probe that quotes the claimed element back in slightly different wording saw it (Dice 0.90 over 3 tokens or
// more), unless it echoes the claim or quotes it under a negative.
const NEARMATCH_DICE = 0.9;
const NEARMATCH_MIN_TOKENS = 3;
const quotedPhrases = (s: unknown): { text: string; before: string }[] => {
  const str = String(s || "");
  const out: { text: string; before: string }[] = [];
  const re = /['"‘’“”]([^'"‘’“”]{8,120})['"‘’“”]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(str))) out.push({ text: m[1] as string, before: str.slice(Math.max(0, m.index - 60), m.index) });
  return out;
};
const NEG_RE = /\b(no|not|n't|never|without|absent|missing|lacks?|lacking|instead of|rather than|unlike|differs? from|different from|claim|claimed)\b[^.;!?]*$/i;
const NEG_ANY_RE = /\b(no|not|n't|none|nothing|never|without|absent|missing|lacks?|lacking|instead|unlike|rather|differs?|claim|claimed)\b/i;
const phraseTokens = (s: string): Set<string> => new Set(s.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim().split(" ").filter(Boolean));
const phraseKey = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
/** What an observer says it reads: its quotes, or a short answer free of hedges as the phrase itself. */
const observedPhrases = (s: unknown): { text: string; before: string }[] => {
  const str = String(s || "").trim();
  const q = quotedPhrases(str);
  if (q.length > 0) return q;
  return str.length >= 8 && str.length <= 120 && !NEG_ANY_RE.test(str) ? [{ text: str, before: "" }] : [];
};
/** The claim's quote and what the observer read, when the two are the same element in other words. */
export function nearMatch(reason: string, observed: unknown): { claim: string; seen: string } | null {
  const seen = observedPhrases(observed).filter((o) => !NEG_RE.test(o.before));
  if (seen.length === 0) return null;
  for (const c of quotedPhrases(reason)) {
    const ct = phraseTokens(c.text);
    const ck = phraseKey(c.text);
    if (ct.size < NEARMATCH_MIN_TOKENS) continue;
    for (const o of seen) {
      const ot = phraseTokens(o.text);
      if (ot.size < NEARMATCH_MIN_TOKENS || phraseKey(o.text) === ck) continue; // equal: an echo, not an observation
      let inter = 0;
      for (const t of ct) if (ot.has(t)) inter++;
      if ((2 * inter) / (ct.size + ot.size) >= NEARMATCH_DICE) return { claim: c.text, seen: o.text };
    }
  }
  return null;
}
const nearNote = (n: { claim: string; seen: string } | null): string => (n ? ` — NEAR-MATCH: the claim quotes "${n.claim}" but the verifier reads "${n.seen}" here; same element, different wording` : "");
const probeSaysPresent = (reason: string, r: Probe): { claim: string; seen: string } | null => (r.claimed_element_visible === true ? null : nearMatch(reason, r.what_is_there));
const probeQuestion = (target: Target, reason: string, isSweep: boolean): string => {
  const where = isSweep ? "ONE SECTION of" : "a crop around the reported location of";
  const strict = ' Answer claimed_element_visible=true ONLY if the SPECIFIC element described is clearly visible here — a similar, generic, or partially matching element does NOT count. Whatever you answer, ALWAYS quote in "what_is_there" the exact wording of any heading, label, or button you can read here that resembles the claimed element.';
  return target === "baseline"
    ? `A QA system reported this defect about a screenshot: "${reason}". Below is ${where} the PREVIOUS (baseline) full-page screenshot. Is the element that was claimed to be NEWLY ADDED actually ALREADY VISIBLE here?${strict} If the claim is not about an added element, answer claimed_element_visible=false.`
    : `A QA system reported this defect about a screenshot: "${reason}". Below is ${where} the CURRENT (new) full-page screenshot. Is the element that was claimed missing/removed actually VISIBLE here?${strict} If the claim is not about a missing element, answer claimed_element_visible=false.`;
};
const presenceQuestion = (reason: string, target: Target): string => {
  const isBase = target === "baseline";
  return `A QA system reported this change between two versions of a web page: "${reason}". Below is one section of the ${isBase ? "PREVIOUS (baseline)" : "CURRENT (new)"} screenshot, in or near the area the report names. `
    + (isBase ? "The report says an element was REMOVED or is missing, so it should still be visible in this previous version. " : "The report says an element was ADDED, so it should be visible in this current version. ")
    + "Is that element visible in this crop, on the card, item, or section the report names? Judge by what the element is and where it sits, not by exact wording: the report may shorten or paraphrase a label. "
    + "Answer claimed_element_visible=false if no such element is visible here, or if the only such element sits on a DIFFERENT card or item than the one the report names. "
    + (isBase ? "If the report does not say that an element was removed or is missing" : "If the report does not say that an element was added") + ", answer claimed_element_visible=true. "
    + 'Whatever you answer, quote in "what_is_there" the wording of any label, link, or badge you can read near it and say which card or item it is on.';
};

// Which way a claim points decides which version must show the element and which must lack it; wording that points both ways is read
// by the judge's own present_in_baseline and present_in_new where they point one way.
const MISSING_RE = /\b(missing|removed|disappear\w*|gone|no longer (?:present|visible|shown)|absent)\b/i;
const ADDED_RE = /\b((?:has|have|had|was|were) been added|(?:has|have|was|were) added|newly added|added to (?:the|a|an)\b|now (?:appears|present|visible|shown))\b/i;
const claimDirection = (p: Verdict): { missing: boolean; added: boolean; readAs: "addition" | "removal" | null } => {
  const missingWords = MISSING_RE.test(p.reason || "");
  const addedWords = ADDED_RE.test(p.reason || "");
  let missing = missingWords || p.present_in_new === false;
  let added = addedWords || p.present_in_baseline === false;
  let readAs: "addition" | "removal" | null = null;
  if (missingWords && addedWords) {
    if (p.present_in_baseline === false && p.present_in_new === true) {
      missing = false;
      readAs = "addition";
    } else if (p.present_in_baseline === true && p.present_in_new === false) {
      added = false;
      readAs = "removal";
    }
  }
  return { missing, added, readAs };
};
const normBox = (raw: RawBox | null | undefined): { ymin: number; xmin: number; ymax: number; xmax: number } | null => {
  if (Array.isArray(raw) && raw.length === 4) return { ymin: raw[0] as number, xmin: raw[1] as number, ymax: raw[2] as number, xmax: raw[3] as number };
  if (raw && !Array.isArray(raw) && typeof raw === "object" && raw.ymin !== undefined) return raw;
  return null;
};
/** A box that is somewhere: an all-zero box is no location. */
const located = (raw: RawBox | null | undefined): { ymin: number; xmin: number; ymax: number; xmax: number } | null => {
  const b = normBox(raw);
  return b && (b.ymax - b.ymin > 0 || b.xmax - b.xmin > 0) ? b : null;
};

// The local probe and the sweep.
/** A capture as a part of a model request. */
const pngPart = (b: Buffer): { png: string } => ({ png: b.toString("base64") });
/** Thousandths of Image 2 to pixels of the target, clamped to it. */
const nRectToPx = (rectN: Box, meta: { width: number; height: number }): Rect => {
  const left = Math.max(0, Math.round((rectN.left / 1000) * meta.width));
  const top = Math.max(0, Math.round((rectN.top / 1000) * meta.height));
  return { left, top, w: Math.max(1, Math.min(Math.round((rectN.width / 1000) * meta.width), meta.width - left)), h: Math.max(1, Math.min(Math.round((rectN.height / 1000) * meta.height), meta.height - top)) };
};
/** A strip's rows, as the trail names them. */
const span = (s: Rect): string => `y≈${s.top}-${s.top + s.h}px`;
/** An added or removed element comes before any other change the judge also named. */
const rank = (oc: { kind?: unknown }): number => (/^(added|removed)$/i.test(String(oc?.kind ?? "")) ? 0 : 1);
/** A region's note, cut at a word within 260 characters. */
const clip = (s: string): string => (s.length <= 260 ? s : `${s.slice(0, 260).replace(/\s+\S*$/, "")}…`);
const SWEEP_WIN_PX = 2200;
const SWEEP_STRIDE_PX = 1980;
const SWEEP_MAX_WIN = 35;
const SWEEP_CONC = 6;
const LOCAL_STRIP_OVERLAP_PX = 300;
const CROP_MAX_PIXELS = 1_200_000; // a crop over this is shrunk to it (the grounding's crop cap)
// The time budgets, from the judge's start: the corrective retry and the further changes' probes until 300 s, the sweep, the presence
// check and the region notes until 420 s.
const RETRY_BUDGET_MS = 300_000;
const PROBE_BUDGET_MS = 420_000;
const ALSO_MAX = 5;
const PRESENCE_MAX_SECTIONS = 16;
const PRESENCE_CONFIRM_CONC = 3;
const GUARD_SLACK_Y = 0.012 * 1000; // the padding diff regions once had, in thousandths

class ProbeUnavailable extends Error {}

/** A changed page judged by the project's visual models; never throws: no verdict is a SKIP. */
export async function judgePage(o: JudgeOptions): Promise<JudgeOutcome> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const T0 = now();
  const g = await groundingOf(o.baseline, o.current, o.dpr);
  const bMeta = g.baseline;
  const nMeta = g.current;
  const deviceDpr = o.dpr;
  const trail = [...g.trail];
  const { clusters, regions: realClusters, promptRegions: clustersForPrompt, tailZone, heightsDiffer, insertSeamNos, deleteSeamNos, tailIdentity, shiftIdentity, shiftProvenRegionNos, reshuffleEvidence } = g;
  const visual = modelFor(o.roles, "visual");
  const chain = [visual.model, ...(Array.isArray(visual.fallback) ? visual.fallback.map((s) => s.model) : [])];
  const PROBER = labelOf(modelFor(o.roles, "visualProber").model);
  const CONFIRMER = labelOf(modelFor(o.roles, "visualConfirmer").model);

  // What the page's calls cost: OpenRouter says it on every answer; another provider leaves the sum unknown.
  let spend = 0;
  let uncosted = false;
  const onUsage = (u: Usage): void => {
    if (u.cost === undefined) uncosted = true;
    else if (Number.isFinite(u.cost) && u.cost > 0) spend += u.cost;
  };
  const costed = (): { aiCost?: number } => (uncosted ? {} : { aiCost: Math.round(spend * 1e6) / 1e6 });
  const ask = <T>(role: "visual" | "visualProber" | "visualConfirmer", request: Omit<ModelRequest, "prompt" | "maxTokens" | "onUsage">): Promise<T> => o.models.complete<T>(role, { prompt: "", maxTokens: null, onUsage, ...request });

  // One user message for the judge and the notes: the two pages, then the close-up crop pairs.
  const comparison: (string | { png: string })[] = [
    "Image 1 (Baseline):",
    pngPart(g.context.baseline),
    "Image 2 (New Version):",
    pngPart(g.context.current),
    ...g.crops.flatMap((c, i) => [`Close-up crop pair ${i + 1} (${c.label}) — BASELINE crop:`, pngPart(c.baseline), `Close-up crop pair ${i + 1} — NEW VERSION crop:`, pngPart(c.current)]),
  ];
  /** The verdict, from the first model of the role's list that answers; with feedback, the corrective retry, which asks the first alone. */
  const callJudge = async (feedback?: string): Promise<{ parsed: Verdict; modelVersion: string; step: number }> => {
    let modelVersion = "";
    let step = 0;
    const parsed = await ask<Verdict>("visual", {
      system: JUDGE_PROMPT + g.text + (feedback === undefined ? "" : `\n\n## VERIFICATION FEEDBACK\n${feedback}`),
      parts: comparison,
      schema: VERDICT_SCHEMA,
      temperature: 0.1,
      ...(feedback === undefined ? {} : { noFallback: true }),
      onAnswer: (a) => {
        modelVersion = `${a.model}${a.provider === undefined ? "" : ` (${a.provider})`}`;
        step = a.step ?? 0;
      },
    });
    return { parsed, modelVersion, step };
  };
  const callFirstProbe = (question: string, b64: string): Promise<Probe> => ask<Probe>("visualProber", { system: PROBE_SYSTEM, parts: [question, { png: b64 }], schema: PROBE_SCHEMA, temperature: 0 });
  const callConfirmerProbe = (question: string, b64: string): Promise<Probe> => ask<Probe>("visualConfirmer", { system: PROBE_SYSTEM, parts: [question, { png: b64 }], schema: PROBE_SCHEMA, temperature: 0.1 });
  const crop = async (target: Target, r: Rect): Promise<string> => (await g.crop(target === "baseline" ? "baseline" : "current", r)).toString("base64");

  /** A probe of the crop `rPx` of the target: the first-line prober twice, then the confirmer; throws only when none answers. */
  const probeOnRect = async (reason: string, rPx: Rect, target: Target, isSweep: boolean) => {
    const b64 = await crop(target, rPx);
    const question = probeQuestion(target, reason, isSweep);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await callFirstProbe(question, b64);
        const near = probeSaysPresent(reason, r);
        return { visible: r.claimed_element_visible === true || near !== null, near, what: String(r.what_is_there || ""), via: PROBER, byConfirmer: false, b64, question };
      } catch {
        await sleep(2000);
      }
    }
    try {
      const r = await callConfirmerProbe(question, b64);
      const near = probeSaysPresent(reason, r);
      return { visible: r.claimed_element_visible === true || near !== null, near, what: String(r.what_is_there || ""), via: CONFIRMER, byConfirmer: true, b64, question };
    } catch (err) {
      throw new ProbeUnavailable(`probe unavailable: ${(err as Error).message}`);
    }
  };
  /**
   * The whole target page in windows for the claimed element, nearest the claim's expected place first (moved by the height change),
   * the windows inside the local probe's rect skipped; a first-line hit counts once the confirmer agrees (or cannot answer). Windows
   * that errored get one more round; the ones never probed, and rows past the window cap, are reported.
   */
  const sweepForElement = async (reason: string, target: Target, excludePxRect: Rect) => {
    const meta = target === "baseline" ? bMeta : nMeta;
    let wins: Rect[] = [];
    let coveredToPx = 0;
    for (let top = 0; top + 200 <= meta.height && wins.length < SWEEP_MAX_WIN; top += SWEEP_STRIDE_PX) {
      const h = Math.min(SWEEP_WIN_PX, meta.height - top);
      coveredToPx = top + h;
      if (top >= excludePxRect.top - 100 && top + h <= excludePxRect.top + excludePxRect.h + 100) continue;
      wins.push({ left: 0, top, w: meta.width, h });
    }
    const uncoveredPx = Math.max(0, meta.height - coveredToPx);
    const shift = (bMeta.height - nMeta.height) * (target === "new" ? -1 : 1);
    const expectYc = excludePxRect.top + excludePxRect.h / 2 + shift;
    wins = wins.toSorted((a, z) => Math.abs(a.top + a.h / 2 - expectYc) - Math.abs(z.top + z.h / 2 - expectYc) || a.top - z.top);
    let unavailable = 0;
    let hit: { yPx: number; what: string; near: { claim: string; seen: string } | null } | null = null;
    let queue = wins;
    for (let round = 0; round < 2 && !hit && queue.length > 0; round++) {
      const failedRound: Rect[] = [];
      let deadlineBroke = false;
      for (let i = 0; i < queue.length && !hit; i += SWEEP_CONC) {
        if (now() - T0 > PROBE_BUDGET_MS) {
          unavailable = queue.length - i + failedRound.length;
          deadlineBroke = true;
          break;
        }
        const batch = queue.slice(i, i + SWEEP_CONC);
        const results = await Promise.all(batch.map(async (w) => {
          try {
            return { w, r: await probeOnRect(reason, w, target, true) };
          } catch {
            failedRound.push(w);
            return null;
          }
        }));
        for (const x of results) {
          if (!x?.r.visible) continue;
          if (!x.r.byConfirmer && now() - T0 <= PROBE_BUDGET_MS) {
            try {
              const c = await callConfirmerProbe(x.r.question, x.r.b64);
              const cNear = c.claimed_element_visible === true ? null : nearMatch(reason, c.what_is_there);
              if (c.claimed_element_visible !== true && !cNear) continue; // unconfirmed: not a hit
              if (cNear && !x.r.near) x.r.near = cNear;
            } catch {
              // The confirmer is down: the first-line hit stands.
            }
          }
          hit = { yPx: Math.round(x.w.top + x.w.h / 2), what: x.r.what, near: x.r.near };
          break;
        }
      }
      if (deadlineBroke) break;
      queue = failedRound;
      unavailable = queue.length;
    }
    return { hit, scanned: wins.length, unavailable, uncoveredPx };
  };

  const clusterForBox = (raw: RawBox | null): Box | null => {
    const bx = normBox(raw);
    if (!bx || !clusters || clusters.length === 0) return null;
    let best = clusters[0] as Box;
    let bestD = Number.POSITIVE_INFINITY;
    const bcy = (bx.ymin + bx.ymax) / 2;
    const bcx = (bx.xmin + bx.xmax) / 2;
    for (const c of clusters) {
      const d = Math.abs(c.top + c.height / 2 - bcy) + Math.abs(c.left + c.width / 2 - bcx);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    return best;
  };
  /** The local probe's rect in thousandths of Image 2: the region pulled toward the judge's box, grown over a height change, capped. */
  const localProbeRectN = (p: { box: RawBox | null }, regionNo: number): Box => {
    const region = (regionNo ? clustersForPrompt[regionNo - 1] : (clusterForBox(p.box) ?? clusters?.[0])) as Box & { tail?: true };
    const bxc = located(p.box);
    let regionN = { top: bxc ? Math.min(bxc.ymin, region.top) : region.top, left: bxc ? Math.min(bxc.xmin, region.left) : region.left, width: Math.max(region.width, 40), height: Math.max(region.height, 20) };
    if (region.tail && heightsDiffer) {
      const deltaN = (Math.abs(bMeta.height - nMeta.height) / nMeta.height) * 1000;
      const extTop = Math.max(0, regionN.top - deltaN);
      regionN.height += regionN.top - extTop;
      regionN.top = extTop;
    }
    const CAP_N = (2200 / nMeta.height) * 1000;
    if (regionN.height > CAP_N) regionN = { top: regionN.top, left: 0, width: 1000, height: CAP_N };
    return { top: Math.max(0, regionN.top - 15), left: Math.max(0, regionN.left - 15), width: Math.min(1000, regionN.width + 30), height: Math.min(1000, regionN.height + 30) };
  };
  /** On a 1× capture, a rect over the crop cap in full-resolution strips, overlapping by more than a grid card, nearest the box first. */
  const localStrips = (rPx: Rect, meta: { height: number }, rawBox: RawBox | null): Rect[] => {
    if (deviceDpr >= 2 || rPx.w * rPx.h <= CROP_MAX_PIXELS) return [rPx];
    const h = Math.max(LOCAL_STRIP_OVERLAP_PX + 100, Math.floor(CROP_MAX_PIXELS / rPx.w));
    const strips: Rect[] = [];
    for (let top = rPx.top; ; top += h - LOCAL_STRIP_OVERLAP_PX) {
      const t = Math.min(top, rPx.top + rPx.h - h);
      strips.push({ left: rPx.left, top: t, w: rPx.w, h });
      if (t + h >= rPx.top + rPx.h) break;
    }
    const bx = located(rawBox);
    const cy = bx ? ((bx.ymin + bx.ymax) / 2 / 1000) * meta.height : rPx.top + rPx.h / 2;
    return strips.toSorted((a, z) => Math.abs(a.top + a.h / 2 - cy) - Math.abs(z.top + z.h / 2 - cy) || a.top - z.top);
  };
  /** The box touches a changed region, within about 120 px of the page (and the slack a diff region's padding once gave). */
  const boxIntersectsClusters = (raw: RawBox | null): boolean => {
    const bx = normBox(raw);
    if (!bx || (bx.ymax - bx.ymin <= 0 && bx.xmax - bx.xmin <= 0)) return false;
    const TOLX = 30;
    const TOLY0 = Math.min(30, Math.max(6, (120 / nMeta.height) * 1000));
    return (clusters ?? []).some((c) => {
      const TOLY = TOLY0 + (c.insert || c.del || c.tail || c.bottomStrip ? 0 : GUARD_SLACK_Y);
      return bx.ymin < c.top + c.height + TOLY && bx.ymax > c.top - TOLY && bx.xmin < c.left + c.width + TOLX && bx.xmax > c.left - TOLX;
    });
  };

  /**
   * The presence check: the element must be visible in the named region of the version that shows it (the new one for an addition, the
   * baseline for a removal), in full-width sections nearest the box first. One first-line "visible" keeps the claim; a veto needs both
   * models over every section.
   */
  const presenceCheck = async (p: Verdict, regionNo: number, target: Target): Promise<string | null> => {
    const isBase = target === "baseline";
    const meta = isBase ? bMeta : nMeta;
    const rc = regionNo ? realClusters[regionNo - 1] : undefined;
    const region = (regionNo ? clustersForPrompt[regionNo - 1] : (clusterForBox(p.box) ?? clusters?.[0])) as Box;
    let y0: number;
    let y1: number;
    if (isBase && rc?.del) {
      y0 = rc.del.y0;
      y1 = rc.del.y1 + 1;
    } else {
      y0 = (region.top / 1000) * nMeta.height;
      y1 = ((region.top + region.height) / 1000) * nMeta.height;
      const d = isBase ? bMeta.height - nMeta.height : 0;
      if (d) {
        y0 = Math.min(y0, y0 + d);
        y1 = Math.max(y1, y1 + d);
      }
    }
    const margin = deviceDpr >= 2 ? 600 : 300;
    y0 = Math.max(0, Math.floor(y0 - margin));
    y1 = Math.min(meta.height, Math.ceil(y1 + margin));
    const secH = Math.min(deviceDpr >= 2 ? 2200 : 1000, meta.height);
    const overlap = deviceDpr >= 2 ? 900 : 450;
    let sections: Rect[] = [];
    if (y1 - y0 <= secH) sections.push({ left: 0, top: Math.max(0, Math.min(meta.height - secH, Math.round((y0 + y1 - secH) / 2))), w: meta.width, h: secH });
    else {
      for (let top = y0; ; top += secH - overlap) {
        const t = Math.min(top, y1 - secH);
        sections.push({ left: 0, top: t, w: meta.width, h: secH });
        if (t + secH >= y1) break;
      }
    }
    const bx = located(p.box);
    const cy = bx ? ((bx.ymin + bx.ymax) / 2 / 1000) * meta.height : (y0 + y1) / 2;
    sections = sections.toSorted((s, z) => Math.abs(s.top + s.h / 2 - cy) - Math.abs(z.top + z.h / 2 - cy) || s.top - z.top);
    const capped = sections.length > PRESENCE_MAX_SECTIONS;
    const probed = sections.slice(0, PRESENCE_MAX_SECTIONS);
    const question = presenceQuestion(p.reason, target);
    const crops = new Map<Rect, string>();
    const askOne = async (confirmer: boolean, s: Rect): Promise<{ visible: boolean; what: string } | null> => {
      if (!crops.has(s)) crops.set(s, await crop(target, s));
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = confirmer ? await callConfirmerProbe(question, crops.get(s) as string) : await callFirstProbe(question, crops.get(s) as string);
          return { visible: r.claimed_element_visible === true || !!nearMatch(p.reason, r.what_is_there), what: String(r.what_is_there || "") };
        } catch {
          if (attempt === 0) await sleep(2000);
        }
      }
      return null; // this model could not answer for this section
    };
    const pass = async (confirmer: boolean) => {
      const conc = confirmer ? PRESENCE_CONFIRM_CONC : SWEEP_CONC;
      let seen: { s: Rect; what: string } | null = null;
      let answered = 0;
      let said = "";
      for (let i = 0; i < probed.length && !seen; i += conc) {
        if (now() - T0 > PROBE_BUDGET_MS) break;
        const batch = probed.slice(i, i + conc);
        const res = await Promise.all(batch.map((s) => askOne(confirmer, s)));
        for (const [k, r] of res.entries()) {
          if (!r) continue;
          answered++;
          if (r.visible) seen ??= { s: batch[k] as Rect, what: r.what };
          else if (!said) said = r.what;
        }
      }
      return { seen: seen as { s: Rect; what: string } | null, answered, said };
    };
    const name = `${isBase ? "baseline" : "new-version"} presence check (${regionNo ? `Region ${regionNo}` : "claimed area"}, y≈${y0}-${y1}px, ${probed.length} section${probed.length === 1 ? "" : "s"})`;
    const first = await pass(false);
    if (first.seen) {
      trail.push(`${name}: element visible (${PROBER}, ${span(first.seen.s)})`);
      return null;
    }
    const conf = await pass(true);
    if (conf.seen) {
      trail.push(`${name}: ${PROBER} did not see the element, ${CONFIRMER} did (${span(conf.seen.s)}) — claim kept`);
      return null;
    }
    if (capped || first.answered < probed.length || conf.answered < probed.length) {
      trail.push(`${name}: element not seen, but the check is incomplete (${capped ? `the region needs more than ${PRESENCE_MAX_SECTIONS} sections; ` : ""}${PROBER} answered ${first.answered}/${probed.length}, ${CONFIRMER} ${conf.answered}/${probed.length}) — claim kept: only both models over the whole region can veto it`);
      return null;
    }
    const saw = String(conf.said || first.said).replace(/\s+/g, " ").slice(0, 160);
    trail.push(`${name}: element NOT visible — ${PROBER} and ${CONFIRMER} agree (${CONFIRMER} saw: "${saw}")`);
    const where = regionNo ? `Region ${regionNo}` : "the area you named";
    return isBase
      ? `presence: the element you reported as removed is NOT visible in the baseline screenshot anywhere in ${where} (two independent verifiers checked; one saw: "${saw}") — it was not there to be removed, or it belongs to a neighbouring card or item. Report only a change you can see in BOTH images (use the close-up crops), or PASS`
      : `presence: the element you reported as added is NOT visible in the new screenshot anywhere in ${where} (two independent verifiers checked; one saw: "${saw}") — it may belong to a neighbouring card or item, or not exist at all. Report only a change you can see in BOTH images (use the close-up crops), or PASS`;
  };

  const validRegionNo = (p: { defect_region?: unknown } | null): number => (p && Number.isInteger(p.defect_region) && (p.defect_region as number) >= 1 && (p.defect_region as number) <= clustersForPrompt.length ? (p.defect_region as number) : 0);

  /** Why a FAIL's claim is false, by the pixel diff and the probes; null when it stands. */
  const applyGuards = async (p: Verdict): Promise<string | null> => {
    const dir = claimDirection(p);
    if (dir.readAs) trail.push(`claim checked as ${dir.readAs === "addition" ? "an addition" : "a removal"} only: its wording also reads the other way, but the judge marked the element ${dir.readAs === "addition" ? "absent from the baseline and present in the new version" : "present in the baseline and absent from the new version"}`);
    // The seam backstops: an added (removed) claim with no region is pinned to the one insertion (deletion) seam near its box.
    if (!validRegionNo(p) && insertSeamNos.length === 1 && dir.added) {
      const seam = clustersForPrompt[(insertSeamNos[0] as number) - 1] as Box;
      const bx0 = located(p.box);
      const seamNearTail = !!(tailZone && seam.top + seam.height >= tailZone.top - 60);
      if (!bx0 || (bx0.ymin < seam.top + seam.height + 60 && bx0.ymax > seam.top - 60) || (seamNearTail && !!tailZone && bx0.ymax > tailZone.top)) {
        p.defect_region = insertSeamNos[0] as number;
        trail.push(`insertion-seam backstop: added-content claim with no named region pinned to seam Region ${insertSeamNos[0]}`);
      }
    }
    if (!validRegionNo(p) && deleteSeamNos.length === 1 && dir.missing) {
      const seam = clustersForPrompt[(deleteSeamNos[0] as number) - 1] as Box;
      const dPx = realClusters[(deleteSeamNos[0] as number) - 1]?.del as { y0: number; y1: number };
      const reachN = ((dPx.y1 - dPx.y0 + 1) / nMeta.height) * 1000 + 60;
      const bx0 = located(p.box);
      if (!bx0 || (bx0.ymin < seam.top + seam.height + reachN && bx0.ymax > seam.top - 60)) {
        p.defect_region = deleteSeamNos[0] as number;
        trail.push(`deletion-seam backstop: removed-content claim with no named region pinned to seam Region ${deleteSeamNos[0]}`);
      }
    }
    // The location contract: a FAIL names one of the numbered regions; a box alone is taken only in the uncompared tail zone.
    const regionNo = validRegionNo(p);
    if (!regionNo) {
      const bx = normBox(p.box);
      const inTail = !!(tailZone && bx && bx.ymax > tailZone.top);
      if (!inTail && clustersForPrompt.length > 0) return "location: the defect was not attributed to any numbered pixel-diff region — set defect_region to the number of the listed region that contains it (or PASS if none does)";
      if (!inTail && !boxIntersectsClusters(p.box)) return "geometry: the reported box contains no changed pixels — the difference you described is not where pixels actually changed";
    }
    // The bottom proven unchanged: a claim boxed inside it (and named in no region) is false.
    if (tailIdentity && !regionNo) {
      const bxt = located(p.box);
      const kN = (tailIdentity.kPx / nMeta.height) * 1000;
      if (bxt && bxt.ymin >= 1000 - kN + 2) {
        trail.push("bottom-identity veto: FAIL claim located inside the mechanically-proven unchanged bottom zone");
        return `bottom-identity: the bottom ${tailIdentity.kPx}px of both pages are unchanged when aligned at the page bottom (pixel-level comparison, no difference beyond trivial noise) — nothing was added, removed, or changed there; the page height difference comes from content higher up (e.g. a rotating grid serving fewer rows). Re-examine the images or PASS`;
      }
    }
    // Everything below a height change proven the same content moved: a claim there is false, its region named or not.
    if (shiftIdentity) {
      const bxd = located(p.box);
      const boxInProven = !!bxd && bxd.ymin >= shiftIdentity.topN + 2;
      if (shiftProvenRegionNos.includes(regionNo) || (!regionNo && boxInProven)) {
        trail.push(`displacement veto: FAIL claim located inside the mechanically-proven displaced zone (bottom ${shiftIdentity.px}px, identical in both pages when bottom-aligned)`);
        return `displacement: the area you reported is inside the bottom ${shiftIdentity.px}px of the page, which a bottom-aligned pixel comparison PROVED identical in both versions — that content is the same, it only sits ${shiftIdentity.deltaPx}px ${shiftIdentity.dirWord} because the page above it got ${shiftIdentity.causeWord}. Nothing there was added, removed, or changed. Look above y=${Math.round(shiftIdentity.topN)} (0-1000, Image 2 frame) or PASS`;
      }
    }
    if (!dir.missing && !dir.added) return null;
    // An element added or removed changes pixels where it is: a claim boxed where nothing changed is false.
    if (located(p.box) && !boxIntersectsClusters(p.box)) {
      return "location: you claim content was added or removed at a spot where the two screenshots are pixel-identical — nothing changed there; re-examine the images (the difference may be reshuffled/rotated grid content elsewhere) or PASS";
    }
    // Presence before absence; its own failures keep the claim.
    for (const [claim, shownIn] of [[dir.added, "new"], [dir.missing, "baseline"]] as const) {
      if (!claim) continue;
      try {
        const veto = await presenceCheck(p, regionNo, shownIn);
        if (veto) return veto;
      } catch (err) {
        trail.push(`${shownIn === "new" ? "new-version" : "baseline"} presence check failed (${String((err as Error).message).slice(0, 100)}) — claim kept`);
      }
    }
    // Absence, fail-closed: the local probe, then the whole page; a claim no prober could check is not taken on trust.
    try {
      const rectN = localProbeRectN(p, regionNo);
      for (const [claim, target] of [[dir.missing, "new"], [dir.added, "baseline"]] as const) {
        if (!claim) continue;
        const meta = target === "baseline" ? bMeta : nMeta;
        const localPx = nRectToPx(rectN, meta);
        const strips = localStrips(localPx, meta, p.box);
        let seen: { s: Rect; local: Awaited<ReturnType<typeof probeOnRect>> } | null = null;
        let via: string | null = null;
        let unconfirmed = 0;
        for (let i = 0; i < strips.length && !seen; i += SWEEP_CONC) {
          const batch = strips.slice(i, i + SWEEP_CONC);
          const res = await Promise.all(batch.map((s) => probeOnRect(p.reason, s, target, false)));
          for (let k = 0; k < res.length && !seen; k++) {
            const local = res[k] as Awaited<ReturnType<typeof probeOnRect>>;
            const s = batch[k] as Rect;
            via ??= local.via;
            if (!local.visible) continue;
            // A hit vetoes a FAIL, so two models must agree on it.
            let confirmed = true;
            if (!local.byConfirmer) {
              try {
                const c = await callConfirmerProbe(local.question, local.b64);
                if (c.claimed_element_visible !== true && !nearMatch(p.reason, c.what_is_there)) {
                  confirmed = false;
                  unconfirmed++;
                  trail.push(`local ${target} probe (y≈${s.top}-${s.top + s.h}px): ${local.via} hit NOT confirmed by ${CONFIRMER} — treating as not visible`);
                }
              } catch {
                // The confirmer is down: the first-line hit stands.
              }
            }
            if (confirmed) seen = { s, local };
          }
        }
        if (seen) {
          trail.push(`local ${target} probe (y≈${seen.s.top}-${seen.s.top + seen.s.h}px, via ${seen.local.via}): element VISIBLE at claim location (confirmed)${nearNote(seen.local.near)}`);
          return target === "new"
            ? `probe: the element you claimed missing IS visible in the new screenshot (verifier saw: "${seen.local.what.slice(0, 160)}")`
            : `probe: the element you claimed was newly added ALREADY EXISTS in the baseline screenshot (verifier saw: "${seen.local.what.slice(0, 160)}")`;
        }
        if (strips.length > 1 || !unconfirmed) trail.push(`local ${target} probe (y≈${localPx.top}-${localPx.top + localPx.h}px${strips.length > 1 ? `, ${strips.length} full-resolution strips` : ""}, via ${via}): not visible at claim location`);
        // An added claim pinned to an insertion seam skips the baseline sweep: the seam proves the rows new.
        if (target === "baseline" && regionNo && realClusters[regionNo - 1]?.insert) {
          trail.push("baseline sweep skipped: claim is pinned to a mechanically-proven insertion seam");
          continue;
        }
        const sw = await sweepForElement(p.reason, target, localPx);
        if (sw.hit) {
          trail.push(`full-page ${target} sweep (${sw.scanned} windows): element FOUND at y≈${sw.hit.yPx}px — "${sw.hit.what.slice(0, 120)}"${nearNote(sw.hit.near)}`);
          return target === "new"
            ? `probe: the element you claimed missing IS present elsewhere in the new screenshot (around y=${sw.hit.yPx}px of ${meta.height}px; verifier saw: "${sw.hit.what.slice(0, 160)}") — content that moved or was reordered is NOT missing`
            : `probe: the element you claimed was newly added ALREADY EXISTS elsewhere in the baseline screenshot (around y=${sw.hit.yPx}px of ${meta.height}px; verifier saw: "${sw.hit.what.slice(0, 160)}") — content that moved or was reordered is NOT new`;
        }
        if (sw.unavailable > 0 || sw.uncoveredPx > 0) {
          const gap = sw.uncoveredPx > 0 ? `; bottom ${sw.uncoveredPx}px beyond window coverage` : "";
          trail.push(`full-page ${target} sweep INCOMPLETE (${sw.scanned - sw.unavailable}/${sw.scanned} windows probed${gap}): element not found in probed windows — coverage too partial to verify the claim`);
          throw new ProbeUnavailable(`sweep incomplete: ${sw.scanned - sw.unavailable}/${sw.scanned} windows probed${gap}`);
        }
        if (sw.scanned === 0) trail.push(`full-page ${target} sweep skipped: the local probe window already covers the page — claim verified by the local probe`);
        else trail.push(`full-page ${target} sweep (${sw.scanned} windows, full coverage): element not found — claim verified`);
      }
    } catch (err) {
      trail.push(`verification unavailable (${String((err as Error).message).slice(0, 120)}) — claim NOT accepted on trust`);
      return "verification-unavailable: the removal/addition claim could not be machine-verified (probe service unreachable) — report only what the close-up crops directly show, or PASS";
    }
    return null;
  };

  // The verdict: the role's models in turn (the client asks its fallback list) until one answers.
  let parsed: Verdict;
  let modelVersion: string;
  let aiProvider = "primary";
  let reasonSource = "model";
  try {
    const first = await callJudge();
    ({ parsed, modelVersion } = first);
    // ponytail: a fallback given as one model (not a list) answers as "primary"; the served model still names it.
    if (first.step > 0) aiProvider = `${labelOf(chain[first.step] ?? "")}-fallback`;
  } catch (err) {
    return { status: "SKIP", reason: `AI API Error: No verdict model answered: ${(err as Error).message}`.slice(0, 600), judged: {}, ...costed() };
  }

  if (parsed.status === "FAIL" && clusters && clusters.length > 0) {
    let veto = await applyGuards(parsed);
    if (veto && aiProvider === "primary" && now() - T0 < RETRY_BUDGET_MS) {
      try {
        const retry = await callJudge(`Your previous answer reported: "${parsed.reason}". That claim failed automated verification (${veto}). Re-examine the images, focusing STRICTLY on the pixel-diff regions listed above, the uncompared bottom area (if one is noted), and the close-up crops, and report the actual difference (or PASS if it is only noise).`);
        const retryVeto = retry.parsed.status === "PASS" ? null : await applyGuards(retry.parsed);
        if (!retryVeto) {
          parsed = retry.parsed;
          modelVersion = retry.modelVersion;
          reasonSource = "model-retry";
          veto = null;
          trail.push(`corrective retry accepted: ${retry.parsed.status}${retry.parsed.status === "FAIL" ? ` — "${String(retry.parsed.reason || "").slice(0, 100)}"` : ""}`);
        } else trail.push(`corrective retry also vetoed (${String(retryVeto).slice(0, 80)})`);
      } catch (err) {
        trail.push(`corrective retry call failed: ${String((err as Error).message).slice(0, 140)}`);
      }
    }
    if (veto) {
      // The claim proven false stays out of the reason: the regions are the finding, the claim one click away in the trail.
      const c0 = (realClusters[0] ?? clusters[0]) as Box;
      const discarded = String(parsed.reason || "").slice(0, 200);
      parsed = {
        thought_process: `${parsed.thought_process || ""} | AUTO-VETO: ${veto}`,
        status: "FAIL",
        reason: `Visual change detected in ${realClusters.length || clusters.length} region(s) — see highlighted region(s). The AI's description of it failed automated verification and was discarded (verification trail below).`,
        evidence: "pixel-diff clusters (see highlight boxes)",
        present_in_baseline: true,
        present_in_new: true,
        defect_region: 0,
        box: { ymin: Math.round(c0.top), xmin: Math.round(c0.left), ymax: Math.round(c0.top + c0.height), xmax: Math.round(c0.left + c0.width) },
      };
      reasonSource = "pixeldiff-fallback";
      trail.push(`AI description discarded — highlight pinned to pixel-diff region(s) with a generic reason (discarded claim: "${discarded}")`);
    }
  }

  // The further changes the judge listed: each one reaches the reason as "Also: …" when it names another listed region that no
  // mechanical evidence explains, the element shows there in the version that should show it, and one local probe does not find it
  // in the other. No full-page sweep for these.
  let alsoRegionNos: number[] = [];
  if (parsed.status === "FAIL" && reasonSource !== "pixeldiff-fallback" && Array.isArray(parsed.other_changes) && parsed.other_changes.length > 0 && clustersForPrompt.length > 0) {
    const presenceProbe = async (desc: string, rPx: Rect, target: Target) => {
      const isBase = target === "baseline";
      const b64 = await crop(target, rPx);
      const question = `A QA system reported this change between two versions of a web page: "${desc}". Below is a crop of the ${isBase ? "PREVIOUS (baseline)" : "CURRENT (new)"} screenshot at the location the report names. Is the element the report describes clearly visible in this crop? Answer claimed_element_visible=true ONLY if that specific element is clearly visible here — a similar or generic element does NOT count. Whatever you answer, quote in "what_is_there" the wording of any label, link, or badge you can read.`;
      const judged = (r: Probe, via: string) => ({ visible: r.claimed_element_visible === true || !!nearMatch(desc, r.what_is_there), what: String(r.what_is_there || ""), via });
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return judged(await callFirstProbe(question, b64), PROBER);
        } catch {
          await sleep(2000);
        }
      }
      return judged(await callConfirmerProbe(question, b64), CONFIRMER);
    };
    const primaryNo = validRegionNo(parsed);
    const kept: { n: number; desc: string }[] = [];
    // Added and removed elements first: past the cap, restyles are what drops.
    for (const oc of parsed.other_changes.toSorted((x, y) => rank(x) - rank(y))) {
      if (kept.length >= ALSO_MAX) {
        trail.push(`other changes beyond the first ${ALSO_MAX} not added to the reason`);
        break;
      }
      const n = Number(oc?.region);
      const kind = String(oc?.kind || "changed").toLowerCase();
      const desc = String(oc?.description || "").replace(/\s+/g, " ").trim().slice(0, 220);
      if (!desc) continue;
      const drop = (why: string): void => void trail.push(`other change dropped (Region ${Number.isInteger(n) && n > 0 ? n : "?"}): ${why} — "${desc.slice(0, 120)}"`);
      if (!Number.isInteger(n) || n < 1 || n > clustersForPrompt.length) {
        drop("not a listed region");
        continue;
      }
      if (n === primaryNo || kept.some((k) => k.n === n)) {
        drop("that region is already reported");
        continue;
      }
      if (reshuffleEvidence[n] || shiftProvenRegionNos.includes(n)) {
        drop("mechanical reshuffle/displacement evidence covers that region");
        continue;
      }
      if (now() - T0 > RETRY_BUDGET_MS) {
        drop("time budget spent before its probes");
        continue;
      }
      try {
        const shownIn: Target = kind === "removed" ? "baseline" : "new";
        const pres = await presenceProbe(desc, nRectToPx(localProbeRectN({ box: null }, n), shownIn === "baseline" ? bMeta : nMeta), shownIn);
        if (!pres.visible) {
          drop(`the ${shownIn} crop at that region does not show the described element (verifier saw: "${pres.what.slice(0, 80)}")`);
          continue;
        }
      } catch (err) {
        drop(`presence probe unavailable (${String((err as Error).message).slice(0, 80)})`);
        continue;
      }
      const target: Target | null = kind === "removed" ? "new" : kind === "added" ? "baseline" : null;
      if (target) {
        try {
          const local = await probeOnRect(desc, nRectToPx(localProbeRectN({ box: null }, n), target === "baseline" ? bMeta : nMeta), target, false);
          let hit = local.visible;
          if (hit && !local.byConfirmer) {
            try {
              const c = await callConfirmerProbe(local.question, local.b64);
              if (c.claimed_element_visible !== true && !nearMatch(desc, c.what_is_there)) hit = false;
            } catch {
              // The confirmer is down: the hit stands and the claim is dropped.
            }
          }
          if (hit) {
            drop(`local ${target} probe found the element ${target === "baseline" ? "already in the baseline" : "still in the new version"}`);
            continue;
          }
          trail.push(`also reported (Region ${n}, ${kind}): shown at the region, and the local ${target} probe via ${local.via} does not see it there; no full-page sweep for secondary changes`);
        } catch (err) {
          drop(`existence probe unavailable (${String((err as Error).message).slice(0, 80)})`);
          continue;
        }
      } else trail.push(`also reported (Region ${n}, ${kind}): shown at the region in the new version (no absence probe applies to a changed element)`);
      kept.push({ n, desc });
    }
    if (kept.length > 0) {
      parsed.reason = `${String(parsed.reason || "").trim()} Also: ${kept.map((k) => k.desc.replace(/[\s.;]+$/, "")).join("; ")}.`;
      alsoRegionNos = kept.map((k) => k.n);
    }
  }

  // The notes: after a FAIL, a quick call says what changed in each region the verdict did not name, and what else changed inside a
  // large reported one; where it says nothing, the mechanical evidence speaks for the region. Never changes the verdict.
  let routineNotes: string[] = [];
  let redAreaNotes: string[] = [];
  if (parsed.status === "FAIL" && reasonSource !== "pixeldiff-fallback" && clustersForPrompt.length > 0) {
    const reported = new Set([validRegionNo(parsed), ...alsoRegionNos].filter(Boolean));
    const open: number[] = [];
    for (let n = 1; n <= clustersForPrompt.length; n++) if (!reported.has(n)) open.push(n);
    const bigReported = [...reported].filter((n) => reshuffleEvidence[n] || (clustersForPrompt[n - 1] as Box).height >= 150);
    const byRegion = new Map<number, string>();
    const redByRegion = new Map<number, string>();
    if ((open.length > 0 || bigReported.length > 0) && now() - T0 < PROBE_BUDGET_MS) {
      try {
        const all = [...open, ...bigReported].toSorted((a, b) => a - b);
        const question = `Return one entry for each of these regions: ${all.join(", ")}.`
          + (bigReported.length > 0 ? ` Region${bigReported.length > 1 ? "s" : ""} ${bigReported.join(", ")} hold${bigReported.length > 1 ? "" : "s"} the reported change: "${String(parsed.reason || "").slice(0, 300)}" — for ${bigReported.length > 1 ? "those" : "that region"}, describe only what else changed there besides it, or answer "nothing else".` : "")
          + (open.length > 0 ? ` For region${open.length > 1 ? "s" : ""} ${open.join(", ")}, describe what changed there.` : "");
        // ponytail: the earlier tester asked its judge's model without reasoning (DeepInfra, 65 s) for the notes; omniqa has no
        // role for that, so the prober, the same model family on the same host without reasoning, writes them within its own
        // deadline. A role of its own if they part.
        const r = await ask<{ notes: { region: number; description: string }[] }>("visualProber", { system: NOTES_PROMPT + g.text, parts: [question.trim(), ...comparison], schema: NOTES_SCHEMA, temperature: 0.1 });
        for (const rn of Array.isArray(r.notes) ? r.notes : []) {
          const n = Number(rn?.region);
          const full = String(rn?.description || "").replace(/\s+/g, " ").trim();
          if (!full) continue;
          if (open.includes(n) && !byRegion.has(n)) byRegion.set(n, clip(full));
          else if (bigReported.includes(n) && !redByRegion.has(n) && !/^nothing else\b/i.test(full)) redByRegion.set(n, clip(full));
        }
      } catch (err) {
        trail.push(`region notes unavailable (${String((err as Error).message).slice(0, 100)})`);
      }
    }
    for (const n of bigReported) if (!redByRegion.has(n) && reshuffleEvidence[n]) redByRegion.set(n, "The other cards or tiles in this area were reshuffled.");
    redAreaNotes = [...redByRegion.keys()].toSorted((a, b) => a - b).map((n) => redByRegion.get(n) as string).map((s) => (/[.!?…]$/.test(s) ? s : `${s}.`)).slice(0, 3);
    for (const n of open) {
      if (byRegion.has(n)) continue;
      if (reshuffleEvidence[n]) byRegion.set(n, "Cards or tiles here were reshuffled.");
      else if (realClusters[n - 1]?.insert) byRegion.set(n, "Rows here exist only in the new version.");
      else if (shiftProvenRegionNos.includes(n)) byRegion.set(n, "Content here only moved; it is otherwise unchanged.");
    }
    const seen = new Set<string>();
    for (const n of [...byRegion.keys()].toSorted((a, b) => a - b)) {
      const desc = byRegion.get(n) as string;
      const key = desc.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (!seen.has(key)) {
        seen.add(key);
        routineNotes.push(/[.!?…]$/.test(desc) ? desc : `${desc}.`);
      }
    }
    routineNotes = routineNotes.slice(0, 8);
  }

  // The report's row, as the tester's result step made it: where the failure picture draws, the reason, the fields shown under it.
  const finalRegionNo = validRegionNo(parsed);
  const seam = (n: number): { seam?: true } => (realClusters[n - 1]?.insert || realClusters[n - 1]?.del ? { seam: true } : {});
  const bx = normBox(parsed.box);
  const judged: Judged = {
    box: bx ? { top: bx.ymin, left: bx.xmin, width: Math.max(0, bx.xmax - bx.xmin), height: Math.max(0, bx.ymax - bx.ymin) } : { top: 0, left: 0, width: 0, height: 0 },
    ...(finalRegionNo ? { region: { ...(clustersForPrompt[finalRegionNo - 1] as Box), ...seam(finalRegionNo) } } : {}),
    ...(alsoRegionNos.length > 0 ? { also: alsoRegionNos.map((n) => ({ ...(clustersForPrompt[n - 1] as Box), ...seam(n) })) } : {}),
  };
  const status = parsed.status === "FAIL" && !parsed.reason && !parsed.box ? "SKIP" : parsed.status;
  const thought = String(parsed.thought_process || "").slice(0, 2000);
  return {
    status,
    reason: parsed.reason || "None",
    judged,
    ...(modelVersion ? { modelVersion } : {}),
    aiProvider,
    reasonSource,
    ...(thought ? { thought_process: thought.slice(0, 1500) } : {}),
    ...(trail.length > 0 ? { verification_trail: trail.join("\n").slice(0, 2400) } : {}),
    ...(routineNotes.length > 0 ? { routineNotes: routineNotes.map((s) => s.slice(0, 300)) } : {}),
    ...(redAreaNotes.length > 0 ? { redAreaNotes: redAreaNotes.map((s) => s.slice(0, 300)) } : {}),
    ...costed(),
  };
}
