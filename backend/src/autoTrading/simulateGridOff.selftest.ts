/**
 * Self-test of the planner's model of automatic grid-off (simulateGridOff.ts, simulate.ts): what the windows allow
 * per quarter (off the grid up to the reconnect, the auto_min_off_minutes stretch judged from where a stretch would
 * start, planned and fixed windows, holds only while modelled), and what a quarter off the grid does (the night
 * feed's drain stays, its credit and meter terms go, the battery drains grid_off_saving_watts less, never below 0).
 * The quarter a reconnect falls inside is simulateGridOffSplitQuarter.selftest.ts, the SOC bands
 * simulateGridOffBands.selftest.ts, whole plans and the identities simulateGridOffPlans.selftest.ts.
 * Run from backend/ with:
 *   yarn node src/autoTrading/simulateGridOff.selftest.ts
 */
import { buildSlots } from "./planner.ts";
import { offGridWindowGaps } from "./simulateGridOff.ts";
import { baseKnobs, check, finishSelftest, mkPrices } from "./plannerSelftestFixtures.ts";
import {
  allOf,
  at,
  AUTO_ON,
  gapsFor,
  knobsWith,
  nightInput,
  run,
  slotAt,
  window,
} from "./simulateGridOffSelftestFixtures.ts";
import { DEFAULT_METER_CALIBRATION } from "../grid/meterCalibrationBounds.ts";
import type { GridOffConfig } from "../config/config.types.ts";
import type { PlannerInput, PlannerKnobs } from "./planner.types.ts";

// ---------- what the windows allow per quarter ----------
{
  const gaps = gapsFor(nightInput({ fixedBuys: [window(2, 3, 9000)] }));
  check(
    "before a window at 02:00: off the grid may continue up to its reconnect at 01:50, 5 min into the last quarter",
    allOf(gaps.offGridHours, 0, 1.75, 0.25) && minutes(gaps.offGridHours[slotAt(1.75)]) === 5,
    gaps.offGridHours.slice(slotAt(1.5), slotAt(2.25)).join(",")
  );
  check(
    "…and start only where 60 min are left before it (up to the 00:45 quarter)",
    allOf(gaps.entryAllowed, 0, 1, true) && allOf(gaps.entryAllowed, 1, 2, false)
  );
  // A 15 min lead reconnects at 01:45, exactly 60 min after the 00:45 quarter starts
  const exactly = gapsFor(
    nightInput({
      fixedBuys: [window(2, 3, 9000)],
      knobs: knobsWith({ ...AUTO_ON, reconnect_before_window_minutes: 15 }),
    })
  );
  check(
    "…exactly 60 min is enough, as for the live switch",
    exactly.entryAllowed[slotAt(0.75)] === true && exactly.entryAllowed[slotAt(1)] === false
  );
  check("the window's own quarters are on the grid", allOf(gaps.offGridHours, 2, 3, 0));
  check("after the last window: free and enterable to the end", allOf(gaps.entryAllowed, 3, 12, true));

  const shortGap = gapsFor(nightInput({ fixedBuys: [window(2, 3, 9000), window(4, 5, 9000)] }));
  check(
    "a 60 min gap leaves 50 min before the reconnect: never enterable (auto_min_off_minutes 60)",
    allOf(shortGap.entryAllowed, 3, 4, false) &&
      allOf(shortGap.offGridHours, 3, 3.75, 0.25) &&
      minutes(shortGap.offGridHours[slotAt(3.75)]) === 5
  );
  const lowerMinimum = gapsFor(
    nightInput({
      fixedBuys: [window(2, 3, 9000), window(4, 5, 9000)],
      knobs: knobsWith({ ...AUTO_ON, auto_min_off_minutes: 15 }),
    })
  );
  check("…but enterable with auto_min_off_minutes 15", lowerMinimum.entryAllowed[slotAt(3)] === true);
  const longLead = gapsFor(
    nightInput({
      fixedBuys: [window(6, 7, 9000)],
      knobs: knobsWith({ ...AUTO_ON, reconnect_before_window_minutes: 60 }),
    })
  );
  check(
    "a 60 min lead puts the hour before the window on the grid",
    allOf(longLead.offGridHours, 0, 5, 0.25) && allOf(longLead.offGridHours, 5, 6, 0)
  );
  const midSlotStart = gapsFor(nightInput({ nowMs: at(0.1), fixedBuys: [window(1.25, 2, 9000)] }));
  check(
    "the first quarter's stretch counts from now: 00:06 to the 01:05 reconnect is 59 min",
    midSlotStart.entryAllowed[0] === false && minutes(midSlotStart.offGridHours[0]) === 9
  );

  const slots = buildSlots(nightInput());
  const zeros = new Array(slots.length).fill(0);
  const plannedSell = [...zeros];
  plannedSell[slotAt(5)] = 3000;
  const plannedBuy = [...zeros];
  plannedBuy[slotAt(8)] = 3000;
  const planned = offGridWindowGaps(nightInput(), slots, plannedSell, plannedBuy, false);
  check(
    "planned sells and buys are windows too (the candidate schedule, not only the fixed one)",
    planned.offGridHours[slotAt(5)] === 0 &&
      planned.offGridHours[slotAt(8)] === 0 &&
      minutes(planned.offGridHours[slotAt(4.75)]) === 5
  );
  const holdsOff = gapsFor(nightInput(), false, [slotAt(3)]);
  const holdsOn = gapsFor(nightInput(), true, [slotAt(3)]);
  check(
    "a hold counts only while holds are modelled",
    holdsOff.offGridHours[slotAt(3)] === 0.25 &&
      holdsOn.offGridHours[slotAt(3)] === 0 &&
      minutes(holdsOn.offGridHours[slotAt(2.75)]) === 5
  );
}

/** Hours as minutes, rounded to the second */
function minutes(hours: number | undefined): number {
  return Math.round((hours ?? NaN) * 3600) / 60;
}

// ---------- what a quarter off the grid throughout does ----------
{
  const oneHour = (
    gridOff: Partial<GridOffConfig>,
    overrides: Partial<PlannerInput> = {},
    rest: Partial<PlannerKnobs> = {}
  ) => run(nightInput({ prices: mkPrices(1, () => 1), knobs: knobsWith(gridOff, rest), ...overrides }));
  const onGrid = oneHour({ auto_enabled: false });
  const offGrid = oneHour(AUTO_ON);
  const efficiency = baseKnobs.discharge_efficiency;
  check(
    "on the grid: the battery feeds the house, the idle draw and the 350 W baseline feed",
    Math.abs(5000 - onGrid.endSocWh - (500 + 100 + 350) / efficiency) < 1e-6,
    onGrid.endSocWh.toFixed(3)
  );
  check(
    "off the grid: the same drain, feed included, less the 45 W saving (the whole battery-side difference)",
    Math.abs(5000 - offGrid.endSocWh - (500 + 100 + 350 - 45) / efficiency) < 1e-6 && offGrid.offGridHours === 1,
    offGrid.endSocWh.toFixed(3)
  );
  check(
    "…and the feed earns nothing (identity calibration: 0.35 kWh × (spot + bonus) gone)",
    Math.abs(onGrid.revenueSek - offGrid.revenueSek - 0.35 * (1 + baseKnobs.sell_bonus_sek_per_kwh)) < 1e-9 &&
      offGrid.revenueSek === 0
  );
  const calibrated = oneHour({ auto_enabled: false }, {}, { meter_calibration: DEFAULT_METER_CALIBRATION });
  const calibratedOff = oneHour(AUTO_ON, {}, { meter_calibration: DEFAULT_METER_CALIBRATION });
  check(
    "at the meter calibration the feed earned little anyway; off the grid the meter counts nothing",
    calibrated.revenueSek >= 0 && calibrated.revenueSek < 0.1 && calibratedOff.revenueSek === 0,
    `${calibrated.revenueSek.toFixed(4)} / ${calibratedOff.revenueSek}`
  );
  const noFeedSmallDraw = oneHour(AUTO_ON, { parasiticWatts: 20 }, { baseline_feed_watts: 0 });
  check(
    "an own draw under the saving (20 W idle, no feed) comes to 0, not below",
    Math.abs(5000 - noFeedSmallDraw.endSocWh - 500 / efficiency) < 1e-6
  );
  const daylight = oneHour(AUTO_ON, { solarWattsAt: () => 3000 });
  const daylightOn = oneHour({ auto_enabled: false }, { solarWattsAt: () => 3000 });
  check(
    "in sun (no feed on the grid either) the battery gains the 45 W",
    Math.abs(daylight.endSocWh - daylightOn.endSocWh - 45 * baseKnobs.charge_efficiency) < 1e-6
  );
  // The review's bench: 10 dark hours, 500 W house, 100 W idle, 300 W feed, 65 kWh from 60 %
  const tenHours = (gridOff: Partial<GridOffConfig>) =>
    run(
      nightInput({
        prices: mkPrices(10, () => 1),
        socPercent: 60,
        capacityWh: 65_000,
        knobs: knobsWith(gridOff, { baseline_feed_watts: 300 }),
      })
    );
  const savedWh = tenHours(AUTO_ON).endSocWh - tenHours({ auto_enabled: false }).endSocWh;
  check(
    "a 10 h night off the grid keeps 45 W × 10 h / 0.93 ≈ 484 Wh more, not the feed's ~3.7 kWh",
    Math.abs(savedWh - (45 * 10) / efficiency) < 1e-6,
    `${savedWh.toFixed(1)} Wh`
  );
}

finishSelftest();
