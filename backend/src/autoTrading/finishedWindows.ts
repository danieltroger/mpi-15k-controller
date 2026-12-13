/**
 * The trader's windows that have ended. They stay in the schedule as ours for a day, like the user's do,
 * until applyPlan's prune (scheduleOwnership.ts) removes them, and the status lists them with why they were
 * planned. That reason has to outlive the plan that wrote the window, as every re-plan replaces last_plan, so
 * it is kept per owned entry in AutoTraderState.owned_window_reasons, which this module also maintains. Pure.
 */

import type { AutoTraderState, FinishedWindow, OwnedWindowReason, StateWindow } from "./autoTraderState.types.ts";
import type { PlannedWindow } from "./planner.types.ts";

type OwnedEntries = AutoTraderState["owned_entries"];
type OwnedWindowReasons = AutoTraderState["owned_window_reasons"];

/** How long a schedule entry stays after its window ended, the user's and ours alike, before applyPlan prunes it */
export const ENDED_ENTRY_RETENTION_MS = 24 * 3600 * 1000;

/**
 * Main: the owned entries whose window ended at or before nowMs, at most ENDED_ENTRY_RETENTION_MS ago, oldest
 * first. The end is the owned entry's, which is what the schedule holds (ownership means value-identical).
 */
export function finishedWindows(
  state: Pick<AutoTraderState, "owned_entries" | "owned_window_reasons">,
  nowMs: number
): FinishedWindow[] {
  const windows: FinishedWindow[] = [];
  for (const [start, entry] of Object.entries(state.owned_entries.selling)) {
    const window = { start, end: entry.end_time, watts: Number(entry.power_watts), kind: "sell" as const };
    if (endedWithinRetention(window.end, nowMs)) windows.push(withReason(window, state.owned_window_reasons.selling));
  }
  for (const [start, entry] of Object.entries(state.owned_entries.buying)) {
    const window = { start, end: entry.end_time, watts: Number(entry.charging_power), kind: "buy" as const };
    if (endedWithinRetention(window.end, nowMs)) windows.push(withReason(window, state.owned_window_reasons.buying));
  }
  return windows.sort(
    (earlier, later) => +new Date(earlier.start) - +new Date(later.start) || earlier.kind.localeCompare(later.kind)
  );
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

function endedWithinRetention(endTime: string, nowMs: number): boolean {
  const endMs = +new Date(endTime);
  return endMs <= nowMs && endMs >= nowMs - ENDED_ENTRY_RETENTION_MS;
}

function withReason(
  window: Omit<FinishedWindow, "reason" | "hold">,
  reasons: Record<string, OwnedWindowReason>
): FinishedWindow {
  const recorded = reasons[window.start];
  return { ...window, ...(recorded?.hold ? { hold: true } : {}), reason: recorded?.reason ?? "" };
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
