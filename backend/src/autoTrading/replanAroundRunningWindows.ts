/**
 * What a planning run plans around and which of our schedule entries survive it. The opportunistic and the
 * guard re-plans keep running sells. A running hold and, when enabled, a running charge can be re-planned
 * from the next quarter on. Other runs may also pass a running charge to preserve its key. No IO.
 */

import { isHoldWindow } from "./plannerKnobBounds.ts";
import { generatePlan } from "./planner.ts";
import { ownedEntriesAsWindows } from "./plannerInputs.ts";
import type { AutoTraderState } from "./autoTraderState.types.ts";
import type { FixedWindow, PlannerInput, PlanResult } from "./planner.types.ts";

type OwnedEntries = AutoTraderState["owned_entries"];

export type ReplanAroundRunningWindows = {
  /** What the plan ran on, including any running window it may reshape. */
  input: PlannerInput;
  result: PlanResult;
  /** The owned entries applyPlan keeps as they are, besides the plan's own windows */
  keepOwned: OwnedEntries;
};

/**
 * Main: plans with the running windows of ours in `running` (activeOwnedEntries, or none) kept, and says
 * which entries to keep. A re-planned window must be written back under the same key or applying the plan
 * would interrupt the charge loop mid-quarter.
 */
export function replanAroundRunningWindows(input: PlannerInput, running: OwnedEntries): ReplanAroundRunningWindows {
  const active = runningBuyEntry(running.buying, input);
  const keptWhole: OwnedEntries = {
    selling: running.selling,
    buying: Object.fromEntries(Object.entries(running.buying).filter(([key]) => key !== active?.key)),
  };
  const plannedInput: PlannerInput = {
    ...input,
    fixedSells: [...input.fixedSells, ...ownedEntriesAsWindows(keptWhole.selling, "power_watts")],
    fixedBuys: [...input.fixedBuys, ...ownedEntriesAsWindows(keptWhole.buying, "charging_power")],
    ...(active?.hold ? { runningHold: active.window } : active ? { runningBuy: active.window } : {}),
  };
  const result = generatePlan(plannedInput);
  if (!active || !(active.hold ? result.runningHoldReshaped : result.runningBuyReshaped)) {
    // Planned around as given (or nothing was running): every running entry stays as written
    return { input: plannedInput, result, keepOwned: running };
  }
  const carriesItOn = result.buys.some(
    window =>
      Boolean(window.hold) === active.hold &&
      window.startMs === active.window.startMs &&
      window.watts === active.window.watts
  );
  if (!carriesItOn) {
    throw new Error(
      `the plan re-planned the running ${active.hold ? "hold" : "buy"} ${active.key} but wrote no matching window starting there (buys: ${result.buys.map(window => `${new Date(window.startMs).toISOString()}→${new Date(window.endMs).toISOString()}@${window.watts}`).join(", ")})`
    );
  }
  return { input: plannedInput, result, keepOwned: keptWhole };
}

/**
 * Our windows don't overlap. The caller has already reconciled user edits and filtered for active entries.
 */
function runningBuyEntry(
  runningBuys: OwnedEntries["buying"],
  input: PlannerInput
): { key: string; window: FixedWindow; hold: boolean } | undefined {
  for (const [key, entry] of Object.entries(runningBuys)) {
    const watts = Number(entry.charging_power);
    const window = { startMs: +new Date(key), endMs: +new Date(entry.end_time), watts };
    const hold = isHoldWindow(watts, input.knobs.hold_enabled);
    if ((hold || input.runningBuyReplanEnabled) && watts > 0 && isFinite(window.startMs) && isFinite(window.endMs)) {
      return { key, window, hold };
    }
  }
  return undefined;
}
