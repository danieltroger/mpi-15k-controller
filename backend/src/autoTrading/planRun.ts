/**
 * One planning run end to end — wait for prices and SOC, re-plan under the schedule lock, optionally gate
 * the result on its revenue gain, write it to the schedules and record it in the trader state — plus the
 * retrying wrapper the daily and startup runs go through.
 */

import { isDeepStrictEqual } from "node:util";
import { untrack } from "solid-js";
import type { Config } from "../config/config.types.ts";
import { errorLog, logLog } from "../utilities/logging.ts";
import { wait } from "../vendor/depictUtilishared.ts";
import { fetchPrices, type FetchedPrices } from "./priceService.ts";
import { saveAutoTraderState } from "./autoTraderState.ts";
import { captureForecastLog } from "./tradingPerformance.ts";
import { runningBuyNotes } from "./runningBuy.ts";
import {
  evaluateReplan,
  hasScheduledCharge,
  planningCommitment,
  recordCommitment,
  runningBuyWriteRisk,
} from "./runningBuyRuntime.ts";
import { runningForPlan, applyPlan, reconcileOwnership } from "./scheduleOwnership.ts";
import { buildPlannerInput } from "./plannerInputs.ts";
import { replanAroundRunningWindows } from "./replanAroundRunningWindows.ts";
import { boundedTradingKnob, plannerKnobsFromConfig } from "./plannerKnobs.ts";
import { expectedSpotForPlan } from "./expectedSpot.ts";
import { ensureStateLoaded, refreshStatus, type TraderCtx, withScheduleLock } from "./traderContext.ts";

type RunPlanOptions = {
  trigger: string;
  /** Wait (retrying) until tomorrow's day-ahead prices are published before planning */
  waitForTomorrow: boolean;
  /**
   * When set, the new plan only replaces the existing windows if its projected revenue beats what
   * the currently-written windows would earn by at least this much (used by the opportunistic
   * replan so a working plan isn't churned for pennies).
   */
  gainGateSek?: number;
  /**
   * A re-plan keeps active sell windows and inherits the current charge budget. A fresh plan
   * replaces both. A running charge always keeps its key when running checks are on.
   */
  keepActiveWindows?: boolean;
  /** Plan with these prices instead of fetching (the guard passes its own, possibly cached, fetch) */
  prices?: FetchedPrices;
};

const STALE_INPUTS = "retry: settings or schedule changed while planning";

export async function runPlan(ctx: TraderCtx, options: RunPlanOptions): Promise<string> {
  if (ctx.flags.planInFlight) return "plan already in progress";
  ctx.flags.planInFlight = true;
  try {
    const initial = untrack(ctx.config);
    await ensureStateLoaded(ctx);
    let summary = await planAttempt(ctx, options, initial);
    // Rebuild once outside the schedule lock. While the dashboard is actively being edited the
    // next timer can try again. Never reuse another area's prices or an old live gain threshold.
    if (summary === STALE_INPUTS && !ctx.flags.aborted) {
      logLog("Auto trader:", summary);
      const current = untrack(ctx.config);
      if (initial.automatic_trading.enabled && !current.automatic_trading.enabled) return "aborted";
      summary = await planAttempt(
        ctx,
        {
          ...options,
          prices:
            initial.automatic_trading.price_area === current.automatic_trading.price_area ? options.prices : undefined,
          gainGateSek:
            options.gainGateSek === undefined ? undefined : current.automatic_trading.opportunistic_replan_min_gain_sek,
        },
        current
      );
    }
    logLog("Auto trader:", summary);
    if (summary.startsWith("planned ")) {
      for (const window of ctx.state.last_plan?.windows ?? []) {
        logLog(
          `Auto trader window: ${window.kind} ${window.start} → ${window.end} @ ${window.watts}W — ${window.reason}`
        );
      }
    }
    refreshStatus(ctx);
    return summary;
  } catch (e) {
    ctx.state.last_error = { at: new Date().toISOString(), message: String(e) };
    await saveAutoTraderState(ctx.state);
    errorLog("Auto trader: plan generation failed", e);
    refreshStatus(ctx);
    return `error: ${e}`;
  } finally {
    ctx.flags.planInFlight = false;
  }
}

async function planAttempt(ctx: TraderCtx, options: RunPlanOptions, initial: Config): Promise<string> {
  const { trigger, waitForTomorrow, gainGateSek, keepActiveWindows = false } = options;
  const tradingConfig = initial.automatic_trading;
  let prices = options.prices ?? (await fetchPrices(tradingConfig.price_area, trigger === "daily"));
  if (waitForTomorrow && !prices.coversTomorrow) {
    const retryMinutes = Math.max(2, tradingConfig.replan_retry_minutes);
    for (let attempt = 1; attempt <= 16 && !ctx.flags.aborted; attempt++) {
      if (plannerInputsChanged(initial, untrack(ctx.config))) return STALE_INPUTS;
      logLog(`Auto trader: tomorrow's prices not published yet, retry ${attempt}/16 in ${retryMinutes}m`);
      await wait(retryMinutes * 60_000);
      if (plannerInputsChanged(initial, untrack(ctx.config))) return STALE_INPUTS;
      prices = await fetchPrices(tradingConfig.price_area, true).catch(() => prices);
      if (prices.coversTomorrow) break;
    }
  }
  if (ctx.flags.aborted) return "aborted";

  let soc = untrack(ctx.clampedSocAh);
  for (let i = 0; i < 30 && soc === undefined && !ctx.flags.aborted; i++) {
    await wait(10_000);
    soc = untrack(ctx.clampedSocAh);
  }
  if (soc === undefined) throw new Error("SOC not available — cannot plan");
  if (ctx.flags.aborted) return "aborted";

  const plannedSoc = soc;
  // Outside the schedule lock: a new day's price history (and for "forecast" the weather) may need
  // fetching. Every trigger (daily, opportunistic, guard re-plan) estimates it the same way from the same
  // cached inputs, so a re-plan values the stock the daily plan bought like the daily plan did
  const configBeforeLock = untrack(ctx.config);
  if (plannerInputsChanged(initial, configBeforeLock)) return STALE_INPUTS;
  const expectedSpot = await expectedSpotForPlan(
    { ...configBeforeLock.automatic_trading, ...plannerKnobsFromConfig(configBeforeLock) },
    { nowMs: Date.now(), publishedSlots: prices.slots }
  );
  // The estimate can take the trailing fetch plus the forecast's wait budget (30–120 s): trading switched off
  // meanwhile must not still get this plan's windows written
  if (ctx.flags.aborted) return "aborted";
  return withScheduleLock(ctx, async () => {
    // Re-read inside the lock: another plan/guard may have written config while we awaited above
    const freshCfg = untrack(ctx.config);
    if (plannerInputsChanged(initial, freshCfg)) return STALE_INPUTS;
    const previousCommitment = ctx.state.committed_buy;
    reconcileOwnership(ctx, freshCfg);
    const base = await buildPlannerInput(ctx, freshCfg, prices, plannedSoc, expectedSpot);
    // The lock serializes trader writes. The owner can still edit the schedule via the dashboard
    // while forecasts are being fetched, including deleting the very entry we would lengthen.
    const current = untrack(ctx.config);
    if (ctx.flags.aborted) return "aborted";
    if (plannerInputsChanged(initial, current)) {
      reconcileOwnership(ctx, current);
      await saveAutoTraderState(ctx.state);
      return STALE_INPUTS;
    }
    if (
      trigger === "running-buy" &&
      (!base.runningBuyReplanEnabled || base.runningBuyObservationPending || !hasScheduledCharge(current, base.nowMs))
    ) {
      if (previousCommitment !== ctx.state.committed_buy) await saveAutoTraderState(ctx.state);
      return base.runningBuyObservationPending
        ? "kept existing plan — waiting for a fresh charge limit"
        : "kept existing plan — running buy check no longer applies";
    }
    const running = runningForPlan(ctx, base, keepActiveWindows);
    base.committedBuy = planningCommitment(ctx.state, base, keepActiveWindows);
    const { input, result, keepOwned } = replanAroundRunningWindows(base, running);
    const candidate = {
      input: base,
      owned: ctx.state.owned_entries,
      result,
      keepOwned,
      nowMs: Date.now(),
      buyStepDownStarted: base.runningBuyReplanEnabled && untrack(() => ctx.buyStepDownStarted?.()),
    };
    const gate = gainGateSek === undefined ? undefined : evaluateReplan({ ...candidate, gainGateSek });
    const keepReason = gate ? (gate.apply ? undefined : gate.reason) : runningBuyWriteRisk(candidate);
    const chargeNotes: string[] = [];
    runningBuyNotes(input, result.buys, chargeNotes);
    if (gate && input.committedBuy) {
      const missing = `~${gate.missingKwh.toFixed(1)} kWh were missing at the end of scheduled charging`;
      result.notes.push(missing);
      chargeNotes.push(missing);
    }
    if (keepReason) {
      if (previousCommitment !== ctx.state.committed_buy) await saveAutoTraderState(ctx.state);
      if (input.observedChargeLimit) logLog("Auto trader:", chargeNotes[0]);
      // A denied opportunity can safely wait. A daily plan or reserve intervention is still due.
      return gate ? `kept existing plan — ${keepReason}` : `retry: ${keepReason}`;
    }
    if (gate)
      logLog(`Auto trader: ${trigger} replan beats current windows by ${gate.gainSek.toFixed(2)} SEK — applying`);
    for (const note of chargeNotes) logLog("Auto trader:", note);
    applyPlan(ctx, result.sells, result.buys, keepOwned);
    recordCommitment(ctx.state, base, result, keepActiveWindows);

    ctx.state.last_plan = {
      generated_at: new Date().toISOString(),
      trigger,
      horizon_end: new Date(prices.horizonEndMs).toISOString(),
      projection: result.projection,
      notes: result.notes,
      soc_series: result.socSeries,
      expected_spot: input.expectedSpot,
      windows: [...result.sells, ...result.buys].map(window => ({
        start: new Date(window.startMs).toISOString(),
        end: new Date(window.endMs).toISOString(),
        watts: window.watts,
        kind: window.kind,
        ...(window.hold ? { hold: true } : {}),
        reason: window.reason,
        expected_kwh: Math.round(window.expectedKwh * 10) / 10,
        avg_spot: Math.round(window.avgSpot * 1000) / 1000,
      })),
    };
    captureForecastLog(ctx.state, input, result.sells);
    ctx.state.last_error = undefined;
    await saveAutoTraderState(ctx.state);

    const endEnergyValue =
      result.projection.endEnergyValueSek === undefined
        ? ""
        : `, energy left at plan end worth ${result.projection.endEnergyValueSek} SEK`;
    return `planned ${result.sells.length} sell + ${result.buys.length} buy window(s), est ${result.projection.estimatedRevenueSek} SEK (baseline ${result.projection.baselineRevenueSek})${endEnergyValue}, min SOC ${result.projection.minSocPercent}% @ ${result.projection.minSocAt}`;
  });
}

/** An immutable config write can happen during prices, SOC, the spot outlook, forecasts or the
 * schedule lock. Compare only what those reads and the planner depend on, ignoring e.g. UI edits.
 * Keep the old behavior while the feature stays off. */
export function plannerInputsChanged(before: Config, after: Config) {
  if (before === after) return false;
  const interval = before.automatic_trading.running_buy_replan_interval_minutes;
  if (interval !== after.automatic_trading.running_buy_replan_interval_minutes) return true;
  if (!boundedTradingKnob("running_buy_replan_interval_minutes", interval)) return false;
  return (
    PLANNER_SECTIONS.some(section => !isDeepStrictEqual(before[section], after[section])) ||
    !isDeepStrictEqual(before.soc_calculations.ah_ledger, after.soc_calculations.ah_ledger)
  );
}

const PLANNER_SECTIONS = [
  "automatic_trading",
  "scheduled_power_buying",
  "scheduled_power_selling",
  "feed_from_battery_when_no_solar",
  "grid_off",
  "meter_calibration",
  "elpatron_switching",
  "influxdb",
] as const;

/**
 * runPlan + retry: transient failures (undici connect timeouts while the pi is CPU-pegged,
 * upstream hiccups) reschedule another attempt instead of silently waiting for the next day.
 */
export async function runPlanWithRecovery(ctx: TraderCtx, trigger: string, waitForTomorrow: boolean): Promise<string> {
  clearTimeout(ctx.timers.recovery);
  delete ctx.timers.recovery;
  const result = await runPlan(ctx, { trigger, waitForTomorrow });
  const trading = untrack(ctx.config).automatic_trading;
  const busy =
    result === "plan already in progress" &&
    boundedTradingKnob("running_buy_replan_interval_minutes", trading.running_buy_replan_interval_minutes) > 0;
  const needsRetry = result.startsWith("error:") || result.startsWith("retry:") || busy;
  if (needsRetry && !ctx.flags.aborted) {
    ctx.flags.consecutiveFailures++;
    const maxAttempts = 8;
    if (ctx.flags.consecutiveFailures < maxAttempts) {
      const minutes = Math.max(2, trading.replan_retry_minutes);
      logLog(
        `Auto trader: plan failed (attempt ${ctx.flags.consecutiveFailures}/${maxAttempts}), retrying in ${minutes}m`
      );
      ctx.timers.recovery = setTimeout(() => void runPlanWithRecovery(ctx, trigger, waitForTomorrow), minutes * 60_000);
    } else {
      errorLog(`Auto trader: giving up after ${maxAttempts} failed plan attempts — next try at the daily run`);
      ctx.flags.consecutiveFailures = 0;
    }
  } else if (!needsRetry) {
    ctx.flags.consecutiveFailures = 0;
  }
  return result;
}
