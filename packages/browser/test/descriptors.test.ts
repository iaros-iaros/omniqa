import { test } from "node:test";
import assert from "node:assert/strict";
import { devices } from "../src/descriptors.ts";
import { macEditingCommands } from "../src/vendor/macEditingCommands.ts";
import { keypadLocation, USKeyboardLayout } from "../src/vendor/usKeyboardLayout.ts";

test("the vendored descriptors are Playwright's deviceDescriptorsSource.json (scripts/vendor-playwright.mjs regenerates them): the entries the docs and the tests name", () => {
  assert.ok(Object.keys(devices).length >= 200);
  assert.deepEqual(devices["iPhone 15"], { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1", screen: { width: 393, height: 852 }, viewport: { width: 393, height: 659 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, defaultBrowserType: "webkit" });
  assert.deepEqual(devices["Pixel 7"], { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.4 Mobile Safari/537.36", screen: { width: 412, height: 915 }, viewport: { width: 412, height: 839 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true, defaultBrowserType: "chromium" });
  assert.equal(devices["Desktop Chrome"]?.viewport.width, 1280);
  assert.equal(devices["Galaxy S9+"]?.screen, undefined, "some entries carry no screen");
});

test("the keyboard tables load", () => {
  assert.equal(keypadLocation, 3);
  assert.equal(USKeyboardLayout.Enter?.keyCode, 13);
  assert.ok(Object.values(macEditingCommands).flat().includes("selectAll:"));
});
