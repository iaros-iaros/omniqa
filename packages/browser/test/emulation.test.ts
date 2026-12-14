import { test } from "node:test";
import assert from "node:assert/strict";
import { devices } from "../src/descriptors.ts";
import { platformOf, userAgentMetadata } from "../src/emulation.ts";

test("navigator.platform and the client hints derived from a user agent: Chrome's brands and the Android model, Playwright's platform and architecture, no brands behind a Safari user agent", () => {
  const pixel = devices["Pixel 7"]!;
  assert.equal(platformOf(pixel.userAgent), "Linux armv8l");
  assert.deepEqual(userAgentMetadata(pixel.userAgent, true), {
    mobile: true, model: "Pixel 7", architecture: "arm", bitness: "64", platform: "Android", platformVersion: "14",
    brands: [{ brand: "Chromium", version: "156" }, { brand: "Google Chrome", version: "156" }, { brand: "Not=A?Brand", version: "24" }],
    fullVersionList: [{ brand: "Chromium", version: "156.0.8078.4" }, { brand: "Google Chrome", version: "156.0.8078.4" }, { brand: "Not=A?Brand", version: "24.0.0.0" }],
  });
  assert.equal(userAgentMetadata(devices["Galaxy S9+"]!.userAgent, true).model, "SM-G965U", "the model stops before Build/");
  assert.equal(userAgentMetadata(devices["Moto G4"]!.userAgent, true).model, "Moto G (4)", "a parenthesis inside the model is kept");
  assert.equal(userAgentMetadata(devices["LG Optimus L70"]!.userAgent, true).model, "LGMS323", "a locale token is skipped");
  const iphone = devices["iPhone 15"]!;
  assert.equal(platformOf(iphone.userAgent), "iPhone");
  assert.deepEqual(userAgentMetadata(iphone.userAgent, true), { mobile: true, model: "", architecture: "arm", bitness: "64", platform: "iOS", platformVersion: "17.5", brands: [], fullVersionList: [] });
  assert.equal(platformOf(devices["Desktop Chrome"]!.userAgent), "Win32");
  assert.equal(userAgentMetadata(devices["Desktop Chrome"]!.userAgent, false).platformVersion, "10.0");
  const safari = userAgentMetadata(devices["Desktop Safari"]!.userAgent, false);
  assert.deepEqual([platformOf(devices["Desktop Safari"]!.userAgent), safari.platform, safari.platformVersion, safari.architecture], ["MacIntel", "macOS", "10.15.7", "x86"]);
  assert.equal(platformOf("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36"), "Linux x86_64");
  assert.equal(platformOf("curl/8"), undefined);
});
