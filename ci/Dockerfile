# Build on a connected preparation host. Mirror only the selected targets.
# The pipeline never runs this Dockerfile. Both parents can use internal mirrors.
ARG SEED=ghcr.io/timescope/timescope-windows-gnu@sha256:5459fecd0fabf36e5ea1345f62530bec41cd3a82bccdb9ce56d430714c3ffb3b
ARG UBUNTU=ubuntu:24.04@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486
FROM ${SEED} AS seed

# Copy only build inputs. Changing application code does not invalidate this layer.
FROM scratch AS manifests
WORKDIR /recipe
COPY Cargo.toml Cargo.lock ./
COPY src-tauri/Cargo.toml src-tauri/
COPY src-tauri/apple-intents/Cargo.toml src-tauri/apple-intents/
COPY src-tauri/dock-icon/Cargo.toml src-tauri/dock-icon/
COPY src-tauri/window-capture/Cargo.toml src-tauri/window-capture/
COPY vendor/ vendor/
COPY frontend/package.json frontend/package-lock.json frontend/

FROM seed AS dependencies
WORKDIR /recipe
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
RUN --mount=type=bind,from=manifests,source=/recipe,target=/manifests \
    cp -a /manifests/. . && \
    mkdir -p examples src-tauri/examples src src-tauri/src src-tauri/{window-capture,dock-icon,apple-intents}/src && \
    touch src/lib.rs src-tauri/{window-capture,dock-icon,apple-intents}/src/lib.rs && \
    for stub in build.rs src/main.rs src-tauri/src/main.rs src-tauri/build.rs \
        src-tauri/{apple-intents,window-capture}/build.rs examples/{profile_open,profile_overview}.rs \
        src-tauri/examples/apple_intents_qa.rs; do printf 'fn main() {}\n' > "$stub"; done && \
    CARGO_NET_OFFLINE=false cargo fetch --locked && \
    npm_config_offline=false npm --prefix frontend ci --no-audit --no-fund && \
    npm --prefix frontend ci --offline --no-audit --no-fund

# Keep only refreshed package caches in the cross compiler, never node_modules or stubs.
FROM seed AS cross
RUN --network=none --mount=type=bind,from=dependencies,source=/opt/timescope,target=/seed \
    cp -an /seed/cargo/registry/cache/. "$CARGO_HOME/registry/cache/" && \
    cp -a /seed/cargo/registry/index/. "$CARGO_HOME/registry/index/" && \
    cp -an /seed/npm-cache/. "$npm_config_cache/"

# The renderer upstream disables lockfiles. Use our reviewed dependency graph
# and keep the source, dev tools and npm cache out of both Windows images.
FROM seed AS renderer
RUN --mount=type=bind,source=ci/renderer-lock.json,target=/renderer-lock.json \
    --mount=type=bind,source=ci/prepare-renderer.mjs,target=/prepare-renderer.mjs \
    mkdir /renderer && cd /renderer && git init -q && \
    revision=c50fe5306bbfaa8b865135adb52eb576254cc9c7 && \
    git fetch --depth=1 https://github.com/dev1837457/Cesium-Renderer-WebGPU.git "$revision" && \
    git checkout -q --detach "$revision" && \
    node /prepare-renderer.mjs && \
    cp /renderer-lock.json package-lock.json && \
    npm_config_offline=false npm ci --package-lock=true --ignore-scripts --no-audit --no-fund
RUN --network=none cd /renderer && node_modules/.bin/gulp prepare && npm run pack-webgpu && \
    mv Build/WebGPU/*.tgz /cesium-renderer-webgpu.tgz

# Build-only image. Reuse the seed's terrain in place and skip the verification stages.
FROM cross AS quick
ENV TIMESCOPE_INPUTS=/opt/timescope/assets
COPY --from=renderer /cesium-renderer-webgpu.tgz /opt/timescope/assets/
RUN --network=none --mount=type=bind,source=.,target=/recipe \
    cd /recipe && python3 -B scripts/ci_inputs.py quick
ENV TIMESCOPE_OFFLINE=1

# The GitLab quick job uses the same fixed build path on every runner.
FROM quick AS quick-precompiled
RUN --network=none --mount=type=bind,source=.,target=/recipe \
    --mount=type=tmpfs,target=/opt/timescope/cargo/registry/src \
    python3 -B /recipe/ci/prime.py windows /tmp/timescope
ENV TIMESCOPE_PRIMED_QUICK=1

# Compile locked dependencies and matching local libraries together.
# No desktop application, installer or source checkout survives this layer.
FROM quick AS turbo
ENV TIMESCOPE_PRIMED_QUICK=1 TIMESCOPE_TURBO=1
RUN --network=none --mount=type=bind,source=.,target=/recipe \
    --mount=type=tmpfs,target=/opt/timescope/cargo/registry/src \
    python3 -B /recipe/ci/prime.py windows /tmp/timescope

FROM dependencies AS inputs
RUN rustup component add clippy rustfmt --toolchain 1.100.1
COPY assets/data-assets.json assets/
COPY scripts/ci_inputs.py scripts/windows_release.py scripts/package_notices.py scripts/package_source.py scripts/package_dependency_sources.py scripts/
ENV TIMESCOPE_INPUTS=/opt/timescope/inputs
RUN mkdir -p "$TIMESCOPE_INPUTS" && \
    cp "$(find /opt/timescope -name balanced.cterrain -type f -print -quit)" "$TIMESCOPE_INPUTS/balanced.cterrain" && \
    python3 -B scripts/ci_inputs.py common

# The shared toolchain is already available in the published Windows cross image.
# Keep the native Ubuntu ABI independent from Debian's NSIS/MinGW packages.
FROM ${UBUNTU} AS base
ENV CARGO_HOME=/opt/timescope/cargo RUSTUP_HOME=/opt/timescope/rustup \
    PATH=/opt/timescope/cargo/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin \
    npm_config_cache=/opt/timescope/npm-cache TIMESCOPE_INPUTS=/opt/timescope/inputs \
    CARGO_NET_OFFLINE=true npm_config_offline=true PLAYWRIGHT_BROWSERS_PATH=/opt/timescope/browsers
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates git build-essential pkg-config libatomic1 python3 python-is-python3 \
    curl procps openssl && rm -rf /var/lib/apt/lists/*
COPY --from=inputs /usr/local/bin/node /usr/local/bin/node
COPY --from=inputs /usr/local/lib/node_modules/npm/ /usr/local/lib/node_modules/npm/
COPY --from=inputs /opt/timescope/rustup/ /opt/timescope/rustup/
COPY --from=inputs /opt/timescope/cargo/bin/ /opt/timescope/cargo/bin/
COPY --from=inputs /opt/timescope/cargo/registry/cache/ /opt/timescope/cargo/registry/cache/
COPY --from=inputs /opt/timescope/cargo/registry/index/ /opt/timescope/cargo/registry/index/
COPY --from=inputs /opt/timescope/npm-cache/ /opt/timescope/npm-cache/
COPY --from=inputs /opt/timescope/inputs/balanced.cterrain /opt/timescope/inputs/common.json /opt/timescope/inputs/
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && \
    node --version && npm --version && cargo clippy --version && cargo fmt --version
WORKDIR /work

# This stage contains only manifest stubs and build tools. It is never shipped.
FROM inputs AS recipe
COPY .cargo/config.toml .cargo/
COPY scripts/ci*.py scripts/build_portable.py scripts/validation_runtime.py scripts/validation_suites.py scripts/package_tester.py scripts/package_linux_deb.py scripts/
COPY frontend/src/release-packages.json frontend/src/
COPY ci/prime.py ci/
FROM base AS check
COPY --from=inputs /recipe/frontend/package*.json /tmp/ui/
RUN npm --prefix /tmp/ui ci --offline --no-audit --no-fund && \
    /tmp/ui/node_modules/.bin/playwright install --with-deps --only-shell chromium && \
    rm -rf /tmp/ui /var/lib/apt/lists/*
COPY --from=inputs /opt/timescope/inputs/chronoscope-dependency-sources.tar.xz /opt/timescope/inputs/
ENV TIMESCOPE_OFFLINE=1
ARG PRIME_AT=""
RUN --network=none --mount=type=bind,from=recipe,source=/recipe,target=/recipe \
    if [ -n "$PRIME_AT" ]; then python3 -B /recipe/ci/prime.py check "$PRIME_AT"; fi

FROM base AS linux
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev \
    libgl1 libegl1 libgles2 libdbus-1-dev dpkg-dev binutils && \
    pkg-config --modversion gtk+-3.0 webkit2gtk-4.1 && rm -rf /var/lib/apt/lists/*
ENV TIMESCOPE_OFFLINE=1
ARG PRIME_AT=""
RUN --network=none --mount=type=bind,from=recipe,source=/recipe,target=/recipe \
    if [ -n "$PRIME_AT" ]; then python3 -B /recipe/ci/prime.py linux "$PRIME_AT"; fi

FROM inputs AS installer-sources
COPY assets/licenses/windows-installer/ assets/licenses/windows-installer/
RUN sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && mkdir -p /tmp/nsis-source && \
    (cd /tmp/nsis-source && apt-get source --download-only "nsis=$(dpkg-query -W -f='${source:Version}' nsis)") && \
    python3 -B scripts/ci_inputs.py windows

FROM cross AS windows
COPY --from=renderer /cesium-renderer-webgpu.tgz /opt/timescope/inputs/
RUN rustup component add clippy rustfmt --toolchain 1.100.1
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    xz-utils python-is-python3 procps && rm -rf /var/lib/apt/lists/*
# Debian's 7-Zip 25.01 hides uninstall.exe for NSIS 3.11 (ip7z/7zip#225).
RUN curl --fail --silent --show-error --location --retry 3 \
        https://github.com/ip7z/7zip/releases/download/26.06/7z2606-linux-x64.tar.xz -o /tmp/7zip.tar.xz && \
    echo '2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e  /tmp/7zip.tar.xz' | sha256sum -c - && \
    mkdir -p /usr/local/lib/7zip && \
    tar -xJf /tmp/7zip.tar.xz -C /usr/local/lib/7zip --no-same-owner 7zz License.txt readme.txt && \
    ln -s /usr/local/lib/7zip/7zz /usr/local/bin/7z && rm /tmp/7zip.tar.xz
COPY --from=inputs /opt/timescope/inputs/common.json /opt/timescope/inputs/balanced.cterrain /opt/timescope/inputs/
COPY --from=installer-sources /opt/timescope/inputs/windows.json /opt/timescope/inputs/chronoscope-windows-installer-sources.tar.xz /opt/timescope/inputs/
RUN --network=none --mount=type=bind,source=scripts,target=/checks \
    PYTHONPATH=/checks python3 -B -c 'import ci_inputs as c; c.verified_renderer(c.INPUTS)' && \
    cargo clippy --version && makensis -VERSION && 7z i > /dev/null
ENV TIMESCOPE_OFFLINE=1
ARG PRIME_AT=""
RUN --network=none --mount=type=bind,from=recipe,source=/recipe,target=/recipe \
    if [ -n "$PRIME_AT" ]; then python3 -B /recipe/ci/prime.py windows "$PRIME_AT"; fi
WORKDIR /work
