// Which instruction slots each `[accounts]` entry fills. Without
// `account_entries` every entry fills the slot of its own name; with it, one
// slot name may stand for two entries and one entry may fill two slots.

import { accountEntryFor, type Adapter } from "../schemas/adapter.js";
import type { GenericIdl } from "./idl.js";
import { findIdlInstruction } from "./render-flows.js";

export interface EntrySlots {
  /** The slot names `entry` fills in mapped instructions; its own name when no mapping renames it. */
  slotsOf(entry: string): string[];
  /** Different entries fill slots of this name, so the name alone does not say which account it is. */
  isShared(slot: string): boolean;
}

export function entrySlots(adapter: Adapter, idl: GenericIdl): EntrySlots {
  const renamed = new Map<string, Set<string>>();
  const filledBy = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, key: string, value: string) => map.set(key, (map.get(key) ?? new Set()).add(value));
  for (const [name, mapping] of Object.entries(adapter.instructions)) {
    for (const { name: slot } of findIdlInstruction(idl, name)?.accounts ?? []) {
      const entry = accountEntryFor(mapping, slot);
      add(filledBy, slot, entry);
      add(renamed, entry, slot);
    }
  }
  const slotsOf = (entry: string) => {
    const slots = [...(renamed.get(entry) ?? [])];
    return slots.some((slot) => slot !== entry) ? slots : [entry];
  };
  return {
    slotsOf,
    isShared: (slot) => {
      const entries = new Set(filledBy.get(slot));
      if (slot in adapter.accounts && slotsOf(slot).includes(slot)) entries.add(slot);
      return entries.size > 1;
    }
  };
}
