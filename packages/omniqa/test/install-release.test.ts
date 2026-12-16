// scripts/install-release.sh, the file a release publishes as install.sh: run as `curl … | sh` runs it (the script on sh's
// stdin), in a home folder of the test's own, against a folder of archives where a release's files would be; and omniqa
// update, which downloads the newest release's install.sh and runs it so. The archive is
// a stand-in whose omniqa answers --version alone: what the real one holds is scripts/build-release.sh's, which
// scripts/smoke-install.sh installs and runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { pkgDir, runCli, type Run } from "./helpers.ts";

const SCRIPT = join(pkgDir, "..", "..", "scripts", "install-release.sh");
/** The archive this machine takes. */
const ARCHIVE = `omniqa-${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}.tar.gz`;
const PATH_LINE = 'export PATH="$HOME/.omniqa/bin:$PATH"';

/** An executable file. */
async function command(file: string, lines: string[]): Promise<void> {
  await writeFile(file, ["#!/bin/sh", ...lines, ""].join("\n"));
  await chmod(file, 0o755);
}

/** A folder as a release holds its files: this machine's archive, whose omniqa runs `answer` (by default it prints `version`). */
async function release(version: string, answer = `echo ${version}`): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-release-"));
  await mkdir(join(dir, "omniqa", "bin"), { recursive: true });
  await command(join(dir, "omniqa", "bin", "omniqa"), [answer]);
  await command(join(dir, "omniqa", "bun"), []);
  await mkdir(join(dir, "omniqa", "packages", "omniqa"), { recursive: true });
  await writeFile(join(dir, "omniqa", "packages", "omniqa", "package.json"), JSON.stringify({ name: "omniqa", version }));
  await writeFile(join(dir, "omniqa", "NOTICE"), `of ${version}\n`);
  await promisify(execFile)("tar", ["-czf", ARCHIVE, "omniqa"], { cwd: dir });
  return dir;
}

/** The installer as the one line runs it, with nothing of this machine in its environment but the system's commands. */
function install(dir: string, env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn("sh", [], { env: { HOME: dir, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", TMPDIR: join(dir, "tmp"), ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("exit", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    void readFile(SCRIPT).then((script) => child.stdin.end(script));
  });
}

/** A home folder with a temp folder in it, so a test sees what the installer left there. */
async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-home-"));
  await mkdir(join(dir, "tmp"));
  return dir;
}

const versionOf = async (dir: string): Promise<string> => (await promisify(execFile)(join(dir, ".omniqa", "bin", "omniqa"), ["--version"])).stdout.trim();

test("the installer unpacks this machine's archive as ~/.omniqa, puts its bin folder on the PATH of the shell's startup file and says what is next; run again it updates", async () => {
  const dir = await home();
  const first = await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.0")).href });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.equal(await versionOf(dir), "1.0.0");
  assert.equal(await readFile(join(dir, ".zshrc"), "utf8"), `\n# omniqa\n${PATH_LINE}\n`);
  assert.match(first.stdout, new RegExp(`^omniqa 1\\.0\\.0 installed in ${dir}/\\.omniqa\n`));
  assert.ok(first.stdout.includes(`${dir}/.zshrc puts it on your PATH from the next terminal on; in this one, run:\n  ${PATH_LINE}\n`), first.stdout);
  assert.match(first.stdout, /\nNext:\n {2}omniqa install {4}# [^\n]+\n {2}omniqa doctor {5}# [^\n]+\n$/);
  assert.deepEqual(await readdir(join(dir, "tmp")), [], "nothing of the download stays behind");

  // An update: the files the archive brings replace the ones that were there, and what else is in the folder stays.
  await writeFile(join(dir, ".omniqa", "mine.txt"), "kept\n");
  const second = await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.1")).href });
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.equal(await versionOf(dir), "1.0.1");
  assert.equal(await readFile(join(dir, ".omniqa", "NOTICE"), "utf8"), "of 1.0.1\n");
  assert.equal(await readFile(join(dir, ".omniqa", "mine.txt"), "utf8"), "kept\n");
  assert.equal(await readFile(join(dir, ".zshrc"), "utf8"), `\n# omniqa\n${PATH_LINE}\n`, "the line is written once");

  // With the folder on the PATH there is nothing to say about it.
  const third = await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.2")).href, PATH: `${dir}/.omniqa/bin:/usr/bin:/bin` });
  assert.equal(third.code, 0, third.stdout + third.stderr);
  assert.match(third.stdout, /^omniqa 1\.0\.2 installed in [^\n]+\nNext:\n/);
});

test("the installer writes bash's startup file of the platform, leaves another shell's alone with the line to add, and takes another folder", async () => {
  const dir = await home();
  const url = pathToFileURL(await release("1.0.0")).href;
  assert.equal((await install(dir, { OMNIQA_RELEASE_URL: url, SHELL: "/bin/bash" })).code, 0);
  assert.equal(await readFile(join(dir, process.platform === "darwin" ? ".bash_profile" : ".bashrc"), "utf8"), `\n# omniqa\n${PATH_LINE}\n`);

  const fish = await home();
  const r = await install(fish, { OMNIQA_RELEASE_URL: url, SHELL: "/usr/bin/fish" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual((await readdir(fish)).toSorted(), [".omniqa", "tmp"], "no startup file is written for a shell the installer does not know");
  assert.ok(r.stdout.includes(`Put it on your PATH: add this line to your shell's startup file, and run it in this terminal:\n  ${PATH_LINE}\n`), r.stdout);

  const other = await home();
  const o = await install(other, { OMNIQA_RELEASE_URL: url, OMNIQA_INSTALL: join(other, "tools", "omniqa") });
  assert.equal(o.code, 0, o.stdout + o.stderr);
  assert.ok(existsSync(join(other, "tools", "omniqa", "bin", "omniqa")));
  assert.equal(await readFile(join(other, ".zshrc"), "utf8"), `\n# omniqa\nexport PATH="$HOME/tools/omniqa/bin:$PATH"\n`);
});

test("in a GitHub Actions job the installer adds the folder to the job's PATH file and writes no startup file", async () => {
  const dir = await home();
  const githubPath = join(dir, "github-path");
  await writeFile(githubPath, "/somewhere/else\n");
  const r = await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.0")).href, GITHUB_PATH: githubPath });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(await readFile(githubPath, "utf8"), `/somewhere/else\n${dir}/.omniqa/bin\n`);
  assert.ok(!existsSync(join(dir, ".zshrc")));
  assert.ok(r.stdout.includes(`The steps after this one have it on their PATH; in this step it is ${dir}/.omniqa/bin/omniqa\n`), r.stdout);
});

test("the installer leaves alone a folder that is there and holds no OmniQA", async () => {
  const dir = await home();
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, ".omniqa", "product.yaml"), "name: Mine\n");
  const r = await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.0")).href });
  assert.equal(r.code, 1);
  assert.equal(r.stderr, `omniqa: ${dir}/.omniqa is there and holds no OmniQA: move it away, or name another folder (OMNIQA_INSTALL=<folder>)\n`);
  assert.deepEqual(await readdir(join(dir, ".omniqa")), ["product.yaml"]);
  assert.ok(!existsSync(join(dir, ".zshrc")));

  // A folder of commands with an omniqa among them (a link somebody made, say in /usr/local) is no install either: its
  // bin folder would go with the old install's.
  const local = join(dir, "local");
  await mkdir(join(local, "bin"), { recursive: true });
  await command(join(local, "bin", "omniqa"), ["echo 0.9.0"]);
  await command(join(local, "bin", "other"), ["echo other"]);
  const commands = await install(dir, { OMNIQA_INSTALL: local, OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.0")).href });
  assert.equal(commands.code, 1);
  assert.equal(commands.stderr, `omniqa: ${local} is there and holds no OmniQA: move it away, or name another folder (OMNIQA_INSTALL=<folder>)\n`);
  assert.deepEqual((await readdir(join(local, "bin"))).toSorted(), ["omniqa", "other"]);
  assert.deepEqual(await readdir(local), ["bin"]);
});

test("a download that fails, and an OmniQA that does not start on the machine, leave the one that was there", async () => {
  const dir = await home();
  assert.equal((await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.0")).href })).code, 0);
  const nowhere = pathToFileURL(await mkdtemp(join(tmpdir(), "omniqa-release-"))).href;
  const missing = await install(dir, { OMNIQA_RELEASE_URL: nowhere });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, new RegExp(`omniqa: could not download ${nowhere}/${ARCHIVE.replaceAll(".", "\\.")}\n$`));
  assert.equal(await versionOf(dir), "1.0.0");

  const broken = await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.1", "echo 'Illegal instruction' >&2; exit 132")).href });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /^Illegal instruction\nomniqa: the OmniQA of [^\n]+ does not start on this machine: what it said is above\n$/);
  assert.equal(await versionOf(dir), "1.0.0");
  assert.deepEqual(await readdir(join(dir, "tmp")), []);
});

test("where the plain download is refused, as a private repository's is, the installer downloads through gh", async () => {
  const dir = await home();
  const files = await release("1.0.0");
  const bin = await mkdtemp(join(tmpdir(), "omniqa-bin-"));
  // curl answers as it does to a 404 with -f; gh notes how it was called and puts the archive where --dir says.
  await command(join(bin, "curl"), ['echo "curl: (22) The requested URL returned error: 404" >&2', `echo "$*" > ${join(bin, "curl.args")}`, "exit 22"]);
  await command(join(bin, "gh"), [`echo "$*" > ${join(bin, "gh.args")}`, 'while [ "$1" != --dir ]; do shift; done', `cp ${join(files, ARCHIVE)} "$2/"`]);
  const r = await install(dir, { PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(await versionOf(dir), "1.0.0");
  assert.match(await readFile(join(bin, "curl.args"), "utf8"), new RegExp(` https://github\\.com/iaros-iaros/omniqa/releases/latest/download/${ARCHIVE.replaceAll(".", "\\.")} `));
  assert.match(await readFile(join(bin, "gh.args"), "utf8"), new RegExp(`^release download --repo iaros-iaros/omniqa --pattern ${ARCHIVE.replaceAll(".", "\\.")} --dir \\S+\n$`));

  // Without gh the refusal is the answer, with what a private repository needs.
  await command(join(bin, "gh"), ["exit 127"]);
  const none = await install(await home(), { PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(none.code, 1);
  assert.match(none.stderr, /omniqa: could not download https:\/\/github\.com\/[^\n]+\n {2}if the repository is private, its files need a login: install gh \(cli\.github\.com\), run gh auth login, then this line again\n$/);
});

test("a machine OmniQA has no download for is told which machines it runs on", async () => {
  const dir = await home();
  const bin = await mkdtemp(join(tmpdir(), "omniqa-bin-"));
  await command(join(bin, "uname"), ['[ "$1" = -s ] && echo SunOS || echo sun4v']);
  const r = await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.0")).href, PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(r.code, 1);
  assert.equal(r.stderr, "omniqa: there is no download for SunOS sun4v: OmniQA runs on macOS and Linux, on ARM and Intel processors (on Windows, under WSL 2)\n");
  assert.ok(!existsSync(join(dir, ".omniqa")));
});

/** A release's folder as scripts/build-release.sh writes it: the archive, and the repository's installer with the version in it. */
async function published(version: string): Promise<string> {
  const dir = await release(version);
  await writeFile(join(dir, "install.sh"), (await readFile(SCRIPT, "utf8")).replace(/^ {2}version=.*$/m, `  version=${version}`));
  return dir;
}

/** omniqa update on the install in the home folder `dir`, with the release in `from` as the newest: that folder's startup file in place of this machine's. */
const update = (dir: string, from: string, env: NodeJS.ProcessEnv = {}): Promise<Run> =>
  runCli(["update"], dir, { HOME: dir, ZDOTDIR: dir, SHELL: "/bin/zsh", TMPDIR: join(dir, "tmp"), OMNIQA_INSTALL: join(dir, ".omniqa"), OMNIQA_RELEASE_URL: pathToFileURL(from).href, ...env });

test("omniqa update runs the newest release's installer on the install it updates, and says so when that install is the newest", async () => {
  const dir = await home();
  assert.equal((await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.0")).href })).code, 0);
  const newest = await published("1.0.1");
  const r = await update(dir, newest);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^omniqa 1\\.0\\.0 → 1\\.0\\.1\\nomniqa 1\\.0\\.1 installed in ${dir}/\\.omniqa\\n`));
  assert.equal(await versionOf(dir), "1.0.1");
  const again = await update(dir, newest);
  assert.deepEqual([again.code, again.stdout, again.stderr], [0, "omniqa 1.0.1 is the latest\n", ""]);
});

test("omniqa update changes nothing where it cannot: a clone, a folder that holds no install, a release it cannot download or that names no version", async () => {
  const dir = await home();
  assert.equal((await install(dir, { OMNIQA_RELEASE_URL: pathToFileURL(await release("1.0.0")).href })).code, 0);
  const root = join(pkgDir, "..", "..");
  const clone = await runCli(["update"], dir, { HOME: dir });
  assert.deepEqual([clone.code, clone.stderr], [1, `omniqa update: this OmniQA runs from ${root}, a clone and not an install: git pull and ./install.sh there update it\n`]);
  const empty = await mkdtemp(join(tmpdir(), "omniqa-none-"));
  const none = await update(dir, await published("1.0.1"), { OMNIQA_INSTALL: empty });
  assert.deepEqual([none.code, none.stderr], [1, `omniqa update: ${empty} (OMNIQA_INSTALL) holds no install of OmniQA: the install line of docs/install.md puts one there\n`]);
  const bare = await release("1.0.1");
  const missing = await update(dir, bare);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, new RegExp(`^omniqa update: could not download ${pathToFileURL(bare).href}/install\\.sh: ENOENT[^\\n]*\\n$`));
  await writeFile(join(bare, "install.sh"), await readFile(SCRIPT, "utf8"));
  const unnamed = await update(dir, bare);
  assert.deepEqual([unnamed.code, unnamed.stderr], [1, `omniqa update: ${pathToFileURL(bare).href}/install.sh names no version to compare with 1.0.0\n`]);
  assert.equal(await versionOf(dir), "1.0.0");
});
