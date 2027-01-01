/**
 * Isolate the running charge economics with no load, PV or shortfall. 0.55 SEK spot saves
 * enough to continue a budgeted charge, but not enough to stock up for after the horizon.
 */
import { isDeepStrictEqual } from "node:util";
import { generatePlan, projectWithFixedWindows, SLOT_MS } from "./planner.ts";
import {
  baseKnobs,
  check,
  finishSelftest,
  HOUR_MS,
  mkPrices,
  testDayStartMs,
  withTerminalValue,
} from "./plannerSelftestFixtures.ts";
import { replanAroundRunningWindows } from "./replanAroundRunningWindows.ts";
import { committedBuyForPlan } from "./runningBuy.ts";
import type { PlannerInput } from "./planner.types.ts";

const START = testDayStartMs - HOUR_MS;
const KEY = new Date(START).toISOString();
const NOW = testDayStartMs + 10 * 60_000;
const QUARTER_END = testDayStartMs + SLOT_MS;
const SETPOINT = 15000;
const CAPACITY_WH = 60000;
const HORIZON = testDayStartMs + 12 * HOUR_MS;

run();

function run() {
  const normal = night();
  const cheapHold = {
    ...normal,
    houseLoadWattsAt: () => 1200,
    committedBuy: undefined,
    prices: mkPrices(12, hour => (hour < 2 ? 0.4 : 1.55)),
    knobs: { ...normal.knobs, hold_enabled: true, hold_margin_sek_per_kwh: 0.1 },
  };
  check(
    "an immediate hold must wait for the inverter to finish stepping down",
    generatePlan(cheapHold).buys.some(window => window.hold && window.startMs <= NOW) &&
      generatePlan({ ...cheapHold, runningBuyStepDownStarted: true }).buys.every(window => window.startMs > NOW)
  );
  const existingEnd = QUARTER_END + 3 * SLOT_MS;
  const original = activeUntil(existingEnd);
  const paid = replanAroundRunningWindows(normal, original);
  const written = paid.result.buys[0];
  check(
    "a charge with no shortfall survives under its original key and power",
    paid.result.buys.length === 1 &&
      written?.startMs === START &&
      written.watts === SETPOINT &&
      written.endMs === existingEnd &&
      !paid.keepOwned.buying[KEY] &&
      !!paid.result.runningBuyReshaped
  );
  const value = projectWithFixedWindows({ ...normal, fixedBuys: paid.result.buys });
  check(
    "the gain comparison replays exactly what is written",
    value.totalValueSek === paid.result.totalValueSek &&
      value.endOfBuyingSocPercent === paid.result.endOfBuyingSocPercent
  );
  const target = committedBuyForPlan(normal, paid.result);
  check(
    "the last charge sets an unrounded target through the priced horizon only",
    target?.validUntilMs === HORIZON && Math.abs(target.targetSocPercent - normal.committedBuy!.targetSocPercent) < 1e-8
  );

  const noBudget = replanAroundRunningWindows({ ...normal, committedBuy: undefined }, original);
  const expired = replanAroundRunningWindows(
    {
      ...normal,
      committedBuy: { targetSocPercent: 95, validUntilMs: NOW },
    },
    original
  );
  const costly = replanAroundRunningWindows({ ...normal, prices: mkPrices(12, () => 2.5) }, original);
  for (const [label, plan] of [
    ["no commitment", noBudget],
    ["expired", expired],
    ["too expensive", costly],
  ] as const) {
    check(
      `${label}: no forced purchase at the cheaper margin`,
      plan.result.buys.length === 1 &&
        plan.result.buys[0].startMs === START &&
        plan.result.buys[0].endMs === QUARTER_END
    );
  }
  const tiny = night(0.1);
  tiny.knobs.min_window_minutes = 75;
  const roundedUp = replanAroundRunningWindows(tiny, activeUntil(QUARTER_END));
  check(
    "the last fraction rounds up to just one quarter, even with a 75-minute minimum",
    roundedUp.result.buys.length === 1 && roundedUp.result.buys[0].endMs === QUARTER_END + SLOT_MS
  );

  const slow = night(31, 3400);
  const reduced = replanAroundRunningWindows(slow, original);
  check(
    "a reduced-power fill can outlast the full-power maximum and end on an odd quarter",
    reduced.result.buys.length === 1 &&
      reduced.result.buys[0].endMs === QUARTER_END + 31 * SLOT_MS &&
      Math.abs(reduced.result.buys[0].expectedKwh - 3.4 * (31 / 4 + 5 / 60)) < 1e-8
  );
  check(
    "the notes explain the limit and the new end",
    reduced.result.notes.some(note => note.includes("3400 W") && note.includes(new Date(HORIZON).toISOString())) &&
      reduced.result.notes.some(
        note => note.includes("lengthened") && note.includes(new Date(existingEnd).toISOString())
      )
  );
  // The stock pass buys just one block. Unlike committed quarters it cannot chain
  // searches to hide a block length still capped at the nominal 15 kW fill time.
  const slowStock = generatePlan({
    ...slow,
    committedBuy: undefined,
    prices: mkPrices(12, hour => (hour < 10 ? -0.5 : 1.55)),
  });
  check(
    "one stock block can fill at 3.4 kW for longer than the 15 kW maximum",
    slowStock.buys.length === 1 &&
      slowStock.buys[0].reason.includes("stocking up") &&
      slowStock.buys[0].expectedKwh > 28,
    JSON.stringify(slowStock.buys)
  );

  for (const [label, change] of [
    ["the last two minutes", { nowMs: QUARTER_END - 2 * 60_000 }],
    ["step-down", { runningBuyStepDownStarted: true }],
    ["missing or stale observations", { runningBuyObservationPending: true }],
    ["a changed setpoint", { knobs: { ...normal.knobs, max_buy_power_watts: 10000 } }],
    ["missing current price", { prices: normal.prices.slice(1) }],
  ] as const) {
    const active = activeUntil(QUARTER_END);
    const protectedPlan = replanAroundRunningWindows({ ...normal, ...change }, active);
    check(
      `${label}: no rewrite or new key at the old end`,
      protectedPlan.keepOwned === active && protectedPlan.result.buys.every(window => window.startMs > QUARTER_END)
    );
  }
  const ending = activeUntil(QUARTER_END);
  const saturated = replanAroundRunningWindows(
    {
      ...normal,
      observedChargeLimit: { watts: 0, untilMs: NOW + 4 * HOUR_MS },
    },
    original
  );
  check(
    "no spare phase capacity leaves the original buy in place without crediting its energy",
    saturated.keepOwned === original &&
      saturated.result.buys.every(window => window.startMs > existingEnd) &&
      saturated.result.socSeries[0].socPercent === normal.socPercent
  );
  const gap = replanAroundRunningWindows(
    { ...normal, prices: normal.prices.filter((_, index) => index !== 2) },
    original
  );
  check("a gap in the prices of an active charge keeps the original entry", gap.keepOwned === original);
  for (const [label, change] of [
    ["full", { socPercent: 100 }],
    ["taper", { socPercent: 90, buyTapering: true }],
  ] as const) {
    const protectedPlan = replanAroundRunningWindows(
      {
        ...normal,
        ...change,
        committedBuy: { targetSocPercent: 100, validUntilMs: HORIZON },
      },
      ending
    );
    check(`${label}: no charge extension`, protectedPlan.result.buys[0]?.endMs === QUARTER_END);
  }
  const taper = {
    ...night(3, 3400),
    socPercent: 90,
    buyTapering: true,
    committedBuy: { targetSocPercent: 100, validUntilMs: HORIZON },
    prices: mkPrices(12, hour => (hour < 2 ? 0.3 : 1.55)),
  };
  const unguarded = replanAroundRunningWindows({ ...taper, buyTapering: false }, ending);
  const guarded = replanAroundRunningWindows(taper, ending);
  check(
    "taper: a new key after a pause cannot bypass the protected end without discharge",
    unguarded.result.buys.some(window => window.endMs > QUARTER_END) &&
      guarded.result.buys.length === 1 &&
      guarded.result.buys[0].endMs === QUARTER_END
  );
  const userCharge = { startMs: START, endMs: QUARTER_END, watts: SETPOINT };
  const manual = {
    ...normal,
    fixedBuys: [userCharge],
    committedBuy: undefined,
    prices: mkPrices(12, hour => (hour < 2 ? 0.1 : 1.55)),
  };
  const early = generatePlan(manual);
  const late = generatePlan({ ...manual, nowMs: QUARTER_END - 1000 });
  check(
    "a follow-on charge after a user window must be scheduled before the cutoff",
    early.buys.some(window => window.startMs === QUARTER_END && !window.hold) &&
      late.buys.every(window => window.startMs !== QUARTER_END || window.hold)
  );
  const afterUser = generatePlan({ ...taper, fixedBuys: [userCharge] });
  check("a taper on a user's charge blocks a second key as well", afterUser.buys.length === 0);
  const greedy = {
    ...taper,
    expectedSpot: undefined,
    fixedBuys: [{ ...userCharge, endMs: QUARTER_END + SLOT_MS }],
    prices: mkPrices(2, () => -2.5),
  };
  check(
    "taper also blocks the greedy pass without a terminal value",
    generatePlan({ ...greedy, buyTapering: false }).buys.length > 0 && !generatePlan(greedy).buys.length
  );
  const stock = { ...taper, committedBuy: undefined, prices: mkPrices(12, hour => (hour < 2 ? -0.5 : 1.55)) };
  const arbitrage = {
    ...taper,
    expectedSpot: undefined,
    committedBuy: undefined,
    prices: mkPrices(4, hour => (hour === 3.75 ? 7 : 0.3)),
    knobs: {
      ...taper.knobs,
      allow_arbitrage_buying: true,
      planner_soc_floor_percent: 90,
      planner_soc_floor_sunny_percent: 90,
    },
  };
  for (const [label, candidate] of [
    ["stock", stock],
    ["arbitrage", arbitrage],
  ] as const) {
    const control = replanAroundRunningWindows({ ...candidate, buyTapering: false }, ending).result;
    const blocked = replanAroundRunningWindows(candidate, ending).result;
    check(
      `taper blocks ${label} buys before discharge`,
      control.buys.some(window => window.endMs > QUARTER_END) &&
        blocked.buys.length === 1 &&
        blocked.buys[0].endMs === QUARTER_END,
      JSON.stringify(control.buys)
    );
  }
  const full = replanAroundRunningWindows({ ...stock, socPercent: 100, buyTapering: false }, ending).result;
  check(
    "no adjacent or delayed restart on a full battery",
    full.buys.length === 1 && full.buys[0].endMs === QUARTER_END
  );
  const nextCheap = testDayStartMs + 2 * HOUR_MS;
  const discharged = replanAroundRunningWindows(
    {
      ...taper,
      prices: mkPrices(12, hour => (hour >= 2 && hour < 4 ? 0.3 : 1.55)),
      houseLoadWattsAt: ms => (ms < nextCheap ? 4000 : 0),
    },
    ending
  );
  check(
    "a later independent charge is still possible after the house has drained the battery",
    discharged.result.buys.some(window => !window.hold && window.startMs >= nextCheap)
  );
  const vetoed = replanAroundRunningWindows(
    {
      ...normal,
      buyVetoWindows: [{ startMs: QUARTER_END + SLOT_MS, endMs: HORIZON }],
    },
    original
  );
  check(
    "the continuation cannot cross a veto",
    vetoed.result.buys.length === 1 && vetoed.result.buys[0].endMs === QUARTER_END + SLOT_MS
  );

  const user = { startMs: START, endMs: QUARTER_END, watts: SETPOINT };
  const fixed = generatePlan({ ...normal, fixedBuys: [user] });
  check(
    "a user buy is immutable, but our own block can follow",
    fixed.buys.length === 1 && fixed.buys[0].startMs >= user.endMs && user.endMs === QUARTER_END
  );
  const disabled = replanAroundRunningWindows({ ...slow, runningBuyReplanEnabled: false }, original);
  const legacy = generatePlan({
    ...normal,
    runningBuyReplanEnabled: undefined,
    observedChargeLimit: undefined,
    committedBuy: undefined,
    fixedBuys: [{ ...user, endMs: existingEnd }],
  });
  check(
    "disabled: power estimate, commitment and reshaping have no effect",
    disabled.keepOwned === original && isDeepStrictEqual(disabled.result, legacy)
  );

  const shortfall = replanAroundRunningWindows(
    {
      ...normal,
      socPercent: 5,
      prices: mkPrices(12, hour => (hour < 6 ? 0.55 : 1.75)),
      houseLoadWattsAt: ms => (ms >= testDayStartMs + 6 * HOUR_MS && ms < HORIZON ? 1500 : 0),
      committedBuy: { targetSocPercent: 12, validUntilMs: HORIZON },
    },
    ending
  );
  check(
    "a real shortfall beyond the commitment cannot turn an entire fill into a discounted buy",
    shortfall.result.projection.plannedBuyKwh > 5 && shortfall.result.projection.plannedBuyKwh <= 12.5,
    String(shortfall.result.projection.plannedBuyKwh)
  );

  for (const [laterSpot, move] of [
    [0.55, false],
    [0.54, false],
    [0.2, true],
  ] as const) {
    const prices = mkPrices(12, hour => (hour >= 2 ? laterSpot : 0.55));
    const plan = replanAroundRunningWindows({ ...normal, prices }, original).result;
    check(
      `a later ${laterSpot} SEK spot ${move ? "justifies a stop" : "does not interrupt the charge"}`,
      move
        ? plan.buys[0]?.endMs === QUARTER_END &&
            plan.buys.some(window => window.startMs >= testDayStartMs + 2 * HOUR_MS)
        : plan.buys.length === 1 && plan.buys[0]?.endMs === existingEnd
    );
  }
  // Four isolated cheap quarters could fund a two-quarter sale in the simulation. None
  // survives the minimum window rule, so that sale would draw through the reserve.
  const scattered = generatePlan({
    ...normal,
    nowMs: testDayStartMs,
    socPercent: 20,
    committedBuy: undefined,
    prices: mkPrices(5, hour => (hour >= 4 ? 7 : hour % 1 === 0 ? 0.55 : 3.2)),
    buyVetoWindows: [0, 1, 2, 3].map(hour => ({
      startMs: testDayStartMs + hour * HOUR_MS + SLOT_MS,
      endMs: testDayStartMs + (hour + 1) * HOUR_MS,
    })),
    knobs: { ...normal.knobs, min_window_minutes: 30, allow_arbitrage_buying: true },
  });
  check(
    "arbitrage cannot sell against buys too short to write",
    !scattered.buys.length && !scattered.sells.length && scattered.projection.minSocPercent >= 20,
    JSON.stringify(scattered.sells)
  );
  const onePeak = {
    ...normal,
    nowMs: testDayStartMs,
    socPercent: 20,
    committedBuy: undefined,
    prices: mkPrices(5, hour => (hour === 4 ? 10 : 2.5)),
    knobs: { ...normal.knobs, allow_arbitrage_buying: true },
  };
  const unpaired = generatePlan({ ...onePeak, knobs: { ...onePeak.knobs, min_window_minutes: 30 } });
  check(
    "an arbitrage sale too short to write cannot leave an overpriced buy behind",
    generatePlan(onePeak).sells.length === 1 && !unpaired.sells.length && !unpaired.buys.length
  );
  finishSelftest();
}

function night(quartersLeft = 3, limit = SETPOINT): PlannerInput {
  const chargeWh = (5 / 60 + quartersLeft / 4) * limit * baseKnobs.charge_efficiency;
  return withTerminalValue(
    {
      nowMs: NOW,
      prices: mkPrices(12, () => 0.55),
      solarWattsAt: () => 0,
      houseLoadWattsAt: () => 0,
      parasiticWatts: 0,
      socPercent: 50,
      capacityWh: CAPACITY_WH,
      constraintTailHours: 3,
      fixedSells: [],
      fixedBuys: [],
      buyVetoWindows: [],
      sellVetoWindows: [],
      runningBuyReplanEnabled: true,
      observedChargeLimit: { watts: limit, untilMs: HORIZON },
      committedBuy: { targetSocPercent: 50 + (100 * chargeWh) / CAPACITY_WH, validUntilMs: HORIZON },
      knobs: {
        ...baseKnobs,
        max_buy_power_watts: SETPOINT,
        baseline_feed_watts: 0,
        min_window_minutes: 15,
        min_buy_saving_sek_per_kwh: 0.25,
        terminal_value_min_saving_sek_per_kwh: 1,
        opportunistic_replan_min_gain_sek: 2,
      },
    },
    1.45
  );
}

function activeUntil(endMs: number) {
  return { buying: { [KEY]: { charging_power: SETPOINT, end_time: new Date(endMs).toISOString() } }, selling: {} };
}
