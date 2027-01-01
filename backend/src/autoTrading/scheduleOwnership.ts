/**
 * Which config schedule entries the auto-trader owns, and the schedule reads and writes that hinge on
 * it: reconciling user edits/deletions into ownership and vetoes, writing a plan back into the
 * schedules, and stubbing a running sell window the guard has to stop. A window of ours that has ended
 * stays in the schedule, and ours, until the 24 h prune (finishedWindows.ts lists them in the status).
 */

import type { Config } from "../config/config.types.ts";
import { logLog } from "../utilities/logging.ts";
import { isHoldWindow } from "./plannerKnobBounds.ts";
import { boundedTradingKnob } from "./plannerKnobs.ts";
import { reconcileCommittedBuy, type AutoTraderState } from "./autoTraderState.ts";
import { ENDED_ENTRY_RETENTION_MS, plannedWindowReasons, reasonsForOwnedEntries } from "./finishedWindows.ts";
import type { PlannedWindow, PlannerInput } from "./planner.types.ts";
import type { TraderCtx } from "./traderContext.ts";

/** The parts of the trader context the ownership bookkeeping reads and writes */
export type ScheduleOwnershipContext = Pick<TraderCtx, "state" | "setConfig">;

type OwnedEntries = AutoTraderState["owned_entries"];

/**
 * Compare the live config schedules against the entries we believe we own.
 * - entry present & value-identical → still ours (may be replaced/removed by a new plan)
 * - entry present but value differs → the user edited it: it becomes theirs (fixed window)
 * - entry missing & window not over → the user deleted it: honour a veto for that time range
 *   (unless one of the user's entries overlaps the range — then the user merely reshaped the window;
 *   an entry of ours there, such as one that ended and stays for a day, is no reshape)
 * - entry missing & window over → the user cleared away one that already ran: no longer ours, no veto
 * The reasons record follows the ownership: an entry that is no longer ours loses its reason.
 */
export function reconcileOwnership(ctx: ScheduleOwnershipContext, cfg: Config, now: number = Date.now()) {
  const next: OwnedEntries = { selling: {}, buying: {} };
  const userSellEntries = entriesNotOwned(
    cfg.scheduled_power_selling.schedule,
    ctx.state.owned_entries.selling,
    "power_watts"
  );
  const userBuyEntries = entriesNotOwned(
    cfg.scheduled_power_buying.schedule,
    ctx.state.owned_entries.buying,
    "charging_power"
  );
  for (const [key, owned] of Object.entries(ctx.state.owned_entries.selling)) {
    const inConfig = cfg.scheduled_power_selling.schedule[key];
    if (inConfig && entriesEqual(inConfig, owned, "power_watts")) {
      next.selling[key] = owned;
    } else if (!inConfig && +new Date(owned.end_time) > now) {
      if (scheduleOverlapsRange(userSellEntries, +new Date(key), +new Date(owned.end_time))) {
        logLog("Auto trader: our sell window", key, "was reshaped by the user — theirs now, no veto");
      } else {
        ctx.state.vetoes.push({
          start: key,
          end: owned.end_time,
          kind: "sell",
          noticed_at: new Date(now).toISOString(),
        });
        logLog("Auto trader: user removed our sell window", key, "→ won't re-plan selling in that range");
      }
    }
  }
  const holdEnabled = cfg.automatic_trading.hold_enabled === true;
  let chargeEdited = false;
  for (const [key, owned] of Object.entries(ctx.state.owned_entries.buying)) {
    const inConfig = cfg.scheduled_power_buying.schedule[key];
    if (inConfig && entriesEqual(inConfig, owned, "charging_power")) {
      next.buying[key] = owned;
      continue;
    }
    if (+new Date(owned.end_time) <= now) continue;
    if (!isHoldWindow(Number(owned.charging_power), holdEnabled)) chargeEdited = true;
    if (!inConfig) {
      if (scheduleOverlapsRange(userBuyEntries, +new Date(key), +new Date(owned.end_time))) {
        logLog("Auto trader: our buy window", key, "was reshaped by the user — theirs now, no veto");
      } else {
        ctx.state.vetoes.push({
          start: key,
          end: owned.end_time,
          kind: "buy",
          noticed_at: new Date(now).toISOString(),
        });
        logLog("Auto trader: user removed our buy window", key, "→ won't re-plan buying in that range");
      }
    }
  }
  ctx.state.owned_entries = next;
  ctx.state.owned_window_reasons = reasonsForOwnedEntries(next, ctx.state.owned_window_reasons);
  ctx.state.vetoes = ctx.state.vetoes.filter(veto => +new Date(veto.end) > now);
  reconcileCommittedBuy(
    ctx.state,
    now,
    holdEnabled,
    chargeEdited,
    boundedTradingKnob(
      "running_buy_replan_interval_minutes",
      cfg.automatic_trading.running_buy_replan_interval_minutes
    ) > 0,
    userBuyEntries
  );
}

/**
 * Write a generated plan into the config schedules. Only entries we own (value-identical to what
 * we last wrote) are replaced; user entries are never touched. `keepOwned` entries survive the
 * replacement and stay ours — used to protect currently-active windows during hourly replans. An
 * entry of ours whose window has ended at nowMs stays too, as ours, so the schedule and the Trading
 * page still show what ran (a buy every re-plan adds would otherwise vanish at the next one), unless
 * the plan has a window at its key: the plan's window replaces it then. Entries that ended over
 * ENDED_ENTRY_RETENTION_MS ago are pruned, ours and the user's, from the schedule and the ownership.
 */
export function applyPlan(
  ctx: ScheduleOwnershipContext,
  sells: PlannedWindow[],
  buys: PlannedWindow[],
  keepOwned: OwnedEntries = { selling: {}, buying: {} },
  nowMs: number = Date.now()
) {
  const newOwned: OwnedEntries = {
    selling: { ...keepOwned.selling },
    buying: { ...keepOwned.buying },
  };
  for (const window of sells) {
    newOwned.selling[new Date(window.startMs).toISOString()] = {
      end_time: new Date(window.endMs).toISOString(),
      power_watts: window.watts,
    };
  }
  for (const window of buys) {
    newOwned.buying[new Date(window.startMs).toISOString()] = {
      end_time: new Date(window.endMs).toISOString(),
      charging_power: window.watts,
    };
  }
  const plannedSellKeys = new Set(sells.map(window => new Date(window.startMs).toISOString()));
  const plannedBuyKeys = new Set(buys.map(window => new Date(window.startMs).toISOString()));
  const pruneBeforeMs = nowMs - ENDED_ENTRY_RETENTION_MS;

  ctx.setConfig(prev => {
    const selling = { ...prev.scheduled_power_selling.schedule };
    const buying = { ...prev.scheduled_power_buying.schedule };
    // Drop every entry we own (value-identical) — the new plan fully replaces our windows, except
    // the ones explicitly kept and the ones that have ended. One that has ended at a key the plan
    // writes is dropped too, or the loop below would take it for the user's and drop the plan's window.
    for (const [key, owned] of Object.entries(ctx.state.owned_entries.selling)) {
      if (keepOwned.selling[key] || !selling[key] || !entriesEqual(selling[key], owned, "power_watts")) continue;
      if (hasEnded(owned, nowMs) && !plannedSellKeys.has(key)) newOwned.selling[key] = owned;
      else delete selling[key];
    }
    for (const [key, owned] of Object.entries(ctx.state.owned_entries.buying)) {
      if (keepOwned.buying[key] || !buying[key] || !entriesEqual(buying[key], owned, "charging_power")) continue;
      if (hasEnded(owned, nowMs) && !plannedBuyKeys.has(key)) newOwned.buying[key] = owned;
      else delete buying[key];
    }
    // Never overwrite an entry the user owns at the same key
    for (const [key, entry] of Object.entries(newOwned.selling)) {
      if (!selling[key]) selling[key] = entry;
      else if (!entriesEqual(selling[key], entry, "power_watts")) delete newOwned.selling[key];
    }
    for (const [key, entry] of Object.entries(newOwned.buying)) {
      if (!buying[key]) buying[key] = entry;
      else if (!entriesEqual(buying[key], entry, "charging_power")) delete newOwned.buying[key];
    }
    // Entries (ours or the user's) whose window ended over a day ago are dead weight in the UI
    const prunedSelling = pickEntries(selling, (_, entry) => !endedBefore(entry, pruneBeforeMs));
    const prunedBuying = pickEntries(buying, (_, entry) => !endedBefore(entry, pruneBeforeMs));
    // An identical regeneration must be a no-op, not config churn (delete+re-add shuffles key
    // order, so compare with sorted keys)
    if (
      canonicalSchedule(prunedSelling) === canonicalSchedule(prev.scheduled_power_selling.schedule) &&
      canonicalSchedule(prunedBuying) === canonicalSchedule(prev.scheduled_power_buying.schedule)
    ) {
      return prev;
    }
    return {
      ...prev,
      scheduled_power_selling: { ...prev.scheduled_power_selling, schedule: prunedSelling },
      scheduled_power_buying: { ...prev.scheduled_power_buying, schedule: prunedBuying },
    };
  });
  // Ownership never points at an entry the prune removed
  ctx.state.owned_entries = {
    selling: pickEntries(newOwned.selling, (_, entry) => !endedBefore(entry, pruneBeforeMs)),
    buying: pickEntries(newOwned.buying, (_, entry) => !endedBefore(entry, pruneBeforeMs)),
  };
  ctx.state.owned_window_reasons = reasonsForOwnedEntries(
    ctx.state.owned_entries,
    plannedWindowReasons(sells, buys),
    ctx.state.owned_window_reasons
  );
}

/**
 * End every currently-running owned sell window in a minute (stub instead of delete so the entry
 * stays visible as history). Used when the active window itself breaches the reserve — the
 * re-plan treats active windows as immutable and could not stop it. The follow-up re-plan then
 * deliberately keeps the ≤60s remnant as a fixed "active" window: deleting it would erase the
 * history, and nothing new can be scheduled into a minute that is already passing.
 */
export function stubActiveSellWindows(ctx: ScheduleOwnershipContext, now: number) {
  const activeSelling = activeOwnedEntries(ctx, now).selling;
  const shortenedStubs: Record<string, { end_time: string; power_watts: number }> = {};
  ctx.setConfig(prev => {
    const selling = { ...prev.scheduled_power_selling.schedule };
    for (const [key, owned] of Object.entries(activeSelling)) {
      if (selling[key] && entriesEqual(selling[key], owned, "power_watts")) {
        const stubEnd = new Date(now + 60_000).toISOString();
        selling[key] = { ...selling[key], end_time: stubEnd };
        shortenedStubs[key] = { end_time: stubEnd, power_watts: Number(owned.power_watts) };
      }
    }
    return { ...prev, scheduled_power_selling: { ...prev.scheduled_power_selling, schedule: selling } };
  });
  for (const [key, stub] of Object.entries(shortenedStubs)) {
    ctx.state.owned_entries.selling[key] = stub;
    logLog("Auto trader guard: ending active sell window", key, "now to protect the reserve");
  }
}

/** Owned entries whose window is executing right now (start ≤ now < end). */
export function activeOwnedEntries(ctx: ScheduleOwnershipContext, now: number): OwnedEntries {
  const isActive = (key: string, entry: { end_time: string }) =>
    +new Date(key) <= now && +new Date(entry.end_time) > now;
  return {
    selling: pickEntries(ctx.state.owned_entries.selling, isActive),
    buying: pickEntries(ctx.state.owned_entries.buying, isActive),
  };
}

/** Fresh runs replace everything except running charges when the end-of-charge protections apply. */
export function runningForPlan(
  ctx: ScheduleOwnershipContext,
  input: PlannerInput,
  keepActiveWindows: boolean
): OwnedEntries {
  const running = activeOwnedEntries(ctx, input.nowMs);
  if (keepActiveWindows) return running;
  const buying = input.runningBuyReplanEnabled
    ? pickEntries(running.buying, (_, entry) => !isHoldWindow(entry.charging_power, input.knobs.hold_enabled))
    : {};
  return { selling: {}, buying };
}

/**
 * Owned entries whose window hasn't ended at nowMs (running or still to come): what the trader's schedule
 * will still do. The ended ones stay owned until the prune, as history.
 */
export function ownedEntriesNotEnded(ownedEntries: OwnedEntries, nowMs: number): OwnedEntries {
  return {
    selling: pickEntries(ownedEntries.selling, (_, entry) => !hasEnded(entry, nowMs)),
    buying: pickEntries(ownedEntries.buying, (_, entry) => !hasEnded(entry, nowMs)),
  };
}

/** The window has ended at nowMs. An unparseable end (NaN) hasn't: that entry is treated as before, replaced. */
function hasEnded(entry: { end_time: string }, nowMs: number): boolean {
  return +new Date(entry.end_time) <= nowMs;
}

/**
 * The window ended before pruneBeforeMs. Unparseable dates (NaN) are deliberately kept — deleting what we
 * can't interpret is worse.
 */
function endedBefore(entry: { end_time: string }, pruneBeforeMs: number): boolean {
  return +new Date(entry.end_time) < pruneBeforeMs;
}

/** Object.fromEntries + filter over a schedule/ownership map, preserving the value type. */
function pickEntries<EntryType extends { end_time: string }>(
  entries: Record<string, EntryType>,
  keep: (key: string, entry: EntryType) => boolean
): Record<string, EntryType> {
  return Object.fromEntries(Object.entries(entries).filter(([key, entry]) => keep(key, entry)));
}

/** The schedule's entries that aren't ours (no value-identical entry in the ownership record): the user's */
function entriesNotOwned<EntryType extends { end_time: string } & Record<string, unknown>>(
  schedule: Record<string, EntryType>,
  owned: Record<string, { end_time: string } & Record<string, unknown>>,
  powerKey: "power_watts" | "charging_power"
): Record<string, EntryType> {
  return pickEntries(schedule, (key, entry) => !(owned[key] && entriesEqual(entry, owned[key], powerKey)));
}

/** Schedule serialized with sorted keys — insertion order must not defeat equality checks. */
function canonicalSchedule(schedule: Record<string, { end_time: string }>): string {
  return JSON.stringify(
    Object.keys(schedule)
      .sort()
      .map(key => [key, schedule[key]])
  );
}

/** True when any schedule entry overlaps [rangeStartMs, rangeEndMs). */
function scheduleOverlapsRange(
  schedule: Record<string, { end_time: string }>,
  rangeStartMs: number,
  rangeEndMs: number
): boolean {
  return Object.entries(schedule).some(([entryKey, entry]) => {
    const entryStartMs = +new Date(entryKey);
    const entryEndMs = +new Date(entry.end_time);
    return isFinite(entryStartMs) && isFinite(entryEndMs) && entryStartMs < rangeEndMs && entryEndMs > rangeStartMs;
  });
}

export function entriesEqual(
  a: { end_time: string } & Record<string, unknown>,
  b: { end_time: string } & Record<string, unknown>,
  powerKey: string
) {
  return a.end_time === b.end_time && Number(a[powerKey]) === Number(b[powerKey]);
}
