import { stdout } from "node:process";
import { styleText } from "node:util";

/**
 * How a command lays out what it prints at a terminal: questions as blocks, facts as columns, a few colours. Every function returns
 * plain lines, so a pipe, a log and a test read the same words. The colours are styleText's: off on a pipe, under NO_COLOR and
 * where the terminal has none.
 */

/** The widest a line is laid out: the terminal's width, 100 at most (a longer line is hard to read) and 60 at least; 100 where there is no terminal. */
export const width = (columns: number | undefined = stdout.columns): number => Math.max(60, Math.min(columns || 100, 100));

type Format = Parameters<typeof styleText>[0];
const paint = (format: Format) => (text: string): string => (text === "" ? "" : styleText(format, text, { stream: stdout }));
/** A title, a name. */
export const bold = paint("bold");
/** What explains: a help line, a default, a setting's name. */
export const dim = paint("dim");
/** What is typed or chosen: a choice's key, the prompt's mark, a file's path. */
export const key = paint("cyan");
export const good = paint("green");
/** What is left for the user to do, and an answer that was not taken. */
export const todo = paint("yellow");
export const bad = paint("red");

/** The words of `text` in lines of `max` characters at most; a word longer than that keeps its line. */
export function wrap(text: string, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter((w) => w !== "")) {
    if (line !== "" && line.length + 1 + word.length > max) {
      lines.push(line);
      line = word;
    } else line = line === "" ? word : `${line} ${word}`;
  }
  if (line !== "") lines.push(line);
  return lines;
}

export const rule = (w = width()): string => dim("─".repeat(w));

/** A part of a command's output: a blank line, `2/7  Environments  where the product runs`, a rule. */
export function section(title: string, o: { step?: string; note?: string; width?: number } = {}): string[] {
  return ["", [o.step === undefined ? "" : key(o.step), bold(title), o.note === undefined ? "" : dim(o.note)].filter((p) => p !== "").join("  "), rule(o.width)];
}

export interface Choice {
  /** What is typed: `1`, `y`, `production`. */
  key: string;
  /** The choice's name beside its key (`off`), where the key is a number. */
  name?: string;
  /** What the choice does. */
  text?: string;
}

export interface Question {
  title: string;
  /** The key of a file the answer is written under (`mutations`), where it helps to know it. */
  setting?: string;
  help?: string;
  choices?: Choice[];
}

/** A question as a block: its title, what the answer is for, the choices in columns, each text wrapped under itself. */
export function questionLines(q: Question, w = width()): string[] {
  const lines = [`  ${bold(q.title)}${q.setting === undefined ? "" : `  ${dim(q.setting)}`}`, ...wrap(q.help ?? "", w - 2).map((l) => `  ${dim(l)}`)];
  const choices = q.choices ?? [];
  const keyW = Math.max(0, ...choices.map((c) => c.key.length));
  const nameW = Math.max(0, ...choices.map((c) => (c.name ?? "").length));
  const indent = 4 + keyW + 2 + (nameW === 0 ? 0 : nameW + 2);
  for (const c of choices) {
    const [first = "", ...more] = wrap(c.text ?? "", w - indent);
    lines.push(`    ${key(c.key.padEnd(keyW))}  ${nameW === 0 ? "" : `${bold((c.name ?? "").padEnd(nameW))}  `}${first}`.trimEnd(), ...more.map((l) => `${" ".repeat(indent)}${l}`));
  }
  return lines;
}

/** The line an answer is typed on: `  › [default] `; no brackets where Enter gives nothing. */
export const promptLine = (def = "", indent = "  "): string => `${indent}${key("›")} ${def === "" ? "" : `${dim(`[${def}]`)} `}`;

/** Something to know before going on (an answer that was not taken, a kind that was left off), wrapped under its mark. */
export const noteLines = (text: string, w = width()): string[] => wrap(text, w - 4).map((line, i) => (i === 0 ? `  ${todo("!")} ${line}` : `    ${line}`));

/**
 * Rows in columns as wide as their widest cell, two spaces apart; the last column wraps under itself. `paint` colours a column
 * by its place, after the padding, so colours never move a column.
 */
export function table(rows: string[][], o: { indent?: number; paint?: (((text: string) => string) | undefined)[]; width?: number } = {}): string[] {
  const indent = o.indent ?? 4;
  const columns = Math.max(0, ...rows.map((r) => r.length));
  if (columns === 0) return [];
  const widths = Array.from({ length: columns - 1 }, (_, i) => Math.max(0, ...rows.map((r) => (r[i] ?? "").length)));
  const lastAt = indent + widths.reduce((sum, cell) => sum + cell + 2, 0);
  const room = Math.max(20, (o.width ?? width()) - lastAt);
  const colour = (i: number, text: string) => (o.paint?.[i] ?? ((t: string) => t))(text);
  const lines: string[] = [];
  for (const row of rows) {
    const head = widths.map((cell, i) => `${colour(i, (row[i] ?? "").padEnd(cell))}  `).join("");
    const [first = "", ...more] = wrap(row[columns - 1] ?? "", room);
    lines.push(`${" ".repeat(indent)}${head}${colour(columns - 1, first)}`.trimEnd(), ...more.map((l) => `${" ".repeat(lastAt)}${colour(columns - 1, l)}`));
  }
  return lines;
}
