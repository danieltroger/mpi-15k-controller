/**
 * Contiguous blocks for a running charge or a plan with a terminal value (preBuyAtCheapHours).
 * First the energy budgeted by the previous plan, then any remaining shortfall and finally stock. A block search
 * (bestBuyBlock) tries the most promising starts first within a budget of simulations, so a plan stays within
 * a few milliseconds of one without the terminal value.
 */

import {
  GRID_CHARGE_UP_TO_SOC_FRACTION,
  gridChargeWatts,
  overlapsVeto,
  simulate,
  startsBelowFloor,
} from "./simulate.ts";
import { committedChargeWh } from "./runningBuy.ts";
import { SLOT_MS } from "./slotDuration.ts";
import type { AllocationContext, PlannerInput, PreBuyResult, SimResult, Slot } from "./planner.types.ts";

/**
 * Pre-buying with a terminal value, in contiguous blocks (bestBuyBlock). A buy that adds stock "pays" through
 * the end-of-plan credit, so the cheapest-first loop (buyAllocation.ts's preBuyAgainstUnavoidableImport) would
 * accept a top-up in every quarter the house drains, each its own heavy grid-charge window (heavy charge ends
 * are the inverter's DC-idle latch risk).
 * Only the energy left at the end is credited, so one block where the battery has the most room reaches
 * about the same end SOC. First blocks that avert the shortfall (the import an empty battery forces) at
 * min_buy_saving_sek_per_kwh — they top the battery up as far as that margin pays, the energy left being
 * credited — then one stocking block for after the horizon at terminal_value_min_saving_sek_per_kwh; the
 * next plan run can add another.
 */
export function preBuyWithTerminalValue(
  context: AllocationContext,
  resultSoFar: SimResult,
  notes: string[]
): PreBuyResult {
  const knobs = context.input.knobs;
  let current = resultSoFar;
  const acceptedBuy: number[] = [];
  if (knobs.max_buy_power_watts <= 0) {
    return { result: current, acceptedBuy, stockingBuySlots: new Set(), stockedKwh: 0 };
  }
  const pass = { trialsLeft: PRE_BUY_PASS_TRIALS };
  // Spend this allowance once, before looking for extra shortfalls or stock. The last quarter may
  // straddle the target, but even a longer minimum window cannot subsidise another quarter.
  const committedWh = committedChargeWh(context.input, context.slots, current);
  while (committedWh > 0) {
    const remainingWh = committedWh - (current.boughtWh - resultSoFar.boughtWh);
    if (remainingWh < 1) break;
    const block = searchBuyBlock(context, pass, current, { kind: "committed", remainingWh });
    if (!block) break;
    current = block.result;
    acceptedBuy.push(...block.slotIndexes);
  }
  if (current.shortfallImportWh > 500) {
    notes.push(
      `Projected unavoidable import of ${(current.shortfallImportWh / 1000).toFixed(1)} kWh — evaluating pre-buying at cheap hours`
    );
    while (current.shortfallImportWh > 500) {
      const avertingBlock = searchBuyBlock(context, pass, current, { kind: "shortfall" });
      if (!avertingBlock) break;
      current = avertingBlock.result;
      acceptedBuy.push(...avertingBlock.slotIndexes);
    }
  }
  const stockingBlock =
    context.valuation.endEnergySekPerKwh > 0 ? searchBuyBlock(context, pass, current, { kind: "stock" }) : undefined;
  if (!stockingBlock) return { result: current, acceptedBuy, stockingBuySlots: new Set(), stockedKwh: 0 };
  acceptedBuy.push(...stockingBlock.slotIndexes);
  return {
    result: stockingBlock.result,
    acceptedBuy,
    stockingBuySlots: new Set(stockingBlock.slotIndexes),
    stockedKwh: (stockingBlock.result.boughtWh - current.boughtWh) / 1000,
  };
}

/**
 * Simulations one block search (bestBuyBlock) may spend, as consolidation's 400 cap its moves: a guard, not a
 * tunable. Unbounded, the search grew every start until the battery was full, O(slots²) simulations, up to
 * ~0.5 s per plan on the dev VM; the pi Zero 2 W is several times slower and plans on the event loop the
 * inverter comms share. Per search, not per pass: shared, the first averting block of a multi-day shortfall
 * used it up and the later ones were never searched (17 SEK per plan lost on deep-winter inputs in the PR #82
 * fuzz, against 0.15 SEK per search).
 */
const BLOCK_SEARCH_TRIALS = 400;
/**
 * Simulations all block searches of one pre-buy pass may spend together: a sanity cap for a plan with many
 * separate shortfalls (each averting block is a search of its own), so no plan runs unbounded on the pi. On
 * the PR #82 deep-winter inputs 12 searches' worth came within 0.03 SEK per plan of no cap, at ≤ ~50 ms on
 * the dev VM; 6 cost 0.46 SEK per plan.
 */
const PRE_BUY_PASS_TRIALS = 12 * BLOCK_SEARCH_TRIALS;
/**
 * The step for a full fill at the requested power: every quarter at 15 kW (a full fill is ~19), every
 * hour at 3 kW. A temporary charge limit can add more lengths. A running end always uses single quarters.
 */
const BLOCK_LENGTHS_PER_START = 24;

type BuyPurpose = { kind: "committed"; remainingWh: number } | { kind: "shortfall" | "stock" };
/** One block search: the candidate schedule, its margin and the simulations it has left. */
type BlockSearch = { context: AllocationContext; trialsLeft: number; purpose: BuyPurpose };

/** A block's footprint rules: in slots, at least a written window long and at most what fills an empty battery */
type BlockShape = {
  minimumSlots: number;
  maximumSlots: number;
  lengthStep: number;
  free: boolean[];
  continuation?: number;
};

/** bestBuyBlock with a budget of its own, drawn from what the pre-buy pass has left */
function searchBuyBlock(
  context: AllocationContext,
  pass: { trialsLeft: number },
  resultSoFar: SimResult,
  purpose: BuyPurpose
): { result: SimResult; slotIndexes: number[] } | undefined {
  const budget = Math.min(BLOCK_SEARCH_TRIALS, pass.trialsLeft);
  if (budget <= 0) return undefined;
  const search: BlockSearch = { context, trialsLeft: budget, purpose };
  const block = bestBuyBlock(search, resultSoFar);
  pass.trialsLeft -= budget - search.trialsLeft;
  return block;
}

/**
 * The contiguous block of free priced slots, bought at max_buy_power_watts and at least min_window_minutes
 * long, that adds the most value beyond the margin for its purpose. Within the search's simulation
 * budget: the most promising starts (cheapest first) are tried first, and the lengths tried per start are
 * capped (blockFromStart). Leaves the chosen block's power in context.buyW; undefined when no block
 * qualifies and pays.
 */
function bestBuyBlock(
  search: BlockSearch,
  resultSoFar: SimResult
): { result: SimResult; slotIndexes: number[] } | undefined {
  const { input, slots, sellW, buyW, valuation } = search.context;
  const knobs = input.knobs;
  const slotHours = SLOT_MS / 3_600_000;
  // Add the charging time lost to the measured limit. At 3.4 kW for four hours a 15 kW
  // setpoint needs about twelve extra quarters. The search budget still caps simulations.
  const fullPowerSlots =
    Math.ceil(
      (GRID_CHARGE_UP_TO_SOC_FRACTION * input.capacityWh) /
        (knobs.max_buy_power_watts * knobs.charge_efficiency * slotHours)
    ) + 1;
  const lostSlots = input.runningBuyReplanEnabled
    ? slots.reduce(
        (sum, slot) => sum + (1 - gridChargeWatts(slot, knobs.max_buy_power_watts) / knobs.max_buy_power_watts),
        0
      )
    : 0;
  const maximumSlots = fullPowerSlots + Math.ceil(lostSlots);
  const continuation = continuationStart(search.context);
  const shape: BlockShape = {
    minimumSlots: Math.max(1, Math.ceil((knobs.min_window_minutes * 60_000) / SLOT_MS)),
    maximumSlots,
    // The limit should buy us more search range without coarsening full-power quarters after it expires.
    lengthStep: Math.max(1, Math.ceil(fullPowerSlots / BLOCK_LENGTHS_PER_START)),
    free: slots.map((slot, slotIndex) => slotFreeForBlockBuy(search.context, slotIndex)),
    continuation,
  };
  let continuing: SimResult | undefined;
  let best: { startIndex: number; length: number; result: SimResult; netGainSek: number } | undefined;
  for (const startIndex of blockStartsByPromise(slots, shape, lostSlots > 0)) {
    if (search.trialsLeft <= 0) break;
    const candidate = blockFromStart(search, resultSoFar, startIndex, shapeForStart(shape, startIndex));
    if (!candidate || candidate.netGainSek <= 0) continue;
    // The continuation was tried first. An extra stop/start of a heavy charge has a cost
    // the simulation cannot see, so only interrupt it for a meaningful gain.
    if (startIndex === continuation) continuing = candidate.result;
    else if (continuation !== undefined) {
      const minimumGain = Math.max(0, knobs.opportunistic_replan_min_gain_sek ?? 2);
      if (candidate.netGainSek < minimumGain) continue;
      if (continuing) {
        // A later block at full power can be much larger than the profitable stretch before a
        // price spike. Only compare the energy it would actually move. A second search can
        // still buy the rest after the spike.
        const movedShare = Math.min(
          1,
          (continuing.boughtWh - resultSoFar.boughtWh) / (candidate.result.boughtWh - resultSoFar.boughtWh)
        );
        const difference =
          (candidate.result.revenueSek - resultSoFar.revenueSek) * movedShare -
          (continuing.revenueSek - resultSoFar.revenueSek);
        if (difference < minimumGain || difference <= 1e-8) continue;
      }
    }
    // Ties between two new blocks go to the later one: it leaves the battery fuller for longer
    const better =
      !best ||
      candidate.netGainSek > best.netGainSek ||
      (candidate.netGainSek === best.netGainSek && startIndex > best.startIndex);
    if (better) best = { startIndex, ...candidate };
  }
  if (!best) return undefined;
  const { startIndex } = best;
  const length = lengthWithoutFullBatteryEnd(
    search.context,
    best.result,
    startIndex,
    best.length,
    shapeForStart(shape, startIndex)
  );
  const slotIndexes = Array.from({ length }, (_, offset) => startIndex + offset);
  for (const slotIndex of slotIndexes) buyW[slotIndex] = knobs.max_buy_power_watts;
  // A trimmed quarter bought nothing, but it held the baseline feed off: simulate the block as it is written
  const result = length === best.length ? best.result : simulate(input, slots, sellW, buyW, valuation);
  return { result, slotIndexes };
}

/**
 * The block's length without the quarters at its end that start on a full battery. A coarse length step
 * (low buy power) can take some in; they'd buy nothing but hold a charge window open, and the window would
 * claim energy the projection doesn't count.
 */
function lengthWithoutFullBatteryEnd(
  context: AllocationContext,
  blockResult: SimResult,
  startIndex: number,
  length: number,
  shape: BlockShape
): number {
  const { input } = context;
  const fullWh = input.capacityWh * GRID_CHARGE_UP_TO_SOC_FRACTION;
  let trimmedLength = length;
  while (trimmedLength > shape.minimumSlots) {
    const lastIndex = startIndex + trimmedLength - 1;
    const socAtStartWh =
      lastIndex === 0 ? (input.socPercent / 100) * input.capacityWh : blockResult.socAfterSlot[lastIndex - 1];
    if (socAtStartWh < fullWh) break;
    trimmedLength--;
  }
  return trimmedLength;
}

/**
 * The best block from one start: grown from the minimum length in lengthStep steps (the shorter ones aren't
 * simulated, they'd never be written), and no further once the battery is full, the free run or the price feed
 * breaks, or the start doesn't qualify at its shortest (a block that doesn't avert the shortfall at its
 * shortest won't by growing). Leaves context.buyW as it found it.
 */
function blockFromStart(
  search: BlockSearch,
  resultSoFar: SimResult,
  startIndex: number,
  shape: BlockShape
): { length: number; result: SimResult; netGainSek: number } | undefined {
  const { input, slots, sellW, buyW, valuation, feasibleVsBase } = search.context;
  const { purpose } = search;
  const margin =
    purpose.kind === "stock"
      ? input.knobs.terminal_value_min_saving_sek_per_kwh
      : input.knobs.min_buy_saving_sek_per_kwh;
  const runSlots = contiguousFreeSlots(slots, shape, startIndex);
  let best: { length: number; result: SimResult; netGainSek: number } | undefined;
  let previousBoughtWh = resultSoFar.boughtWh;
  let previousRevenueSek = resultSoFar.revenueSek;
  let setUpToIndex = startIndex - 1;
  for (const blockSlots of blockLengths(shape, runSlots)) {
    if (search.trialsLeft <= 0) break;
    for (; setUpToIndex < startIndex + blockSlots - 1; setUpToIndex++) {
      buyW[setUpToIndex + 1] = input.knobs.max_buy_power_watts;
    }
    search.trialsLeft--;
    const trial = simulate(input, slots, sellW, buyW, valuation);
    if (trial.boughtWh <= previousBoughtWh) break;
    // Don't carry an expensive quarter on the back of a much cheaper stretch either side.
    // The next search can resume after the price spike.
    // Without a terminal value the first cheap quarters may themselves avert cheap imports.
    // Keep searching until their block has reached the expensive shortfall it can displace.
    if (
      input.runningBuy &&
      !chargingUpToFloor(input, trial, setUpToIndex) &&
      trial.revenueSek <= previousRevenueSek &&
      (valuation.endEnergySekPerKwh > 0 || (best && best.netGainSek > 0))
    )
      break;
    previousRevenueSek = trial.revenueSek;
    previousBoughtWh = trial.boughtWh;
    if (purpose.kind === "committed") {
      const beforeLastWh = trial.boughtWh - resultSoFar.boughtWh - trial.boughtWhPerSlot[setUpToIndex];
      if (beforeLastWh >= purpose.remainingWh - 1 || slots[setUpToIndex].endMs > input.committedBuy!.validUntilMs)
        break;
    }
    if (
      !feasibleVsBase(trial) ||
      (purpose.kind === "shortfall" && !(trial.shortfallImportWh < resultSoFar.shortfallImportWh - 1))
    ) {
      if (blockSlots === shape.minimumSlots) break;
      continue;
    }
    // Measure a block against the total required saving on the new kWh.
    const extraBoughtKwh = (trial.boughtWh - resultSoFar.boughtWh) / 1000;
    const netGainSek = trial.revenueSek - resultSoFar.revenueSek - margin * extraBoughtKwh;
    // For energy already budgeted, the whole continuation must still clear its margin. Prefer
    // keeping the last profitable quarter in that block over a separate top-up a few hours later.
    const keepCharging = purpose.kind === "committed" && startIndex === shape.continuation && netGainSek > 0;
    if (!best || netGainSek > best.netGainSek || keepCharging) best = { length: blockSlots, result: trial, netGainSek };
    // After using the allowance a remaining shortfall can justify another block. Stop once
    // covered so buying a tiny deficit doesn't discount a whole second fill.
    if (
      purpose.kind === "shortfall" &&
      trial.shortfallImportWh <= 500 &&
      input.runningBuyReplanEnabled &&
      input.committedBuy &&
      input.committedBuy.validUntilMs > input.nowMs
    )
      break;
  }
  for (let slotIndex = startIndex; slotIndex <= setUpToIndex; slotIndex++) buyW[slotIndex] = 0;
  return best;
}

/** Whether a block that ends with lastSlotIndex has only brought a battery that started below the emergency floor up to it */
function chargingUpToFloor(input: PlannerInput, trial: SimResult, lastSlotIndex: number): boolean {
  const floorWh = (input.knobs.emergency_soc_floor_percent / 100) * input.capacityWh;
  return startsBelowFloor(input) && trial.socAfterSlot[lastSlotIndex] <= floorWh;
}

/** The lengths tried from one start: the minimum, then every lengthStep, and the free run's end */
function blockLengths(shape: BlockShape, runSlots: number): number[] {
  const lengths: number[] = [];
  for (let length = shape.minimumSlots; length < runSlots; length += shape.lengthStep) lengths.push(length);
  lengths.push(runSlots);
  return lengths;
}

/**
 * Try the cheapest mean spot over the minimum length first. At reduced power, try the longer
 * runs on a tie: the search budget can otherwise run out on the last few hours of a flat price
 * before ever testing a start early enough to fill. The later start wins remaining ties.
 */
function blockStartsByPromise(slots: Slot[], shape: BlockShape, limited: boolean): number[] {
  const starts: { startIndex: number; meanSpot: number; runSlots: number }[] = [];
  for (let startIndex = 0; startIndex < slots.length; startIndex++) {
    if (startIndex === shape.continuation) {
      if (shape.free[startIndex]) starts.push({ startIndex, meanSpot: -Infinity, runSlots: 0 });
      continue;
    }
    const runSlots = contiguousFreeSlots(slots, shape, startIndex);
    if (runSlots < shape.minimumSlots) continue;
    let spotSum = 0;
    for (let offset = 0; offset < shape.minimumSlots; offset++) spotSum += slots[startIndex + offset].spot!;
    starts.push({ startIndex, meanSpot: spotSum / shape.minimumSlots, runSlots });
  }
  return starts
    .sort(
      (cheaper, pricier) =>
        cheaper.meanSpot - pricier.meanSpot ||
        (limited && pricier.runSlots - cheaper.runSlots) ||
        pricier.startIndex - cheaper.startIndex
    )
    .map(({ startIndex }) => startIndex);
}

/** One continuing chain, including quarters bought in earlier passes. Never bridge a missing price. */
function continuationStart(context: AllocationContext): number | undefined {
  const { input, slots, buyW } = context;
  if (!input.runningBuy) return;
  for (let index = 1; index < slots.length; index++) {
    if (slots[index].startMs !== slots[index - 1].endMs) return;
    if (!buyW[index]) return index;
  }
  return undefined;
}

/** Don't let the charge limit coarsen the running end or a minimum for new windows cut it short. */
function shapeForStart(shape: BlockShape, startIndex: number): BlockShape {
  return startIndex === shape.continuation ? { ...shape, minimumSlots: 1, lengthStep: 1 } : shape;
}

/**
 * How many slots from startIndex a block may cover, up to shape.maximumSlots: free ones, back to back in time
 * (a gap in the price feed would split the block into two windows, and one could be too short to be written)
 */
function contiguousFreeSlots(slots: Slot[], shape: BlockShape, startIndex: number): number {
  let count = 0;
  for (let slotIndex = startIndex; slotIndex < slots.length && count < shape.maximumSlots; slotIndex++) {
    if (!shape.free[slotIndex]) break;
    if (slotIndex > startIndex && slots[slotIndex].startMs !== slots[slotIndex - 1].endMs) break;
    count++;
  }
  return count;
}

/** A pre-buy candidate (as buyAllocation.ts's preBuyCandidates) that no buy, fixed or planned, uses yet: where a block may go */
function slotFreeForBlockBuy(context: AllocationContext, slotIndex: number): boolean {
  const { input, slots, sellW, buyW } = context;
  const slot = slots[slotIndex];
  return (
    slot.spot !== undefined &&
    slot.fixedSellW === 0 &&
    slot.fixedBuyW === 0 &&
    !slot.buyExtensionBlocked &&
    gridChargeWatts(slot, input.knobs.max_buy_power_watts) > 0 &&
    sellW[slotIndex] === 0 &&
    buyW[slotIndex] === 0 &&
    !overlapsVeto(slot, input.buyVetoWindows)
  );
}
