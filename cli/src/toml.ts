import TOML from "toml";

/**
 * Parses TOML read from `file`. A syntax error names the file, line and
 * column, which the parser's own message leaves out.
 */
export function parseToml(raw: string, file: string): unknown {
  try {
    return TOML.parse(raw);
  } catch (err) {
    const start = (err as { location?: { start?: { line?: number; column?: number } } }).location?.start;
    if (start?.line === undefined || start.column === undefined) throw err;
    throw new Error(`${file}:${start.line}:${start.column}: TOML syntax error: ${(err as Error).message}`);
  }
}
