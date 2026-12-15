# Offline GitLab builds on Linux

## Quick Windows installer (default)

Use one Linux x86-64 runner with a container executor. The default manual
pipeline builds one optimized, unsigned Windows x64 setup EXE for the current
user. It starts in WebGL2 and offers the [WebGPU switch](WEBGPU-PILOT.md)
beside Notifications. Only the Windows build image is needed. Run tests separately in your
connected environment.

### Precompiled image for slower runners

On the connected machine, pull the latest verified image with

```sh
docker pull ghcr.io/timescope/timescope-windows-gnu:quick
```

Each successful **Publish offline Windows build image** run updates
`:quick` and keeps the versioned `:quick-precompiled-<full public commit SHA>`
tag. For a repeatable mirror, record the digest printed by Docker. The workflow
normally builds and tests a new image. Its optional `verified_sha` input can
restore the short tag from an existing versioned image without a rebuild.

Only this image and the matching repository are required. Set
`TS_WINDOWS_IMAGE` to the mirrored digest and run `TS_TARGET=quick` as below.
The base image pinned inside the Dockerfile is only for preparing images.

To build this variant yourself on a connected Linux amd64 Docker host,
start from a clean checkout and run

```sh
set -eu
image="timescope-quick:precompiled-$(git rev-parse --short=12 HEAD)"
docker build --platform linux/amd64 -f ci/Dockerfile --target quick-precompiled -t "$image" .
bash ci/test-precompiled.sh "$image"
docker save -o timescope-quick.tar "$image"
sha256sum timescope-quick.tar > timescope-quick.tar.sha256
```

This variant spends more disk space to include compiled Rust dependencies
for the Linux host and Windows target. TimeScope itself still compiles from
source. The quick job checks out the same commit at `/tmp/timescope` inside
the disposable container so Cargo sees the paths used during image preparation.
Allow writable, executable space there. No custom GitLab checkout path or
previously successful pipeline is required. The wrapper returns the installer
and timing report to the original checkout.

The quick job requests three hours. A lower runner maximum still applies.
Check `.qa/offline-ci/timings/quick.json` for `"cache": "precompiled"`.
A cold build indicates the image did not supply a matching cache. Check the
image digest, compiler, manifests, lockfiles and build flags. Rebuild the
image after dependency or build configuration changes.

### Smaller alternative without precompiled Rust dependencies

On a connected Linux x86-64 machine with Git, Docker BuildKit and enough
space for a cold release build, run this from a clean TimeScope checkout.

```sh
./ci/export-quick.sh
```

The script builds the `quick` image, then runs the actual GitLab quick job
in a fresh container with `--network=none`. It uses only the selected Git
commit and the image. The test installer is discarded. A failure stops
export. On success, transfer `timescope-quick.tar` and
`timescope-quick.tar.sha256` from the printed `.qa/exports/<commit>/`
directory. The script leaves existing exports untouched.

All Windows image targets fetch the pinned
[renderer revision](https://github.com/dev1837457/Cesium-Renderer-WebGPU/tree/c50fe5306bbfaa8b865135adb52eb576254cc9c7)
during connected preparation. A separate Docker stage installs dependencies
from `ci/renderer-lock.json` and runs the renderer preparation and packaging
tasks without network access. Only the resulting `1.148.1-webgpu.b404ae728dc16` tarball enters the image.
No separate renderer checkout, archive transfer or GitLab credential is needed.
The image build and quick job check the SHA-256 in `scripts/ci_inputs.py`.
When updating the renderer, review the commit, dependency lock and package
digest together. The upstream project disables lockfiles. To refresh the lock
in a fresh renderer checkout, run `npm install --package-lock=true --package-lock-only --ignore-scripts`
and copy the resulting package-lock.json to `ci/renderer-lock.json`.

The image includes Rust, MinGW-w64, Node, NSIS, the Tauri installer plugin,
locked package caches and one copy of the terrain pack. It skips Chromium,
Clippy, source archives and the Linux desktop toolchain. Rebuild the image
when lockfiles, the renderer package, pinned data, installer inputs or build tools change.

### On the isolated network

1. Transfer the two files. Run `sha256sum -c timescope-quick.tar.sha256` and
   `docker load -i timescope-quick.tar`. Import the loaded tag into the internal
   registry using your normal process. Keep the matching source in GitLab.
2. Set just **`TS_WINDOWS_IMAGE`** in GitLab's CI/CD variables. Use the
   internal image reference including its registry manifest digest, such as
   `registry.example.local/tools/timescope-quick@sha256:<64-hex-digits>`.
   The archive checksum is separate from the registry digest.
3. Give the runner access to GitLab, the internal registry, the runner helper
   and local cache and artifact storage. External network access is unnecessary.
   Allow at least 150 MiB per job artifact for this version.
4. Start a manual pipeline with **`TS_TARGET=quick`**. In the **quick** job,
   browse the artifacts under `.qa/offline-ci/packages/quick/` and download
   `TimeScope_<version>_x64-setup.exe`. The adjacent `artifacts.json` records
   its SHA-256. Windows needs the WebView2 Evergreen Runtime already installed.

The job installs dependencies from local caches, builds the frontend once,
cross-compiles the app and creates the installer. It runs no lint, type checks,
test suites or release checks. It still rejects mismatched inputs and missing
or ambiguous installer output. It never signs, publishes or starts the EXE.
For internal use you can stop here.

## Other manual selections

Run a manual pipeline and select `TS_TARGET`. No push schedules a build.
The pipeline also accepts a pipeline API request with the same variable.

| Selection | Jobs | Result |
| --- | --- | --- |
| `quick` (default) | quick | Windows x64 setup EXE only |
| `check` | check | Test reports, timings and verified web UI |
| `windows` | check, sources, windows | Windows x64 current-user NSIS installer in a ZIP |
| `linux` | check, sources, linux | Ubuntu 24.04 amd64 .deb in a ZIP |
| `both` | check, sources, windows, linux | Both packages for the same commit |

A single runner slot can execute these jobs sequentially. Additional slots allow
independent packages to build concurrently. Use `python3 -B scripts/ci.py plan both`
to inspect the selection locally. The verified package selections produce the
application and dependency source archives once. Keep them with the selected
packages and their SHA-256 records.

Only the verified package selections produce **release candidates**. They do not publish, tag, sign or
contact GitHub. Require a successful sources job and every selected package job
before accepting a candidate. Check the version and follow the
[release checklist](RELEASE-CHECKLIST.md) for actual distribution.

## Optional images for verification and full packages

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
These selections all require the check image. For `windows` or `both`,
point `TS_WINDOWS_IMAGE` at the full `windows` image, which also supports
`quick`. The smaller `quick` image only supports the quick job.
The prepared seed supplies the Rust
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

## Configure the optional images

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

## Full verification and timing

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
