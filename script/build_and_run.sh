#!/usr/bin/env bash
# Local Tauri build/run. No hosted runner or publishing step.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
MODE="${1:-run}"
case "$MODE" in run|--verify|--build-only|--debug-build-only|--debug|--logs|--telemetry) ;; *) echo "Usage: $0 [--verify|--build-only|--debug-build-only|--debug|--logs|--telemetry]" >&2; exit 2;; esac
# Optional local toolchain setup; no machine-specific paths are checked in.
if [[ -n "${CHRONOSCOPE_BUILD_ENV:-}" ]]; then source "$CHRONOSCOPE_BUILD_ENV"; fi
# Acquire the shared resource guard before stopping or building this app.
if ! python3 -c 'import sys; sys.path.insert(0, "scripts"); from guarded_run import is_guarded; sys.exit(0 if is_guarded() else 1)'; then
  exec python3 scripts/guarded_run.py -- bash "$0" "$@"
fi
# Stop only this checkout's running app before rebuilding it.
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT_DIR/target}"
PROFILE=debug
BUILD_ONLY=false
case "$MODE" in
 --build-only) PROFILE=release; BUILD_ONLY=true;;
 --debug-build-only) BUILD_ONLY=true;;
esac
APP_BUNDLE="$TARGET_DIR/$PROFILE/bundle/macos/TimeScope.app"
if [[ "$BUILD_ONLY" != true ]]; then
  for task_pid in $(pgrep -f "^$APP_BUNDLE/Contents/MacOS/(timescope|chronoscope)-desktop$" || true); do kill "$task_pid"; done
fi
if [[ ! -d frontend/node_modules ]]; then npm --prefix frontend ci; fi
BEFORE_BUILD='{"build":{"beforeBuildCommand":"npm --prefix frontend run build -- --configLoader runner"}}'
if [[ -n "${CHRONOSCOPE_VERIFICATION_DIR:-}" ]]; then
  BEFORE_BUILD='{"build":{"beforeBuildCommand":"python scripts/ci_verification.py verify-frontend"}}'
fi
BUILD_ARGS=(--bundles app --config src-tauri/tauri.macos.conf.json --config "$BEFORE_BUILD")
# Daily-use copies need the optimized backend. Interactive diagnostics retain
# debug builds; --debug-build-only packages one without opening the desktop.
if [[ "$PROFILE" == debug ]]; then BUILD_ARGS=(--debug "${BUILD_ARGS[@]}"); fi
npm run bundle -- "${BUILD_ARGS[@]}" -- --locked --timings
# Seal the local bundle's resources as well as its executable. This
# ad hoc signature is for local use; it is not Developer ID/notarization.
/usr/bin/codesign --force --sign - "$APP_BUNDLE"
/usr/bin/codesign --verify --strict "$APP_BUNDLE"
python3 scripts/install_macos_app.py "$APP_BUNDLE"
[[ "$BUILD_ONLY" == true ]] && exit 0
case "$MODE" in
 --debug) exec lldb -- "$APP_BUNDLE/Contents/MacOS/timescope-desktop";;
 *)
   if [[ -n "${CHRONOSCOPE_DATA_DIR:-}" ]]; then
     /usr/bin/open -n --env "CHRONOSCOPE_DATA_DIR=$CHRONOSCOPE_DATA_DIR" "$APP_BUNDLE"
   else
     /usr/bin/open -n "$APP_BUNDLE"
   fi;;
esac
case "$MODE" in
 --verify) sleep 2; pgrep -f "^$APP_BUNDLE/Contents/MacOS/timescope-desktop$" >/dev/null;;
 --logs) exec /usr/bin/log stream --info --style compact --predicate 'process == "timescope-desktop"';;
 --telemetry) exec /usr/bin/log stream --info --style compact --predicate 'subsystem == "org.timescope.desktop"';;
esac
