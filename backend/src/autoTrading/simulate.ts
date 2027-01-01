/**
 * The planner's battery/revenue simulation core: replay a candidate schedule (per-slot sell/buy
 * setpoints, holds + fixed windows) over the forecast horizon and report revenue (with the terminal value
 * of the energy left at the end, when the plan has one), floor violations and the SOC trajectory. Shared by the allocation passes (sellAllocation.ts, buyAllocation.ts, holdAllocation.ts) and the
 * local search in sellConsolidation.ts, which is why it lives in its own module. The revenue is what the utility
 * meter will count (knobs.meter_calibration, simulatedMeterCredit.ts); the energies and the SOC stay as the
 * inverter sees them. With grid_off.auto_enabled the idle quarters automatic grid-off would have off the grid
 * feed nothing to the grid, drain the battery grid_off_saving_watts less and import grid_off_import_watts at the
 * meter (simulateGridOff.ts).
 */

import { rampedSlotExport, sellRampWattsPerMinute } from "./feedInRamp.ts";
import { chargeLimitApplies } from "./observedCharge.ts";
import { HOLD_CLASS_MAX_WATTS, isHoldWindow } from "./plannerKnobBounds.ts";
import {
  extraImportWatts,
  feedReadingShortfallWatts,
  passThroughExtraImportWatts,
  uncountedExportWatts,
} from "./simulatedMeterCredit.ts";
import { BASELINE_FEED_SOLAR_MARGIN_WATTS } from "./simulateConstants.ts";
import {
  autoGridOffModelled,
  offGridInSlot,
  offGridOwnDrawWatts,
  offGridSocBands,
  offGridWindowGaps,
} from "./simulateGridOff.ts";
import { endEnergyCreditSek } from "./terminalValueSolar.ts";
import type { HorizonValuation, PlannerInput, PlannerKnobs, SimResult, Slot } from "./planner.types.ts";

/** A buy slot grid-charges only while the battery starts it below this share of its capacity */
export const GRID_CHARGE_UP_TO_SOC_FRACTION = 0.98;

export function simulate(
  input: PlannerInput,
  slots: Slot[],
  sellW: number[],
  buyW: number[],
  valuation: HorizonValuation
): SimResult {
  const knobs = input.knobs;
  const calibration = knobs.meter_calibration;
  const cap = input.capacityWh;
  const floorRuntimeWh = (knobs.runtime_soc_floor_percent / 100) * cap;
  // Where the battery counts as empty: the floor, or the level the plan starts from when that is lower. The real battery
  // kept feeding the house from 5 % down to 1 % on 2026-12-31, and lifting it to the floor for free made a re-plan skip
  // the night's cheapest quarter
  const floorEmergencyWh = (Math.min(knobs.emergency_soc_floor_percent, input.socPercent) / 100) * cap;
  // The runtime's SOC gate (scheduledBuyDecision.ts) stays latched across idle quarters and
  // holds. A setting above 100% intentionally leaves charging unrestricted.
  const stopPercent = input.runningBuyReplanEnabled ? knobs.only_buy_below_soc : undefined;
  const stopWh = ((stopPercent ?? Infinity) / 100) * cap;
  const resumeWh = ((knobs.start_buying_again_below_soc ?? stopPercent ?? Infinity) / 100) * cap;
  let hitBuyLimit = stopPercent !== undefined && !!input.buySocLimitHit;

  let socWh = (input.socPercent / 100) * cap;
  let revenueSek = 0;
  let violationWh = 0;
  let minSocWh = socWh;
  let minSocMs = input.nowMs;
  let sellExportWh = 0;
  let autoExportWh = 0;
  let importWh = 0;
  let shortfallImportWh = 0;
  let boughtWh = 0;
  const boughtWhPerSlot: number[] = new Array(slots.length).fill(0);
  const socAfterSlot: number[] = new Array(slots.length);
  const autoExportWPerSlot: number[] = new Array(slots.length).fill(0);
  const sellExportWhPerSlot: number[] = new Array(slots.length).fill(0);
  // The export level the feed-in had reached when the previous slot ended (feedInRamp.ts: it climbs
  // at a fixed rate on a start and on a mid-run step-up alike, and drops at once). Slot 0 starts
  // where a window that is already running has got to (buildSlots works that out once).
  const rampWattsPerMinute = sellRampWattsPerMinute(knobs);
  let reachedExportW = slots[0]?.feedInAtStartW ?? 0;
  const modelHolds = holdsModelled(knobs, valuation);
  // Automatic grid-off: what the windows allow per slot, the SOC rules' thresholds, and the switch's state carried
  // from slot to slot (the plan starts on the grid)
  const modelGridOff = autoGridOffModelled(knobs);
  const offGridGaps = modelGridOff ? offGridWindowGaps(input, slots, sellW, buyW, modelHolds) : undefined;
  const offGridBands = modelGridOff ? offGridSocBands(knobs.grid_off, cap) : undefined;
  let offGrid = false;
  let offGridHours = 0;

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const spot = slot.spot ?? valuation.tailSpot;
    const parasiticW = input.parasiticWatts;
    const sellSetW = Math.max(sellW[i], slot.fixedSellW);
    const requestedBuyW = Math.max(buyW[i], slot.fixedBuyW);
    // Runtime never does both at once (feedWhenNoSolar errors out) — selling wins in our model
    let buySetW = sellSetW > 0 ? 0 : requestedBuyW;
    if (hitBuyLimit && socWh < resumeWh) hitBuyLimit = false;
    const gatedBuy = stopPercent !== undefined && buySetW > 0 && !isHoldWindow(buySetW, knobs.hold_enabled);
    if (gatedBuy && (hitBuyLimit || !(socWh < stopWh))) {
      hitBuyLimit = true;
      buySetW = 0;
    }
    // Judged before the hold branch, so a hold (a window) puts the switch back on the grid like any other
    if (offGridGaps && offGridBands) offGrid = offGridInSlot(offGrid, offGridGaps, i, socWh, offGridBands);

    const holdPowerW = modelHolds && sellSetW === 0 ? holdPowerInSlot(slot, buyW[i], knobs.hold_enabled) : 0;
    if (holdPowerW > 0) {
      // A hold (a buy window at a trickle): the house and the inverter's extra draw in charge mode come from the
      // grid. PV and the hold's net DC-in go into the battery: hold_net_dc_in_watts, what the measured holds
      // netted at the battery's terminals (the trickle less the inverter's own DC draw) whatever the window's
      // power, and only as far as the battery has room. The ledger's idle draw stays a battery draw: it tracks
      // the hall's zero drift, which a hold doesn't move onto the grid. No baseline feed. Unlike a charge,
      // a hold runs the house from the grid at any SOC.
      const pvDcW = slot.pvW * knobs.charge_efficiency;
      const roomDcW = Math.max(0, (cap - socWh) / slot.durationH - pvDcW);
      // A net DC-in below 0 takes only what is left above the emergency floor, the grid carries the rest: below it, the
      // next idle quarter would lift the battery back up as a cheap import, energy no charge ever brought in
      const givableDcW = Math.max(0, (socWh - floorEmergencyWh) / slot.durationH + pvDcW);
      const netDcInW = Math.max(-givableDcW, Math.min(knobs.hold_net_dc_in_watts, roomDcW));
      const holdImportWh = holdGridDrawWatts(slot.houseW, netDcInW, knobs) * slot.durationH;
      socWh += (pvDcW + netDcInW - parasiticW / knobs.discharge_efficiency) * slot.durationH;
      if (socWh > cap) {
        // PV beyond the battery's room flows to the grid by itself, as in a full battery's idle slot
        const overflowInBatteryWh = socWh - cap;
        autoExportWh += overflowInBatteryWh / knobs.charge_efficiency;
        autoExportWPerSlot[i] = Math.round(overflowInBatteryWh / knobs.charge_efficiency / slot.durationH);
        revenueSek += (overflowInBatteryWh / knobs.charge_efficiency / 1000) * (spot + knobs.sell_bonus_sek_per_kwh);
        socWh = cap;
      }
      // A hold gets no meter correction: hold_overhead_watts is the meter-level draw (~170 W measured on
      // 2025-26 holds), and the inverter's draw is already in it, so neither the import nor a PV overflow
      // (which nets against that import at the meter) pays it again
      importWh += holdImportWh;
      revenueSek -= (holdImportWh / 1000) * (spot + knobs.buy_surcharges_sek_per_kwh) * knobs.vat_multiplier;
      // A sell right after a hold ramps from nothing: the baseline feed is off during buy windows
      reachedExportW = 0;
      const holdFloorWh = reserveFloorWh(input, slot);
      if (socWh < holdFloorWh) violationWh += holdFloorWh - socWh;
      if (socWh < minSocWh) {
        minSocWh = socWh;
        minSocMs = slot.endMs;
      }
      socAfterSlot[i] = socWh;
      continue;
    }

    // Off the grid is only ever an idle quarter: any window keeps it on
    if (offGrid) offGridHours += slot.durationH;
    // Off the grid: the night feed's battery drain, which nothing credits (offGridOwnDrawWatts)
    let offGridFeedDrainW = 0;

    let exportW = 0;
    let gridChargeW = 0;
    let chargingPvW = slot.pvW;
    let balanceHours = slot.durationH;
    let slotImportWh = 0;
    // The meter's view of the slot (simulatedMeterCredit.ts): how far the feed's reading sits below exportW,
    // and what the meter counts on top of the slot's imports
    let feedReadingShortfallW = 0;
    let overflowW = 0;
    // Off the grid the inverter reads 0, but the meter counts what its grid side still draws (a window is never off it)
    let meterExtraImportW = offGrid ? knobs.grid_off_import_watts : 0;
    const ratingHeadroomW = knobs.inverter_max_ac_output_watts - slot.houseW;

    if (buySetW > 0 && socWh < cap * GRID_CHARGE_UP_TO_SOC_FRACTION) {
      gridChargeW = gridChargeWatts(slot, buySetW);
    }
    // At zero headroom we model no charge. The battery then serves the house below, so billing
    // the house here as well would count its load twice.
    if (gridChargeW > 0) {
      // The phase limit (calculateChargingAmperage) already gave the house first call on PV.
      // Only surplus PV can charge the pack. With the feature off keep legacy projections intact.
      let chargeImportW = Math.max(0, gridChargeW + slot.houseW + parasiticW - slot.pvW);
      if (input.runningBuyReplanEnabled) {
        const unmetLoadW = slot.houseW + parasiticW - slot.pvW;
        chargeImportW = gridChargeW + Math.max(0, unmetLoadW);
        chargingPvW = Math.max(0, -unmetLoadW);
      }
      const hoursToStop =
        gatedBuy && stopWh <= cap
          ? (stopWh - socWh) / ((chargingPvW + gridChargeW) * knobs.charge_efficiency)
          : Infinity;
      const chargingHours = Math.min(slot.durationH, hoursToStop);
      slotImportWh += chargeImportW * chargingHours;
      boughtWhPerSlot[i] = gridChargeW * chargingHours;
      boughtWh += boughtWhPerSlot[i];
      meterExtraImportW += extraImportWatts(chargeImportW, chargingHours / slot.durationH, "AC to DC", calibration);
      if (hoursToStop <= slot.durationH) hitBuyLimit = true;
      if (chargingHours < slot.durationH) {
        // The loop stops immediately at the threshold. Only the rest of this quarter runs
        // as idle on the battery, including the baseline feed and its meter correction.
        socWh = stopWh;
        balanceHours -= chargingHours;
        gridChargeW = 0;
        buySetW = 0;
      }
    }

    const sellingThisSlot = sellSetW > 0 && socWh > floorRuntimeWh;
    if (sellingThisSlot) {
      // Export is limited by what battery + PV can physically supply beyond the house
      // House has first dibs on the inverter's AC output; export gets the rest of the 15 kW rating
      const targetExportW = Math.max(0, Math.min(sellSetW, ratingHeadroomW));
      const ramped = rampedSlotExport(reachedExportW, targetExportW, slot.durationH * 60, rampWattsPerMinute);
      exportW = ramped.averageW;
      reachedExportW = ramped.endW;
      feedReadingShortfallW = feedReadingShortfallWatts(sellSetW, ratingHeadroomW, calibration);
    } else {
      if (buySetW === 0 && slot.pvW < slot.houseW + parasiticW + BASELINE_FEED_SOLAR_MARGIN_WATTS) {
        // Baseline "feed when no solar" that nets out the inverter's constant grid draw. It drains the battery by
        // the whole setpoint, but the meter counts little of it: at 300 W about nothing (simulatedMeterCredit.ts).
        // Off the grid the feed holds (gridOffInForce) and nothing is exported, but the inverter still burns most of
        // what the feed covered: the drain stays, its credit and its meter terms don't
        if (offGrid) offGridFeedDrainW = knobs.baseline_feed_watts;
        else {
          exportW = knobs.baseline_feed_watts;
          feedReadingShortfallW = feedReadingShortfallWatts(exportW, ratingHeadroomW, calibration);
        }
      }
      // A sell that follows climbs from whatever is being fed now (the baseline feed, or nothing)
      reachedExportW = exportW;
    }

    let netBattW: number;
    if (gridChargeW > 0) {
      netBattW = chargingPvW + gridChargeW;
    } else if (offGrid) {
      netBattW =
        slot.pvW - slot.houseW - offGridOwnDrawWatts(parasiticW, offGridFeedDrainW, knobs.grid_off_saving_watts);
    } else {
      netBattW = slot.pvW - slot.houseW - parasiticW - exportW;
    }
    const deltaWh =
      netBattW >= 0
        ? netBattW * knobs.charge_efficiency * balanceHours
        : (netBattW / knobs.discharge_efficiency) * balanceHours;
    socWh += deltaWh;

    if (socWh > cap) {
      // Battery full: surplus PV flows to the grid by itself (solar-mode feeding)
      const overflowInBatteryWh = socWh - cap;
      autoExportWh += overflowInBatteryWh / knobs.charge_efficiency;
      autoExportWPerSlot[i] = Math.round(overflowInBatteryWh / knobs.charge_efficiency / slot.durationH);
      revenueSek += (overflowInBatteryWh / knobs.charge_efficiency / 1000) * (spot + knobs.sell_bonus_sek_per_kwh);
      overflowW = overflowInBatteryWh / knobs.charge_efficiency / balanceHours;
      socWh = cap;
    }
    if (socWh < floorEmergencyWh) {
      // Battery can't go lower — the house pulls the deficit from the grid (unavoidable import)
      const deficitWh = floorEmergencyWh - socWh;
      const importedForHouseWh = deficitWh * knobs.discharge_efficiency;
      slotImportWh += importedForHouseWh;
      shortfallImportWh += importedForHouseWh;
      socWh = floorEmergencyWh;
      meterExtraImportW +=
        passThroughExtraImportWatts(importedForHouseWh / balanceHours, -netBattW, calibration) *
        (balanceHours / slot.durationH);
    }

    const exportedWh = exportW * balanceHours;
    if (sellSetW > 0) {
      sellExportWh += exportedWh;
      sellExportWhPerSlot[i] = exportedWh;
    }
    revenueSek += (exportedWh / 1000) * (spot + knobs.sell_bonus_sek_per_kwh);
    importWh += slotImportWh;
    revenueSek -= (slotImportWh / 1000) * (spot + knobs.buy_surcharges_sek_per_kwh) * knobs.vat_multiplier;
    // Credited at what the meter counts: less of the feed and the PV let through, more on top of the imports
    // (0 at the identity calibration). The energies above stay as the inverter sees them.
    const uncountedExportWh =
      uncountedExportWatts(exportW + overflowW, feedReadingShortfallW, calibration) * balanceHours;
    revenueSek -= (uncountedExportWh / 1000) * (spot + knobs.sell_bonus_sek_per_kwh);
    revenueSek -=
      ((meterExtraImportW * slot.durationH) / 1000) * (spot + knobs.buy_surcharges_sek_per_kwh) * knobs.vat_multiplier;

    const floorWh = reserveFloorWh(input, slot);
    if (socWh < floorWh) violationWh += floorWh - socWh;
    if (socWh < minSocWh) {
      minSocWh = socWh;
      minSocMs = slot.endMs;
    }
    socAfterSlot[i] = socWh;
  }

  // The energy left at the end saves a later import (terminalValue.ts), less what the PV refills after the
  // horizon anyway (terminalValueSolar.ts). Credited inside revenueSek, the number every allocation pass
  // compares, so keeping a kWh competes with selling it on equal terms. A forecast gap can leave socWh NaN;
  // the revenue must stay a number then, as it does without the credit
  const endEnergyValueSek =
    valuation.endEnergySekPerKwh > 0 && Number.isFinite(socWh)
      ? endEnergyCreditSek(valuation, socWh, floorEmergencyWh)
      : 0;
  if (endEnergyValueSek) revenueSek += endEnergyValueSek;

  return {
    revenueSek,
    violationWh,
    minSocWh,
    minSocMs,
    endSocWh: socWh,
    sellExportWh,
    sellExportWhPerSlot,
    autoExportWh,
    importWh,
    shortfallImportWh,
    boughtWh,
    boughtWhPerSlot,
    socAfterSlot,
    autoExportWPerSlot,
    endEnergyValueSek,
    offGridHours,
  };
}

/** While forecast PV covers the house a forecast miss costs minutes of import instead of
 * a stranded night. Both the simulator and the write guard use this lower reserve. */
export function reserveFloorWh({ knobs, capacityWh, parasiticWatts }: PlannerInput, slot: Slot) {
  const percent =
    slot.pvW > slot.houseW + parasiticWatts
      ? Math.min(knobs.planner_soc_floor_sunny_percent, knobs.planner_soc_floor_percent)
      : knobs.planner_soc_floor_percent;
  return (percent / 100) * capacityWh + knobs.extra_reserve_kwh * 1000;
}

/** Ordinary house loads leave ~14.5 kW of a 15 kW buy, where the full-power estimate already fits.
 * The sampler's hysteresis applies only to its own setpoint. A smaller user window keeps its own threshold. */
export function gridChargeWatts(slot: Slot, requestedWatts: number): number {
  const limit = slot.gridChargeLimitW;
  if (limit === undefined || !Number.isFinite(limit)) return requestedWatts;
  return chargeLimitApplies(limit, requestedWatts, slot.limitedRequestW) ? Math.max(0, limit) : requestedWatts;
}

/**
 * Whether this plan models holds: hold_enabled, and only together with an active terminal value (without
 * one, energy kept past the horizon is worth nothing, so a hold never pays). Off, simulate is exactly the
 * one without holds, fixed low-power buy windows included: they stay buys.
 * Not with buy windows inside the hold class either (holdsUnplannableReason): the plan would simulate its own
 * buys as charges and every replay of them (a kept window, the gain gate, the reserve guard) as holds.
 */
export function holdsModelled(
  knobs: Pick<PlannerKnobs, "hold_enabled" | "max_buy_power_watts">,
  valuation: Pick<HorizonValuation, "endEnergySekPerKwh">
): boolean {
  return knobs.hold_enabled === true && valuation.endEnergySekPerKwh > 0 && holdsUnplannableReason(knobs) === undefined;
}

/** Why holds can't be planned with these knobs although hold_enabled is on, or undefined when they can */
export function holdsUnplannableReason(knobs: Pick<PlannerKnobs, "max_buy_power_watts">): string | undefined {
  if (knobs.max_buy_power_watts > HOLD_CLASS_MAX_WATTS) return undefined;
  return `the buy charging power (${knobs.max_buy_power_watts} W) is within the ${HOLD_CLASS_MAX_WATTS} W hold class, so every buy window would run as a hold`;
}

/**
 * What a hold draws from the grid (W): the house, the inverter's extra draw in charge mode and the net DC-in's
 * AC side. A positive net DC-in comes through the charger; a negative one is the battery covering that much
 * of the house, which the meter then doesn't see (how hold_overhead_watts was measured: meter − house − the
 * hall's DC-in/0.95, or + its DC-out). Also the measure of the hold margin (holdAllocation.ts).
 */
export function holdGridDrawWatts(
  houseW: number,
  netDcInW: number,
  knobs: Pick<PlannerKnobs, "hold_overhead_watts" | "charge_efficiency">
): number {
  return houseW + knobs.hold_overhead_watts + (netDcInW > 0 ? netDcInW / knobs.charge_efficiency : netDcInW);
}

/**
 * The hold power in a slot that doesn't sell, in a plan that models holds (> 0 = the slot holds): the hold
 * pass's (slot.holdW), or a fixed buy window in the hold class (isHoldWindow: a written hold the plan keeps,
 * or the user's, which the runtime runs as a hold too while hold_enabled is on). A planned buy is a buy, and
 * a fixed buy above hold power one too, even over a planned hold.
 */
function holdPowerInSlot(slot: Slot, plannedBuyW: number, holdEnabled: boolean): number {
  if (plannedBuyW > 0) return 0;
  if (slot.fixedBuyW > 0) return isHoldWindow(slot.fixedBuyW, holdEnabled) ? slot.fixedBuyW : 0;
  return slot.holdW;
}

export function overlapsVeto(
  slot: { startMs: number; endMs: number },
  vetoes: { startMs: number; endMs: number }[]
): boolean {
  return vetoes.some(veto => veto.startMs < slot.endMs && veto.endMs > slot.startMs);
}

/**
 * Whether the planner may put NEW selling into this slot at all: priced, not claimed by a fixed
 * (user/kept) window and not vetoed. Callers layer their own extra rules on top (the greedy adds
 * the min-spot cutoff; fills/relocations add sellW/buyW-empty checks).
 */
export function slotTradableForSell(slot: Slot, sellVetoWindows: { startMs: number; endMs: number }[]): boolean {
  return (
    slot.spot !== undefined && slot.fixedSellW === 0 && slot.fixedBuyW === 0 && !overlapsVeto(slot, sellVetoWindows)
  );
}
