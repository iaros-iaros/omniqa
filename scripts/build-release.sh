#!/usr/bin/env bash
# Builds the downloads of a release into <folder>: omniqa-<os>-<arch>.tar.gz for macOS and Linux, on ARM and Intel
# processors, and install.sh, the file of the one-line install (scripts/install-release.sh with this version written into
# it). .github/workflows/release.yml runs it and publishes the folder's files as a GitHub release.
#
# An archive is one folder, omniqa/, that needs nothing else on the machine:
#   bun                the Bun that packageManager names in package.json, as Bun's own release publishes it for the platform
#   packages/          the seven packages as built: each one's package.json and what its "files" names
#   node_modules/      their dependencies, as bun install --production lays them out from bun.lock
#   bin/               omniqa and agent-device: each starts that Bun on its own file
# Nothing in the packages or their dependencies is built for one platform, so the four archives differ in their Bun alone.
#
# Bun's binaries are downloaded from its release on GitHub and checked against scripts/bun.sha256, four lines of that
# release's SHASUMS256.txt: a change of the Bun in packageManager takes the new release's lines with it.
# ponytail: Bun's standard builds only. An x64 processor without AVX2 needs Bun's baseline build and Alpine its musl
# build: each would be one more archive here and one more case in install-release.sh.
#
# --host builds one archive, for this machine, around the Bun that runs this script, with no download: what
# scripts/smoke-install.sh installs.
#
# Usage: scripts/build-release.sh <folder> [--host]
set -eo pipefail
cd "$(dirname "$0")/.."
fail() { echo "build-release: $*" >&2; exit 1; }
# Linux has sha256sum, a Mac shasum.
sha256() { if command -v sha256sum > /dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
[ $# -ge 1 ] && [ "$1" != --host ] || fail "usage: scripts/build-release.sh <folder> [--host]"
mkdir -p "$1"
out="$(cd "$1" && pwd)"
if [ "${2:-}" = --host ]; then
  case "$(uname -s) $(uname -m)" in
    "Darwin arm64") targets=(darwin-arm64) ;;
    "Darwin x86_64") targets=(darwin-x64) ;;
    "Linux aarch64" | "Linux arm64") targets=(linux-arm64) ;;
    "Linux x86_64") targets=(linux-x64) ;;
    *) fail "no archive for $(uname -s) $(uname -m)" ;;
  esac
else
  [ $# -eq 1 ] || fail "usage: scripts/build-release.sh <folder> [--host]"
  targets=(darwin-arm64 darwin-x64 linux-arm64 linux-x64)
fi
version="$(bun -p 'require("./packages/omniqa/package.json").version')"
bun_version="$(bun -p 'require("./package.json").packageManager.split("@")[1]')"

bun run build
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
root="$stage/omniqa"
mkdir -p "$root/bin"
cp package.json bun.lock LICENSE NOTICE "$root/"
for package in packages/*/; do
  mkdir -p "$root/$package"
  cp "${package}package.json" "$root/$package"
  # What npm published of the package: the list is the package's own.
  for file in $(bun -p 'require(process.argv[1]).files.join("\n")' "$PWD/${package}package.json"); do
    mkdir -p "$root/$package$(dirname "$file")"
    cp -R "$package$file" "$root/$package$file"
  done
done
# The lockfile's versions and nothing else: no devDependencies, no script of a dependency.
(cd "$root" && bun install --production --frozen-lockfile --ignore-scripts)
# Only the install needed them: the folder is no workspace to work in.
rm "$root/package.json" "$root/bun.lock"

# A command of bin/: the Bun beside it on one file, wherever the command is called from, a link to it included.
launcher() {
  cat > "$root/bin/$1" <<EOF
#!/bin/sh
self=\$0
while [ -L "\$self" ]; do
  link=\$(readlink "\$self")
  case "\$link" in /*) self=\$link ;; *) self=\$(dirname "\$self")/\$link ;; esac
done
root=\$(cd "\$(dirname "\$self")/.." && pwd)
exec "\$root/bun" --no-env-file "\$root/$2" "\$@"
EOF
  chmod +x "$root/bin/$1"
}
launcher omniqa packages/omniqa/dist/cli.js
# agent-device's own file asks for node: started through Bun, it needs none on the machine.
launcher agent-device packages/device/node_modules/agent-device/bin/agent-device.mjs

for target in "${targets[@]}"; do
  if [ "${2:-}" = --host ]; then
    cp "$(bun -p process.execPath)" "$root/bun"
  else
    case "$target" in
      darwin-arm64) asset=bun-darwin-aarch64 ;;
      darwin-x64) asset=bun-darwin-x64 ;;
      linux-arm64) asset=bun-linux-aarch64 ;;
      linux-x64) asset=bun-linux-x64 ;;
    esac
    sum="$(grep "  $asset.zip\$" scripts/bun.sha256)" || fail "scripts/bun.sha256 has no line for $asset.zip"
    curl -fsSL --retry 3 -o "$stage/$asset.zip" "https://github.com/oven-sh/bun/releases/download/bun-v$bun_version/$asset.zip"
    (cd "$stage" && echo "$sum" | sha256 -c - > /dev/null) || fail "$asset.zip of Bun $bun_version is not the file scripts/bun.sha256 names: after a change of packageManager's Bun, take the four lines from that release's SHASUMS256.txt"
    unzip -q -o -j "$stage/$asset.zip" "$asset/bun" -d "$root"
  fi
  chmod +x "$root/bun"
  # Built on a Mac, the archive would carry the files' extended attributes, each a warning from Linux's tar, and a ._ file
  # for each file that has them.
  COPYFILE_DISABLE=1 tar --no-xattrs -czf "$out/omniqa-$target.tar.gz" -C "$stage" omniqa
done

# The installer of this release installs this release, from the repository that publishes it.
sed -e "s|^  version=.*|  version=$version|" ${GITHUB_REPOSITORY:+-e "s|^  repo=.*|  repo=$GITHUB_REPOSITORY|"} scripts/install-release.sh > "$out/install.sh"
grep -qx "  version=$version" "$out/install.sh" || fail "scripts/install-release.sh has no version= line to write $version into"
ls -l "$out"
