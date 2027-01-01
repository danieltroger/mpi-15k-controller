/**
 * The planner's hold pass (called by generatePlan last, after the sell and buy passes). A hold quarter runs
 * the house from the grid through a buy window at hold_power_watts: while AC charging is on the inverter
 * feeds the house from the grid and only trickles into the battery, so the battery keeps its energy for
 * pricier hours without the round trip a buy-and-use costs. That only pays when the kept energy is worth
 * something past the horizon, so the pass runs only while the terminal value applies (simulate.ts's
 * holdsModelled).
 *
 * Last, not before the pre-buy: there the greedy, judged against a plan with no buys yet, kept holds at dear
 * quarters because they averted a projected shortfall, which left the pre-buy (and its cheaper energy)
 * nothing to avert. In the 2022-11 → 2026-11 backtest on top of the terminal value at its defaults that lost
 * money against the terminal value alone, ~100–230 SEK per winter behind holding last.
 */

import { acceptHoldRuns } from "./holdRunSearch.ts";
import { contiguousInTime, holdGridImportKwh, holdRuns, slotHeld, slotHoldable, type HoldPass } from "./holdSlots.ts";
import { holdsModelled, holdsUnplannableReason, simulate } from "./simulate.ts";
import { isRunningHoldSlot } from "./runningHold.ts";
import { SLOT_MS } from "./slotDuration.ts";
import type { AllocationContext, SimResult } from "./planner.types.ts";

/**
 * Simulations the hold pass may spend, as a block search its 400 (blockBuying.ts): a guard, not a tunable.
 * The pass tries each dark priced quarter once (≤ ~140 over a 35 h horizon) plus a bridge per gap, and with what
 * that leaves the runs (~100, holdRunSearch.ts). So the budget rarely binds: on an unusually long horizon, and in
 * 0.4 % of random plans with at most 35 h of prices, which lost nothing by it. The pi Zero 2 W plans on the event loop
 * the inverter comms share. A cut-short pass says so in the plan notes.
 */
const HOLD_PASS_TRIALS = 400;
/**
 * What bridging after the runs may spend even when they used the budget up (one per gap, a handful a plan): each gap
 * left open is a relay cycle and an EDB0/EDB1 pair for nothing
 */
const BRIDGE_TRIALS = 20;

export type HoldPassResult = {
  result: SimResult;
  /** The budget ran out before every candidate quarter and run was tried */
  budgetCut: boolean;
};

/**
 * Main: holds the free dark quarters where that pays, one by one and then in runs, keeping a hold when the plan
 * gains at least hold_margin_sek_per_kwh per kWh it draws from the grid (holdGridImportKwh). The gain is what
 * simulate counts: the import now against the battery energy kept (its end-of-plan value, a later shortfall import
 * averted), the lost baseline feed, the net DC-in and hold_overhead_watts. The runs only add to what the
 * quarters gave, so with them the plan is never worth less. Leaves each hold's power in slot.holdW; a no-op unless
 * the plan models holds. A running hold the plan re-plans (runningHold.ts) holds the current quarter as a fixed
 * window: a gap after it is bridged like one after any hold, a run can continue it, and the window that does is never
 * too short (it has started already).
 */
export function allocateHolds(context: AllocationContext, resultSoFar: SimResult): HoldPassResult {
  const { input, valuation } = context;
  if (!holdsModelled(input.knobs, valuation) || input.knobs.hold_power_watts <= 0) {
    return { result: resultSoFar, budgetCut: false };
  }
  const pass: HoldPass = { context, current: resultSoFar, trialsLeft: HOLD_PASS_TRIALS, budgetCut: false };
  holdQuarterByQuarter(pass);
  const withoutRuns = pass.current;
  acceptHoldRuns(pass);
  // A run can end a short gap away from another hold. What bridging may cost must not eat what the runs gained
  if (pass.current !== withoutRuns) {
    pass.trialsLeft = Math.max(pass.trialsLeft, BRIDGE_TRIALS);
    bridgeHoldGaps(pass, withoutRuns.revenueSek);
  }
  return { result: pass.current, budgetCut: pass.budgetCut };
}

/**
 * The first search: every free quarter by itself, cheapest first, then gaps of up to hold_bridge_minutes between holds
 * are held through when that costs at most fragmentation_tolerance_sek_per_window, and runs shorter than
 * hold_min_window_minutes are dropped. Exported for the selftest that compares it with the whole pass.
 */
export function holdQuarterByQuarter(pass: HoldPass) {
  const beforeHolds = pass.current;
  acceptCheapestHolds(pass);
  bridgeHoldGaps(pass);
  pass.current = dropShortHoldRuns(pass.context, pass.current);
  const { input, slots, feasibleVsBase } = pass.context;
  if (input.runningBuyReplanEnabled && !feasibleVsBase(pass.current)) {
    // A later hold can depend on energy saved by a short one we just dropped. Let the run
    // search start over from the feasible plan. The running quarter and user holds are fixed
    // in fixedBuyW, so clearing only the tentative holds preserves them.
    for (const slot of slots) slot.holdW = 0;
    pass.current = beforeHolds;
  }
}

/** The power each slot's hold is written at: the hold pass's, and a running hold's own in its current quarter */
export function holdWattsBySlot(context: Pick<AllocationContext, "input" | "slots">): number[] {
  const { input, slots } = context;
  return slots.map((slot, slotIndex) =>
    input.runningHold && isRunningHoldSlot(input, slotIndex) ? input.runningHold.watts : slot.holdW
  );
}

/**
 * The plan note on the holds it writes, or on why it can't plan any although hold_enabled is on with a
 * terminal value; undefined otherwise
 */
export function holdNote(
  context: Pick<AllocationContext, "input" | "slots" | "valuation">,
  holdSlots: number[],
  windowCount: number,
  budgetCut: boolean
): string | undefined {
  const { input, slots, valuation } = context;
  const unplannable = holdsUnplannableReason(input.knobs);
  if (input.knobs.hold_enabled === true && valuation.endEnergySekPerKwh > 0 && unplannable) {
    return `No holds planned: ${unplannable}`;
  }
  const budgetNote = budgetCut ? " (the hold pass ran out of simulations before trying every quarter and run)" : "";
  if (!holdSlots.length) return budgetCut ? `No holds${budgetNote}` : undefined;
  const knobs = input.knobs;
  const hours = holdSlots.reduce((sum, slotIndex) => sum + slots[slotIndex].durationH, 0);
  const gridKwh = holdGridImportKwh(context, holdSlots);
  const netDcInW = knobs.hold_net_dc_in_watts;
  const batteryNote =
    netDcInW < 0 ? `taking ${-netDcInW} W out of the battery` : `netting ${netDcInW} W into the battery`;
  return `Holding in ${windowCount} window(s), ${hours.toFixed(1)} h: the house runs on the grid at cheap hours (~${gridKwh.toFixed(1)} kWh) and the battery keeps its energy — ${knobs.hold_power_watts} W windows ${batteryNote}, ${knobs.hold_overhead_watts} W assumed extra grid draw, ${knobs.hold_margin_sek_per_kwh} SEK/kWh margin${budgetNote}`;
}

/** The greedy: every holdable quarter once, cheapest first (the earlier one on a tie) */
function acceptCheapestHolds(pass: HoldPass) {
  const { input, slots, sellW, buyW, valuation, feasibleVsBase } = pass.context;
  const knobs = input.knobs;
  const candidates = slots
    .map((slot, slotIndex) => ({ slot, slotIndex }))
    .filter(({ slotIndex }) => slotHoldable(pass.context, slotIndex))
    .sort((cheaper, pricier) => cheaper.slot.spot! - pricier.slot.spot!);
  for (const { slot, slotIndex } of candidates) {
    if (pass.trialsLeft <= 0) {
      pass.budgetCut = true;
      return;
    }
    slot.holdW = knobs.hold_power_watts;
    pass.trialsLeft--;
    const trial = simulate(input, slots, sellW, buyW, valuation);
    const gainSek = trial.revenueSek - pass.current.revenueSek;
    const gridImportKwh = holdGridImportKwh(pass.context, [slotIndex]);
    if (feasibleVsBase(trial) && gainSek > 0 && gainSek >= knobs.hold_margin_sek_per_kwh * gridImportKwh) {
      pass.current = trial;
    } else {
      slot.holdW = 0;
    }
  }
}

/**
 * Holds through gaps of up to hold_bridge_minutes between two holds, when every quarter in the gap could
 * hold and doing so costs at most fragmentation_tolerance_sek_per_window: the runtime then sees one window
 * instead of two (an EDB0/EDB1 pair fewer). Never below minimumRevenueSek for the plan.
 */
function bridgeHoldGaps(pass: HoldPass, minimumRevenueSek = -Infinity) {
  const { input, slots, sellW, buyW, valuation, feasibleVsBase } = pass.context;
  const knobs = input.knobs;
  const bridgeSlots = Math.floor((knobs.hold_bridge_minutes * 60_000) / SLOT_MS);
  if (bridgeSlots <= 0) return;
  for (let gapStart = 1; gapStart < slots.length; gapStart++) {
    if (!slotHeld(pass.context, gapStart - 1) || slots[gapStart].holdW > 0) continue;
    let gapEnd = gapStart;
    while (gapEnd < slots.length && !(slots[gapEnd].holdW > 0) && gapEnd - gapStart < bridgeSlots) gapEnd++;
    if (gapEnd >= slots.length || !(slots[gapEnd].holdW > 0)) continue;
    const gap = Array.from({ length: gapEnd - gapStart }, (_, offset) => gapStart + offset);
    if (!gap.every(slotIndex => slotHoldable(pass.context, slotIndex))) continue;
    if (!contiguousInTime(pass.context, gapStart - 1, gapEnd)) continue;
    if (pass.trialsLeft <= 0) {
      pass.budgetCut = true;
      return;
    }
    for (const slotIndex of gap) slots[slotIndex].holdW = knobs.hold_power_watts;
    pass.trialsLeft--;
    const trial = simulate(input, slots, sellW, buyW, valuation);
    if (
      feasibleVsBase(trial) &&
      trial.revenueSek >= minimumRevenueSek &&
      trial.revenueSek - pass.current.revenueSek >= -knobs.fragmentation_tolerance_sek_per_window
    ) {
      pass.current = trial;
    } else {
      for (const slotIndex of gap) slots[slotIndex].holdW = 0;
    }
    gapStart = gapEnd;
  }
}

/**
 * Drops hold runs shorter than hold_min_window_minutes, a run being time-contiguous holds, and re-simulates
 * when it dropped any. Not the run continuing a running hold: that window has started already, so ending it
 * sooner saves no EDB1/EDB0 pair.
 */
function dropShortHoldRuns(context: AllocationContext, resultSoFar: SimResult): SimResult {
  const { input, slots, sellW, buyW, valuation } = context;
  let dropped = false;
  for (const run of holdRuns(context)) {
    if (isRunningHoldSlot(input, run[0])) continue;
    const runMinutes = (slots[run[run.length - 1]].endMs - slots[run[0]].startMs) / 60_000;
    if (runMinutes >= input.knobs.hold_min_window_minutes) continue;
    for (const slotIndex of run) slots[slotIndex].holdW = 0;
    dropped = true;
  }
  return dropped ? simulate(input, slots, sellW, buyW, valuation) : resultSoFar;
}
