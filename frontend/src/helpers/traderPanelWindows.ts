// backend/src/autoTrading/traderPanelWindows.selftest.ts runs this file under Node's type stripping (the selftest
// runner only finds backend files): keep the explicit .ts extensions, no ~/ alias, and only erasable TypeScript
// syntax here, or `yarn selftest` breaks.
import { endedWithinRetention, stillOursInSchedule } from "../../../backend/src/autoTrading/finishedWindows.ts";
import type { TradingSchedules } from "../../../backend/src/autoTrading/finishedWindows.ts";
import type { AutoTraderStatus, FinishedWindow } from "../../../backend/src/autoTrading/autoTraderState.types.ts";
import type { Config } from "../../../backend/src/config/config.types.ts";

export type TraderPanelWindow = FinishedWindow & { ended: boolean };

/**
 * The Trading page's windows table: the trader's windows that have ended in the last 24 h, oldest first, then
 * the last plan's windows still to come, in the plan's order. Ended ones are the backend's finished_windows
 * plus plan windows whose end passed since the status was published, each only while it is still the trader's
 * window in the schedule (stillOursInSchedule): not one the user deleted or edited, or that a user entry at its
 * start kept from being written, even before the backend's next reconcile catches up. Without the config to
 * check against, no ended ones. The 24 h is applied here too: the status stops refreshing while trading is off.
 * Backends from before finished_windows existed publish none: their ended plan windows are still checked
 * against the schedule and owned_entries. Only those from before owned_entries (#38) lack it too, and are
 * checked against the schedule alone. A window the backend lists as ended shows once, with the end it really had.
 */
export function traderPanelWindows(
  status: AutoTraderStatus,
  config: Config | undefined,
  nowMs: number
): TraderPanelWindow[] {
  const finished = status.finished_windows ?? [];
  const planWindows = (status.last_plan?.windows ?? []).filter(window => !sameWindowListed(finished, window));
  const schedules: TradingSchedules | undefined = config && {
    selling: config.scheduled_power_selling?.schedule ?? {},
    buying: config.scheduled_power_buying?.schedule ?? {},
  };
  const ended = schedules
    ? [...finished, ...planWindows.filter(window => hasEndedBy(window, nowMs))]
        .filter(
          window =>
            endedWithinRetention(window.end, nowMs) && stillOursInSchedule(window, schedules, status.owned_entries)
        )
        .sort((earlier, later) => +new Date(earlier.start) - +new Date(later.start))
    : [];
  const upcoming = planWindows.filter(window => !hasEndedBy(window, nowMs));
  return [...ended.map(window => panelWindow(window, true)), ...upcoming.map(window => panelWindow(window, false))];
}

function hasEndedBy(window: FinishedWindow, nowMs: number): boolean {
  return +new Date(window.end) <= nowMs;
}

/** Our windows don't share a start within a kind, so kind and start name one */
function sameWindowListed(listed: FinishedWindow[], window: FinishedWindow): boolean {
  return listed.some(
    listedWindow => listedWindow.kind === window.kind && +new Date(listedWindow.start) === +new Date(window.start)
  );
}

function panelWindow(window: FinishedWindow, ended: boolean): TraderPanelWindow {
  return {
    start: window.start,
    end: window.end,
    watts: window.watts,
    kind: window.kind,
    ...(window.hold ? { hold: true } : {}),
    reason: window.reason,
    ended,
  };
}
