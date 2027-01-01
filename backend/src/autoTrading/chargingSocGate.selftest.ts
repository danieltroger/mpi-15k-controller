/** Replay the runtime SOC latch across quarter boundaries, holds and stops within a quarter. */
import { default_config } from "../config/config.ts";
import { decideScheduledBuy } from "../buying/scheduledBuyDecision.ts";
import { buildSlots, generatePlan, SLOT_MS } from "./planner.ts";
import { plannerKnobsFromConfig } from "./plannerKnobs.ts";
import type { PlannerInput } from "./planner.types.ts";
import {
  baseKnobs,
  check,
  finishSelftest,
  mkPrices,
  testDayStartMs,
  withTerminalValue,
} from "./plannerSelftestFixtures.ts";
import { simulate } from "./simulate.ts";

const limits = plannerKnobsFromConfig(default_config);
check(
  "the planner reads both runtime gate settings",
  limits.only_buy_below_soc === 40 && limits.start_buying_again_below_soc === 15
);
const input: PlannerInput = {
  nowMs: testDayStartMs,
  prices: mkPrices(0.5, () => -3),
  solarWattsAt: () => 0,
  houseLoadWattsAt: () => 500,
  parasiticWatts: 0,
  capacityWh: 50_000,
  socPercent: 40,
  constraintTailHours: 0,
  fixedBuys: [],
  fixedSells: [],
  sellVetoWindows: [],
  buyVetoWindows: [],
  knobs: {
    ...baseKnobs,
    max_buy_power_watts: 4000,
    only_buy_below_soc: limits.only_buy_below_soc,
    start_buying_again_below_soc: limits.start_buying_again_below_soc,
    baseline_feed_watts: 0,
    charge_efficiency: 1,
    discharge_efficiency: 1,
    hold_enabled: true,
  },
  runningBuyReplanEnabled: true,
};
const valuation = { tailSpot: 1, endEnergySekPerKwh: 1 };
const fixed = { startMs: testDayStartMs, endMs: testDayStartMs + 2 * SLOT_MS, watts: 4000 };
for (const [socPercent, buySocLimitHit] of [
  [40, false],
  [39, false],
  [39, true],
  [15, true],
  [14.9, true],
] as const) {
  const trial = { ...input, socPercent, buySocLimitHit };
  const runtime = decideScheduledBuy({
    ...default_config.scheduled_power_buying,
    holdEnabled: true,
    scheduledWattsPerWindow: [4000],
    hitSocLimit: buySocLimitHit,
    soc: socPercent,
  });
  const planned = simulate(trial, buildSlots(trial), [0, 0], [4000, 4000], valuation);
  const written = { ...trial, fixedBuys: [fixed] };
  const replay = simulate(written, buildSlots(written), [0, 0], [0, 0], valuation);
  check(
    `fixed and new buys match the loop at ${socPercent}% with latch ${buySocLimitHit}`,
    planned.boughtWhPerSlot[0] > 0 === runtime.chargingWatts > 0 && planned.boughtWh === replay.boughtWh
  );
}

// 39% leaves room for 500 Wh, half of a 4 kW quarter. The house imports while charging,
// then uses 62.5 Wh from the battery in the first quarter and another 125 Wh in the second.
const nearStop = { ...input, socPercent: 39 };
const clipped = simulate(nearStop, buildSlots(nearStop), [0, 0], [4000, 4000], valuation);
check(
  "stop partway through the quarter and keep the latch after discharging below 40%",
  clipped.boughtWhPerSlot.join() === "500,0" && clipped.importWh === 562.5 && clipped.endSocWh === 19812.5
);
const atResume = { ...input, socPercent: 15, buySocLimitHit: true };
const resumed = simulate(atResume, buildSlots(atResume), [0, 0], [4000, 4000], valuation);
check("the latch releases only below the resume threshold", resumed.boughtWhPerSlot.join() === "0,1000");
const held = { ...input, fixedBuys: [{ ...fixed, watts: 100 }], buySocLimitHit: true };
const hold = simulate(held, buildSlots(held), [0, 0], [0, 0], valuation);
check("the charge gate leaves a hold running", hold.importWh > 250 && hold.boughtWh === 0 && hold.endSocWh > 20000);
const disabled = { ...input, runningBuyReplanEnabled: false, buySocLimitHit: true };
check(
  "off keeps the legacy simulation even with both settings and the latch present",
  simulate(disabled, buildSlots(disabled), [0, 0], [4000, 4000], valuation).boughtWh === 2000
);

const minimumBlock = withTerminalValue(atResume, 2);
const blocked = generatePlan(minimumBlock);
const allowed = generatePlan({ ...minimumBlock, buySocLimitHit: false });
check(
  "a gated first quarter cannot make up a 30-minute minimum buy",
  !blocked.buys.some(window => !window.hold) && allowed.buys.some(window => !window.hold)
);
finishSelftest();
