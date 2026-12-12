# Source publication scope and preview status

`TimeScope/timescope` was created as a standalone repository from a reviewed source tree, with one fresh initial commit. Earlier commit ancestry, pull requests, branches, tags, releases, workflow logs and private audit reports were excluded from the initial snapshot.

**Current availability** is documented in [Installation](INSTALLATION.md). Earlier previews are archived and their app downloads have been withdrawn. The entries below describe the original source publication and historical validation only.

## Original publication and limitations

- Chronoscope 0.16.15 main-branch source, the sample datasets, license/NOTICE texts, the GLib vendor source at that revision, and the selected 16 README screenshots and their credits. Windows used the [0.16.15 experimental preview](https://github.com/TimeScope/timescope/releases/tag/v0.16.15); Mac and Linux retained the [0.16.14 previews](https://github.com/TimeScope/timescope/releases/tag/v0.16.14). Those packages used the Chronoscope name.
- Privacy/connections guidance, guided issue forms, local verification instructions and release/distribution gates. Canonical project links target this repository.
- Current media replacements and provenance are described in [THIRD_PARTY.md](../THIRD_PARTY.md) and the [media ledger](MEDIA-RIGHTS.json). Historical ledger rows describe retired objects, not files or Git objects imported into this repository. Public vessel and wildlife identifiers are credited published data, not a claim of anonymized human tracks.
- Earlier snapshots included a GLib backport. The current Linux desktop uses the upstream GLib crate recorded in [Cargo.lock](../Cargo.lock). The [Linux dependency checks](../scripts/test_native_glib.py) cover the locked stack and standalone CLI boundary.
- Older validation documents and changelog entries retain dated measurements and source identifiers as historical context. They are not a claim that old commits, artifacts or private audit evidence can be retrieved here, or that the new snapshot has been natively rebuilt or tested on every platform.

## 0.16.15 hosted Windows experimental preview — 2026-11-02

The owner authorized Windows-only GitHub-hosted build and exact-package validation for [0.16.15](https://github.com/TimeScope/timescope/releases/tag/v0.16.15). Completed Next work and packaging fixes were promoted before freezing Public `1895b72a1e3a2b71bdf2b62b5f49551dc0e126f9`. Local packaging-input, source/license, workflow, asset and security checks preceded the real build. Native prerequisites were checked on Windows before compilation. The first correctly frozen run exposed a diagnostic-upload contract test; its repaired replacement reran verification rather than reusing a failed or different-source result. An earlier mistaken dispatch was stopped by the source guard before checkout or compilation. [Evidence and limitations](validation/release-0.16.15-publication/README.md).

Every physical installer/wrapper file and embedded web file is inventoried, including non-executable graphics, fonts, metadata and terrain. Matching application, locked registry and original installer sources/notices accompany the package. All release assets passed complete anonymous download/hash verification. Existing caches and optimized release settings were retained; reuse is scoped to matching inputs. No Mac/Linux runner or new Mac/Linux package was created, and historical releases, tags and assets are preserved. Windows remains unsigned and requires WebView2; hosted engine/MCP checks do not establish manual installer, visual interaction or physical-device acceptance.

## 0.16.14 local experimental preview — 2026-11-02

The owner authorized [0.16.14 downloads](https://github.com/TimeScope/timescope/releases/tag/v0.16.14) built locally on Mac, Claw Linux and Win Windows. Mac/Windows source is `a8f432eb2da8d4a78ac58b33ef39ee99bacba092`; Linux source is `920877a514450848b8cee71d9c87804e9fbff110`. Only Linux launcher/preparation files and promotion records differ; application code and locked registry inputs match. Matching source companions, notices, native source/replacement instructions, security disclosures and checksums accompany the downloads. [Acceptance and timing evidence](validation/release-0.16.14-publication/README.md).

Native tests exercised the actual packages, offline scenes, queries and save/reopen. Linux's source-built launcher fixes long installation paths; its prepared tool selection prevents an SDK directory from becoming a runtime library fallback. Anonymous downloads matched all published asset hashes. Mac remains ad hoc signed and not notarized; Windows remains unsigned; Linux retains disclosed upstream-disputed GnuTLS limitations. No hosted workflows were dispatched for these builds, and workflows remain manual-only. Historical releases, tags and assets are preserved.

## 0.16.13 experimental preview packages — 2026-11-02

The owner authorized [0.16.13 downloads](https://github.com/TimeScope/timescope/releases/tag/v0.16.13) after local checks and exact-package native hosted validation. Both platforms use `ded19dbae0ce3a8c0edc4905aa51cec9b51ecdcf`. Matching application/dependency sources, licenses, checksums and native receipts accompany the release; anonymous downloads matched every published asset hash. Windows is unsigned; Mac is ad hoc signed, not notarized. [Acceptance scope and evidence](validation/release-0.16.13-publication/README.md). Historical releases and tags are preserved, and workflows remain manual-only.

## 0.16.9 experimental preview packages — 2026-10-29

The owner authorized and published [0.16.9 downloads](https://github.com/TimeScope/timescope/releases/tag/v0.16.9) after local verification and exact-package native hosted checks. Windows source is `19b4587994bb08083d4693e10e0df2d2f0bfc3f4`; macOS source is `c5c532749397edbfc8b023fd1171fa0ac2a46d14`. Only the notice validator and its tests differ; application code, assets and dependency locks match byte for byte. Both exact application source archives, hash-verified locked dependency sources, licenses, checksums and native receipts are attached. All published assets passed anonymous download/hash verification. Windows is unsigned; macOS is ad hoc signed and not notarized. [Acceptance scope and evidence](validation/release-0.16.9-publication/README.md). Historical releases/tags/assets are preserved, and workflows remain manual-only.

## Historical 0.16.4 preview packages — 2026-10-29

The owner authorized [0.16.4 preview downloads](https://github.com/TimeScope/timescope/releases/tag/v0.16.4) for Windows x64 and Apple Silicon macOS. Windows package source is `b5146aa48db73b60bc9ef7353758cd90782d70f3`; macOS source is `498b888a93bc95d5491dec1915a4c624354cd1c3`. Application code, assets and dependency locks match byte for byte; the later commit repairs Mac validation cleanup. Each platform has an exact source archive; matching dependency sources, license notices, checksums and narrow native validation receipts accompany the downloads. Windows is unsigned. macOS is ad hoc signed and not notarized. Real-device, GPU, manual installer and fresh-download acceptance remain unverified; see [installation status](INSTALLATION.md).

No historical executable, old media composition, copied GSAP runtime, unproven audio or retired terrain payload is imported by this source snapshot. Source publication is distinct from native-package rights/source-access review, signing/notarization and fresh-download acceptance. Follow [distribution](DISTRIBUTION.md), [installation](INSTALLATION.md) and the [release checklist](RELEASE-CHECKLIST.md) before making stronger distribution or acceptance claims. Automated privacy scans are bounded checks, not certification of absence of every secret or private datum.

## Publication controls still to verify

Repository creation, remote snapshot review, public access and settings are separate owner-controlled steps. No settings success is asserted here. Enable and verify the selected GitHub private vulnerability reporting route, update [SECURITY.md](../SECURITY.md), review available dependency/secret protections and main-branch safeguards, and test signed-out README/source/issue/security access. Preserve the manual-only, read-only-token workflow and pinned Actions; no hosted build is required by this preparation. Account recovery, 2FA, organization Apps/inherited secrets and permission-blocked settings remain separate checks rather than assumed facts.

Use the [publication checklist](PUBLICATION-CHECKLIST.md). Organization-profile publication and future releases outside this authorized preview remain separate decisions.
