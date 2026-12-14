import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFirefox, launchBrowser } from "./helpers.ts";
import type { BrowserLike } from "../src/driver.ts";
import { DEFAULT_CRAWL_EXCLUDES, redactor } from "@omniqa/core";
import { crawlSite } from "../src/crawl.ts";
import { createNetMap, writeNetMap } from "../src/netmap.ts";
import { flattenSourceMapLeaves, sourceMapJsonText } from "../src/vendor/sourcemap-envelope.ts";
import { catalogSite, type CatalogSite } from "./catalog-site.ts";

test("the source map envelope port strips the transport prefix and flattens indexed maps", () => {
  assert.deepEqual(JSON.parse(sourceMapJsonText(")]}'\n{\"version\":3}")), { version: 3 });
  assert.equal(sourceMapJsonText("﻿{\"version\":3}"), '{"version":3}');
  assert.deepEqual(flattenSourceMapLeaves({ version: 3, sections: [{ offset: { line: 0, column: 0 }, map: { version: 3, sources: ["a"] } }] }), [{ version: 3, sources: ["a"] }]);
  assert.deepEqual(flattenSourceMapLeaves({ version: 3, sources: ["b"], mappings: "" }), [{ version: 3, sources: ["b"], mappings: "" }]);
  assert.equal(flattenSourceMapLeaves({ version: 2 }), undefined);
  assert.equal(flattenSourceMapLeaves("nope"), undefined);
});

let site: CatalogSite;
let browser: BrowserLike;
let knowledgeDir: string;
const STAMP = "<!-- knowledge: shop abc1234 2026-10-17T18:00:00.000Z -->";

before(async () => {
  site = await catalogSite();
  browser = await launchBrowser();
  knowledgeDir = await mkdtemp(join(tmpdir(), "omniqa-netmap-"));
});
after(async () => {
  await browser.close();
  site.close();
});

const read = (rel: string) => readFile(join(knowledgeDir, rel), "utf8");

test("two crawl passes fill the capture: endpoints by actor, the login flow, scripts with an exposed source map, navigation and forms, nothing secret", async () => {
  const capture = createNetMap(site.url);
  const redact = redactor(["member@example.test", "hunter22"]);
  const base = { baseUrl: site.url, maxPages: 10, maxDepth: 2, exclude: DEFAULT_CRAWL_EXCLUDES, capture, stamp: STAMP, redact };
  const guest = await browser.newPage();
  const g = await crawlSite(guest, { ...base, outDir: join(knowledgeDir, "crawl", "guest") });
  await guest.close();
  const member = await browser.newPage();
  const m = await crawlSite(member, { ...base, outDir: join(knowledgeDir, "crawl"), account: { name: "free", fields: { email: "member@example.test", password: "hunter22" }, loginPath: "/login" } });
  await member.close();
  assert.deepEqual([g.as, m.as], ["guest", "free"]);
  const counts = await writeNetMap(capture, knowledgeDir, STAMP, { redact });
  assert.equal(counts.endpoints, 4, JSON.stringify(counts));
  assert.deepEqual([counts.scripts, counts.sourceMaps], [2, 2], "a script on another port of the same host is first-party");
  assert.ok(counts.loginRequests >= 2 && counts.requests > 10 && counts.edges >= 4 && counts.forms >= 1, JSON.stringify(counts));

  const endpoints = await read("api/endpoints.md");
  assert.match(endpoints, /^# API endpoints\n<!-- knowledge: shop abc1234 [^\n]+ -->\n/);
  assert.match(endpoints, /\n## \/api\n/);
  assert.match(endpoints, /\n- `GET \/api\/me` — pages: \/, \/account, \/items\/\{n\}; guest: 401 ×\d+; free: 200 ×\d+; auth: cookie\n/);
  assert.match(endpoints, /\n## \/api\/items\n\n- `GET \/api\/items\/\{n\}` — pages: \/items\/\{n\}; guest: 200 ×\d+; free: 200 ×\d+; auth: cookie\n/, "a logged-in session sends its cookie on every same-origin request");
  assert.match(endpoints, /\n- `GET \/api\/orders` — pages: \/account; free: 200 ×\d+; auth: cookie\n/);
  assert.match(endpoints, /\n## Third-party hosts\n\n- none\n/);
  assert.doesNotMatch(endpoints, /app\.js|vendor\.js|\.map/, "assets are not endpoints");
  assert.doesNotMatch(endpoints, /GET \/promo|GET \/login|GET \/account/, "page loads and redirects are pages, not endpoints");

  const auth = await read("api/auth.md");
  assert.match(auth, /\n## Login as free\n\n[^\n]*\n\n1\. GET \/login → 200 \(document, \d+ bytes\)\n2\. POST \/login → 302 → \/ \(document\) \(sets a cookie\)\n3\. GET \/ → 200 \(document, \d+ bytes, cookie\)\n4\. GET \/api\/items → 200 \(json, \d+ bytes, cookie\)\n5\. GET \/api\/me → 200 \(json, \d+ bytes, cookie\)\n\n- \d+ asset requests \(scripts, styles, fonts, images, media\) omitted\n- cookies after login: session\n/, "the login flow lists the documents and api calls, not the assets");
  assert.match(auth, /\n- cookies after login: session\n/);
  assert.match(auth, /\n- first authenticated page: \/ — Catalog\n/);
  assert.match(auth, /\n## Pages guests do not reach\n\n- `\/account`: guest 302 → \/login; free 200\n$/, "a redirect both actors take (/promo) is not a guest gate");
  assert.doesNotMatch(auth, /`\/promo`/);
  assert.doesNotMatch(auth, /session=1|hunter22|member@example/);

  const scripts = await read("crawl/scripts.md");
  assert.match(scripts, /\n- `\/app\.js` \(\d+ bytes\) — source map: \/app\.js\.map exposed; sources: src\/app\.ts, src\/api\.ts\n/);
  assert.match(scripts, new RegExp(`\\n- \`${site.cdn.replace(/[.:/]/g, "\\$&")}/vendor\\.js\` \\(\\d+ bytes\\) — source map: ${site.cdn.replace(/[.:/]/g, "\\$&")}/vendor\\.js\\.map exposed; sources: vendor/src/index\\.ts\\n`), "same-site scripts keep their host");
  assert.doesNotMatch(scripts, /SECRET_SOURCE/);

  const navigation = await read("crawl/navigation.md");
  assert.match(navigation, /\n\| \/ \| Item one \| \/items\/\{n\} \|\n/);
  assert.match(navigation, /\n\| \/ \| Account \| \/account \|\n/);
  assert.match(navigation, /\n\| \/items\/\{n\} \| Home \| \/ \|\n/);

  const forms = await read("crawl/forms.md");
  assert.match(forms, /\nEvery form the crawl saw, per page and actor, with its fields and submit control, and the request the submit produced when the crawl submitted it \(only the login form is ever submitted\)\.\n/);
  assert.match(forms, /\n\| \/login \| free \| form 1 \(POST \/login\) \| text "Email" \(name=email\), password "Password" \(name=password\) \| Log in \| POST \/login → 302 → \/ \|\n/);
  assert.match(forms, /\n\| \/login \| guest \| form 1 \(POST \/login\) \| [^|]+ \| Log in \| not submitted \|\n/);
  // The select's name embeds its selected option ("Age 18+"); a loaded Firefox sometimes has no option selected yet when the crawl reads the page, and says "Age".
  assert.match(forms, isFirefox ? /\n\| \/signup \| guest \| form 1 \(no form element\) \| email "Email" \(name=email\), password "Password" \(name=password\), select "Age( 18\+)?" \(name=age\) \| Sign up \| not submitted \|\n/ : /\n\| \/signup \| guest \| form 1 \(no form element\) \| email "Email" \(name=email\), password "Password" \(name=password\), select "Age 18\+" \(name=age\) \| Sign up \| not submitted \|\n/, "inputs without a form element are inventoried as one form");

  const account = await read("crawl/account.md");
  assert.match(account, /\n- `\/settings` "Signed in as \[redacted\]"\n/, "the account's values shown by the product are redacted in the page files");
  assert.match(navigation, /\n\| \/account \| Signed in as \[redacted\] \| \/settings \|\n/);
  assert.match(account, /\n### Requests\n\n- GET \/account → 200 \(document, \d+ bytes, cookie\)\n/);
  assert.match(account, /\n- GET \/api\/me → 200 \(json, \d+ bytes, cookie\)\n/);
  assert.match(account, /\n- GET \/api\/orders → 200 \(json, \d+ bytes, cookie\)\n/);
  assert.match(account, /\n- GET \/app\.js → 200 \(javascript, \d+ bytes, cookie\)\n/);
  const guestAccount = await read("crawl/guest/account.md");
  assert.match(guestAccount, /\n- redirected: \/login\n/);
  assert.match(guestAccount, /\n### Requests\n\n- GET \/account → 302 → \/login \(document\)\n/);
  const requestsBlock = /\n### Requests\n\n([\s\S]*?)\n\n### Links/.exec(account)?.[1]?.split("\n");
  assert.deepEqual(capture.requestLines("/account", "free"), requestsBlock, "requestLines renders what the page file holds");

  for (const file of (await readdir(knowledgeDir, { recursive: true })).filter((f) => f.endsWith(".md"))) {
    const text = await read(file);
    assert.doesNotMatch(text, /hunter22|member@example|session=1|Bearer |HttpOnly/, file);
    assert.match(text, /<!-- knowledge: shop abc1234 /, `${file} carries the stamp`);
  }
  assert.ok(existsSync(join(knowledgeDir, "crawl", "login.md")));
  assert.equal(site.requests.filter((p) => p === "/app.js.map").length, 1, "the map is fetched once, by writeNetMap");
});
