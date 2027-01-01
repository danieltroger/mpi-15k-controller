/**
 * One planning run end to end — wait for prices and SOC, re-plan under the schedule lock, optionally gate
 * the result on its revenue gain, write it to the schedules and record it in the trader state — plus the
 * retrying wrapper the daily and startup runs go through.
 */

import { isDeepStrictEqual } from "node:util";
import { untrack } from "solid-js";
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
import { plannerKnobsFromConfig } from "./plannerKnobs.ts";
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

export async function runPlan(ctx: TraderCtx, options: RunPlanOptions): Promise<string> {
  const { trigger, waitForTomorrow, gainGateSek, keepActiveWindows = false } = options;
  if (ctx.flags.planInFlight) return "plan already in progress";
  ctx.flags.planInFlight = true;
  try {
    await ensureStateLoaded(ctx);
    const tradingConfig = untrack(ctx.config).automatic_trading;

    let prices = options.prices ?? (await fetchPrices(tradingConfig.price_area, trigger === "daily"));
    if (waitForTomorrow && !prices.coversTomorrow) {
      const retryMinutes = Math.max(2, tradingConfig.replan_retry_minutes);
      for (let attempt = 1; attempt <= 16 && !ctx.flags.aborted; attempt++) {
        logLog(`Auto trader: tomorrow's prices not published yet, retry ${attempt}/16 in ${retryMinutes}m`);
        await wait(retryMinutes * 60_000);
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
    const expectedSpot = await expectedSpotForPlan(
      { ...configBeforeLock.automatic_trading, ...plannerKnobsFromConfig(configBeforeLock) },
      { nowMs: Date.now(), publishedSlots: prices.slots }
    );
    // The estimate can take the trailing fetch plus the forecast's wait budget (30–120 s): trading switched off
    // meanwhile must not still get this plan's windows written
    if (ctx.flags.aborted) return "aborted";
    const summary = await withScheduleLock(ctx, async () => {
      // Re-read inside the lock: another plan/guard may have written config while we awaited above
      const freshCfg = untrack(ctx.config);
      const previousCommitment = ctx.state.committed_buy;
      reconcileOwnership(ctx, freshCfg);
      const base = await buildPlannerInput(ctx, freshCfg, prices, plannedSoc, expectedSpot);
      // The lock serializes trader writes. The owner can still edit the schedule via the dashboard
      // while forecasts are being fetched, including deleting the very entry we would lengthen.
      const current = untrack(ctx.config);
      if (ctx.flags.aborted) return "aborted";
      const changedWhileWaiting =
        current.automatic_trading.running_buy_replan_interval_minutes !==
          freshCfg.automatic_trading.running_buy_replan_interval_minutes ||
        (base.runningBuyReplanEnabled &&
          (!isDeepStrictEqual(current.scheduled_power_buying.schedule, freshCfg.scheduled_power_buying.schedule) ||
            !isDeepStrictEqual(current.scheduled_power_selling.schedule, freshCfg.scheduled_power_selling.schedule)));
      if (changedWhileWaiting) {
        reconcileOwnership(ctx, current);
        await saveAutoTraderState(ctx.state);
        return "kept existing plan — settings or schedule changed while planning";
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
      base.committedBuy = planningCommitment(ctx.state, freshCfg, base, keepActiveWindows);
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
        return `kept existing plan — ${keepReason}`;
      }
      if (gate)
        logLog(`Auto trader: ${trigger} replan beats current windows by ${gate.gainSek.toFixed(2)} SEK — applying`);
      for (const note of chargeNotes) logLog("Auto trader:", note);
      applyPlan(ctx, result.sells, result.buys, keepOwned);
      recordCommitment(ctx.state, input, result, keepActiveWindows);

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
    logLog("Auto trader:", summary);
    if (!summary.startsWith("kept existing plan")) {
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

/**
 * runPlan + retry: transient failures (undici connect timeouts while the pi is CPU-pegged,
 * upstream hiccups) reschedule another attempt instead of silently waiting for the next day.
 */
export async function runPlanWithRecovery(ctx: TraderCtx, trigger: string, waitForTomorrow: boolean): Promise<string> {
  clearTimeout(ctx.timers.recovery);
  const result = await runPlan(ctx, { trigger, waitForTomorrow });
  if (result.startsWith("error:") && !ctx.flags.aborted) {
    ctx.flags.consecutiveFailures++;
    const maxAttempts = 8;
    if (ctx.flags.consecutiveFailures < maxAttempts) {
      const minutes = Math.max(2, untrack(ctx.config).automatic_trading.replan_retry_minutes);
      logLog(
        `Auto trader: plan failed (attempt ${ctx.flags.consecutiveFailures}/${maxAttempts}), retrying in ${minutes}m`
      );
      ctx.timers.recovery = setTimeout(() => void runPlanWithRecovery(ctx, trigger, waitForTomorrow), minutes * 60_000);
    } else {
      errorLog(`Auto trader: giving up after ${maxAttempts} failed plan attempts — next try at the daily run`);
      ctx.flags.consecutiveFailures = 0;
    }
  } else if (!result.startsWith("error:")) {
    ctx.flags.consecutiveFailures = 0;
  }
  return result;
}
