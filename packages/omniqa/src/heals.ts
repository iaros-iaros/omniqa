/**
 * A heal in a person's words: the step and the reviewer's reason out of a heal line (`stepOf`), a text as a description
 * takes it (`md`), and the description of a request that carries what a run healed (`healRequest`).
 */

export const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, " ").trim();
/**
 * What a page, a model or a title said, as Markdown shows it: on one line, a tag in it stays text, and an at sign before
 * a name calls no one. GitHub and GitLab read `@auth` in a description as a mention and notify the user or the group of
 * that name; a zero-width space after the sign keeps it text. An address is left as it is.
 */
export const md = (text: string): string => oneLine(text).replace(/</g, "&lt;").replace(/(^|[^\w.])@(?=\w)/g, "$1@&#8203;");

/** `step 2 ("click Checkout") on desktop` in a heal line or an error: the step's number, its words and what the line says after them. */
export function stepOf(line: string): { n: string; words: string; says: string } | undefined {
  const m = /step (\d+) \(("(?:[^"\\]|\\.)*")\)(?: on (?:(?! after |[:(]).)+)?(?: after [^(:]+)?[:\s]*(.*)$/.exec(oneLine(line));
  if (m === null) return undefined;
  let words: string;
  try {
    words = JSON.parse(m[2] as string) as string;
  } catch {
    return undefined;
  }
  const says = m[3] as string;
  return { n: m[1] as string, words, says: /^\(test rot: (.*)\)$/.exec(says)?.[1] ?? says };
}

/** A test that healed: its title, and each healed step by its number, its words in the test and the reviewer's reason, on the device it ran on. */
export interface HealedTest {
  title: string;
  steps: { n: string; words: string; why: string; project?: string }[];
}

/** A reason is shown whole up to this many characters. */
const BRIEF = 160;
/** A reason as a description shows it: cut at a word where it is long. The whole of it is in the commit's message. */
const brief = (why: string): string => (oneLine(why).length <= BRIEF ? oneLine(why) : `${oneLine(why).slice(0, BRIEF).replace(/ [^ ]*$/, "").replace(/[,;:.]+$/, "")}…`);
/** A text in a cell of a table: a bar in it would end the cell. */
const cell = (text: string): string => md(text).replace(/\|/g, "\\|");

/**
 * The description of a request that carries what a run healed: a headline, what merging does, and a table that says
 * what was healed and why, a row for each healed step. A test is named on its first row, with its group where the run
 * was one group's (`group`, a link to its job in CI); a step names its device where the heals are on more than one. No
 * line of the replay and no action as it was and as it is: the request's changed files show them (`tab`, as the host
 * calls them), and the commit's message keeps the run's own lines. A group is written as code, since `@auth` as text
 * is a mention.
 * `add` is the description a later job of the same run makes of the one that is there: its rows under the table's last
 * row, and the whole of its own where a person took the table out.
 */
export function healRequest(tests: HealedTest[], o: { group?: string; job?: string; tab: string }): { body: string; add: (earlier: string) => string } {
  const devices = new Set(tests.flatMap((t) => t.steps.map((s) => s.project))).size > 1;
  const code = o.group === undefined ? undefined : `\`${o.group.replace(/\|/g, "\\|")}\``;
  const group = code === undefined ? [] : [o.job === undefined ? code : `[${code}](${o.job})`];
  const rows = tests.flatMap((t) =>
    t.steps.map((s, i) => `| ${[...(i === 0 ? [...group, cell(t.title)] : [...group.map(() => ""), ""]), `**${s.n}** · ${cell(s.words)}${devices && s.project !== undefined ? ` · ${cell(s.project)}` : ""}`, cell(brief(s.why))].join(" | ")} |`),
  );
  const columns = [...(code === undefined ? [] : ["Group"]), "Test", "Healed step", "Why"];
  const body = [
    "## Healed: the product works, the tests were updated",
    "",
    `Each test below passed again with its updated step. Merging keeps the updated steps and the refreshed coverage; **${o.tab}** shows each step as it was and as it is.`,
    "",
    `| ${columns.join(" | ")} |`,
    `|${columns.map(() => "---").join("|")}|`,
    ...rows,
    "",
  ].join("\n");
  return {
    body,
    add(earlier) {
      const lines = earlier.split("\n");
      const last = lines.findLastIndex((line) => line.startsWith("|"));
      return last === -1 ? `${earlier}\n\n${body}` : [...lines.slice(0, last + 1), ...rows, ...lines.slice(last + 1)].join("\n");
    },
  };
}
