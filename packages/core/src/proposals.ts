/**
 * The proposed tests of a pull request's description: the section a sync writes above its report, the choice a person
 * makes in it (task-list boxes) and the outcome `omniqa write --selected` puts in its place. Pure text in, text out.
 */

export interface Proposal {
  id: string;
  title: string;
  /** The environment's name when the case changes data on a production tier. */
  changesData?: string;
}

export interface ProposalsSection {
  cases: Proposal[];
  /** The titles over the limit: named, not planned. */
  leftOut: string[];
  request: "pull request" | "merge request";
  /** How the choice is sent: the last box (GitHub starts a job on the edit) or a manual job (GitLab). Absent when no job reads the boxes. */
  submit?: "box" | "job";
  /** The environment the chosen cases are written on; only with `submit`. */
  env?: string;
  /** Without `submit`: what to do instead, as one sentence. */
  instead?: string;
}

export interface ParsedProposals {
  env?: string;
  /** The outcome took the choice's place: nothing is left to write. */
  done: boolean;
  ticked: string[];
  unticked: string[];
  /** The last box: ticked or not; absent when the section has none. */
  submit?: boolean;
}

/** What became of a proposed case: written; left as test.fixme for a human; not written and still planned; not written because it is no planned case any more (`unchanged`); declined. */
export type ProposalOutcome = { id: string } & ({ outcome: "written"; file: string; environment: string } | { outcome: "needs-human" | "not-written" | "unchanged"; reason: string } | { outcome: "declined" });

/** The text of the last box; the GitHub job's condition matches `- [x] ` and this as a string. */
export const SUBMIT_TEXT = "**Write the selected tests**";
/** The name of the manual job on GitLab. */
export const WRITE_JOB = "omniqa write selected";

const OPEN = /<!-- omniqa:proposals(?: (done)| env=([^\s>]+))? -->/;
const CLOSE = "<!-- /omniqa:proposals -->";
const HEADING = "## Proposed tests";
const LEAD = "This change added functionality no test covers.";
const CASE_LINE = /^- \[( |x|X)\] `([^`]+)`/;
const SUBMIT_LINE = /^- \[( |x|X)\] \*\*Write the selected tests\*\*\s*$/;
/** A case's line, with a box or without one. */
const ANY_CASE = /^- (?:\[[ xX]\] )?`([^`]+)`/;
const LEFT_OUT = "Left out, over the limit of ten:";

const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, " ").trim();
const caseText = (c: Proposal): string => `\`${c.id}\` ${oneLine(c.title)}${c.changesData === undefined ? "" : ` (changes data on ${c.changesData})`}`;

/** The section as a sync writes it at the head of the description: the choice where a job reads it, else the cases and what to do instead. */
export function renderProposals(s: ProposalsSection): string {
  const after = `the chosen tests are written into this ${s.request}, the others are declined and not proposed again.`;
  const lead =
    s.submit === "box" ? `${LEAD} Untick what you do not want, then tick the last box: ${after}`
    : s.submit === "job" ? `${LEAD} Untick what you do not want, then run the manual job **${WRITE_JOB}** of this ${s.request}'s pipeline: ${after}`
    : `${LEAD}${s.instead === undefined ? "" : ` ${s.instead}`}`;
  return [
    `<!-- omniqa:proposals${s.submit !== undefined && s.env !== undefined ? ` env=${s.env}` : ""} -->`,
    HEADING,
    "",
    lead,
    "",
    // a box nothing reads is a false promise: without a submit the cases are a plain list
    ...s.cases.map((c) => (s.submit === undefined ? `- ${caseText(c)}` : `- [x] ${caseText(c)}`)),
    ...(s.submit === "box" ? [`- [ ] ${SUBMIT_TEXT}`] : []),
    ...(s.leftOut.length === 0 ? [] : ["", LEFT_OUT, ...s.leftOut.map((t) => `- ${oneLine(t)}`)]),
    CLOSE,
  ].join("\n");
}

/** Where the section starts and ends in a description, markers included. */
function span(body: string): { from: number; to: number; open: RegExpExecArray } | undefined {
  const open = OPEN.exec(body);
  if (open === null) return undefined;
  const close = body.indexOf(CLOSE, open.index);
  return close < 0 ? undefined : { from: open.index, to: close + CLOSE.length, open };
}

/** The choice as the description holds it now; undefined when it has no section. Lines outside the markers are not read. */
export function parseProposals(body: string): ParsedProposals | undefined {
  const at = span(body);
  if (at === undefined) return undefined;
  const parsed: ParsedProposals = { done: at.open[1] === "done", ticked: [], unticked: [] };
  if (at.open[2] !== undefined) parsed.env = at.open[2];
  // a description edited in the browser comes back with \r\n
  for (const line of body.slice(at.from, at.to).split(/\r?\n/)) {
    const submit = SUBMIT_LINE.exec(line);
    if (submit !== null) {
      parsed.submit = submit[1] !== " ";
      continue;
    }
    const c = CASE_LINE.exec(line);
    if (c !== null) (c[1] === " " ? parsed.unticked : parsed.ticked).push(c[2] as string);
  }
  return parsed;
}

/**
 * The proposals of a description that a later sync adds to (one pull request collects every sync of a branch): its sections
 * as they stand, with `fresh` in them. A choice still open takes the new cases under its own, ticks and notes kept; one already
 * made stays as its outcome, and a new section comes before it, since the first section is the one that is read. A list
 * without boxes is a section of its own (its sentence names the command that writes its own cases), under a choice that is open.
 */
export function carriedProposals(earlier: string, fresh?: ProposalsSection): string {
  const sections = earlier.match(new RegExp(`${OPEN.source}[^]*?${CLOSE}`, "g")) ?? [];
  if (fresh === undefined || (fresh.cases.length === 0 && fresh.leftOut.length === 0)) return sections.join("\n\n");
  // A choice somebody is making: boxes, in a section that is not its outcome yet. It takes more boxed cases, and it stays
  // first whatever comes: a list without boxes goes under it.
  const at = sections.findIndex((text) => OPEN.exec(text)?.[1] !== "done" && text.split(/\r?\n/).some((line) => CASE_LINE.test(line) || SUBMIT_LINE.test(line)));
  if (at < 0) return [renderProposals(fresh), ...sections].join("\n\n");
  const lines = (sections[at] as string).split(/\r?\n/);
  if (fresh.submit === undefined) return [...sections.slice(0, at), lines.join("\n"), renderProposals(fresh), ...sections.slice(at + 1)].join("\n\n");
  const have = new Set(lines.flatMap((line) => ANY_CASE.exec(line)?.[1] ?? []));
  const cases = renderProposals({ ...fresh, cases: fresh.cases.filter((c) => !have.has(c.id)) }).split("\n").filter((line) => ANY_CASE.test(line));
  const left = fresh.leftOut.map((title) => `- ${oneLine(title)}`);
  // What was left out goes to the section's end, under its heading; the cases go under the last case there is.
  if (left.length > 0) lines.splice(lines.length - 1, 0, ...(lines.includes(LEFT_OUT) ? [] : ["", LEFT_OUT]), ...left);
  const last = lines.findLastIndex((line) => ANY_CASE.test(line));
  const [box, list] = [lines.findIndex((line) => SUBMIT_LINE.test(line)), lines.indexOf(LEFT_OUT) - 1];
  lines.splice(last >= 0 ? last + 1 : box >= 0 ? box : list >= 0 ? list : lines.length - 1, 0, ...cases);
  sections[at] = lines.join("\n");
  return sections.join("\n\n");
}

const REASON_MAX = 300;
const reason = (text: string): string => {
  const line = oneLine(text) || "no reason given";
  return line.length <= REASON_MAX ? line : `${line.slice(0, REASON_MAX)}…`;
};

/** The description with the choice replaced by what became of each case; everything outside the section stays byte for byte, and a description without a section is returned as it is. */
export function renderOutcome(body: string, outcomes: ProposalOutcome[]): string {
  const at = span(body);
  if (at === undefined) return body;
  const line = (o: ProposalOutcome): string => {
    if (o.outcome === "written") return `- \`${o.id}\` written: ${o.file}, passed on ${o.environment}`;
    if (o.outcome === "needs-human") return `- \`${o.id}\` needs a human: ${reason(o.reason)}`;
    if (o.outcome === "not-written") return `- \`${o.id}\` not written: ${reason(o.reason)}; it stays planned (omniqa write --case ${o.id})`;
    if (o.outcome === "unchanged") return `- \`${o.id}\` not written: ${reason(o.reason)}`;
    return `- \`${o.id}\` declined`;
  };
  return `${body.slice(0, at.from)}${["<!-- omniqa:proposals done -->", HEADING, "", ...outcomes.map(line), CLOSE].join("\n")}${body.slice(at.to)}`;
}
