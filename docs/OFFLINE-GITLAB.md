# Offline GitLab builds on Linux

Use a Linux x86-64 GitLab runner with a container executor. Every job runs on
Linux. Windows uses MinGW-w64 and NSIS. The Ubuntu job uses the existing
Ubuntu 24.04 amd64 system-library Debian packager. Mac development remains
available outside this pipeline. The images need no macOS SDK or Apple tools.

## Select a build

Run a manual pipeline and select `TS_TARGET`. No push schedules a build.
The pipeline also accepts a pipeline API request with the same variable.

| Selection | Jobs after shared verification | Result |
| --- | --- | --- |
| `check` (default) | None | Test reports, timings and verified web UI |
| `windows` | sources, windows | Windows x64 current-user NSIS installer in a ZIP |
| `linux` | sources, linux | Ubuntu 24.04 amd64 .deb in a ZIP |
| `both` | sources, windows, linux | Both packages for the same commit |

A single runner slot can execute these jobs sequentially. Additional slots allow
independent packages to build concurrently. Use `python3 -B scripts/ci.py plan both`
to inspect the selection locally. The application and dependency source archives
are produced once. Keep them with the selected packages and their SHA-256 records.

These jobs produce **release candidates**. They do not publish, tag, sign or
contact GitHub. Require a successful sources job and every selected package job
before accepting a candidate. Check the version and follow the
[release checklist](RELEASE-CHECKLIST.md) for actual distribution.

## Prepare images outside the offline network

Start from a clean public checkout on a trusted Linux amd64 Docker BuildKit host
with access to the upstream archives or approved mirrors. This is the only step
that needs internet access. The [Dockerfile](../ci/Dockerfile) pins the
[existing cross-build image](https://github.com/TimeScope/timescope/releases/tag/windows-gnu-image-26.12.100-90ff035d)
and the Ubuntu base by digest. Supply equivalent pinned `SEED` and `UBUNTU`
build arguments for internal mirrors if needed.

```sh
set -eu
revision=$(git rev-parse --short=12 HEAD)
for job in check linux windows; do
  docker build --platform linux/amd64 --file ci/Dockerfile \
    --target "$job" --tag "timescope-$job:$revision" .
done
docker save -o timescope-ci.tar "timescope-check:$revision" \
  "timescope-linux:$revision" "timescope-windows:$revision"
sha256sum timescope-ci.tar > timescope-ci.tar.sha256
```

For a single platform, omit the other package image from both commands.
The check image is always required. The prepared seed supplies the Rust
toolchain, Node, MinGW, the terrain pack and the Tauri installer tools.
Preparation refreshes locked caches and adds Clippy, rustfmt and Chromium for
the verification job. The Windows image preserves the seed's Debian NSIS
toolchain. It pins 7-Zip 26.06 for inspection because
[older versions can omit the generated uninstaller](https://github.com/ip7z/7zip/issues/225).
Its source archive includes matching Debian sources and the reviewed
Tauri sources. Use the matching authenticated Debian package snapshot if the
seed's exact source version has left the mirror.

The common dependency archive covers the full lockfiles, including optional
platform sources. This preserves the repository's notice and source coverage
without installing any Mac build tools. A missing package, mismatched hash or
unavailable source stops image preparation. Refresh the images after changing
the lockfiles, pinned data, installer inputs, build flags, toolchains or recipes.

For optional precompiled Rust dependencies, add
`--build-arg PRIME_AT=/builds/group/timescope` to the Docker build. Use the
actual absolute checkout path inside the runner. This step runs without network
access and builds only placeholder workspace targets against the locked graph.
The image retains dependency objects. Workspace binaries and fingerprints are
excluded. Precompilation increases image transfer size, so measure the tradeoff
on the registry used by the runner. A different checkout path causes a cold
build when the path remapping flags no longer match.

## Configure the isolated instance

1. Transfer the image archive and independently verify its checksum. Use
   `docker load -i timescope-ci.tar` and mirror the selected tags to your private
   registry using the site's normal import process. Use the resulting manifest
   digests in project variables. Each finished image has its own digest.
2. Set `TS_CHECK_IMAGE`, `TS_WINDOWS_IMAGE` and `TS_LINUX_IMAGE` to internal
   references such as `registry.example.local/tools/timescope-check@sha256:<64-hex-digits>`.
   Only selected jobs require their image variables. Use trusted refs, protected
   runner/cache boundaries and an internal mirror of the GitLab runner helper.
   The container user needs write access to Cargo and npm cache directories.
3. Allow GitLab checkout, local artifact/cache transfer and private registry
   pulls. Deny external egress. Keep loopback available for the local application
   and test fixtures. No Docker daemon or privileged container is needed inside a job.
4. Start with a GitLab artifact limit of 1 GiB per job. The sources job alone
   produced about 733 MiB of dependency archives and 85 MiB of application
   source with these lockfiles. Recheck the combined size when updating them.
   The separate compiled dependency cache uses at most 2 GiB per job. It is
   disposable. The pinned images contain the required inputs even when the
   runner has no cache.

## Verification and timing

The shared job runs the source and packaging fixtures, core lint and Rust tests,
builds the Linux CLI, verifies generated contracts and builds the frontend once.
It exercises the import and welcome browser smoke suites on local Chromium.
It binds the frontend hashes and reports to the commit, input manifests and
pipeline ID. Package jobs verify these files before and after compilation.
The shared `ci` profile keeps assertions enabled. Desktop builds always use
the optimized `release` profile with Thin LTO and one code generation unit.

Windows checks the PE architecture, the exact dynamic WebView2 loader, NSIS
payload, embedded web assets, notices, terrain, and installed executable identity.
The Windows executable is never launched by Linux. Run native Windows installation,
WebView2, CLI/MCP and removal checks on the resulting artifact before distribution.
Keep quarantined inputs excluded until independently cleared. The Ubuntu job
checks ELF linkage, Debian metadata, extracted bytes, APT dependency resolution
and native CLI/MCP behavior. End users need the corresponding system packages
available locally on an offline Ubuntu machine.

The GitLab cache key separates branches and jobs. A second check binds cached
objects to the image, compiler, flags and build inputs. Windows caches host
build scripts and the GNU target separately. No downloaded packages, credentials,
application bundles or installer outputs are cached.

Measure a cold run after clearing the GitLab project cache, a repeat on the
same commit, then a frontend-only edit. Compare job logs and
`.qa/offline-ci/timings/<job>.json` for cache status and per-phase seconds.
GitLab's job duration also includes image pulls, checkout, artifact transfer
and cache upload. Compare the same pipeline selection on the same runner.
