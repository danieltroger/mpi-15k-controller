/**
 * Self-test of the hold pass's run search (holdRunSearch.ts): the 2026-12-28 night, where with automatic grid-off no
 * quarter paid for a window of its own but the cheap stretch did; dear hours a run grew past come out again unless the
 * window has to go through them; a run never breaches the reserve further than not trading; user windows, vetoes and
 * price-feed gaps end a run; and on random plans the pass is never worth less than its quarter-by-quarter search alone
 * (what it was before the runs), within its budget and by the same rules. Run from backend/ with:
 *   yarn node src/autoTrading/holdRunSearch.selftest.ts
 */
import { allocateHolds, holdQuarterByQuarter } from "./holdAllocation.ts";
import { acceptHoldRuns } from "./holdRunSearch.ts";
import { holdGridImportKwh, holdRuns, slotHoldable, type HoldPass } from "./holdSlots.ts";
import { buildSlots, generatePlan, SLOT_MS } from "./planner.ts";
import { resolveRunningHold } from "./runningHold.ts";
import { simulate } from "./simulate.ts";
import {
  baseKnobs,
  check,
  finishSelftest,
  HOUR_MS,
  mkPrices,
  seededRandom,
  testDayStartMs,
  withTerminalValue,
} from "./plannerSelftestFixtures.ts";
import type { AllocationContext, FixedWindow, PlannerInput, SimResult } from "./planner.types.ts";

const EXPECTED_SPOT = 0.6;
const NIGHT_SPOT = 0.28;
/** What withTerminalValue's plans value a DC kWh at the end at (terminalValue.ts): 0.9 × 0.93 × (0.6 + 1.186) × 1.25 */
const END_ENERGY_SEK_PER_KWH = 1.87;
/** The hold pass's budget (holdAllocation.ts' HOLD_PASS_TRIALS) */
const PASS_TRIALS = 400;

// ---------- 2026-12-28: a flat cheap night, a low house load, automatic grid-off: no quarter pays alone, the night does ----------
{
  const input = cheapNight();
  const quarters = passFor(input);
  const withoutHoldsSek = quarters.current.revenueSek;
  holdQuarterByQuarter(quarters);
  check(
    "cheap night: quarter by quarter nothing holds",
    holdRuns(quarters.context).length === 0,
    `(${describeRuns(quarters.context)})`
  );
  const runs = passFor(input);
  const result = allocateHolds(runs.context, runs.current).result;
  check(
    "cheap night: the runs hold it, 00:00–06:00 in one window",
    describeRuns(runs.context) === "24.00–30.00",
    `(${describeRuns(runs.context)})`
  );
  check(
    "cheap night: and the plan is worth more",
    result.revenueSek > withoutHoldsSek + 0.3,
    `(+${(result.revenueSek - withoutHoldsSek).toFixed(2)} SEK)`
  );
  const plan = generatePlan(input);
  check(
    "cheap night: generatePlan writes it as one hold window of 6 h",
    plan.buys.length === 1 && plan.buys[0].hold === true && plan.buys[0].endMs - plan.buys[0].startMs === 6 * HOUR_MS,
    `(${plan.notes.join(" | ")})`
  );
  const holdsOff = passFor(cheapNight({ hold_enabled: false }));
  check(
    "hold_enabled off: the pass hands the plan back untouched",
    allocateHolds(holdsOff.context, holdsOff.current).result === holdsOff.current &&
      holdsOff.context.slots.every(slot => slot.holdW === 0)
  );
}

// ---------- Quarters that don't pay inside a run ----------
{
  const noBridge = { hold_bridge_minutes: 0 };
  const hill = (fromHour: number, toHour: number, spot: number) => (hour: number) =>
    hour >= fromHour && hour < toHour ? spot : undefined;
  const longHill = heldBy(cheapNight(noBridge, { spotAt: hill(26, 28, 0.8) }));
  check("a dear stretch of 2 h: a window on each side of it", longHill === "24.00–26.00, 28.00–30.00", `(${longHill})`);
  // Growing past the dear hours pays, but a window of its own beyond them pays more. They do gain a little, less than
  // the margin on what they draw, so only counting the margin takes them out
  const overHill = heldBy(cheapNight(noBridge, { spotAt: hill(26, 27.5, 0.43) }));
  check("dear hours a run grew past come out again", overHill === "24.00–26.00, 27.50–30.00", `(${overHill})`);
  const smallHill = heldBy(cheapNight(noBridge, { spotAt: hill(27, 27.25, 0.36) }));
  check(
    "a quarter slightly too dear: held through, a second window costs more",
    smallHill === "24.00–30.00",
    smallHill
  );
  const dearQuarter = heldBy(cheapNight(noBridge, { spotAt: hill(27, 27.25, 2) }));
  check("a quarter far too dear: the window splits", dearQuarter === "24.00–27.00, 27.25–30.00", `(${dearQuarter})`);
  const splitAt = { spotAt: hill(27, 27.25, 1.2) };
  const split = heldBy(cheapNight(noBridge, splitAt));
  const bridged = heldBy(cheapNight({}, splitAt));
  check(
    "a short gap runs leave is bridged like any (hold_bridge_minutes)",
    split === "24.00–27.00, 27.25–30.00" && bridged === "24.00–30.00",
    `(${split} without bridging, ${bridged} with)`
  );
  // A tolerance far above what the night gains: bridging a very dear quarter would cost more than the runs brought in
  const costlyBridge = passFor(
    cheapNight({ fragmentation_tolerance_sek_per_window: 5 }, { spotAt: hill(27, 27.25, 10) })
  );
  const bridgedPlan = allocateHolds(costlyBridge.context, costlyBridge.current).result;
  check(
    "bridging after the runs never costs more than they gained, whatever the tolerance",
    describeRuns(costlyBridge.context) === "24.00–27.00, 27.25–30.00" &&
      bridgedPlan.revenueSek > costlyBridge.current.revenueSek,
    `(${describeRuns(costlyBridge.context)}, ${(bridgedPlan.revenueSek - costlyBridge.current.revenueSek).toFixed(2)} SEK)`
  );
}

// ---------- Holds the quarter-by-quarter search left more than auto_min_off_minutes apart ----------
{
  // Three half hours cheap enough to hold alone, 90 min apart: off the grid in between until something fills the gap whole
  const cheapHalfHour = (hour: number) => (hour >= 24 && hour < 30 && hour % 2 < 0.5 ? -0.3 : undefined);
  const input = cheapNight({}, { spotAt: cheapHalfHour });
  const quarters = passFor(input);
  holdQuarterByQuarter(quarters);
  const apart = describeRuns(quarters.context);
  const joined = heldBy(input);
  check(
    "holds 90 min apart, past hold_bridge_minutes: a run joins them into one window",
    apart.split(", ").length === 3 && joined === "24.00–30.00",
    `(${apart} → ${joined})`
  );
}

// ---------- The reserve floor and the budget ----------
{
  // An empty battery and a hold that takes 40 W out of it: cheaper than idling, which imports the night feed too, but
  // every quarter drains the battery further below the floor than not trading at all
  const empty = passFor({ ...cheapNight({ hold_net_dc_in_watts: -40 }), socPercent: 5 });
  const emptyResult = allocateHolds(empty.context, empty.current).result;
  check(
    "a run that would breach the reserve further than without trades isn't held",
    empty.context.feasibleVsBase(emptyResult) && holdRuns(empty.context).length === 0,
    `(${describeRuns(empty.context)}, breach ${empty.current.violationWh.toFixed(0)} → ${emptyResult.violationWh.toFixed(0)} Wh·slots)`
  );
  // No quarter pays, so nothing is left to search once the growth over the only stretch was cut short
  const outOfBudget = passFor(cheapNight({}, { nightSpot: 0.6 }));
  outOfBudget.trialsLeft = 3;
  acceptHoldRuns(outOfBudget);
  check("a growth cut short by the budget says so", outOfBudget.budgetCut && outOfBudget.trialsLeft === 0);
}

// ---------- What ends a run ----------
{
  const from = (hour: number, toHour: number, watts: number): FixedWindow => ({
    startMs: testDayStartMs + hour * HOUR_MS,
    endMs: testDayStartMs + toHour * HOUR_MS,
    watts,
  });
  const vetoed = heldBy({ ...cheapNight(), buyVetoWindows: [from(26, 28, 0)] });
  check("a buy veto splits the run", vetoed === "24.00–26.00, 28.00–30.00", `(${vetoed})`);
  const userBuy = heldBy({ ...cheapNight(), fixedBuys: [from(26, 27, 3000)] });
  check("the user's buy window: held up to it and from it on", userBuy === "24.00–26.00, 27.00–30.00", `(${userBuy})`);
  const feedGap = cheapNight();
  feedGap.prices = feedGap.prices.filter(price => price.startMs !== testDayStartMs + 27 * HOUR_MS);
  const gapRuns = heldBy(feedGap);
  check("a gap in the price feed ends a run", gapRuns === "24.00–27.00, 27.25–30.00", `(${gapRuns})`);
  const tooShort = heldBy(cheapNight({ hold_min_window_minutes: 720 }));
  check("a 12 h minimum: the 6 h night isn't held", tooShort === "", `(${tooShort})`);
}

// ---------- Random plans: never worth less than the quarter-by-quarter search, by the same rules and budget ----------
{
  const random = seededRandom(20261228);
  const caseCount = 400;
  let better = 0;
  let gainedSek = 0;
  let worstSek = Infinity;
  let mostTrials = 0;
  const broken: string[] = [];
  for (let caseIndex = 0; caseIndex < caseCount; caseIndex++) {
    const input = randomInput(random);
    const trades = randomTrades(random);
    const quarters = passFor(input, trades);
    const freeBefore = quarters.context.slots.map((_, slotIndex) => slotHoldable(quarters.context, slotIndex));
    holdQuarterByQuarter(quarters);
    const heldBefore = heldSlots(quarters.context);
    const quarterValueSek = quarters.current.revenueSek;

    const whole = passFor(input, trades);
    const outcome = allocateHolds(whole.context, whole.current);
    const changeSek = outcome.result.revenueSek - quarterValueSek;
    worstSek = Math.min(worstSek, changeSek);
    gainedSek += changeSek;
    if (changeSek > 1e-9) better++;
    const fail = (what: string) => broken.push(`case ${caseIndex}: ${what}`);
    if (!(changeSek >= 0)) fail(`worth ${changeSek} SEK less`);
    const { slots, sellW, buyW, valuation, feasibleVsBase } = whole.context;
    if (Math.abs(simulate(input, slots, sellW, buyW, valuation).revenueSek - outcome.result.revenueSek) > 1e-9) {
      fail("the result isn't the held schedule's");
    }
    if (!feasibleVsBase(outcome.result)) fail("infeasible");
    if (heldSlots(whole.context).some(slotIndex => !freeBefore[slotIndex])) fail("holds a quarter it may not");
    const windowMinutes = holdRuns(whole.context)
      .filter(run => !(run[0] === 0 && input.runningHold))
      .map(run => (slots[run[run.length - 1]].endMs - slots[run[0]].startMs) / 60_000);
    if (windowMinutes.some(minutes => minutes < input.knobs.hold_min_window_minutes))
      fail("a window under the minimum");

    // The runs alone, without the bridging after them: the margin on every kWh they add, inside the budget
    acceptHoldRuns(quarters);
    mostTrials = Math.max(mostTrials, PASS_TRIALS - quarters.trialsLeft);
    if (quarters.trialsLeft < 0) fail("over the budget");
    const addedSlots = heldSlots(quarters.context).filter(slotIndex => !heldBefore.includes(slotIndex));
    const marginSek = input.knobs.hold_margin_sek_per_kwh * holdGridImportKwh(quarters.context, addedSlots);
    if (quarters.current.revenueSek - quarterValueSek < marginSek - 1e-9) fail("the runs miss the margin");
    if (heldBefore.some(slotIndex => quarters.context.slots[slotIndex].holdW === 0)) fail("a run took a hold away");
  }
  check(`${caseCount} random plans: every rule holds`, broken.length === 0, `(${broken.slice(0, 5).join("; ")})`);
  check(`${caseCount} random plans: never worth less than quarter by quarter`, worstSek >= 0, `(worst ${worstSek})`);
  check(
    `${caseCount} random plans: worth more in many`,
    better >= caseCount / 5,
    `(${better} plans, +${(gainedSek / caseCount).toFixed(2)} SEK a plan, at most ${mostTrials} simulations)`
  );
}

finishSelftest();

/**
 * 18:00, 60 % SOC, a 285 W house, automatic grid-off with the live settings and saving 100 W; NIGHT_SPOT
 * 00:00–06:00 and 0.6 SEK otherwise, at a 0.6 SEK expected spot. A night quarter pays 0.007 SEK beyond the margin,
 * less than a window's reconnect costs whether that takes a whole quarter or 4 minutes off the grid
 */
function cheapNight(
  knobs: Partial<PlannerInput["knobs"]> = {},
  { spotAt, nightSpot = NIGHT_SPOT }: { spotAt?: (hour: number) => number | undefined; nightSpot?: number } = {}
): PlannerInput {
  return withTerminalValue(
    {
      nowMs: testDayStartMs + 18 * HOUR_MS,
      prices: mkPrices(48, hour => spotAt?.(hour) ?? (hour >= 24 && hour < 30 ? nightSpot : 0.6)),
      solarWattsAt: () => 0,
      houseLoadWattsAt: () => 285,
      parasiticWatts: 0,
      socPercent: 60,
      capacityWh: 65000,
      constraintTailHours: 18,
      fixedSells: [],
      fixedBuys: [],
      sellVetoWindows: [],
      buyVetoWindows: [],
      knobs: {
        ...baseKnobs,
        planner_soc_floor_percent: 10,
        planner_soc_floor_sunny_percent: 7,
        emergency_soc_floor_percent: 5,
        baseline_feed_watts: 300,
        meter_calibration: { ...baseKnobs.meter_calibration, feed_in_setpoint_shortfall_watts: 300 },
        fragmentation_tolerance_sek_per_window: 0.2,
        terminal_value_min_saving_sek_per_kwh: 1,
        hold_enabled: true,
        hold_overhead_watts: 170,
        grid_off_saving_watts: 100,
        grid_off: {
          ...baseKnobs.grid_off,
          auto_enabled: true,
          min_soc_percent: 5,
          switch_on_soc_margin_percent: 3,
          reconnect_before_window_minutes: 4,
        },
        ...knobs,
      },
    },
    EXPECTED_SPOT
  );
}

/** A hold pass over the input's slots as generatePlan sets it up after the trades, nothing held yet */
function passFor(plannerInput: PlannerInput, trades: { sellW: number; buyW: number }[] = []): HoldPass {
  const { input } = resolveRunningHold(plannerInput);
  const slots = buildSlots(input);
  const free = slots.map(slot => slot.spot !== undefined && slot.fixedBuyW === 0 && slot.fixedSellW === 0);
  const sellW = slots.map((_, slotIndex) => (free[slotIndex] ? trades[slotIndex]?.sellW ?? 0 : 0));
  const buyW = slots.map((_, slotIndex) => (free[slotIndex] ? trades[slotIndex]?.buyW ?? 0 : 0));
  const valuation = { tailSpot: EXPECTED_SPOT, endEnergySekPerKwh: END_ENERGY_SEK_PER_KWH };
  const current = simulate(input, slots, sellW, buyW, valuation);
  const feasibleVsBase = (result: SimResult) => result.violationWh <= current.violationWh + 1;
  const context: AllocationContext = { input, slots, sellW, buyW, valuation, feasibleVsBase };
  return { context, current, trialsLeft: PASS_TRIALS, budgetCut: false };
}

/** The windows the whole pass holds, in hours from testDayStartMs */
function heldBy(input: PlannerInput): string {
  const pass = passFor(input);
  allocateHolds(pass.context, pass.current);
  return describeRuns(pass.context);
}

function describeRuns(context: AllocationContext): string {
  const hourOf = (ms: number) => ((ms - testDayStartMs) / HOUR_MS).toFixed(2);
  return holdRuns(context)
    .map(run => `${hourOf(context.slots[run[0]].startMs)}–${hourOf(context.slots[run[run.length - 1]].endMs)}`)
    .join(", ");
}

function heldSlots(context: AllocationContext): number[] {
  return context.slots.flatMap((slot, slotIndex) => (slot.holdW > 0 ? [slotIndex] : []));
}

/** A day of random prices, load and PV around cheapNight's, with now and then a veto, a feed gap or a running hold */
function randomInput(random: () => number): PlannerInput {
  const between = (low: number, high: number) => low + random() * (high - low);
  const pick = (values: number[]) => values[Math.floor(random() * values.length)];
  const nightSpot = between(-0.1, 0.4);
  const daySpot = between(0.2, 1.2);
  const jitterSek = pick([0, 0.02, 0.15]);
  const nightHouseW = between(150, 900);
  const dayHouseW = between(300, 1500);
  const pvPeakW = pick([0, 0, 1500, 5000]);
  const input = cheapNight({
    hold_margin_sek_per_kwh: pick([0, 0.1, 0.2, 0.3]),
    hold_min_window_minutes: pick([15, 30, 60, 120]),
    hold_bridge_minutes: pick([0, 30, 60]),
    grid_off_saving_watts: between(0, 150),
  });
  const night = (hour: number) => hour % 24 < 6 || hour % 24 >= 23;
  input.knobs.grid_off = { ...input.knobs.grid_off, auto_enabled: random() < 0.8 };
  input.prices = mkPrices(48, hour => (night(hour) ? nightSpot : daySpot) + jitterSek * (random() - 0.5));
  input.houseLoadWattsAt = ms => (night((ms - testDayStartMs) / HOUR_MS) ? nightHouseW : dayHouseW);
  input.solarWattsAt = ms => pvPeakW * Math.max(0, 1 - Math.abs((((ms - testDayStartMs) / HOUR_MS) % 24) - 12) / 4);
  input.nowMs = testDayStartMs + Math.floor(between(0, 26) * 60) * 60_000;
  input.socPercent = pick([between(5, 15), between(15, 90), between(90, 100)]);
  if (random() < 0.3) {
    const vetoStartMs = input.nowMs + between(0, 16) * HOUR_MS;
    input.buyVetoWindows = [{ startMs: vetoStartMs, endMs: vetoStartMs + between(0.25, 3) * HOUR_MS }];
  }
  if (random() < 0.2) {
    const gapIndex = Math.floor(random() * input.prices.length);
    input.prices = input.prices.filter((_, priceIndex) => priceIndex !== gapIndex);
  }
  if (random() < 0.3) {
    const startMs = Math.floor(input.nowMs / SLOT_MS) * SLOT_MS - SLOT_MS;
    input.runningHold = { startMs, endMs: startMs + pick([2, 4, 12]) * SLOT_MS, watts: 100 };
  }
  return input;
}

/** Up to two planned trades of 1–2 h, per slot */
function randomTrades(random: () => number): { sellW: number; buyW: number }[] {
  const trades: { sellW: number; buyW: number }[] = [];
  for (let trade = 0; trade < 2; trade++) {
    if (random() < 0.5) continue;
    const firstSlot = Math.floor(random() * 120);
    const selling = random() < 0.5;
    for (let slotIndex = firstSlot; slotIndex < firstSlot + 4 + Math.floor(random() * 5); slotIndex++) {
      trades[slotIndex] = selling ? { sellW: 5000, buyW: 0 } : { sellW: 0, buyW: 5000 };
    }
  }
  return trades;
}
