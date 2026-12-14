import { existsSync } from "node:fs";
import { firefoxExecutablePath, launchBrowser as launchChrome, launchFirefox, type Browser, type FirefoxBrowser } from "@omniqa/browser";

/** The driver the web tests run on: Chrome over DevTools, or Firefox over BiDi with `OMNIQA_DRIVER=firefox` (CI runs the suites twice); what only Chrome does is guarded by it. */
export const isFirefox = process.env.OMNIQA_DRIVER === "firefox";

/** The browser the web tests run on: the driver, as every launch site. */
export function launchBrowser(): Promise<Browser | FirefoxBrowser> {
  if (!isFirefox) return launchChrome();
  if (!existsSync(firefoxExecutablePath())) throw new Error("the pinned Firefox is not installed: run bin/omniqa install firefox");
  return launchFirefox();
}
