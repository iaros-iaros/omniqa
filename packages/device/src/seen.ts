import { matchesAround, type Seen } from "@omniqa/core";

/** A row of a screen as a user sees it: what it is (agent-device's kind) and what it reads (of a field its placeholder, since a filled field reads as its text). */
export interface Row {
  role: string;
  name: string;
}

/** The same words, capitals aside and around the gap an account's value left in a recording; none on both sides is the same too. */
const reads = (recorded: string, now: string): boolean => matchesAround(recorded.toLowerCase(), now.toLowerCase());

/** A row as a description keeps it, `kind name`. */
const kept = (row: Row): string => `${row.role} ${row.name}`;

/**
 * For each row, the nearest row before it and after it whose words stand once on the screen (-1 where there is none): the rows
 * that say where one stands. Words that repeat (the price under every title, the Remove of every row) stand beside many rows.
 */
function lone(rows: Row[]): { before: number[]; after: number[] } {
  const times = new Map<string, number>();
  for (const row of rows) times.set(kept(row), (times.get(kept(row)) ?? 0) + 1);
  const once = rows.map((row) => row.name !== "" && times.get(kept(row)) === 1);
  const [before, after] = [Array<number>(rows.length).fill(-1), Array<number>(rows.length).fill(-1)];
  for (let i = 0, last = -1; i < rows.length; i++) [before[i], last] = [last, once[i] ? i : last];
  for (let i = rows.length - 1, next = -1; i >= 0; i--) [after[i], next] = [next, once[i] ? i : next];
  return { before, after };
}

/** A kept row with its name quoted, for a miss. */
const quoted = (row: string): string => `${row.slice(0, row.indexOf(" "))} ${JSON.stringify(row.slice(row.indexOf(" ") + 1))}`;

/**
 * What a recording keeps of row `i` of a screen: its kind, its words, and the row before it and the row after it whose words
 * stand once on the screen (`after`, `before`, each as `kind name`). Where others of its kind read the same (or have no words
 * either), also which of them it is: its number among them, its number among those of them between the same two rows (`near` of
 * `nearOf`), and, where it is alone between its two, their words (`beside`), which is how a reader of the recording is told
 * it. No accessibility identifier and no path of the tree: both are the app's markup, which changes under a screen that looks
 * the same.
 * ponytail: no heading, no part of the screen and no item of a list are kept, since a native screen comes as one run of rows
 * and the rows beside one say where it stands. So one of several that read the same (the Remove of each row) is found while
 * both rows beside it read as they did, and a list that changed around it costs a new plan; the block of the tree that holds
 * it alone, as the web engine keeps an item of a list, once a native suite needs that. A step that names a place ("the first
 * contact") is kept by the words of the row it was done on.
 */
export function describeRow(rows: Row[], i: number): Seen {
  const row = rows[i] as Row;
  const { before, after } = lone(rows);
  const at = (k: number): string => (k === -1 ? "" : kept(rows[k] as Row));
  const [a, b] = [before[i] as number, after[i] as number];
  const seen: Seen = { role: row.role, name: row.name, after: at(a), before: at(b) };
  const alike = rows.flatMap((r, k) => (r.role === row.role && reads(row.name, r.name) ? [k] : []));
  if (alike.length === 1) return seen;
  const between = alike.filter((k) => before[k] === a && after[k] === b);
  seen.twin = { nth: alike.indexOf(i) + 1, of: alike.length, near: between.indexOf(i) + 1, nearOf: between.length, shows: "words", alike: alike.length };
  // How many rows stand between the words and it: 0 and up where the words come first, -1 and down where it does.
  const beside = [...(a === -1 ? [] : [{ words: (rows[a] as Row).name, apart: i - a - 1 }]), ...(b === -1 ? [] : [{ words: (rows[b] as Row).name, apart: i - b }])];
  if (between.length === 1 && beside.length > 0) seen.twin.beside = beside;
  return seen;
}

/**
 * The one row a description means on the screen as it is (`at`), or `why` there is none. Nothing is scored and no nearest match
 * is taken: each rule finds exactly one row or refuses.
 * 1. Its kind and its words, where one row has them and one had them when recorded.
 * 2. Where several have them, or one of several is left: the one between the same two rows whose words stand once on the
 *    screen. One of the two is not enough: with its own row gone, the next row's control stands beside the row that is left.
 * 3. Where several stand between those two: its number among them, while they are as many as they were.
 */
export function findRow(rows: Row[], seen: Seen): { at: number } | { why: string } {
  const alike = rows.flatMap((r, k) => (r.role === seen.role && reads(seen.name, r.name) ? [k] : []));
  if (alike.length === 0) return { why: seen.name === "" ? `no ${seen.role} without words` : `no ${seen.role} reads ${JSON.stringify(seen.name)}` };
  if (alike.length === 1 && seen.twin === undefined) return { at: alike[0] as number };
  const { before, after } = lone(rows);
  const at = (k: number): string => (k === -1 ? "" : kept(rows[k] as Row));
  const [a, b] = [seen.after ?? "", seen.before ?? ""];
  const between = alike.filter((k) => reads(a, at(before[k] as number)) && reads(b, at(after[k] as number)));
  const were = seen.twin?.nearOf ?? 1;
  const found = between.length === were ? between[were === 1 ? 0 : (seen.twin?.near ?? 1) - 1] : undefined;
  if (found !== undefined) return { at: found };
  const many = seen.name === "" ? `${alike.length} ${seen.role} row${alike.length === 1 ? "" : "s"} without words` : `${alike.length} read${alike.length === 1 ? "s" : ""} ${JSON.stringify(seen.name)}`;
  const where = `between ${a === "" ? "the top of the screen" : quoted(a)} and ${b === "" ? "the end of the screen" : quoted(b)}`;
  return { why: `${many}, ${seen.twin?.of ?? "one"} when recorded, and ${between.length === 0 ? "none stands" : between.length === 1 ? "one stands" : `${between.length} stand`} ${where}${between.length === 0 ? " as it did" : `, ${were === 1 ? "one" : were} when recorded`}` };
}
