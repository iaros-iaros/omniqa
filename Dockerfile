# syntax=docker/dockerfile:1
# The image of omniqa serve that each release publishes as ghcr.io/iaros-iaros/omniqa:<version> and :latest
# (.github/workflows/release.yml), which the .omniqa/serve/compose.yaml of omniqa init runs: the release's own download for
# Linux (OmniQA with its Bun), the pinned Chrome for Testing with the system libraries it needs, git, and fonts for every
# script (Noto, with CJK and color emoji; Liberation, metric-compatible with Arial, Times New Roman and Courier New). The
# project's folder is mounted at /app. Built for Intel and AMD (linux/amd64) and ARM (linux/arm64) processors.
# The folder it is built in holds a release's Linux archives (omniqa-linux-x64.tar.gz, omniqa-linux-arm64.tar.gz), of
# which each platform's image takes its own. By hand, for this machine's processor:
#   scripts/build-release.sh <folder> && docker build -t omniqa -f Dockerfile <folder>
FROM ubuntu:26.04
# Docker's name of the platform the image is built for: amd64 or arm64.
ARG TARGETARCH
ENV OMNIQA_BROWSERS_PATH=/opt/omniqa/browsers PATH=/opt/omniqa/bin:$PATH
# The archives are read from the build's folder where they are, and none becomes a layer of the image.
# Ubuntu smooths text for the sub-pixels of an LCD screen, which colours the edges of the letters in a capture. The image
# takes fontconfig's grey smoothing in its place, as the images built on Debian had it: a page matches the baseline an
# earlier image took, and its capture looks the same on any screen.
RUN --mount=type=bind,target=/release \
    apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git fonts-liberation fonts-noto-cjk fonts-noto-color-emoji fonts-noto-core \
 && tar -xzf "/release/omniqa-linux-$([ "$TARGETARCH" = amd64 ] && echo x64 || echo "$TARGETARCH").tar.gz" -C /opt --no-same-owner \
 && omniqa install --with-deps \
 && rm /etc/fonts/conf.d/10-sub-pixel-rgb.conf && ln -s /usr/share/fontconfig/conf.avail/10-sub-pixel-none.conf /etc/fonts/conf.d/ \
 && mkdir /node_modules && ln -s /opt/omniqa/packages/omniqa /node_modules/omniqa \
 && rm -rf /var/lib/apt/lists/*
# /node_modules/omniqa: the project's config imports omniqa, and from /app it resolves there, so omniqa leaves alone the
# node_modules/omniqa link that omniqa init made on the machine that shares the folder (one of its paths, not the image's).
# omniqa runs as the owner of the mounted folder, so what it writes there (baselines, reports, commits) stays the owner's on
# a Linux machine; a folder root owns (Docker Desktop shows every mounted file as root's) keeps root.
COPY --chmod=755 <<'EOF' /usr/local/bin/as-owner
#!/bin/sh
set -e
owner=$(stat -c %u:%g .)
[ "$owner" = 0:0 ] && exec "$@"
export HOME=/tmp
exec setpriv --reuid="${owner%:*}" --regid="${owner#*:}" --clear-groups "$@"
EOF
WORKDIR /app
ENTRYPOINT ["as-owner"]
# The reports bind every address of the container: compose.yaml publishes them on the machine's 127.0.0.1 alone.
CMD ["omniqa", "serve", "--report-host", "0.0.0.0"]
