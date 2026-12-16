import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { PACKAGE_DIR } from "../link.ts";

const USAGE = `omniqa update

  Updates this OmniQA to the newest release: says so when it is the newest, and otherwise downloads that release's
  install.sh and runs it on the folder this OmniQA is installed in, as the install line of docs/install.md does.
  OMNIQA_INSTALL names another install to update; OMNIQA_RELEASE_URL a folder that holds a release's files in place
  of the newest release's address.
`;

/** The newest release's files, which the install line reads too. */
const NEWEST = "https://github.com/iaros-iaros/omniqa/releases/latest/download";

/** A line out before the installer writes to the same output. */
const say = (line: string): Promise<void> => new Promise((done) => stdout.write(`${line}\n`, () => done()));

export async function update(args: string[], _cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    return 0;
  }
  if (args.length > 0) {
    stderr.write(`omniqa update: unknown argument ${args[0]}\n\n${USAGE}`);
    return 1;
  }
  const named = process.env.OMNIQA_INSTALL;
  const dir = named || resolve(PACKAGE_DIR, "..", "..");
  const pkg = join(dir, "packages", "omniqa", "package.json");
  // An install is known as the installer knows it: its Bun beside its package.
  if (!existsSync(join(dir, "bun")) || !existsSync(pkg)) {
    stderr.write(named ? `omniqa update: ${dir} (OMNIQA_INSTALL) holds no install of OmniQA: the install line of docs/install.md puts one there\n` : `omniqa update: this OmniQA runs from ${dir}, a clone and not an install: git pull and ./install.sh there update it\n`);
    return 1;
  }
  const current = (JSON.parse(readFileSync(pkg, "utf8")) as { version: string }).version;
  const url = `${process.env.OMNIQA_RELEASE_URL || NEWEST}/install.sh`;
  let script: string;
  try {
    const answer = await fetch(url);
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    script = await answer.text();
  } catch (err) {
    stderr.write(`omniqa update: could not download ${url}: ${(err as Error).message.split("\n")[0]}\n`);
    return 1;
  }
  // A release writes its version into its install.sh (scripts/build-release.sh), so the file says which release it installs.
  const newest = /^ {2}version=(\S+)$/m.exec(script)?.[1];
  if (newest === undefined) {
    stderr.write(`omniqa update: ${url} names no version to compare with ${current}\n`);
    return 1;
  }
  // ponytail: any version but the newest release's is replaced by it, as the install line would; compare them as semver if a release is ever taken back.
  if (newest === current) {
    await say(`omniqa ${current} is the latest`);
    return 0;
  }
  await say(`omniqa ${current} → ${newest}`);
  // The script on sh's stdin, as `curl … | sh` runs it, on the install this command updates.
  return new Promise((done) => {
    const child = spawn("sh", [], { env: { ...process.env, OMNIQA_INSTALL: dir }, stdio: ["pipe", "inherit", "inherit"] });
    child.on("error", (err) => {
      stderr.write(`omniqa update: could not start sh: ${err.message}\n`);
      done(1);
    });
    child.on("exit", (code) => done(code ?? 1));
    child.stdin.end(script);
  });
}
