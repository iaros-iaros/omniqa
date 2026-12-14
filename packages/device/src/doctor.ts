import { DEFAULT_RUNNER, type DevicePlatform, type DeviceRunner } from "@omniqa/core";
import { browserOf, connectDevice, DEFAULT_TOKEN_ENV, type ConnectOptions, type DeviceClient } from "./client.ts";

export interface DeviceCheck {
  /** true: fine; false: a problem; undefined: information. */
  ok: boolean | undefined;
  line: string;
}

export interface DeviceProjectLike {
  name: string;
  platform: DevicePlatform;
  app?: string;
  device?: string;
}

export interface DoctorDeps {
  /** Builds the agent-device client; tests inject a fake. */
  connect?: (o: ConnectOptions) => DeviceClient;
  /** Reaches a remote proxy's /health; tests inject a fake. */
  fetch?: (url: string) => Promise<{ ok: boolean; status: number }>;
  /** The host OS, `process.platform` by default. */
  host?: string;
  env?: Record<string, string | undefined>;
}

const HOST_NAMES: Record<string, string> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

/**
 * `omniqa doctor` lines for one device project under its platform's runner: the host can run it (iOS and macOS need a Mac), a remote
 * proxy answers /health and its token is named, a cloud provider's credential is named, then agent-device's own doctor for the
 * platform, the device (booted, or the named one) and the app installed on it.
 */
export async function checkDevice(project: DeviceProjectLike, runner: DeviceRunner = DEFAULT_RUNNER, deps: DoctorDeps = {}): Promise<DeviceCheck[]> {
  const where = `(project ${project.name})`;
  const platform = project.platform;
  const host = deps.host ?? process.platform;
  const hostName = HOST_NAMES[host] ?? host;
  const env = deps.env ?? process.env;
  const lines: DeviceCheck[] = [];
  const isSet = (name: string) => env[name] !== undefined && env[name] !== "";
  if (host === "win32") lines.push({ ok: undefined, line: `agent-device does not document Windows hosts: Android through adb may work, iOS and macOS need a remote Mac or a cloud ${where}` });
  if (runner.runner === "local" && (platform === "ios" || platform === "macos") && host !== "darwin") {
    lines.push({ ok: false, line: `${platform} runs on macOS only: this host is ${hostName}; set devices.${platform}.runner to remote (a Mac running agent-device proxy) or cloud ${where}` });
    return lines;
  }
  if (runner.runner === "remote") {
    const url = runner.url as string;
    const tokenEnv = runner.tokenEnv ?? DEFAULT_TOKEN_ENV;
    lines.push({ ok: isSet(tokenEnv), line: `${tokenEnv} is ${isSet(tokenEnv) ? "set" : "not set"} (devices.${platform}; the proxy's token)` });
    const health = `${url.replace(/\/$/, "")}/health`;
    try {
      const res = await (deps.fetch ?? fetch)(health);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      lines.push({ ok: true, line: `remote proxy ${url} reachable ${where}` });
    } catch (err) {
      lines.push({ ok: false, line: `remote proxy ${url} unreachable: ${(err as Error).message} ${where}` });
      return lines;
    }
  }
  if (runner.runner === "cloud") {
    if (runner.tokenEnv === undefined) lines.push({ ok: undefined, line: `devices.${platform}.tokenEnv not set: agent-device reads ${runner.provider}'s own credentials from the environment ${where}` });
    else lines.push({ ok: isSet(runner.tokenEnv), line: `${runner.tokenEnv} is ${isSet(runner.tokenEnv) ? "set" : "not set"} (devices.${platform}; ${runner.provider} credential)` });
  }
  const head = `agent-device ${platform}${runner.runner === "remote" ? ` via ${runner.url}` : runner.runner === "cloud" ? ` on ${runner.provider}` : ""}`;
  try {
    const client = (deps.connect ?? connectDevice)({ session: `omniqa-doctor-${project.name}`, runner, env });
    const doctor = await client.command.doctor({ platform });
    lines.push({ ok: doctor.status !== "fail", line: `${head}: ${doctor.summary} ${where}` });
    for (const check of doctor.checks) {
      if (check.status !== "fail" && check.status !== "warn") continue;
      lines.push({ ok: check.status === "fail" ? false : undefined, line: `  ${check.summary}${check.hint === undefined ? "" : `: ${check.hint}`}` });
    }
    const devices = await client.devices.list({ platform });
    const named = project.device === undefined ? undefined : devices.find((d) => d.name === project.device || d.id === project.device);
    if (project.device !== undefined && named === undefined) {
      lines.push({ ok: false, line: `${platform} device ${project.device} not found; agent-device knows ${devices.map((d) => d.name).join(", ") || "none"} ${where}` });
      return lines;
    }
    const device = named ?? devices.find((d) => d.booted);
    if (device === undefined) {
      lines.push({ ok: false, line: `no booted ${platform} device: boot a simulator or emulator, or name one with device ${where}` });
      return lines;
    }
    if (device.booted) lines.push({ ok: true, line: `${platform} device ${device.name} booted ${where}` });
    else lines.push({ ok: false, line: `${platform} device ${device.name} is not booted: boot it, or leave device unset to use the booted one ${where}` });
    if (project.app !== undefined) {
      // ponytail: agent-device lists `Name (id)` of installed apps, so a build path reads as not installed until open installs it.
      const app = project.app;
      const installed = (await client.apps.list({ platform, device: device.name, appsFilter: "all" })).some((a) => a === app || a.endsWith(`(${app})`));
      const browser = browserOf(app);
      lines.push({ ok: installed, line: `${app} ${installed ? "installed" : "is not installed"} on ${device.name}${browser === undefined ? "" : ` (${platform} ${browser.toLowerCase()} tier: ${browser} through agent-device, the page as its accessibility tree; no DOM, network or console)`} ${where}` });
    }
  } catch (err) {
    lines.push({ ok: false, line: `${head}: ${(err as Error).message} ${where}` });
  }
  return lines;
}
