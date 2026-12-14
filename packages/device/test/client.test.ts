import { test } from "node:test";
import assert from "node:assert/strict";
import { clientConfig } from "../src/client.ts";

test("clientConfig maps a runner to agent-device's client config: nothing for local, the proxy url and token for remote, the provider for cloud", () => {
  assert.deepEqual(clientConfig({ session: "s", cwd: "/p" }), { session: "s", cwd: "/p" });
  assert.deepEqual(clientConfig({ session: "s", runner: { runner: "local" } }), { session: "s" });
  assert.deepEqual(clientConfig({ session: "s", runner: { runner: "remote", url: "https://mac/agent-device" }, env: { AGENT_DEVICE_DAEMON_AUTH_TOKEN: "t1" } }), { session: "s", daemonBaseUrl: "https://mac/agent-device", daemonAuthToken: "t1" });
  assert.deepEqual(clientConfig({ session: "s", runner: { runner: "remote", url: "https://vps/agent-device", tokenEnv: "VPS_TOKEN" }, env: { VPS_TOKEN: "t2", AGENT_DEVICE_DAEMON_AUTH_TOKEN: "no" } }), { session: "s", daemonBaseUrl: "https://vps/agent-device", daemonAuthToken: "t2" });
  assert.deepEqual(clientConfig({ session: "s", runner: { runner: "cloud", provider: "browserstack", tokenEnv: "BROWSERSTACK_ACCESS_KEY" }, env: {} }), { session: "s", leaseProvider: "browserstack" });
});
