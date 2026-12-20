# sbpf_v3_noop

`../sbpf_v3_noop.so` is this crate built as sBPF v3, the program format mainnet takes:

```bash
cargo build-sbf --tools-version v1.58 --arch v3 --sbf-out-dir out
mv out/sbpf_v3_noop.so ../sbpf_v3_noop.so
```

`riptide-sim/tests/sbpf_v3.rs` loads it into a `World` and runs it.
