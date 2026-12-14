#!/bin/sh
# Installs OmniQA on a machine that has curl and tar and nothing else of it: the one line of docs/install.md,
#   curl -fsSL https://github.com/iaros-iaros/omniqa/releases/latest/download/install.sh | sh
# A release publishes this file as install.sh with its own version written into it (scripts/build-release.sh), so the file
# of a release installs that release: the address with download/v<version> in place of latest/download holds a machine
# on one version. As it is in the repository, with no version, it installs the newest release.
#
# It downloads the release's archive for this machine (omniqa-<os>-<arch>.tar.gz: Bun and OmniQA's files), starts the
# OmniQA in it once, and only then puts it in ~/.omniqa (OMNIQA_INSTALL names another folder) in place of the files an
# earlier install put there; what else is in the folder stays. Then ~/.omniqa/bin (omniqa, agent-device) goes on the PATH:
# a line in the startup file of zsh or bash, or the job's PATH file in GitHub Actions. Nothing else on the machine changes.
# Run again, it updates. OMNIQA_RELEASE_URL names a folder that holds the archives in place of the release's address.
set -eu

fail() {
  echo "omniqa: $*" >&2
  exit 1
}

# In a function that the last line calls: a download that broke off half way runs none of it.
main() {
  repo=iaros-iaros/omniqa
  version=
  dir=${OMNIQA_INSTALL:-$HOME/.omniqa}

  case "$(uname -s) $(uname -m)" in
    "Darwin arm64") target=darwin-arm64 ;;
    "Darwin x86_64") target=darwin-x64 ;;
    "Linux aarch64" | "Linux arm64") target=linux-arm64 ;;
    "Linux x86_64") target=linux-x64 ;;
    *) fail "there is no download for $(uname -s) $(uname -m): OmniQA runs on macOS and Linux, on ARM and Intel processors (on Windows, under WSL 2)" ;;
  esac
  archive=omniqa-$target.tar.gz

  # A folder with something else in it is somebody's (a project made in the home folder keeps its state in a .omniqa,
  # and /usr/local can hold a link named omniqa): an install is known by its Bun and its package, and nothing else is
  # replaced.
  if [ -e "$dir" ] && [ -n "$(ls -A "$dir")" ] && { [ ! -f "$dir/bun" ] || [ ! -f "$dir/packages/omniqa/package.json" ]; }; then
    fail "$dir is there and holds no OmniQA: move it away, or name another folder (OMNIQA_INSTALL=<folder>)"
  fi

  # ponytail: the archive is taken as the address serves it, over https, from the release this file came from. A file of
  # sums published beside the archives, and checked here, would also catch an archive changed after the release.
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/omniqa.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  if [ -n "${OMNIQA_RELEASE_URL:-}" ]; then
    url=$OMNIQA_RELEASE_URL/$archive
    curl -fsSL "$url" -o "$tmp/$archive" || fail "could not download $url"
  else
    if [ -n "$version" ]; then from=download/v$version; else from=latest/download; fi
    url=https://github.com/$repo/releases/$from/$archive
    # A private repository answers a download without a login like a file that is not there: gh has the login. Its input
    # is closed, since the rest of this file may still be on its way down the same pipe.
    curl -fsSL "$url" -o "$tmp/$archive" || {
      command -v gh > /dev/null && gh release download ${version:+"v$version"} --repo "$repo" --pattern "$archive" --dir "$tmp" < /dev/null
    } || fail "could not download $url
  if the repository is private, its files need a login: install gh (cli.github.com), run gh auth login, then this line again"
  fi

  # The files are the installing user's, root's too: not the owner's that the archive names.
  tar -xzf "$tmp/$archive" -C "$tmp" --no-same-owner
  # Started before anything is replaced: an OmniQA that cannot run here (a processor or a system its Bun does not take)
  # leaves the one that was there.
  installed=$("$tmp/omniqa/bin/omniqa" --version < /dev/null) || fail "the OmniQA of $url does not start on this machine: what it said is above"

  mkdir -p "$dir"
  for entry in "$tmp"/omniqa/*; do
    rm -rf "${dir:?}/$(basename "$entry")"
    mv "$entry" "$dir/"
  done
  echo "omniqa $installed installed in $dir"

  case "$dir" in
    "$HOME"/*) line="export PATH=\"\$HOME${dir#"$HOME"}/bin:\$PATH\"" ;;
    *) line="export PATH=\"$dir/bin:\$PATH\"" ;;
  esac
  case ":$PATH:" in
    *":$dir/bin:"*) ;;
    *)
      if [ -n "${GITHUB_PATH:-}" ]; then
        echo "$dir/bin" >> "$GITHUB_PATH"
        echo "The steps after this one have it on their PATH; in this step it is $dir/bin/omniqa"
      else
        case "${SHELL:-}" in
          */zsh) rc=${ZDOTDIR:-$HOME}/.zshrc ;;
          # A terminal on macOS starts bash as a login shell, which reads .bash_profile and not .bashrc.
          */bash) if [ "$(uname -s)" = Darwin ]; then rc=$HOME/.bash_profile; else rc=$HOME/.bashrc; fi ;;
          *) rc= ;;
        esac
        if [ -z "$rc" ]; then
          echo "Put it on your PATH: add this line to your shell's startup file, and run it in this terminal:"
        else
          grep -qF "$line" "$rc" 2> /dev/null || printf '\n# omniqa\n%s\n' "$line" >> "$rc"
          echo "$rc puts it on your PATH from the next terminal on; in this one, run:"
        fi
        echo "  $line"
      fi
      ;;
  esac
  echo "Next:"
  echo "  omniqa install    # the Chrome for Testing build OmniQA pins (on Linux, omniqa install --with-deps adds the libraries it needs)"
  echo "  omniqa doctor     # checks this machine"
}

main "$@"
