#!/bin/bash
# Exercise the GitLab command from an unrelated path with no outside caches.
set -euo pipefail
cd "$(dirname "$0")/.."
image=${1:?supply a local image ID}
log=$(mktemp)
trap 'rm -f "$log"' EXIT
docker run --rm --pull=never --network=none --platform linux/amd64 \
    --env CI_COMMIT_SHA="$(git rev-parse HEAD)" --env TS_TARGET=quick \
    --mount "type=bind,src=$PWD,dst=/source,readonly" \
    --entrypoint /bin/bash "$image" -ec '
        if [ "${TIMESCOPE_TURBO:-}" = 1 ]; then
            test -z "$(find /opt/timescope/precompiled -iname "*.exe" -o -iname "*.msi")"
            echo "Testing turbo libraries"
        fi
        git config --global --add safe.directory /source/.git
        git init -q /builds/example/project
        cd /builds/example/project
        git fetch -q --depth=1 /source "$CI_COMMIT_SHA"
        git checkout -q --detach "$CI_COMMIT_SHA"
        sh ci/quick.sh
        test -s .qa/offline-ci/packages/quick/artifacts.json
        du -h .qa/offline-ci/packages/quick/*_x64-setup.exe
        grep -q "\"cache\": \"precompiled\"" .qa/offline-ci/timings/quick.json
    ' 2>&1 | tee "$log"
# A matching cache key alone does not prove Cargo reused its objects.
count=$(grep -cE '^[[:space:]]*Compiling ' "$log" || true)
echo "Cargo compiled $count crates during the offline installer test."
if [[ ${2:-} == turbo ]]; then
    grep -qx 'Testing turbo libraries' "$log"
fi
if grep -qx 'Testing turbo libraries' "$log"; then
    grep -qx 'All local library sources match the image.' "$log"
    grep -qE '^[[:space:]]*Compiling timescope-desktop v' "$log"
    if (( count != 1 )); then
        echo "Expected only the desktop to compile. Refusing to publish." >&2
        exit 1
    fi
elif (( count > 20 )); then
    echo "Too many dependencies rebuilt. Refusing to publish." >&2
    exit 1
fi
