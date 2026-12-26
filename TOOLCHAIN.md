# Toolchain

This repository uses two compatibility bands:

- Off-chain workspace: current host toolchain and current stable app dependencies where practical.
- On-chain program workspace: pinned Solana-compatible versions for reproducible `cargo-build-sbf` builds.

## Off-chain

- Rust: `rustc 1.97.1` (`riptide-sim` runs on LiteSVM 0.18.3, whose Solana 4.3 crates need it; generated sim
  crates pin it in their `rust-toolchain.toml`)
- Cargo: `cargo 1.97.1`
- Node.js: `v24.11.1`
- npm: `11.6.2`

## On-chain

- Solana CLI: `3.0.13`
- `cargo-build-sbf`: `3.0.13`
- platform-tools: `v1.58`, passed as `--tools-version v1.58` (`cargo-build-sbf` 3.0.13 defaults to `v1.51`)
- bundled SBF rustc: `1.95.0`
- Program format: sBPF v3, passed as `--arch v3`. `v1.51` predates the final v3 format, and its rustc `1.84.1`
  cannot build the locked dependencies.

### Program workspace pins

Each program in `programs/` is its own workspace with its own `Cargo.lock`, pinned to:

- `solana-program = 1.18.26`
- direct program serialization deps: `borsh = 0.10.4`, `borsh-derive = 0.10.4`
- `thiserror = 1.0.69`

`programs/lending_pool/` is the only supported on-chain workspace path. The older
`programs/lending-pool/` tree is legacy and should not be used for builds, tests, or deploys.

All dependencies come from crates.io at the versions in each `Cargo.lock`. Some of them, such as `cpufeatures 0.3`,
use `edition = "2024"` and need Rust `>= 1.85`, so build with the platform-tools version above.

## Reproducible commands

Off-chain:

- `cargo test --workspace`
- `cd cli && npm test`

On-chain:

- `cargo build-sbf --tools-version v1.58 --arch v3 --manifest-path programs/lending_pool/Cargo.toml -- --locked`
- `cargo test --manifest-path programs/lending_pool/Cargo.toml`
