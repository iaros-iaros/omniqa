import { test } from "node:test";
import assert from "node:assert/strict";
import { launchBrowser } from "@omniqa/web";
import { expect } from "../src/expect.ts";

const message = async (work: () => unknown): Promise<string> => {
  try {
    await work();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("passed");
};

test("the generic matchers pass and fail with Playwright's first line, Expected and Received, the custom message first; not, arrayContaining and rejects.toThrow", async () => {
  expect(1).toBe(1);
  expect({ a: [1] }).toEqual({ a: [1] });
  expect(["s", "x"]).toEqual(expect.arrayContaining(["x"]));
  expect("hello").toMatch(/ell/);
  expect("hello").toMatch("ell");
  expect([1, 2]).toContain(2);
  expect("abc").toContain("b");
  expect(1).toBeTruthy();
  expect(1).toBeLessThan(2);
  expect(1).not.toBe(2);
  expect(["s"]).not.toContain("x");
  await expect(Promise.reject(new Error("boom"))).rejects.toThrow(/boom/);
  assert.equal(await message(() => expect(1).toBe(2)), "expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1");
  assert.equal(await message(() => expect(403, "GET /x answered HTTP 403").toBe(200)), "GET /x answered HTTP 403\n\nexpect(received).toBe(expected)\n\nExpected: 200\nReceived: 403");
  assert.equal(await message(() => expect(["s"]).toEqual(expect.arrayContaining(["x"]))), "expect(received).toEqual(expected)\n\nExpected: ArrayContaining [ 'x' ]\nReceived: [ 's' ]");
  assert.equal(await message(() => expect(1).not.toBe(1)), "expect(received).not.toBe(expected)\n\nExpected: not 1\nReceived: 1");
  assert.equal(await message(() => expect(0).toBeTruthy()), "expect(received).toBeTruthy()\n\nExpected: truthy\nReceived: 0");
  assert.equal(await message(() => expect(Promise.resolve(1)).rejects.toThrow()), "expect(received).rejects.toThrow()\n\nExpected: a rejection\nReceived: resolved with 1");
  assert.equal(await message(() => expect(Promise.reject(new Error("boom"))).rejects.toThrow(/bang/)), "expect(received).rejects.toThrow(expected)\n\nExpected: /bang/\nReceived: 'boom'");
});

test("the web-first matchers poll the page and the locator until they hold or the timeout names what was last seen", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent('<title>Shop</title><h1>  Hello\n world </h1><p class="x">a</p><p class="x">b</p><script>setTimeout(() => { document.body.insertAdjacentHTML("beforeend", "<button>Late</button>"); document.querySelector("h1").remove(); }, 300)</script>');
    await expect(page).toHaveTitle("Shop");
    await expect(page).toHaveTitle(/sho/i);
    await expect(page).toHaveURL("about:blank");
    await expect(page).toHaveURL(/blank/);
    await expect(page).toHaveURL((url) => url.protocol === "about:");
    await expect(page).not.toHaveURL(/example/);
    await expect(page.locator("h1")).toHaveText("Hello world");
    await expect(page.locator("h1")).toContainText("lo wo");
    await expect(page.locator("h1")).toHaveText(/hello/i);
    await expect(page.locator(".x")).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Late" })).toBeVisible();
    await expect(page.locator("h1")).not.toBeVisible();
    await expect(page.locator("h1")).toBeHidden();
    assert.equal(await message(() => expect(page.locator("h1")).toBeVisible({ timeout: 200 })), "expect(received).toBeVisible()\n\nExpected: visible\nReceived: hidden\nTimeout: 200ms");
    assert.equal(await message(() => expect(page).toHaveTitle("Cart", { timeout: 200 })), "expect(received).toHaveTitle(expected)\n\nExpected: 'Cart'\nReceived: 'Shop'\nTimeout: 200ms");
    assert.equal(await message(() => expect(page.locator(".x")).toHaveCount(3, { timeout: 200 })), "expect(received).toHaveCount(expected)\n\nExpected: 3\nReceived: 2\nTimeout: 200ms");
    await page.close();
    const started = Date.now();
    await assert.rejects(expect(page.locator("h1")).toBeVisible(), /has been closed/);
    assert.ok(Date.now() - started < 2_000, "a closed page ends the wait at once, not at the matcher's deadline");
  } finally {
    await browser.close();
  }
});
