import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDevice } from "../src/doctor.ts";
import type { DeviceRunner } from "@omniqa/core";
import { fakeContacts } from "./fake-client.ts";

const ios = { name: "ios", platform: "ios" as const, app: "com.apple.MobileAddressBook" };

test("a device project on Safari is the iOS Safari tier: its app line says what the agent gets", async () => {
  const lines = await checkDevice({ name: "ios-safari", platform: "ios", app: "com.apple.mobilesafari", device: "iPhone 16 Pro" }, undefined, { connect: () => fakeContacts({ installed: ["Safari (com.apple.mobilesafari)"] }), host: "darwin" });
  assert.deepEqual(lines.at(-1), { ok: true, line: "com.apple.mobilesafari installed on iPhone 16 Pro (ios safari tier: Safari through agent-device, the page as its accessibility tree; no DOM, network or console) (project ios-safari)" });
});

test("a healthy device project: agent-device passes, a booted device, the app installed (system apps included, listed as Name (id))", async () => {
  const client = fakeContacts();
  const list = client.apps.list;
  const filters: string[] = [];
  client.apps.list = async (a) => {
    filters.push(a?.appsFilter ?? "default");
    return list(a);
  };
  const lines = await checkDevice(ios, undefined, { connect: () => client, host: "darwin" });
  assert.deepEqual(filters, ["all"]);
  assert.deepEqual(lines, [
    { ok: true, line: "agent-device ios: No blockers found. (project ios)" },
    { ok: true, line: "ios device iPhone 16 Pro booted (project ios)" },
    { ok: true, line: "com.apple.MobileAddressBook installed on iPhone 16 Pro (project ios)" },
  ]);
});

test("failing and warning checks are listed under the summary; a named device that is not booted, a missing app, an unknown device and an unreachable remote are problems", async () => {
  const doctor = { status: "fail", summary: "1 blocker found.", checks: [{ id: "toolchain", status: "fail", summary: "adb not found", hint: "install the Android SDK platform-tools" }, { id: "helper", status: "warn", summary: "snapshot helper is outdated" }, { id: "x", status: "pass", summary: "fine" }] };
  const lines = await checkDevice({ name: "android", platform: "android", app: "com.android.contacts", device: "Pixel_9" }, undefined, { connect: () => fakeContacts({ doctor, devices: [{ id: "emulator-5554", name: "Medium_Phone", booted: true }, { id: "Pixel_9", name: "Pixel_9", booted: false }], installed: [] }), host: "darwin" });
  assert.deepEqual(lines, [
    { ok: false, line: "agent-device android: 1 blocker found. (project android)" },
    { ok: false, line: "  adb not found: install the Android SDK platform-tools" },
    { ok: undefined, line: "  snapshot helper is outdated" },
    { ok: false, line: "android device Pixel_9 is not booted: boot it, or leave device unset to use the booted one (project android)" },
    { ok: false, line: "com.android.contacts is not installed on Pixel_9 (project android)" },
  ]);
  const none = await checkDevice(ios, undefined, { connect: () => fakeContacts({ devices: [{ id: "a", name: "iPhone 16", booted: false }] }), host: "darwin" });
  assert.deepEqual(none[1], { ok: false, line: "no booted ios device: boot a simulator or emulator, or name one with device (project ios)" });
  assert.equal(none.length, 2, "no app check without a device");
  const unknown = await checkDevice({ ...ios, device: "iPhone 99" }, undefined, { connect: () => fakeContacts(), host: "darwin" });
  assert.deepEqual(unknown[1], { ok: false, line: "ios device iPhone 99 not found; agent-device knows iPhone 16 Pro (project ios)" });
  const thrown = await checkDevice(ios, undefined, {
    connect: () => {
      const c = fakeContacts();
      c.command.doctor = async () => {
        throw new Error("daemon exited");
      };
      return c;
    },
    host: "darwin",
  });
  assert.deepEqual(thrown, [{ ok: false, line: "agent-device ios: daemon exited (project ios)" }]);
});

test("a remote runner: the token name, the proxy's /health, then the checks through the proxy; unreachable stops there", async () => {
  const remote: DeviceRunner = { runner: "remote", url: "https://devbox/agent-device/", tokenEnv: "DEVBOX_TOKEN" };
  const seen: string[] = [];
  const ok = await checkDevice(ios, remote, { connect: (o) => { seen.push(`${o.session} ${o.runner?.runner} ${o.runner?.url}`); return fakeContacts(); }, fetch: async (url) => { seen.push(url); return { ok: true, status: 200 }; }, host: "linux", env: { DEVBOX_TOKEN: "x" } });
  assert.deepEqual(ok.slice(0, 3), [
    { ok: true, line: "DEVBOX_TOKEN is set (devices.ios; the proxy's token)" },
    { ok: true, line: "remote proxy https://devbox/agent-device/ reachable (project ios)" },
    { ok: true, line: "agent-device ios via https://devbox/agent-device/: No blockers found. (project ios)" },
  ]);
  assert.deepEqual(seen, ["https://devbox/agent-device/health", "omniqa-doctor-ios remote https://devbox/agent-device/"]);
  const down = await checkDevice(ios, { runner: "remote", url: "https://devbox/agent-device" }, { connect: () => fakeContacts(), fetch: async () => { throw new Error("connect ECONNREFUSED"); }, host: "darwin", env: {} });
  assert.deepEqual(down, [
    { ok: false, line: "AGENT_DEVICE_DAEMON_AUTH_TOKEN is not set (devices.ios; the proxy's token)" },
    { ok: false, line: "remote proxy https://devbox/agent-device unreachable: connect ECONNREFUSED (project ios)" },
  ]);
  const http = await checkDevice(ios, { runner: "remote", url: "https://devbox/agent-device" }, { connect: () => fakeContacts(), fetch: async () => ({ ok: false, status: 502 }), host: "darwin", env: { AGENT_DEVICE_DAEMON_AUTH_TOKEN: "t" } });
  assert.deepEqual(http[1], { ok: false, line: "remote proxy https://devbox/agent-device unreachable: HTTP 502 (project ios)" });
});

test("a cloud runner names the credential, then checks through the provider; iOS local on Linux or Windows is a problem; Windows hosts get a notice", async () => {
  const cloud = await checkDevice(ios, { runner: "cloud", provider: "browserstack", tokenEnv: "BROWSERSTACK_ACCESS_KEY" }, { connect: (o) => { assert.equal(o.runner?.provider, "browserstack"); return fakeContacts(); }, host: "linux", env: {} });
  assert.deepEqual(cloud.slice(0, 2), [
    { ok: false, line: "BROWSERSTACK_ACCESS_KEY is not set (devices.ios; browserstack credential)" },
    { ok: true, line: "agent-device ios on browserstack: No blockers found. (project ios)" },
  ]);
  const unnamed = await checkDevice(ios, { runner: "cloud", provider: "limrun" }, { connect: () => fakeContacts(), host: "darwin", env: {} });
  assert.deepEqual(unnamed[0], { ok: undefined, line: "devices.ios.tokenEnv not set: agent-device reads limrun's own credentials from the environment (project ios)" });
  const linux = await checkDevice(ios, undefined, { connect: () => fakeContacts(), host: "linux" });
  assert.deepEqual(linux, [{ ok: false, line: "ios runs on macOS only: this host is Linux; set devices.ios.runner to remote (a Mac running agent-device proxy) or cloud (project ios)" }]);
  const windows = await checkDevice({ name: "android", platform: "android" }, undefined, { connect: () => fakeContacts(), host: "win32" });
  assert.deepEqual(windows[0], { ok: undefined, line: "agent-device does not document Windows hosts: Android through adb may work, iOS and macOS need a remote Mac or a cloud (project android)" });
  assert.equal(windows[1]?.line, "agent-device android: No blockers found. (project android)");
  const mac = await checkDevice({ name: "mac", platform: "macos" }, undefined, { connect: () => fakeContacts(), host: "win32" });
  assert.deepEqual(mac[1], { ok: false, line: "macos runs on macOS only: this host is Windows; set devices.macos.runner to remote (a Mac running agent-device proxy) or cloud (project mac)" });
});

