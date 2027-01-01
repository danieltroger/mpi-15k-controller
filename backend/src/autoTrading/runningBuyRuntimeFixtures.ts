/** Shared isolated schedules, legacy state and a private state store. No hardware or network. */
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { mock } from "node:test";
import { default_config } from "../config/config.ts";
import type { Config } from "../config/config.types.ts";
import { useSolarModelStatePathForTests } from "../solar/solarModelStore.ts";
import { EMPTY_STATE } from "./autoTraderState.ts";
import type { AutoTraderState } from "./autoTraderState.types.ts";
import { HOUR_MS, mkPrices, testDayStartMs } from "./plannerSelftestFixtures.ts";
import { SLOT_MS } from "./slotDuration.ts";
import type { TraderCtx } from "./traderContext.ts";

export const NOW = testDayStartMs + HOUR_MS + 10 * 60_000;
export const KEY = iso(testDayStartMs + 45 * 60_000);
export const END = testDayStartMs + 4.5 * HOUR_MS;
export const HORIZON = testDayStartMs + 24 * HOUR_MS;
export const ORIGINAL = { end_time: iso(END), charging_power: 15000 };
const HOLD = { end_time: iso(END + 8 * HOUR_MS), charging_power: 100 };
export const BUDGET = { targetSocPercent: 91.5, validUntilMs: HORIZON };
export const PRICES = {
  slots: mkPrices(24, hour => (hour < 8 ? 0.4 : 2.5)),
  horizonEndMs: HORIZON,
  coversTomorrow: false,
  fetchedAtMs: NOW,
};

/**
 * The clock starts at NOW; move it with mock.timers. Replacing Date.now alone leaves new Date() on the real
 * clock, and a plan stamped with that looks newer or older than the charge it planned.
 */
export async function withTemporaryStore(test: () => Promise<void>) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "running-buy-selftest-"));
  const oldEntry = process.argv[1];
  const oldFetch = globalThis.fetch;
  mock.timers.enable({ apis: ["Date"], now: NOW });
  try {
    // The state store lives one directory above the entry point, including in these selftests.
    await fs.mkdir(path.join(directory, "src"));
    process.argv[1] = path.join(directory, "src", "test.ts");
    useSolarModelStatePathForTests(path.join(directory, "no-solar-fit.json"));
    const oldState = legacyState();
    await fs.writeFile(path.join(directory, "auto_trader_state.json"), JSON.stringify(oldState));
    await test();
  } finally {
    process.argv[1] = oldEntry;
    globalThis.fetch = oldFetch;
    mock.timers.reset();
    await fs.rm(directory, { recursive: true, force: true });
  }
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
        plannedBuyKwh: 53.8, // 00:55 to 04:30 at 15 kW, rounded to one decimal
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

export function trader(): TraderCtx {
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
  config.scheduled_power_buying.only_buy_below_soc = 200;
  config.scheduled_power_buying.start_buying_again_below_soc = 191;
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

export function limited(atMs: number) {
  return { observedChargeLimit: { watts: 3400, untilMs: atMs + 4 * HOUR_MS } };
}

export function darkWeather() {
  const time = Array.from({ length: 48 }, (_, hour) => iso(testDayStartMs + hour * HOUR_MS).slice(0, 16));
  const zeros = time.map(() => 0);
  return Response.json({
    hourly: { time, shortwave_radiation: zeros, direct_radiation: zeros, diffuse_radiation: zeros },
  });
}

export function iso(ms: number) {
  return new Date(ms).toISOString();
}
