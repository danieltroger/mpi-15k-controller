/**
 * Decisions made on the written schedule, outside the planner. Compare both schedules under one
 * observation, then check the clock and inverter again at the write: fetching forecasts can take
 * a large fraction of a quarter. All timestamps are UTC, including on a clock-change night.
 */
import type { Config } from "../config/config.types.ts";
import { type AutoTraderState, vetoCoversCharge } from "./autoTraderState.ts";
import { projectWithFixedWindows } from "./planner.ts";
import type { PlannerInput, PlanResult } from "./planner.types.ts";
import { withOwnedWindowsFixed } from "./plannerInputs.ts";
import { isHoldWindow } from "./plannerKnobBounds.ts";
import { boundedTradingKnob } from "./plannerKnobs.ts";
import { committedBuyForPlan, PROTECT_END_MS } from "./runningBuy.ts";
import { SLOT_MS } from "./slotDuration.ts";

type OwnedEntries = AutoTraderState["owned_entries"];
type Projection = ReturnType<typeof projectWithFixedWindows>;
type Comparison = { existing: Projection; proposed: Projection };

type Replan = {
  /** Before replanAroundRunningWindows: fixed windows are the user's alone. */
  input: PlannerInput;
  owned: OwnedEntries;
  result: PlanResult;
  keepOwned: OwnedEntries;
  nowMs: number;
  buyStepDownStarted?: boolean;
};

// A smaller discrepancy can be SOC rounding and charging jitter. Only the missing *energy* earns
// the lower gate, not a plan that simply reshuffles the remaining holds or drops a charging block.
const MISSING_KWH_FOR_LOWER_GATE = 2;

export function evaluateReplan(replan: Replan & { gainGateSek: number }) {
  const { input, owned, result, gainGateSek } = replan;
  const existing = projectWithFixedWindows(withOwnedWindowsFixed(input, owned));
  const projection = result.projection;
  const gainSek =
    (result.totalValueSek ?? projection.estimatedRevenueSek + (projection.endEnergyValueSek ?? 0)) -
    (existing.totalValueSek ?? existing.revenueSek + existing.endEnergyValueSek);
  const commitment = input.runningBuyReplanEnabled ? input.committedBuy : undefined;
  const missingKwh =
    commitment && commitment.validUntilMs > replan.nowMs && existing.endOfBuyingSocPercent !== undefined
      ? Math.max(0, ((commitment.targetSocPercent - existing.endOfBuyingSocPercent) * input.capacityWh) / 100_000)
      : 0;
  const values = { gainSek, missingKwh };
  const comparison = input.runningBuyReplanEnabled ? { existing, proposed: projectReplacement(replan) } : undefined;
  const unsafe = runningBuyWriteRisk(replan, comparison);
  if (unsafe) return { ...values, apply: false, reason: unsafe };
  // A new block past the original horizon or one limited to zero cannot replace any missing energy.
  const recoversEnergy =
    comparison && (comparison.proposed.boughtBeforeExpiryWh ?? 0) > (existing.boughtBeforeExpiryWh ?? 0);
  const needsPositiveGain =
    input.runningBuyReplanEnabled &&
    (gainGateSek <= 0 || (recoversEnergy && missingKwh >= MISSING_KWH_FOR_LOWER_GATE && onlyAddsCharging(replan)));
  const apply = needsPositiveGain ? gainSek > 0 : gainSek >= gainGateSek;
  const threshold = needsPositiveGain ? "a positive gain" : `at least ${gainGateSek} SEK`;
  return { ...values, apply, reason: `replacement would gain ${gainSek.toFixed(2)} SEK (needs ${threshold})` };
}

/**
 * The planner protected the original key, requested power, and current quarter. Enforce those
 * invariants at the write too, even on a manual, daily or reserve plan with no revenue gate.
 */
export function runningBuyWriteRisk(replan: Replan, comparison?: Comparison): string | undefined {
  const { input, nowMs, buyStepDownStarted } = replan;
  if (!input.runningBuyReplanEnabled) return;
  if (Math.floor(nowMs / SLOT_MS) !== Math.floor(input.nowMs / SLOT_MS))
    return "the price quarter changed while planning";
  const next = replacementBuys(replan);
  const steppingDown = buyStepDownStarted || input.runningBuyStepDownStarted;
  let protectedUntilMs = nowMs;
  // A separate schedule key can also extend a charge. Recheck the time here because
  // planning may have started before the two-minute cutoff.
  for (const fixed of input.fixedBuys) {
    if (fixed.startMs > nowMs || fixed.endMs <= input.nowMs || !charging(fixed.watts, input.knobs.hold_enabled))
      continue;
    protectedUntilMs = Math.max(protectedUntilMs, fixed.endMs);
    if (!steppingDown && fixed.endMs - nowMs > PROTECT_END_MS) continue;
    const alreadyScheduled = replan.owned.buying[new Date(fixed.endMs).toISOString()];
    if (
      replan.result.buys.some(
        window => !window.hold && window.startMs === fixed.endMs && alreadyScheduled?.charging_power !== window.watts
      )
    )
      return "a manual charge is about to end";
  }
  for (const [key, entry] of Object.entries(replan.owned.buying)) {
    const oldEnd = Date.parse(entry.end_time);
    if (Date.parse(key) > nowMs || oldEnd <= input.nowMs || !charging(entry.charging_power, input.knobs.hold_enabled))
      continue;
    protectedUntilMs = Math.max(protectedUntilMs, oldEnd);
    const proposed = next[key];
    if (!proposed || proposed.charging_power !== entry.charging_power)
      return "a running charge would lose its start key or power";
    const newEnd = Date.parse(proposed.end_time);
    if (newEnd === oldEnd) continue;
    if (steppingDown) return "the inverter is stepping down";
    if (input.runningBuyObservationPending) return "waiting for a fresh charge limit";
    if (Math.min(oldEnd, newEnd) - nowMs <= PROTECT_END_MS) return "a buy end is within two minutes";
    if (newEnd > oldEnd && input.buyTapering) return "the battery is tapering";
  }
  if (protectedUntilMs > nowMs && worsensReserve(replan, protectedUntilMs, comparison)) {
    return "changing the schedule during a charge would worsen the projected reserve shortfall";
  }
  if (steppingDown) {
    for (const window of replan.result.buys) {
      if (window.startMs > nowMs || window.endMs <= nowMs) continue;
      const current = replan.owned.buying[new Date(window.startMs).toISOString()];
      if (!current || Date.parse(current.end_time) <= nowMs || current.charging_power !== window.watts) {
        return "the inverter is stepping down";
      }
    }
  }
}

/**
 * Allocation fixes only the current quarter, so even its no-trade baseline may already
 * breach the reserve. Check cuts and later sells against the full schedule being replaced.
 * The ordinary reserve guard only intervenes on sells. Use the planner's 1 Wh·slot tolerance.
 */
function worsensReserve(replan: Replan, protectedUntilMs: number, comparison?: Comparison) {
  const previous = comparison?.existing ?? projectWithFixedWindows(withOwnedWindowsFixed(replan.input, replan.owned));
  const proposed = comparison?.proposed ?? projectReplacement(replan);
  if (proposed.violationWh > previous.violationWh + 1) return true;
  // Both projections use exactly the same price slots. A later cheap refill can improve the
  // total while the battery runs out during the original window under a large house load.
  return (
    proposed.reserveBySlot?.some(
      ({ startMs, shortfallWh }, index) =>
        startMs < protectedUntilMs && shortfallWh > (previous.reserveBySlot?.[index].shortfallWh ?? 0) + 1
    ) ?? false
  );
}

function projectReplacement({ input, result, keepOwned }: Replan) {
  const kept = withOwnedWindowsFixed(input, keepOwned);
  return projectWithFixedWindows({
    ...kept,
    fixedBuys: [...kept.fixedBuys, ...result.buys],
    fixedSells: [...kept.fixedSells, ...result.sells],
  });
}

/** A move, a power change or a buy replaced by a hold loses the discount even if another buy grew. */
function onlyAddsCharging(replan: Replan) {
  const { input, owned } = replan;
  const next = replacementBuys(replan);
  let extended = false;
  for (const [key, entry] of Object.entries(owned.buying)) {
    if (Date.parse(entry.end_time) <= input.nowMs || !charging(entry.charging_power, input.knobs.hold_enabled))
      continue;
    const proposed = next[key];
    if (
      !proposed ||
      proposed.charging_power !== entry.charging_power ||
      Date.parse(proposed.end_time) < Date.parse(entry.end_time)
    )
      return false;
    if (Date.parse(proposed.end_time) > Date.parse(entry.end_time)) extended = true;
    delete next[key];
  }
  return (
    extended ||
    Object.values(next).some(
      entry => Date.parse(entry.end_time) > input.nowMs && charging(entry.charging_power, input.knobs.hold_enabled)
    )
  );
}

function replacementBuys({ result, keepOwned }: Replan) {
  const next = { ...keepOwned.buying };
  for (const window of result.buys) {
    next[new Date(window.startMs).toISOString()] = {
      charging_power: window.watts,
      end_time: new Date(window.endMs).toISOString(),
    };
  }
  return next;
}

function charging(watts: number, holdEnabled: boolean) {
  return watts > 0 && !isHoldWindow(watts, holdEnabled);
}

/** User charges count too: the planner can add its own block after a fixed one. */
export function hasScheduledCharge(cfg: Config, nowMs: number) {
  return Object.entries(cfg.scheduled_power_buying.schedule).some(
    ([key, entry]) =>
      Date.parse(key) <= nowMs &&
      Date.parse(entry.end_time) > nowMs &&
      charging(Number(entry.charging_power), cfg.automatic_trading.hold_enabled === true)
  );
}

/** Five minutes before a slot ends. Round the interval up to whole quarters and re-align every tick. */
export function msUntilRunningBuyCheck(nowMs: number, intervalMinutes: number) {
  const intervalMs = Math.ceil(intervalMinutes / 15) * SLOT_MS;
  return intervalMs - ((nowMs + 5 * 60_000) % intervalMs);
}

/** The daily planner commonly starts at 13:10, exactly on this timer. Let it have the lock first. */
export function shouldCheckRunningBuy(cfg: Config, nowMs: number, planInFlight: boolean, nextDailyRunAt?: string) {
  return (
    !planInFlight &&
    cfg.automatic_trading.enabled &&
    boundedTradingKnob(
      "running_buy_replan_interval_minutes",
      cfg.automatic_trading.running_buy_replan_interval_minutes
    ) > 0 &&
    !(nextDailyRunAt && Math.abs(Date.parse(nextDailyRunAt) - nowMs) < 60_000) &&
    hasScheduledCharge(cfg, nowMs)
  );
}

/**
 * A fresh plan gets a fresh budget. Re-plans use the original level and expiry, never their own
 * newly reduced forecast, and only while a charge remains. Otherwise ordinary discharge after a
 * successful buy would keep qualifying for top-ups all the way to the end of the price horizon.
 */
export function planningCommitment(state: AutoTraderState, input: PlannerInput, replan: boolean) {
  const target = state.committed_buy;
  if (
    replan &&
    input.runningBuyReplanEnabled &&
    target &&
    target.validUntilMs > input.nowMs &&
    remainingOwnedCharge(state, input)
  )
    return target;
}

function remainingOwnedCharge(state: AutoTraderState, input: PlannerInput) {
  return Object.values(state.owned_entries.buying).some(
    entry => Date.parse(entry.end_time) > input.nowMs && charging(entry.charging_power, input.knobs.hold_enabled)
  );
}

export function recordCommitment(state: AutoTraderState, input: PlannerInput, result: PlanResult, replan: boolean) {
  if (!input.runningBuyReplanEnabled) {
    // When enabled again, seed from the plan actually on the schedule.
    delete state.committed_buy;
    return;
  }
  // A re-plan just after an edit or a veto must not seed from the user's replacement window.
  if (replan && state.committed_buy === null) return;
  if (!remainingOwnedCharge(state, input) || vetoCoversCharge(state, input.knobs.hold_enabled)) {
    state.committed_buy = null;
    return;
  }
  // A fixed user charge contributes to the projected SOC. Never turn it into a new allowance
  // that would buy back a manual window the user subsequently shortens or removes.
  const includesUserCharge = input.fixedBuys.some(
    window => window.endMs > input.nowMs && charging(window.watts, input.knobs.hold_enabled)
  );
  state.committed_buy = input.committedBuy ?? (includesUserCharge ? null : committedBuyForPlan(input, result) ?? null);
}
