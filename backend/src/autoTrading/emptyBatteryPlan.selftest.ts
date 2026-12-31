/**
 * Self-test of plans made with the battery below emergency_soc_floor_percent (simulateBelowFloor.selftest.ts: what the
 * simulation does there). Before, one idle quarter put the battery at the floor, and on 2026-12-31 a re-plan just
 * before the night's cheapest quarter dropped the buy there. The first quarters of a charge now only bring the battery
 * up to the floor, so the buy passes that judge quarters one by one have to look past them.
 * Run from backend/ with:
 *   yarn node src/autoTrading/emptyBatteryPlan.selftest.ts
 */
import { generatePlan, projectWithFixedWindows, SLOT_MS } from "./planner.ts";
import { DEFAULT_METER_CALIBRATION } from "../grid/meterCalibrationBounds.ts";
import { baseKnobs, check, finishSelftest, HOUR_MS, withTerminalValue } from "./plannerSelftestFixtures.ts";
import type { PlannerInput } from "./planner.types.ts";

const FLOOR_PERCENT = 5;

// ---------- The re-plan of 2026-12-31 22:42 UTC ----------
// The battery at 1.07 %, a hold of ours running until 22:45, and 22:45 the night's cheapest quarter before 23:00,
// the dearest before morning. With the first 4 points coming by themselves at 22:45 the plan skipped that quarter
{
  const atOnePercent = newYearsEveInput(1.07);
  const plan = generatePlan(atOnePercent);
  const buys = plan.buys.filter(window => !window.hold);
  const cheapestStartMs = Date.parse("2026-12-31T22:45:00Z");
  check(
    "2026-12-31: the re-plan buys in the cheapest quarter",
    buys.some(window => window.startMs === cheapestStartMs),
    `(${buys.map(window => `${utc(window.startMs)}–${utc(window.endMs)}`).join(", ")})`
  );
  check(
    "2026-12-31: the panel's SOC series starts from the real level and rises by the buy",
    near(plan.socSeries[0].socPercent, 1.1, 0.05) && near(plan.socSeries[1].socPercent, 6.7, 0.1),
    `(${plan.socSeries
      .slice(0, 4)
      .map(point => `${utc(point.startMs)} ${point.socPercent} %`)
      .join(", ")})`
  );
  const untraded = projectWithFixedWindows({ ...atOnePercent, runningHold: undefined });
  check(
    "2026-12-31: without trades the battery ends where it started",
    untraded.endSocPercent === 1.1 && untraded.minSocPercent === 1.1,
    `(end ${untraded.endSocPercent} %, min ${untraded.minSocPercent} %)`
  );
}

// ---------- A buy of ours running that night, with a car taking most of the power ----------
// Re-planned at 01:55 with the charge limited to 3 kW until 03:55 (observedCharge.ts). The first quarters only bring
// the battery up to the floor, which alone doesn't pay: the plan must look past them instead of ending the charge
for (const expectedSpot of [1.393, 0.6]) {
  const weakCharge: PlannerInput = {
    ...newYearsEveInput(1.07, expectedSpot),
    nowMs: Date.parse("2027-01-01T01:55:00Z"),
    runningHold: undefined,
    runningBuyReplanEnabled: true,
    runningBuy: {
      startMs: Date.parse("2027-01-01T01:45:00Z"),
      endMs: Date.parse("2027-01-01T05:30:00Z"),
      watts: 15000,
    },
    observedChargeLimit: { watts: 3000, limitedRequestW: 15000, untilMs: Date.parse("2027-01-01T03:55:00Z") },
    committedBuy: { targetSocPercent: 91.5, validUntilMs: Date.parse("2027-01-01T23:00:00Z") },
  };
  const plan = generatePlan(weakCharge);
  const asWritten = projectWithFixedWindows(weakCharge);
  const runningBuy = plan.buys.find(window => !window.hold && window.startMs === weakCharge.runningBuy!.startMs);
  check(
    `running buy at ${expectedSpot} SEK expected: kept to its end or longer, for no less than as written`,
    runningBuy !== undefined &&
      runningBuy.endMs >= weakCharge.runningBuy!.endMs &&
      plan.totalValueSek! >= asWritten.totalValueSek! - 1e-6,
    `(until ${runningBuy && utc(runningBuy.endMs)}, ${(plan.totalValueSek! - asWritten.totalValueSek!).toFixed(2)} SEK)`
  );
  // 5 min at 3 kW, then quarters at 3 kW: +0.37, then +1.12 points each
  check(
    `running buy at ${expectedSpot} SEK expected: it charges from the real level`,
    near(plan.socSeries[0].socPercent, 1.4, 0.06) && near(plan.socSeries[1].socPercent, 2.6, 0.06),
    `(${plan.socSeries
      .slice(0, 5)
      .map(point => point.socPercent)
      .join(" ")} %)`
  );
  // What is missing to the remembered level is counted from the real level too: as from 5 %, plus the 3.9 points
  const fromFloor = projectWithFixedWindows({ ...weakCharge, socPercent: FLOOR_PERCENT });
  check(
    `running buy at ${expectedSpot} SEK expected: as written it ends the 3.9 points lower than from the floor`,
    near(fromFloor.endOfBuyingSocPercent! - asWritten.endOfBuyingSocPercent!, FLOOR_PERCENT - 1.07),
    `(${asWritten.endOfBuyingSocPercent!.toFixed(2)} % and ${fromFloor.endOfBuyingSocPercent!.toFixed(2)} %)`
  );
}

// ---------- Two days of 3 to 6 SEK in December 2022, without a terminal value ----------
// The buys are then tried quarter by quarter, and one alone mostly lifts the battery to the floor: each was refused,
// where a few together pay well before the dear hours. On the 10th the last hour is the cheapest, so the first group
// goes there and the morning needs one of its own
for (const { nowMs, socPercent, houseWatts, hourlySpots } of [
  {
    nowMs: Date.parse("2022-12-16T05:41:00Z"),
    socPercent: 0.95,
    houseWatts: 700,
    hourlySpots: [
      3.783, 5.118, 5.916, 6.15, 5.952, 5.958, 5.422, 5.163, 5.091, 5.063, 5.209, 5.497, 5.335, 5.092, 4.15, 3.64,
      3.251, 2.95,
    ],
  },
  {
    nowMs: Date.parse("2022-12-10T05:11:00Z"),
    socPercent: 0.49,
    houseWatts: 400,
    hourlySpots: [
      3.15, 3.34, 3.76, 4.33, 4.58, 4.5, 4.35, 4.1, 4.12, 4.29, 4.59, 4.91, 4.83, 4.59, 3.94, 3.54, 3.36, 3.11,
    ],
  },
]) {
  const plan = generatePlan({ ...dearDayInput(nowMs, socPercent, hourlySpots), houseLoadWattsAt: () => houseWatts });
  const gainSek = plan.projection.estimatedRevenueSek - plan.projection.baselineRevenueSek;
  check(
    `${new Date(nowMs).toISOString().slice(0, 10)}: an empty battery is charged before the dear hours`,
    plan.buys[0]?.startMs < nowMs + HOUR_MS && gainSek > 5,
    `(${plan.buys.map(window => `${utc(window.startMs)}–${utc(window.endMs)}`).join(", ") || "no buy"}, ${gainSek.toFixed(1)} SEK)`
  );
}

finishSelftest();

/** The live trader's input at 2026-12-31 22:42 UTC, the forecasts rounded and the little winter sun left out */
function newYearsEveInput(socPercent: number, expectedSpot = 1.393): PlannerInput {
  const firstQuarterMs = Date.parse("2026-12-31T22:30:00Z");
  // SE3, 22:30 to 23:00 UTC the next day
  const spots = [
    0.436, 0.355, 0.844, 0.609, 0.539, 0.475, 0.587, 0.553, 0.537, 0.498, 0.577, 0.551, 0.553, 0.507, 0.543, 0.543,
    0.532, 0.547, 0.544, 0.52, 0.549, 0.534, 0.522, 0.548, 0.505, 0.541, 0.512, 0.543, 0.558, 0.571, 0.539, 0.575, 0.63,
    0.693, 0.593, 0.655, 0.674, 0.745, 0.638, 0.686, 0.737, 0.779, 0.67, 0.721, 0.744, 0.784, 0.718, 0.763, 0.776,
    0.808, 0.736, 0.73, 0.759, 0.77, 0.701, 0.718, 0.731, 0.766, 0.601, 0.769, 1.018, 1.175, 0.978, 1.066, 1.197, 1.212,
    1.151, 1.162, 1.15, 1.137, 1.123, 1.138, 1.134, 1.136, 1.095, 1.079, 1.009, 1.004, 0.992, 0.978, 0.956, 0.897,
    0.977, 0.942, 0.864, 0.821, 0.897, 0.835, 0.816, 0.799, 0.954, 0.902, 0.859, 0.821, 0.846, 0.818, 0.787, 0.734,
  ];
  // By UTC hour
  const houseWatts = [
    294, 300, 259, 294, 288, 302, 436, 582, 624, 664, 737, 701, 1102, 773, 790, 837, 952, 811, 806, 730, 701, 645, 502,
    390,
  ];
  const input: PlannerInput = {
    nowMs: Date.parse("2026-12-31T22:41:52Z"),
    prices: spots.map((spot, index) => ({ startMs: firstQuarterMs + index * SLOT_MS, spot })),
    solarWattsAt: () => 0,
    houseLoadWattsAt: ms => houseWatts[new Date(ms).getUTCHours()],
    parasiticWatts: -49,
    socPercent,
    capacityWh: 63789,
    constraintTailHours: 18,
    fixedSells: [],
    fixedBuys: [],
    runningHold: {
      startMs: Date.parse("2026-12-31T15:30:00Z"),
      endMs: Date.parse("2026-12-31T22:45:00Z"),
      watts: 100,
    },
    sellVetoWindows: [],
    buyVetoWindows: [],
    knobs: {
      ...baseKnobs,
      planner_soc_floor_percent: 10,
      planner_soc_floor_sunny_percent: 7,
      runtime_soc_floor_percent: 5,
      emergency_soc_floor_percent: FLOOR_PERCENT,
      baseline_feed_watts: 300,
      max_buy_power_watts: 15000,
      meter_calibration: DEFAULT_METER_CALIBRATION,
      hold_enabled: true,
      min_sell_spot_sek_per_kwh: 0.8,
      min_gain_sek_per_slot: 0.5,
      min_buy_saving_sek_per_kwh: 0.25,
      min_window_minutes: 15,
      sell_ramp_minutes: 10,
      fragmentation_tolerance_sek_per_window: 0.2,
      allow_arbitrage_buying: true,
      terminal_value_min_saving_sek_per_kwh: 1,
      hold_overhead_watts: 170,
      grid_off_saving_watts: 100,
      grid_off: {
        ...baseKnobs.grid_off,
        auto_enabled: true,
        min_soc_percent: 5,
        switch_on_soc_margin_percent: 3,
        reconnect_before_window_minutes: 4,
        auto_full_soc_percent: 96,
        auto_resume_soc_percent: 91,
        auto_min_off_minutes: 60,
      },
    },
  };
  return withTerminalValue(input, expectedSpot);
}

/** SE3 on a day of December 2022 (hourly prices, from 05:00 to 23:00 UTC), no sun, terminal value off */
function dearDayInput(nowMs: number, socPercent: number, hourlySpots: number[]): PlannerInput {
  const newYearsEve = newYearsEveInput(socPercent);
  const firstHourMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  return {
    ...newYearsEve,
    nowMs,
    prices: hourlySpots.flatMap((spot, hour) =>
      [0, 1, 2, 3].map(quarter => ({ startMs: firstHourMs + hour * HOUR_MS + quarter * SLOT_MS, spot }))
    ),
    runningHold: undefined,
    knobs: { ...newYearsEve.knobs, terminal_value_mode: "off" },
  };
}

function near(value: number, expected: number, tolerance = 1e-6): boolean {
  return Math.abs(value - expected) < tolerance;
}

function utc(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16);
}
