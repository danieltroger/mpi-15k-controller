/**
 * Self-test of whole plans with the planner's automatic grid-off model (simulateGridOff.ts): with auto off nothing in
 * grid_off or grid_off_saving_watts changes a plan, and simulate returns what it did before the model split quarters;
 * with no feed and no saving auto on plans as auto off; a winter night; the solar refill's walk.
 * Run from backend/ with:
 *   yarn node src/autoTrading/simulateGridOffPlans.selftest.ts
 */
import { buildSlots, generatePlan, projectWithFixedWindows } from "./planner.ts";
import { simulate } from "./simulate.ts";
import { solarRefillFor } from "./terminalValueSolar.ts";
import { cheapDayBeforeSunnyDaysInput, sunAfterHorizon, withSolar } from "./terminalValueSolarSelftestFixtures.ts";
import {
  baseKnobs,
  check,
  finishSelftest,
  HOUR_MS,
  mkPrices,
  testDayStartMs,
  withTerminalValue,
} from "./plannerSelftestFixtures.ts";
import { at, AUTO_ON, knobsWith, nightInput, run, window } from "./simulateGridOffSelftestFixtures.ts";
import { DEFAULT_METER_CALIBRATION } from "../grid/meterCalibrationBounds.ts";
import type { GridOffConfig } from "../config/config.types.ts";
import type { PlannerInput, PlanResult } from "./planner.types.ts";

// ---------- the identities ----------
{
  // Plans across the knobs' ranges: auto off, nothing else in grid_off or grid_off_saving_watts counts
  let differing = 0;
  let trials = 0;
  for (const socPercent of [8, 35, 70, 92]) {
    for (const fixedBuys of [[], [window(2, 3, 9000)], [window(1, 2, 100)]]) {
      for (const holdEnabled of [false, true]) {
        const input = withTerminalValue(
          {
            ...nightInput({
              prices: mkPrices(36, hour => (hour % 24 >= 17 && hour % 24 < 20 ? 2.5 : 0.6)),
              socPercent,
              capacityWh: 40_000,
              fixedBuys,
              knobs: knobsWith({ auto_enabled: false }, { hold_enabled: holdEnabled, baseline_feed_watts: 300 }),
            }),
          },
          1.2
        );
        const reference = JSON.stringify([generatePlan(input), projectWithFixedWindows(input)]);
        for (const variant of [
          { min_soc_percent: 40, auto_resume_soc_percent: 50, auto_full_soc_percent: 60 },
          { reconnect_before_window_minutes: 120, auto_min_off_minutes: 15 },
          { auto_min_off_minutes: 720, switch_on_soc_margin_percent: 1 },
        ]) {
          for (const savingW of [0, 200]) {
            trials++;
            const varied = {
              ...input,
              knobs: knobsWith({ auto_enabled: false, ...variant }, { ...input.knobs, grid_off_saving_watts: savingW }),
            };
            if (JSON.stringify([generatePlan(varied), projectWithFixedWindows(varied)]) !== reference) differing++;
          }
        }
      }
    }
  }
  check(
    `auto off: no grid_off knob or saving changes a plan (${trials} trials)`,
    differing === 0,
    `${differing} differ`
  );

  // To the bit what simulate returned before the model split quarters (main 646de62), on a schedule with a sell, a
  // buy, a hold, a full battery and an empty one. A change to simulate that is meant to change it re-records these
  const autoOff = nightInput({
    nowMs: at(0.1),
    prices: mkPrices(30, hour => (hour % 24 >= 17 && hour % 24 < 20 ? 2.5 : 0.6)),
    solarWattsAt: ms =>
      ((ms - testDayStartMs) / HOUR_MS) % 24 > 9 && ((ms - testDayStartMs) / HOUR_MS) % 24 < 15 ? 5000 : 0,
    capacityWh: 20_000,
    constraintTailHours: 6,
    fixedSells: [window(18, 19, 6000)],
    fixedBuys: [window(2, 2.5, 5000), window(4, 5, 100)],
    knobs: knobsWith(
      { auto_enabled: false },
      { hold_enabled: true, sell_ramp_minutes: 10, meter_calibration: DEFAULT_METER_CALIBRATION }
    ),
  });
  const slots = buildSlots(autoOff);
  const zeros = new Array(slots.length).fill(0);
  const result = simulate(autoOff, slots, zeros, [...zeros], { tailSpot: 1, endEnergySekPerKwh: 1.2 });
  check(
    "auto off: simulate returns to the bit what it did before the split quarters",
    result.revenueSek === 16.280538394905943 &&
      result.violationWh === 93144.50119474292 &&
      result.sellExportWh === 5822.652777777777 &&
      result.autoExportWh === 10345.614035087721 &&
      result.importWh === 7972.758040935658 &&
      result.socAfterSlot.reduce((sum, socWh) => sum + socWh, 0) === 1229336.6278375145 &&
      result.offGridHours === 0,
    `${result.revenueSek} SEK`
  );

  // Auto on with nothing to save (no feed, no saving): the off-grid quarter is the on-grid idle one
  let differingWithoutSaving = 0;
  let notesNamed = 0;
  for (const socPercent of [20, 60, 85]) {
    const off = nightInput({
      prices: mkPrices(36, hour => (hour % 24 >= 17 && hour % 24 < 20 ? 2.5 : 0.6)),
      socPercent,
      capacityWh: 40_000,
      solarWattsAt: ms =>
        ((ms - testDayStartMs) / HOUR_MS) % 24 > 9 && ((ms - testDayStartMs) / HOUR_MS) % 24 < 15 ? 4000 : 0,
      knobs: knobsWith({ auto_enabled: false }, { baseline_feed_watts: 0, grid_off_saving_watts: 0 }),
    });
    const on: PlannerInput = {
      ...off,
      knobs: knobsWith(AUTO_ON, { baseline_feed_watts: 0, grid_off_saving_watts: 0 }),
    };
    const withoutNotes = (plan: PlanResult) => JSON.stringify({ ...plan, notes: undefined });
    const onPlan = generatePlan(on);
    if (withoutNotes(generatePlan(off)) !== withoutNotes(onPlan)) differingWithoutSaving++;
    if (JSON.stringify(projectWithFixedWindows(off)) !== JSON.stringify(projectWithFixedWindows(on))) {
      differingWithoutSaving++;
    }
    if (onPlan.notes.some(note => note.startsWith("Automatic grid-off:") && note.includes("h modelled off the grid"))) {
      notesNamed++;
    }
  }
  check("auto on without a feed or a saving plans exactly as auto off", differingWithoutSaving === 0);
  check("…and its plans say what they modelled", notesNamed === 3);
}

// ---------- a winter night: the 45 W kept overnight, nothing more ----------
{
  // 22:00, 95 % of 40 kWh, a dear peak tomorrow 17–20, no sun
  const input = (gridOff: Partial<GridOffConfig>): PlannerInput =>
    nightInput({
      nowMs: at(22),
      prices: mkPrices(44, hour => (hour >= 41 && hour < 44 ? 3 : 0.9)),
      socPercent: 95,
      capacityWh: 40_000,
      houseLoadWattsAt: () => 600,
      constraintTailHours: 6,
      knobs: knobsWith(gridOff, { baseline_feed_watts: 300, meter_calibration: DEFAULT_METER_CALIBRATION }),
    });
  const onGridRun = run(input({ auto_enabled: false }));
  const offGridRun = run(input(AUTO_ON));
  const keptWh = offGridRun.endSocWh - onGridRun.endSocWh;
  check(
    "no trades: the night off the grid ends with 45 W per off-grid hour more in the battery, over the discharge efficiency",
    offGridRun.offGridHours > 20 &&
      Math.abs(keptWh - (45 * offGridRun.offGridHours) / baseKnobs.discharge_efficiency) < 1e-6,
    `${offGridRun.offGridHours} h off, ${keptWh.toFixed(0)} Wh kept`
  );
  const onGrid = generatePlan(input({ auto_enabled: false }));
  const offGrid = generatePlan(input(AUTO_ON));
  check(
    "…which the peak sells (at least as much as on the grid)",
    offGrid.projection.plannedSellKwh >= onGrid.projection.plannedSellKwh &&
      offGrid.projection.plannedSellKwh - onGrid.projection.plannedSellKwh <= keptWh / 1000 + 0.1,
    `${onGrid.projection.plannedSellKwh} → ${offGrid.projection.plannedSellKwh} kWh`
  );
  const note = offGrid.notes.find(text => text.startsWith("Automatic grid-off:"));
  check(
    "…the note says how long it modelled off the grid",
    note !== undefined && !note.startsWith("Automatic grid-off: 0.0 h") && note.includes("drains 45 W less"),
    note
  );
  const ninetySecondsLead = generatePlan(input({ ...AUTO_ON, reconnect_before_window_minutes: 1.5 }));
  check(
    "…a lead of a minute and a half reads as 1.5 min in it",
    ninetySecondsLead.notes.some(text => text.includes("idle time up to 1.5 min before a window"))
  );
  check(
    "…and the auto-off plan has no note about it",
    !onGrid.notes.some(text => text.startsWith("Automatic grid-off"))
  );
}

// ---------- the solar refill's walk: the night drains 45 W less past the horizon too ----------
{
  const sunny = withSolar(cheapDayBeforeSunnyDaysInput(sunAfterHorizon(6000)));
  const feeding = { ...sunny, knobs: { ...sunny.knobs, baseline_feed_watts: 300 } };
  const autoOn = { ...feeding, knobs: { ...feeding.knobs, grid_off: AUTO_ON } };
  const horizonEndMs = buildSlots(feeding).at(-1)!.endMs;
  const valuation = { expectedSpot: 1, endEnergySekPerKwh: 2.29 };
  const refillOn = solarRefillFor(feeding, horizonEndMs, valuation);
  const refillAuto = solarRefillFor(autoOn, horizonEndMs, valuation);
  check(
    "the walk with automatic grid-off drains a little less, so the PV refills from a slightly lower start",
    refillOn !== undefined &&
      refillAuto !== undefined &&
      refillAuto.fromWh < refillOn.fromWh &&
      refillOn.fromWh - refillAuto.fromWh < 2500,
    `${refillOn?.fromWh.toFixed(0)} → ${refillAuto?.fromWh.toFixed(0)} Wh`
  );
  const noFeed = { ...sunny, knobs: { ...sunny.knobs, baseline_feed_watts: 0, grid_off_saving_watts: 0 } };
  const noFeedAuto = { ...noFeed, knobs: { ...noFeed.knobs, grid_off: AUTO_ON } };
  check(
    "…and with neither a feed nor a saving, exactly the same walk",
    JSON.stringify(solarRefillFor(noFeed, horizonEndMs, valuation)) ===
      JSON.stringify(solarRefillFor(noFeedAuto, horizonEndMs, valuation))
  );
}

finishSelftest();
