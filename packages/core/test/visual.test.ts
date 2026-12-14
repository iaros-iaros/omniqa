import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseVisualPages, readVisualPages, VISUAL_PAGES_FILE, visualPagesText } from "../src/visual.ts";

test("the pages file: the sitemap with the language versions of / by default, every list optional", () => {
  assert.deepEqual(parseVisualPages(""), { sitemap: true, translations: ["/"], pages: [], exclude: [], mask: [], schedule: {} });
  assert.deepEqual(parseVisualPages("sitemap: false\npages:\n  - /\n  - /pricing\n  - https://shop.example.com/de/\nmask: ['.like-count']\n"), { sitemap: false, translations: ["/"], pages: [{ path: "/" }, { path: "/pricing" }, { path: "https://shop.example.com/de/" }], exclude: [], mask: [".like-count"], schedule: {} });
  assert.deepEqual(parseVisualPages("translations: []\nexclude: [/checkout]\n").exclude, ["/checkout"]);
  assert.deepEqual(parseVisualPages("pages:\n  - { path: /de/, lang: de }\n").pages, [{ path: "/de/", lang: "de" }]);
});

test("the pages file says what is wrong with it, by key", () => {
  assert.throws(() => parseVisualPages("sitemap: yes please"), /visual-pages\.yaml: sitemap must be true or false/);
  assert.throws(() => parseVisualPages("pages: /pricing"), /visual-pages\.yaml: pages must be a list of paths or urls, or of \{ path, lang \} for a language version/);
  assert.throws(() => parseVisualPages("pages: [{ path: /de/, lang: 1 }]"), /visual-pages\.yaml: pages must be a list/);
  assert.throws(() => parseVisualPages("pages: [pricing]"), /visual-pages\.yaml: pages: "pricing" is neither a path \(\/pricing\) nor a url/);
  assert.throws(() => parseVisualPages("mask: [1]"), /visual-pages\.yaml: mask must be a list of CSS selectors/);
  assert.throws(() => parseVisualPages("sitemap: false\n"), /visual-pages\.yaml: sitemap: false checks the pages listed under pages, and there are none/);
  assert.throws(() => parseVisualPages("- /\n"), /visual-pages\.yaml: a mapping of sitemap, translations, pages, devices, exclude, mask, schedule and timezone/);
  assert.throws(() => parseVisualPages("sitemap: [unclosed\n"), /visual-pages\.yaml: /);
});

test("the file init writes reads back as what it was asked", async () => {
  assert.deepEqual(parseVisualPages(visualPagesText({ sitemap: true })), { sitemap: true, translations: ["/"], pages: [], exclude: [], mask: [], schedule: {} });
  assert.deepEqual(parseVisualPages(visualPagesText({ sitemap: false })), { sitemap: false, translations: ["/"], pages: [{ path: "/" }], exclude: [], mask: [], schedule: {} });
  for (const sitemap of [true, false]) assert.ok(visualPagesText({ sitemap }).includes("\nschedule: {}         # when omniqa serve runs the visual tests: each project's times of day, as desktop: [10:30]\n"), "the line the To do points at");
  const dir = await mkdtemp(join(tmpdir(), "omniqa-visual-"));
  assert.equal(await readVisualPages(dir), undefined);
  await mkdir(join(dir, ".omniqa"), { recursive: true });
  await writeFile(join(dir, VISUAL_PAGES_FILE), "pages: [/about]\n");
  assert.deepEqual((await readVisualPages(dir))?.pages, [{ path: "/about" }]);
});

test("the schedule: each project's times of day, written HH:MM and in order; one time may stand without its list", () => {
  assert.deepEqual(parseVisualPages("schedule:\n  desktop: [10:30]\n  mobile: [\"9:05\", 20:00, 9:05]\n").schedule, { desktop: ["10:30"], mobile: ["09:05", "20:00"] });
  assert.deepEqual(parseVisualPages("schedule:\n  desktop: 10:30\n  phone: []\n").schedule, { desktop: ["10:30"], phone: [] });
  assert.deepEqual(parseVisualPages("schedule:\n").schedule, {});
  assert.throws(() => parseVisualPages("schedule: [10:30]\n"), /visual-pages\.yaml: schedule must map a project's name to its times of day, as desktop: \[10:30\]/);
  for (const time of ["25:00", "10:60", "1030", "10:3"]) assert.throws(() => parseVisualPages(`schedule:\n  desktop: [${time}]\n`), new RegExp(`visual-pages\\.yaml: schedule: desktop: "${time}" is no time of day: write it as 10:30`), time);
});

test("the schedule's time zone: the clock of its times on whichever machine runs them; a file without one keeps the machine's", () => {
  assert.equal(parseVisualPages("timezone: Europe/Berlin\n").timezone, "Europe/Berlin");
  assert.equal("timezone" in parseVisualPages("schedule: {}\n"), false, "a file of before reads as it did");
  for (const [zone, shown] of [["Mars/Base", "Mars/Base"], ["3", "3"], ["''", ""]]) assert.throws(() => parseVisualPages(`timezone: ${zone}\n`), new RegExp(`visual-pages\\.yaml: timezone: "${shown}" is no time zone: write it as Europe/Berlin`), zone);
  const text = visualPagesText({ sitemap: true, timezone: "America/New_York" });
  assert.ok(text.includes("\nschedule: {}         # when omniqa serve runs the visual tests: each project's times of day, as desktop: [10:30]\ntimezone: America/New_York # the clock of those times, on whichever machine runs them\n"), text);
  assert.ok(visualPagesText({ sitemap: false, timezone: "UTC" }).includes("\ntimezone: UTC        # the clock of those times"), "aligned with the lines above where it fits");
  assert.equal(parseVisualPages(text).timezone, "America/New_York");
  assert.ok(!visualPagesText({ sitemap: true }).includes("timezone"));
});

test("devices names the projects the pages are captured on: a file without the line names none, a list of none is refused, and the file OmniQA writes says them", () => {
  assert.equal(parseVisualPages("").devices, undefined, "no line: every web project");
  assert.deepEqual(parseVisualPages("devices: [mobile]\n").devices, ["mobile"]);
  assert.deepEqual(parseVisualPages("devices: [desktop, mobile, desktop]\n").devices, ["desktop", "mobile"]);
  assert.throws(() => parseVisualPages("devices: mobile\n"), /visual-pages\.yaml: devices must be a list of the names of omniqa\.config\.ts's projects, as devices: \[desktop, mobile\]/);
  assert.throws(() => parseVisualPages("devices: []\n"), /visual-pages\.yaml: devices names no project, so no page would be captured: name one, as devices: \[desktop\], or remove the line for every web project/);
  for (const sitemap of [true, false]) {
    const text = visualPagesText({ sitemap, devices: ["desktop", "mobile"] });
    assert.ok(text.includes("\ndevices: [desktop, mobile] # the projects of omniqa.config.ts the pages are captured on\n"), text);
    assert.deepEqual(parseVisualPages(text).devices, ["desktop", "mobile"]);
    assert.ok(!visualPagesText({ sitemap }).includes("devices:"), "no device given: no line");
  }
  assert.ok(visualPagesText({ sitemap: true, devices: ["mobile"] }).includes("\ndevices: [mobile]    # the projects of omniqa.config.ts the pages are captured on\n"));
});
