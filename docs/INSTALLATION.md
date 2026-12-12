# Installation and platform status

**Build from source to run TimeScope.** The Windows, Apple Silicon macOS and Linux preview downloads have been withdrawn. The [release archive](https://github.com/TimeScope/timescope/releases) retains release notes, source archives, checksums and validation records. The Windows GNU build image is a developer tool. It contains no desktop installer.

The [desktop update check](USER-GUIDE.md#version-updates) looks for published app archives for your platform. Source updates, build images, historical validation receipts and withdrawn previews do not trigger download notifications.

## Platform requirements

| Platform | Local desktop build | Distribution checks |
| --- | --- | --- |
| Windows x64 | MSVC C++ build tools, Windows SDK and the WebView2 Evergreen Runtime | Verify the current-user NSIS installer and its source inputs. WebView2 is a separate prerequisite. |
| Apple Silicon macOS | Xcode and a compatible macOS SDK. See the [Mac handoff](MAC_HANDOFF.md). | Verify the sealed app and archived contents on Apple Silicon. Broad distribution still needs Developer ID signing, notarization and fresh-download acceptance. |
| Linux x64 | GTK3 and WebKitGTK 4.1 development packages and platform linker tools | Verify the AppImage on the target distribution with matching runtime sources and library replacement instructions. |

No Intel Mac package is maintained. The Apple model diagnostic requires macOS 26 or newer. Apple Intelligence is unavailable as an SI Chat provider.

## Build from source

Desktop builds require **Rust 1.96+**, **Node 26**, **Python 3**, and [Tauri v2 platform prerequisites](https://v2.tauri.app/start/prerequisites/). CLI-only core declares Rust **1.96+** and needs neither Node nor a window system. Locked dependencies can impose newer compiler requirements; the local verification compiler is recorded separately, not a minimum-version test.

Start with the [README commands](../README.md). The frontend build uses `python` on Windows and `python3` on macOS and Linux. Set `CHRONOSCOPE_PYTHON` to use a different interpreter. During the first build, the preparation script downloads the 84.7 MiB Balanced terrain pack from [repository data](https://github.com/TimeScope/timescope/releases/tag/repository-data-v1) and checks its size and SHA-256 against [the pinned asset manifest](../assets/data-assets.json). A verified local copy is reused.

For the CLI alone, run `cargo build --locked --release -p timescope --bin timescope`. The [local release procedure](LOCAL-RELEASES.md) lists the exact tools and native checks used for packaging.

For distributable builds use `python3 scripts/build_portable.py build --locked --release -p timescope --bin timescope` or `python3 scripts/build_portable.py -- npm run bundle` to remap repository/Cargo/home compiler paths. Existing effective environment flags are preserved and remaps appended. `RUSTFLAGS` follows Cargo’s whitespace splitting: quotes are literal and backslashes (including Windows paths) are not shell-unescaped. If an individual argument contains spaces, use `CARGO_ENCODED_RUSTFLAGS` with a literal unit separator (U+001F) between arguments; it takes precedence over `RUSTFLAGS`. For example in Python: `env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(["-C", r"link-arg=C:\SDK Folder\foo.lib"])`. If using target-specific Cargo configuration, pass its effective rustflags via `CARGO_ENCODED_RUSTFLAGS` (or `RUSTFLAGS`) first: Cargo environment flags override configured flags. The wrapper does not edit configuration and refuses implicit configured flags rather than dropping them. Verify final binary strings and notices; Rust remapping alone does not cover Swift/linker/generated resources or old published binaries.

## Appearance and existing installations

The running Mac Dock and Windows window icons follow the selected appearance; Finder/Explorer/pinned shortcuts can retain the packaged pearl icon. Linux uses the pearl fallback.

Default settings and automatic document copies migrate once from former Chronoscope Cesium folders. Close the earlier app first; see [profile migration](MAC_HANDOFF.md#settings-and-automatic-document-copies). Explicit `--data-dir` profiles are not migrated. Regenerate external client setup from Preferences → MCP setup at the final installed location.

## Historical previews

The [26.12.70 Apple Silicon Mac preview](https://github.com/TimeScope/timescope/releases/tag/v26.12.70) added live-map Liquid Glass for tables and retained scroll position during detached playback. [Mac validation receipt](https://github.com/TimeScope/timescope/releases/download/v26.12.70/MACOS-LOCAL-VALIDATION.json) · [Historical checksums](https://github.com/TimeScope/timescope/releases/download/v26.12.70/SHA256SUMS-macos-arm64.txt).

The [26.12.50 preview](https://github.com/TimeScope/timescope/releases/tag/v26.12.50) improved Event outlines and Shift-drag orbit and expanded GIS support. The Windows installer passed quiet installation and removal, CLI and MCP checks, and workspace restoration in WebView2. The Apple Silicon Mac build passed local CLI, MCP, terrain rendering, and GeoTIFF workspace save and reopen. [Windows validation](https://github.com/TimeScope/timescope/releases/download/v26.12.50/WINDOWS-LOCAL-VALIDATION.json) · [Mac validation](https://github.com/TimeScope/timescope/releases/download/v26.12.50/MACOS-LOCAL-VALIDATION.json) · [Release manifest](https://github.com/TimeScope/timescope/releases/download/v26.12.50/RELEASE-MANIFEST.json).

The [0.16.18 Windows x64 preview](https://github.com/TimeScope/timescope/releases/tag/v0.16.18) added Square and Hexagon Density, a lockable count scale, and a Time Spectate camera fix. The [0.16.17 Windows x64 prerelease 2](https://github.com/TimeScope/timescope/releases/tag/v0.16.17-windows.2) provided the compact navigation fix and passed local quiet installation and removal, CLI and MCP checks, offline map rendering, and workspace save and reopen.

The [0.16.17 previews](https://github.com/TimeScope/timescope/releases/tag/v0.16.17) covered Apple Silicon macOS, Windows x64, and Ubuntu 24.04 amd64. The packages passed hosted desktop CLI, GUI engine startup, and attached MCP checks. Ubuntu also passed APT dependency simulation. [Mac validation](https://github.com/TimeScope/timescope/releases/download/v0.16.17/HOSTED-VALIDATION-macos-arm64.json) · [Windows validation](https://github.com/TimeScope/timescope/releases/download/v0.16.17/HOSTED-VALIDATION-windows-x86_64.json) · [Ubuntu validation](https://github.com/TimeScope/timescope/releases/download/v0.16.17/HOSTED-VALIDATION-linux-ubuntu24.04-x86_64-deb.json).

The hosted checks cover the listed smoke tests. Clean installation and removal on real devices, macOS Gatekeeper acceptance, visible rendering, and physical GPU compatibility require separate verification.

The exact 0.16.17 application source differs by platform. [Ubuntu and release-tag source](https://github.com/TimeScope/timescope/releases/download/v0.16.17/chronoscope-source.zip) · [Mac and Windows source](https://github.com/TimeScope/timescope/releases/download/v0.16.17/chronoscope-source-a6d165e.zip) · [Release manifest](https://github.com/TimeScope/timescope/releases/download/v0.16.17/RELEASE-MANIFEST.json) · [Historical checksums](https://github.com/TimeScope/timescope/releases/download/v0.16.17/SHA256SUMS.txt).

Release records remain available for the [0.16.16 Windows preview](https://github.com/TimeScope/timescope/releases/tag/v0.16.16) and [0.16.15 preview](https://github.com/TimeScope/timescope/releases/tag/v0.16.15). 0.16.16 re-enabled Charts and added editable chart axes, compact pane navigation, notification dismissal, and persistent background visibility controls. Its [hosted validation receipt](https://github.com/TimeScope/timescope/releases/download/v0.16.16/HOSTED-VALIDATION-windows-x86_64.json) covers only the tested package and environment. For 0.16.15, bounded source/native-string/hosted-web scans and file inventories found no user-specific credentials; the payload review records Cesium’s original evaluation default token.

The [0.16.14 experimental preview](https://github.com/TimeScope/timescope/releases/tag/v0.16.14) had Charts and Patterns disabled on Mac and Linux. Its Linux AppImage was tested on Ubuntu 26.04.1 with glibc 2.43; older distributions were not verified. Its GnuTLS dependency had two upstream-disputed certificate-validation reports with deferred Ubuntu fixes. The online update check passed; no malicious-server acceptance in Chronoscope was demonstrated. The 0.16.14 Windows diagnostic strings retain a disclosed generic public dependency-cache path. See that release's security disclosure and native security receipt, [source mapping](https://github.com/TimeScope/timescope/releases/download/v0.16.14/SOURCE-PARITY.json), and [local acceptance scope](validation/release-0.16.14-publication/README.md), which includes offline views, queries, and save/reopen on Mac and Linux. Back up projects before preview testing.

See the [release checklist](RELEASE-CHECKLIST.md), [distribution obligations](DISTRIBUTION.md), [local build procedure](LOCAL-RELEASES.md) and [local security checks](SECURITY-CHECKS.md).
