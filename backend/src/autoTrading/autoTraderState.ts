import { promises as fs_promises } from "fs";
import path from "path";
import process from "process";
import { errorLog } from "../utilities/logging.ts";
import { lastPlanReasons, reasonsForOwnedEntries } from "./finishedWindows.ts";
import type { AutoTraderState } from "./autoTraderState.types.ts";

export type {
  AutoTraderState,
  AutoTraderStatus,
  StateWindow,
  DayForecast,
  RealizedDay,
} from "./autoTraderState.types.ts";

export const EMPTY_STATE: AutoTraderState = {
  owned_entries: { selling: {}, buying: {} },
  owned_window_reasons: { selling: {}, buying: {} },
  vetoes: [],
  forecast_log: {},
};

export async function loadAutoTraderState(): Promise<AutoTraderState> {
  try {
    const raw = await fs_promises.readFile(stateFilePath(), { encoding: "utf-8" });
    return stateFromParsedFile(JSON.parse(raw));
  } catch (e) {
    // Missing file is the normal first boot; anything else (corrupt JSON, IO error) means we lost
    // track of which schedule entries are ours and must be loud about it.
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
      errorLog(
        "Auto trader: failed to load state file — starting with empty state, ownership of existing schedule entries is lost",
        e
      );
    }
    return structuredClone(EMPTY_STATE);
  }
}

export async function saveAutoTraderState(state: AutoTraderState) {
  try {
    await fs_promises.writeFile(stateFilePath(), JSON.stringify(state, null, 2), { encoding: "utf-8" });
  } catch (e) {
    errorLog("Auto trader: failed to persist state file", e);
  }
}

/**
 * A parsed state file with every field the current code expects: a field the file lacks takes its empty
 * default (a copy — the trader mutates its state in place, which must never reach EMPTY_STATE). A file from
 * before owned_window_reasons existed gets it seeded from the last plan, which lists the reasons for most of
 * the owned entries (not for a running window an opportunistic re-plan kept).
 */
export function stateFromParsedFile(parsed: Partial<AutoTraderState>): AutoTraderState {
  const state: AutoTraderState = { ...structuredClone(EMPTY_STATE), ...parsed };
  if (!parsed.owned_window_reasons) {
    state.owned_window_reasons = reasonsForOwnedEntries(state.owned_entries, lastPlanReasons(state.last_plan));
  }
  return state;
}

function stateFilePath() {
  return path.dirname(process.argv[1]) + "/../auto_trader_state.json";
}
