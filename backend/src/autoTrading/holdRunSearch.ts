/**
 * The hold pass's second search (holdAllocation.ts): runs of quarters, after the quarter-by-quarter one. A window
 * costs something once, however long it is: with automatic grid-off, the inverter is back on the grid from before
 * the window starts. A quarter alone can fail on that where several together pay, and then the quarter-by-quarter
 * search never gets started in a cheap stretch (seen live on 2026-12-28: no hold in the cheapest hours of the plan).
 *
 * The search grows one run per free stretch, from its cheapest quarter outward, always to the cheaper neighbour,
 * and keeps the length that nets the most. On 455 plans of the 2023-24 → 2026-27 backtest that took ~100 simulations
 * a plan, for 98 % or more of the value that trying every start and length, and every part to take out again, found
 * with ~4,000. Giving a growth up once it had lost 0.1–0.4 SEK again saved up to 75 of the ~100 and cost 2–50 % of the
 * gain: a run often has to get past a few dear quarters.
 */

import { contiguousInTime, holdGridImportKwh, holdRuns, slotHeld, slotHoldable, type HoldPass } from "./holdSlots.ts";
import { isRunningHoldSlot } from "./runningHold.ts";
import { simulate } from "./simulate.ts";
import type { AllocationContext, SimResult } from "./planner.types.ts";

/**
 * Main: adds hold runs to the plan in pass.current while one pays, each judged as a quarter is: feasible, a gain, and
 * at least hold_margin_sek_per_kwh per kWh it draws from the grid. So the plan is never worth less than before. Only
 * windows of at least hold_min_window_minutes are tried, so no run needs dropping afterwards. A stretch that gave a
 * run is searched again in what it left free; one that gave none is done.
 */
export function acceptHoldRuns(pass: HoldPass) {
  const searched = new Set<number>();
  for (;;) {
    const seedIndex = cheapestFreeQuarter(pass.context, searched);
    if (seedIndex === undefined) return;
    if (pass.trialsLeft <= 0) {
      pass.budgetCut = true;
      return;
    }
    const growth = growthOrder(pass.context, seedIndex);
    if (!holdBestRun(pass, growth)) for (const slotIndex of growth) searched.add(slotIndex);
  }
}

/**
 * Holds growth's quarters one after another and keeps as many as net the most beyond the margin, less the stretches
 * that lost on the way (dropLosingStretches). Returns whether any did; pass.current is the plan with them then.
 */
function holdBestRun(pass: HoldPass, growth: number[]): boolean {
  const { input, slots, sellW, buyW, valuation, feasibleVsBase } = pass.context;
  const knobs = input.knobs;
  const revenueBeforeSek = pass.current.revenueSek;
  let best: { quarters: number; result: SimResult; netGainSek: number } | undefined;
  /** What each quarter changed the run's net gain by when it joined; none until the window is long enough to try */
  const netAddedSek = new Map<number, number>();
  let marginSek = 0;
  let previousNetGainSek = 0;
  let heldQuarters = 0;
  for (const slotIndex of growth) {
    if (pass.trialsLeft <= 0) {
      pass.budgetCut = true;
      break;
    }
    slots[slotIndex].holdW = knobs.hold_power_watts;
    heldQuarters++;
    marginSek += knobs.hold_margin_sek_per_kwh * holdGridImportKwh(pass.context, [slotIndex]);
    if (!holdRunsLongEnough(pass.context)) continue;
    pass.trialsLeft--;
    const trial = simulate(input, slots, sellW, buyW, valuation);
    const gainSek = trial.revenueSek - revenueBeforeSek;
    const netGainSek = gainSek - marginSek;
    netAddedSek.set(slotIndex, netGainSek - previousNetGainSek);
    previousNetGainSek = netGainSek;
    const pays = feasibleVsBase(trial) && gainSek > 0 && netGainSek >= 0;
    if (pays && (!best || netGainSek > best.netGainSek)) best = { quarters: heldQuarters, result: trial, netGainSek };
  }
  for (const slotIndex of growth.slice(best?.quarters ?? 0, heldQuarters)) slots[slotIndex].holdW = 0;
  if (!best) return false;
  pass.current = best.result;
  dropLosingStretches(pass, growth.slice(0, best.quarters), netAddedSek);
  return true;
}

/**
 * Tries a run without the stretches that lost when they joined, margin included: growing past them can pay when cheap
 * quarters lie behind, but they don't have to stay. Each stretch is tried once, whole and in one simulation. One in
 * the middle of the run stays when splitting the window there costs more than holding through.
 * A quarter is judged only by what it added when it joined, and later ones can make it useless (a buy that fills the
 * battery anyway), so a run can still hold a stretch that loses a little: at the live settings in 34 of 600 plans, by
 * at most 0.46 SEK (16 of 600 before there were runs). The run as a whole always gains.
 */
function dropLosingStretches(pass: HoldPass, run: number[], netAddedSek: ReadonlyMap<number, number>) {
  const { input, slots, sellW, buyW, valuation, feasibleVsBase } = pass.context;
  const knobs = input.knobs;
  const losingQuarters = run
    .filter(slotIndex => (netAddedSek.get(slotIndex) ?? 0) < 0)
    .sort((earlier, later) => earlier - later);
  const losingStretches: number[][] = [];
  for (const slotIndex of losingQuarters) {
    const lastStretch = losingStretches[losingStretches.length - 1];
    if (lastStretch?.[lastStretch.length - 1] === slotIndex - 1) lastStretch.push(slotIndex);
    else losingStretches.push([slotIndex]);
  }
  for (const stretch of losingStretches) {
    if (pass.trialsLeft <= 0) {
      pass.budgetCut = true;
      return;
    }
    for (const slotIndex of stretch) slots[slotIndex].holdW = 0;
    if (holdRunsLongEnough(pass.context)) {
      pass.trialsLeft--;
      const trial = simulate(input, slots, sellW, buyW, valuation);
      const marginSavedSek = knobs.hold_margin_sek_per_kwh * holdGridImportKwh(pass.context, stretch);
      if (feasibleVsBase(trial) && trial.revenueSek + marginSavedSek > pass.current.revenueSek) {
        pass.current = trial;
        continue;
      }
    }
    for (const slotIndex of stretch) slots[slotIndex].holdW = knobs.hold_power_watts;
  }
}

/** The cheapest quarter a hold may go into that no growth has covered in vain (the earlier one on a tie) */
function cheapestFreeQuarter(context: AllocationContext, searched: ReadonlySet<number>): number | undefined {
  const { slots } = context;
  let cheapestIndex: number | undefined;
  for (let slotIndex = 0; slotIndex < slots.length; slotIndex++) {
    if (searched.has(slotIndex) || !slotHoldable(context, slotIndex)) continue;
    if (cheapestIndex === undefined || slots[slotIndex].spot! < slots[cheapestIndex].spot!) cheapestIndex = slotIndex;
  }
  return cheapestIndex;
}

/**
 * The free quarters of seedIndex's stretch in the order a run grows over them: outward from the seed, to the cheaper
 * neighbour each time. A quarter held already is part of the stretch and joins by itself, so a run can meet a
 * window and save it its own start. The stretch ends where a quarter can't hold or the price feed has a gap.
 */
function growthOrder(context: AllocationContext, seedIndex: number): number[] {
  const { slots } = context;
  const order = [seedIndex];
  let leftIndex = seedIndex - 1;
  let rightIndex = seedIndex + 1;
  for (;;) {
    while (leftIndex >= 0 && slotHeld(context, leftIndex) && contiguousInTime(context, leftIndex, leftIndex + 1)) {
      leftIndex--;
    }
    while (
      rightIndex < slots.length &&
      slotHeld(context, rightIndex) &&
      contiguousInTime(context, rightIndex - 1, rightIndex)
    ) {
      rightIndex++;
    }
    const leftFree =
      leftIndex >= 0 && slotHoldable(context, leftIndex) && contiguousInTime(context, leftIndex, leftIndex + 1);
    const rightFree =
      rightIndex < slots.length &&
      slotHoldable(context, rightIndex) &&
      contiguousInTime(context, rightIndex - 1, rightIndex);
    if (!leftFree && !rightFree) return order;
    const growLeft = leftFree && (!rightFree || slots[leftIndex].spot! < slots[rightIndex].spot!);
    order.push(growLeft ? leftIndex-- : rightIndex++);
  }
}

/**
 * Whether every hold window is hold_min_window_minutes long, as dropShortHoldRuns (holdAllocation.ts) wants them: the
 * one that continues a running hold may be shorter, it has started already
 */
function holdRunsLongEnough(context: AllocationContext): boolean {
  const { input, slots } = context;
  return holdRuns(context).every(
    run =>
      isRunningHoldSlot(input, run[0]) ||
      (slots[run[run.length - 1]].endMs - slots[run[0]].startMs) / 60_000 >= input.knobs.hold_min_window_minutes
  );
}
