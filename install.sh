#!/usr/bin/env bash
# Installs OmniQA from this clone: the dependencies, the build, the Chrome for Testing build OmniQA pins (omniqa install),
# bin/omniqa and bin/agent-device (the device engine OmniQA pins, for native apps: agent-device doctor checks this machine).
# Run it again after `git pull`. --with-deps (a fresh Linux machine, CI) installs the system libraries Chrome needs, through
# sudo apt-get. Nothing is written outside the clone but Bun's cache and ~/.cache/omniqa/browsers.
set -eo pipefail
cd "$(dirname "$0")"
deps=
for arg in "$@"; do
  case "$arg" in
    --with-deps) deps=1 ;;
    *) echo "install.sh takes --with-deps only; the browsers come from omniqa install (Chrome for Testing) and omniqa install firefox. The WebKit tier is gone: every device descriptor, iPhones included, runs on the pinned Chrome's emulation (docs/reference.md, Mobile web); real iOS Safari runs on a simulator (docs/devices.md)." >&2; exit 2 ;;
  esac
done
command -v bun > /dev/null || { echo "OmniQA runs on Bun 1.4.5 or later, and bun is not on the PATH: install it from https://bun.com" >&2; exit 1; }
# Bun does not stop at engines.bun
bun -e 'const [a, b, c] = Bun.version.split(".").map(Number); process.exit(a > 1 || (a === 1 && (b > 4 || (b === 4 && c >= 5))) ? 0 : 1)' || { echo "OmniQA needs Bun 1.4.5 or later, not $(bun --version): run bun upgrade" >&2; exit 1; }
bun install --frozen-lockfile
bun run build
chmod +x packages/omniqa/dist/cli.js
mkdir -p bin
ln -sfn ../packages/omniqa/dist/cli.js bin/omniqa
# agent-device's own file asks for node: started through Bun here, it needs none on the machine. Written beside the name
# and moved onto it: the link an earlier install made there would take the lines into agent-device's file.
printf '%s\n' '#!/bin/sh' 'exec bun --no-env-file "$(dirname "$0")/../packages/device/node_modules/agent-device/bin/agent-device.mjs" "$@"' > bin/agent-device.tmp
chmod +x bin/agent-device.tmp
mv -f bin/agent-device.tmp bin/agent-device
bin/omniqa install ${deps:+--with-deps}
echo "omniqa $(bin/omniqa --version) installed: $PWD/bin/omniqa"
if [ "$(command -v omniqa || true)" != "$PWD/bin/omniqa" ]; then
  echo "Put it on your PATH: add this line to ~/.zshrc or ~/.bashrc and open a new terminal (or run it in this one):"
  echo "  export PATH=\"$PWD/bin:\$PATH\""
fi
echo "Then run omniqa doctor in any folder: it checks this machine, and inside a project the project."
