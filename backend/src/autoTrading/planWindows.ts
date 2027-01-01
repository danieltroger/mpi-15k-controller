/**
 * Window packaging for generatePlan, once every allocation pass is done: merges the accepted per-slot
 * sells and buys into schedule windows (a time-contiguous chain shorter than min_window_minutes is
 * dropped, a power step starts a new window) and turns each window into the PlannedWindow the
 * auto-trader writes to the schedule — its start, expected energy, average spot and the reason text.
 */

import { holdGridImportKwh } from "./holdSlots.ts";
import { isRunningHoldSlot } from "./runningHold.ts";
import type { PlannedWindow, PlannerInput, SimResult, Slot } from "./planner.types.ts";

export type MergedWindow = {
  startMs: number;
  endMs: number;
  watts: number;
  kind: "sell" | "buy";
  slotIndexes: number[];
};

/** What toPlanned reads from the finished plan */
export type PackagingContext = {
  input: PlannerInput;
  slots: Slot[];
  /** The final plan's simulation: the SOC trajectory a window's reason quotes */
  finalResult: SimResult;
  /** Every priced slot's spot, ascending — what a window's P-percentile ranks against */
  spotsAll: number[];
  /** Buy slots the arbitrage pass accepted: their windows explain themselves as arbitrage */
  arbitrageBuySlots: Set<number>;
  /** Buy slots the pre-buy pass took only to stock up for after the horizon (buyAllocation.ts) */
  stockingBuySlots: Set<number>;
  /** The slots written as holds (holdAllocation.ts): their windows are holds */
  holdSlots: Set<number>;
  /**
   * What the last DC kWh left at plan end is worth (terminalValueSolar.ts' marginalEndEnergySekPerKwh: V, or less
   * where the solar refill covers the plan's end SOC): what a hold at the end of the prices keeps it for
   */
  endEnergySekPerKwh: number;
};

export function mergeAcceptedSlots(
  slots: Slot[],
  accepted: number[],
  wattsBySlot: number[],
  kind: "sell" | "buy",
  min_window_minutes: number,
  continuesRunningBuy = false
): {
  windows: MergedWindow[];
  droppedShort: number;
} {
  const sorted = [...accepted].sort((earlierIndex, laterIndex) => earlierIndex - laterIndex);
  // Group into time-contiguous chains first: a power step mid-chain later splits into adjacent
  // windows that are still one continuous feed, so the minimum-length rule judges whole chains.
  const chains: number[][] = [];
  for (const slotIndex of sorted) {
    const lastChain = chains[chains.length - 1];
    const previous = lastChain?.[lastChain.length - 1];
    if (previous !== undefined && slots[slotIndex].startMs === slots[previous].endMs) lastChain.push(slotIndex);
    else chains.push([slotIndex]);
  }
  const windows: MergedWindow[] = [];
  let droppedShort = 0;
  for (const chain of chains) {
    const chainMinutes = (slots[chain[chain.length - 1]].endMs - slots[chain[0]].startMs) / 60000;
    if (chainMinutes < min_window_minutes && !(continuesRunningBuy && chain[0] === 0)) {
      droppedShort++;
      continue;
    }
    for (const slotIndex of chain) {
      const last = windows[windows.length - 1];
      if (last && slots[slotIndex].startMs === last.endMs && wattsBySlot[slotIndex] === last.watts) {
        last.endMs = slots[slotIndex].endMs;
        last.slotIndexes.push(slotIndex);
      } else {
        windows.push({
          startMs: slots[slotIndex].startMs,
          endMs: slots[slotIndex].endMs,
          watts: wattsBySlot[slotIndex],
          kind,
          slotIndexes: [slotIndex],
        });
      }
    }
  }
  return { windows, droppedShort };
}

export function toPlanned(mergedWindow: MergedWindow, packaging: PackagingContext): PlannedWindow {
  const { input, slots, finalResult, spotsAll, arbitrageBuySlots, stockingBuySlots } = packaging;
  const cap = input.capacityWh;
  const spots = mergedWindow.slotIndexes.map(slotIndex => slots[slotIndex].spot!).filter(spot => spot !== undefined);
  const avgSpot = spots.reduce((sum, spot) => sum + spot, 0) / Math.max(spots.length, 1);
  // A window in the current slot starts from the input SOC, not from the SOC after its own first slot
  const firstSlotIndex = mergedWindow.slotIndexes[0];
  const socBefore =
    firstSlotIndex === 0 ? (input.socPercent / 100) * cap : finalResult.socAfterSlot[firstSlotIndex - 1];
  const socAfter = finalResult.socAfterSlot[mergedWindow.slotIndexes[mergedWindow.slotIndexes.length - 1]];
  // A sell window's energy is what the final simulation exports in its slots: the ramp (a 15 kW start
  // gives up ~1.25 kWh to it), the house-load cap and the runtime SOC cutoff included. Target power ×
  // duration claimed ~2 kWh for a 7-min current-slot window the sim credited 0.68 kWh. The windows
  // thereby add up to the projection's plannedSellKwh (with any fixed windows' export).
  // Holds report their own grid draw separately. A charge uses what the simulation actually
  // bought, including partial quarters, power limits and the full-battery cutoff.
  const isHold =
    mergedWindow.kind === "buy" && mergedWindow.slotIndexes.every(slotIndex => packaging.holdSlots.has(slotIndex));
  const expectedKwh =
    mergedWindow.kind === "sell"
      ? mergedWindow.slotIndexes.reduce((sum, slotIndex) => sum + finalResult.sellExportWhPerSlot[slotIndex], 0) / 1000
      : input.runningBuyReplanEnabled && !isHold
        ? mergedWindow.slotIndexes.reduce((sum, slotIndex) => sum + finalResult.boughtWhPerSlot[slotIndex], 0) / 1000
        : mergedWindow.slotIndexes.reduce(
            (sum, slotIndex) => sum + (mergedWindow.watts * slots[slotIndex].durationH) / 1000,
            0
          );
  const isArbitrage =
    mergedWindow.kind === "buy" && mergedWindow.slotIndexes.some(slotIndex => arbitrageBuySlots.has(slotIndex));
  // A merged window can hold both kinds of pre-buy: it only reads as stocking up when nothing in it averts an import
  const isStockingUp =
    mergedWindow.kind === "buy" && mergedWindow.slotIndexes.every(slotIndex => stockingBuySlots.has(slotIndex));
  const approximateKwh = formatApproximateKwh(expectedKwh);
  const reason =
    mergedWindow.kind === "sell"
      ? `spot avg ${avgSpot.toFixed(2)} SEK/kWh (P${percentileOf(avgSpot, spotsAll)} of horizon), ~${approximateKwh} kWh, SOC ${Math.round((socBefore / cap) * 100)}%→${Math.round((socAfter / cap) * 100)}%`
      : isHold
        ? holdReason(mergedWindow, packaging, avgSpot)
        : isArbitrage
          ? `arbitrage: buying ~${approximateKwh} kWh at ${avgSpot.toFixed(2)} SEK/kWh (P${percentileOf(avgSpot, spotsAll)}) to re-sell at the later price peak`
          : isStockingUp
            ? `cheap spot avg ${avgSpot.toFixed(2)} SEK/kWh (P${percentileOf(avgSpot, spotsAll)}), stocking up ~${approximateKwh} kWh for after the horizon`
            : input.runningBuy && firstSlotIndex === 0
              ? `running buy: ~${approximateKwh} kWh remaining at ${avgSpot.toFixed(2)} SEK/kWh average spot`
              : `cheap spot avg ${avgSpot.toFixed(2)} SEK/kWh (P${percentileOf(avgSpot, spotsAll)}), pre-buying ~${approximateKwh} kWh to avoid pricier unavoidable import`;
  return {
    startMs:
      mergedWindow.kind === "sell"
        ? sellWindowStartMs(mergedWindow, slots, input.nowMs)
        : buyWindowStartMs(mergedWindow, input, isHold),
    endMs: mergedWindow.endMs,
    watts: mergedWindow.watts,
    kind: mergedWindow.kind,
    ...(isHold ? { hold: true as const } : {}),
    reason,
    expectedKwh,
    avgSpot,
  };
}

/**
 * "hold: house on grid at X, battery saved for Y": what the hold draws from the grid at what price, and what the kept
 * energy is for — the dearest spot still ahead in the prices, or, with none dearer, the end-of-plan value
 */
function holdReason(mergedWindow: MergedWindow, packaging: PackagingContext, avgSpot: number): string {
  const { slots, spotsAll, endEnergySekPerKwh } = packaging;
  const lastSlotIndex = mergedWindow.slotIndexes[mergedWindow.slotIndexes.length - 1];
  const gridKwh = holdGridImportKwh(packaging, mergedWindow.slotIndexes);
  const laterSpots = slots.slice(lastSlotIndex + 1).flatMap(slot => (slot.spot === undefined ? [] : [slot.spot]));
  const laterPeakSpot = laterSpots.length ? Math.max(...laterSpots) : undefined;
  const savedFor =
    laterPeakSpot !== undefined && laterPeakSpot > avgSpot
      ? `pricier hours (up to ${laterPeakSpot.toFixed(2)} SEK/kWh spot ahead)`
      : `after the horizon (worth ${endEnergySekPerKwh.toFixed(2)} SEK/kWh)`;
  return `hold: house on grid at ${avgSpot.toFixed(2)} SEK/kWh spot (P${percentileOf(avgSpot, spotsAll)}), ~${formatApproximateKwh(gridKwh)} kWh from the grid; battery saved for ${savedFor}`;
}

/**
 * Where a planned sell window's schedule entry starts. One that begins in the current slot only
 * starts feeding once the plan is applied. Keyed at the slot's start, every later projection (the
 * guard's check every 15 min) would seed it with ramp time it never had: ~0.9 kWh of drain for a
 * plan made 7 min into the slot, a phantom breach the guard then answered by shedding sells (PR #77
 * re-review). So it starts at the next whole minute after nowMs instead:
 *   - the runtime starts feeding at the key, so the ramp a later projection seeds from it is the one
 *     the inverter actually ran; the plan's own projection assumed a start up to a minute earlier,
 *     which errs safe (a little more drain than real)
 *   - keys stay on whole minutes: the Trading page identifies schedule rows by their start minute
 * A window that continues a sell window already running at nowMs (a run that may rewrite our running
 * windows: daily, startup, manual, veto-clear) starts where that one did, but not before the slot.
 * Its key must not lie in the future, or the runtime would stop the feed until then, and it must not
 * lie before the running window's: re-keying a window an earlier plan in this quarter started at
 * 16:53 back to 16:45 seeded every later projection with 8 min of ramp that never ran (PR #77 final
 * review: 73 of 74 guard ticks 30 s after a 16:54 replan saw a false breach).
 */
function sellWindowStartMs(window: MergedWindow, slots: Slot[], nowMs: number): number {
  if (window.slotIndexes[0] !== 0) return window.startMs;
  const runningWindowStartMs = slots[0].runningWindowStartMs;
  if (runningWindowStartMs !== undefined) return Math.max(window.startMs, runningWindowStartMs);
  const nextWholeMinuteMs = Math.ceil(nowMs / 60_000) * 60_000;
  // In its last minute, a window keeps a minute to run instead of ending as it starts
  return Math.max(window.startMs, Math.min(nextWholeMinuteMs, window.endMs - 60_000));
}

/**
 * A running hold or charge keeps its original key. Changing only its end avoids stopping and
 * restarting the charge loop when the schedule is replaced.
 */
function buyWindowStartMs(window: MergedWindow, input: PlannerInput, isHold: boolean): number {
  if (isHold && input.runningHold && isRunningHoldSlot(input, window.slotIndexes[0])) return input.runningHold.startMs;
  if (!isHold && input.runningBuy && window.slotIndexes[0] === 0) return input.runningBuy.startMs;
  return window.startMs;
}

/** "~N kWh" in a window's reason: a decimal below 10 kWh, where a whole number would round 0.7 to 1 */
function formatApproximateKwh(kwh: number): string {
  return kwh < 9.95 ? kwh.toFixed(1) : kwh.toFixed(0);
}

/** Where value ranks among the horizon's spots (ascending), as a whole percentile */
function percentileOf(value: number, spotsAll: number[]): number {
  return Math.round((spotsAll.filter(spot => spot <= value).length / spotsAll.length) * 100);
}
