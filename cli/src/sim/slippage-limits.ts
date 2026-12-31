// The arg by which a caller refuses a bad price: the least a call may hand
// back. Sent as 0, the call takes any price, so a loss in the run may be one a
// real caller's limit would have refused.
import type { Adapter } from "../schemas/adapter.js";
import { argLeaves, type ArgLeaf } from "./arg-leaves.js";
import type { GenericIdl } from "./idl.js";
import { findIdlInstruction, sends, type PersonaDefinition } from "./render-flows.js";

/** What a call hands back, which a `min_` arg sets a limit under. */
const RECEIVED_WORDS = new Set(["out", "output", "received", "credit"]);
/** A limit, rate, key or time that carries an amount's word is still not an amount. */
export const NOT_AMOUNT_WORDS = new Set([
  "min", "max", "minimum", "maximum", "bps", "fee", "fees", "rate", "ratio", "id", "index", "epoch", "slot", "time", "price", "limit", "cap", "expected", "threshold", "multiplier", "factor"
]);
const UNSIGNED = new Set(["u8", "u16", "u32", "u64", "u128"]);

/** `min_shares_out`: a minimum rate or price is not one, and neither is a minimum deposit. */
export function isSlippageLimit(arg: ArgLeaf): boolean {
  if (typeof arg.type !== "string" || !UNSIGNED.has(arg.type)) return false;
  const [first, ...rest] = argWords(arg);
  return (first === "min" || first === "minimum") && rest.some((word) => RECEIVED_WORDS.has(word)) && !rest.some((word) => NOT_AMOUNT_WORDS.has(word));
}

export function argWords(arg: ArgLeaf): string[] {
  const name = arg.path.split(".").at(-1)!;
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split("_");
}

/** An instruction the adapter sends with no limit on its price, the args that would set one, and the personas that send it so. */
export interface AnyPriceCall {
  instruction: string;
  action: string;
  args: string[];
  personas: string[];
}

/** What a run shows of such calls: only a successful transaction counts, and only from a persona that sends it so. */
export interface AnyPriceLanded {
  /** The calls landed at any price, each with the personas that landed it. */
  calls: AnyPriceCall[];
  /** Those that may have been: their instruction landed only in transactions that do not say who sent them. */
  unclear: AnyPriceCall[];
  breaks: AnyPriceBreak[];
}

/** The runs that broke one invariant at one tested value, when any of them landed or may have landed such a call. */
export interface AnyPriceBreak {
  invariant: string;
  coordinate: Record<string, number>;
  broke: number;
  /** The runs that landed at least one of `sent`, by seed. */
  seeds: string[];
  sent: string[];
  /** The other runs that may have landed one of `unclear`, by seed. */
  unclear_seeds: string[];
  unclear: string[];
}

/**
 * The mapped instructions whose slippage limit the generated executor sends as
 * 0, and for which personas. Personas that leave out different limits of one
 * instruction are separate entries.
 */
export function anyPriceCalls(adapter: Adapter, idl: GenericIdl): AnyPriceCall[] {
  return Object.entries(adapter.instructions).flatMap(([name, mapping]) => {
    const definition = findIdlInstruction(idl, name);
    if (!definition) return [];
    // A transaction carries the IDL's name, however the adapter spells it.
    const instruction = definition.name;
    const limits = argLeaves(definition.args, idl).filter((arg) => arg.path !== mapping.amount && isSlippageLimit(arg));
    const calls = new Map<string, AnyPriceCall>();
    for (const [id, persona] of Object.entries(adapter.personas)) {
      if (!sends(persona, mapping.action)) continue;
      const args = limits.filter((arg) => isZero(mapping.args?.[arg.path], persona)).map((arg) => arg.path);
      if (args.length === 0) continue;
      const call = calls.get(args.join()) ?? { instruction, action: mapping.action, args, personas: [] };
      calls.set(args.join(), { ...call, personas: [...call.personas, id] });
    }
    return [...calls.values()];
  });
}

/** An arg the adapter leaves out is sent as 0. */
function isZero(value: unknown, sender: PersonaDefinition): boolean {
  if (typeof value === "string" && value.startsWith("@persona.")) {
    const own = sender.persona_args?.[value.slice("@persona.".length)];
    return own === undefined || Number(own) === 0;
  }
  return value === undefined || value === false || Number(value) === 0;
}
