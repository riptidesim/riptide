// Which account of its kind a slot takes, by what the source requires of it.
//
// A key is resolved by following every constraint that ties it to another: an
// account's own address, a key some account stores, a constant. Two slots hold
// one account only when their keys share a value. A constraint that cannot be
// followed (a constant with no known address, `a == b || a == c`, a helper
// call) leaves the key open: it is not "unconstrained", so it never matches.

import { normalizeIdlName, type IdlInstructionFacts } from "./idl-facts.js";
import type { AnchorProgramFacts } from "../sim/anchor-source.js";

export interface KeyValue {
  /** Every value the source requires it to have; empty when it requires none. */
  keys: string[];
  /** Those values as the source writes them, for a reader. */
  shown: string;
  /** Where it says so. */
  at?: string;
  /** Why the source's value cannot be told, and the keys it accepts when it lists them. */
  open?: OpenKey;
}

export interface OpenKey {
  reason: string;
  /** As dotted paths or constants; empty when the source does not list them. */
  choices: string[];
  /** The values of `choices`, to find the accounts that are among them. */
  keys?: string[];
}

/** What tells an account from another of its kind. A part is left out when the source says nothing of it. */
export interface AccountIdentity {
  address?: KeyValue;
  mint?: KeyValue;
  authority?: KeyValue;
  /** Set when the source leaves open which account it is: such a slot is never mapped. */
  open?: OpenKey;
}

export function identity(parts: { address?: KeyValue; mint?: KeyValue; authority?: KeyValue }): AccountIdentity {
  const open = [parts.address, parts.mint, parts.authority].find((part) => part?.open)?.open;
  const said = Object.entries(parts).filter(([, value]) => value !== undefined && value.keys.length > 0);
  return { ...Object.fromEntries(said), ...(open ? { open } : {}) };
}

/** The source gives both the same values. An address settles it; else mint and authority together do. */
export function sameAccount(left: AccountIdentity, right: AccountIdentity): boolean {
  const same = (a: KeyValue | undefined, b: KeyValue | undefined) => (a && b ? a.keys.some((key) => b.keys.includes(key)) : a === b);
  if (left.address || right.address) return same(left.address, right.address);
  return same(left.mint, right.mint) && same(left.authority, right.authority);
}

/** Nothing the source says of `slot`, whose identity is open, rules `account` out. */
export function mayBe(slot: AccountIdentity, account: AccountIdentity): boolean {
  const apart = (a: KeyValue | undefined, b: KeyValue | undefined) => a !== undefined && b !== undefined && !a.keys.some((key) => b.keys.includes(key));
  const among = slot.open?.keys;
  const listed = [account.address, account.mint].some((part) => part?.keys.some((key) => among?.includes(key)));
  return !apart(slot.address, account.address) && !apart(slot.mint, account.mint) && !apart(slot.authority, account.authority) && (!among?.length || listed);
}

/** `` `pool.mint` ``, in backquotes as every name init prints. */
export function shownKey(name: string): string {
  return `\`${name}\``;
}

export interface SlotFacts {
  isToken: boolean;
  /** The IDL type of the data it holds. */
  type?: string;
  /** Its PDA seeds in the source, when the IDL does not list them. */
  seeds?: string;
}

interface Tie {
  other: string;
  at: string;
}

export class IdentityReader {
  constructor(
    private readonly source: AnchorProgramFacts,
    private readonly slotFacts: (instruction: IdlInstructionFacts, slot: string) => SlotFacts
  ) {}

  /** What the source requires the key at `path` (`vault`, `vault.mint`) to be. */
  of(instruction: IdlInstructionFacts, path: string, depth = 0): KeyValue {
    const reached = this.reach(instruction, path);
    // Whatever its seat is called and wherever its key is stored, the actor is one key.
    const actor = instruction.accounts.find((slot) => slot.signer)?.name;
    if (actor !== undefined && actor !== path && reached.has(actor)) return { keys: ["actor"], shown: shownKey(actor), at: reached.get(actor)!.join(", ") };
    const names = new Map<string, string>();
    const places = new Set<string>();
    for (const [node, at] of reached) {
      for (const key of this.values(instruction, path, node, depth)) names.set(key.key, key.shown);
      if (node !== path) at.forEach((place) => places.add(place));
    }
    for (const fixed of lookup(this.source.fixed, instruction.name) ?? []) {
      if (!reached.has(fixed.path)) continue;
      places.add(fixed.at);
      if (fixed.address !== undefined) names.set(`=${fixed.address}`, shownKey(fixed.constant));
    }
    // A limit on a key whose value is known all the same leaves nothing open.
    const open = names.size > 0 ? undefined : this.openKey(instruction, path, reached, depth);
    // A mint or an authority passed as a free account is the account the sim uses under that name.
    if (names.size === 0 && !open && path.includes(".")) {
      for (const node of reached.keys()) if (!node.includes(".")) names.set(`slot ${node}`, shownKey(node));
    }
    return {
      keys: [...names.keys()].sort(),
      shown: [...new Set(names.values())].join(", which is "),
      ...(places.size > 0 ? { at: [...places].join(", ") } : {}),
      ...(open ? { open } : {})
    };
  }

  tiesOf(instruction: IdlInstructionFacts, path: string): Tie[] {
    const relations = instruction.accounts.flatMap((slot) => slot.relations.map((holder) => ({ left: `${holder}.${slot.name}`, right: slot.name, at: "the IDL" })));
    return [...relations, ...(lookup(this.source.ties, instruction.name) ?? [])].flatMap(({ left, right, at }) =>
      left === path ? [{ other: right, at }] : right === path ? [{ other: left, at }] : []
    );
  }

  /** Every key the source requires to equal `path`, through any number of ties, with the lines that say so. */
  private reach(instruction: IdlInstructionFacts, path: string): Map<string, string[]> {
    const reached = new Map<string, string[]>([[path, []]]);
    for (const [node, places] of reached) {
      for (const { other, at } of this.tiesOf(instruction, node)) if (!reached.has(other)) reached.set(other, [...places, at]);
    }
    return reached;
  }

  /** The value `node` stands for in any instruction: a stored key, by the account that stores it. */
  private values(instruction: IdlInstructionFacts, path: string, node: string, depth: number): Array<{ key: string; shown: string }> {
    const [holder, ...field] = node.split(".");
    const facts = this.slotFacts(instruction, holder!);
    if (field.length === 0) {
      if (node !== path || facts.seeds === undefined || depth >= 4) return [];
      // `[b"vault", pool.key()]` is one address only for one pool.
      const named = instruction.accounts.filter(({ name }) => name !== node && new RegExp(`(?<![\\w.])${name}\\b`).test(facts.seeds!));
      const under = named.map(({ name }) => ` ${name}=${this.of(instruction, name, depth + 1).keys.join("|")}`).join("");
      return [{ key: `seeds ${facts.seeds}${under}`, shown: `the PDA of ${shownKey(facts.seeds)}` }];
    }
    // What a token account or the account itself stores does not say which key it is.
    if (facts.isToken || holder === path.split(".")[0]) return [];
    const at = depth < 4 ? this.of(instruction, holder!, depth + 1).keys : [];
    const holders = at.length > 0 ? at : [`${holder}:${facts.type ?? ""}`];
    return holders.map((key) => ({ key: `${key}.${field.join(".")}`, shown: shownKey(node) }));
  }

  private openKey(instruction: IdlInstructionFacts, path: string, reached: ReadonlyMap<string, unknown>, depth: number): OpenKey | undefined {
    const slot = path.split(".")[0]!;
    // Its own key, and the free accounts it must be: a limit on those is a limit on it.
    const about = [...reached.keys()].filter((node) => node === path || !node.includes("."));
    const fixed = (lookup(this.source.fixed, instruction.name) ?? []).find((key) => reached.has(key.path) && key.address === undefined);
    if (fixed) return { reason: `must be ${shownKey(fixed.constant)}, whose address the program's source does not settle (${fixed.at})`, choices: [fixed.constant] };
    const limit = (lookup(this.source.unread, instruction.name) ?? []).find((constraint) => constraint.paths.some((mentioned) => about.includes(mentioned)));
    if (!limit) return undefined;
    const choices = limit.choices.flatMap(([left, right]) => (about.includes(left) ? [right] : about.includes(right) ? [left] : []));
    if (choices.length < 2) return { reason: `is limited by a constraint init cannot follow (\`${limit.text}\`, ${limit.at})`, choices: [] };
    const keys = choices.flatMap((choice) => (choice.split(".")[0] === slot || depth >= 4 ? [] : this.choiceKeys(instruction, choice, depth)));
    return { reason: `may be ${choices.map(shownKey).join(" or ")} (${limit.at})`, choices, keys };
  }

  private choiceKeys(instruction: IdlInstructionFacts, choice: string, depth: number): string[] {
    return choice.includes(".") ? this.values(instruction, "", choice, depth).map(({ key }) => key) : [`slot ${choice}`];
  }
}

export function lookup<T>(map: ReadonlyMap<string, T>, name: string): T | undefined {
  return map.get(name) ?? [...map].find(([key]) => sameName(key, name))?.[1];
}

export function sameName(left: string, right: string): boolean {
  return normalizeIdlName(left) === normalizeIdlName(right);
}
