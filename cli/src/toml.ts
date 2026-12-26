import TOML from "toml";

interface TomlError extends Error {
  /** Where a syntax error is. */
  location?: { start?: { line?: number; column?: number } };
  /** Where a well-formed document breaks a TOML rule, such as a repeated key. */
  line?: number;
  column?: number;
}

/**
 * Parses TOML read from `file`. An error names the file, line and column,
 * which the parser's own message leaves out.
 */
export function parseToml(raw: string, file: string): unknown {
  try {
    return TOML.parse(raw);
  } catch (err) {
    const error = err as TomlError;
    const start = error.location?.start;
    if (start?.line !== undefined && start.column !== undefined) {
      throw new Error(`${file}:${start.line}:${start.column}: TOML syntax error: ${error.message}`);
    }
    if (error.line === undefined || error.column === undefined) throw err;
    const at = `${file}:${error.line}:${error.column}`;
    if (isInexactInteger(error)) {
      throw new Error(
        `${at}: integer is beyond 9007199254740991, the largest Riptide reads exactly; write an instruction argument above it as a decimal string, such as "18446744073709551615"`
      );
    }
    throw new Error(`${at}: TOML error: ${error.message}`);
  }
}

/** The parser's advice for these is an option of its own, which an adapter's author cannot set. */
function isInexactInteger(error: Error): boolean {
  return /cannot be represented losslessly|outside the 64-bit signed integer range/.test(error.message);
}
