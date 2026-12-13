/**
 * Self-test of the Trading page's windows table (frontend/src/helpers/traderPanelWindows.ts, pure; it lives
 * here because the selftest runner only discovers backend files). A window is listed as ended only while it
 * is still the trader's in the schedule: not one the user deleted or edited, nor a plan window a user entry
 * kept from being written, even when the status's ownership record hasn't caught up; not past 24 h, though the
 * status stops refreshing while trading is off; the ended ones oldest first, then the plan's still to come.
 * Statuses from older backends (no finished_windows, no owned_entries) still split. Run from backend/ with:
 *   yarn node src/autoTrading/traderPanelWindows.selftest.ts
 */
import { isDeepStrictEqual } from "util";
import { traderPanelWindows } from "../../../frontend/src/helpers/traderPanelWindows.ts";
import { default_config } from "../config/config.ts";
import { check, finishSelftest, HOUR_MS, testDayStartMs } from "./plannerSelftestFixtures.ts";
import type { Config } from "../config/config.types.ts";
import type { AutoTraderState, AutoTraderStatus, FinishedWindow, StateWindow } from "./autoTraderState.types.ts";

const MINUTE_MS = 60_000;
const NOW_MS = at(9, 5);

const dripBuy = stateWindow("buy", at(6, 15), at(6, 30), 15000, "drip buy before the morning peak");
const secondDripBuy = stateWindow("buy", at(8, 15), at(8, 30), 15000, "second drip buy");
const eveningSell = stateWindow("sell", at(18, 0), at(19, 0), 15000, "evening peak sell");
const nightHold = { ...stateWindow("buy", at(22, 0), at(30, 0), 100, "hold through the night"), hold: true };

// ---------- A new backend: what is still ours in the schedule ----------
{
  // The status came at 08:05: the 06:15 drip buy listed as ended, the 08:15 one still planned
  const status = newBackendStatus([finishedOf(dripBuy)], [secondDripBuy, eveningSell, nightHold]);
  const config = configWith([dripBuy, secondDripBuy, eveningSell, nightHold]);
  const rows = traderPanelWindows(status, config, NOW_MS);
  check(
    "ended first, oldest first (the one that ended since the status too), then the plan's still to come in order",
    isDeepStrictEqual(
      rows.map(row => `${row.kind} ${hoursOf(row.start)} ${row.ended ? "ended" : "ahead"}`),
      ["buy 6.25 ended", "buy 8.25 ended", "sell 18.00 ahead", "buy 22.00 ahead"]
    ),
    `(${rows.map(row => `${row.kind} ${hoursOf(row.start)} ${row.ended}`).join(", ")})`
  );
  check(
    "each with its reason; the hold keeps its flag",
    rows[0]?.reason === dripBuy.reason && rows[1]?.reason === secondDripBuy.reason && rows[3]?.hold === true
  );
}
{
  const status = newBackendStatus([finishedOf(dripBuy)], [secondDripBuy, eveningSell]);
  const deleted = configWith([dripBuy, eveningSell]);
  check(
    "a plan window the user deleted isn't listed as ended (the ownership record hasn't caught up)",
    !traderPanelWindows(status, deleted, NOW_MS).some(row => row.start === secondDripBuy.start)
  );
  const edited = configWith([dripBuy, { ...secondDripBuy, watts: 5000 }, eveningSell]);
  check(
    "nor one the user edited",
    !traderPanelWindows(status, edited, NOW_MS).some(row => row.start === secondDripBuy.start)
  );
}
{
  // A user entry held the 08:15 start, so applyPlan never wrote or owned the plan's window there
  const status = newBackendStatus([], [secondDripBuy, eveningSell]);
  delete status.owned_entries!.buying[secondDripBuy.start];
  const userEntryThere = configWith([{ ...secondDripBuy, end: isoAt(9, 0), watts: 3000 }, eveningSell]);
  check(
    "nor a plan window a user entry at its start kept from being written",
    !traderPanelWindows(status, userEntryThere, NOW_MS).some(row => row.start === secondDripBuy.start)
  );
}
{
  const status = newBackendStatus([finishedOf(dripBuy)], [eveningSell]);
  const editedSinceStatus = configWith([{ ...dripBuy, watts: 5000 }, eveningSell]);
  check(
    "a finished window the user edited since the status was published isn't listed",
    !traderPanelWindows(status, editedSinceStatus, NOW_MS).some(row => row.start === dripBuy.start)
  );
}
{
  // Stubbed by the guard: the backend's row has the end it really had, the plan the one first planned
  const stubbedSell = stateWindow("sell", at(6, 45), at(7, 30), 15000, "morning peak sell");
  const stubEnd = new Date(at(7, 1)).toISOString();
  const status = newBackendStatus([{ ...finishedOf(stubbedSell), end: stubEnd }], [stubbedSell, eveningSell]);
  const config = configWith([{ ...stubbedSell, end: stubEnd }, eveningSell]);
  const rows = traderPanelWindows(status, config, NOW_MS).filter(row => row.start === stubbedSell.start);
  check(
    "a window both lists name shows once, with the end it really had",
    rows.length === 1 && rows[0].end === stubEnd && rows[0].ended,
    `(${JSON.stringify(rows)})`
  );
}

// ---------- 24 h, though the status stopped refreshing ----------
{
  // Trading switched off at 08:05: the status keeps what it said then
  const status = newBackendStatus([finishedOf(dripBuy)], [secondDripBuy, eveningSell]);
  const config = configWith([dripBuy, secondDripBuy, eveningSell]);
  const nextDayMs = at(30, 31);
  const rows = traderPanelWindows(status, config, nextDayMs);
  check(
    "the next day past 06:30 the 06:15 drip buy is gone; 08:15 and the evening sell (ended) still listed",
    isDeepStrictEqual(
      rows.map(row => hoursOf(row.start)),
      ["8.25", "18.00"]
    ) && rows.every(row => row.ended),
    `(${rows.map(row => hoursOf(row.start)).join(", ")})`
  );
  check("two days on, nothing ended is listed", traderPanelWindows(status, config, at(48 + 19, 1)).length === 0);
}

// ---------- An older backend; no config yet ----------
{
  const oldStatus: AutoTraderStatus = { enabled: true, last_plan: lastPlan([dripBuy, secondDripBuy, eveningSell]) };
  const rows = traderPanelWindows(oldStatus, configWith([secondDripBuy, eveningSell]), NOW_MS);
  check(
    "no finished_windows nor owned_entries: ended plan windows still in the schedule are ended, the rest ahead",
    isDeepStrictEqual(
      rows.map(row => `${hoursOf(row.start)} ${row.ended ? "ended" : "ahead"}`),
      ["8.25 ended", "18.00 ahead"]
    ),
    `(${rows.map(row => `${hoursOf(row.start)} ${row.ended}`).join(", ")})`
  );
}
{
  const status = newBackendStatus([finishedOf(dripBuy)], [secondDripBuy, eveningSell]);
  const rows = traderPanelWindows(status, undefined, NOW_MS);
  check(
    "before the config arrives: nothing listed as ended, the plan's windows ahead still are",
    rows.length === 1 && rows[0].start === eveningSell.start && !rows[0].ended
  );
}

finishSelftest();

/**
 * A new backend's status: these finished windows, a last plan of these windows, all of them owned (a finished
 * window as it ended up, where the plan still has it as first planned)
 */
function newBackendStatus(finished: FinishedWindow[], planWindows: StateWindow[]): AutoTraderStatus {
  const owned: AutoTraderState["owned_entries"] = { selling: {}, buying: {} };
  for (const window of [...planWindows, ...finished]) {
    if (window.kind === "sell") owned.selling[window.start] = { end_time: window.end, power_watts: window.watts };
    else owned.buying[window.start] = { end_time: window.end, charging_power: window.watts };
  }
  return { enabled: true, last_plan: lastPlan(planWindows), finished_windows: finished, owned_entries: owned };
}

/** The config's schedules holding exactly these windows */
function configWith(windows: Pick<FinishedWindow, "start" | "end" | "watts" | "kind">[]): Config {
  const selling: Config["scheduled_power_selling"]["schedule"] = {};
  const buying: Config["scheduled_power_buying"]["schedule"] = {};
  for (const window of windows) {
    if (window.kind === "sell") selling[window.start] = { end_time: window.end, power_watts: window.watts };
    else buying[window.start] = { end_time: window.end, charging_power: window.watts };
  }
  return {
    ...default_config,
    scheduled_power_selling: { ...default_config.scheduled_power_selling, schedule: selling },
    scheduled_power_buying: { ...default_config.scheduled_power_buying, schedule: buying },
  };
}

function lastPlan(windows: StateWindow[]): AutoTraderStatus["last_plan"] {
  return {
    generated_at: isoAt(8, 5),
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
    windows,
  };
}

function finishedOf(window: StateWindow): FinishedWindow {
  return { start: window.start, end: window.end, watts: window.watts, kind: window.kind, reason: window.reason };
}

function stateWindow(kind: StateWindow["kind"], startMs: number, endMs: number, watts: number, reason: string) {
  return {
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    watts,
    kind,
    reason,
    expected_kwh: 1,
    avg_spot: 1,
  } satisfies StateWindow;
}

/** hours:minutes (UTC) after the test day's midnight */
function at(hours: number, minutes: number): number {
  return testDayStartMs + hours * HOUR_MS + minutes * MINUTE_MS;
}

function isoAt(hours: number, minutes: number): string {
  return new Date(at(hours, minutes)).toISOString();
}

function hoursOf(iso: string): string {
  return ((+new Date(iso) - testDayStartMs) / HOUR_MS).toFixed(2);
}
