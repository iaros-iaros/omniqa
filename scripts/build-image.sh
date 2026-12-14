#!/bin/sh
# Builds packages/web/image/image.wasm again from its Rust source (src/lib.rs there) with the compiler that folder's
# rust-toolchain.toml pins, which rustup fetches the first time. The file is committed and published as it is, so only a
# change to the source or to the pinned version needs this; CI runs it and fails when the committed file is not what comes out.
set -e
cd "$(dirname "$0")/../packages/web/image"
# The folder's files alone decide the build: not the flags, the compiler or the build folder a shell has set.
unset RUSTFLAGS CARGO_ENCODED_RUSTFLAGS RUSTUP_TOOLCHAIN
rustup toolchain install --no-self-update
cargo build --release --locked --target-dir target
cp target/wasm32-unknown-unknown/release/image.wasm image.wasm
chmod 644 image.wasm
