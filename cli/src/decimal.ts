// Decimals the CLI and the Rust sim must read alike. Two printers of the same
// binary float can give different shortest decimals once it needs more than
// 15 significant digits (JavaScript and Rust break ties differently), so a
// swept value or scale is held to 15.

/** The most significant digits a decimal can have and still be the one every float printer gives back. */
export const MAX_EXACT_DIGITS = 15;

/** Significant digits of `value` as its shortest round-trip decimal: `1e21` has 1, `0.29` has 2. */
export function significantDigits(value: number): number {
  const mantissa = Math.abs(value).toExponential().split("e")[0]!;
  return mantissa.replace(".", "").replace(/0+$/, "").length || 1;
}
