# Secret Service store 1.0.1 for zbus 6

TimeScope uses the published [1.0.1 source](https://crates.io/crates/zbus-secret-service-keyring-store/1.0.1)
from commit `a97612aa64dd0148ad2504b3a9d4d82ca94e070b`.
The crates.io archive SHA-256 is
`74801d001b9e7729adb4f1825b67b398185fed424749aa3d8bacf70417137d9a`.
The upstream MIT and Apache-2.0 licenses, README, examples and tests are included.

* Cargo.toml starts from Cargo.toml.orig. It selects Secret Service 6 and
  zbus 6, maps the runtime and crypto features to the new names, raises the
  minimum Rust version to 1.89 and disables publication. The workspace
  lockfile controls application builds.
* src/cred.rs and src/service.rs import OwnedObjectPath from zbus directly.
  All other Rust source is unchanged.
* Keyring 4.2 selects crypto-rust, which uses the default runtime and the
  same encrypted DH session. Service and username attributes, collection
  selection, lock handling and error reporting stay unchanged.

Remove the workspace patch and this directory once keyring resolves a
compatible upstream store with Secret Service 6 and zbus 6. Check the
workspace lockfile and run the native credential test in a disposable Linux
Secret Service session. Verify that a pre-upgrade dummy credential can be
read, updated and deleted, and rerun cargo audit.
