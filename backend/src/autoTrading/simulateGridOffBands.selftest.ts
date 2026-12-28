/**
 * Self-test of the planner's automatic grid-off SOC bands (simulateGridOff.ts), carried through simulate's loop:
 * entering from the floor + margin up to below resume, staying from the floor up to below full: the 12 % left after
 * an evening sell, the rising 90–95 % side, a battery falling from full, a window ending a stretch.
 * Run from backend/ with:
 *   yarn node src/autoTrading/simulateGridOffBands.selftest.ts
 */
import { offGridSocBands } from "./simulateGridOff.ts";
import { check, finishSelftest, mkPrices } from "./plannerSelftestFixtures.ts";
import {
  allOf,
  at,
  AUTO_ON,
  knobsWith,
  near,
  nightInput,
  offGridBySlot,
  offGridShareBySlot,
  run,
  slotAt,
  window,
} from "./simulateGridOffSelftestFixtures.ts";
import type { PlannerInput } from "./planner.types.ts";

// ---------- the switch's hysteresis, carried through the loop ----------
{
  // The default night drains 1.02 kW (500 + 100 + 350 feed, over 0.93) on the grid: ~2.6 pp a quarter of 10 kWh
  const falling = offGridBySlot(nightInput({ socPercent: 50 }));
  check("a night from 50 %: off the grid from the first quarter", falling[0] === true && falling[1] === true);
  // 95.5 → 92.95 → 90.4 → 87.85 %
  const fromFull = offGridBySlot(nightInput({ socPercent: 95.5 }));
  check(
    "falling from 95.5 %: on the grid (feeding) while a quarter starts at 90 % or more, off from the first below",
    fromFull.slice(0, 3).every(slot => slot === false) && fromFull[3] === true,
    fromFull.slice(0, 5).join(",")
  );
  // Until the emergency floor (3 %), where the change no longer tells: undefined
  const low = offGridBySlot(nightInput({ socPercent: 12, prices: mkPrices(2, () => 1) }));
  check(
    "12 % at night: never off (switching off needs 10 + 5 %)",
    low.slice(0, 3).every(slot => slot === false) && !low.includes(true),
    low.join(",")
  );
  const throughFloor = offGridBySlot(nightInput({ socPercent: 16, prices: mkPrices(3, () => 1) }));
  const firstOnAgain = throughFloor.indexOf(false);
  const socAtReconnect = run(nightInput({ socPercent: 16, prices: mkPrices(3, () => 1) })).socAfterSlot[
    firstOnAgain - 1
  ]!;
  check(
    "16 %: off from the start, through 15 %, and back on only once a quarter starts below 10 %",
    throughFloor[0] === true &&
      firstOnAgain > 1 &&
      throughFloor.slice(0, firstOnAgain).every(slot => slot === true) &&
      socAtReconnect < 1000 &&
      socAtReconnect >= 1000 - 260,
    `${throughFloor.join(",")}; ${socAtReconnect.toFixed(0)} Wh at the reconnect`
  );

  // The 12 % an evening sell leaves: 30 % at 18:00, a 6 kW sell 18:00–18:15 takes (6000 + 600) / 0.93 / 4 ≈ 1.77 kWh
  const afterSell: PlannerInput = nightInput({
    nowMs: at(18),
    prices: mkPrices(30, () => 1),
    socPercent: 30,
    fixedSells: [window(18, 18.25, 6000)],
    knobs: knobsWith(AUTO_ON, { runtime_soc_floor_percent: 5 }),
  });
  const afterSellSlots = offGridBySlot(afterSell);
  const afterSellSoc = run(afterSell).socAfterSlot[0]! / 100;
  check(
    "a sell leaving 10–15 %: the rest of the night on the grid (the runtime says 'battery 12 % < 15 %')",
    afterSellSoc >= 10 &&
      afterSellSoc < 15 &&
      afterSellSlots.slice(1, 4).every(slot => slot === false) &&
      !afterSellSlots.slice(1).includes(true),
    `${afterSellSoc.toFixed(1)} % after the sell; ${afterSellSlots.slice(1, 5).join(",")}`
  );
  const smallMargin = offGridBySlot({
    ...afterSell,
    knobs: knobsWith({ ...AUTO_ON, switch_on_soc_margin_percent: 1 }, { runtime_soc_floor_percent: 5 }),
  });
  check("…which a 1 % margin would switch off at once", smallMargin[1] === true, smallMargin.slice(1, 4).join(","));

  // Rising on PV: 85 % with 1.1 kW of PV from 10:00, ~1.2 pp a quarter (no feed: the PV covers the house + 380 W)
  const rising: PlannerInput = nightInput({
    nowMs: at(10),
    prices: mkPrices(14, () => 1),
    socPercent: 85,
    solarWattsAt: () => 1100,
  });
  const risingSlots = offGridBySlot(rising);
  const risingSoc = run(rising).socAfterSlot;
  const crossedFull = risingSoc.findIndex(socWh => socWh >= 9500);
  const offAbove90 = risingSlots.filter(
    (slot, slotIndex) => slot && slotIndex > 0 && risingSoc[slotIndex - 1]! >= 9000
  );
  check(
    "rising on PV from 85 %: off through 90–95 %, back on from the quarter starting at 95 % (so the PV exports)",
    crossedFull > 4 &&
      offAbove90.length >= 3 &&
      risingSlots.slice(0, crossedFull + 1).every(slot => slot === true) &&
      risingSlots[crossedFull + 1] === false,
    `${risingSlots.slice(0, crossedFull + 3).join(",")}; 95 % after quarter ${crossedFull}, ${offAbove90.length} off quarters starting at 90–95 %`
  );
  check(
    "…and on the grid it stays: the battery never comes back below 90 %",
    risingSlots.slice(crossedFull + 1).every(slot => slot === false || slot === undefined)
  );

  // Entering late in a gap: from 95.5 % the band is reached at 00:30; a window at 01:30 leaves 50 min of it
  const lateEntry = offGridBySlot(nightInput({ socPercent: 95.5, fixedBuys: [window(1.5, 2, 9000)] }));
  check(
    "the stretch counts from where the battery enters the band: 00:30 to the 01:20 reconnect is too short",
    allOf(lateEntry, 0, 1.25, false),
    lateEntry.slice(0, 6).join(",")
  );
  // A small sell 03:00–04:00 from 89 %, so the battery is still in the band after it (~45 %)
  const windowEndsIt = offGridShareBySlot(
    nightInput({ socPercent: 89, fixedSells: [window(3, 4, 1000)], prices: mkPrices(6, () => 1) })
  );
  check(
    "a window ends the stretch at its reconnect (5 min into the quarter before it) and a new one starts after it",
    near(windowEndsIt[slotAt(2.5)], 1) && near(windowEndsIt[slotAt(2.75)], 5 / 15) && near(windowEndsIt[slotAt(4)], 1),
    windowEndsIt.join(",")
  );
  const bands = offGridSocBands(AUTO_ON, 10_000);
  check(
    "the thresholds in Wh: enter 1500 up to below 9000, stay 1000 up to below 9500",
    bands.enterFromWh === 1500 && bands.enterBelowWh === 9000 && bands.stayFromWh === 1000 && bands.stayBelowWh === 9500
  );
}

finishSelftest();
