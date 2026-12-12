# Release checklist

Use this for a future preview or production release. Documentation preparation does not authorize rebuilding/replacing historical assets, changing tags, purchasing signing services or making the repository public.

## Prepare consistent metadata

Run `python3 scripts/release_preflight.py` from the configured local build
environment. It checks five version manifests, the app entries in both
lockfiles, and the macOS bundle build version. Use `--plan-version 26.12.51`
with the chosen date and revision for a read-only list of metadata and release
notes to update.
See the [release/promotion procedure](maintenance/RELEASE-PROCESS.md).

Before release acceptance, move the intended Unreleased notes into the new dated
version section, retain an empty Unreleased section, and freeze a clean commit.
After refreshing Public tags locally, run
`python3 scripts/release_preflight.py --for-release --expected-sha FULL_COMMIT_SHA`.
This rejects version mismatches, missing versioned notes, dirty/wrong source and
existing local release tags. It cannot discover unfetched remote tags or certify
packages, native acceptance, rights or publication authorization.

## Freeze the source

- Choose one clean, reviewed application commit. Record it in the release notes and build evidence. If platforms must use different source, label that explicitly instead of implying equivalent builds.
- Resolve the release's rights/source-access questions in [distribution](DISTRIBUTION.md) and [third-party exceptions](../THIRD_PARTY.md). Inventory the actual packaged components and notices; do not use the lockfile alone as a binary-compliance claim.
- Run locked dependency/security audits for the actual source and target. Check the Linux GTK and GLib dependency graph for advisories.

## Build and verify locally

- Use the documented portable-build wrapper and locked dependencies. Keep GitHub workflows manual-only; do not dispatch hosted runners without explicit owner authorization.
- Record exact local commands, toolchains, target architectures and outcomes. Run the applicable source/browser suites and the final packaged executable's CLI/MCP checks.
- Test a fresh download/install/launch on each advertised native platform, with normal download quarantine/trust controls intact. Exercise open/save, demo loading, rendering, offline behavior and uninstall/removal. A local development launch, Wine console run or another OS is not a substitute.
- On Windows, run `npm --prefix frontend run test:native-windows` from the
  repository root after building the native desktop app and local CLI/frontend.
  The test covers workspace open during WebView2 renderer recovery, cursor-centered
  orbit, time scrubbing, save and offline reopen with packaged GIS and terrain.
- Distinguish minimum OS claims from the actual tested versions. Verify real GPU and physical certificate/card behavior before claiming them.
- For a broad macOS distribution, use the owner's Developer ID identity and notarization; verify the final downloaded artifact. Windows signing and native installation acceptance require their own review. Keep unverified builds clearly marked experimental.
- Inspect extracted final packages for notices, corresponding-source information, unintended home paths, private data and credentials. Verify that the bundled privacy/help documents match that executable.

## Publish only after owner approval

- Preserve older checksums and evidence. Do not silently replace an asset under an existing version or move a release tag.
- Produce SHA-256 checksums and a release-specific validation report. Test recipient access to any required source without private credentials before claiming it works publicly.
- Use **Pre-release** for experimental builds. Keep the release title, source SHA, platform, signing/trust status and unresolved limitations visible near the download links.
- Update [installation](INSTALLATION.md) and [changelog](../CHANGELOG.md) together. Never transfer test evidence from one binary to a newer build merely because its app version is the same.
- Recheck repository visibility and private-reporting availability separately. A release-label edit is not publication approval.

## Check platform downloads

- Stage from a single frozen source revision on each target. Confirm that the resulting name matches [the app package list](../frontend/src/release-packages.json). Windows x64 and Linux x64 use separate ZIP files. Apple Silicon macOS uses a tar.xz archive.
- Run local metadata, installer-input, notice, staging and native checks from [Local releases](LOCAL-RELEASES.md). Keep a blocked or unreadable installer dependency out of the package. Stop and investigate its provenance and the system protection report. Record untested platforms separately.
- Exercise the update client locally with `node --test frontend/scripts/release-updates-test.mjs` and the `release-updates` browser suite. Include an archived preview, a source-only release, a package for another OS and a valid newer package.
- When publication is authorized, verify the exact uploaded files, lengths and checksums, and the native validation receipts. Verify the release page from each supported system. Update the README, installation guide and changelog together. For a withdrawal, remove app assets and mark the release as an archived preview. Preserve the historical notes and source records.
