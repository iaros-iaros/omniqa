import source from "./vendor/deviceDescriptorsSource.json" with { type: "json" };

/** A device as Playwright describes it: what the context emulates. */
export interface DeviceDescriptor {
  userAgent: string;
  viewport: { width: number; height: number };
  screen?: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  defaultBrowserType: "chromium" | "firefox" | "webkit";
}

/** Playwright's device descriptors, vendored (deviceDescriptorsSource.json). */
export const devices: Record<string, DeviceDescriptor> = source as Record<string, DeviceDescriptor>;
