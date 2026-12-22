// A recipe value `{ sweep = "<axis>", scale }` is the axis coordinate times
// `scale`, rounded down. A scale too small for the coordinates the manifest
// sweeps gives every coordinate the same value. `sim run` warns about one
// before the build; the `sweep_read` gate judges the run itself, from the
// value each recipe site gave at each coordinate.
import type { Genesis, GenesisSwept } from "../schemas/genesis.js";
import { genesisLeaves } from "../schemas/genesis.js";
import type { SweepConfig } from "./cartography.js";
import { plainDecimal } from "./render-genesis.js";

/** One swept recipe value that takes a single value over every coordinate of its axis. */
export interface ConstantSweptValue {
  /** Where the recipe sets it, e.g. `fixture b_ata amount`. */
  where: string;
  axis: string;
  scale: number;
  value: bigint;
  coordinates: number[];
}

export interface SweptValueCheck {
  /** Every swept recipe value that is the same at every coordinate of its axis. */
  constant: ConstantSweptValue[];
  /** Axes on which the recipe sweeps at least one value, and every one of them is constant. */
  unvaried: string[];
}

export function checkSweptValues(genesis: Genesis, sweep: SweepConfig): SweptValueCheck {
  const axes = new Map((sweep.axes ?? [{ name: sweep.name, values: sweep.values }]).map((axis) => [axis.name, axis.values]));
  const constant: ConstantSweptValue[] = [];
  const varies = new Map<string, boolean>();
  const check = (where: string, value: unknown) => {
    if (!isSwept(value)) return;
    const coordinates = [...new Set(axes.get(value.sweep) ?? [])];
    if (coordinates.length < 2) return;
    const results = new Set(coordinates.map((coordinate) => scaledDown(coordinate, value.scale)));
    varies.set(value.sweep, (varies.get(value.sweep) ?? false) || results.size > 1);
    if (results.size === 1) {
      constant.push({ where, axis: value.sweep, scale: value.scale, value: [...results][0]!, coordinates });
    }
  };
  for (const actor of genesis.actors) check(`actor ${actor.id} lamports`, actor.lamports);
  for (const fixture of genesis.fixtures) {
    if (fixture.kind === "token_account") check(`fixture ${fixture.id} amount`, fixture.amount);
  }
  for (const step of genesis.steps) {
    // A common arg every actor of the step overrides is never sent.
    const actors = step.for_each ?? [];
    const overriddenByAll = (arg: string) =>
      actors.length > 0 && actors.every((actor) => step.args_for[actor]?.[arg] !== undefined);
    for (const [arg, whole] of Object.entries(step.args)) {
      if (overriddenByAll(arg)) continue;
      for (const { path, value } of genesisLeaves(whole, arg)) check(`step ${step.id} arg ${path}`, value);
    }
    for (const [actor, args] of Object.entries(step.args_for)) {
      for (const [arg, whole] of Object.entries(args)) {
        for (const { path, value } of genesisLeaves(whole, arg)) check(`step ${step.id} arg ${path} for ${actor}`, value);
      }
    }
  }
  return {
    constant,
    unvaried: [...varies.entries()].filter(([, any]) => !any).map(([axis]) => axis)
  };
}

function isSwept(value: unknown): value is GenesisSwept {
  return value !== null && typeof value === "object" && "sweep" in value;
}

/** `coordinate` times `scale`, rounded down, exactly as the runtime computes it. */
function scaledDown(coordinate: number, scale: number): bigint {
  const [a, aPlaces] = decimal(plainDecimal(coordinate));
  const [b, bPlaces] = decimal(plainDecimal(scale));
  return (a * b) / 10n ** BigInt(aPlaces + bPlaces);
}

function decimal(text: string): [bigint, number] {
  const [whole, fraction = ""] = text.split(".");
  return [BigInt(whole! + fraction), fraction.length];
}
