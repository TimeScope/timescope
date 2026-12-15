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
        git config --global --add safe.directory /source/.git
        git init -q /builds/example/project
        cd /builds/example/project
        git fetch -q --depth=1 /source "$CI_COMMIT_SHA"
        git checkout -q --detach "$CI_COMMIT_SHA"
        sh ci/quick.sh
        test -s .qa/offline-ci/packages/quick/artifacts.json
        grep -q "\"cache\": \"precompiled\"" .qa/offline-ci/timings/quick.json
    ' 2>&1 | tee "$log"
# A matching cache key alone does not prove Cargo reused its objects.
count=$(grep -cE '^[[:space:]]*Compiling ' "$log" || true)
echo "Cargo compiled $count crates during the offline installer test."
if (( count > 20 )); then
    echo "Too many dependencies rebuilt. Refusing to publish." >&2
    exit 1
fi
