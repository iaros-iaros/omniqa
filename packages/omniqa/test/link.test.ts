import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkOmniqa } from "../src/link.ts";
import { pkgDir, runCli } from "./helpers.ts";

test("linkOmniqa links node_modules/omniqa to the running package once, replaces a link to a clone that moved and never touches a real directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-link-"));
  const link = join(dir, "node_modules", "omniqa");
  assert.equal(await linkOmniqa(dir), link);
  assert.equal(await realpath(link), await realpath(pkgDir));
  assert.deepEqual(await readdir(join(dir, "node_modules")), ["omniqa"], "the package alone: no command of the folder's own, since .mcp.json starts the omniqa on the PATH");
  assert.equal(await linkOmniqa(dir), undefined, "omniqa resolves from the folder now");

  const moved = await mkdtemp(join(tmpdir(), "omniqa-moved-"));
  await rm(link);
  await symlink(moved, link);
  await rm(moved, { recursive: true });
  assert.equal(await linkOmniqa(dir), link, "a dangling link is replaced");
  assert.equal(await realpath(link), await realpath(pkgDir));

  const other = await mkdtemp(join(tmpdir(), "omniqa-link-"));
  await mkdir(join(other, "node_modules", "omniqa"), { recursive: true });
  await writeFile(join(other, "node_modules", "omniqa", "README"), "someone else's\n");
  await assert.rejects(linkOmniqa(other));
  assert.ok(existsSync(join(other, "node_modules", "omniqa", "README")), "a real directory is never removed");
});

test("linkOmniqa makes the project's link follow the omniqa that runs: a link to another install is replaced, a parent's is passed by, the project's own installed package stays", async () => {
  // Another OmniQA on the machine (an older global install): its package still resolves, and a test file would import its omniqa/test.
  const old = await mkdtemp(join(tmpdir(), "omniqa-old-"));
  await writeFile(join(old, "package.json"), '{ "name": "omniqa", "version": "0.0.1" }\n');
  const dir = await mkdtemp(join(tmpdir(), "omniqa-link-"));
  const link = join(dir, "node_modules", "omniqa");
  await mkdir(join(dir, "node_modules"));
  await symlink(old, link);
  assert.equal(await linkOmniqa(dir), link, "the link follows the omniqa that runs");
  assert.equal(await realpath(link), await realpath(pkgDir));
  assert.ok(existsSync(join(old, "package.json")), "the other install is not touched");

  // A parent folder's link to the other install: the project gets a link of its own, which a resolver finds first.
  const parent = await mkdtemp(join(tmpdir(), "omniqa-link-"));
  await mkdir(join(parent, "node_modules"));
  await symlink(old, join(parent, "node_modules", "omniqa"));
  await mkdir(join(parent, "qa"));
  assert.equal(await linkOmniqa(join(parent, "qa")), join(parent, "qa", "node_modules", "omniqa"));
  assert.equal(await realpath(join(parent, "qa", "node_modules", "omniqa")), await realpath(pkgDir));
  assert.equal(await realpath(join(parent, "node_modules", "omniqa")), await realpath(old), "the parent's link stays");

  // A parent's link to the omniqa that runs (the image's /node_modules/omniqa): nothing to do, and a link in the folder that leads nowhere here stays the other machine's.
  const shared = await mkdtemp(join(tmpdir(), "omniqa-link-"));
  await mkdir(join(shared, "node_modules"));
  await symlink(pkgDir, join(shared, "node_modules", "omniqa"));
  await mkdir(join(shared, "app", "node_modules"), { recursive: true });
  await symlink("/a/path/of/another/machine", join(shared, "app", "node_modules", "omniqa"));
  assert.equal(await linkOmniqa(join(shared, "app")), undefined);
  assert.equal(await readlink(join(shared, "app", "node_modules", "omniqa")), "/a/path/of/another/machine");

  // omniqa installed into the project as a package: a real folder, the project's own choice.
  const own = await mkdtemp(join(tmpdir(), "omniqa-link-"));
  await mkdir(join(own, "node_modules", "omniqa"), { recursive: true });
  await writeFile(join(own, "node_modules", "omniqa", "package.json"), '{ "name": "omniqa", "version": "0.0.1" }\n');
  assert.equal(await linkOmniqa(own), undefined);
  assert.equal(JSON.parse(await readFile(join(own, "node_modules", "omniqa", "package.json"), "utf8")).version, "0.0.1");
});

test("omniqa init in an empty folder writes a module package.json, ignores node_modules and links omniqa, so a test importing omniqa/test runs; any later command relinks a removed link", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-link-"));
  const r = await runCli(["init", "--yes", "--name", "Linked"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // The listing is columns wrapped to the width: compared with its whitespace flattened.
  assert.match(r.stdout.replace(/\s+/g, " "), / package\.json private, type module: the config and the tests are ES modules node_modules\/omniqa → \S+ linked: the config and the tests import omniqa from it /);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "package.json"), "utf8")), { private: true, type: "module" });
  assert.match(await readFile(join(dir, ".gitignore"), "utf8"), /^node_modules\/$/m);
  await writeFile(join(dir, "tests", "a.e2e.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("a: a page renders", async ({ page }) => {\n  await page.setContent("<h1>hi</h1>");\n  await expect(page.getByRole("heading")).toHaveText("hi");\n});\n');
  const t = await runCli(["test"], dir);
  assert.equal(t.code, 0, t.stdout + t.stderr);
  assert.match(t.stdout, /1 passed/);

  await rm(join(dir, "node_modules", "omniqa"));
  const s = await runCli(["status"], dir);
  assert.equal(s.code, 0, s.stdout + s.stderr);
  assert.match(s.stderr, /^omniqa: linked node_modules\/omniqa to [^\n]+ \(the omniqa you run\)$/m);
  assert.ok(existsSync(join(dir, "node_modules", "omniqa", "package.json")));
});

test("init keeps a package.json it did not write and says the tests need type module", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-link-"));
  await writeFile(join(dir, "package.json"), '{ "name": "product" }\n');
  const r = await runCli(["init", "--yes"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(await readFile(join(dir, "package.json"), "utf8"), '{ "name": "product" }\n');
  assert.match(r.stdout.replace(/\s+/g, " "), / To do nothing here stops init .*\d package\.json is kept, but it has no "type": "module": add it, or keep the OmniQA project in a folder of its own \(qa\/\); the tests are ES modules /, "a thing to do, so among the numbered ones and not among what was written");
});
