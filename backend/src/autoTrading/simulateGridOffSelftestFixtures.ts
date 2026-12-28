/**
 * What the selftests of the planner's automatic grid-off model share (simulateGridOff*.selftest.ts): a dark night on
 * a 10 kWh battery, the knobs with automatic grid-off on, and which quarters a run had off the grid, read off its
 * battery. Not a selftest itself.
 */
import { buildSlots, SLOT_MS } from "./planner.ts";
import { simulate } from "./simulate.ts";
import { offGridOwnDrawWatts, offGridWindowGaps } from "./simulateGridOff.ts";
import { BASELINE_FEED_SOLAR_MARGIN_WATTS } from "./simulateConstants.ts";
import { baseKnobs, HOUR_MS, mkPrices, testDayStartMs } from "./plannerSelftestFixtures.ts";
import type { GridOffConfig } from "../config/config.types.ts";
import type { FixedWindow, HorizonValuation, PlannerInput, PlannerKnobs, SimResult } from "./planner.types.ts";

/** The scenarios' times are built on a 10 min lead (the default is shorter) */
export const AUTO_ON: GridOffConfig = {
  ...baseKnobs.grid_off,
  auto_enabled: true,
  reconnect_before_window_minutes: 10,
};
export const NO_VALUE: HorizonValuation = { tailSpot: 1, endEnergySekPerKwh: 0 };

export function knobsWith(gridOff: Partial<GridOffConfig>, rest: Partial<PlannerKnobs> = {}): PlannerKnobs {
  return { ...baseKnobs, ...rest, grid_off: { ...baseKnobs.grid_off, ...gridOff } };
}

export function at(hour: number): number {
  return testDayStartMs + hour * HOUR_MS;
}

export function window(fromHour: number, toHour: number, watts: number): FixedWindow {
  return { startMs: at(fromHour), endMs: at(toHour), watts };
}

/** A dark night from midnight, 500 W of house and 100 W idle draw on a 10 kWh battery, the given windows fixed */
export function nightInput(overrides: Partial<PlannerInput> = {}): PlannerInput {
  return {
    nowMs: testDayStartMs,
    prices: mkPrices(12, () => 1),
    solarWattsAt: () => 0,
    houseLoadWattsAt: () => 500,
    parasiticWatts: 100,
    socPercent: 50,
    capacityWh: 10_000,
    constraintTailHours: 0,
    fixedSells: [],
    fixedBuys: [],
    sellVetoWindows: [],
    buyVetoWindows: [],
    knobs: knobsWith(AUTO_ON),
    ...overrides,
  };
}

export function run(input: PlannerInput): SimResult {
  const slots = buildSlots(input);
  const zeros = new Array(slots.length).fill(0);
  return simulate(input, slots, zeros, [...zeros], NO_VALUE);
}

/** Each quarter of a run off the grid throughout (true), on it (false), or neither (undefined): offGridShareBySlot */
export function offGridBySlot(input: PlannerInput): (boolean | undefined)[] {
  return offGridShareBySlot(input).map(share => (near(share, 1) ? true : near(share, 0) ? false : undefined));
}

export function near(value: number | undefined, expected: number, tolerance = 1e-6): boolean {
  return value !== undefined && Math.abs(value - expected) < tolerance;
}

/**
 * The share of each quarter a run was off the grid, or undefined (a window, or the battery at an edge), read off its
 * battery change: an idle quarter's change on and off the grid differs by exactly the saving
 */
export function offGridShareBySlot(input: PlannerInput): (number | undefined)[] {
  const slots = buildSlots(input);
  const result = run(input);
  const knobs = input.knobs;
  const change = (netW: number, durationH: number) =>
    netW >= 0 ? netW * knobs.charge_efficiency * durationH : (netW / knobs.discharge_efficiency) * durationH;
  return slots.map((slot, slotIndex) => {
    const before = slotIndex === 0 ? (input.socPercent / 100) * input.capacityWh : result.socAfterSlot[slotIndex - 1]!;
    const delta = result.socAfterSlot[slotIndex]! - before;
    const feedW =
      slot.pvW < slot.houseW + input.parasiticWatts + BASELINE_FEED_SOLAR_MARGIN_WATTS ? knobs.baseline_feed_watts : 0;
    const onGridDelta = change(slot.pvW - slot.houseW - input.parasiticWatts - feedW, slot.durationH);
    const offGridDelta = change(
      slot.pvW - slot.houseW - offGridOwnDrawWatts(input.parasiticWatts, feedW, knobs.grid_off_saving_watts),
      slot.durationH
    );
    const share = (delta - onGridDelta) / (offGridDelta - onGridDelta);
    return share > -1e-6 && share < 1 + 1e-6 ? share : undefined;
  });
}

export function slotAt(hour: number): number {
  return Math.round((hour * HOUR_MS) / SLOT_MS);
}

/** The slots from fromHour up to toHour all have this value */
export function allOf<Value>(values: readonly Value[], fromHour: number, toHour: number, expected: Value): boolean {
  return values.slice(slotAt(fromHour), slotAt(toHour)).every(value => value === expected);
}

export function gapsFor(input: PlannerInput, modelHolds = false, holdSlots: number[] = []) {
  const slots = buildSlots(input);
  for (const slotIndex of holdSlots) slots[slotIndex]!.holdW = 100;
  const zeros = new Array(slots.length).fill(0);
  return offGridWindowGaps(input, slots, zeros, zeros, modelHolds);
}
