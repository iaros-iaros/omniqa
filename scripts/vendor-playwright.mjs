#!/usr/bin/env node
// Regenerates the Playwright code OmniQA vendors from a checkout of microsoft/playwright at TAG:
//   git clone --depth 1 --branch v1.64.1 --filter=blob:none --sparse https://github.com/microsoft/playwright /tmp/pw
//   git -C /tmp/pw sparse-checkout set packages/injected/src packages/isomorphic packages/playwright-core/src/server
//   node scripts/vendor-playwright.mjs /tmp/pw
// Every file keeps Playwright's license header and gets a line naming its origin and OmniQA's changes. The in-page files
// (packages/browser/src/injected/*.js) lose their types (node:module's stripTypeScriptTypes) and their import statements,
// because injected.ts concatenates them into one IIFE; they keep `export` so tsc treats them as modules, and the IIFE drops it.
// The one script here that runs on Node (26.6 or later): stripTypeScriptTypes blanks the types and leaves every other byte
// where it was, and Bun has no such function.
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";

const TAG = "v1.64.1";
const checkout = process.argv[2];
if (checkout === undefined) {
  console.error(`usage: node scripts/vendor-playwright.mjs <playwright checkout at ${TAG}>`);
  process.exit(2);
}
const out = (rel) => resolve(import.meta.dirname, "..", "packages", "browser", "src", rel);

function source(from) {
  const text = readFileSync(resolve(checkout, from), "utf8");
  const end = text.indexOf("*/") + 2;
  return { header: text.slice(0, end), body: text.slice(end).replace(/^\s*\n/, "") };
}
function emit(rel, from, changes, body, header) {
  writeFileSync(out(rel), `${header}\n// Vendored from microsoft/playwright ${TAG}, ${from} (Apache-2.0, header above). ${changes}\n\n${body}`);
}
/** Types gone, import statements gone, `export` kept. */
function injected(body) {
  return stripTypeScriptTypes(body, { mode: "strip" })
    .replace(/^import [^;]*;[ \t]*$/gm, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n");
}
function at(body, marker) {
  const i = body.indexOf(marker);
  if (i < 0) throw new Error(`marker not found: ${marker} (did Playwright rename it?)`);
  return i;
}
const between = (body, from, to) => body.slice(at(body, from), at(body, to));

const INJECTED = [
  ["packages/isomorphic/stringUtils.ts", "injected/stringUtils.js", "Only cacheNormalizedWhitespaces and normalizeWhiteSpace are kept.", (b) => between(b, "let normalizedWhitespaceCache", "export function normalizeEscapedRegexQuotes")],
  ["packages/injected/src/domUtils.ts", "injected/domUtils.js", "Unchanged.", (b) => b],
  ["packages/injected/src/roleUtils.ts", "injected/roleUtils.js", "`css` is OmniQA's cssContent.js instead of @isomorphic/cssTokenizer; the module-level cachesCounter is ariaCachesCounter (domUtils has one of the same name in the bundle). Otherwise unchanged.", (b) => b.replace(/\bcachesCounter\b/g, "ariaCachesCounter")],
  ["packages/injected/src/selectorUtils.ts", "injected/selectorUtils.js", "Unchanged.", (b) => b],
  ["packages/injected/src/roleSelectorEngine.ts", "injected/roleSelectorEngine.js", "createRoleEngine (Playwright's selector syntax) is dropped; queryRole and its validation helpers stay.", (b) => b.slice(0, at(b, "export function createRoleEngine"))],
];
for (const [from, rel, changes, cut] of INJECTED) {
  const { header, body } = source(from);
  emit(rel, from, changes, injected(cut(body)), header);
}
const VERBATIM = [
  ["packages/playwright-core/src/server/chromium/chromiumSwitches.ts", "vendor/chromiumSwitches.ts"],
  ["packages/playwright-core/src/server/usKeyboardLayout.ts", "vendor/usKeyboardLayout.ts"],
  ["packages/playwright-core/src/server/macEditingCommands.ts", "vendor/macEditingCommands.ts"],
  // The Firefox driver (bidi/): Puppeteer's WebDriver key values and its Firefox profile prefs, as Playwright carries them.
  ["packages/playwright-core/src/server/bidi/third_party/bidiKeyboard.ts", "vendor/bidiKeyboard.ts"],
  ["packages/playwright-core/src/server/bidi/third_party/firefoxPrefs.ts", "vendor/firefoxPrefs.ts"],
];
for (const [from, rel] of VERBATIM) {
  const { header, body } = source(from);
  emit(rel, from, "Unchanged.", body, header);
}
writeFileSync(out("vendor/deviceDescriptorsSource.json"), readFileSync(resolve(checkout, "packages/isomorphic/deviceDescriptorsSource.json")));
console.log(`vendored ${INJECTED.length + VERBATIM.length + 1} files from ${TAG}`);
