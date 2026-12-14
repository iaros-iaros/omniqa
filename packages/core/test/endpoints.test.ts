import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeEndpoints, renderEndpointRow } from "../src/dissect/endpoints.ts";
import { parseEndpoints } from "../src/dissect/xref.ts";

const PREVIOUS = `# API endpoints
<!-- knowledge: web abc1234 2026-10-01T00:00:00.000Z -->

Same-origin requests the crawl of http://s observed as guest and free, grouped by path prefix: the pages that called each endpoint, the status codes per actor and whether the requests carried a cookie or an authorization header.

## /api

- \`GET /api/items\` — pages: /, /account; guest: 200 ×2; free: 200 ×2; auth: cookie
- \`GET /api/me\` — pages: /account; guest: 401 ×1; free: 200 ×1; auth: cookie
- \`GET /api/orders\` — pages: /account; free: 200 ×1; auth: cookie

## /login

- \`POST /login\` — pages: none; free: 302 ×1; auth: none

## /other

- \`GET /other/thing\` — pages: /; guest: 200 ×1; auth: none

## Same-site hosts

Other hosts of the product's own domain (CDN, media, api subdomains); their scripts count as first-party.

- cdn.s: 2 requests

## Third-party hosts

- none
`;

test("renderEndpointRow writes the row parseEndpoints reads", () => {
  const row = renderEndpointRow({ method: "GET", pattern: "/api/items", pages: ["/", "/account"], statuses: "guest: 200 ×2; free: 200 ×2", auth: "cookie" });
  assert.equal(row, "- `GET /api/items` — pages: /, /account; guest: 200 ×2; free: 200 ×2; auth: cookie");
  assert.deepEqual(parseEndpoints(row), [{ method: "GET", pattern: "/api/items", pages: ["/", "/account"], statuses: "guest: 200 ×2; free: 200 ×2", auth: "cookie" }]);
  assert.equal(renderEndpointRow({ method: "POST", pattern: "/login", pages: [], statuses: "free: 302 ×1", auth: "none" }), "- `POST /login` — pages: none; free: 302 ×1; auth: none");
});

test("mergeEndpoints replaces the rows the re-crawled pages own, keeps the other pages' rows and the host sections, drops what only those pages called", () => {
  const fresh = parseEndpoints([
    "- `GET /api/items` — pages: /, /account; guest: 200 ×1; free: 200 ×1; auth: cookie",
    "- `GET /api/me` — pages: /account; guest: 401 ×1; free: 200 ×1; auth: cookie",
    "- `GET /api/orders/{n}` — pages: /account; free: 200 ×1; auth: cookie",
    "- `GET /api/promo` — pages: /; guest: 200 ×1; auth: none",
    "- `POST /login` — pages: none; free: 302 ×1; auth: none",
  ].join("\n"));
  const merged = mergeEndpoints(PREVIOUS, fresh, ["/account"]);
  assert.equal(merged, `# API endpoints

Same-origin requests the crawl of http://s observed as guest and free, grouped by path prefix: the pages that called each endpoint, the status codes per actor and whether the requests carried a cookie or an authorization header.

## /api

- \`GET /api/items\` — pages: /, /account; guest: 200 ×1; free: 200 ×1; auth: cookie
- \`GET /api/me\` — pages: /account; guest: 401 ×1; free: 200 ×1; auth: cookie

## /api/orders

- \`GET /api/orders/{n}\` — pages: /account; free: 200 ×1; auth: cookie

## /login

- \`POST /login\` — pages: none; free: 302 ×1; auth: none

## /other

- \`GET /other/thing\` — pages: /; guest: 200 ×1; auth: none

## Same-site hosts

Other hosts of the product's own domain (CDN, media, api subdomains); their scripts count as first-party.

- cdn.s: 2 requests

## Third-party hosts

- none
`);
  assert.doesNotMatch(merged, /api\/promo/, "a row the base page produced is not the re-crawled pages' to add");
  assert.match(mergeEndpoints("# API endpoints\n\nintro\n\n## (none)\n\n- no api calls observed\n\n## Third-party hosts\n\n- none\n", fresh, ["/account"]), /\n## \/api\n\n- `GET \/api\/items` — pages: \/account; guest: 200 ×1; free: 200 ×1; auth: cookie\n/, "a first crawl's empty file takes the rows");
});
