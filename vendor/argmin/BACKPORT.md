# Argmin 0.11.0 dependency changes

TimeScope retains the upstream optimization code and API. The manifests alias `paste` to the maintained `pastey` 0.2.3 crate.

Argmin's standalone tests use the `netlib-system` feature of `ndarray-linalg`. The upstream `intel-mkl-static` test backend pulls in `intel-mkl-src` 0.8.1, which requires `ocipkg` 0.2.x. The fix for [RUSTSEC-2026-0450](https://rustsec.org/advisories/RUSTSEC-2026-0450.html) starts at 0.4.1. The refreshed standalone lockfile resolves the patched manifests. TimeScope builds use the workspace lockfile and do not require this test backend.

To run the standalone tests, provide system BLAS, CBLAS, LAPACK and the GNU Fortran runtime with development linker names. From the repository root, run the following with a target directory outside the vendored source tree.

```sh
cargo test --locked --manifest-path vendor/argmin/Cargo.toml --target-dir target/argmin-tests --lib --features _full_dev
```

`BACKPORT-FILES.json` records the original archive checksum and upstream and local file hashes. Keep the original licenses and this record in notices and source exports.

The TimeScope maintainer can retire the patch when upstream provides compatible macro and test dependencies. Verify the standalone lockfile audit and statistics tests when updating.
