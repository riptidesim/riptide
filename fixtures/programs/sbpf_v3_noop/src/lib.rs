//! Succeeds without reading its input. Built as sBPF v3 (see README.md) so `World` is checked against the program
//! format mainnet takes.
#![no_std]

#[no_mangle]
pub extern "C" fn entrypoint(_input: *mut u8) -> u64 {
    0
}

#[cfg(target_os = "solana")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}
