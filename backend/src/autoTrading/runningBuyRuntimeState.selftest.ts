/**
 * Exercise the real load/reconcile/plan/write/restart path against a private temporary directory.
 * In-memory schedules, stubbed weather, no Influx or heating controller, no inverter.
 */
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { default_config } from "../config/config.ts";
import type { Config } from "../config/config.types.ts";
import { useSolarModelStatePathForTests } from "../solar/solarModelStore.ts";
import { EMPTY_STATE, loadAutoTraderState, stateFromParsedFile } from "./autoTraderState.ts";
import type { AutoTraderState } from "./autoTraderState.types.ts";
import { runPlan } from "./planRun.ts";
import { check, finishSelftest, HOUR_MS, mkPrices, testDayStartMs } from "./plannerSelftestFixtures.ts";
import { reconcileOwnership } from "./scheduleOwnership.ts";
import { SLOT_MS } from "./slotDuration.ts";
import type { TraderCtx } from "./traderContext.ts";

const NOW = testDayStartMs + HOUR_MS + 10 * 60_000;
const KEY = iso(testDayStartMs + 45 * 60_000);
const END = testDayStartMs + 4.5 * HOUR_MS;
const HORIZON = testDayStartMs + 24 * HOUR_MS;
const ORIGINAL = { end_time: iso(END), charging_power: 15000 };
const HOLD = { end_time: iso(END + 8 * HOUR_MS), charging_power: 100 };
const BUDGET = { targetSocPercent: 91.5, validUntilMs: HORIZON };
const PRICES = {
  slots: mkPrices(24, hour => (hour < 8 ? 0.4 : 2.5)),
  horizonEndMs: HORIZON,
  coversTomorrow: false,
  fetchedAtMs: NOW,
};

await testStore();
testOwnership();
finishSelftest();

async function testStore() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "running-buy-selftest-"));
  const oldEntry = process.argv[1];
  const oldFetch = globalThis.fetch;
  const oldClock = Date.now;
  try {
    // The state store lives one directory above the entry point, including in these selftests.
    await fs.mkdir(path.join(directory, "src"));
    process.argv[1] = path.join(directory, "src", "test.ts");
    useSolarModelStatePathForTests(path.join(directory, "no-solar-fit.json"));
    const oldState = legacyState();
    await fs.writeFile(path.join(directory, "auto_trader_state.json"), JSON.stringify(oldState));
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
      skipped.startsWith("kept existing plan") &&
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
  } finally {
    process.argv[1] = oldEntry;
    globalThis.fetch = oldFetch;
    Date.now = oldClock;
    await fs.rm(directory, { recursive: true, force: true });
  }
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
}

function legacyState(): AutoTraderState {
  return {
    ...structuredClone(EMPTY_STATE),
    owned_entries: { selling: {}, buying: { [KEY]: { ...ORIGINAL }, [iso(END)]: { ...HOLD } } },
    last_plan: {
      generated_at: iso(NOW - SLOT_MS),
      horizon_end: iso(HORIZON),
      trigger: "opportunistic",
      projection: {
        startSocPercent: 8,
        minSocPercent: 8,
        minSocAt: KEY,
        endSocPercent: 42,
        plannedSellKwh: 0,
        autoExportKwh: 0,
        unavoidableImportKwh: 0,
        plannedBuyKwh: 56,
        estimatedRevenueSek: -90,
        baselineRevenueSek: -120,
      },
      notes: [],
      // A legacy opportunity kept the running charge. Its windows list only includes the hold.
      windows: [
        {
          start: iso(END),
          end: HOLD.end_time,
          kind: "buy",
          hold: true,
          watts: 100,
          reason: "hold",
          expected_kwh: 1,
          avg_spot: 1,
        },
      ],
      soc_series: [
        { startMs: END - SLOT_MS, socPercent: 91.5 },
        { startMs: END + 8 * HOUR_MS - SLOT_MS, socPercent: 92.4 },
      ],
    },
  };
}

function trader(): TraderCtx {
  let config = structuredClone(default_config);
  config.automatic_trading = {
    ...config.automatic_trading,
    enabled: true,
    hold_enabled: true,
    fallback_house_load_watts: 1500,
    constraint_tail_hours: 0,
    allow_arbitrage_buying: false,
    running_buy_replan_interval_minutes: 15,
  };
  config.scheduled_power_buying.schedule = { [KEY]: { ...ORIGINAL }, [iso(END)]: { ...HOLD } };
  config.elpatron_switching.mode = "solar";
  const setConfig = (update: Config | ((previous: Config) => Config)) =>
    (config = typeof update === "function" ? update(config) : update);
  return {
    config: () => config,
    setConfig: setConfig as TraderCtx["setConfig"],
    gridPowerReading: () => undefined,
    clampedSocAh: () => 9,
    observedCharge: limited,
    buyStepDownStarted: () => false,
    enabled: () => true,
    influxClient: () => undefined,
    nextDailyRunAt: () => undefined,
    setStatus: () => {},
    state: legacyState(),
    flags: {
      stateLoaded: true,
      aborted: false,
      planInFlight: false,
      consecutiveFailures: 0,
      measuredFeedInStale: false,
      solarForecastTooOldForRefill: false,
    },
    scheduleLock: Promise.resolve(),
    timers: {},
  };
}

function limited(atMs: number) {
  return { observedChargeLimit: { watts: 3400, untilMs: atMs + 4 * HOUR_MS } };
}

function darkWeather() {
  const time = Array.from({ length: 48 }, (_, hour) => iso(testDayStartMs + hour * HOUR_MS).slice(0, 16));
  const zeros = time.map(() => 0);
  return Response.json({
    hourly: { time, shortwave_radiation: zeros, direct_radiation: zeros, diffuse_radiation: zeros },
  });
}

function iso(ms: number) {
  return new Date(ms).toISOString();
}
