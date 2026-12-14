import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { stderr, stdout } from "node:process";
import { CHROME_VERSION, executablePath, FIREFOX_LINUX_DEPS, FIREFOX_VERSION, firefoxExecutablePath, installChrome, installFirefox, LINUX_DEPS, linuxDeps } from "@omniqa/browser";

const USAGE = `omniqa install [firefox] [--with-deps] [--force]

  Downloads the Chrome for Testing build this OmniQA pins (${CHROME_VERSION}) into ~/.cache/omniqa/browsers
  (OMNIQA_BROWSERS_PATH overrides the folder) and unpacks it; says so and does nothing when it is there.
  firefox      the pinned Firefox release (${FIREFOX_VERSION}) from archive.mozilla.org instead, for a project on a
               Firefox descriptor (optional; tar.xz on Linux, the dmg on macOS)
  --with-deps  on Linux, installs the shared libraries the browser needs through sudo apt-get (Ubuntu 22.04 to 26.04,
               Debian 12 and 13; elsewhere the list is printed); nothing to do on macOS
  --force      download again over an existing install
`;

type Browser = "chrome" | "firefox";

/** The apt line for this host (an update first, no recommends, sudo unless root), undefined off Linux or on a distribution the table does not know. */
export function depsCommand(platform: string, osRelease: string, root = process.getuid?.() === 0, browser: Browser = "chrome"): string | undefined {
  if (platform !== "linux") return undefined;
  const deps = linuxDeps(osRelease, browser);
  const sudo = root ? "" : "sudo ";
  return deps === undefined ? undefined : `${sudo}apt-get update && ${sudo}apt-get install -y --no-install-recommends ${deps.packages.join(" ")}`;
}

function run(command: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { stdio: "inherit" });
    child.on("error", () => resolve(1));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

export async function install(args: string[], _cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    return 0;
  }
  const unknown = args.find((a) => a !== "--with-deps" && a !== "--force" && a !== "firefox");
  if (unknown !== undefined) {
    stderr.write(`omniqa install: unknown argument ${unknown}\n\n${USAGE}`);
    return 1;
  }
  const browser: Browser = args.includes("firefox") ? "firefox" : "chrome";
  if (args.includes("--with-deps")) {
    if (process.platform === "linux") {
      // OMNIQA_OS_RELEASE: the tests point it at a file that is not there.
      const file = process.env.OMNIQA_OS_RELEASE ?? "/etc/os-release";
      const command = depsCommand("linux", existsSync(file) ? readFileSync(file, "utf8") : "", undefined, browser);
      if (command === undefined) {
        stdout.write(`omniqa install: this Linux is not in the table; ${browser === "firefox" ? "Firefox" : "Chrome"} needs the packages Ubuntu 24.04 calls ${((browser === "firefox" ? FIREFOX_LINUX_DEPS : LINUX_DEPS)["ubuntu24.04"] as string[]).join(" ")}\n`);
      } else {
        stdout.write(`omniqa install: ${command}\n`);
        const code = await run(command);
        if (code !== 0) {
          stderr.write(`omniqa install: apt-get exited ${code}\n`);
          return code;
        }
      }
    } else {
      stdout.write("omniqa install: nothing to install on macOS besides the browser\n");
    }
  }
  try {
    const log = (line: string): boolean => stdout.write(`${line}\n`);
    const result = browser === "firefox" ? await installFirefox({ force: args.includes("--force"), log }) : await installChrome({ force: args.includes("--force"), log });
    if (!result.installed) stdout.write(browser === "firefox" ? `firefox ${FIREFOX_VERSION} is installed: ${firefoxExecutablePath()}\n` : `chrome ${CHROME_VERSION} is installed: ${executablePath()}\n`);
    return 0;
  } catch (err) {
    stderr.write(`omniqa install: ${(err as Error).message}\n`);
    return 1;
  }
}
