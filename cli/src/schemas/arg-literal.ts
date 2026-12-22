import { z } from "zod";

// literal-bound IDL args for multi-arg dispatch.
// Accepts natural TOML primitives: numbers (integer literals, no
// floats), booleans, and strings (used for base58-encoded pubkey
// literals). Mirrors `engine/src/adapter/schema.rs::ArgLiteral`.
export const ArgLiteralSchema = z.union([
  z.boolean(),
  z.number().refine(Number.isSafeInteger, {
    message:
      "integer is beyond 9007199254740991, so reading the TOML already rounded it; write the exact value as a decimal string, such as \"18446744073709551615\""
  }),
  z.string()
]);
export type ArgLiteral = z.infer<typeof ArgLiteralSchema>;
