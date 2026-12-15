#!/bin/sh
# Run from the connected checkout. Export only the image that passed a cold build.
set -eu
cd "$(dirname "$0")/.."
if [ -n "$(git status --porcelain)" ]; then
    echo "Commit or set aside changes before exporting the image." >&2
    exit 1
fi
revision=$(git rev-parse HEAD)
tag="timescope-quick:$(git rev-parse --short=12 HEAD)"
out="$PWD/.qa/exports/$revision"
mkdir -p "$(dirname "$out")"
if [ -e "$out" ]; then
    echo "Export already exists at $out" >&2
    exit 1
fi
tmp=$(mktemp -d "$PWD/.qa/exports/build.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
# Use tracked files only, including a real Git identity for scripts/ci.py.
src="$tmp/source"
git init -q "$src"
git -C "$src" fetch -q --depth=1 "$PWD" "$revision"
git -C "$src" checkout -q --detach "$revision"
docker build --platform linux/amd64 --file "$src/ci/Dockerfile" --target quick \
    --tag "$tag" --iidfile "$tmp/image" "$src"
image=$(cat "$tmp/image")
docker run --rm --pull=never --network=none --platform linux/amd64 \
    --env CI_COMMIT_SHA="$revision" --env TS_TARGET=quick \
    --mount "type=bind,src=$src,dst=/source,readonly" \
    --entrypoint /bin/sh "$image" -ec '
        cp -R /source /tmp/timescope
        cd /tmp/timescope
        git config --global --add safe.directory "$PWD"
        python3 -B scripts/ci.py quick
    '
test "$(docker image inspect --format '{{.Id}}' "$tag")" = "$image"
mkdir "$tmp/export"
cd "$tmp/export"
docker save -o timescope-quick.tar "$tag"
sha256sum timescope-quick.tar > timescope-quick.tar.sha256
mv -T "$tmp/export" "$out"
echo "Verified $tag for $revision. Transfer the two files in $out"
