// A recipe value `{ sweep = "<axis>", scale }` is the axis coordinate times
// `scale`, rounded down. A scale too small for the coordinates the manifest
// sweeps gives every coordinate the same value, so the sweep repeats one
// setup while `sweep_read` still sees the axis read: `sim run` refuses that.
import type { Genesis, GenesisSwept } from "../schemas/genesis.js";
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

export function constantSweptValues(genesis: Genesis, sweep: SweepConfig): ConstantSweptValue[] {
  const axes = new Map((sweep.axes ?? [{ name: sweep.name, values: sweep.values }]).map((axis) => [axis.name, axis.values]));
  const found: ConstantSweptValue[] = [];
  const check = (where: string, value: unknown) => {
    if (!isSwept(value)) return;
    const coordinates = [...new Set(axes.get(value.sweep) ?? [])];
    if (coordinates.length < 2) return;
    const results = new Set(coordinates.map((coordinate) => scaledDown(coordinate, value.scale)));
    if (results.size === 1) {
      found.push({ where, axis: value.sweep, scale: value.scale, value: [...results][0]!, coordinates });
    }
  };
  for (const actor of genesis.actors) check(`actor ${actor.id} lamports`, actor.lamports);
  for (const fixture of genesis.fixtures) {
    if (fixture.kind === "token_account") check(`fixture ${fixture.id} amount`, fixture.amount);
  }
  for (const step of genesis.steps) {
    for (const [arg, value] of Object.entries(step.args)) check(`step ${step.id} arg ${arg}`, value);
    for (const [actor, args] of Object.entries(step.args_for)) {
      for (const [arg, value] of Object.entries(args)) check(`step ${step.id} arg ${arg} for ${actor}`, value);
    }
  }
  return found;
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
