/**
 * The planner's model of automatic grid-off (gridOff/autoGridOffDecisions.ts), judged on the candidate schedule a
 * simulation runs (simulate.ts), slot by slot with one boolean carried through its loop, as the runtime carries
 * the switch's request. With grid_off.auto_enabled a quarter is off the grid (Off-Grid III, the grid relay open)
 * from its start up to the next window's reconnect (the window's start less reconnect_before_window_minutes) when
 * no window is in it (a sell, a buy or a hold, planned or fixed: what simulate's setpoints say) and
 * - on the grid before it, the battery starts it from min_soc_percent + switch_on_soc_margin_percent up to below
 *   auto_resume_soc_percent, with at least auto_min_off_minutes from its start to that reconnect;
 * - off the grid before it, the battery starts it from min_soc_percent up to below auto_full_soc_percent.
 * A reconnect inside a quarter splits it: off the grid until then, an ordinary idle quarter on the grid after. So a
 * window costs its lead, not the whole quarter before it. Off the grid the inverter feeds nothing to the grid and
 * draws grid_off_saving_watts less from the battery: the night feed's battery drain stays, since the inverter burns
 * most of what the feed covered itself (the meter counts ~nothing of the feed, simulatedMeterCredit.ts), and the
 * saving is the whole battery-side difference. With auto_enabled off, none of this runs and simulate is exactly the
 * one without it.
 *
 * Left out: the live switch's own conditions (stale readings, the energy-settings restore, the rate limit, a failed
 * switch), a 0 W fixed window (a slot carries no flag for one), and two that only count less saving, never more: the
 * inverter's 60 s grid check after the reconnect is asked for, when the battery still drains as off the grid (~1.5 Wh
 * a window), and the switch's state when the plan starts (the plan starts on the grid, so a stretch the runtime is in
 * already is entered at the first quarter the entry rule allows).
 */
import type { GridOffConfig } from "../config/config.types.ts";
import type { PlannerInput, PlannerKnobs, SimResult, Slot } from "./planner.types.ts";

const HOUR_MS = 3600_000;

/** Per slot, what the candidate schedule's windows allow (the SOC aside) */
export type OffGridWindowGaps = {
  /**
   * How long the slot may be off the grid, from its start (slot 0's is nowMs) to the next window's reconnect: its
   * whole duration when that comes no earlier than its end, 0 with a window in it or the reconnect already due
   */
  offGridHours: number[];
  /** From its start to that reconnect is at least auto_min_off_minutes: off the grid may start here */
  entryAllowed: boolean[];
};

/** Main: per slot, the windows' part of the rules. One pass, backwards, so the next window's reconnect is known. */
export function offGridWindowGaps(
  input: Pick<PlannerInput, "nowMs" | "knobs">,
  slots: readonly Slot[],
  sellW: readonly number[],
  buyW: readonly number[],
  modelHolds: boolean
): OffGridWindowGaps {
  const settings = input.knobs.grid_off;
  const leadMs = settings.reconnect_before_window_minutes * 60_000;
  const minOffMs = settings.auto_min_off_minutes * 60_000;
  const offGridHours: number[] = new Array(slots.length).fill(0);
  const entryAllowed: boolean[] = new Array(slots.length).fill(false);
  let reconnectAtMs = Infinity;
  for (let slotIndex = slots.length - 1; slotIndex >= 0; slotIndex--) {
    const slot = slots[slotIndex]!;
    if (slotHasWindow(slot, sellW[slotIndex] ?? 0, buyW[slotIndex] ?? 0, modelHolds)) {
      reconnectAtMs = slot.startMs - leadMs;
      continue;
    }
    // Slot 0 starts at nowMs (buildSlots' partial slot): the runtime would judge the stretch from now
    const untilReconnectMs = reconnectAtMs - Math.max(slot.startMs, input.nowMs);
    offGridHours[slotIndex] = reconnectAtMs >= slot.endMs ? slot.durationH : Math.max(0, untilReconnectMs / HOUR_MS);
    entryAllowed[slotIndex] = untilReconnectMs >= minOffMs;
  }
  return { offGridHours, entryAllowed };
}

/**
 * The battery energies (Wh) the runtime's SOC rules switch at: off the grid from enterFromWh up to below
 * enterBelowWh (min + switch_on_soc_margin_percent, auto_resume_soc_percent), on it again below stayFromWh or from
 * stayBelowWh (min_soc_percent, auto_full_soc_percent)
 */
export type OffGridSocBands = { enterFromWh: number; enterBelowWh: number; stayFromWh: number; stayBelowWh: number };

export function offGridSocBands(settings: GridOffConfig, capacityWh: number): OffGridSocBands {
  const whAt = (percent: number) => (percent / 100) * capacityWh;
  return {
    enterFromWh: whAt(settings.min_soc_percent + settings.switch_on_soc_margin_percent),
    enterBelowWh: whAt(settings.auto_resume_soc_percent),
    stayFromWh: whAt(settings.min_soc_percent),
    stayBelowWh: whAt(settings.auto_full_soc_percent),
  };
}

/**
 * How long slot slotIndex, which the battery starts at socWh, is off the grid from its start (h, 0 = not at all),
 * given whether the one before ended off it. The SOC is judged once, at the slot's start.
 */
export function offGridHoursInSlot(
  offGridBefore: boolean,
  gaps: OffGridWindowGaps,
  slotIndex: number,
  socWh: number,
  bands: OffGridSocBands
): number {
  const offGrid = offGridBefore
    ? socWh >= bands.stayFromWh && socWh < bands.stayBelowWh
    : gaps.entryAllowed[slotIndex] === true && socWh >= bands.enterFromWh && socWh < bands.enterBelowWh;
  return offGrid ? gaps.offGridHours[slotIndex]! : 0;
}

/**
 * What the battery feeds the inverter's own draw while off the grid (W): the idle draw and the night feed's
 * drain (feedDrainW, what the feed would set there on the grid) less grid_off_saving_watts, never below 0
 */
export function offGridOwnDrawWatts(parasiticW: number, feedDrainW: number, savingW: number): number {
  return Math.max(0, parasiticW + feedDrainW - savingW);
}

/** Whether the plan models automatic grid-off: grid_off.auto_enabled (corrected) */
export function autoGridOffModelled(knobs: Pick<PlannerKnobs, "grid_off">): boolean {
  return knobs.grid_off.auto_enabled === true;
}

/** The plan note on the time modelled off the grid, while automatic grid-off is modelled */
export function autoGridOffNote(
  knobs: Pick<PlannerKnobs, "grid_off" | "grid_off_saving_watts">,
  result: Pick<SimResult, "offGridHours">
): string | undefined {
  if (!autoGridOffModelled(knobs)) return undefined;
  const settings = knobs.grid_off;
  return `Automatic grid-off: ${result.offGridHours.toFixed(1)} h modelled off the grid (no night-feed credit there, the battery drains ${knobs.grid_off_saving_watts} W less): idle time up to ${settings.reconnect_before_window_minutes} min before a window, switching off from ${settings.min_soc_percent + settings.switch_on_soc_margin_percent} % to below ${settings.auto_resume_soc_percent} % SOC with ${settings.auto_min_off_minutes} min ahead, back on below ${settings.min_soc_percent} % or at ${settings.auto_full_soc_percent} %`;
}

/**
 * Whether the slot has a window in simulate's terms: a sell or buy setpoint (planned or fixed), or a hold the
 * plan models. Any power counts, as at runtime: a sell the SOC cutoff stops is still a window on the grid.
 */
function slotHasWindow(slot: Slot, plannedSellW: number, plannedBuyW: number, modelHolds: boolean): boolean {
  return (
    plannedSellW > 0 || slot.fixedSellW > 0 || plannedBuyW > 0 || slot.fixedBuyW > 0 || (modelHolds && slot.holdW > 0)
  );
}
