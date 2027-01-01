/**
 * Self-test of the two measured corrections to what the planner thinks idling and holding cost: the meter's import off
 * the grid (grid_off_import_watts, simulate.ts) and a hold that takes a little out of the battery
 * (hold_net_dc_in_watts below 0 with its hold_overhead_watts). At the old values (no import, +40 W, 170 W) the plans are
 * main's of before them, pinned; each correction does what it says and nothing else; together they are what the notes
 * say, and a plan's own windows replay to its value. Run from backend/ with:
 *   yarn node src/autoTrading/plannerMeasuredIdle.selftest.ts
 */
import { buildSlots, generatePlan, projectWithFixedWindows } from "./planner.ts";
import { holdGridDrawWatts, simulate } from "./simulate.ts";
import {
  baseKnobs,
  check,
  finishSelftest,
  HOUR_MS,
  mkPrices,
  testDayStartMs,
  withTerminalValue,
} from "./plannerSelftestFixtures.ts";
import { DEFAULT_METER_CALIBRATION } from "../grid/meterCalibrationBounds.ts";
import type { HorizonValuation, PlannerInput, PlannerKnobs, PlanResult } from "./planner.types.ts";

const OFF_GRID_IMPORT = { grid_off_import_watts: 70 };
const MEASURED_HOLD = { hold_net_dc_in_watts: -30, hold_overhead_watts: 280 };
const HOUSE_W = 400;

// ---------- The old values: main's plans, pinned from a84086b ----------
{
  const pinned: [string, PlannerInput, string][] = [
    ["a cheap night, 60 %", winterDay({}), "hold 24-30@100 | -5.9 + 41.8 SEK, SOC 37…39.4 %, 3.7 kWh"],
    [
      "a cheap night, 20 %: it buys",
      winterDay({}, { socPercent: 20 }),
      "hold 24-24.5@100, buy 24.5-25.25@15000, hold 25.25-30@100 | -24.7 + 13.2 SEK, SOC 13.4…15.8 %, 14.8 kWh",
    ],
    [
      "a cheap night, 92 %: it starts on the grid",
      winterDay({}, { socPercent: 92 }),
      "hold 24-30@100 | -5.9 + 80.5 SEK, SOC 68.8…71.3 %, 3.7 kWh",
    ],
    [
      "a 4 SEK evening: it sells",
      winterDay({}, { socPercent: 80, eveningSpot: 4 }),
      "sell 18-19.75@15000, sell 19.75-20@2500, sell 41-42.5@15000, buy 24-27@15000, hold 27-29@100 | 101 + 52.4 SEK, SOC 33.3…48.1 %, 47.4 kWh",
    ],
    [
      "automatic grid-off off",
      winterDay({}, { autoGridOff: false }),
      "hold 24-30@100 | -5.9 + 35.1 SEK, SOC 32.1…33.9 %, 3.7 kWh",
    ],
    ["hold_enabled off", winterDay({ hold_enabled: false }), "no windows | 0 + 34.2 SEK, SOC 30.7…33.2 %, 0 kWh"],
  ];
  for (const [name, input, expected] of pinned) {
    const actual = describePlan(generatePlan(input));
    check(`old values, ${name}: main's plan`, actual === expected, actual === expected ? "" : `(${actual})`);
  }
  const notes = generatePlan(winterDay({})).notes.join(" | ");
  check(
    "old values: main's notes too",
    notes.includes("100 W windows netting 40 W into the battery, 170 W assumed extra grid draw") &&
      notes.includes("(no night-feed credit there, the battery drains 100 W less): idle quarters"),
    `(${notes})`
  );
}

// ---------- The import off the grid: every off-grid quarter pays it at its own price, nothing else changes ----------
{
  const valuation: HorizonValuation = { tailSpot: 0.6, endEnergySekPerKwh: 1.9 };
  const run = (knobs: Partial<PlannerKnobs>, autoGridOff = true) => {
    const input = winterDay(knobs, { autoGridOff });
    const slots = buildSlots(input);
    const none = slots.map(() => 0);
    // A hold 23:00–24:00 and a 3 kW buy 02:00–03:00: both on the grid, and so is the quarter before each
    const buyW = slots.map(slot => (hourOf(slot.startMs) >= 26 && hourOf(slot.startMs) < 27 ? 3000 : 0));
    for (const slot of slots) if (hourOf(slot.startMs) >= 23 && hourOf(slot.startMs) < 24) slot.holdW = 100;
    return { input, slots, result: simulate(input, slots, none, buyW, valuation) };
  };
  const without = run({});
  const withImport = run(OFF_GRID_IMPORT);
  const { knobs } = withImport.input;
  // The first quarter leaves the grid too (60 % is inside the band), so only the windows and their leads are on it
  const onTheGrid = (hour: number) => (hour >= 22.75 && hour < 24) || (hour >= 25.75 && hour < 27);
  let expectedSek = 0;
  for (const slot of withImport.slots) {
    if (onTheGrid(hourOf(slot.startMs))) continue;
    const buyPriceSek = ((slot.spot ?? valuation.tailSpot) + knobs.buy_surcharges_sek_per_kwh) * knobs.vat_multiplier;
    expectedSek += ((70 * slot.durationH) / 1000) * buyPriceSek;
  }
  const paidSek = without.result.revenueSek - withImport.result.revenueSek;
  check(
    "import: the off-grid quarters pay 70 W at their own buy price, the windows and their leads don't",
    Math.abs(paidSek - expectedSek) < 1e-9 && expectedSek > 1,
    `(${paidSek.toFixed(4)} SEK, expected ${expectedSek.toFixed(4)})`
  );
  const energies = ({ result }: { result: ReturnType<typeof simulate> }) =>
    JSON.stringify({ ...result, revenueSek: 0 });
  check("import: the battery and every energy stay as they were", energies(without) === energies(withImport));
  check(
    "import: without automatic grid-off it changes nothing",
    JSON.stringify(run({}, false).result) === JSON.stringify(run(OFF_GRID_IMPORT, false).result)
  );
}

// ---------- The quarter off the grid in which the battery reaches the floor pays the import too, once ----------
{
  // 5.1 % is 65 Wh above the floor and the quarter takes 150 Wh; no entry margin, so that it may start off the grid
  const run = (knobs: Partial<PlannerKnobs>) => {
    const input = winterDay(knobs, { socPercent: 5.1 });
    input.knobs.grid_off.switch_on_soc_margin_percent = 0;
    const slots = buildSlots(input).slice(0, 1);
    return { input, slots, result: simulate(input, slots, [0], [0], { tailSpot: 0.6, endEnergySekPerKwh: 1.9 }) };
  };
  const without = run({});
  const { input, slots, result } = run(OFF_GRID_IMPORT);
  const buyPriceSek = (slots[0].spot! + input.knobs.buy_surcharges_sek_per_kwh) * input.knobs.vat_multiplier;
  const paidSek = without.result.revenueSek - result.revenueSek;
  check(
    "import: off the grid down to the floor it is paid once, on top of what the house draws there",
    result.offGridHours === 0.25 &&
      result.importWh > 0 &&
      Math.abs(result.endSocWh - 0.05 * input.capacityWh) < 1e-6 &&
      Math.abs(paidSek - ((70 * 0.25) / 1000) * buyPriceSek) < 1e-9,
    `(${result.offGridHours} h off the grid, ${result.importWh.toFixed(0)} Wh for the house, ${paidSek.toFixed(4)} SEK)`
  );
}

// ---------- …so a hold competes with a dearer idle quarter ----------
{
  const nightSpot = 0.45;
  const without = heldHours(generatePlan(winterDay({}, { nightSpot })));
  const withImport = heldHours(generatePlan(winterDay(OFF_GRID_IMPORT, { nightSpot })));
  check(
    "import: holding pays in hours where off the grid looked cheaper before",
    withImport > without,
    `(${without} h → ${withImport} h)`
  );
}

// ---------- The measured hold: what it draws and what it takes from the battery ----------
{
  const knobs = winterDay(MEASURED_HOLD).knobs;
  const drawW = holdGridDrawWatts(HOUSE_W, knobs.hold_net_dc_in_watts, knobs);
  check("hold: the grid carries the house and 250 W", drawW === HOUSE_W + 250, `(${drawW} W)`);
  const input = winterDay(MEASURED_HOLD, { autoGridOff: false });
  const slots = buildSlots(input);
  const none = slots.map(() => 0);
  slots[0].holdW = 100;
  const held = simulate(input, slots, none, none, { tailSpot: 0.6, endEnergySekPerKwh: 1.9 });
  const startWh = (input.socPercent / 100) * input.capacityWh;
  check(
    "hold: the battery loses 30 W",
    Math.abs(held.socAfterSlot[0] - (startWh - 30 * slots[0].durationH)) < 1e-9,
    `(${(held.socAfterSlot[0] - startWh).toFixed(2)} Wh)`
  );
}

// ---------- A hold that takes from the battery stops at the emergency floor: no free lift back to it afterwards ----------
{
  // 10 h held from 5.2 %, then idle: at 30 W the hold would take 300 Wh, but only 130 Wh are left above the 5 % floor
  const input = winterDay(MEASURED_HOLD, { autoGridOff: false, socPercent: 5.2 });
  const slots = buildSlots(input);
  for (const slot of slots.slice(0, 40)) slot.holdW = 100;
  const run = (chosenSlots: typeof slots, socPercent: number) => {
    const none = chosenSlots.map(() => 0);
    return simulate({ ...input, socPercent }, chosenSlots, none, none, { tailSpot: 0.6, endEnergySekPerKwh: 1.9 });
  };
  const held = run(slots.slice(0, 40), 5.2);
  check(
    "a long hold from 5.2 %: the battery goes down to the 5 % floor, not below it",
    Math.abs(held.endSocWh - 0.05 * input.capacityWh) < 1e-6,
    `(${((held.endSocWh / input.capacityWh) * 100).toFixed(3)} %)`
  );
  check(
    "…the grid carries what the battery doesn't have",
    Math.abs(held.importWh - ((HOUSE_W + 280) * 10 - 0.002 * input.capacityWh)) < 1e-6,
    `(${held.importWh.toFixed(0)} Wh)`
  );
  const quarterAfterWh = run(slots.slice(0, 41), 5.2).importWh - held.importWh;
  const quarterAtFloorWh = run(slots.slice(40, 41), 5).importWh;
  check(
    "…and the quarter after it imports what a quarter at the floor does, no lift on top",
    Math.abs(quarterAfterWh - quarterAtFloorWh) < 1e-6,
    `(${quarterAfterWh.toFixed(1)} vs ${quarterAtFloorWh.toFixed(1)} Wh)`
  );
}

// ---------- …and in a quarter that has begun, the floor leaves what the rest of it can take ----------
{
  // 5 min left at 5.01 %: the 6.5 Wh above the floor would last 13 min at 30 W, but not a whole quarter
  const input = winterDay(MEASURED_HOLD, { autoGridOff: false, socPercent: 5.01 });
  input.nowMs += 10 * 60_000;
  const slots = buildSlots(input).slice(0, 1);
  slots[0].holdW = 100;
  const held = simulate(input, slots, [0], [0], { tailSpot: 0.6, endEnergySekPerKwh: 1.9 });
  const takenWh = 0.0501 * input.capacityWh - held.endSocWh;
  check(
    "a hold ten minutes into a quarter takes its 30 W for the 5 min left, the grid carries 250 W and the house",
    Math.abs(takenWh - 30 / 12) < 1e-6 && Math.abs(held.importWh - (HOUSE_W + 250) / 12) < 1e-6,
    `(${takenWh.toFixed(2)} Wh, import ${held.importWh.toFixed(1)} Wh)`
  );
}

// ---------- One correction alone upsets what the other keeps in balance: why they are set together ----------
{
  const hours = [{}, MEASURED_HOLD, { ...OFF_GRID_IMPORT, ...MEASURED_HOLD }].map(knobs =>
    heldHours(generatePlan(winterDay(knobs)))
  );
  check(
    "the cheap night is held at the old values, not with the hold corrected alone, and again with both",
    hours[0] === 6 && hours[1] === 0 && hours[2] === 6,
    `(${hours.join(" h, ")} h)`
  );
}

// ---------- Both together: the notes say so, and the plan's own windows replay to its value ----------
{
  const input = winterDay({ ...OFF_GRID_IMPORT, ...MEASURED_HOLD });
  const plan = generatePlan(input);
  const noteWith = (start: string) => plan.notes.find(note => note.startsWith(start)) ?? "";
  check(
    "both: the grid-off note names the import",
    noteWith("Automatic grid-off").includes("the battery drains 100 W less, the meter imports 70 W)"),
    noteWith("Automatic grid-off")
  );
  check(
    "both: the hold note names what a hold takes from the battery",
    noteWith("Holding in").includes("100 W windows taking 30 W out of the battery, 280 W assumed extra grid draw"),
    noteWith("Holding in")
  );
  const fixed = ({ startMs, endMs, watts }: { startMs: number; endMs: number; watts: number }) => ({
    startMs,
    endMs,
    watts,
  });
  const replay = projectWithFixedWindows({
    ...input,
    fixedSells: plan.sells.map(fixed),
    fixedBuys: plan.buys.map(fixed),
  });
  const planSek = plan.projection.estimatedRevenueSek + (plan.projection.endEnergyValueSek ?? 0);
  check(
    "both: replaying the plan's windows gives its value (the re-plan's gain gate compares the two)",
    plan.buys.length > 0 && Math.abs(replay.revenueSek + replay.endEnergyValueSek - planSek) < 0.15,
    `(${(replay.revenueSek + replay.endEnergyValueSek).toFixed(1)} vs ${planSek.toFixed(1)} SEK)`
  );
}

// ---------- A running buy that is re-planned (runningBuy.ts) counts both too ----------
{
  // 00:05, 15 % and a 15 kW buy that was going to run to 01:00
  const nowMs = testDayStartMs + 24 * HOUR_MS + 5 * 60_000;
  const runningBuy = { startMs: testDayStartMs + 23.75 * HOUR_MS, endMs: testDayStartMs + 25 * HOUR_MS, watts: 15000 };
  const input = {
    ...winterDay({ ...OFF_GRID_IMPORT, ...MEASURED_HOLD }, { socPercent: 15 }),
    nowMs,
    runningBuy,
    runningBuyReplanEnabled: true,
  };
  const plan = generatePlan(input);
  const replay = projectWithFixedWindows({ ...input, runningBuy: undefined, fixedBuys: plan.buys });
  check(
    "a re-planned running buy and the holds after it replay to the plan's exact value",
    plan.runningBuyReshaped === true &&
      plan.buys.some(window => window.hold) &&
      Math.abs(replay.totalValueSek! - plan.totalValueSek!) < 1e-6,
    `(${describePlan(plan)}; ${replay.totalValueSek?.toFixed(3)} vs ${plan.totalValueSek?.toFixed(3)} SEK)`
  );
}

finishSelftest();

/**
 * 18:00 on a winter day with the live settings: a 400 W house, 0.1 SEK 00:00–06:00 and 0.7 otherwise, some sun around
 * noon, 0.6 SEK expected after the prices end
 */
function winterDay(
  knobs: Partial<PlannerKnobs>,
  {
    socPercent = 60,
    nightSpot = 0.1,
    eveningSpot = 0.7,
    autoGridOff = true,
  }: { socPercent?: number; nightSpot?: number; eveningSpot?: number; autoGridOff?: boolean } = {}
): PlannerInput {
  const spotAt = (hour: number) => {
    const hourOfDay = hour % 24;
    if (hourOfDay < 6) return nightSpot;
    return hourOfDay >= 17 && hourOfDay < 20 ? eveningSpot : 0.7;
  };
  return withTerminalValue(
    {
      nowMs: testDayStartMs + 18 * HOUR_MS,
      prices: mkPrices(48, spotAt),
      solarWattsAt: ms => (hourOf(ms) % 24 >= 10 && hourOf(ms) % 24 < 14 ? 1500 : 0),
      houseLoadWattsAt: () => HOUSE_W,
      parasiticWatts: 0,
      socPercent,
      capacityWh: 65000,
      constraintTailHours: 18,
      fixedSells: [],
      fixedBuys: [],
      sellVetoWindows: [],
      buyVetoWindows: [],
      knobs: {
        ...baseKnobs,
        max_buy_power_watts: 15000,
        planner_soc_floor_percent: 10,
        planner_soc_floor_sunny_percent: 7,
        emergency_soc_floor_percent: 5,
        min_window_minutes: 15,
        min_buy_saving_sek_per_kwh: 0.25,
        allow_arbitrage_buying: true,
        sell_ramp_minutes: 10,
        fragmentation_tolerance_sek_per_window: 0.2,
        baseline_feed_watts: 300,
        meter_calibration: DEFAULT_METER_CALIBRATION,
        terminal_value_min_saving_sek_per_kwh: 1,
        hold_enabled: true,
        hold_overhead_watts: 170,
        hold_net_dc_in_watts: 40,
        grid_off_saving_watts: 100,
        grid_off_import_watts: 0,
        grid_off: {
          ...baseKnobs.grid_off,
          auto_enabled: autoGridOff,
          min_soc_percent: 5,
          switch_on_soc_margin_percent: 3,
          reconnect_before_window_minutes: 4,
          auto_full_soc_percent: 96,
          auto_resume_soc_percent: 91,
          auto_min_off_minutes: 60,
        },
        ...knobs,
      },
    },
    0.6
  );
}

function hourOf(ms: number): number {
  return (ms - testDayStartMs) / HOUR_MS;
}

function heldHours(plan: PlanResult): number {
  return plan.buys.reduce((sum, window) => sum + (window.hold ? (window.endMs - window.startMs) / HOUR_MS : 0), 0);
}

/** The plan's windows (hours from midnight) and its projection, comparable as text */
function describePlan(plan: PlanResult): string {
  const windows = [...plan.sells, ...plan.buys].map(
    window => `${window.hold ? "hold" : window.kind} ${hourOf(window.startMs)}-${hourOf(window.endMs)}@${window.watts}`
  );
  const { estimatedRevenueSek, endEnergyValueSek, endSocPercent, minSocPercent, unavoidableImportKwh } =
    plan.projection;
  return `${windows.join(", ") || "no windows"} | ${estimatedRevenueSek} + ${endEnergyValueSek} SEK, SOC ${minSocPercent}…${endSocPercent} %, ${unavoidableImportKwh} kWh`;
}
