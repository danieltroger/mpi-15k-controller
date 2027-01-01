/**
 * What the hold pass's searches share (holdAllocation.ts: quarter by quarter, holdRunSearch.ts: whole runs): which
 * quarters may hold, which do, the windows they make, and what they draw from the grid, the measure the hold margin
 * is per kWh of.
 */

import { holdGridDrawWatts, overlapsVeto } from "./simulate.ts";
import { isRunningHoldSlot } from "./runningHold.ts";
import type { AllocationContext, SimResult } from "./planner.types.ts";

/** One hold pass: the candidate schedule, the plan with the holds kept so far, and its simulation budget */
export type HoldPass = { context: AllocationContext; current: SimResult; trialsLeft: number; budgetCut: boolean };

/**
 * The slots a hold is written for: held, with no sell or buy in the slot (one would win over the hold), and
 * the current quarter of a running hold the plan re-plans, as written whatever else the slot got
 */
export function plannedHoldSlots(context: Pick<AllocationContext, "input" | "slots" | "sellW" | "buyW">): number[] {
  const { input, slots, sellW, buyW } = context;
  const holdSlots: number[] = [];
  for (let slotIndex = 0; slotIndex < slots.length; slotIndex++) {
    const plannedHold = slots[slotIndex].holdW > 0 && sellW[slotIndex] === 0 && buyW[slotIndex] === 0;
    if (plannedHold || isRunningHoldSlot(input, slotIndex)) holdSlots.push(slotIndex);
  }
  return holdSlots;
}

/**
 * What these hold slots draw from the grid (kWh, simulate.ts' holdGridDrawWatts at the full net DC-in): the
 * measure the hold margin is per kWh of. It used to be the house plus the ledger's idle draw, which is ~0 W live
 * but was 140 W in the backtest's planner, so the live margin was ~20 % laxer than the backtested one.
 */
export function holdGridImportKwh(context: Pick<AllocationContext, "input" | "slots">, holdSlots: number[]): number {
  const { input, slots } = context;
  return (
    holdSlots.reduce(
      (sum, slotIndex) =>
        sum +
        Math.max(0, holdGridDrawWatts(slots[slotIndex].houseW, input.knobs.hold_net_dc_in_watts, input.knobs)) *
          slots[slotIndex].durationH,
      0
    ) / 1000
  );
}

/**
 * A quarter a hold may go into: priced, dark (forecast PV below the house and the inverter's idle draw: in
 * sun a hold would only import what PV covers), free of planned sells and buys, of the user's windows and
 * of buy vetoes (a hold is a buy window), and not held yet
 */
export function slotHoldable(context: AllocationContext, slotIndex: number): boolean {
  const { input, slots, sellW, buyW } = context;
  const slot = slots[slotIndex];
  // Even a trickle would ask the inverter to charge again before the release is confirmed.
  if (input.runningBuyReplanEnabled && input.runningBuyStepDownStarted && slot.startMs <= input.nowMs) return false;
  return (
    slot.spot !== undefined &&
    slot.holdW === 0 &&
    sellW[slotIndex] === 0 &&
    buyW[slotIndex] === 0 &&
    slot.fixedSellW === 0 &&
    slot.fixedBuyW === 0 &&
    slot.pvW < slot.houseW + input.parasiticWatts &&
    !overlapsVeto(slot, input.buyVetoWindows)
  );
}

/** Whether the slot holds: the hold pass's hold, or the current quarter of a running hold the plan re-plans */
export function slotHeld(context: AllocationContext, slotIndex: number): boolean {
  return context.slots[slotIndex].holdW > 0 || isRunningHoldSlot(context.input, slotIndex);
}

/** Time-contiguous runs of the slots a hold is written for (plannedHoldSlots) */
export function holdRuns(context: AllocationContext): number[][] {
  const runs: number[][] = [];
  for (const slotIndex of plannedHoldSlots(context)) {
    const lastRun = runs[runs.length - 1];
    const previous = lastRun?.[lastRun.length - 1];
    if (previous === slotIndex - 1 && contiguousInTime(context, previous, slotIndex)) lastRun.push(slotIndex);
    else runs.push([slotIndex]);
  }
  return runs;
}

/** Whether slots fromIndex…toIndex follow each other without a gap in the price feed */
export function contiguousInTime(context: AllocationContext, fromIndex: number, toIndex: number): boolean {
  const { slots } = context;
  for (let slotIndex = fromIndex + 1; slotIndex <= toIndex; slotIndex++) {
    if (slots[slotIndex].startMs !== slots[slotIndex - 1].endMs) return false;
  }
  return true;
}
