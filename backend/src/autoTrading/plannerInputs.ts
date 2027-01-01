/**
 * Assembles the planner's input from the live trader: prices, the solar/elpatron/consumption forecasts,
 * the inverter's measured feed-in, the user's (immutable) schedule entries, the vetoes and the expected spot
 * after the horizon the caller estimated. Also turns owned schedule entries into the fixed windows a
 * re-plan or projection treats as given.
 */

import { untrack } from "solid-js";
import type { Config } from "../config/config.types.ts";
import { logLog } from "../utilities/logging.ts";
import { inverterIdleWatts, packCapacityWh } from "../battery/ahLedgerDerivedValues.ts";
import type { FetchedPrices } from "./priceService.ts";
import { fetchSolarForecast } from "./solarForecast.ts";
import { solarForecastEndForRefill } from "./solarRefillForecast.ts";
import { fetchConsumptionForecast } from "./consumptionForecast.ts";
import { fetchElpatronForecast } from "./elpatronForecast.ts";
import { boundedTradingKnob, plannerKnobsFromConfig } from "./plannerKnobs.ts";
import { sellScheduleWindows } from "./sellScheduleWindows.ts";
import { freshMeasuredFeedInW, MEASURED_FEED_IN_MAX_AGE_MS } from "./measuredFeedIn.ts";
import { entriesEqual, ownedEntriesNotEnded } from "./scheduleOwnership.ts";
import type { ExpectedSpotEstimate, FixedWindow, PlannerInput } from "./planner.types.ts";
import type { MqttValue } from "../sharedTypes.ts";
import type { AutoTraderState } from "./autoTraderState.types.ts";
import type { TraderCtx } from "./traderContext.ts";

/**
 * The parts of the trader context planner-input assembly reads (and flags.measuredFeedInStale and
 * flags.solarForecastTooOldForRefill, which it writes)
 */
export type PlannerInputContext = Pick<
  TraderCtx,
  "gridPowerReading" | "clampedSocAh" | "observedCharge" | "buyStepDownStarted" | "influxClient" | "state" | "flags"
>;

/**
 * expectedSpot comes from the caller (expectedSpotForPlan): runPlan estimates it before taking the schedule
 * lock, and the guard passes undefined — its breach projections read only floor violations and SOC, which
 * the terminal value doesn't change, and a breach re-plans through runPlan.
 */
export async function buildPlannerInput(
  ctx: PlannerInputContext,
  cfg: Config,
  prices: FetchedPrices,
  soc: number,
  expectedSpot: ExpectedSpotEstimate | undefined
): Promise<PlannerInput> {
  const tradingConfig = cfg.automatic_trading;
  const startedAtMs = Date.now();
  const initialGridReading = untrack(ctx.gridPowerReading);
  const solar = await fetchSolarForecast(tradingConfig, ctx.influxClient());
  // The water heater element is our own scheduled load, not a forecastable one: model it forward
  // and strip its share out of the learned baseline so it isn't counted twice
  const elpatron = await fetchElpatronForecast({
    elpatronConfig: cfg.elpatron_switching,
    influxClient: ctx.influxClient(),
    solarWattsAt: solar.wattsAt,
    nowMs: startedAtMs,
  });
  const consumption = await fetchConsumptionForecast(
    ctx.influxClient(),
    tradingConfig.fallback_house_load_watts,
    cfg.elpatron_switching
  );
  // Forecast requests can take minutes. For running buys sample the clock, SOC and power only
  // once the waits are over, so stale readings drop out and the current quarter is still current.
  const checkRunningBuy =
    boundedTradingKnob("running_buy_replan_interval_minutes", tradingConfig.running_buy_replan_interval_minutes) > 0;
  const nowMs = checkRunningBuy ? Date.now() : startedAtMs;
  const observed = checkRunningBuy ? untrack(() => ctx.observedCharge?.(nowMs)) : undefined;
  const gridPowerReading = checkRunningBuy ? untrack(ctx.gridPowerReading) : initialGridReading;
  const measuredFeedInW = freshMeasuredFeedInW(gridPowerReading, nowMs);
  logMeasuredFeedInFreshnessChange(ctx.flags, measuredFeedInW, gridPowerReading);
  const { sells, buys } = userWindows(ctx, cfg);
  const knobs = plannerKnobsFromConfig(cfg);
  return {
    nowMs,
    ...(checkRunningBuy
      ? {
          runningBuyReplanEnabled: true,
          runningBuyStepDownStarted: untrack(() => ctx.buyStepDownStarted?.()),
          runningBuyObservationPending:
            !observed?.observedChargeLimit &&
            boundedTradingKnob("observed_charge_limit_hours", tradingConfig.observed_charge_limit_hours) > 0,
          ...observed,
        }
      : {}),
    prices: prices.slots,
    solarWattsAt: solar.wattsAt,
    solarAverageWattsBetween: solar.averageWattsBetween,
    solarForecastEndMs: solarForecastEndForRefill(ctx.flags, solar, knobs, nowMs),
    houseLoadWattsAt: ms => consumption.wattsAt(ms) + elpatron.wattsAt(ms),
    houseLoadForecastEndMs: elpatron.modelEndMs,
    // Idle draw and usable capacity now come from the Ah ledger's online-tracked drain/capacity (the Wh
    // fitter's persisted capacity/parasitic state is gone): inverterIdleWatts = drain_a × v_discharge, capacityWh = capacity_ah × v_discharge.
    parasiticWatts: inverterIdleWatts(cfg),
    socPercent: checkRunningBuy ? untrack(ctx.clampedSocAh) ?? soc : soc,
    capacityWh: packCapacityWh(cfg),
    constraintTailHours: tradingConfig.constraint_tail_hours,
    fixedSells: sells,
    fixedBuys: buys,
    // Everything the runtime is executing, ours included: a window running at nowMs has already
    // ramped up, and the simulation must not credit that ramp a second time
    runningSellSchedule: sellScheduleWindows(cfg.scheduled_power_selling.schedule),
    measuredFeedInW,
    sellVetoWindows: ctx.state.vetoes
      .filter(veto => veto.kind === "sell")
      .map(veto => ({ startMs: +new Date(veto.start), endMs: +new Date(veto.end) })),
    buyVetoWindows: ctx.state.vetoes
      .filter(veto => veto.kind === "buy")
      .map(veto => ({ startMs: +new Date(veto.start), endMs: +new Date(veto.end) })),
    expectedSpot,
    knobs,
  };
}

/**
 * Logs when the grid power reading goes stale (a running sell window's ramp is then replayed from the
 * schedule) and once when it is fresh again. Only the transitions: buildPlannerInput runs on every guard
 * and opportunistic tick, so a telemetry stall would otherwise repeat the same line on each of them.
 * The flag starts out fresh, so a reading that is already stale at the first plan after boot is logged.
 */
function logMeasuredFeedInFreshnessChange(
  flags: TraderCtx["flags"],
  measuredFeedInW: number | undefined,
  gridPowerReading: MqttValue | undefined
) {
  const readingIsStale = measuredFeedInW === undefined;
  if (readingIsStale === flags.measuredFeedInStale) return;
  flags.measuredFeedInStale = readingIsStale;
  if (readingIsStale) {
    logLog(
      `Auto trader: no grid power reading within ${MEASURED_FEED_IN_MAX_AGE_MS / 1000} s (last ${gridPowerReading ? new Date(gridPowerReading.time).toISOString() : "never"}) — a running sell window's ramp is replayed from the schedule until a fresh reading arrives`
    );
  } else {
    logLog(
      `Auto trader: grid power reading fresh again (feed-in ${measuredFeedInW} W) — a running sell window starts from the measured feed-in`
    );
  }
}

/** Schedule entries in the config that are NOT ours — the planner must treat them as immutable. */
function userWindows(ctx: PlannerInputContext, cfg: Config): { sells: FixedWindow[]; buys: FixedWindow[] } {
  const sells: FixedWindow[] = [];
  const buys: FixedWindow[] = [];
  for (const [key, entry] of Object.entries(cfg.scheduled_power_selling.schedule)) {
    const owned = ctx.state.owned_entries.selling[key];
    if (owned && entriesEqual(entry, owned, "power_watts")) continue;
    const startMs = +new Date(key);
    const endMs = +new Date(entry.end_time);
    if (isFinite(startMs) && isFinite(endMs)) sells.push({ startMs, endMs, watts: Number(entry.power_watts) || 0 });
  }
  for (const [key, entry] of Object.entries(cfg.scheduled_power_buying.schedule)) {
    const owned = ctx.state.owned_entries.buying[key];
    if (owned && entriesEqual(entry, owned, "charging_power")) continue;
    const startMs = +new Date(key);
    const endMs = +new Date(entry.end_time);
    if (isFinite(startMs) && isFinite(endMs)) buys.push({ startMs, endMs, watts: Number(entry.charging_power) || 0 });
  }
  return { sells, buys };
}

export function ownedEntriesAsWindows(
  entries: Record<string, { end_time: string }>,
  powerKey: "power_watts" | "charging_power"
): FixedWindow[] {
  return Object.entries(entries).map(([key, entry]) => ({
    startMs: +new Date(key),
    endMs: +new Date(entry.end_time),
    watts: Number((entry as Record<string, unknown>)[powerKey]),
  }));
}

/**
 * The input with our schedule entries as fixed windows: what the opportunistic re-plan's gain gate projects
 * the written schedule to earn. Only entries that haven't ended at input.nowMs. One that has stays in the
 * schedule for a day, and it must count on neither side of the comparison: the fresh plan doesn't have it,
 * and buildSlots' first slot starts at the current quarter, so one that ended earlier in that quarter (the
 * guard's one-minute stub) would be simulated as running on through the rest of it.
 */
export function withOwnedWindowsFixed(
  input: PlannerInput,
  ownedEntries: AutoTraderState["owned_entries"]
): PlannerInput {
  const notEnded = ownedEntriesNotEnded(ownedEntries, input.nowMs);
  return {
    ...input,
    fixedSells: [...input.fixedSells, ...ownedEntriesAsWindows(notEnded.selling, "power_watts")],
    fixedBuys: [...input.fixedBuys, ...ownedEntriesAsWindows(notEnded.buying, "charging_power")],
  };
}
