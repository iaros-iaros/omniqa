#!/usr/bin/env bun
// Regenerates the public suffix list OmniQA vendors (packages/web/src/vendor/publicSuffixList.json) from the published file:
//   curl -fsSL https://publicsuffix.org/list/public_suffix_list.dat -o /tmp/public_suffix_list.dat
//   bun scripts/vendor-psl.mjs /tmp/public_suffix_list.dat
// The rules are kept as they are and the comments are not. A name of another script is written as a browser sends it
// (punycode), since hostPatterns matches a url's hostname. The list's own notice and its version go along, and NOTICE names it.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { domainToASCII } from "node:url";

const from = process.argv[2];
if (from === undefined) {
  console.error("usage: bun scripts/vendor-psl.mjs <public_suffix_list.dat>");
  process.exit(2);
}
const text = readFileSync(from, "utf8");
const field = (name) => new RegExp(`^// ${name}: (.+)$`, "m").exec(text)?.[1];
const rules = text
  .split("\n")
  .map((line) => line.trim().split(/\s/)[0])
  .filter((line) => line !== "" && !line.startsWith("//"))
  .map((rule) => {
    // A rule is a name, a name under a wildcard (*.ck) or an exception to one (!www.ck).
    const [, mark = "", name] = /^(!|\*\.)?(.+)$/.exec(rule);
    const ascii = domainToASCII(name);
    if (ascii === "") throw new Error(`not a domain name: ${rule}`);
    return `${mark}${ascii}`;
  });
const out = resolve(import.meta.dirname, "..", "packages", "web", "src", "vendor", "publicSuffixList.json");
writeFileSync(
  out,
  `${JSON.stringify(
    {
      source: "https://publicsuffix.org/list/public_suffix_list.dat",
      version: field("VERSION"),
      commit: field("COMMIT"),
      license: "This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.",
      changes: "The comments are removed and an internationalized name is written in punycode; the rules are unchanged.",
      rules,
    },
    null,
    1,
  )}\n`,
);
console.log(`${rules.length} rules of ${field("VERSION")} written to ${out}`);
