/**
 * Battery feed to the grid (EDF with PV, EDG without), queued as desired state. Switching it on waits for the
 * solar priority (SEP) the energy-distribution enforcement is writing back: after a grid reconnect it reads
 * Battery-Load-Grid, where the firmware NAKs EDF1, and the SEP write that repairs it clears an EDG1 ACKed just
 * before (112 reconnects up to 2026-12-29: EDF1 was NAKed the 5 times it went out without SEP01 written first,
 * never after it). Without the wait SEP01 mostly goes first, but nothing makes it: the effects that react to the
 * DM050 answer change their order from round to round, HECS can be too old to judge, and SEP01 can be held by the
 * session's identical-setter gate or be refused.
 * It waits on SEP and not on "Feed to the utility" (EDC): EDF1 was ACKed 7 times with EDC reading disabled and
 * EDC1 not sent yet, and the reset HECS can read EDC enabled before SEP is back.
 */
import { type Accessor, createEffect, createMemo, untrack } from "solid-js";
import type { EnergyDistributionStatus } from "../energyDistribution/energyDistribution.types.ts";
import { ENERGY_DISTRIBUTION_FIELD_LABELS, UNMANAGED } from "../energyDistribution/energyDistributionProfile.ts";
import type { SetterQueueItem, UsbValues } from "../inverterComms/inverterComms.types.ts";
import { logLog, warnLog } from "../utilities/logging.ts";

/**
 * SEP read back within 30 s of all 111 reconnects it was restored on (median 17 s). A restore that takes
 * longer than this is failing, and the enforcement pages that; the feed then goes out as if nothing were
 * pending (on 2026-11-05 the firmware took EDG1 under Battery-Load-Grid). A guard, so the hold can't get stuck.
 */
export const FEED_SWITCH_ON_MAX_HOLD_MS = 60_000;

export type FeedSwitchOnHold = {
  /** Why EDF1/EDG1 have to wait right now, or undefined */
  heldBecause: Accessor<string | undefined>;
  /** What the enforcement still has to restore on the grid, or undefined; it outlasts the hold's maximum */
  pendingRestore: Accessor<string | undefined>;
};

export function wireFeedSwitches({
  wantFeedIntoGrid,
  gridOffInForce,
  switchOnHold,
  $usbValues,
  queueSetter,
}: {
  /** Undefined: not decided yet, or not safe to switch on yet. Nothing is queued then */
  wantFeedIntoGrid: Accessor<boolean | undefined>;
  gridOffInForce: Accessor<boolean>;
  switchOnHold: FeedSwitchOnHold;
  $usbValues: UsbValues;
  queueSetter: (item: SetterQueueItem) => void;
}): void {
  createEffect(() => {
    const feedIntoGrid = wantFeedIntoGrid();
    if (feedIntoGrid == undefined) return;
    if (gridOffInForce()) return;
    // Switching off never waits
    if (feedIntoGrid && switchOnHold.heldBecause() !== undefined) return;
    // Desired state, queued even when the readback already matches: that replaces any queued
    // opposite command (which would otherwise still land once its identical-setter gate opened),
    // and the session drops a setter the inverter already holds without sending anything.
    const commandsToQueue: ("EDF" | "EDG")[] = [];
    if ($usbValues.battery_discharge_to_feed_grid_when_solar_input_loss) commandsToQueue.push("EDG");
    if ($usbValues.battery_discharge_to_feed_grid_when_solar_input_normal) commandsToQueue.push("EDF");
    for (const command of commandsToQueue) {
      // replacesPrefix drops any queued-but-unsent command for the same parameter
      queueSetter({
        command: `${command}${feedIntoGrid ? 1 : 0}`,
        replacesPrefix: command,
        refreshAfterSend: ["HECS"],
      });
    }
  });
  // One line per hold that keeps a wanted feed waiting, however often the wish comes and goes meanwhile (AC
  // charging reads on for a while after a reconnect), and one when that hold ends
  createEffect<boolean>(logged => {
    const reason = switchOnHold.heldBecause();
    if (reason === undefined) {
      if (logged) untrack(() => logHoldEnded(switchOnHold, gridOffInForce));
      return false;
    }
    if (logged || !wantFeedIntoGrid()) return logged;
    logLog(
      `Battery feed: EDF1/EDG1 wait until the energy settings are back (${reason}), at most ${FEED_SWITCH_ON_MAX_HOLD_MS / 1000} s`
    );
    return true;
  }, false);
}

/** SEP reads differently from the profile in force: hold for at most FEED_SWITCH_ON_MAX_HOLD_MS from when it first did, on the grid */
export function createFeedSwitchOnHold({
  energyDistributionStatus,
  gridOffInForce,
  clockTick,
  monotonicNowMs,
}: {
  energyDistributionStatus: Accessor<EnergyDistributionStatus>;
  gridOffInForce: Accessor<boolean>;
  /** Re-evaluates the hold, so it ends within a tick of its maximum */
  clockTick: Accessor<unknown>;
  monotonicNowMs: () => number;
}): FeedSwitchOnHold {
  // Judged on the status' fields, not its divergence episode: the fields are memos of the decoded round, so
  // they're current whenever the DM050 that ends the grid-off hold is, whichever effect runs first; the episode
  // opens in an effect that may run after feeding's
  const pendingRestore = createMemo(() =>
    gridOffInForce() ? undefined : pendingSolarPriorityRestore(energyDistributionStatus())
  );
  const pendingSinceMs = createMemo<number | undefined>(
    previous => (pendingRestore() === undefined ? undefined : previous ?? monotonicNowMs()),
    undefined
  );
  const heldBecause = createMemo(() => {
    const sinceMs = pendingSinceMs();
    if (sinceMs === undefined) return undefined;
    clockTick();
    return monotonicNowMs() - sinceMs < FEED_SWITCH_ON_MAX_HOLD_MS ? pendingRestore() : undefined;
  });
  return { heldBecause, pendingRestore };
}

/**
 * What the enforcement still has to write to SEP, or undefined. Nothing is pending where it writes nothing:
 * no DM readback (so no profile in force), SEP unmanaged, or missing from the HECS answer. One gap: with SEP
 * managed in the off_grid_iii profile too (it isn't by default), the HECS read beside the first DM050 predates
 * the reset and can match, so nothing waits then.
 */
function pendingSolarPriorityRestore(status: EnergyDistributionStatus): string | undefined {
  if (status.profile_name === undefined) return undefined;
  const priority = status.fields.find(({ field }) => field === "solar_energy_distribution_priority");
  if (!priority || priority.desired === UNMANAGED) return undefined;
  if (priority.inverter === undefined || priority.inverter === priority.desired) return undefined;
  return `${ENERGY_DISTRIBUTION_FIELD_LABELS[priority.field]} reads ${priority.inverter}, the config wants ${priority.desired}`;
}

function logHoldEnded(switchOnHold: FeedSwitchOnHold, gridOffInForce: Accessor<boolean>): void {
  const stillPending = switchOnHold.pendingRestore();
  if (stillPending !== undefined) {
    warnLog(
      `Battery feed: after ${FEED_SWITCH_ON_MAX_HOLD_MS / 1000} s ${stillPending} — EDF1/EDG1 no longer wait for it`
    );
  } else if (gridOffInForce()) {
    logLog("Battery feed: the grid is switched off again — EDF1/EDG1 stay held for that");
  } else {
    logLog("Battery feed: EDF1/EDG1 no longer wait for the energy settings");
  }
}
