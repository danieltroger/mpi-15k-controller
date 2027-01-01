/**
 * Self-test of a simulation that starts below emergency_soc_floor_percent, as on 2026-12-31 when the battery was at
 * 1 % with a 5 % floor: that level counts as empty for the whole plan. The grid carries the house there (as in a
 * quarter at the floor), only a charge or sun raises the level, and what they bring in feeds the house down to it
 * again. The plans made from there: emptyBatteryPlan.selftest.ts.
 * Run from backend/ with:
 *   yarn node src/autoTrading/simulateBelowFloor.selftest.ts
 */
import { buildSlots } from "./planner.ts";
import { simulate } from "./simulate.ts";
import { DEFAULT_METER_CALIBRATION } from "../grid/meterCalibrationBounds.ts";
import { baseKnobs, check, finishSelftest, HOUR_MS, mkPrices, testDayStartMs } from "./plannerSelftestFixtures.ts";
import type { HorizonValuation, PlannerInput, SimResult } from "./planner.types.ts";

const CAPACITY_WH = 64000;
const FLOOR_PERCENT = 5;
const SPOT = 0.5;
const HOUSE_W = 600;
const IDLE_W = 50;
const FEED_W = 300;
const QUARTER_H = 0.25;
/** What the battery would give in a dark idle quarter, and the grid gives when it is empty (Wh): the night feed too */
const IDLE_DEMAND_WH = (HOUSE_W + IDLE_W + FEED_W) * QUARTER_H;
const VALUATION: HorizonValuation = { tailSpot: SPOT, endEnergySekPerKwh: 2.5 };
const knobs: PlannerInput["knobs"] = {
  ...baseKnobs,
  planner_soc_floor_percent: 10,
  planner_soc_floor_sunny_percent: 7,
  runtime_soc_floor_percent: 5,
  emergency_soc_floor_percent: FLOOR_PERCENT,
  baseline_feed_watts: FEED_W,
  max_buy_power_watts: 15000,
  hold_enabled: true,
  meter_calibration: DEFAULT_METER_CALIBRATION,
};

// ---------- Idle ----------
{
  const idle = simulateQuarters({ socPercent: 1 });
  check(
    "idle: the level stays, quarter after quarter",
    idle.socPercents.every(socPercent => near(socPercent, 1)) && near(percent(idle.result.minSocWh), 1),
    describe(idle)
  );
  check(
    "idle: the import is what the quarters draw, all of it shortfall",
    near(idle.result.importWh, 4 * IDLE_DEMAND_WH) && near(idle.result.shortfallImportWh, 4 * IDLE_DEMAND_WH),
    `(${idle.result.importWh.toFixed(1)} Wh, expected ${4 * IDLE_DEMAND_WH})`
  );
  const atFloor = simulateQuarters({ socPercent: FLOOR_PERCENT });
  check(
    "idle: it costs what the same quarters at the floor do",
    near(idle.result.revenueSek, atFloor.result.revenueSek) && near(idle.result.importWh, atFloor.result.importWh),
    `(${idle.result.revenueSek.toFixed(3)} SEK, at the floor ${atFloor.result.revenueSek.toFixed(3)})`
  );
  const extraBreachWh = (4 * (FLOOR_PERCENT - 1) * CAPACITY_WH) / 100;
  check(
    "idle: the reserve breach counts from the real level",
    near(idle.result.violationWh - atFloor.result.violationWh, extraBreachWh),
    `(${(idle.result.violationWh - atFloor.result.violationWh).toFixed(1)} Wh more than at the floor, expected ${extraBreachWh})`
  );
}

// ---------- A hold ----------
// It moves the level by its net DC-in less the idle draw, as at any SOC. The next idle quarter is back at the level the
// plan started from: it uses what the hold brought in, or gets back what the hold took (as at the floor from above it)
for (const idleW of [-50, 200]) {
  const held = simulateQuarters({ socPercent: 1, parasiticWatts: idleW, holdQuarters: [0, 1] });
  const heldPercent = 1 + percent(2 * QUARTER_H * (knobs.hold_net_dc_in_watts - idleW / knobs.discharge_efficiency));
  check(
    `hold with ${idleW} W idle draw: from the real level, and back at it after the hold, not at the floor`,
    near(held.socPercents[1], heldPercent) && near(held.socPercents[2], 1) && near(held.socPercents[3], 1),
    `${describe(held)} expected ${heldPercent.toFixed(3)}`
  );
}

// ---------- A buy ----------
{
  const fullQuarterPercent = percent(15000 * knobs.charge_efficiency * QUARTER_H);
  const idleQuarterPercent = percent(IDLE_DEMAND_WH / knobs.discharge_efficiency);
  const fullPower = simulateQuarters({ socPercent: 1, buyW: [0, 15000, 0, 0, 0, 0, 0, 0] });
  check(
    "buy: a full-power quarter charges from the real level",
    near(fullPower.socPercents[0], 1) && near(fullPower.socPercents[1], 1 + fullQuarterPercent),
    describe(fullPower)
  );
  check(
    "buy: what it brought in feeds the house below the floor too, with no import",
    fullPower.socPercents[7] < FLOOR_PERCENT &&
      near(fullPower.socPercents[7], 1 + fullQuarterPercent - 6 * idleQuarterPercent) &&
      near(fullPower.result.shortfallImportWh, IDLE_DEMAND_WH),
    describe(fullPower)
  );
  const small = simulateQuarters({ socPercent: 1, buyW: [3000, 0, 0, 0] });
  const suppliedWh = 3000 * knobs.charge_efficiency * QUARTER_H * knobs.discharge_efficiency;
  check(
    "buy: a small one that ends below the floor is used up, down to the level the plan started from",
    near(small.socPercents[0], 1 + fullQuarterPercent / 5) &&
      near(small.socPercents[3], 1) &&
      near(small.result.shortfallImportWh, 3 * IDLE_DEMAND_WH - suppliedWh),
    describe(small)
  );
}

// ---------- Sun ----------
{
  const surplus = simulateQuarters({ socPercent: 1, pvW: HOUSE_W + IDLE_W + 2000 });
  const surplusPercent = percent(2000 * knobs.charge_efficiency * QUARTER_H);
  check(
    "sun: a surplus charges from the real level, with no import",
    surplus.socPercents.every((socPercent, index) => near(socPercent, 1 + (index + 1) * surplusPercent)) &&
      surplus.result.importWh === 0,
    describe(surplus)
  );
  const cloudy = simulateQuarters({ socPercent: 1, pvW: 400 });
  check(
    "sun: less than the house takes only lowers the import",
    cloudy.socPercents.every(socPercent => near(socPercent, 1)) &&
      near(cloudy.result.shortfallImportWh, 4 * (IDLE_DEMAND_WH - 400 * QUARTER_H)),
    describe(cloudy)
  );
}

// ---------- Automatic grid-off ----------
{
  const gridOff = { ...knobs.grid_off, auto_enabled: true, min_soc_percent: 5, auto_min_off_minutes: 15 };
  const onGrid = simulateQuarters({ socPercent: 1 });
  const automatic = simulateQuarters({ socPercent: 1, knobs: { ...knobs, grid_off: gridOff } });
  check(
    "automatic grid-off: stays on the grid below its minimum",
    automatic.result.offGridHours === 0 && automatic.result.revenueSek === onGrid.result.revenueSek,
    describe(automatic)
  );
}

// ---------- From the floor or above: as before ----------
{
  const above = simulateQuarters({ socPercent: 5.5 });
  const suppliedWh = (0.5 / 100) * CAPACITY_WH * knobs.discharge_efficiency;
  check(
    "above the floor: the battery supplies down to the floor and the grid the rest",
    near(above.socPercents[3], FLOOR_PERCENT) && near(above.result.shortfallImportWh, 4 * IDLE_DEMAND_WH - suppliedWh),
    describe(above)
  );
}

// ---------- The energy left at the end ----------
{
  const charged = simulateQuarters({ socPercent: 1, buyW: [0, 0, 0, 3000] });
  const chargedKwh = (3000 * knobs.charge_efficiency * QUARTER_H) / 1000;
  check(
    "end of the plan: energy charged below the floor is credited, the energy from before isn't",
    near(charged.result.endEnergyValueSek, chargedKwh * VALUATION.endEnergySekPerKwh) &&
      simulateQuarters({ socPercent: 1 }).result.endEnergyValueSek === 0,
    `(${charged.result.endEnergyValueSek.toFixed(3)} SEK)`
  );
}

finishSelftest();

/** Dark idle quarters (as many as buyW has, or 4) at SPOT from socPercent, with the given holds, buys and sun */
function simulateQuarters({
  socPercent,
  pvW = 0,
  parasiticWatts = IDLE_W,
  buyW = [0, 0, 0, 0],
  holdQuarters = [],
  knobs: simulatedKnobs = knobs,
}: {
  socPercent: number;
  pvW?: number;
  parasiticWatts?: number;
  buyW?: number[];
  holdQuarters?: number[];
  knobs?: PlannerInput["knobs"];
}): { result: SimResult; socPercents: number[] } {
  const input: PlannerInput = {
    nowMs: testDayStartMs,
    prices: mkPrices(buyW.length * QUARTER_H, () => SPOT),
    solarWattsAt: () => pvW,
    houseLoadWattsAt: () => HOUSE_W,
    parasiticWatts,
    socPercent,
    capacityWh: CAPACITY_WH,
    constraintTailHours: 0,
    fixedSells: [],
    fixedBuys: [],
    sellVetoWindows: [],
    buyVetoWindows: [],
    knobs: simulatedKnobs,
  };
  const slots = buildSlots(input);
  for (const slotIndex of holdQuarters) slots[slotIndex].holdW = 100;
  const noSells = slots.map(() => 0);
  const result = simulate(input, slots, noSells, buyW, VALUATION);
  return { result, socPercents: result.socAfterSlot.map(percent) };
}

function percent(wh: number): number {
  return (wh / CAPACITY_WH) * 100;
}

function near(value: number, expected: number, tolerance = 1e-6): boolean {
  return Math.abs(value - expected) < tolerance;
}

function describe({ result, socPercents }: { result: SimResult; socPercents: number[] }): string {
  return `(SOC ${socPercents.map(socPercent => socPercent.toFixed(3)).join(" ")} %, shortfall ${result.shortfallImportWh.toFixed(1)} Wh)`;
}
