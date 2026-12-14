import type { Protocol } from "devtools-protocol";
import type { Connection, Session } from "./connection.ts";
import type { ContextOptions } from "./context.ts";

/** Playwright's permission names to the protocol's. ponytail: the ones a web app asks for; the rest of Playwright's table (crBrowser.ts doGrantPermissions) when a product needs one. */
const PERMISSIONS: Record<string, Protocol.Browser.PermissionType> = {
  geolocation: "geolocation",
  notifications: "notifications",
  camera: "videoCapture",
  microphone: "audioCapture",
  "clipboard-read": "clipboardReadWrite",
  "clipboard-write": "clipboardSanitizedWrite",
  midi: "midi",
  "background-sync": "backgroundSync",
  "storage-access": "storageAccess",
};

/** `navigator.platform` for a user agent: Playwright leaves the host's (MacIntel on a Mac), a gap this closes. */
export function platformOf(userAgent: string): string | undefined {
  if (userAgent.includes("iPhone")) return "iPhone";
  if (userAgent.includes("iPad")) return "iPad";
  if (userAgent.includes("Android")) return "Linux armv8l";
  if (userAgent.includes("Mac OS X")) return "MacIntel";
  if (userAgent.includes("Windows")) return "Win32";
  if (userAgent.includes("Linux")) return "Linux x86_64";
  return undefined;
}

/**
 * The client hints (the Sec-CH-UA-* headers, navigator.userAgentData) for a user agent: Playwright's platform, version and
 * architecture derivation (crPage.ts calculateUserAgentMetadata) plus what it leaves empty, the brands from a `Chrome/<version>`
 * token and an Android device's model. A user agent without a Chrome token (Safari's) gets an empty brand list: Chrome then
 * sends an empty Sec-CH-UA header, where Playwright's omitted field lets Chrome send its own HeadlessChrome brands.
 */
export function userAgentMetadata(userAgent: string, mobile: boolean): Protocol.Emulation.UserAgentMetadata {
  const metadata: Protocol.Emulation.UserAgentMetadata = { mobile, model: "", architecture: "x86", bitness: "64", platform: "Windows", platformVersion: "", brands: [], fullVersionList: [] };
  const dotted = (v: string): string => v.replaceAll("_", ".");
  // The model: after the version and an optional locale token (`en-us;`), up to ` Build/`, `;` or the group's own `)`; a parenthesis inside it (`Moto G (4)`) is kept.
  const android = /Android (\d+(?:\.\d+)*);(?: [a-z]{2}-[a-z]{2};)?(?: ((?:[^;()]|\([^)]*\))+?))?(?: Build\/[^;)]*)?\s*[;)]/.exec(userAgent);
  const iPhone = /iPhone OS (\d+(?:_\d+)*)/.exec(userAgent);
  const iPad = /iPad; CPU OS (\d+(?:_\d+)*)/.exec(userAgent);
  const mac = /Mac OS X (\d+(?:_\d+)*)/.exec(userAgent);
  const windows = /Windows\D+(\d+(?:\.\d+)*)/.exec(userAgent);
  if (android !== null) Object.assign(metadata, { platform: "Android", platformVersion: android[1], architecture: "arm", model: android[2] ?? "" });
  else if (iPhone !== null) Object.assign(metadata, { platform: "iOS", platformVersion: dotted(iPhone[1] as string), architecture: "arm" });
  else if (iPad !== null) Object.assign(metadata, { platform: "iOS", platformVersion: dotted(iPad[1] as string), architecture: "arm" });
  else if (mac !== null) Object.assign(metadata, { platform: "macOS", platformVersion: dotted(mac[1] as string), architecture: userAgent.includes("Intel") ? "x86" : "arm" });
  else if (windows !== null) Object.assign(metadata, { platform: "Windows", platformVersion: windows[1] });
  else if (/linux/i.test(userAgent)) metadata.platform = "Linux";
  if (userAgent.includes("ARM")) metadata.architecture = "arm";
  const chrome = /Chrome\/((\d+)(?:\.\d+)*)/.exec(userAgent);
  if (chrome !== null) {
    const [, full, major] = chrome as unknown as [string, string, string];
    metadata.brands = [{ brand: "Chromium", version: major }, { brand: "Google Chrome", version: major }, { brand: "Not=A?Brand", version: "24" }];
    metadata.fullVersionList = [{ brand: "Chromium", version: full }, { brand: "Google Chrome", version: full }, { brand: "Not=A?Brand", version: "24.0.0.0" }];
  }
  return metadata;
}

/** Chrome refuses a second override of a value the renderer already has (pages of one context share it); that answer is fine. */
const tolerated = (text: string) => (err: Error): void => {
  if (!err.message.includes(text)) throw err;
};

/** Touch as a context with `hasTouch` has it: five touch points, as a phone has; Playwright leaves Chrome's default of one. */
export const TOUCH = { enabled: true, maxTouchPoints: 5 };

/**
 * The Emulation commands a context's options turn into, sent to each new page's session before its first navigation, and to the
 * session of each out-of-process iframe before its first document (`main` false: the viewport is the page's, as in Playwright).
 */
export async function emulate(session: Session, o: ContextOptions, main = true): Promise<void> {
  const work: Promise<unknown>[] = [];
  if (main && o.viewport !== null) {
    const viewport = o.viewport ?? { width: 1280, height: 720 };
    const screen = o.screen ?? viewport;
    work.push(session.send("Emulation.setDeviceMetricsOverride", {
      mobile: o.isMobile === true,
      width: viewport.width,
      height: viewport.height,
      screenWidth: screen.width,
      screenHeight: screen.height,
      deviceScaleFactor: o.deviceScaleFactor ?? 1,
      screenOrientation: o.isMobile === true ? (screen.width > screen.height ? { angle: 90, type: "landscapePrimary" } : { angle: 0, type: "portraitPrimary" }) : { angle: 0, type: "landscapePrimary" },
    }));
  }
  if (o.hasTouch === true) work.push(session.send("Emulation.setTouchEmulationEnabled", TOUCH));
  if (o.userAgent !== undefined || o.locale !== undefined) {
    work.push(session.send("Emulation.setUserAgentOverride", {
      userAgent: o.userAgent ?? "",
      ...(o.locale === undefined ? {} : { acceptLanguage: o.locale }),
      ...(o.userAgent === undefined ? {} : { platform: platformOf(o.userAgent), userAgentMetadata: userAgentMetadata(o.userAgent, o.isMobile === true) }),
    }));
  }
  if (o.locale !== undefined) work.push(session.send("Emulation.setLocaleOverride", { locale: o.locale }).catch(tolerated("Another locale override is already in effect")));
  if (o.timezoneId !== undefined) {
    work.push(session.send("Emulation.setTimezoneOverride", { timezoneId: o.timezoneId }).catch((err: Error) => {
      if (err.message.includes("Timezone override is already in effect")) return;
      throw err.message.includes("Invalid timezone") ? new Error(`Invalid timezone ID: ${o.timezoneId}`) : err;
    }));
  }
  if (o.geolocation !== undefined) work.push(session.send("Emulation.setGeolocationOverride", { latitude: o.geolocation.latitude, longitude: o.geolocation.longitude, accuracy: o.geolocation.accuracy ?? 0 }));
  // Playwright's defaults (light, no reduced motion), so a developer's dark Mac and CI render a page the same.
  work.push(session.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: o.colorScheme ?? "light" }, { name: "prefers-reduced-motion", value: o.reducedMotion ?? "no-preference" }] }));
  await Promise.all(work);
}

/** What a context cannot be given, refused before the context exists: Playwright's rules for `viewport: null`, and a permission name the table lacks. */
export function checkContextOptions(o: ContextOptions): void {
  if (o.viewport === null) {
    for (const name of ["deviceScaleFactor", "isMobile", "screen"] as const) if (o[name] !== undefined) throw new Error(`"${name}" option is not supported with null "viewport"`);
  }
  const unknown = (o.permissions ?? []).filter((p) => !(p in PERMISSIONS));
  if (unknown.length > 0) throw new Error(`unknown permission ${unknown.map((p) => JSON.stringify(p)).join(", ")}: the names are ${Object.keys(PERMISSIONS).join(", ")}`);
}

/** `Browser.grantPermissions` for a context, on every origin, by Playwright's names (checked by `checkContextOptions`). */
export function grantPermissions(connection: Connection, browserContextId: string, permissions: string[]): Promise<unknown> {
  return connection.send("Browser.grantPermissions", { browserContextId, permissions: permissions.map((p) => PERMISSIONS[p] as Protocol.Browser.PermissionType) });
}
