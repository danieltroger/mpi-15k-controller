/**
 * Exercise the real load/reconcile/plan/write/restart path against a private temporary directory.
 * In-memory schedules, stubbed weather, no Influx or heating controller, no inverter.
 */
import { mock } from "node:test";
import { createRoot, createSignal } from "solid-js";
import { useRunningBuyTimer } from "./autoTrader.ts";
import { loadAutoTraderState, stateFromParsedFile } from "./autoTraderState.ts";
import { runPlan } from "./planRun.ts";
import { check, finishSelftest, testDayStartMs } from "./plannerSelftestFixtures.ts";
import { reconcileOwnership } from "./scheduleOwnership.ts";
import { SLOT_MS } from "./slotDuration.ts";
import {
  BUDGET,
  END,
  HORIZON,
  KEY,
  NOW,
  ORIGINAL,
  PRICES,
  trader,
  limited,
  darkWeather,
  withTemporaryStore,
  iso,
} from "./runningBuyRuntimeFixtures.ts";

testLiveTimer();
await withTemporaryStore(testStore);
testOwnership();
finishSelftest();

function testLiveTimer() {
  const ctx = trader();
  const [minutes, setMinutes] = createSignal(15);
  const ticks: number[] = [];
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW - 1000 });
  const dispose = createRoot(dispose => {
    useRunningBuyTimer(ctx, minutes, async (_, options) => {
      if (
        options.trigger === "running-buy" &&
        options.keepActiveWindows &&
        !options.waitForTomorrow &&
        options.gainGateSek === ctx.config().automatic_trading.opportunistic_replan_min_gain_sek
      )
        ticks.push(Date.now());
      return "test";
    });
    return dispose;
  });
  try {
    mock.timers.tick(1000);
    ctx.flags.planInFlight = true;
    mock.timers.tick(SLOT_MS);
    ctx.flags.planInFlight = false;
    ctx.nextDailyRunAt = () => iso(NOW + 2 * SLOT_MS);
    mock.timers.tick(SLOT_MS);
    mock.timers.tick(SLOT_MS);
    setMinutes(0);
    mock.timers.tick(SLOT_MS);
    setMinutes(15);
    mock.timers.tick(SLOT_MS);
    check(
      "real timer fires at :10, skips busy and daily ticks, and live disable and re-enable leave one timer",
      ticks.join() === [NOW, NOW + 3 * SLOT_MS, NOW + 5 * SLOT_MS].join(),
      ticks.map(iso).join(", ")
    );
  } finally {
    dispose();
    mock.timers.reset();
  }
}

async function testStore() {
  let nowMs = NOW;
  Date.now = () => nowMs;
  globalThis.fetch = async () => {
    nowMs += 30_000;
    return darkWeather();
  };
  const ctx = trader();
  ctx.flags.stateLoaded = false;
  let observedAt = 0;
  ctx.observedCharge = atMs => {
    observedAt = atMs;
    return limited(atMs);
  };
  const summary = await runPlan(ctx, {
    trigger: "running-buy",
    keepActiveWindows: true,
    gainGateSek: 2,
    waitForTomorrow: false,
    prices: PRICES,
  });
  check("the read came after the forecast wait", observedAt === NOW + 30_000);
  const restarted = await loadAutoTraderState();
  check(
    "a legacy plan kept the original charge through a re-plan and a real file round-trip",
    restarted.committed_buy?.targetSocPercent === BUDGET.targetSocPercent &&
      restarted.committed_buy.validUntilMs === HORIZON &&
      restarted.owned_entries.buying[KEY]?.charging_power === ORIGINAL.charging_power,
    summary
  );
  check(
    "under-powered charge extended under the original key, with a plan note for the missing energy",
    Date.parse(restarted.owned_entries.buying[KEY]?.end_time) > END &&
      restarted.last_plan?.notes.some(note => note.includes("kWh were missing")) === true,
    summary
  );

  const afterRestart = trader();
  afterRestart.state = restarted;
  afterRestart.setConfig(ctx.config());
  const manual = await runPlan(afterRestart, { trigger: "manual", waitForTomorrow: false, prices: PRICES });
  check(
    "a fresh manual plan replaces the original allowance without losing the running key",
    afterRestart.state.last_plan?.trigger === "manual" &&
      afterRestart.state.committed_buy?.targetSocPercent !== BUDGET.targetSocPercent &&
      !!afterRestart.state.owned_entries.buying[KEY],
    manual
  );

  const stale = trader();
  stale.observedCharge = () => ({});
  const waiting = await runPlan(stale, {
    trigger: "running-buy",
    keepActiveWindows: true,
    gainGateSek: 2,
    waitForTomorrow: false,
    prices: PRICES,
  });
  check(
    "a newly activated timer waits for fresh telemetry without dropping the migrated budget",
    waiting.startsWith("kept existing plan") &&
      stale.state.committed_buy?.targetSocPercent === BUDGET.targetSocPercent &&
      stale.config().scheduled_power_buying.schedule[KEY]?.end_time === ORIGINAL.end_time
  );
  const guarded = await runPlan(stale, {
    trigger: "guard",
    keepActiveWindows: true,
    waitForTomorrow: false,
    prices: PRICES,
  });
  check(
    "a guard re-plan during smoothing warmup leaves the running charge fixed under its own key",
    stale.state.last_plan?.trigger === "guard" &&
      stale.config().scheduled_power_buying.schedule[KEY]?.end_time === ORIGINAL.end_time &&
      !stale.state.last_plan?.windows.some(
        window => window.kind === "buy" && !window.hold && window.start === iso(END)
      ),
    guarded
  );

  const tapered = trader();
  tapered.clampedSocAh = () => 90;
  tapered.observedCharge = atMs => ({ ...limited(atMs), buyTapering: true });
  const taper = await runPlan(tapered, { trigger: "manual", waitForTomorrow: false, prices: PRICES });
  check(
    "manual planning while tapering never lengthens the charge",
    tapered.state.last_plan?.trigger === "manual" &&
      Date.parse(tapered.config().scheduled_power_buying.schedule[KEY]?.end_time) <= END,
    taper
  );
  const edited = trader();
  // Force a new forecast and simulate the dashboard deleting the buy during the wait.
  edited.config().automatic_trading.latitude += 0.01;
  globalThis.fetch = async () => {
    const changed = structuredClone(edited.config());
    delete changed.scheduled_power_buying.schedule[KEY];
    edited.setConfig(changed);
    return darkWeather();
  };
  const skipped = await runPlan(edited, {
    trigger: "guard",
    keepActiveWindows: true,
    waitForTomorrow: false,
    prices: PRICES,
  });
  check(
    "a dashboard deletion during the forecast survives a guard re-plan and clears the target on disk",
    skipped.startsWith("planned ") &&
      !(KEY in edited.config().scheduled_power_buying.schedule) &&
      (await loadAutoTraderState()).committed_buy === null &&
      edited.state.vetoes.some(veto => veto.start === KEY),
    skipped
  );

  globalThis.fetch = async () => darkWeather();
  const off = trader();
  off.config().automatic_trading.running_buy_replan_interval_minutes = 0;
  off.state.committed_buy = BUDGET;
  off.observedCharge = () => {
    throw new Error("disabled feature read the charge loop");
  };
  const disabled = await runPlan(off, { trigger: "manual", waitForTomorrow: false, prices: PRICES });
  check(
    "a disabled plan replaces the old state without consulting telemetry",
    off.state.committed_buy === undefined && off.state.last_plan?.trigger === "manual",
    disabled
  );
  off.config().automatic_trading.running_buy_replan_interval_minutes = 15;
  reconcileOwnership(off, off.config(), NOW);
  check(
    "live activation seeds from the most recent disabled plan",
    typeof off.state.committed_buy?.targetSocPercent === "number" &&
      off.state.committed_buy.targetSocPercent !== BUDGET.targetSocPercent
  );
}

function testOwnership() {
  const ctx = trader();
  reconcileOwnership(ctx, ctx.config(), NOW);
  check(
    "legacy SOC comes from the end of charging, not the subsequent hold",
    ctx.state.committed_buy?.targetSocPercent === 91.5
  );
  reconcileOwnership(ctx, ctx.config(), HORIZON);
  check("expires exactly at the original price horizon", ctx.state.committed_buy === null);
  const reshaped = trader();
  reconcileOwnership(reshaped, reshaped.config(), NOW);
  const manual = { ...ORIGINAL, charging_power: 3500 };
  reshaped.config().scheduled_power_buying.schedule[KEY] = manual;
  reconcileOwnership(reshaped, reshaped.config(), NOW);
  check(
    "changing power makes it the user's and forgets the allowance",
    !(KEY in reshaped.state.owned_entries.buying) &&
      reshaped.state.committed_buy === null &&
      reshaped.config().scheduled_power_buying.schedule[KEY] === manual
  );
  const moved = trader();
  delete moved.config().scheduled_power_buying.schedule[KEY];
  moved.config().scheduled_power_buying.schedule[iso(testDayStartMs)] = manual;
  reconcileOwnership(moved, moved.config(), NOW);
  check(
    "a reshape under another key before migration cannot seed a target",
    moved.state.vetoes.length === 0 && moved.state.committed_buy === null
  );
  const vetoed = trader();
  vetoed.state.committed_buy = BUDGET;
  vetoed.state.vetoes = [{ kind: "buy", start: KEY, end: iso(END), noticed_at: iso(NOW) }];
  reconcileOwnership(vetoed, vetoed.config(), NOW);
  vetoed.state = stateFromParsedFile(JSON.parse(JSON.stringify(vetoed.state)));
  vetoed.state.vetoes = [];
  reconcileOwnership(vetoed, vetoed.config(), NOW);
  check("a buy veto clears the target, and a restart cannot restore it", vetoed.state.committed_buy === null);
  const separateVeto = trader();
  delete separateVeto.config().scheduled_power_buying.schedule[iso(END)];
  reconcileOwnership(separateVeto, separateVeto.config(), NOW);
  check(
    "vetoing an unrelated hold keeps the charge budget",
    separateVeto.state.vetoes.length === 1 && separateVeto.state.committed_buy?.targetSocPercent === 91.5
  );
  const user = trader();
  user.state.owned_entries.buying = {};
  reconcileOwnership(user, user.config(), NOW);
  check("an old user-only schedule never seeds a planner commitment", !user.state.committed_buy);
  const partial = trader();
  // At 00:55 the first ten minutes of an owned quarter are gone. Counting them again
  // would hide a deleted 9 kW quarter behind a spurious 2.5 kWh of owned charging.
  partial.state.last_plan!.projection.plannedBuyKwh = 56;
  reconcileOwnership(partial, partial.config(), NOW);
  check("a partial first quarter cannot hide energy from a deleted manual buy", partial.state.committed_buy === null);
  for (const removed of [false, true]) {
    const mixed = trader();
    const ownedKey = iso(END - SLOT_MS);
    const schedule = { [ownedKey]: { ...ORIGINAL } };
    mixed.state.owned_entries.buying = { ...schedule };
    mixed.config().scheduled_power_buying.schedule = schedule;
    if (!removed) schedule[KEY] = { ...ORIGINAL, end_time: iso(NOW + 5 * 60_000) };
    reconcileOwnership(mixed, mixed.config(), NOW);
    check(
      `legacy projection cannot buy back a ${removed ? "removed" : "shortened"} manual charge before the last owned quarter`,
      mixed.state.committed_buy === null && !!mixed.state.owned_entries.buying[ownedKey]
    );
  }
  const overlap = trader();
  overlap.config().scheduled_power_buying.schedule[iso(END - 60_000)] = {
    ...ORIGINAL,
    end_time: iso(END + 4 * SLOT_MS),
  };
  reconcileOwnership(overlap, overlap.config(), NOW);
  check(
    "a later fallback overlapping only an owned charge adds nothing to the original target",
    overlap.state.committed_buy?.targetSocPercent === BUDGET.targetSocPercent
  );
}
