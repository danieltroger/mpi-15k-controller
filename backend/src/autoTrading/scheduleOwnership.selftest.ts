/**
 * Self-test of the trader's schedule ownership (scheduleOwnership.ts) keeping the windows of its own that have
 * ended. On 2026-12-13 five hourly re-plans each added a 15-min buy starting ten minutes later; each ran and
 * vanished at the next re-plan, because applyPlan deleted every entry of ours it didn't keep, ended ones
 * included: the graphs showed grid charging the Trading page had no trace of. Now an ended window stays in
 * the schedule as ours, with the reason it was planned (finishedWindows.ts), until the 24 h prune, while
 * everything else applyPlan, reconcileOwnership and the gain gate decide stays as it was. Pure: an in-memory
 * config and trader state, no IO. Run from backend/ with:
 *   yarn node src/autoTrading/scheduleOwnership.selftest.ts
 */
import { isDeepStrictEqual } from "util";
import { default_config } from "../config/config.ts";
import { projectWithFixedWindows } from "./planner.ts";
import { ownedEntriesAsWindows, withOwnedWindowsFixed } from "./plannerInputs.ts";
import {
  activeOwnedEntries,
  applyPlan,
  ownedEntriesNotEnded,
  reconcileOwnership,
  type ScheduleOwnershipContext,
  stubActiveSellWindows,
} from "./scheduleOwnership.ts";
import { ENDED_ENTRY_RETENTION_MS, finishedWindows, type TradingSchedules } from "./finishedWindows.ts";
import { EMPTY_STATE, stateFromParsedFile } from "./autoTraderState.ts";
import { baseKnobs, check, finishSelftest, HOUR_MS, mkPrices, testDayStartMs } from "./plannerSelftestFixtures.ts";
import type { Config } from "../config/config.types.ts";
import type { AutoTraderState, FinishedWindow } from "./autoTraderState.types.ts";
import type { PlannedWindow, PlannerInput } from "./planner.types.ts";
import type { TraderCtx } from "./traderContext.ts";

const MINUTE_MS = 60_000;
const SIX_O_FIVE_MS = at(6, 5);
const SEVEN_O_FIVE_MS = at(7, 5);

/** The 06:05 plan: a drip buy right after it, a sell that is running at 07:05, an evening sell, a night buy */
const dripBuy = plannedWindow("buy", at(6, 15), at(6, 30), 15000, "drip buy before the morning peak");
const runningSell = plannedWindow("sell", at(6, 45), at(7, 30), 15000, "morning peak sell");
const eveningSell = plannedWindow("sell", at(18, 0), at(19, 0), 15000, "evening peak sell");
const nightBuy = plannedWindow("buy", at(20, 0), at(21, 0), 10000, "night refill");
/** The 07:05 plan: its own drip buy, the evening sell again, no night buy */
const secondDripBuy = plannedWindow("buy", at(7, 15), at(7, 30), 15000, "second drip buy");

// ---------- An ended window of ours stays: in the schedule, in the ownership, with its reason ----------
{
  const trader = afterSixOFivePlan();
  applyPlan(trader.ctx, [eveningSell], [secondDripBuy], undefined, SEVEN_O_FIVE_MS);
  const dripKey = keyOf(dripBuy);
  check(
    "the 06:15 drip buy, ended at 07:05, is still in the schedule as written",
    isDeepStrictEqual(trader.config().scheduled_power_buying.schedule[dripKey], {
      end_time: isoAt(6, 30),
      charging_power: 15000,
    })
  );
  check("…and still ours", dripKey in trader.ctx.state.owned_entries.buying);
  check(
    "…with the reason its plan gave, though the 07:05 plan doesn't list it",
    trader.ctx.state.owned_window_reasons.buying[dripKey]?.reason === dripBuy.reason
  );
  check(
    "the new plan's drip buy is written and ours too, with its reason",
    trader.config().scheduled_power_buying.schedule[keyOf(secondDripBuy)]?.end_time === isoAt(7, 30) &&
      trader.ctx.state.owned_window_reasons.buying[keyOf(secondDripBuy)]?.reason === secondDripBuy.reason
  );
  const listed = listedFinished(trader, SEVEN_O_FIVE_MS);
  check(
    "the status lists the ended drip buy with start, end, watts, kind and reason",
    isDeepStrictEqual(listed, [
      { start: dripKey, end: isoAt(6, 30), watts: 15000, kind: "buy", reason: dripBuy.reason },
    ]),
    `(${JSON.stringify(listed)})`
  );
  check(
    "the 'owned windows' counts are the ones that haven't ended: the evening sell, the 07:15 drip buy",
    Object.keys(ownedEntriesNotEnded(trader.ctx.state.owned_entries, SEVEN_O_FIVE_MS).selling).length === 1 &&
      Object.keys(ownedEntriesNotEnded(trader.ctx.state.owned_entries, SEVEN_O_FIVE_MS).buying).length === 1
  );
  const restarted = stateFromParsedFile(JSON.parse(JSON.stringify(trader.ctx.state)));
  check(
    "a restart (the state file written and read back) lists the same ended window with its reason",
    isDeepStrictEqual(finishedWindows(restarted, schedulesOf(trader.config()), false, SEVEN_O_FIVE_MS), listed)
  );
}

// ---------- A window of ours that hasn't ended is replaced by the new plan, as before ----------
{
  const trader = afterSixOFivePlan();
  applyPlan(trader.ctx, [eveningSell], [secondDripBuy], undefined, SEVEN_O_FIVE_MS);
  check(
    "the 20:00 night buy the 07:05 plan dropped is gone from the schedule, the ownership and the reasons",
    !(keyOf(nightBuy) in trader.config().scheduled_power_buying.schedule) &&
      !(keyOf(nightBuy) in trader.ctx.state.owned_entries.buying) &&
      !(keyOf(nightBuy) in trader.ctx.state.owned_window_reasons.buying)
  );
  check(
    "the sell running at 07:05, not kept, is replaced like before (a full plan may reshape it)",
    !(keyOf(runningSell) in trader.config().scheduled_power_selling.schedule) &&
      !(keyOf(runningSell) in trader.ctx.state.owned_entries.selling)
  );
}
{
  const trader = afterSixOFivePlan();
  const running = activeOwnedEntries(trader.ctx, SEVEN_O_FIVE_MS);
  applyPlan(trader.ctx, [eveningSell], [secondDripBuy], running, SEVEN_O_FIVE_MS);
  check(
    "kept through keepOwned (the opportunistic and guard re-plans), the running sell stays ours with its reason",
    trader.config().scheduled_power_selling.schedule[keyOf(runningSell)]?.end_time === isoAt(7, 30) &&
      keyOf(runningSell) in trader.ctx.state.owned_entries.selling &&
      trader.ctx.state.owned_window_reasons.selling[keyOf(runningSell)]?.reason === runningSell.reason
  );
  check(
    "a running window isn't listed as ended",
    !listedFinished(trader, SEVEN_O_FIVE_MS).some(window => window.start === keyOf(runningSell))
  );
}

// ---------- The guard stubs a running sell: the stub ends, stays, and shows the end it really had ----------
{
  const trader = afterSixOFivePlan();
  const stubbedAtMs = at(7, 0);
  stubActiveSellWindows(trader.ctx, stubbedAtMs);
  // The follow-up re-plans keep what runs: the stub until 07:01, nothing after that
  applyPlan(trader.ctx, [eveningSell], [], activeOwnedEntries(trader.ctx, stubbedAtMs), stubbedAtMs);
  applyPlan(trader.ctx, [eveningSell], [], activeOwnedEntries(trader.ctx, SEVEN_O_FIVE_MS), SEVEN_O_FIVE_MS);
  const stubEnd = new Date(stubbedAtMs + MINUTE_MS).toISOString();
  check(
    "the stubbed sell stays in the schedule and ours, ending at the stub",
    trader.config().scheduled_power_selling.schedule[keyOf(runningSell)]?.end_time === stubEnd &&
      trader.ctx.state.owned_entries.selling[keyOf(runningSell)]?.end_time === stubEnd
  );
  check(
    "the status lists it with the stub's end and the reason it was planned for",
    listedFinished(trader, SEVEN_O_FIVE_MS).some(
      window => window.start === keyOf(runningSell) && window.end === stubEnd && window.reason === runningSell.reason
    )
  );
}

// ---------- Same key: the plan's window replaces an ended one of ours, never the user's ----------
{
  // A hold trimmed to its current quarter (ends 07:00) that a re-plan decided at 06:59 to carry on until 09:00,
  // applied at 07:00:30 when the trimmed entry has ended: still keyed where the hold started
  const holdStartMs = at(5, 0);
  const trimmedHold = plannedWindow("buy", holdStartMs, at(7, 0), 100, "hold until the current quarter", true);
  const carriedOn = plannedWindow("buy", holdStartMs, at(9, 0), 100, "hold on through the morning", true);
  const trader = scheduleHarness();
  applyPlan(trader.ctx, [], [trimmedHold], undefined, at(6, 50));
  applyPlan(trader.ctx, [], [carriedOn], undefined, at(7, 0) + 30_000);
  check(
    "the plan's window wins: the schedule holds on until 09:00",
    trader.config().scheduled_power_buying.schedule[keyOf(carriedOn)]?.end_time === isoAt(9, 0)
  );
  check(
    "…and it's ours, with its own reason and the hold flag",
    trader.ctx.state.owned_entries.buying[keyOf(carriedOn)]?.end_time === isoAt(9, 0) &&
      trader.ctx.state.owned_window_reasons.buying[keyOf(carriedOn)]?.reason === carriedOn.reason &&
      trader.ctx.state.owned_window_reasons.buying[keyOf(carriedOn)]?.hold === true
  );
}
{
  const userKey = isoAt(5, 0);
  const userEntry = { end_time: isoAt(7, 0), charging_power: 3000 };
  const trader = scheduleHarness({ buying: { [userKey]: userEntry } });
  const clashing = plannedWindow("buy", at(5, 0), at(9, 0), 100, "hold at the user's key", true);
  applyPlan(trader.ctx, [], [clashing], undefined, SEVEN_O_FIVE_MS);
  check(
    "a user entry (ended) at the plan's key is untouched",
    isDeepStrictEqual(trader.config().scheduled_power_buying.schedule[userKey], userEntry)
  );
  check(
    "…and the plan's window there isn't ours, nor has a reason",
    !(userKey in trader.ctx.state.owned_entries.buying) && !(userKey in trader.ctx.state.owned_window_reasons.buying)
  );
}

// ---------- The 24 h prune: from the schedule, the ownership and the reasons ----------
{
  const pruneAtMs = at(30, 0);
  const trader = afterSixOFivePlan();
  // The user's ended entry ages the same way
  trader.ctx.setConfig(previous => ({
    ...previous,
    scheduled_power_buying: {
      ...previous.scheduled_power_buying,
      schedule: {
        ...previous.scheduled_power_buying.schedule,
        [isoAt(4, 0)]: { end_time: isoAt(5, 0), charging_power: 2000 },
      },
    },
  }));
  applyPlan(trader.ctx, [], [], undefined, pruneAtMs);
  check(
    "at 06:00 the next day (24 h after 06:00), the drip buy that ended at 06:30 is still there",
    keyOf(dripBuy) in trader.config().scheduled_power_buying.schedule &&
      keyOf(dripBuy) in trader.ctx.state.owned_entries.buying
  );
  check(
    "…and the user's entry that ended at 05:00 is pruned, as before",
    !(isoAt(4, 0) in trader.config().scheduled_power_buying.schedule)
  );
  const laterMs = at(30, 31);
  applyPlan(trader.ctx, [], [], undefined, laterMs);
  check(
    "past 06:30 the next day the drip buy is pruned from the schedule, the ownership and the reasons",
    !(keyOf(dripBuy) in trader.config().scheduled_power_buying.schedule) &&
      !(keyOf(dripBuy) in trader.ctx.state.owned_entries.buying) &&
      !(keyOf(dripBuy) in trader.ctx.state.owned_window_reasons.buying)
  );
  check(
    "…and the status no longer lists it",
    !listedFinished(trader, laterMs).some(window => window.start === keyOf(dripBuy))
  );
}
{
  // The guard's fallback keeps every owned buy: the prune still drops one that ended over a day ago
  const trader = afterSixOFivePlan();
  const guardAtMs = at(6, 30) + ENDED_ENTRY_RETENTION_MS + MINUTE_MS;
  const keep = activeOwnedEntries(trader.ctx, guardAtMs);
  keep.buying = { ...trader.ctx.state.owned_entries.buying };
  applyPlan(trader.ctx, [], [], keep, guardAtMs);
  check(
    "kept by the guard's fallback, a buy that ended over 24 h ago is still pruned from schedule and ownership",
    !(keyOf(dripBuy) in trader.config().scheduled_power_buying.schedule) &&
      !(keyOf(dripBuy) in trader.ctx.state.owned_entries.buying)
  );
}

// ---------- An identical regeneration is still a no-op ----------
{
  const trader = afterSixOFivePlan();
  const configBefore = trader.config();
  const ownedBefore = structuredClone(trader.ctx.state.owned_entries);
  // What a plan at 07:05 reproducing the 06:05 one writes: the windows that haven't ended
  applyPlan(trader.ctx, [runningSell, eveningSell], [nightBuy], undefined, SEVEN_O_FIVE_MS);
  check("the config object isn't replaced", trader.config() === configBefore);
  check(
    "the ownership is the same, the ended drip buy included",
    isDeepStrictEqual(trader.ctx.state.owned_entries, ownedBefore)
  );
}

// ---------- The user edits or deletes an ended window of ours ----------
{
  const trader = afterSixOFivePlan();
  const dripKey = keyOf(dripBuy);
  const editedEntry = { end_time: isoAt(6, 30), charging_power: 5000 };
  setBuyEntry(trader, dripKey, editedEntry);
  reconcileOwnership(trader.ctx, trader.config(), SEVEN_O_FIVE_MS);
  check(
    "edited after it ended: the user's now, without a veto, its reason dropped",
    !(dripKey in trader.ctx.state.owned_entries.buying) &&
      !(dripKey in trader.ctx.state.owned_window_reasons.buying) &&
      trader.ctx.state.vetoes.length === 0
  );
  applyPlan(trader.ctx, [eveningSell], [secondDripBuy], undefined, SEVEN_O_FIVE_MS);
  check(
    "the next plan leaves it as the user wrote it and doesn't list it as the trader's",
    isDeepStrictEqual(trader.config().scheduled_power_buying.schedule[dripKey], editedEntry) &&
      !listedFinished(trader, SEVEN_O_FIVE_MS).some(window => window.start === dripKey)
  );
}
{
  // The guard's fallback writes without reconciling first: an edit must not be overwritten there either
  const trader = afterSixOFivePlan();
  const dripKey = keyOf(dripBuy);
  const editedEntry = { end_time: isoAt(6, 40), charging_power: 15000 };
  setBuyEntry(trader, dripKey, editedEntry);
  applyPlan(trader.ctx, [], [], undefined, SEVEN_O_FIVE_MS);
  check(
    "edited and written over without a reconcile: left as the user wrote it, and no longer ours",
    isDeepStrictEqual(trader.config().scheduled_power_buying.schedule[dripKey], editedEntry) &&
      !(dripKey in trader.ctx.state.owned_entries.buying)
  );
}
{
  const trader = afterSixOFivePlan();
  trader.ctx.setConfig(previous => {
    const buying = { ...previous.scheduled_power_buying.schedule };
    delete buying[keyOf(dripBuy)];
    delete buying[keyOf(nightBuy)];
    return { ...previous, scheduled_power_buying: { ...previous.scheduled_power_buying, schedule: buying } };
  });
  reconcileOwnership(trader.ctx, trader.config(), SEVEN_O_FIVE_MS);
  check(
    "deleting the ended drip buy is no veto; it is no longer ours, nor has a reason",
    !trader.ctx.state.vetoes.some(veto => veto.start === keyOf(dripBuy)) &&
      !(keyOf(dripBuy) in trader.ctx.state.owned_entries.buying) &&
      !(keyOf(dripBuy) in trader.ctx.state.owned_window_reasons.buying)
  );
  check(
    "deleting the 20:00 night buy, still to come, vetoes buying there as before",
    trader.ctx.state.vetoes.some(veto => veto.start === keyOf(nightBuy) && veto.kind === "buy")
  );
}
{
  // The review's case: an ended entry of ours overlapping a running one the user deletes is no reshape.
  // The guard stubs the 06:45 sell at 07:00 (to 07:01), its re-plan carries it on at 07:00–08:00 under its own
  // key, a plan at 07:20 keeps that running, and at 07:30 the user deletes it
  const trader = afterSixOFivePlan();
  const carriedOnSell = plannedWindow("sell", at(7, 0), at(8, 0), 15000, "sell on through the peak");
  stubActiveSellWindows(trader.ctx, at(7, 0));
  applyPlan(trader.ctx, [carriedOnSell], [], activeOwnedEntries(trader.ctx, at(7, 0) + 30_000), at(7, 0) + 30_000);
  applyPlan(trader.ctx, [], [], activeOwnedEntries(trader.ctx, at(7, 20)), at(7, 20));
  check(
    "(set-up: the ended stub, 06:45–07:01, is still ours and overlaps the 07:00 sell)",
    trader.ctx.state.owned_entries.selling[keyOf(runningSell)]?.end_time === isoAt(7, 1) &&
      keyOf(carriedOnSell) in trader.ctx.state.owned_entries.selling
  );
  deleteSellEntry(trader, keyOf(carriedOnSell));
  reconcileOwnership(trader.ctx, trader.config(), at(7, 30));
  check(
    "the user deleting the running 07:00 sell vetoes selling 07:00–08:00, as on main",
    trader.ctx.state.vetoes.some(
      veto => veto.kind === "sell" && veto.start === keyOf(carriedOnSell) && veto.end === isoAt(8, 0)
    ),
    `(${JSON.stringify(trader.ctx.state.vetoes)})`
  );
}
{
  // …while an entry of the user's own over the range is still a reshape, as before
  const trader = afterSixOFivePlan();
  deleteSellEntry(trader, keyOf(eveningSell));
  trader.ctx.setConfig(previous => ({
    ...previous,
    scheduled_power_selling: {
      ...previous.scheduled_power_selling,
      schedule: {
        ...previous.scheduled_power_selling.schedule,
        [isoAt(18, 30)]: { end_time: isoAt(19, 30), power_watts: 8000 },
      },
    },
  }));
  reconcileOwnership(trader.ctx, trader.config(), SEVEN_O_FIVE_MS);
  check(
    "the user replacing the 18:00 sell with their own 18:30 one is a reshape: no veto",
    !trader.ctx.state.vetoes.some(veto => veto.kind === "sell")
  );
}

// ---------- The status lists only what the schedule still holds as ours ----------
{
  const trader = afterSixOFivePlan();
  applyPlan(trader.ctx, [eveningSell], [secondDripBuy], undefined, SEVEN_O_FIVE_MS);
  const laterMs = at(8, 0);
  // Before any reconcile: the ownership record still has both
  setBuyEntry(trader, keyOf(dripBuy), { end_time: isoAt(6, 30), charging_power: 5000 });
  trader.ctx.setConfig(previous => {
    const buying = { ...previous.scheduled_power_buying.schedule };
    delete buying[keyOf(secondDripBuy)];
    return { ...previous, scheduled_power_buying: { ...previous.scheduled_power_buying, schedule: buying } };
  });
  check(
    "an ended window the user edited or deleted isn't listed, though the ownership hasn't caught up yet",
    keyOf(dripBuy) in trader.ctx.state.owned_entries.buying &&
      keyOf(secondDripBuy) in trader.ctx.state.owned_entries.buying &&
      listedFinished(trader, laterMs).length === 0,
    `(${JSON.stringify(listedFinished(trader, laterMs))})`
  );
}
{
  // An ended 100 W buy of ours with no reason recorded (written before reasons were kept)
  const holdKey = isoAt(2, 0);
  const holdEntry = { end_time: isoAt(5, 0), charging_power: 100 };
  const trader = scheduleHarness({ buying: { [holdKey]: holdEntry } });
  trader.ctx.state.owned_entries.buying[holdKey] = holdEntry;
  const schedules = schedulesOf(trader.config());
  const listedWith = (holdEnabled: boolean) => finishedWindows(trader.ctx.state, schedules, holdEnabled, SIX_O_FIVE_MS);
  check(
    "without a recorded reason, an ended 100 W buy is a hold while hold_enabled is on, as the runtime tells one",
    listedWith(true)[0]?.hold === true && listedWith(false)[0]?.hold === undefined,
    `(${JSON.stringify(listedWith(true))})`
  );
  trader.ctx.state.owned_window_reasons.buying[holdKey] = { reason: "a slow charge" };
  check("a recorded reason's own hold flag wins (none here: a buy)", listedWith(true)[0]?.hold === undefined);
}

// ---------- The reserve guard's fallback, applyPlan(ctx, [], [], keep) ----------
{
  const endedSell = plannedWindow("sell", at(5, 0), at(6, 0), 12000, "dawn sell");
  const trader = scheduleHarness();
  applyPlan(trader.ctx, [endedSell, runningSell, eveningSell], [dripBuy, nightBuy], undefined, at(4, 55));
  const keep = activeOwnedEntries(trader.ctx, SEVEN_O_FIVE_MS);
  keep.buying = { ...trader.ctx.state.owned_entries.buying };
  applyPlan(trader.ctx, [], [], keep, SEVEN_O_FIVE_MS);
  const selling = trader.config().scheduled_power_selling.schedule;
  check(
    "it drops our sells still to come, as before",
    !(keyOf(eveningSell) in selling) && !(keyOf(eveningSell) in trader.ctx.state.owned_entries.selling)
  );
  check(
    "it keeps the running sell and every buy, as before",
    keyOf(runningSell) in selling &&
      keyOf(dripBuy) in trader.ctx.state.owned_entries.buying &&
      keyOf(nightBuy) in trader.ctx.state.owned_entries.buying
  );
  check(
    "it keeps the ended sell, ours, with its reason",
    keyOf(endedSell) in selling &&
      trader.ctx.state.owned_window_reasons.selling[keyOf(endedSell)]?.reason === endedSell.reason
  );
}

// ---------- The gain gate: ended windows count on neither side ----------
{
  const nowMs = SEVEN_O_FIVE_MS;
  const input = gainGateInput(nowMs);
  const notEnded: AutoTraderState["owned_entries"] = {
    selling: { [keyOf(eveningSell)]: { end_time: isoAt(19, 0), power_watts: 15000 } },
    buying: { [keyOf(nightBuy)]: { end_time: isoAt(21, 0), charging_power: 10000 } },
  };
  const withEnded: AutoTraderState["owned_entries"] = {
    selling: {
      ...notEnded.selling,
      // The guard's stub: ended at 07:01, inside the current quarter (07:00–07:15)
      [keyOf(runningSell)]: { end_time: new Date(at(7, 1)).toISOString(), power_watts: 15000 },
    },
    buying: { ...notEnded.buying, [keyOf(dripBuy)]: { end_time: isoAt(6, 30), charging_power: 15000 } },
  };
  const existing = projectWithFixedWindows(withOwnedWindowsFixed(input, notEnded));
  const existingWithEnded = projectWithFixedWindows(withOwnedWindowsFixed(input, withEnded));
  check(
    "the written schedule's projection is the same with the ended windows still owned",
    isDeepStrictEqual(existing, existingWithEnded),
    `(${existing.revenueSek} vs ${existingWithEnded.revenueSek} SEK)`
  );
  // What the filter guards against: unfiltered, the stub would be simulated selling 07:05–07:15
  const unfiltered = projectWithFixedWindows({
    ...input,
    fixedSells: [...input.fixedSells, ...ownedEntriesAsWindows(withEnded.selling, "power_watts")],
    fixedBuys: [...input.fixedBuys, ...ownedEntriesAsWindows(withEnded.buying, "charging_power")],
  });
  check(
    "(unfiltered, the stub ended inside the current quarter would have changed it)",
    !isDeepStrictEqual(existing, unfiltered),
    `(${existing.revenueSek} vs ${unfiltered.revenueSek} SEK)`
  );
}

// ---------- A state file from before the reasons were kept ----------
{
  const owned: AutoTraderState["owned_entries"] = {
    selling: { [keyOf(eveningSell)]: { end_time: isoAt(19, 0), power_watts: 15000 } },
    buying: { [keyOf(dripBuy)]: { end_time: isoAt(6, 30), charging_power: 15000 } },
  };
  const oldFile = {
    owned_entries: owned,
    vetoes: [],
    forecast_log: {},
    last_plan: {
      generated_at: new Date(SIX_O_FIVE_MS).toISOString(),
      trigger: "opportunistic",
      horizon_end: isoAt(48, 0),
      projection: {
        startSocPercent: 60,
        minSocPercent: 30,
        minSocAt: isoAt(20, 0),
        endSocPercent: 40,
        plannedSellKwh: 15,
        autoExportKwh: 0,
        unavoidableImportKwh: 0,
        plannedBuyKwh: 3.75,
        estimatedRevenueSek: 20,
        baselineRevenueSek: 5,
      },
      notes: [],
      windows: [eveningSell, dripBuy, nightBuy].map(window => ({
        start: keyOf(window),
        end: new Date(window.endMs).toISOString(),
        watts: window.watts,
        kind: window.kind,
        reason: window.reason,
        expected_kwh: 1,
        avg_spot: 1,
      })),
    },
  };
  const loaded = stateFromParsedFile(JSON.parse(JSON.stringify(oldFile)));
  check(
    "it loads, its owned entries' reasons seeded from the last plan (the night buy isn't ours: no reason)",
    isDeepStrictEqual(loaded.owned_window_reasons, {
      selling: { [keyOf(eveningSell)]: { reason: eveningSell.reason } },
      buying: { [keyOf(dripBuy)]: { reason: dripBuy.reason } },
    }),
    `(${JSON.stringify(loaded.owned_window_reasons)})`
  );
  check(
    "a file without last_plan nor reasons loads with an empty record",
    isDeepStrictEqual(
      stateFromParsedFile({ owned_entries: owned, vetoes: [], forecast_log: {} }).owned_window_reasons,
      {
        selling: {},
        buying: {},
      }
    )
  );
  const fresh = stateFromParsedFile({});
  fresh.owned_window_reasons.buying.mutated = { reason: "must not leak" };
  fresh.owned_entries.buying.mutated = { end_time: isoAt(1, 0), charging_power: 1 };
  check(
    "loading never shares EMPTY_STATE's objects (the trader mutates its state in place)",
    !("mutated" in EMPTY_STATE.owned_window_reasons.buying) && !("mutated" in EMPTY_STATE.owned_entries.buying)
  );
}

finishSelftest();

/** A trader that applied the 06:05 plan */
function afterSixOFivePlan(): ReturnType<typeof scheduleHarness> {
  const trader = scheduleHarness();
  applyPlan(trader.ctx, [runningSell, eveningSell], [dripBuy, nightBuy], undefined, SIX_O_FIVE_MS);
  return trader;
}

/** applyPlan and friends on an in-memory config (empty schedules but for `buying`) and trader state */
function scheduleHarness({ buying = {} }: { buying?: Config["scheduled_power_buying"]["schedule"] } = {}): {
  ctx: ScheduleOwnershipContext;
  config: () => Config;
} {
  let config: Config = {
    ...default_config,
    scheduled_power_selling: { ...default_config.scheduled_power_selling, schedule: {} },
    scheduled_power_buying: { ...default_config.scheduled_power_buying, schedule: { ...buying } },
  };
  const state: AutoTraderState = structuredClone(EMPTY_STATE);
  const setConfig = (update: (previous: Config) => Config) => {
    config = update(config);
  };
  return { ctx: { state, setConfig: setConfig as unknown as TraderCtx["setConfig"] }, config: () => config };
}

/** What refreshStatus publishes as finished_windows for this trader, hold_enabled off */
function listedFinished(trader: ReturnType<typeof scheduleHarness>, nowMs: number): FinishedWindow[] {
  return finishedWindows(trader.ctx.state, schedulesOf(trader.config()), false, nowMs);
}

function schedulesOf(config: Config): TradingSchedules {
  return { selling: config.scheduled_power_selling.schedule, buying: config.scheduled_power_buying.schedule };
}

/** The user deletes this sell entry (the config page's patch, in effect) */
function deleteSellEntry(trader: ReturnType<typeof scheduleHarness>, key: string) {
  trader.ctx.setConfig(previous => {
    const selling = { ...previous.scheduled_power_selling.schedule };
    delete selling[key];
    return { ...previous, scheduled_power_selling: { ...previous.scheduled_power_selling, schedule: selling } };
  });
}

/** The user writes this buy entry (the config page's patch, in effect) */
function setBuyEntry(
  trader: ReturnType<typeof scheduleHarness>,
  key: string,
  entry: Config["scheduled_power_buying"]["schedule"][string]
) {
  trader.ctx.setConfig(previous => ({
    ...previous,
    scheduled_power_buying: {
      ...previous.scheduled_power_buying,
      schedule: { ...previous.scheduled_power_buying.schedule, [key]: entry },
    },
  }));
}

/** A 600 W house, no PV, a 60 % battery; 1.0 SEK all day but the evening at 2.0, published through tomorrow */
function gainGateInput(nowMs: number): PlannerInput {
  return {
    nowMs,
    prices: mkPrices(48, hour => (hour % 24 >= 17 && hour % 24 < 21 ? 2.0 : 1.0)),
    solarWattsAt: () => 0,
    houseLoadWattsAt: () => 600,
    parasiticWatts: 0,
    socPercent: 60,
    capacityWh: 65000,
    constraintTailHours: 12,
    fixedSells: [],
    fixedBuys: [],
    sellVetoWindows: [],
    buyVetoWindows: [],
    knobs: baseKnobs,
  };
}

function plannedWindow(
  kind: PlannedWindow["kind"],
  startMs: number,
  endMs: number,
  watts: number,
  reason: string,
  hold = false
): PlannedWindow {
  return { startMs, endMs, watts, kind, reason, expectedKwh: 1, avgSpot: 1, ...(hold ? { hold: true } : {}) };
}

/** hours:minutes (UTC) after the test day's midnight */
function at(hours: number, minutes: number): number {
  return testDayStartMs + hours * HOUR_MS + minutes * MINUTE_MS;
}

function isoAt(hours: number, minutes: number): string {
  return new Date(at(hours, minutes)).toISOString();
}

function keyOf(window: PlannedWindow): string {
  return new Date(window.startMs).toISOString();
}
