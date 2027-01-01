import type { CommittedBuy, ExpectedSpotEstimate, PlanProjection, SocSeriesPoint } from "./planner.types.ts";

/**
 * Pure type declarations for the auto trader's persisted state and its published status. Kept free
 * of runtime imports (no fs/path/process) so the frontend can import AutoTraderStatus directly and
 * the two sides can't drift. The runtime helpers live in autoTraderState.ts, which re-exports these.
 */

/**
 * What the forecasts predicted for one local day, captured at plan time for later settlement. planned_sell_kwh
 * is the plan's sell at the inverter, as simulate.ts reports energies: compare it with the settlement's
 * inverter_reading_export_kwh, not with its meter-level export_kwh.
 */
export type DayForecast = { predicted_pv_kwh: number; predicted_house_kwh: number; planned_sell_kwh: number };

/**
 * Realized figures for one settled local day. The grid figures (export_kwh, import_kwh, realized_revenue_sek)
 * are at the utility meter, estimated from the inverter's readings through the meter calibration
 * (tradingPerformance.ts, settlementGridPower.ts); PV and house are the inverter's own readings.
 */
export type RealizedDay = {
  date: string;
  export_kwh: number;
  import_kwh: number;
  realized_revenue_sek: number;
  pv_kwh: number;
  house_kwh: number;
};

export type StateWindow = {
  start: string;
  end: string;
  watts: number;
  kind: "sell" | "buy";
  /** A buy window that holds: the house on the grid, the battery kept (PlannedWindow.hold). Absent otherwise and on old plans. */
  hold?: boolean;
  reason: string;
  expected_kwh: number;
  avg_spot: number;
};

/** Why the trader planned one of its schedule entries, as the plan that wrote it said */
export type OwnedWindowReason = {
  reason: string;
  /** As StateWindow.hold: set (true) only on a hold */
  hold?: boolean;
};

/**
 * A schedule entry of the trader's whose window has ended, as it ended up in the schedule: a window the guard
 * stubbed or a re-plan trimmed shows the end it really had, not the one first planned. reason is "" for an
 * entry written before reasons were kept that the last plan no longer listed.
 */
export type FinishedWindow = Pick<StateWindow, "start" | "end" | "watts" | "kind" | "hold" | "reason">;

export type AutoTraderState = {
  /**
   * End-of-charge SOC the plan allowed the lower buying margin for, expiring at its original horizon.
   * Missing on legacy plans. Null means deliberately forgotten, so a restart can't seed it again.
   */
  committed_buy?: CommittedBuy | null;
  last_plan?: {
    generated_at: string;
    trigger: string;
    horizon_end: string;
    projection: PlanProjection;
    notes: string[];
    windows: StateWindow[];
    /** Projected SOC per 15-min slot — the price/plan chart's battery line. Absent on old plans. */
    soc_series?: SocSeriesPoint[];
    /**
     * The expected spot after the horizon the plan valued its end energy at, and where it came from (for
     * "forecast", the outlook's D+2…D+4 or why the trailing mean stood in). Absent while the terminal
     * value is off or out of season, and on plans made before it was recorded.
     */
    expected_spot?: ExpectedSpotEstimate;
  };
  /**
   * Exactly the schedule entries the auto trader wrote (used to tell ours from the user's). A window that has
   * ended stays ours, in the schedule, until the 24 h prune (scheduleOwnership.ts' applyPlan) removes it.
   */
  owned_entries: {
    selling: Record<string, { end_time: string; power_watts: number }>;
    buying: Record<string, { end_time: string; charging_power: number }>;
  };
  /**
   * Why each entry in owned_entries was planned, under the same keys, for as long as it stays ours:
   * last_plan.windows holds only the newest plan's windows, and a window that has ended is listed with its
   * reason until it is pruned. State files from before it existed get it seeded from last_plan on load.
   */
  owned_window_reasons: {
    selling: Record<string, OwnedWindowReason>;
    buying: Record<string, OwnedWindowReason>;
  };
  /** Time ranges where the user deleted one of our windows — don't re-plan trades there until they pass */
  vetoes: { start: string; end: string; kind: "sell" | "buy"; noticed_at: string }[];
  last_error?: { at: string; message: string };
  guard?: { last_run_at: string; last_action: string };
  /**
   * What the forecasts predicted per local day (YYYY-MM-DD), captured at plan time so a settled day
   * can be compared against reality. Empty until the first plan; pruned to a handful of recent days.
   */
  forecast_log: Record<string, DayForecast>;
  /**
   * Most recent local date (YYYY-MM-DD) whose realized performance has been measured + written.
   * Genuinely absent until the first day settles (distinct from any real date), so it stays optional.
   */
  last_settled_date?: string;
  /** The most recently settled day's realized figures — the frontend's "earned yesterday" display. */
  last_settlement?: RealizedDay & { settled_at: string };
};

/**
 * The status snapshot published over the ws `autoTraderStatus` accessor and rendered by the frontend
 * AutoTraderPanel — a projection of AutoTraderState plus two runtime fields (`enabled`,
 * `next_daily_run_at`). The reporting fields are optional because the bootstrap states
 * ("starting", "disabled") carry only `enabled` and a `note`. Imported by both backend and
 * frontend so the wire shape has a single source of truth.
 */
export type AutoTraderStatus = {
  enabled: boolean;
  note?: string;
  next_daily_run_at?: string;
  last_plan?: AutoTraderState["last_plan"];
  vetoes?: AutoTraderState["vetoes"];
  guard?: AutoTraderState["guard"];
  last_error?: AutoTraderState["last_error"];
  last_settlement?: AutoTraderState["last_settlement"];
  /** The trader's sell / buy entries that haven't ended (the ended ones are in finished_windows) */
  owned_selling_windows?: number;
  owned_buying_windows?: number;
  /**
   * The trader's windows that ended within the last 24 h, oldest first, with why they were planned. Absent
   * from backends that deleted ended windows at the next plan.
   */
  finished_windows?: FinishedWindow[];
  /**
   * The ownership record itself, so the frontend can badge exactly the schedule entries the trader
   * owns — last_plan.windows is a lossy proxy (a window kept through a keepActiveWindows replan is
   * owned but absent from the latest plan's windows).
   */
  owned_entries?: AutoTraderState["owned_entries"];
};
