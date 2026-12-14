import { test } from "node:test";
import assert from "node:assert/strict";
import type { PageLike } from "../src/driver.ts";
import { pageApi } from "../src/page-api.ts";

test("pageApi refuses maxRedirects: 0 before it asks the page: a page's fetch hides a redirect's status and Location", async () => {
  let asked = 0;
  const page = { evaluate: async () => (asked++, { status: 200, url: "http://shop.test/login", headers: [], body: "" }) } as unknown as PageLike;
  const api = pageApi(page, "http://shop.test");
  await assert.rejects(api.get("/account", { maxRedirects: 0 }), /^Error: GET \/account: maxRedirects: 0 is not available where API requests go through a page \(api: \{ mode: page \} in product\.yaml\): the page's fetch hides a redirect's status and Location; run the test on an environment whose api\.mode is request$/);
  assert.equal(asked, 0);
  assert.deepEqual([(await api.get("/account")).status(), asked], [200, 1], "without the option the page's fetch follows the redirect, as before");
});
