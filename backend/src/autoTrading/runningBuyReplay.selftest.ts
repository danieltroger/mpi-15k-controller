/**
 * Replay a winter charge with an EV drawing most of the available power. Uses published SE3
 * quarter prices for 1 January 2027, an approximate winter load and a small midday PV yield.
 * All times in this fixture are Stockholm wall time on that day. No network or controller IO.
 */
import { DEFAULT_METER_CALIBRATION } from "../grid/meterCalibrationBounds.ts";
import { type ChargeHistory, observedChargeForPlan, recordChargeSample, SAMPLE_INTERVAL_MS } from "./observedCharge.ts";
import { baseKnobs, check, finishSelftest, HOUR_MS, seededRandom } from "./plannerSelftestFixtures.ts";
import { replanAroundRunningWindows } from "./replanAroundRunningWindows.ts";
import { evaluateReplan } from "./runningBuyRuntime.ts";
import { SLOT_MS } from "./slotDuration.ts";
import type { AutoTraderState } from "./autoTraderState.types.ts";
import type { PlannerInput } from "./planner.types.ts";

const MIDNIGHT = Date.parse("2027-01-01T00:00:00+01:00");
const BUY_START = at(0, 45);
const BUY_KEY = iso(BUY_START);
const INITIAL_END = at(4, 30);
const CAPACITY_WH = 63800;
const SETPOINT_W = 15000;
const SPOT = [
  0.84394, 0.6094, 0.53851, 0.47457, 0.58719, 0.55264, 0.53705, 0.49824, 0.57709, 0.55129, 0.55343, 0.50733, 0.54322,
  0.54277, 0.53155, 0.54714, 0.54356, 0.52022, 0.54928, 0.53402, 0.5218, 0.54815, 0.50475, 0.54053, 0.51181, 0.54322,
  0.55825, 0.57148, 0.53884, 0.57519, 0.63037, 0.69251, 0.59313, 0.65494, 0.674, 0.74478, 0.63789, 0.68589, 0.73738,
  0.77877, 0.66952, 0.72123, 0.74411, 0.7837, 0.71831, 0.76295, 0.77563, 0.80782, 0.73592, 0.72953, 0.75903, 0.76979,
  0.7007, 0.71786, 0.73098, 0.76553, 0.60143, 0.76901, 1.01824, 1.17527, 0.97809, 1.06625, 1.19703, 1.21218, 1.15082,
  1.16204, 1.15015, 1.13658, 1.12255, 1.13826, 1.13355, 1.13613, 1.09474, 1.07915, 1.00949, 1.00377, 0.99211, 0.97842,
  0.95565, 0.89721, 0.9773, 0.94152, 0.86435, 0.82105, 0.89733, 0.83451, 0.81612, 0.79907, 0.95419, 0.90204, 0.85941,
  0.8206, 0.84573, 0.81836, 0.78662, 0.73446,
];
const PRICES = SPOT.map((spot, index) => ({ spot, startMs: MIDNIGHT + index * SLOT_MS }));
const HOUSE_W = [
  400, 300, 300, 260, 300, 290, 300, 440, 580, 620, 660, 740, 700, 1100, 770, 790, 840, 930, 830, 810, 730, 700, 650,
  550,
];

type Owned = AutoTraderState["owned_entries"];

run();

function run() {
  const original = initialSchedule();
  const start = inputAt(at(1, 10), 9, 3400);
  // The manual fallback starts one minute early to keep charging uninterrupted. Only
  // removing it should make those hours available for an automatic extension.
  const manual = { startMs: at(4, 29), endMs: at(7, 45), watts: SETPOINT_W };
  const protectedBuy = decide({ ...start, fixedBuys: [manual] }, original);
  check(
    "the manual fallback covers the shortfall without interrupting the original charge",
    protectedBuy.end === INITIAL_END && !protectedBuy.schedule.buying[iso(manual.startMs)],
    protectedBuy.detail
  );
  const first = decide(start, original);
  for (const watts of [0, 1500]) {
    const heavyLoad = decide(
      {
        ...inputAt(at(1, 10), 9, watts),
        houseLoadWattsAt: ms => (ms < INITIAL_END ? 11000 : 500),
      },
      original
    );
    check(
      `a later refill cannot justify exhausting the reserve during an 11 kW load (${watts} W available)`,
      heavyLoad.end >= INITIAL_END,
      heavyLoad.detail
    );
  }
  check(
    "the first check extends a charge starved by an EV under its original key",
    first.apply && first.end >= at(7, 15) && first.end <= at(8, 30) && first.missingKwh > 35,
    first.detail
  );
  check(
    "a charge cut to 3.4 kW does not claim full setpoint energy",
    first.expectedKwh > 40 && first.expectedKwh < ((first.end - start.nowMs) / HOUR_MS) * 15 - 10,
    first.detail
  );

  const expensive = PRICES.map(slot => (slot.startMs >= INITIAL_END ? { ...slot, spot: 2.5 } : slot));
  const cliff = decide({ ...start, prices: expensive }, original);
  check(
    "no recovery at 2.50 SEK/kWh spot even when the battery would fall short",
    cliff.charges.every(w => w.endMs <= INITIAL_END),
    cliff.detail
  );
  const delayed = PRICES.map(slot =>
    slot.startMs < INITIAL_END || slot.startMs >= at(9, 0)
      ? slot
      : { ...slot, spot: slot.startMs < at(5, 30) ? 1.5 : 0.55 }
  );
  const pause = decide({ ...start, prices: delayed }, original);
  check(
    "a dear hour justifies pausing and resuming later",
    pause.apply &&
      pause.end === INITIAL_END &&
      pause.charges.every(w => w.endMs <= INITIAL_END || w.startMs >= at(5, 30)) &&
      pause.charges.some(w => w.startMs >= at(5, 30) && w.startMs < at(9, 0)),
    pause.detail
  );

  const taper = decide({ ...inputAt(at(4, 10), 90, 3200), buyTapering: true }, original);
  check("a taper does not earn an extension", !taper.apply || taper.end <= INITIAL_END, taper.detail);
  const stopped = inputAt(at(4, 10), 40, 3400);
  const atCutoff = decide(
    {
      ...stopped,
      knobs: { ...stopped.knobs, only_buy_below_soc: 40, start_buying_again_below_soc: 15 },
    },
    original
  );
  check(
    "at the runtime's 40% stop the planned charge cannot claim another morning of energy",
    atCutoff.end <= INITIAL_END &&
      atCutoff.expectedKwh === 0 &&
      atCutoff.charges.every(window => window.endMs <= INITIAL_END || window.startMs >= at(9, 0)),
    atCutoff.detail
  );
  const onTime = decide(inputAt(at(3, 40), 74, 15000), original);
  check("a paid-for final stretch survives after the shortfall is covered", onTime.end >= INITIAL_END, onTime.detail);

  const late = driveUntil(at(4, 20));
  const early = driveUntil(at(2, 0));
  check(
    "the later unplug recovers the missed energy without a stop and restart",
    late.soc >= 88 && late.end > INITIAL_END && late.end <= at(8, 30) && late.gaps === 0,
    late.detail
  );
  check(
    "an earlier unplug drops the excess quarters",
    early.end < late.end && early.soc >= 88 && early.gaps === 0,
    early.detail
  );
  const normal = driveUntil(at(0, 0));
  check(
    "normal power with noise does not flap or end the original buy early",
    normal.gaps === 0 && normal.edits <= 1 && normal.end >= INITIAL_END && normal.end <= at(4, 45),
    normal.detail
  );
  for (const amplitude of [1, 250]) {
    const jitter = driveUntil(at(0, 0), amplitude);
    check(
      `alternating 12,750 ± ${amplitude} W each quarter does not repeatedly stretch and shrink the running window`,
      jitter.gaps === 0 && jitter.shortened === 0 && jitter.edits <= 3 && jitter.soc >= 88,
      jitter.detail
    );
  }
  finishSelftest();
}

function inputAt(nowMs: number, socPercent: number, limitW: number): PlannerInput {
  return {
    nowMs,
    prices: PRICES,
    socPercent,
    capacityWh: CAPACITY_WH,
    parasiticWatts: -49,
    constraintTailHours: 18,
    houseLoadWattsAt: ms => HOUSE_W[Math.floor((ms - MIDNIGHT) / HOUR_MS) % 24],
    solarWattsAt: ms => Math.max(0, 500 - 250 * Math.abs((((ms - MIDNIGHT) / HOUR_MS) % 24) - 12)),
    fixedBuys: [],
    fixedSells: [],
    buyVetoWindows: [],
    sellVetoWindows: [],
    runningBuyReplanEnabled: true,
    observedChargeLimit: { watts: limitW, untilMs: nowMs + 4 * HOUR_MS },
    committedBuy: { targetSocPercent: 91.4, validUntilMs: at(24, 0) },
    expectedSpot: { source: "forecast", expectedSpot: 1.421, detail: "winter outlook" },
    knobs: {
      ...baseKnobs,
      max_buy_power_watts: SETPOINT_W,
      only_buy_below_soc: 200,
      start_buying_again_below_soc: 191,
      planner_soc_floor_percent: 10,
      planner_soc_floor_sunny_percent: 7,
      runtime_soc_floor_percent: 5,
      emergency_soc_floor_percent: 5,
      min_sell_spot_sek_per_kwh: 0.8,
      min_gain_sek_per_slot: 0.5,
      min_buy_saving_sek_per_kwh: 0.25,
      min_window_minutes: 15,
      allow_arbitrage_buying: true,
      terminal_value_mode: "forecast",
      terminal_value_min_saving_sek_per_kwh: 1,
      baseline_feed_watts: 300,
      hold_enabled: true,
      hold_overhead_watts: 170,
      grid_off: { ...baseKnobs.grid_off, auto_enabled: true, min_soc_percent: 5, reconnect_before_window_minutes: 4 },
      grid_off_saving_watts: 100,
      meter_calibration: DEFAULT_METER_CALIBRATION,
      sell_ramp_minutes: 10,
      fragmentation_tolerance_sek_per_window: 0.2,
      opportunistic_replan_min_gain_sek: 2,
    },
  };
}

function initialSchedule(): Owned {
  return {
    selling: {},
    buying: {
      [BUY_KEY]: { end_time: iso(INITIAL_END), charging_power: SETPOINT_W },
      [iso(INITIAL_END)]: { end_time: iso(at(14, 45)), charging_power: 100 },
      [iso(at(18, 30))]: { end_time: iso(at(24, 0)), charging_power: 100 },
    },
  };
}

function decide(input: PlannerInput, owned: Owned) {
  const running: Owned = { selling: {}, buying: { [BUY_KEY]: owned.buying[BUY_KEY] } };
  const { result, keepOwned } = replanAroundRunningWindows(input, running);
  const gate = evaluateReplan({ input, owned, result, keepOwned, gainGateSek: 2, nowMs: input.nowMs });
  const next: Owned = { selling: { ...keepOwned.selling }, buying: { ...keepOwned.buying } };
  for (const window of result.buys)
    next.buying[iso(window.startMs)] = { end_time: iso(window.endMs), charging_power: window.watts };
  for (const window of result.sells)
    next.selling[iso(window.startMs)] = { end_time: iso(window.endMs), power_watts: window.watts };
  const charges = result.buys.filter(w => !w.hold);
  const expectedKwh = charges.find(w => w.startMs === BUY_START)?.expectedKwh ?? 0;
  const schedule = gate.apply ? next : owned;
  const end = Date.parse(schedule.buying[BUY_KEY]?.end_time ?? "");
  const detail = JSON.stringify({
    end: clock(end),
    gain: gate.gainSek,
    missing: gate.missingKwh,
    reason: gate.reason,
    buys: charges.map(w => [clock(w.startMs), clock(w.endMs), w.expectedKwh]),
  });
  return { apply: gate.apply, schedule, end, expectedKwh, charges, missingKwh: gate.missingKwh, detail };
}

/** Sample every 30 s as the controller does, so the median, hysteresis and unplug lag all reach the replan. */
function driveUntil(unplugAt: number, thresholdJitterW = 0) {
  const random = seededRandom(17);
  let history: ChargeHistory = { samples: [] };
  let owned = initialSchedule();
  let end = INITIAL_END;
  let soc = 7.7;
  let gaps = 0;
  let shortened = 0;
  const edits: string[] = [];
  for (let tick = BUY_START; tick < at(9, 0) && tick < end; tick += SAMPLE_INTERVAL_MS) {
    const limited = tick < unplugAt;
    const watts = thresholdJitterW
      ? 12750 + (Math.floor((tick - MIDNIGHT) / SLOT_MS) % 2 ? thresholdJitterW : -thresholdJitterW)
      : (limited ? 3400 : 14600) + (random() - 0.5) * 250;
    const live = { atMs: tick, watts, tapering: false };
    history = recordChargeSample(history, live, SETPOINT_W);
    if ((tick - MIDNIGHT) % SLOT_MS === 10 * 60000 && tick >= at(1, 10)) {
      const observed = observedChargeForPlan(history, live, 4);
      if (!observed.observedChargeLimit) throw new Error("Missing observation after warmup");
      const proposal = decide({ ...inputAt(tick, soc, watts), ...observed }, owned);
      if (proposal.end < end) shortened++;
      if (proposal.end !== end) edits.push(clock(tick) + "->" + clock(proposal.end));
      owned = proposal.schedule;
      end = proposal.end;
      if (
        !Number.isFinite(end) ||
        end <= tick ||
        Object.entries(owned.buying).some(([start, entry]) => entry.charging_power > 300 && Date.parse(start) > end)
      )
        gaps++;
    }
    const actualWatts = thresholdJitterW ? 12750 : limited ? 3400 : SETPOINT_W;
    soc = Math.min(100, soc + ((actualWatts * 0.95 * SAMPLE_INTERVAL_MS) / HOUR_MS / CAPACITY_WH) * 100);
  }
  return {
    soc,
    end,
    gaps,
    shortened,
    edits: edits.length,
    detail: JSON.stringify({ soc, end: clock(end), gaps, edits }),
  };
}

function at(hour: number, minute: number) {
  return MIDNIGHT + hour * HOUR_MS + minute * 60000;
}
function iso(ms: number) {
  return new Date(ms).toISOString();
}
function clock(ms: number) {
  return Number.isFinite(ms) ? iso(ms + HOUR_MS).slice(11, 16) : "no original key";
}
