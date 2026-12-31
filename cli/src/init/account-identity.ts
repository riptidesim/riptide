// Which account of its kind a slot takes, by what the source requires of it.
//
// A key is resolved by following every constraint that ties it to another: an
// account's own address, a key some account stores, a constant. Two slots hold
// one account only when their keys share a value. A constraint that cannot be
// followed (a constant with no known address, `a == b || a == c`, a helper
// call) leaves the key open: it is not "unconstrained", so it never matches.
//
// A value is settled when everything it rests on is: `pool.mint` is one mint
// only where the instruction fixes which `pool`, down to constants and the
// actor. An unsettled value still tells accounts apart as a guess, never as proof.

import { normalizeIdlName, type IdlInstructionFacts } from "./idl-facts.js";
import type { AnchorProgramFacts, SeedPart } from "../sim/anchor-source.js";

export interface KeyValue {
  /** Every value the source requires it to have; empty when it requires none. */
  keys: string[];
  /** Those values as the source writes them, for a reader. */
  shown: string;
  /** Where it says so. */
  at?: string;
  /** What none of the values can do without and the instruction does not fix. */
  unsettled?: string;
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

/** The source gives the two different addresses, mints or authorities: constants, or PDAs of constants alone. */
export function knownApart(left: AccountIdentity, right: AccountIdentity): boolean {
  const forms = [/^=/, /^seeds( [0-9a-f]*)*$/];
  return ([[left.address, right.address], [left.mint, right.mint], [left.authority, right.authority]] as const).some(([a, b]) =>
    forms.some((form) => {
      const [one, other] = [a, b].map((part) => part?.keys.filter((key) => form.test(key)) ?? []);
      return one!.length > 0 && other!.length > 0 && !one!.some((key) => other!.includes(key));
    })
  );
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
  /** The address the IDL gives it. */
  address?: string;
  /** The seeds of its PDA, from the IDL when it lists them, else from the source. */
  seeds?: SlotSeeds;
}

export interface SlotSeeds {
  parts: readonly SeedPart[];
  /** As the source writes them; unset when the IDL lists them. */
  text?: string;
  at: string;
}

/** One value a key must have; with `unsettled`, a value that is one key only if that is one. */
interface Value {
  key: string;
  shown: string;
  unsettled?: string;
}

/** More accounts than this between a key and what fixes it: init stops following. */
const MAX_STEPS = 6;
/** An account that must equal several keys gives each one under it several names: the shortest are kept. */
const MAX_NAMES = 8;

interface Tie {
  other: string;
  at: string;
}

export class IdentityReader {
  private readonly known = new Map<string, KeyValue>();

  constructor(
    private readonly source: AnchorProgramFacts,
    private readonly slotFacts: (instruction: IdlInstructionFacts, slot: string) => SlotFacts,
    /** Called for every key read; it throws to stop a search that grew too long. */
    private readonly spend: () => void
  ) {}

  /** What the source requires the key at `path` (`vault`, `vault.mint`) to be. `within` are the accounts whose own value waits on this one. */
  of(instruction: IdlInstructionFacts, path: string, within: readonly string[] = []): KeyValue {
    const key = [instruction.name, path, ...within].join(" ");
    const known = this.known.get(key);
    if (known) return known;
    this.spend();
    const value = this.read(instruction, path, within);
    this.known.set(key, value);
    return value;
  }

  private read(instruction: IdlInstructionFacts, path: string, within: readonly string[]): KeyValue {
    const reached = this.reach(instruction, path);
    // Whatever its seat is called and wherever its key is stored, the actor is one key.
    const actor = actorSlot(instruction);
    if (actor !== undefined && actor !== path && reached.has(actor)) return { keys: ["actor"], shown: shownKey(actor), at: reached.get(actor)!.join(", ") };
    const values: Value[] = [];
    const places = new Set<string>();
    let unsettled: string | undefined;
    for (const [node, at] of reached) {
      const found = node.includes(".") ? { values: this.stored(instruction, node, base(path), within) } : this.own(instruction, node, within);
      values.push(...found.values);
      unsettled ??= found.unsettled;
      if (node !== path) at.forEach((place) => places.add(place));
      else if (found.at !== undefined) places.add(found.at);
    }
    for (const fixed of lookup(this.source.fixed, instruction.name) ?? []) {
      if (!reached.has(fixed.path)) continue;
      places.add(fixed.at);
      if (fixed.address !== undefined) values.push({ key: `=${fixed.address}`, shown: shownKey(fixed.constant) });
    }
    // A limit on a key whose value is known all the same leaves nothing open.
    const open = values.length > 0 ? undefined : this.openKey(instruction, path, reached, within);
    // A mint or an authority passed as a free account is the account the sim uses under that name.
    if (values.length === 0 && !open && path.includes(".")) {
      for (const node of reached.keys()) if (!node.includes(".")) values.push({ key: `slot ${node}`, shown: shownKey(node), unsettled: unfixed(node) });
    }
    // One settled value says which key it is; the others say nothing more.
    const settled = values.filter((value) => value.unsettled === undefined);
    const names = shortest(new Map((settled.length > 0 ? settled : values).map(({ key, shown }) => [key, shown])));
    const rests = settled.length > 0 ? undefined : (values[0]?.unsettled ?? unsettled);
    return {
      keys: [...names.keys()].sort(),
      shown: [...new Set(names.values())].join(", which is "),
      ...(places.size > 0 ? { at: [...places].join(", ") } : {}),
      ...(rests === undefined ? {} : { unsettled: rests }),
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
  reach(instruction: IdlInstructionFacts, path: string): Map<string, string[]> {
    const reached = new Map<string, string[]>([[path, []]]);
    for (const [node, places] of reached) {
      for (const { other, at } of this.tiesOf(instruction, node)) if (!reached.has(other)) reached.set(other, [...places, at]);
    }
    return reached;
  }

  /** The address of the account in `slot` itself, by what the IDL or its seeds give. */
  private own(instruction: IdlInstructionFacts, slot: string, within: readonly string[]): { values: Value[]; unsettled?: string; at?: string } {
    const { address, seeds } = this.slotFacts(instruction, slot);
    if (address !== undefined) return { values: [{ key: `=${address}`, shown: shownKey(address) }] };
    if (seeds === undefined) return { values: [] };
    const waiting = within.includes(slot) ? within : [...within, slot];
    const parts = seeds.parts.map((part): Value[] => {
      if ("bytes" in part) return [{ key: part.bytes, shown: "" }];
      const open = (what: string): Value[] => [{ key: `?${what}`, shown: "", unsettled: `the seeds of \`${slot}\` take \`${what}\`, which can differ from call to call` }];
      if ("unsettled" in part) return open(part.unsettled);
      const holder = base(part.key);
      if (holder === slot || !instruction.accounts.some(({ name }) => name === holder)) return open(part.key);
      const found = part.key === holder ? this.which(instruction, holder, waiting) : this.stored(instruction, part.key, slot, waiting);
      return found.length > 0 ? found : open(part.key);
    });
    const unsettled = parts.flat().find((value) => value.unsettled !== undefined)?.unsettled;
    // The IDL's seeds leave out what the call supplies, so they do not name the account.
    if (unsettled !== undefined && seeds.text === undefined) return { values: [], unsettled };
    const shown = seeds.text === undefined ? `the PDA the IDL seeds for ${shownKey(slot)}` : `the PDA of ${shownKey(seeds.text)}`;
    const keys = parts.reduce<string[]>((made, part) => made.flatMap((key) => part.map((value) => `${key} ${value.key}`)).slice(0, MAX_NAMES), ["seeds"]);
    return { values: keys.map((key) => ({ key, shown, ...(unsettled === undefined ? {} : { unsettled }) })), at: seeds.at };
  }

  /** Which account is in `slot`: always at least one value, by its name when nothing fixes it. */
  private which(instruction: IdlInstructionFacts, slot: string, within: readonly string[]): Value[] {
    if (slot === actorSlot(instruction)) return [{ key: "actor", shown: shownKey(slot) }];
    const { type } = this.slotFacts(instruction, slot);
    const byName = (unsettled: string): Value[] => [{ key: `${slot}:${type ?? ""}`, shown: shownKey(slot), unsettled }];
    if (within.includes(slot)) return byName(unfixed(this.namedOf(instruction, within.slice(within.indexOf(slot)))));
    if (within.length >= MAX_STEPS) return byName(unfixed(slot));
    const { keys, shown, unsettled } = this.of(instruction, slot, [...within, slot]);
    if (keys.length === 0) return byName(unsettled ?? unfixed(slot));
    return keys.map((key) => ({ key, shown, ...(unsettled === undefined ? {} : { unsettled }) }));
  }

  /** The account of a ring to name, the same one wherever the reading began: a PDA when there is one. */
  private namedOf(instruction: IdlInstructionFacts, ring: readonly string[]): string {
    const seeded = ring.filter((slot) => this.slotFacts(instruction, slot).seeds !== undefined);
    return [...(seeded.length > 0 ? seeded : ring)].sort()[0]!;
  }

  /** A stored key, by the account that stores it. */
  private stored(instruction: IdlInstructionFacts, path: string, about: string, within: readonly string[]): Value[] {
    const [holder, ...field] = path.split(".");
    // What a token account or the account itself stores does not say which key it is.
    if (holder === about || this.slotFacts(instruction, holder!).isToken) return [];
    return this.which(instruction, holder!, within).map((value) => ({ ...value, key: `${value.key}.${field.join(".")}`, shown: shownKey(path) }));
  }

  private openKey(instruction: IdlInstructionFacts, path: string, reached: ReadonlyMap<string, unknown>, within: readonly string[]): OpenKey | undefined {
    const slot = base(path);
    // Its own key, and the free accounts it must be: a limit on those is a limit on it.
    const about = [...reached.keys()].filter((node) => node === path || !node.includes("."));
    const fixed = (lookup(this.source.fixed, instruction.name) ?? []).find((key) => reached.has(key.path) && key.address === undefined);
    if (fixed) return { reason: `must be ${shownKey(fixed.constant)}, whose address the program's source does not settle (${fixed.at})`, choices: [fixed.constant] };
    const limit = (lookup(this.source.unread, instruction.name) ?? []).find((constraint) => constraint.paths.some((mentioned) => about.includes(mentioned)));
    if (!limit) return undefined;
    const choices = limit.choices.flatMap(([left, right]) => (about.includes(left) ? [right] : about.includes(right) ? [left] : []));
    if (choices.length < 2) return { reason: `is limited by a constraint init cannot follow (\`${limit.text}\`, ${limit.at})`, choices: [] };
    const keys = choices.flatMap((choice) => (base(choice) === slot ? [] : this.choiceKeys(instruction, choice, within)));
    return { reason: `may be ${choices.map(shownKey).join(" or ")} (${limit.at})`, choices, keys };
  }

  private choiceKeys(instruction: IdlInstructionFacts, choice: string, within: readonly string[]): string[] {
    return choice.includes(".") ? this.stored(instruction, choice, "", within).map(({ key }) => key) : [`slot ${choice}`];
  }
}

function shortest(names: Map<string, string>): Map<string, string> {
  if (names.size <= MAX_NAMES) return names;
  const kept = [...names.keys()].sort((a, b) => a.length - b.length || (a < b ? -1 : 1)).slice(0, MAX_NAMES);
  return new Map([...names].filter(([key]) => kept.includes(key)));
}

export function unfixed(slot: string): string {
  return `no constraint fixes which account \`${slot}\` is`;
}

/** The seat the persona actor signs in. */
export function actorSlot(instruction: IdlInstructionFacts): string | undefined {
  return instruction.accounts.find((slot) => slot.signer)?.name;
}

export function base(path: string): string {
  return path.split(".")[0]!;
}

export function lookup<T>(map: ReadonlyMap<string, T>, name: string): T | undefined {
  return map.get(name) ?? [...map].find(([key]) => sameName(key, name))?.[1];
}

export function sameName(left: string, right: string): boolean {
  return normalizeIdlName(left) === normalizeIdlName(right);
}
