import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHROME_VERSION, executablePath, FIREFOX_VERSION, firefoxExecutablePath } from "@omniqa/browser";
import { depsCommand } from "../src/commands/install.ts";
import { runCli } from "./helpers.ts";

/** The developer's cache when they chose one; the default otherwise (runCli strips the environment). */
const browsers = process.env.OMNIQA_BROWSERS_PATH === undefined ? {} : { OMNIQA_BROWSERS_PATH: process.env.OMNIQA_BROWSERS_PATH };

test("omniqa install says when the pinned Chrome is already there, refuses a value, and names the cache it uses", async () => {
  const r = await runCli(["install"], undefined, browsers);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, `chrome ${CHROME_VERSION} is installed: ${executablePath()}\n`);
  const bad = await runCli(["install", "--version", "1"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /omniqa install: unknown argument --version/);
  const help = await runCli(["install", "--help"]);
  assert.match(help.stdout, /omniqa install \[firefox\] \[--with-deps\] \[--force\]/);
  assert.match(help.stdout, /OMNIQA_BROWSERS_PATH/);
  // Only where the pinned Firefox is there already: the install would otherwise download it (the tests never reach the network).
  if (existsSync(firefoxExecutablePath())) {
    const firefox = await runCli(["install", "firefox"], undefined, browsers);
    assert.equal(firefox.code, 0, firefox.stdout + firefox.stderr);
    assert.equal(firefox.stdout, `firefox ${FIREFOX_VERSION} is installed: ${firefoxExecutablePath()}\n`);
  }
});

test("omniqa install interceptor is refused: there is no proxy to install any more", async () => {
  const r = await runCli(["install", "interceptor"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^omniqa install: unknown argument interceptor\n\nomniqa install \[firefox\] \[--with-deps\] \[--force\]\n/);
});

test("depsCommand is the apt line of the distribution, a note elsewhere", () => {
  assert.equal(depsCommand("linux", 'ID=ubuntu\nVERSION_ID="24.04"\n', true), "apt-get update && apt-get install -y --no-install-recommends libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2");
  assert.equal(depsCommand("linux", 'ID=ubuntu\nVERSION_ID="24.04"\n', false), "sudo apt-get update && sudo apt-get install -y --no-install-recommends libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2");
  assert.equal(depsCommand("linux", "ID=arch\n"), undefined);
  assert.equal(depsCommand("darwin", ""), undefined);
});

test("install --with-deps on an unknown Linux prints the Ubuntu 24.04 list for the reader instead of running apt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-osr-"));
  const r = await runCli(["install", "--with-deps"], undefined, { ...browsers, OMNIQA_OS_RELEASE: join(dir, "missing") });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, process.platform === "linux" ? /omniqa install: this Linux is not in the table; Chrome needs the packages Ubuntu 24\.04 calls libasound2t64/ : /nothing to install on macOS/);
});
