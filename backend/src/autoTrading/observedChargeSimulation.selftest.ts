/** A capped buy and a smaller requested buy must have identical physical and financial effects. */
import { DEFAULT_METER_CALIBRATION } from "../grid/meterCalibrationBounds.ts";
import { allocateArbitragePairs, preBuyAtCheapHours } from "./buyAllocation.ts";
import { buildSlots, generatePlan, SLOT_MS } from "./planner.ts";
import type { AllocationContext, PlannerInput } from "./planner.types.ts";
import {
  baseKnobs,
  check,
  finishSelftest,
  HOUR_MS,
  mkPrices,
  testDayStartMs,
  withTerminalValue,
} from "./plannerSelftestFixtures.ts";
import { gridChargeWatts, simulate } from "./simulate.ts";
import { replanAroundRunningWindows } from "./replanAroundRunningWindows.ts";
import { evaluateReplan } from "./runningBuyRuntime.ts";

const valuation = { tailSpot: 1, endEnergySekPerKwh: 0 };
const input: PlannerInput = {
  nowMs: testDayStartMs + 10 * 60_000,
  prices: mkPrices(1, () => 0.1),
  solarWattsAt: () => 0,
  houseLoadWattsAt: () => 500,
  parasiticWatts: 100,
  capacityWh: 65_000,
  socPercent: 20,
  constraintTailHours: 0,
  fixedBuys: [],
  fixedSells: [],
  sellVetoWindows: [],
  buyVetoWindows: [],
  knobs: { ...baseKnobs, max_buy_power_watts: 15000, meter_calibration: DEFAULT_METER_CALIBRATION },
  runningBuyReplanEnabled: true,
  observedChargeLimit: { watts: 3400, untilMs: testDayStartMs + 2 * SLOT_MS },
};
const fixed = { startMs: testDayStartMs, endMs: testDayStartMs + SLOT_MS, watts: 15000 };
const withFixed = { ...input, fixedBuys: [fixed] };
const capped = simulate(withFixed, buildSlots(withFixed), [0, 0, 0, 0], [0, 15000, 15000, 0], valuation);
const noLimit = { ...input, observedChargeLimit: undefined };
const reference = simulate(noLimit, buildSlots(noLimit), [0, 0, 0, 0], [3400, 3400, 15000, 0], valuation);
check(
  "fixed partial quarter and planned full quarter share the cap until expiry",
  capped.boughtWhPerSlot[0] === 3400 / 12 &&
    capped.boughtWhPerSlot.slice(1).join() === "850,3750,0" &&
    capped.boughtWh === reference.boughtWh
);
check(
  "charge limit feeds through to grid import, meter correction and SOC",
  capped.importWh === reference.importWh &&
    capped.revenueSek === reference.revenueSek &&
    capped.socAfterSlot.join() === reference.socAfterSlot.join()
);
const disabled = { ...withFixed, runningBuyReplanEnabled: false };
const fullPower = simulate(disabled, buildSlots(disabled), [0, 0, 0, 0], [0, 15000, 15000, 0], valuation);
check("when disabled, even a supplied measurement has no effect", fullPower.boughtWh === 8750);
const slot = buildSlots(input)[0];
for (const pvW of [250, 600, 2000, 3000]) {
  const sunny = simulate(input, [{ ...slot, pvW }], [0], [15000], valuation);
  const dcChargeWh = sunny.endSocWh - 13000;
  const inputWh = sunny.importWh + pvW * slot.durationH;
  const outputWh = dcChargeWh / input.knobs.charge_efficiency + (slot.houseW + input.parasiticWatts) * slot.durationH;
  check(
    `a capped buy with ${pvW} W solar has a balanced energy ledger`,
    Math.abs(inputWh - outputWh) < 1e-8 && sunny.importWh >= sunny.boughtWh
  );
}
for (const pvW of [2000, 3000]) {
  const limitEnd = testDayStartMs + 12 * HOUR_MS;
  const sunny = withTerminalValue(
    {
      ...input,
      capacityWh: 60000,
      socPercent: 40,
      parasiticWatts: 0,
      prices: mkPrices(12, () => 2.5),
      solarWattsAt: ms => (ms < fixed.endMs + HOUR_MS ? pvW : 0),
      observedChargeLimit: { watts: 3400, untilMs: limitEnd },
      committedBuy: { targetSocPercent: 70, validUntilMs: limitEnd },
      knobs: {
        ...baseKnobs,
        max_buy_power_watts: 15000,
        baseline_feed_watts: 0,
        min_window_minutes: 15,
        min_buy_saving_sek_per_kwh: 0.25,
        terminal_value_min_saving_sek_per_kwh: 1,
        min_sell_spot_sek_per_kwh: 4,
      },
    },
    1.45
  );
  const owned = {
    selling: {},
    buying: {
      [new Date(fixed.startMs).toISOString()]: {
        end_time: new Date(fixed.endMs).toISOString(),
        charging_power: 15000,
      },
    },
  };
  const { result, keepOwned } = replanAroundRunningWindows(sunny, owned);
  const gate = evaluateReplan({ input: sunny, owned, result, keepOwned, gainGateSek: 2, nowMs: sunny.nowMs });
  check(
    `${pvW} W solar cannot justify extending a 2.50 SEK/kWh charge under the lower gain threshold`,
    gate.missingKwh >= 2 && !gate.apply && result.buys.every(window => window.endMs <= fixed.endMs)
  );
}
check(
  "the dead band is relative to each window and excludes exactly 85%",
  gridChargeWatts(slot, 4000) === 4000 &&
    gridChargeWatts(slot, 4001) < 4001 &&
    gridChargeWatts(slot, 4100) === 3400 &&
    gridChargeWatts(slot, 1500) === 1500 &&
    gridChargeWatts({ ...slot, gridChargeLimitW: 14500 }, 15000) === 15000
);
const recovering = buildSlots({
  ...input,
  observedChargeLimit: { watts: 13000, limitedRequestW: 15000, untilMs: fixed.endMs },
});
check(
  "hysteresis applies only to the configured setpoint before expiry",
  gridChargeWatts(recovering[0], 15000) === 13000 &&
    gridChargeWatts(recovering[0], 14500) === 14500 &&
    gridChargeWatts(recovering[1], 15000) === 15000
);
const zero = simulate(input, [{ ...slot, gridChargeLimitW: 0 }], [0], [15000], valuation);
check(
  "zero headroom counts the house only once",
  zero.boughtWh === 0 &&
    zero.importWh === 0 &&
    Math.abs(zero.endSocWh - (13000 - 50 / input.knobs.discharge_efficiency)) < 0.001
);
const plan = generatePlan(withTerminalValue(input, 3));
check(
  "a planned window keeps the high setpoint but reports the kWh it will buy",
  plan.buys.length === 1 &&
    plan.buys[0].watts === 15000 &&
    Math.abs(plan.buys[0].expectedKwh - (3.4 / 3 + 7.5)) < 0.001,
  JSON.stringify(plan.buys)
);

// 5 × 850 Wh × round trip just covers a 3.75 kWh sale. With two quarters at nominal
// power the old grouping can't get enough energy past a binding reserve.
const arbitrage = allocation({
  ...input,
  nowMs: testDayStartMs,
  prices: mkPrices(2, hour => (hour === 1.75 ? 6 : 0)),
  observedChargeLimit: { watts: 3400, untilMs: testDayStartMs + 2 * HOUR_MS },
  houseLoadWattsAt: () => 0,
  parasiticWatts: 0,
  knobs: { ...input.knobs, baseline_feed_watts: 0, allow_arbitrage_buying: true },
});
arbitrage.slots[0].buyExtensionBlocked = true;
arbitrage.slots[1].gridChargeLimitW = 0;
const buys: number[] = [];
const sells: number[] = [];
const paired = allocateArbitragePairs(arbitrage, baseline(arbitrage), sells, buys, []);
check(
  "arbitrage buys enough capped quarters, skipping protected and powerless ones",
  buys.join() === "2,3,4,5,6" && sells.join() === "7" && paired.result.boughtWh === 4250
);

// A negative price rewards every extra kWh, even in a user's small window.
const greedy = allocation({
  ...input,
  nowMs: testDayStartMs,
  prices: mkPrices(1, () => -3),
  fixedBuys: [{ ...fixed, watts: 2500 }],
});
greedy.slots[1].buyExtensionBlocked = true;
const preBuy = preBuyAtCheapHours(greedy, baseline(greedy), []);
check(
  "without a terminal value, protect a user window and a blocked continuation",
  preBuy.acceptedBuy.join() === "2,3"
);
finishSelftest();

function allocation(input: PlannerInput): AllocationContext {
  const slots = buildSlots(input);
  return {
    input,
    slots,
    valuation,
    sellW: slots.map(() => 0),
    buyW: slots.map(() => 0),
    feasibleVsBase: result => result.violationWh <= 1,
  };
}

function baseline(context: AllocationContext) {
  return simulate(context.input, context.slots, context.sellW, context.buyW, context.valuation);
}
