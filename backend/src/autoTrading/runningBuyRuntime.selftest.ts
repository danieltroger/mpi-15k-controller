/** Running-charge clock, write protection and gain gate. Pure, with the real fixed-window projection. */
import { default_config } from "../config/config.ts";
import { generatePlan, projectWithFixedWindows } from "./planner.ts";
import { EMPTY_STATE } from "./autoTraderState.ts";
import type { PlannedWindow, PlannerInput } from "./planner.types.ts";
import { withOwnedWindowsFixed } from "./plannerInputs.ts";
import { baseKnobs, check, finishSelftest, HOUR_MS, mkPrices, testDayStartMs } from "./plannerSelftestFixtures.ts";
import {
  evaluateReplan,
  msUntilRunningBuyCheck,
  planningCommitment,
  recordCommitment,
  runningBuyWriteRisk,
  shouldCheckRunningBuy,
} from "./runningBuyRuntime.ts";
import { SLOT_MS } from "./slotDuration.ts";
import type { AutoTraderState } from "./autoTraderState.types.ts";

const MINUTE = 60_000;
const NOW = testDayStartMs + HOUR_MS + 10 * MINUTE;
const START = testDayStartMs + 45 * MINUTE;
const END = testDayStartMs + 4.5 * HOUR_MS;
const HORIZON = testDayStartMs + 24 * HOUR_MS;
const CHARGE = charge(START, END);
const LONGER = charge(START, END + HOUR_MS);
const HOLD = charge(END, END + HOUR_MS, 100);

testTimer();
testGate();
testManualCharge();
testReserveWhenShortening();
testWriteProtection();
finishSelftest();

function testTimer() {
  check("at 01:09 the next check is 01:10", msUntilRunningBuyCheck(NOW - MINUTE, 15) === MINUTE);
  check(
    "a delayed timer recalculates from the quarter, without drift",
    msUntilRunningBuyCheck(NOW + 1024, 15) === SLOT_MS - 1024
  );
  check(
    "longer intervals also land five minutes before a boundary",
    msUntilRunningBuyCheck(NOW, 20) === SLOT_MS && msUntilRunningBuyCheck(NOW, 60) === 45 * MINUTE
  );
  for (const boundary of ["2027-03-28T00:55Z", "2027-10-31T00:55Z"]) {
    check(
      `DST at ${boundary} leaves the next check one quarter away`,
      msUntilRunningBuyCheck(Date.parse(boundary), 15) === SLOT_MS
    );
  }
  const cfg = structuredClone(default_config);
  cfg.automatic_trading.enabled = true;
  cfg.automatic_trading.hold_enabled = true;
  cfg.scheduled_power_buying.schedule = entries([CHARGE]).buying;
  check("off by default", !shouldCheckRunningBuy(cfg, NOW, false));
  cfg.automatic_trading.running_buy_replan_interval_minutes = 15;
  check(
    "an active charge qualifies without an age check or ownership requirement",
    shouldCheckRunningBuy(cfg, NOW, false)
  );
  check(
    "plan in flight and coincident daily run each take priority",
    !shouldCheckRunningBuy(cfg, NOW, true) && !shouldCheckRunningBuy(cfg, NOW, false, iso(NOW + 100))
  );
  check(
    "only while active, including the start and excluding the end",
    shouldCheckRunningBuy(cfg, START, false) &&
      !shouldCheckRunningBuy(cfg, START - 1, false) &&
      !shouldCheckRunningBuy(cfg, END, false)
  );
  cfg.scheduled_power_buying.schedule = entries([HOLD]).buying;
  check("holds never trigger this timer", !shouldCheckRunningBuy(cfg, END, false));
  cfg.automatic_trading.enabled = false;
  cfg.scheduled_power_buying.schedule = entries([CHARGE]).buying;
  check("disabled trading stays off", !shouldCheckRunningBuy(cfg, NOW, false));
}

function testGate() {
  const replan = candidate([LONGER]);
  const decision = evaluateReplan(replan);
  check(
    "existing energy uses the observed power and ends before the later hold",
    decision.missingKwh > 30 && decision.missingKwh < 36,
    String(decision.missingKwh)
  );
  check("an extension can win by less than one displayed cent", decision.apply && decision.gainSek < 0.01);
  check(
    "adding quarters only after the budget expires needs the full gain",
    !evaluateReplan(candidate([LONGER], 1, [CHARGE], { committedBuy: { targetSocPercent: 95, validUntilMs: END } }))
      .apply
  );
  check(
    "no gain or a loss never qualifies for the reduced gate",
    !evaluateReplan(candidate([LONGER], 0)).apply && !evaluateReplan(candidate([LONGER], -0.01)).apply
  );
  const twoKwh = candidate([LONGER]);
  const projected = projectWithFixedWindows(withOwnedWindowsFixed(twoKwh.input, twoKwh.owned));
  twoKwh.input.committedBuy = {
    targetSocPercent: projected.endOfBuyingSocPercent! + 200_000 / twoKwh.input.capacityWh,
    validUntilMs: HORIZON,
  };
  check("2 kWh qualifies", evaluateReplan(twoKwh).apply);
  twoKwh.input.committedBuy.targetSocPercent -= 0.01;
  check("just under 2 kWh needs the ordinary gain", !evaluateReplan(twoKwh).apply);
  const differentHold = charge(END, END + 2 * HOUR_MS, 100);
  check("reshaping only a hold needs the ordinary gain", !evaluateReplan(candidate([CHARGE, differentHold])).apply);
  const short = charge(START, END - HOUR_MS);
  const later = charge(END + HOUR_MS, END + 2 * HOUR_MS);
  check(
    "stopping early to buy later needs the full gain",
    !evaluateReplan(candidate([short, later], 1.99)).apply && evaluateReplan(candidate([short, later], 2.01)).apply
  );
  check(
    "removing a future buy disqualifies even a longer running charge",
    !evaluateReplan(candidate([LONGER], 1, [CHARGE, later])).apply
  );
  check(
    "a separate block after a fixed user charge can earn the reduced gate",
    evaluateReplan(candidate([later], 1, [], { fixedBuys: [CHARGE] })).apply
  );
  check(
    "a stale or absent target cannot earn the reduced gate",
    !evaluateReplan(candidate([LONGER], 1, [CHARGE], { committedBuy: undefined })).apply &&
      !evaluateReplan(candidate([LONGER], 1, [CHARGE], { committedBuy: { targetSocPercent: 95, validUntilMs: NOW } }))
        .apply
  );
  const off = candidate([LONGER], 1, [CHARGE], { runningBuyReplanEnabled: false });
  check("off means no discount even if a target was persisted", !evaluateReplan(off).apply);
  const losing = candidate([charge(START, END + 6 * HOUR_MS)], -1);
  check(
    "reaching beyond the four-hour power forecast is never a reason to buy at a loss",
    !evaluateReplan(losing).apply
  );
}

/** A quarter alone cannot support the house through the horizon. Without future energy
 * credit, avoiding the rest of the charge looks like a saving even at flat prices. */
function testReserveWhenShortening() {
  const active = charge(START, testDayStartMs + 3 * HOUR_MS + 15 * MINUTE, 15000);
  const cut = charge(START, testDayStartMs + HOUR_MS + SLOT_MS, 15000);
  const replacement = candidate([cut], 0, [active], {
    prices: mkPrices(13, () => 0.55),
    socPercent: 22,
    knobs: { ...baseKnobs, max_buy_power_watts: 15000, baseline_feed_watts: 0 },
    committedBuy: { targetSocPercent: 50, validUntilMs: HORIZON },
  });
  const { input, owned, result } = replacement;
  const original = projectWithFixedWindows(withOwnedWindowsFixed(input, owned));
  const proposed = projectWithFixedWindows({ ...input, fixedBuys: result.buys, fixedSells: result.sells });
  result.totalValueSek = proposed.totalValueSek!;
  const gate = evaluateReplan(replacement);
  check(
    "fixture: stopping early saves money by spending the protected reserve",
    original.violationWh === 0 && proposed.violationWh > 1000 && gate.gainSek > 2,
    JSON.stringify({ original: original.violationWh, proposed: proposed.violationWh, gain: gate.gainSek })
  );
  check(
    "a cheaper replan may not shorten a running charge at the expense of the reserve",
    !gate.apply && gate.reason.includes("reserve") && !!runningBuyWriteRisk(replacement),
    gate.reason
  );
  // The same import schedule split between a user and the planner is equally important.
  const manual = candidate([], gate.gainSek, [charge(cut.endMs, active.endMs, active.watts)], {
    ...input,
    fixedBuys: [cut],
    committedBuy: undefined,
  });
  const afterManual = evaluateReplan(manual);
  check(
    "a replan during a manual charge cannot drop a later buy that protects reserve",
    !afterManual.apply && afterManual.reason.includes("reserve"),
    afterManual.reason
  );
}

function testManualCharge() {
  const manual = charge(START, END, 15000);
  const { input } = candidate([], 0, [], {
    fixedBuys: [manual],
    houseLoadWattsAt: () => 0,
    socPercent: 50,
    committedBuy: undefined,
    observedChargeLimit: undefined,
    knobs: { ...baseKnobs, baseline_feed_watts: 0, max_sell_power_watts: 0 },
  });
  const state = structuredClone(EMPTY_STATE);
  const result = generatePlan(input);
  recordCommitment(state, input, result, false);
  const shortened = { ...input, fixedBuys: [{ ...manual, endMs: testDayStartMs + HOUR_MS + SLOT_MS }] };
  check(
    "a manual charge cannot create an allowance that restores a later user cut",
    result.buys.length === 0 &&
      result.endOfBuyingSocPercent! > input.socPercent &&
      state.committed_buy === null &&
      !planningCommitment(state, shortened, true)
  );
  state.committed_buy = { targetSocPercent: 95, validUntilMs: HORIZON };
  check(
    "a user charge alone cannot keep an earlier charge allowance alive",
    !planningCommitment(state, shortened, true)
  );
}

function testWriteProtection() {
  const hold = candidate([charge(testDayStartMs + HOUR_MS, END, 100)], 10, []);
  check(
    "a newly planned hold can't cancel an in-progress release at write time",
    evaluateReplan(hold).apply && !evaluateReplan({ ...hold, buyStepDownStarted: true }).apply
  );
  check(
    "a running buy cannot be re-keyed or have its power changed",
    !evaluateReplan(candidate([charge(START + SLOT_MS, END)], 10)).apply &&
      !evaluateReplan(candidate([charge(START, END, 5000)], 10)).apply
  );
  const near = charge(START, NOW + 5 * MINUTE);
  const adjacent = candidate([charge(near.endMs, END)], 10, [], { fixedBuys: [near] });
  check(
    "a follow-on charge is refused if the manual window entered its last two minutes during planning",
    evaluateReplan(adjacent).apply && !evaluateReplan({ ...adjacent, nowMs: near.endMs - MINUTE }).apply
  );
  const aboutToEnd = candidate([LONGER], 10, [near]);
  check(
    "a late write cannot extend the running window in its last two minutes",
    !evaluateReplan({ ...aboutToEnd, nowMs: near.endMs - 2 * MINUTE }).apply
  );
  check(
    "a late write cannot create an end less than two minutes away",
    !evaluateReplan({ ...candidate([near], 10), nowMs: near.endMs - MINUTE }).apply
  );
  check(
    "crossing a quarter or starting the step-down while planning cancels a stale write",
    !evaluateReplan({ ...aboutToEnd, nowMs: near.endMs }).apply &&
      !evaluateReplan({ ...aboutToEnd, buyStepDownStarted: true }).apply
  );
  check(
    "a taper vetoes lengthening even if the price looks good",
    !evaluateReplan(candidate([LONGER], 10, [CHARGE], { buyTapering: true })).apply
  );
}

/** Vary the candidate's unrounded gain independently of the shape, to exercise both sides of each gate. */
function candidate(buys: PlannedWindow[], gain = 0.001, previous = [CHARGE, HOLD], extra: Partial<PlannerInput> = {}) {
  const input: PlannerInput = {
    nowMs: NOW,
    prices: mkPrices(24, () => 1),
    socPercent: 20,
    capacityWh: 60_000,
    houseLoadWattsAt: () => 500,
    solarWattsAt: () => 0,
    parasiticWatts: 0,
    knobs: { ...baseKnobs, hold_enabled: true },
    constraintTailHours: 0,
    fixedSells: [],
    fixedBuys: [],
    buyVetoWindows: [],
    sellVetoWindows: [],
    runningBuyReplanEnabled: true,
    observedChargeLimit: { watts: 3400, untilMs: NOW + 4 * HOUR_MS },
    committedBuy: { targetSocPercent: 95, validUntilMs: HORIZON },
    ...extra,
  };
  const owned = entries(previous);
  const existing = projectWithFixedWindows(withOwnedWindowsFixed(input, owned));
  const result = {
    sells: [],
    buys,
    notes: [],
    socSeries: [],
    totalValueSek: (existing.totalValueSek ?? existing.revenueSek + existing.endEnergyValueSek) + gain,
    projection: {
      ...existing,
      startSocPercent: 20,
      plannedSellKwh: 0,
      autoExportKwh: 0,
      plannedBuyKwh: 0,
      estimatedRevenueSek: existing.revenueSek,
      baselineRevenueSek: 0,
    },
  };
  return { input, owned, result, keepOwned: entries([]), gainGateSek: 2, nowMs: NOW };
}

function entries(windows: PlannedWindow[]): AutoTraderState["owned_entries"] {
  const buying = Object.fromEntries(
    windows.map(window => [iso(window.startMs), { end_time: iso(window.endMs), charging_power: window.watts }])
  );
  return { selling: {}, buying };
}

function charge(startMs: number, endMs: number, watts = 10000): PlannedWindow {
  return {
    startMs,
    endMs,
    watts,
    kind: "buy",
    reason: "test window",
    expectedKwh: 0,
    avgSpot: 1,
    ...(watts === 100 ? { hold: true } : {}),
  };
}

function iso(ms: number) {
  return new Date(ms).toISOString();
}
