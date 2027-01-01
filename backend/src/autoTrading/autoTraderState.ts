import { promises as fs_promises } from "fs";
import path from "path";
import process from "process";
import { errorLog } from "../utilities/logging.ts";
import { lastPlanReasons, reasonsForOwnedEntries } from "./finishedWindows.ts";
import { isHoldWindow } from "./plannerKnobBounds.ts";
import { SLOT_MS } from "./slotDuration.ts";
import type { AutoTraderState } from "./autoTraderState.types.ts";

export type {
  AutoTraderState,
  AutoTraderStatus,
  StateWindow,
  DayForecast,
  RealizedDay,
} from "./autoTraderState.types.ts";

export const EMPTY_STATE: AutoTraderState = {
  owned_entries: { selling: {}, buying: {} },
  owned_window_reasons: { selling: {}, buying: {} },
  vetoes: [],
  forecast_log: {},
};

export async function loadAutoTraderState(): Promise<AutoTraderState> {
  try {
    const raw = await fs_promises.readFile(stateFilePath(), { encoding: "utf-8" });
    return stateFromParsedFile(JSON.parse(raw));
  } catch (e) {
    // Missing file is the normal first boot; anything else (corrupt JSON, IO error) means we lost
    // track of which schedule entries are ours and must be loud about it.
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
      errorLog(
        "Auto trader: failed to load state file — starting with empty state, ownership of existing schedule entries is lost",
        e
      );
    }
    return structuredClone(EMPTY_STATE);
  }
}

export async function saveAutoTraderState(state: AutoTraderState) {
  try {
    await fs_promises.writeFile(stateFilePath(), JSON.stringify(state, null, 2), { encoding: "utf-8" });
  } catch (e) {
    errorLog("Auto trader: failed to persist state file", e);
  }
}

/**
 * A parsed state file with every field the current code expects: a field the file lacks takes its empty
 * default (a copy — the trader mutates its state in place, which must never reach EMPTY_STATE). A file from
 * before owned_window_reasons existed gets it seeded from the last plan, which lists the reasons for most of
 * the owned entries (not for a running window an opportunistic re-plan kept).
 */
export function stateFromParsedFile(parsed: Partial<AutoTraderState>): AutoTraderState {
  const state: AutoTraderState = { ...structuredClone(EMPTY_STATE), ...parsed };
  if (!parsed.owned_window_reasons) {
    state.owned_window_reasons = reasonsForOwnedEntries(state.owned_entries, lastPlanReasons(state.last_plan));
  }
  return state;
}

/**
 * Reconcile before using or seeding the target. An old re-plan may have kept a running buy without
 * listing it in last_plan.windows, so use the end of the last charge we still own, looking up SOC
 * *after* the corresponding slot. Never infer a target from the user's schedule or a hold.
 */
export function reconcileCommittedBuy(
  state: AutoTraderState,
  nowMs: number,
  holdEnabled: boolean,
  chargeEdited: boolean,
  enabled: boolean,
  userBuys: AutoTraderState["owned_entries"]["buying"]
) {
  if (state.committed_buy === null || (!enabled && !state.committed_buy)) return;
  if (chargeEdited || vetoCoversCharge(state, holdEnabled)) {
    state.committed_buy = null;
    return;
  }
  if (state.committed_buy) {
    const { targetSocPercent, validUntilMs } = state.committed_buy;
    if (!validTarget(targetSocPercent) || !(Number.isFinite(validUntilMs) && validUntilMs > nowMs)) {
      state.committed_buy = null;
    }
    return;
  }
  const lastPlan = state.last_plan;
  if (!lastPlan?.soc_series) return;
  const validUntilMs = Date.parse(lastPlan.horizon_end);
  if (!(validUntilMs > nowMs)) return;
  const owned = state.owned_entries.buying;
  // A reshape already reconciled by an older controller (no veto) must not resurrect the old allowance.
  for (const window of lastPlan.windows) {
    if (window.kind !== "buy" || window.hold || Date.parse(window.end) <= nowMs) continue;
    const entry = owned[window.start];
    if (!entry || entry.end_time !== window.end || Number(entry.charging_power) !== window.watts) {
      state.committed_buy = null;
      return;
    }
  }
  let lastEndMs = 0;
  for (const entry of Object.values(owned)) {
    const watts = Number(entry.charging_power);
    if (watts > 0 && !isHoldWindow(watts, holdEnabled)) lastEndMs = Math.max(lastEndMs, Date.parse(entry.end_time));
  }
  if (!(lastEndMs > nowMs && lastEndMs <= validUntilMs)) return;
  // Legacy projections mix manual and automatic charging. A user who shortened a manual
  // charge must not get those kWh bought back under the planner's lower margin.
  const generated = Date.parse(lastPlan.generated_at);
  if (mixedChargeProjection(owned, userBuys, holdEnabled, generated, lastEndMs, lastPlan.projection.plannedBuyKwh)) {
    state.committed_buy = null;
    return;
  }
  const targetSocPercent = lastPlan.soc_series.find(point => point.startMs + SLOT_MS === lastEndMs)?.socPercent;
  if (targetSocPercent !== undefined && validTarget(targetSocPercent)) {
    state.committed_buy = { targetSocPercent, validUntilMs };
  }
}

type Buys = AutoTraderState["owned_entries"]["buying"];

function mixedChargeProjection(
  owned: Buys,
  manual: Buys,
  holds: boolean,
  generated: number,
  lastEnd: number,
  plannedKwh: number
) {
  const automatic = Object.entries(owned).filter(([, entry]) => !isHoldWindow(entry.charging_power, holds));
  for (const [key, entry] of Object.entries(manual)) {
    if (isHoldWindow(entry.charging_power, holds)) continue;
    const start = Math.max(Date.parse(key), generated);
    const end = Math.min(Date.parse(entry.end_time), lastEnd);
    // A lower or equal overlapping setpoint adds no energy where an owned buy already runs.
    if (
      start < end &&
      !automatic.some(
        ([at, charge]) =>
          Date.parse(at) <= start && Date.parse(charge.end_time) >= end && charge.charging_power >= entry.charging_power
      )
    )
      return true;
  }
  // Even a completely removed user entry can leave a trace in the old projected total.
  // The first quarter is partial. Allow five seconds for computing and recording the plan
  // and half a displayed 0.1 kWh step for rounding. A longer delay errs toward no allowance.
  const earliestStart = generated - 5_000;
  const upperWh = automatic.reduce((sum, [key, entry]) => {
    const spanMs = Math.max(0, Date.parse(entry.end_time) - Math.max(Date.parse(key), earliestStart));
    return sum + (entry.charging_power * spanMs) / 3_600_000;
  }, 0);
  return plannedKwh * 1000 > upperWh + 50;
}

/** Holds use the same schedule and veto kind, but deleting one doesn't cancel an unrelated charge. */
export function vetoCoversCharge(state: AutoTraderState, holdEnabled: boolean) {
  return state.vetoes.some(
    veto =>
      veto.kind === "buy" &&
      Object.entries(state.owned_entries.buying).some(
        ([start, entry]) =>
          Number(entry.charging_power) > 0 &&
          !isHoldWindow(Number(entry.charging_power), holdEnabled) &&
          Date.parse(start) < Date.parse(veto.end) &&
          Date.parse(entry.end_time) > Date.parse(veto.start)
      )
  );
}

function validTarget(targetSocPercent: number) {
  return Number.isFinite(targetSocPercent) && targetSocPercent >= 0 && targetSocPercent <= 100;
}

function stateFilePath() {
  return path.dirname(process.argv[1]) + "/../auto_trader_state.json";
}
