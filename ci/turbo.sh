#!/bin/sh
# Remapped source paths are part of Cargo's fingerprints. Use the image's
# build path even when GitLab checks out a fork under another group.
set -eu
if [ "${TIMESCOPE_TURBO:-}" != 1 ]; then
    echo "Use the Turbo image for the installer job." >&2
    exit 1
fi
if [ "$PWD" = /tmp/timescope ]; then
    exec python3 -B scripts/ci.py turbo
fi
root=$PWD
work=/tmp/timescope
revision=$(git rev-parse HEAD)
test -z "$(git status --porcelain)" || { echo "Expected a clean checkout" >&2; exit 1; }
mkdir "$work"
git init -q "$work"
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$root/.git" \
    git -C "$work" fetch -q --depth=1 "$root" "$revision"
git -C "$work" checkout -q --detach "$revision"
cd "$work"
python3 -B scripts/ci.py turbo
out=.qa/offline-ci
mkdir -p "$root/$out/packages" "$root/$out/timings"
mv -T "$out/packages/turbo" "$root/$out/packages/turbo"
mv "$out/timings/turbo.json" "$root/$out/timings/"
