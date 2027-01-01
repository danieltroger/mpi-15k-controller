/**
 * A charge that is already running keeps its key and the rest of the current quarter. All later
 * quarters have to pay their way again, even when the previous plan budgeted for them.
 */
import { isHoldWindow } from "./plannerKnobBounds.ts";
import { SLOT_MS } from "./slotDuration.ts";
import type { CommittedBuy, PlannerInput, PlanResult, SimResult, Slot } from "./planner.types.ts";

/** Too late to safely change an end once the charge loop may be preparing to step down. */
export const PROTECT_END_MS = 2 * 60_000;

/** The resolved input only retains runningBuy when the plan must write it back under its original key. */
export function resolveRunningBuy(input: PlannerInput): PlannerInput {
  const { runningBuy } = input;
  if (!runningBuy) return input;
  const index = input.prices.findIndex(price => price.startMs <= input.nowMs && price.startMs + SLOT_MS > input.nowMs);
  const quarter = input.prices[index];
  if (
    !input.runningBuyReplanEnabled ||
    !quarter ||
    runningBuy.startMs > input.nowMs ||
    runningBuy.endMs - input.nowMs <= PROTECT_END_MS ||
    quarter.startMs + SLOT_MS - input.nowMs <= PROTECT_END_MS ||
    input.runningBuyStepDownStarted ||
    input.runningBuyObservationPending ||
    runningBuy.watts !== input.knobs.max_buy_power_watts ||
    isHoldWindow(runningBuy.watts, input.knobs.hold_enabled) ||
    // Missing quarters are not evidence that the charge stopped paying. A contiguous
    // price feed reaches the last scheduled quarter at exactly this index.
    input.prices[index + (runningBuy.endMs - quarter.startMs) / SLOT_MS - 1]?.startMs !== runningBuy.endMs - SLOT_MS
  ) {
    return { ...input, runningBuy: undefined, fixedBuys: [...input.fixedBuys, runningBuy] };
  }
  return {
    ...input,
    fixedBuys: [...input.fixedBuys, { ...runningBuy, endMs: quarter.startMs + SLOT_MS }],
  };
}

/**
 * A new entry butted up to a protected end would effectively extend it. Keep a break there across
 * every buy pass, including arbitrage. Later independent trades can still be worthwhile after discharge.
 */
export function protectChargeEnd(original: PlannerInput, resolved: PlannerInput, slots: Slot[]) {
  if (!original.runningBuyReplanEnabled) return;
  const { runningBuy, nowMs, buyTapering, runningBuyStepDownStarted } = original;
  const full = original.socPercent >= 100;
  if (runningBuyStepDownStarted && slots[0]) slots[0].buyExtensionBlocked = true;
  if (runningBuy && (!resolved.runningBuy || buyTapering || full)) {
    blockNextSlot(slots, full && resolved.runningBuy ? slots[0].endMs : runningBuy.endMs);
  }
  if (buyTapering || full || runningBuyStepDownStarted) {
    for (const window of original.fixedBuys) {
      if (window.startMs <= nowMs && window.endMs > nowMs && !isHoldWindow(window.watts, original.knobs.hold_enabled)) {
        blockNextSlot(slots, window.endMs);
      }
    }
  }
}

function blockNextSlot(slots: Slot[], endMs: number) {
  const next = slots.find(slot => slot.startMs >= endMs);
  if (next) next.buyExtensionBlocked = true;
}

/** SOC at the last scheduled charge, including a fixed user buy. Holds and the unpriced tail don't set a target. */
export function endOfBuyingSocPercent(
  input: PlannerInput,
  slots: Slot[],
  result: SimResult,
  buyW?: number[]
): number | undefined {
  for (let index = slots.length - 1; index >= 0; index--) {
    const watts = Math.max(slots[index].fixedBuyW, buyW?.[index] ?? 0);
    if (slots[index].spot !== undefined && watts > 0 && !isHoldWindow(watts, input.knobs.hold_enabled)) {
      return (result.socAfterSlot[index] / input.capacityWh) * 100;
    }
  }
  return undefined;
}

/** Only the priced horizon counts, never the constraint tail. */
export function committedBuyForPlan(input: PlannerInput, result: PlanResult): CommittedBuy | undefined {
  const targetSocPercent = result.endOfBuyingSocPercent;
  if (!input.runningBuyReplanEnabled || targetSocPercent === undefined || !Number.isFinite(targetSocPercent)) {
    return undefined;
  }
  const validUntilMs = Math.max(...input.prices.map(price => price.startMs + SLOT_MS));
  if (validUntilMs > input.nowMs) return { targetSocPercent, validUntilMs };
  return undefined;
}

/** How much AC energy can still use the pre-buy margin after the current quarter and any fixed charges. */
export function committedChargeWh(input: PlannerInput, slots: Slot[], result: SimResult): number {
  const { committedBuy } = input;
  if (!input.runningBuyReplanEnabled || !committedBuy || committedBuy.validUntilMs <= input.nowMs) return 0;
  const fixedSoc = endOfBuyingSocPercent(input, slots, result) ?? input.socPercent;
  const gapWh = ((committedBuy.targetSocPercent - fixedSoc) / 100) * input.capacityWh;
  return Math.max(0, gapWh / input.knobs.charge_efficiency);
}

export function runningBuyNotes(input: PlannerInput, buys: PlanResult["buys"], notes: string[]) {
  if (!input.runningBuyReplanEnabled) return;
  const { runningBuy, observedChargeLimit } = input;
  if (observedChargeLimit && observedChargeLimit.untilMs > input.nowMs) {
    notes.push(
      `Observed grid charge limit ${Math.round(observedChargeLimit.watts)} W for quarters starting before ${new Date(observedChargeLimit.untilMs).toISOString()} (used below 85% of requested power)`
    );
  }
  if (input.buyTapering) notes.push("Battery is tapering — no extension of the running buy");
  if (!runningBuy) return;
  const replacement = buys.find(window => !window.hold && window.startMs === runningBuy.startMs);
  if (!replacement || replacement.endMs === runningBuy.endMs) return;
  notes.push(
    `Running buy ${replacement.endMs > runningBuy.endMs ? "lengthened" : "shortened"} from ${new Date(runningBuy.endMs).toISOString()} to ${new Date(replacement.endMs).toISOString()}`
  );
}
