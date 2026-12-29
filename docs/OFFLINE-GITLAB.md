# Offline GitLab builds on Linux

## Quick Windows installer (default)

Use one Linux x86-64 runner with a container executor. The default manual
pipeline builds one optimized, unsigned Windows x64 setup EXE for the current
user. It starts in WebGL2 and offers the [WebGPU switch](WEBGPU-PILOT.md)
beside Notifications. Only the Windows build image is needed. Run tests separately in your
connected environment.

### Fastest offline build

Mirror the public [TimeScope repository](https://github.com/TimeScope/timescope)
and this one Linux amd64 image. On a connected machine, pull it with

```sh
docker pull ghcr.io/timescope/timescope-windows-gnu:turbo
```

Set **`TS_WINDOWS_IMAGE`** to the **internal** registry path and manifest
digest after mirroring. Keep **`TS_TARGET=quick`**, the default GitLab job.
The job uses the image automatically. No prior pipeline, external cache,
WebGPU download or extra image is required.

The image includes compiled dependencies for Linux and Windows plus the
TimeScope core and window capture libraries. It contains no built TimeScope
desktop EXE or installer. Each job builds the web UI and the desktop program
from the selected commit, then creates a fresh NSIS installer. On a matching
checkout, look for these lines in the log.

```text
All local library sources match the image.
Rust cache = precompiled
   Compiling timescope-desktop
```

The job compares the contents of local library sources, build scripts,
embedded resources and vendored crates to the image. It rebuilds changed
libraries and their dependents. Refresh the image for new lockfiles, manifests,
toolchain settings or pinned inputs. A mismatched turbo cache stops with a
diagnostic to prevent an unexpected full compile. A new image after a core
source change restores the fastest path.

Turbo uses optimized release code with 16 code generation units, no link-time
optimization and faster zlib installer compression. Allow **200 MiB** for the
GitLab artifact. These settings can increase installer size and affect
application performance. Full verification builds keep their release settings.

For repeat runs, the runner can retain the digest-pinned image locally if
permitted by your registry policy. GitLab still needs the matching commit.
The image pull, checkout and artifact upload are outside the build timings.

### Building or publishing a precompiled image

The manual **Publish offline Windows build image** workflow updates only the
selected variant. For `turbo`, it builds and tests the image offline before
publishing `:turbo` and `:turbo-<full public commit SHA>` with the same digest.
The `quick` variant retains `:quick` and `:quick-precompiled-<full public commit SHA>`.
That variant compiles the TimeScope libraries during the job. The optional
`verified_sha` input restores the selected alias from a previously published
version of that variant.

To build locally from a clean checkout on a connected Linux amd64 Docker host,
run the following commands. The base image is only needed during preparation.

```sh
set -eu
image="timescope-turbo:$(git rev-parse --short=12 HEAD)"
docker build --platform linux/amd64 -f ci/Dockerfile --target turbo -t "$image" .
bash ci/test-precompiled.sh "$image"
docker save -o timescope-turbo.tar "$image"
sha256sum timescope-turbo.tar > timescope-turbo.tar.sha256
```

Both precompiled images use a disposable checkout at `/tmp/timescope`
inside the job container so Cargo sees the same paths as during image
preparation. Allow writable, executable space there. The wrapper returns the
installer and timing report to the original checkout.

The quick job requests three hours. A lower runner maximum still applies.
The quick job prints its image, working directory and Rust cache selection
before installing packages. A fresh checkout starts without a `target`
directory. The build restores compiled dependencies from the image before
invoking Cargo. An empty checkout by itself is expected.

If you see hundreds of `Compiling` lines, check the following.

1. Select `TS_TARGET=quick` and run `sh ci/quick.sh` from the repository root.
   A plain Cargo command bypasses the image cache. The `windows` target
   starts a separate verification build.
2. Compare the job image to the internal registry digest for the current
   mirrored `:turbo` or `:quick` tag. Updating a mirrored tag does not update a digest
   already pinned in `TS_WINDOWS_IMAGE`. A missing `identity.json` means
   the image's precompiled cache is unavailable. The smaller `quick` Docker
   target and the base cross compiler do not include that cache.
3. Look for `Rust cache = precompiled` and the path `/tmp/timescope`.
   If the log reports different flags, check the Cargo home and checkout path against the remappings recorded in
   `/opt/timescope/precompiled/identity.json`. A config or lockfile change
   can require a new precompiled image. Preserve the frozen dependency checks.
4. If Cargo still recompiles dependencies after restoring them, set
   `CARGO_LOG=cargo::core::compiler::fingerprint=info` for one diagnostic
   job and inspect the first rebuild reason. The job also writes the cache
   selection to `.qa/offline-ci/timings/quick.json`.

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
during connected preparation. A separate Docker stage runs
`ci/prepare-renderer.mjs` in the temporary checkout and installs dependencies
from `ci/renderer-lock.json`. It then runs the renderer preparation and packaging
tasks without network access. Only the resulting `1.148.1-webgpu.b3a1a592034b2` tarball enters the image.
No separate renderer checkout, archive transfer or GitLab credential is needed.
The image build and quick job check the SHA-256 in `scripts/ci_inputs.py`.
Review the commit, build dependencies, lock and package digest together.
The upstream project disables lockfiles. In a fresh Linux renderer checkout
with LF line endings, set `TIMESCOPE` to the absolute TimeScope checkout path.
Start with the existing lock to limit unrelated changes.

```sh
node "$TIMESCOPE/ci/prepare-renderer.mjs"
cp "$TIMESCOPE/ci/renderer-lock.json" package-lock.json
npm install --package-lock=true --package-lock-only --ignore-scripts
npm audit --package-lock=true --package-lock-only
npm ci --package-lock=true --ignore-scripts --no-audit --no-fund
```

Copy the reviewed lock back to `ci/renderer-lock.json`. Rebuild the renderer
with networking disabled, compare the package contents and check the new
SHA-256 before updating `scripts/ci_inputs.py`.

The image includes Rust, MinGW-w64, Node, NSIS, the Tauri installer plugin,
locked package caches and one copy of the terrain pack. It skips Chromium,
Clippy, source archives and the Linux desktop toolchain. Rebuild the image
when lockfiles, the renderer package, pinned data, installer inputs or build tools change.

### On the isolated network

1. Mirror the image into the internal registry and the matching public source
   into GitLab. If transferring files instead, check the tar with
   `sha256sum -c timescope-turbo.tar.sha256`, run `docker load -i timescope-turbo.tar`
   and import the loaded tag. Use the corresponding filenames for a smaller image.
2. Set just **`TS_WINDOWS_IMAGE`** in GitLab's CI/CD variables. Use the
   internal image reference including its registry manifest digest, such as
   `registry.example.local/tools/timescope-windows-gnu@sha256:<64-hex-digits>`.
   The archive checksum is separate from the registry digest.
3. Give the runner access to GitLab, the internal registry, the runner helper
   and local cache and artifact storage. External network access is unnecessary.
   Allow at least 200 MiB per job artifact for this version.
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
`quick`. The `quick` and `turbo` images support only the quick job.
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
The shared `ci` profile keeps assertions enabled. Full verification builds use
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
