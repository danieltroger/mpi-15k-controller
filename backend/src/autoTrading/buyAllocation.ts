/**
 * The planner's buy passes (called by generatePlan after sell consolidation). Buying costs far more
 * per kWh than selling earns (planner.ts's economics), so a buy is only accepted when the extra kWh it
 * brings in save at least min_buy_saving_sek_per_kwh each: first by pre-buying at the cheapest hours to
 * avert a projected unavoidable import, then — when allow_arbitrage_buying is on — by buying cheap
 * purely to re-sell at a later peak, trialled as buy/sell pairs. With a terminal value the pre-buy pass
 * buys in contiguous blocks instead, and also stocks up for after the horizon in one block at
 * terminal_value_min_saving_sek_per_kwh. All trial on the candidate schedule in place.
 */

import { gridChargeWatts, overlapsVeto, simulate, startsBelowFloor } from "./simulate.ts";
import { preBuyWithTerminalValue } from "./blockBuying.ts";
import { mergeAcceptedSlots } from "./planWindows.ts";
import { SLOT_MS } from "./slotDuration.ts";
import type { AllocationContext, PreBuyResult, SimResult } from "./planner.types.ts";

/**
 * Buy allocation, pass 1: pre-buying at cheap hours. Without a terminal value it averts projected
 * unavoidable imports, cheapest slots first (preBuyAgainstUnavoidableImport). With one (terminalValue.ts)
 * it averts the shortfall and then stocks up for after the horizon, in blocks (blockBuying.ts).
 * Leaves each accepted buy's power in context.buyW and returns the accepted slots with their simulation,
 * which of them only stock up, and how much those buy (the planner notes it once it knows whether a later
 * peak sells it).
 */
export function preBuyAtCheapHours(context: AllocationContext, resultSoFar: SimResult, notes: string[]): PreBuyResult {
  // The block search also knows when to continue a running buy through the next quarter.
  if (context.valuation.endEnergySekPerKwh > 0 || (context.input.runningBuyReplanEnabled && context.input.runningBuy)) {
    return preBuyWithTerminalValue(context, resultSoFar, notes);
  }
  return { ...preBuyAgainstUnavoidableImport(context, resultSoFar, notes), stockingBuySlots: new Set(), stockedKwh: 0 };
}

/**
 * Arbitrage pairs can form longer chains together. Check the completed batch against the
 * minimum length before writing it. Dropping just the buy can leave a sale below reserve,
 * and dropping just the sale can leave expensive energy bought for no return. Later pairs
 * were admitted against all earlier pairs, so undo the batch together if it cannot be written.
 */
export function allocateWritableArbitrage(
  context: AllocationContext,
  resultSoFar: SimResult,
  acceptedSell: number[],
  acceptedBuy: number[],
  notes: string[]
) {
  const { input, slots, sellW, buyW } = context;
  const minimum = input.knobs.min_window_minutes;
  const sellCount = acceptedSell.length;
  const buyCount = acceptedBuy.length;
  const pairNotes: string[] = [];
  const pairs = allocateArbitragePairs(context, resultSoFar, acceptedSell, acceptedBuy, pairNotes);
  if (input.runningBuyReplanEnabled && pairs.arbitrageBuySlots.size && minimum * 60_000 > SLOT_MS) {
    const buys = input.runningBuy ? [0, ...acceptedBuy] : acceptedBuy;
    if (
      mergeAcceptedSlots(slots, buys, buyW, "buy", minimum, !!input.runningBuy).droppedShort ||
      mergeAcceptedSlots(slots, acceptedSell, sellW, "sell", minimum).droppedShort
    ) {
      for (const index of acceptedSell.splice(sellCount)) sellW[index] = 0;
      for (const index of acceptedBuy.splice(buyCount)) buyW[index] = 0;
      return { result: resultSoFar, arbitrageBuySlots: new Set<number>() };
    }
  }
  notes.push(...pairNotes);
  return pairs;
}

/**
 * Buy allocation, pass 2: arbitrage. Buy cheap purely to re-sell expensive when the spread
 * beats fees + VAT + round-trip losses + margin. Buys and sells only pay off together (bought
 * energy has no value without a later sell window), so they are trialled as pairs.
 * Appends each accepted pair to acceptedBuy and acceptedSell (their powers stay in context.buyW and
 * context.sellW) and returns the simulation with them, plus which buy slots are arbitrage ones.
 */
export function allocateArbitragePairs(
  context: AllocationContext,
  resultSoFar: SimResult,
  acceptedSell: number[],
  acceptedBuy: number[],
  notes: string[]
): { result: SimResult; arbitrageBuySlots: Set<number> } {
  const { input, slots, sellW, buyW, valuation, feasibleVsBase } = context;
  const knobs = input.knobs;
  let current = resultSoFar;
  const arbitrageBuySlots = new Set<number>();
  if (knobs.allow_arbitrage_buying && knobs.max_buy_power_watts > 0) {
    const roundTrip = knobs.charge_efficiency * knobs.discharge_efficiency;
    const buyPool = slots
      .map((slot, slotIndex) => ({ slot, slotIndex }))
      .filter(
        ({ slot, slotIndex }) =>
          slotTradableForArbitrage(context, slotIndex) &&
          !slot.buyExtensionBlocked &&
          gridChargeWatts(slot, knobs.max_buy_power_watts) > 0 &&
          !overlapsVeto(slot, input.buyVetoWindows)
      )
      .sort((cheaper, pricier) => cheaper.slot.spot! - pricier.slot.spot!);
    // A sold slot moves more energy out than one bought slot puts in (after losses), so a
    // 1:1 pairing is net-battery-negative and would always fail under a binding reserve floor.
    // Buy enough slots per sell slot to keep the pair battery-neutral or better. With measured
    // charging, even neighboring quarters may deliver different amounts as the limit expires.
    const buySlotKwh = (knobs.max_buy_power_watts * 0.25) / 1000;
    const sellSlotKwh = (Math.min(knobs.max_sell_power_watts, knobs.inverter_max_ac_output_watts) * 0.25) / 1000;
    const buysPerSell = Math.max(1, Math.ceil(sellSlotKwh / (buySlotKwh * roundTrip)));
    let misses = 0;
    let pairs = 0;
    while (pairs < 60 && misses < 4) {
      const buyGroup: number[] = [];
      let totalWeight = 0;
      let groupSpotCost = 0;
      let enoughEnergy = false;
      for (const { slot, slotIndex } of buyPool) {
        if (!slotTradableForArbitrage(context, slotIndex)) continue;
        buyGroup.push(slotIndex);
        const weight = input.runningBuyReplanEnabled
          ? (gridChargeWatts(slot, knobs.max_buy_power_watts) * slot.durationH) / 1000
          : 1;
        totalWeight += weight;
        groupSpotCost += weight * slot.spot!;
        enoughEnergy = input.runningBuyReplanEnabled
          ? totalWeight * roundTrip >= sellSlotKwh
          : buyGroup.length === buysPerSell;
        if (enoughEnergy) break;
      }
      if (!enoughEnergy) break;
      const lastBuyStart = Math.max(...buyGroup.map(slotIndex => slots[slotIndex].startMs));
      const sellPool = slots
        .map((slot, slotIndex) => ({ slot, slotIndex }))
        .filter(
          ({ slot, slotIndex }) =>
            slotTradableForArbitrage(context, slotIndex) &&
            slot.startMs > lastBuyStart &&
            slot.spot! >= knobs.min_sell_spot_sek_per_kwh &&
            !overlapsVeto(slot, input.sellVetoWindows)
        )
        .sort((pricier, cheaper) => cheaper.slot.spot! - pricier.slot.spot!);
      if (!sellPool.length) break;
      // Even the best possible pairing must clear the margin on prices alone, else nothing can
      const avgBuySpot = groupSpotCost / totalWeight;
      const bestPossible =
        (sellPool[0].slot.spot! + knobs.sell_bonus_sek_per_kwh) * roundTrip -
        (avgBuySpot + knobs.buy_surcharges_sek_per_kwh) * knobs.vat_multiplier;
      if (bestPossible < knobs.min_buy_saving_sek_per_kwh) break;
      let matched = false;
      for (const { slotIndex: sellIndex } of sellPool.slice(0, 3)) {
        for (const buyIndex of buyGroup) buyW[buyIndex] = knobs.max_buy_power_watts;
        sellW[sellIndex] = knobs.max_sell_power_watts;
        const trial = simulate(input, slots, sellW, buyW, valuation);
        const gain = trial.revenueSek - current.revenueSek;
        const extraBoughtKwh = (trial.boughtWh - current.boughtWh) / 1000;
        if (
          feasibleVsBase(trial) &&
          extraBoughtKwh > 0.1 &&
          gain / extraBoughtKwh >= knobs.min_buy_saving_sek_per_kwh
        ) {
          current = trial;
          for (const buyIndex of buyGroup) {
            acceptedBuy.push(buyIndex);
            arbitrageBuySlots.add(buyIndex);
          }
          acceptedSell.push(sellIndex);
          matched = true;
          pairs++;
          break;
        }
        for (const buyIndex of buyGroup) buyW[buyIndex] = 0;
        sellW[sellIndex] = 0;
      }
      if (matched) {
        misses = 0;
      } else {
        misses++;
        // These cheapest buys couldn't pair profitably — drop the cheapest one and retry with the next mix
        const dropIndex = buyPool.findIndex(({ slotIndex }) => slotIndex === buyGroup[0]);
        if (dropIndex >= 0) buyPool.splice(dropIndex, 1);
        else break;
      }
    }
    if (pairs) {
      notes.push(
        `Arbitrage: ${pairs} buy/sell slot pair(s) accepted — spread beats fees + losses + ${knobs.min_buy_saving_sek_per_kwh} SEK/kWh margin`
      );
    }
  }
  return { result: current, arbitrageBuySlots };
}

/**
 * Pre-buying without a terminal value: avert projected unavoidable imports, cheapest slots first, keeping
 * every buy that saves min_buy_saving_sek_per_kwh. importWh also counts what the accepted buys (and any
 * fixed buy window) draw, so after the first accepted buy the break can't fire and every candidate is
 * tried — which earns more than stopping once the shortfall is averted, so it stays that way.
 */
function preBuyAgainstUnavoidableImport(
  context: AllocationContext,
  resultSoFar: SimResult,
  notes: string[]
): { result: SimResult; acceptedBuy: number[] } {
  const { input, slots, sellW, buyW, valuation } = context;
  const knobs = input.knobs;
  let current = resultSoFar;
  const acceptedBuy: number[] = [];
  if (current.importWh > 500 && knobs.max_buy_power_watts > 0) {
    notes.push(
      `Projected unavoidable import of ${(current.importWh / 1000).toFixed(1)} kWh — evaluating pre-buying at cheap hours`
    );
    let group: ReturnType<typeof groupOutOfEmptyBattery>;
    do {
      // A group at the cheap end of a day leaves the battery empty until then: room for another before its dear hours
      group = startsBelowFloor(input) ? groupOutOfEmptyBattery(context, current) : undefined;
      if (group) {
        current = group.result;
        acceptedBuy.push(...group.slotIndexes);
      }
      for (const slotIndex of preBuyCandidates(context)) {
        if (sellW[slotIndex] > 0 || buyW[slotIndex] > 0) continue;
        buyW[slotIndex] = knobs.max_buy_power_watts;
        const trial = simulate(input, slots, sellW, buyW, valuation);
        if (buyPays(context, current, trial)) {
          current = trial;
          acceptedBuy.push(slotIndex);
        } else {
          buyW[slotIndex] = 0;
        }
        if (current.importWh < 500) break;
      }
    } while (group);
  }
  return { result: current, acceptedBuy };
}

/**
 * For a battery that starts below the emergency floor (startsBelowFloor): the smallest group of the cheapest quarters
 * that pays together, among those the plan so far still has below the floor. One quarter alone may not pay there.
 * Leaves the group's power in context.buyW; undefined when none pays.
 */
function groupOutOfEmptyBattery(
  context: AllocationContext,
  current: SimResult
): { result: SimResult; slotIndexes: number[] } | undefined {
  const { input, slots, sellW, buyW, valuation } = context;
  const floorWh = (input.knobs.emergency_soc_floor_percent / 100) * input.capacityWh;
  const slotIndexes: number[] = [];
  for (const slotIndex of preBuyCandidates(context)) {
    if (buyW[slotIndex] > 0 || current.socAfterSlot[slotIndex] >= floorWh) continue;
    buyW[slotIndex] = input.knobs.max_buy_power_watts;
    slotIndexes.push(slotIndex);
    const result = simulate(input, slots, sellW, buyW, valuation);
    if (buyPays(context, current, result)) return { result, slotIndexes };
  }
  for (const slotIndex of slotIndexes) buyW[slotIndex] = 0;
  return undefined;
}

/** Whether what a trial buys on top of the current plan is feasible and saves min_buy_saving_sek_per_kwh a kWh */
function buyPays(context: AllocationContext, current: SimResult, trial: SimResult): boolean {
  const gain = trial.revenueSek - current.revenueSek;
  const extraBoughtKwh = (trial.boughtWh - current.boughtWh) / 1000;
  return (
    context.feasibleVsBase(trial) &&
    extraBoughtKwh > 0 &&
    gain / extraBoughtKwh >= context.input.knobs.min_buy_saving_sek_per_kwh
  );
}

/** Pre-buy candidates, cheapest first: priced, not selling, outside fixed sells and buy vetoes */
function preBuyCandidates(context: AllocationContext): number[] {
  const { input, slots, sellW } = context;
  return slots
    .map((slot, slotIndex) => ({ slot, slotIndex }))
    .filter(
      ({ slot, slotIndex }) =>
        slot.spot !== undefined &&
        slot.fixedSellW === 0 &&
        (!input.runningBuyReplanEnabled || slot.fixedBuyW === 0) &&
        !slot.buyExtensionBlocked &&
        gridChargeWatts(slot, input.knobs.max_buy_power_watts) > 0 &&
        sellW[slotIndex] === 0 &&
        !overlapsVeto(slot, input.buyVetoWindows)
    )
    .sort((cheaper, pricier) => cheaper.slot.spot! - pricier.slot.spot!)
    .map(({ slotIndex }) => slotIndex);
}

/** A priced slot that is still free: no sell or buy accepted there yet and no fixed window in it */
function slotTradableForArbitrage(context: AllocationContext, slotIndex: number): boolean {
  const { slots, sellW, buyW } = context;
  return (
    slots[slotIndex].spot !== undefined &&
    sellW[slotIndex] === 0 &&
    buyW[slotIndex] === 0 &&
    slots[slotIndex].fixedSellW === 0 &&
    slots[slotIndex].fixedBuyW === 0
  );
}
