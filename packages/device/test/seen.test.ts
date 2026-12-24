import { test } from "node:test";
import assert from "node:assert/strict";
import type { Seen } from "@omniqa/core";
import { describeRow, findRow, type Row } from "../src/seen.ts";

const row = (role: string, name = ""): Row => ({ role, name });
/** Two contacts, each with its own Edit, then two switches without words. */
const TEAM = [row("cell", "John Appleseed"), row("button", "Edit"), row("cell", "Kate Bell"), row("button", "Edit"), row("switch"), row("switch")];
/** A cart of rows that come flat: a title, a price that every row has, a Remove. */
const cart = (...titles: string[]): Row[] => titles.flatMap((title) => [row("text", title), row("text", "$10"), row("button", "Remove")]);
const found = (rows: Row[], seen: Seen): number | string => {
  const answer = findRow(rows, seen);
  return "at" in answer ? answer.at : answer.why;
};

test("a row is kept by its kind, its words and the rows beside it whose words stand once on the screen; one of several that read the same also by which of them it is", () => {
  assert.deepEqual(describeRow(TEAM, 0), { role: "cell", name: "John Appleseed", after: "", before: "cell Kate Bell" });
  // The Edit of Kate Bell: alone between its two rows, so their words tell it.
  assert.deepEqual(describeRow(TEAM, 3), { role: "button", name: "Edit", after: "cell Kate Bell", before: "", twin: { nth: 2, of: 2, near: 1, nearOf: 1, shows: "words", alike: 2, beside: [{ words: "Kate Bell", apart: 0 }] } });
  // Two switches without words between the same rows: the second of the two.
  assert.deepEqual(describeRow(TEAM, 5), { role: "switch", name: "", after: "cell Kate Bell", before: "", twin: { nth: 2, of: 2, near: 2, nearOf: 2, shows: "words", alike: 2 } });
  // A price every row has stands beside every Remove: the title before it and the next title say where this one stands.
  assert.deepEqual(describeRow(cart("Lamp", "Chair", "Desk"), 5), { role: "button", name: "Remove", after: "text Chair", before: "text Desk", twin: { nth: 2, of: 3, near: 1, nearOf: 1, shows: "words", alike: 3, beside: [{ words: "Chair", apart: 1 }, { words: "Desk", apart: -1 }] } });
});

test("every row of a screen is found again by what was kept of it on that screen", () => {
  for (const rows of [TEAM, cart("Lamp", "Chair", "Desk"), cart("Lamp", "Lamp", "Desk"), [row("button", "Edit"), row("button", "Edit"), row("button", "Edit")], [row("switch"), row("switch")], [row("button", "A"), row("text-field"), row("text-field"), row("button", "A")]]) {
    rows.forEach((_, i) => assert.equal(found(rows, describeRow(rows, i)), i, JSON.stringify([rows, i])));
  }
});

test("a row alone in its words is found wherever it stands, capitals aside and around a recording's gap", () => {
  const moved = [row("button", "New"), ...TEAM.slice(2, 4), ...TEAM.slice(0, 2), ...TEAM.slice(4)];
  assert.equal(found(moved, describeRow(TEAM, 0)), 3, "its words alone, whatever stands beside it now");
  assert.equal(found(TEAM, { role: "cell", name: "john appleseed" }), 0);
  assert.equal(found(TEAM, { role: "cell", name: "Kate [redacted]" }), 2);
  assert.equal(found(TEAM, { role: "cell", name: "Ada Lovelace" }), 'no cell reads "Ada Lovelace"');
  assert.equal(found(TEAM, { role: "link", name: "Edit" }), 'no link reads "Edit"');
  assert.equal(found(TEAM.slice(0, 4), describeRow(TEAM, 5)), "no switch without words");
});

test("one of several that read the same is the one between the same two rows, and with a row beside it gone or moved the lookup refuses: it never takes the next row's control", () => {
  const was = cart("Lamp", "Chair", "Desk");
  const chairs = describeRow(was, 5);
  assert.equal(found(cart("Rug", "Lamp", "Chair", "Desk"), chairs), 8, "a new first row: still the Remove between Chair and Desk");
  assert.equal(found(cart("Lamp", "Chair", "Desk", "Rug"), chairs), 5, "a new last row");
  // Chair is gone: the Remove before Desk is Lamp's now.
  assert.equal(found(cart("Lamp", "Desk"), chairs), '2 read "Remove", 3 when recorded, and none stands between text "Chair" and text "Desk" as it did');
  // The rows in another order: the Remove after Chair stands before Lamp.
  assert.equal(found(cart("Chair", "Lamp", "Desk"), chairs), '3 read "Remove", 3 when recorded, and none stands between text "Chair" and text "Desk" as it did');
  // The last one stood before the end of the screen, and a row came after it.
  assert.equal(found(cart("Lamp", "Chair", "Desk", "Rug"), describeRow(was, 8)), '4 read "Remove", 3 when recorded, and none stands between text "Desk" and the end of the screen as it did');
  // Recorded alone, and two read it now: the one between the same rows; with nothing kept of where it stood, none.
  const lone = describeRow([row("cell", "John Appleseed"), row("button", "Edit"), row("button", "Done")], 1);
  assert.equal(found([...TEAM.slice(0, 2), row("button", "Done"), ...TEAM.slice(2)], lone), 1);
  assert.equal(found(TEAM, { role: "button", name: "Edit" }), '2 read "Edit", one when recorded, and none stands between the top of the screen and the end of the screen as it did');
});

test("several between the same two rows: its number among them while they are as many", () => {
  const second = describeRow(TEAM, 5);
  assert.equal(found([row("button", "New"), ...TEAM], second), 6);
  assert.equal(found([...TEAM, row("switch")], second), '3 switch rows without words, 2 when recorded, and 3 stand between cell "Kate Bell" and the end of the screen, 2 when recorded');
  assert.equal(found(TEAM.slice(0, 5), second), '1 switch row without words, 2 when recorded, and one stands between cell "Kate Bell" and the end of the screen, 2 when recorded');
  // Two rows of one title: their Removes stand between the same rows, the first and the second of two.
  const twice = cart("Lamp", "Lamp", "Desk");
  assert.deepEqual([describeRow(twice, 2).twin?.near, describeRow(twice, 5).twin?.near, describeRow(twice, 5).twin?.nearOf], [1, 2, 2]);
  assert.equal(found(cart("Lamp", "Lamp", "Lamp", "Desk"), describeRow(twice, 5)), '4 read "Remove", 3 when recorded, and 3 stand between the top of the screen and text "Desk", 2 when recorded');
});
