/**
 * Self-test of the quarter a reconnect falls inside (simulateGridOff.ts, simulate.ts): off the grid until the
 * reconnect, an ordinary idle quarter on it after. The energy balance and the night feed's credit by hand; leads of
 * 1, 1.5, 4, 15 (exactly on a quarter's boundary) and 20 min; the current quarter counted from now; the meter's terms at
 * the feed's real power, not its mean over the quarter; a battery that fills up or runs empty in it; a sell after it;
 * and the property behind it all: cutting the slots at the reconnects changes nothing.
 * Run from backend/ with:
 *   yarn node src/autoTrading/simulateGridOffSplitQuarter.selftest.ts
 */
import { buildSlots } from "./planner.ts";
import { simulate } from "./simulate.ts";
import { baseKnobs, check, finishSelftest, mkPrices } from "./plannerSelftestFixtures.ts";
import {
  allOf,
  at,
  AUTO_ON,
  gapsFor,
  knobsWith,
  near,
  nightInput,
  NO_VALUE,
  offGridShareBySlot,
  run,
  slotAt,
  window,
} from "./simulateGridOffSelftestFixtures.ts";
import { DEFAULT_METER_CALIBRATION } from "../grid/meterCalibrationBounds.ts";
import type { FixedWindow, PlannerInput, PlannerKnobs, SimResult } from "./planner.types.ts";

const MINUTE_H = 1 / 60;
const DISCHARGE = baseKnobs.discharge_efficiency;

/**
 * The dark night up to 02:15 with a buy window from 02:00, at this lead: off the grid from midnight until its
 * reconnect. The window is too small to fill the battery, so nothing but the quarters before it differs by the lead
 */
function beforeWindow(leadMinutes: number, rest: Partial<PlannerKnobs> = {}, overrides: Partial<PlannerInput> = {}) {
  return nightInput({
    fixedBuys: [window(2, 2.25, 1000)],
    prices: mkPrices(2.25, () => 1),
    knobs: knobsWith({ ...AUTO_ON, reconnect_before_window_minutes: leadMinutes }, rest),
    ...overrides,
  });
}

/** What the battery loses in slot slotIndex (DC Wh) */
function drainedWh(result: SimResult, slotIndex: number): number {
  return result.socAfterSlot[slotIndex - 1]! - result.socAfterSlot[slotIndex]!;
}

// ---------- the energy balance, by hand ----------
{
  // 01:45–02:00 with the reconnect at 01:56: 11 min at 500 + 100 + 350 − 45 = 905 W, then 4 min at 950 W, is
  // 165.917 + 63.333 = 229.25 Wh AC
  const result = run(beforeWindow(4));
  check(
    "4 min lead: the quarter before the window drains 11 min off the grid and 4 min on it (229.25 Wh AC)",
    near(drainedWh(result, slotAt(1.75)), 229.25 / DISCHARGE),
    drainedWh(result, slotAt(1.75)).toFixed(4)
  );
  check(
    "…the one before it is off the grid throughout",
    near(drainedWh(result, slotAt(1.5)), (905 / 4) * (1 / DISCHARGE))
  );
  check("…1 h 56 min off the grid in all", near(result.offGridHours, 1 + 56 * MINUTE_H), `${result.offGridHours} h`);
  // The feed earns in the last 4 min alone: 350 W × 4 min × (1 + bonus). Without a reconnect inside the quarter
  // (15 min lead) it earns the whole quarter
  const feedSek = (minutes: number) => ((350 * minutes) / 60 / 1000) * (1 + baseKnobs.sell_bonus_sek_per_kwh);
  check(
    "…and the night feed is credited for those 4 min, 11 less than with the whole quarter on the grid",
    near(run(beforeWindow(15)).revenueSek - result.revenueSek, feedSek(11), 1e-9)
  );
}

// ---------- leads of 1, 1.5, 4, 15 and 20 min ----------
{
  const expectedMinutes: { leadMinutes: number; secondLast: number; last: number }[] = [
    { leadMinutes: 1, secondLast: 15, last: 14 },
    { leadMinutes: 1.5, secondLast: 15, last: 13.5 },
    { leadMinutes: 4, secondLast: 15, last: 11 },
    // The reconnect exactly on the boundary: the quarter before it whole, the one after it on the grid
    { leadMinutes: 15, secondLast: 15, last: 0 },
    { leadMinutes: 20, secondLast: 10, last: 0 },
  ];
  const wholeQuarterOnGrid = run(beforeWindow(15));
  for (const { leadMinutes, secondLast, last } of expectedMinutes) {
    const input = beforeWindow(leadMinutes);
    const gaps = gapsFor(input);
    const shares = offGridShareBySlot(input);
    const result = run(input);
    check(
      `${leadMinutes} min lead: ${secondLast} and ${last} min off the grid in the last two quarters before the window`,
      near(gaps.offGridHours[slotAt(1.5)], secondLast * MINUTE_H, 1e-12) &&
        near(gaps.offGridHours[slotAt(1.75)], last * MINUTE_H, 1e-12) &&
        near(shares[slotAt(1.5)], secondLast / 15) &&
        near(shares[slotAt(1.75)], last / 15),
      shares.slice(slotAt(1.5), slotAt(2)).join(",")
    );
    // The battery keeps 45 W for each minute more off the grid; the window's own quarter stays on it
    const socBeforeWindow = result.socAfterSlot[slotAt(2) - 1]!;
    const keptWh = socBeforeWindow - wholeQuarterOnGrid.socAfterSlot[slotAt(2) - 1]!;
    check(
      "…the battery keeps 45 W for exactly those minutes, and the window's own quarter is on the grid",
      near(keptWh, (45 * (15 - leadMinutes) * MINUTE_H) / DISCHARGE) && allOf(gaps.offGridHours, 2, 2.25, 0),
      `${keptWh.toFixed(3)} Wh against a 15 min lead`
    );
  }
}

// ---------- the entry rule and the current quarter, from now ----------
{
  // 60 min off are needed: the 00:45 quarter has 71 min to the 01:56 reconnect, the 01:00 one 56
  const entry = gapsFor(beforeWindow(4)).entryAllowed;
  check(
    "the entry rule still counts from the quarter's start to the reconnect",
    entry[slotAt(0.75)] === true && entry[slotAt(1)] === false && entry[slotAt(1.75)] === false
  );
  const partial = (leadMinutes: number, windowAtHour: number, minOffMinutes: number) => {
    const input = nightInput({
      nowMs: at(0.1),
      fixedBuys: [window(windowAtHour, windowAtHour + 0.25, 1000)],
      prices: mkPrices(windowAtHour + 0.25, () => 1),
      knobs: knobsWith({
        ...AUTO_ON,
        reconnect_before_window_minutes: leadMinutes,
        auto_min_off_minutes: minOffMinutes,
      }),
    });
    return { shares: offGridShareBySlot(input), result: run(input) };
  };
  const whole = partial(4, 1.5, 60);
  check(
    "now 00:06, a window at 01:30: the 9 min left of the current quarter are off the grid, 80 min in all",
    near(whole.shares[0], 1) && near(whole.result.offGridHours, 80 * MINUTE_H),
    `${whole.result.offGridHours * 60} min`
  );
  const tooShort = partial(4, 0.25, 60);
  check("…a window at 00:15: too short a stretch, on the grid", near(tooShort.shares[0], 0));
  // auto_min_off_minutes is at least 15 at runtime, so only a test enters a stretch this short
  const split = partial(4, 0.25, 1);
  check(
    "a reconnect inside the current quarter counts from now: 00:06 to 00:11 is 5 of its 9 min",
    near(split.shares[0], 5 / 9) && near(split.result.offGridHours, 5 * MINUTE_H),
    `${split.shares[0]}`
  );
  const alreadyDue = partial(10, 0.25, 1);
  check("a reconnect before now: the current quarter is on the grid", near(alreadyDue.shares[0], 0));
}

// ---------- the meter's terms, the overflow, and the sell after it ----------
{
  // 350 W of feed reads 250 W and the meter counts ~50: its fixed terms take their full part of a 4 min feed too
  const calibrated = { meter_calibration: DEFAULT_METER_CALIBRATION };
  const feedOnlySek = (leadMinutes: number) => run(beforeWindow(leadMinutes, calibrated)).revenueSek;
  const noFeedSek = run(beforeWindow(4, { ...calibrated, baseline_feed_watts: 0 })).revenueSek;
  const wholeQuarterSek = feedOnlySek(15) - noFeedSek;
  check(
    "at the meter calibration 4 min of feed earn 4/15 of what a whole quarter's does",
    wholeQuarterSek > 0 && near(feedOnlySek(4) - noFeedSek, (wholeQuarterSek * 4) / 15, 1e-9),
    `${wholeQuarterSek.toFixed(5)} SEK a quarter`
  );

  // 89 % and 6 kW of PV: the 10 kWh battery fills up in the quarter before the window at 01:30
  const filling = (leadMinutes: number) =>
    run(
      beforeWindow(leadMinutes, calibrated, {
        nowMs: at(1.25),
        socPercent: 89,
        solarWattsAt: () => 6000,
        fixedBuys: [window(1.5, 2, 9000)],
        prices: mkPrices(2, () => 1),
        knobs: knobsWith(
          { ...AUTO_ON, reconnect_before_window_minutes: leadMinutes, auto_min_off_minutes: 1 },
          calibrated
        ),
      })
    );
  // PV − house − own draw is 5400 W on the grid, 5445 W off it: 14 of the 15 min off it add 45 W × 14 min
  const split = filling(1);
  const onGrid = filling(15);
  const extraWh = (45 * 14) / 60;
  check(
    "a battery that fills up in the split quarter overflows what it can't take, on and off the grid",
    split.offGridHours > 0 &&
      onGrid.offGridHours === 0 &&
      onGrid.autoExportWh > 0 &&
      near(split.autoExportWh - onGrid.autoExportWh, extraWh),
    `${split.autoExportWh.toFixed(1)} / ${onGrid.autoExportWh.toFixed(1)} Wh`
  );
  check(
    "…metered as a flow over the whole quarter, not squeezed into the minute after the reconnect",
    near(split.revenueSek, onGrid.revenueSek, 0.02),
    `${split.revenueSek.toFixed(4)} / ${onGrid.revenueSek.toFixed(4)} SEK`
  );

  // 8 % in the 10 kWh battery at 01:45, no feed: 11 min at 4000 + 500 − 200 W and 4 min at 4500 W ask 1088.33 Wh, a mean
  // of 4353.33 W. The 500 Wh above the 3 % emergency floor give 465 Wh AC, so 623.33 Wh (2493.33 W) come from the grid.
  // The meter counts its pass-through terms at that demand for the importing share of the quarter. The window is a
  // hold, which takes no meter correction, so the calibration changes nothing else
  const emptying = (rest: Partial<PlannerKnobs>) => {
    const input = nightInput({
      nowMs: at(1.75),
      socPercent: 8,
      houseLoadWattsAt: () => 4000,
      parasiticWatts: 500,
      fixedBuys: [window(2, 2.25, 100)],
      prices: mkPrices(2.25, () => 1),
      knobs: knobsWith(
        {
          ...AUTO_ON,
          reconnect_before_window_minutes: 4,
          auto_min_off_minutes: 1,
          min_soc_percent: 5,
          switch_on_soc_margin_percent: 1,
        },
        { hold_enabled: true, baseline_feed_watts: 0, grid_off_saving_watts: 200, ...rest }
      ),
    });
    const slots = buildSlots(input);
    const zeros = new Array<number>(slots.length).fill(0);
    return simulate(input, slots, zeros, [...zeros], { tailSpot: 1, endEnergySekPerKwh: 1 });
  };
  const empty = emptying(calibrated);
  const { import_draw_pass_through_watts, import_watts_per_kw_squared } = DEFAULT_METER_CALIBRATION;
  const meterExtraW =
    (2493.3333333 / 4353.3333333) * (import_draw_pass_through_watts + import_watts_per_kw_squared * 4.3533333333 ** 2);
  const importSekPerKwh = (1 + baseKnobs.buy_surcharges_sek_per_kwh) * baseKnobs.vat_multiplier;
  check(
    "a battery that runs empty in the split quarter: the meter's extra follows the quarter's mean demand",
    near(empty.offGridHours, 11 * MINUTE_H) &&
      near(empty.shortfallImportWh, 623.3333333, 1e-6) &&
      near(emptying({}).revenueSek - empty.revenueSek, ((meterExtraW * 0.25) / 1000) * importSekPerKwh, 1e-9),
    `${meterExtraW.toFixed(3)} W, ${empty.shortfallImportWh.toFixed(3)} Wh from the grid`
  );

  // The grid is back before the sell, and the night feed with it: the sell climbs from there whatever the lead
  const soldWh = (leadMinutes: number) =>
    run(beforeWindow(leadMinutes, { sell_ramp_minutes: 10 }, { fixedBuys: [], fixedSells: [window(2, 2.25, 6000)] }))
      .sellExportWh;
  check("a sell after the reconnect climbs from the night feed", soldWh(4) > 0 && soldWh(4) === soldWh(15));
}

// ---------- the property: slots cut at the reconnects simulate the same ----------
{
  const schedules: { fixedSells: FixedWindow[]; fixedBuys: FixedWindow[] }[] = [
    { fixedSells: [window(6, 7, 3000)], fixedBuys: [window(2, 3, 9000)] },
    { fixedSells: [window(9.5, 9.75, 1500)], fixedBuys: [window(4, 4.25, 100), window(5.5, 6, 100)] },
  ];
  let largestGapSek = 0;
  let largestGapWh = 0;
  let cutQuarters = 0;
  for (const schedule of schedules) {
    for (const leadMinutes of [1, 1.5, 2, 3, 4, 7, 14, 20, 33]) {
      const input = nightInput({
        ...schedule,
        capacityWh: 40_000,
        knobs: knobsWith(
          { ...AUTO_ON, reconnect_before_window_minutes: leadMinutes },
          { meter_calibration: DEFAULT_METER_CALIBRATION }
        ),
      });
      const slots = buildSlots(input);
      const leadMs = leadMinutes * 60_000;
      const reconnects = [...schedule.fixedSells, ...schedule.fixedBuys].map(fixed => fixed.startMs - leadMs);
      const cutSlots = slots.flatMap(slot => {
        const cutMs = reconnects.find(reconnectMs => reconnectMs > slot.startMs && reconnectMs < slot.endMs);
        if (cutMs === undefined) return [slot];
        cutQuarters++;
        const firstPartH = (cutMs - slot.startMs) / 3600_000;
        return [
          { ...slot, endMs: cutMs, durationH: firstPartH },
          { ...slot, startMs: cutMs, durationH: slot.durationH - firstPartH },
        ];
      });
      const zeros = (count: number) => new Array<number>(count).fill(0);
      const whole = simulate(input, slots, zeros(slots.length), zeros(slots.length), NO_VALUE);
      const cut = simulate(input, cutSlots, zeros(cutSlots.length), zeros(cutSlots.length), NO_VALUE);
      largestGapSek = Math.max(largestGapSek, Math.abs(whole.revenueSek - cut.revenueSek));
      largestGapWh = Math.max(
        largestGapWh,
        Math.abs(whole.endSocWh - cut.endSocWh),
        Math.abs(whole.offGridHours - cut.offGridHours)
      );
    }
  }
  check(
    `cutting the slots at the reconnects changes neither the revenue nor the battery (${cutQuarters} quarters cut)`,
    cutQuarters > 20 && largestGapSek < 1e-9 && largestGapWh < 1e-6,
    `${largestGapSek} SEK, ${largestGapWh} Wh`
  );
}

finishSelftest();
