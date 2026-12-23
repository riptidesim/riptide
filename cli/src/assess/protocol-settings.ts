// What a swept surface shows about the protocol's own settings against an
// adversary. The verdict and the recommendation both read this one result, so
// they cannot disagree about whether some setting holds.

import { effectiveControl, type RiskSurfaceDocument } from "../campaign/surface.js";

/**
 * - `safe`: every cell of the setting ran at least the declared minimum
 *   number of times and none exceeded the threshold.
 * - `broken`: some cell of the setting exceeded the threshold.
 * - `undertested`: neither: a cell is empty or has too few runs.
 */
export type ProtocolSettingStatus = "safe" | "broken" | "undertested";

export interface ProtocolSetting {
  /** One label per protocol-controlled axis, e.g. `fee_bps=5`. */
  coords: string[];
  status: ProtocolSettingStatus;
}

/** An adversary value shown to push the protocol past the threshold. */
export interface AdversaryReach {
  axis: string;
  /** The lowest adversary value at which a failure appeared that a lower value at the same coordinates did not have. */
  value: string;
  /** The market coordinates of that witness, e.g. `price_shock=1`; empty without market axes. */
  market: string[];
}

export interface ProtocolSettingsAnalysis {
  /** Empty when the surface has no protocol-controlled axis. */
  settings: ProtocolSetting[];
  reach: AdversaryReach | null;
  /** True when the adversary is shown to reach a failure and every setting is shown broken. */
  needsFix: boolean;
}

export function analyzeProtocolSettings(surface: RiskSurfaceDocument): ProtocolSettingsAnalysis {
  const threshold = surface.safe_region.threshold;
  const protocolAxes = surface.axes.filter((axis) => effectiveControl(axis) === "protocol");
  const coordOf = (cell: RiskSurfaceDocument["cells"][number], axis: string) =>
    cell.coords.find((coord) => coord.axis === axis)?.bin_index;
  const labelOf = (axisName: string, index: number | undefined) => {
    const axis = surface.axes.find((entry) => entry.name === axisName);
    return `${axisName}=${index === undefined ? "?" : (axis?.bins[index]?.label ?? String(index))}`;
  };

  const byKey = new Map<string, ProtocolSetting>();
  if (protocolAxes.length > 0) {
    for (const cell of surface.cells) {
      const coords = protocolAxes.map((axis) => labelOf(axis.name, coordOf(cell, axis.name)));
      const key = coords.join("|");
      const setting = byKey.get(key) ?? { coords, status: "safe" as ProtocolSettingStatus };
      if (cell.run_count > 0 && cell.invariant_failure_rate > threshold) setting.status = "broken";
      else if (setting.status === "safe" && (cell.run_count === 0 || cell.sparse)) setting.status = "undertested";
      byKey.set(key, setting);
    }
  }
  const settings = [...byKey.values()];

  const reach = adversaryReach(surface, threshold, labelOf, coordOf);
  const needsFix =
    reach !== null && (settings.length === 0 || settings.every((setting) => setting.status === "broken"));
  return { settings, reach, needsFix };
}

/**
 * The lowest adversary value shown to cause a failure: a populated cell over
 * the threshold whose neighbour, identical on every other axis but with a
 * lower value of this adversary axis, ran and held. A failure present at the
 * adversary's lowest value, or one that a lower value also had, is not the
 * adversary's doing (a market shock, say), so it is no witness.
 */
function adversaryReach(
  surface: RiskSurfaceDocument,
  threshold: number,
  labelOf: (axis: string, index: number | undefined) => string,
  coordOf: (cell: RiskSurfaceDocument["cells"][number], axis: string) => number | undefined
): AdversaryReach | null {
  const marketAxes = surface.axes.filter((axis) => effectiveControl(axis) === "market").map((axis) => axis.name);
  const failing = (cell: RiskSurfaceDocument["cells"][number]) =>
    cell.run_count > 0 && cell.invariant_failure_rate > threshold;
  const held = (cell: RiskSurfaceDocument["cells"][number]) =>
    cell.run_count > 0 && cell.invariant_failure_rate <= threshold;

  for (const axis of surface.axes) {
    if (effectiveControl(axis) !== "adversary") continue;
    const magnitude = (index: number | undefined) => {
      const bin = index === undefined ? undefined : axis.bins[index];
      if (!bin) return Number.NaN;
      if ("value" in bin && typeof bin.value === "number") return bin.value;
      if ("lower" in bin && typeof bin.lower === "number") return bin.lower;
      return bin.index;
    };
    const othersKey = (cell: RiskSurfaceDocument["cells"][number]) =>
      cell.coords
        .filter((coord) => coord.axis !== axis.name)
        .map((coord) => `${coord.axis}:${coord.bin_index}`)
        .join("|");
    let best: { cell: RiskSurfaceDocument["cells"][number]; magnitude: number } | null = null;
    for (const cell of surface.cells.filter(failing)) {
      const here = magnitude(coordOf(cell, axis.name));
      const key = othersKey(cell);
      const shown = surface.cells.some(
        (other) => othersKey(other) === key && magnitude(coordOf(other, axis.name)) < here && held(other)
      );
      if (shown && (!best || here < best.magnitude)) best = { cell, magnitude: here };
    }
    if (best) {
      const index = coordOf(best.cell, axis.name);
      return {
        axis: axis.name,
        value: index === undefined ? "?" : (axis.bins[index]?.label ?? String(index)),
        market: marketAxes.map((name) => labelOf(name, coordOf(best!.cell, name)))
      };
    }
  }
  return null;
}
