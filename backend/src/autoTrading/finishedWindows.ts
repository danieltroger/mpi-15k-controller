/**
 * The trader's windows that have ended. They stay in the schedule as ours for a day, like the user's do,
 * until applyPlan's prune (scheduleOwnership.ts) removes them, and the status lists them with why they were
 * planned. That reason has to outlive the plan that wrote the window, as every re-plan replaces last_plan, so
 * it is kept per owned entry in AutoTraderState.owned_window_reasons, which this module also maintains. Pure,
 * and shared with the frontend's trader panel (stillOursInSchedule, endedWithinRetention).
 */

import { isHoldWindow } from "./plannerKnobBounds.ts";
import type { Config } from "../config/config.types.ts";
import type { AutoTraderState, FinishedWindow, OwnedWindowReason, StateWindow } from "./autoTraderState.types.ts";
import type { PlannedWindow } from "./planner.types.ts";

type OwnedEntries = AutoTraderState["owned_entries"];
type OwnedWindowReasons = AutoTraderState["owned_window_reasons"];

/** The config's two schedules, the user's entries and ours */
export type TradingSchedules = {
  selling: Config["scheduled_power_selling"]["schedule"];
  buying: Config["scheduled_power_buying"]["schedule"];
};

/** How long a schedule entry stays after its window ended, the user's and ours alike, before applyPlan prunes it */
export const ENDED_ENTRY_RETENTION_MS = 24 * 3600 * 1000;

/**
 * Main: the owned entries whose window ended at or before nowMs, at most ENDED_ENTRY_RETENTION_MS ago, and that
 * the schedule still holds as written, oldest first. The end is the schedule's: a stubbed or trimmed window
 * shows the end it really had. The schedule check matters between reconciles, when the ownership record hasn't
 * caught up with a user's edit or deletion yet. A buy without a recorded reason (written before reasons were
 * kept) is a hold when the runtime would call it one: isHoldWindow with holdEnabled (hold_enabled, only a
 * boolean true counting, as holdEnabledKnob).
 */
export function finishedWindows(
  state: Pick<AutoTraderState, "owned_entries" | "owned_window_reasons">,
  schedules: TradingSchedules,
  holdEnabled: boolean,
  nowMs: number
): FinishedWindow[] {
  const windows: FinishedWindow[] = [];
  for (const [start, entry] of Object.entries(state.owned_entries.selling)) {
    const window = { start, end: entry.end_time, watts: Number(entry.power_watts), kind: "sell" as const };
    if (endedWithinRetention(window.end, nowMs) && stillOursInSchedule(window, schedules, state.owned_entries)) {
      windows.push(withReason(window, state.owned_window_reasons.selling, holdEnabled));
    }
  }
  for (const [start, entry] of Object.entries(state.owned_entries.buying)) {
    const window = { start, end: entry.end_time, watts: Number(entry.charging_power), kind: "buy" as const };
    if (endedWithinRetention(window.end, nowMs) && stillOursInSchedule(window, schedules, state.owned_entries)) {
      windows.push(withReason(window, state.owned_window_reasons.buying, holdEnabled));
    }
  }
  return windows.sort(
    (earlier, later) => +new Date(earlier.start) - +new Date(later.start) || earlier.kind.localeCompare(later.kind)
  );
}

/**
 * The window is still the trader's in the schedule: the schedule entry at its start has its end and power, and
 * so does the ownership record when there is one (a status from a backend before owned_entries has none; then
 * only the schedule is checked). Not one the user deleted or edited, nor a plan window a user entry at that
 * start kept from being written. The same comparison as reconcileOwnership's (entriesEqual).
 */
export function stillOursInSchedule(
  window: Pick<FinishedWindow, "start" | "end" | "watts" | "kind">,
  schedules: TradingSchedules,
  ownedEntries: OwnedEntries | undefined
): boolean {
  if (window.kind === "sell") {
    const scheduled = schedules.selling[window.start];
    const owned = ownedEntries?.selling[window.start];
    return (
      hasEndAndWatts(scheduled?.end_time, scheduled?.power_watts, window) &&
      (!ownedEntries || hasEndAndWatts(owned?.end_time, owned?.power_watts, window))
    );
  }
  const scheduled = schedules.buying[window.start];
  const owned = ownedEntries?.buying[window.start];
  return (
    hasEndAndWatts(scheduled?.end_time, scheduled?.charging_power, window) &&
    (!ownedEntries || hasEndAndWatts(owned?.end_time, owned?.charging_power, window))
  );
}

/** The window ended at or before nowMs, at most ENDED_ENTRY_RETENTION_MS ago (an unparseable end hasn't) */
export function endedWithinRetention(endTime: string, nowMs: number): boolean {
  const endMs = +new Date(endTime);
  return endMs <= nowMs && endMs >= nowMs - ENDED_ENTRY_RETENTION_MS;
}

/**
 * The reasons record for these owned entries: for each key the first of `sources` that has a reason for it
 * (a new plan's before the previous record), none for a key no source knows. Keys no longer owned drop out,
 * so the record never outlives the ownership: a window the user edited or deleted, or one the prune removed.
 */
export function reasonsForOwnedEntries(owned: OwnedEntries, ...sources: OwnedWindowReasons[]): OwnedWindowReasons {
  return {
    selling: reasonsForKeys(
      Object.keys(owned.selling),
      sources.map(source => source.selling)
    ),
    buying: reasonsForKeys(
      Object.keys(owned.buying),
      sources.map(source => source.buying)
    ),
  };
}

/** A plan's windows' reasons, under the schedule keys applyPlan writes them at */
export function plannedWindowReasons(sells: PlannedWindow[], buys: PlannedWindow[]): OwnedWindowReasons {
  return reasonsByKind(
    [...sells, ...buys].map(window => ({
      start: new Date(window.startMs).toISOString(),
      kind: window.kind,
      reason: window.reason,
      hold: window.hold,
    }))
  );
}

/**
 * The reasons the last plan gave, by key: what a state file written before owned_window_reasons existed has
 * for its owned entries (loadAutoTraderState seeds the record from it once)
 */
export function lastPlanReasons(lastPlan: AutoTraderState["last_plan"]): OwnedWindowReasons {
  return reasonsByKind(lastPlan?.windows ?? []);
}

function hasEndAndWatts(
  endTime: string | undefined,
  watts: number | undefined,
  window: Pick<FinishedWindow, "end" | "watts">
): boolean {
  return endTime !== undefined && endTime === window.end && Number(watts) === window.watts;
}

function withReason(
  window: Omit<FinishedWindow, "reason" | "hold">,
  reasons: Record<string, OwnedWindowReason>,
  holdEnabled: boolean
): FinishedWindow {
  const recorded = reasons[window.start];
  const hold = recorded ? recorded.hold === true : window.kind === "buy" && isHoldWindow(window.watts, holdEnabled);
  return { ...window, ...(hold ? { hold: true } : {}), reason: recorded?.reason ?? "" };
}

function reasonsForKeys(
  keys: string[],
  sources: Record<string, OwnedWindowReason>[]
): Record<string, OwnedWindowReason> {
  const reasons: Record<string, OwnedWindowReason> = {};
  for (const key of keys) {
    const recorded = sources.find(source => source[key])?.[key];
    if (recorded) reasons[key] = recorded;
  }
  return reasons;
}

function reasonsByKind(windows: Pick<StateWindow, "start" | "kind" | "reason" | "hold">[]): OwnedWindowReasons {
  const reasons: OwnedWindowReasons = { selling: {}, buying: {} };
  for (const window of windows) {
    const recorded: OwnedWindowReason = { reason: window.reason, ...(window.hold ? { hold: true } : {}) };
    reasons[window.kind === "sell" ? "selling" : "buying"][window.start] = recorded;
  }
  return reasons;
}
