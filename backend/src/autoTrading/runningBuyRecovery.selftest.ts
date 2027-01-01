/** Real plan and guard recovery, with local state, a fake clock and stubbed weather and prices. */
import { runPlan, runPlanWithRecovery } from "./planRun.ts";
import { check, finishSelftest, HOUR_MS } from "./plannerSelftestFixtures.ts";
import { runGuard } from "./reserveGuard.ts";
import { SLOT_MS } from "./slotDuration.ts";
import {
  darkWeather,
  END,
  iso,
  KEY,
  limited,
  NOW,
  PRICES,
  trader,
  withTemporaryStore,
} from "./runningBuyRuntimeFixtures.ts";

const MIDNIGHT = Date.parse("2027-01-01T00:00:00+01:00");
const ONE_PM = MIDNIGHT + 13 * HOUR_MS;
const DAILY = ONE_PM + 10 * 60_000;
const TWO_DAYS = MIDNIGHT + 48 * HOUR_MS;

await withTemporaryStore(testRecovery);
finishSelftest();

async function testRecovery() {
  Date.now = () => NOW;
  await testDeniedGate();
  await testPowerEdit();
  Date.now = () => DAILY;
  await testDailyDeletion();
  await testAreaEdit();
  await testRepeatedEdits();
  await testProtectedWrites();
}

async function testDeniedGate() {
  const ctx = trader();
  ctx.state.committed_buy = null;
  const previous = ctx.config();
  const previousPlan = ctx.state.last_plan;
  globalThis.fetch = async () => darkWeather();
  const result = await runPlan(ctx, {
    trigger: "running-buy",
    keepActiveWindows: true,
    waitForTomorrow: false,
    gainGateSek: 10_000,
    prices: PRICES,
  });
  check(
    "a denied gain gate writes neither schedules nor last_plan",
    result.startsWith("kept existing plan — replacement would gain") &&
      ctx.config() === previous &&
      ctx.state.last_plan === previousPlan,
    result
  );
}

async function testPowerEdit() {
  const ctx = trader();
  ctx.config().automatic_trading.latitude += 0.01;
  let observations = 0;
  ctx.observedCharge = atMs => {
    observations++;
    return limited(atMs);
  };
  globalThis.fetch = async () => {
    ctx.setConfig(previous => ({
      ...previous,
      automatic_trading: { ...previous.automatic_trading, max_buy_power_watts: 0, min_buy_saving_sek_per_kwh: 20 },
    }));
    return darkWeather();
  };
  const result = await runPlan(ctx, {
    trigger: "running-buy",
    keepActiveWindows: true,
    waitForTomorrow: false,
    gainGateSek: 2,
    prices: PRICES,
  });
  check(
    "a new power limit and margin during weather invalidate and rebuild the candidate",
    observations === 2 &&
      ctx.config().scheduled_power_buying.schedule[KEY]?.end_time === iso(END) &&
      !result.startsWith("error:"),
    result
  );
}

async function testDailyDeletion() {
  const ctx = trader();
  const key = iso(ONE_PM);
  const old = { [key]: { charging_power: 15000, end_time: iso(ONE_PM + 2 * SLOT_MS) } };
  ctx.config().scheduled_power_buying.schedule = old;
  ctx.state.owned_entries.buying = old;
  ctx.config().automatic_trading.opportunistic_replan_interval_minutes = 0;
  ctx.config().automatic_trading.latitude += 0.02;
  globalThis.fetch = async url => {
    if (String(url).includes("/prices/")) return published(String(url));
    ctx.setConfig(previous => ({
      ...previous,
      scheduled_power_buying: { ...previous.scheduled_power_buying, schedule: {} },
    }));
    return darkWeather();
  };
  const result = await runPlanWithRecovery(ctx, "daily", true);
  clearTimeout(ctx.timers.recovery);
  check(
    "13:10 daily survives a deletion during weather, keeps its veto and plans tomorrow",
    ctx.state.last_plan?.trigger === "daily" &&
      ctx.state.last_plan.horizon_end === iso(TWO_DAYS) &&
      !(key in ctx.config().scheduled_power_buying.schedule) &&
      ctx.state.vetoes.some(veto => veto.start === key),
    result
  );
}

async function testAreaEdit() {
  const ctx = trader();
  const requests: string[] = [];
  globalThis.fetch = async url => {
    if (!String(url).includes("/prices/")) return darkWeather();
    requests.push(String(url));
    ctx.setConfig(previous => ({
      ...previous,
      automatic_trading: { ...previous.automatic_trading, price_area: "SE4" },
    }));
    return published(String(url));
  };
  const result = await runPlanWithRecovery(ctx, "daily", true);
  clearTimeout(ctx.timers.recovery);
  check(
    "price area changed during the initial fetch — both days fetched again for the new area",
    requests.filter(url => url.includes("_SE4.")).length === 2 && ctx.state.last_plan?.trigger === "daily",
    result
  );
}

async function testRepeatedEdits() {
  const ctx = trader();
  ctx.config().automatic_trading.latitude += 0.03;
  let edits = 0;
  globalThis.fetch = async url => {
    if (String(url).includes("/prices/")) return published(String(url));
    edits++;
    ctx.setConfig(previous => ({
      ...previous,
      automatic_trading: {
        ...previous.automatic_trading,
        latitude: previous.automatic_trading.latitude + 0.01,
        extra_reserve_kwh: edits,
      },
    }));
    return darkWeather();
  };
  const result = await runPlanWithRecovery(ctx, "daily", true);
  clearTimeout(ctx.timers.recovery);
  check(
    "repeated edits allow only one immediate rebuild, then arm the bounded retry timer",
    edits === 2 &&
      result.startsWith("retry:") &&
      !!ctx.timers.recovery &&
      ctx.flags.consecutiveFailures === 1 &&
      ctx.state.last_plan?.trigger !== "daily",
    result
  );
}

async function testProtectedWrites() {
  globalThis.fetch = async url => (String(url).includes("/prices/") ? published(String(url)) : darkWeather());
  let time = DAILY;
  Date.now = () => time;
  const ctx = trader();
  // Advance the clock after the planner input captured nowMs, before the final write check.
  ctx.buyStepDownStarted = () => {
    time = DAILY + SLOT_MS;
    return false;
  };
  const result = await runPlanWithRecovery(ctx, "daily", true);
  clearTimeout(ctx.timers.recovery);
  check(
    "a protected daily write is still due and its old horizon is never reported as a successful plan",
    result.startsWith("retry:") &&
      !!ctx.timers.recovery &&
      ctx.flags.consecutiveFailures === 1 &&
      ctx.state.last_plan?.trigger !== "daily",
    result
  );

  const guard = trader();
  guard.state.owned_entries.buying = {};
  guard.config().scheduled_power_buying.schedule = {};
  guard.clampedSocAh = () => 26;
  const sell = { [iso(ONE_PM + HOUR_MS)]: { end_time: iso(ONE_PM + 5 * HOUR_MS), power_watts: 15000 } };
  guard.config().scheduled_power_selling.schedule = sell;
  guard.state.owned_entries.selling = sell;
  let reads = 0;
  guard.buyStepDownStarted = () => {
    if (++reads === 2) time += SLOT_MS;
    return false;
  };
  await runGuard(guard);
  check(
    "failed protective re-plan sheds the risky future sell and reports the failure",
    !Object.keys(guard.config().scheduled_power_selling.schedule).length &&
      guard.state.guard?.last_action.includes("dropped planner sell windows") === true,
    guard.state.guard?.last_action
  );
}

function published(url: string) {
  const day = MIDNIGHT + (url.includes("01-02_") ? 24 * HOUR_MS : 0);
  return Response.json(
    Array.from({ length: 96 }, (_, index) => ({
      time_start: iso(day + index * SLOT_MS),
      time_end: iso(day + (index + 1) * SLOT_MS),
      SEK_per_kWh: index < 32 ? 0.4 : 2.5,
    }))
  );
}
