import type { AutoTraderStatus, FinishedWindow } from "../../../backend/src/autoTrading/autoTraderState.types";

export type TraderPanelWindow = FinishedWindow & { ended: boolean };

/**
 * The Trading page's windows table: the trader's windows that have ended (the backend keeps them in the
 * schedule for a day and lists them in finished_windows), oldest first, then the last plan's windows still to
 * come, in the plan's order. A window the backend lists as ended shows once, with the end it really had; a
 * plan window that ended since the status was published joins the ended ones. Older backends publish no
 * finished_windows, and their plan windows split at nowMs the same way.
 */
export function traderPanelWindows(status: AutoTraderStatus, nowMs: number): TraderPanelWindow[] {
  const finished = status.finished_windows ?? [];
  const planWindows = (status.last_plan?.windows ?? []).filter(window => !sameWindowListed(finished, window));
  const ended = [...finished, ...planWindows.filter(window => +new Date(window.end) <= nowMs)].sort(
    (earlier, later) => +new Date(earlier.start) - +new Date(later.start)
  );
  const upcoming = planWindows.filter(window => !(+new Date(window.end) <= nowMs));
  return [...ended.map(window => panelWindow(window, true)), ...upcoming.map(window => panelWindow(window, false))];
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
