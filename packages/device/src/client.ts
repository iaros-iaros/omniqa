import { createAgentDeviceClient } from "agent-device";
import { DEFAULT_RUNNER, type DevicePlatform, type DeviceRunner } from "@omniqa/core";

/** A box in the units of the snapshot's viewport: points on iOS, pixels on Android. */
export interface DeviceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One node of agent-device's accessibility snapshot, the fields the engine reads. Refs are `e<index+1>` and valid only in the latest snapshot. */
export interface DeviceNode {
  index: number;
  parentIndex?: number;
  depth?: number;
  ref?: string;
  /** Normalized role: button, text-field, search, cell, text, link, switch, group, … */
  kind?: string;
  /** The platform's own class, e.g. Button or android.widget.EditText. */
  type?: string;
  label?: string;
  value?: string;
  /** Accessibility identifier (iOS) or resource id (Android): the test id of a native app. */
  identifier?: string;
  placeholder?: string;
  /** Android content description when it is not already the label. */
  contentDescription?: string;
  enabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  editable?: boolean;
  hiddenContentAbove?: boolean;
  hiddenContentBelow?: boolean;
  /** Android status or navigation bar membership: not part of the app. */
  systemBar?: string;
  /** Where the node is on the screen; absent when the app does not report it. */
  rect?: DeviceRect;
  /** Set when agent-device found another element drawn over the node: a tap would land on that one. */
  interactionBlocked?: "covered";
  /** The element over a covered node, when agent-device could name it. */
  coveredBy?: { kind: string; label?: string; rect?: DeviceRect };
}

export interface DeviceSnapshotResult {
  nodes: DeviceNode[];
  appName?: string;
  appBundleId?: string;
  /** The box the nodes' rects are measured in; absent on the macOS desktop and the Linux backend. */
  viewport?: { width: number; height: number };
}

export interface DeviceDoctorResult {
  status: string;
  summary: string;
  checks: { id: string; status: string; summary: string; hint?: string }[];
}

export interface DeviceInfo {
  id: string;
  name: string;
  booted?: boolean;
}

/** The slice of agent-device's typed client the engine uses. `createAgentDeviceClient()` satisfies it, so does the test fake. */
export interface DeviceClient {
  apps: {
    open(o: { app?: string; url?: string; platform?: DevicePlatform; device?: string; relaunch?: boolean; timeoutMs?: number; waitMs?: number }): Promise<unknown>;
    close(o?: { app?: string }): Promise<unknown>;
    /** `Name (bundle.id)` per app; system apps only with `appsFilter: "all"`. */
    list(o?: { platform?: DevicePlatform; device?: string; appsFilter?: "user-installed" | "all" }): Promise<string[]>;
  };
  capture: {
    /** The full tree, or with `interactiveOnly` the nodes agent-device offers an agent to act on (fewer nodes, its own numbering). */
    snapshot(o?: { interactiveOnly?: boolean }): Promise<DeviceSnapshotResult>;
    /** A PNG of the screen into `path`; `scale` (0.01 to 1) resizes both dimensions; `stabilize: false` skips Android's demo-mode status bar and its 1 s wait. */
    screenshot(o: { path: string; scale?: number; stabilize?: boolean }): Promise<unknown>;
  };
  interactions: {
    press(o: { ref: string; settle?: boolean }): Promise<unknown>;
    fill(o: { ref: string; text: string; settle?: boolean }): Promise<unknown>;
    /** Types into whatever has the focus, as the keyboard would. */
    type(o: { text: string }): Promise<unknown>;
    scroll(o: { direction: "up" | "down"; amount?: number; settle?: boolean }): Promise<unknown>;
  };
  command: {
    /** `stable` waits for the screen to stop changing: `quietMs` of no change, within `timeoutMs` (agent-device refuses a timeout without a quiet period). */
    wait(o: { stable: true; quietMs?: number; timeoutMs?: number }): Promise<unknown>;
    keyboard(o: { action: "enter" | "return" | "dismiss" }): Promise<unknown>;
    back(o?: { settle?: boolean }): Promise<unknown>;
    doctor(o?: { platform?: DevicePlatform }): Promise<DeviceDoctorResult>;
  };
  devices: { list(o?: { platform?: DevicePlatform }): Promise<DeviceInfo[]> };
  sessions: { close(): Promise<unknown> };
}

/** The apps that are browsers: a device project on one opens the environment's url in it and is the real-engine tier of mobile web (Safari on an iOS simulator is the WebKit tier). */
export const BROWSER_APPS: Record<string, string> = { "com.apple.mobilesafari": "Safari", "com.android.chrome": "Chrome" };

/** The browser's name when `app` is one, else undefined. */
export const browserOf = (app: string): string | undefined => BROWSER_APPS[app];

export interface ConnectOptions {
  /** agent-device session name; one per worker and project, so parallel workers never share a device claim. */
  session: string;
  /** Where the platform's apps run (omniqa.config.ts `devices.<platform>`). Default local. */
  runner?: DeviceRunner;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export const DEFAULT_TOKEN_ENV = "AGENT_DEVICE_DAEMON_AUTH_TOKEN";

/** agent-device's client config for a runner: a remote proxy's base url and token, a cloud provider's name, nothing for local. */
export function clientConfig(o: ConnectOptions): { session: string; cwd?: string; daemonBaseUrl?: string; daemonAuthToken?: string; leaseProvider?: string } {
  const env = o.env ?? process.env;
  const runner = o.runner ?? DEFAULT_RUNNER;
  const config = { session: o.session, ...(o.cwd === undefined ? {} : { cwd: o.cwd }) };
  if (runner.runner === "remote") return { ...config, daemonBaseUrl: runner.url, daemonAuthToken: env[runner.tokenEnv ?? DEFAULT_TOKEN_ENV] };
  // ponytail: a cloud provider reads its own credentials from the environment (agent-device's convention); tokenEnv only names the one doctor checks.
  if (runner.runner === "cloud") return { ...config, leaseProvider: runner.provider };
  return config;
}

/** The real client. The only place agent-device is imported; the return type checks at build time that its client still fits DeviceClient. */
export function connectDevice(o: ConnectOptions): DeviceClient {
  return createAgentDeviceClient(clientConfig(o));
}
