import { type Accessor, createEffect, createMemo, createSignal, mapArray, untrack } from "solid-js";
import { errorLog } from "../utilities/logging.ts";
import { batchedRunAtFutureTimeWithPriority } from "../utilities/batchedRunAtFutureTimeWithPriority.ts";
import type { Config } from "../config/config.types.ts";

type SellSchedule = Config["scheduled_power_selling"]["schedule"];

/**
 * Each sell schedule entry's currently wanted watts (0 outside its window), in the schedule's key order, for
 * shouldSellPower. An entry is keyed by its start, so mapArray keeps one item per key and an edit that only
 * moves end_time re-runs that item's effect. The clock is read inside the effect, as scheduledBuyWatts.ts does:
 * read once when the item was created (for the trader's windows, at plan time, before the start), a re-run
 * after the window ended took the "starts in the future" branch, and moving the end of an ended entry to
 * another past time armed a start and an end timer that were both due, so selling was wanted for a tick.
 */
export function scheduledSellWattsPerEntry(schedule: Accessor<SellSchedule>): Accessor<Accessor<Accessor<number>>[]> {
  return createMemo(
    mapArray(
      () => Object.keys(schedule()),
      startTime => {
        const [wantedOutput, setWantedOutput] = createSignal<Accessor<number>>(() => 0);
        const scheduleItem = () => schedule()[startTime];
        const startTimestamp = +new Date(startTime);
        const memoizedEnd = createMemo(() => +new Date(scheduleItem().end_time));

        createEffect(() => {
          const end = memoizedEnd();
          const now = Date.now();

          if (end <= startTimestamp) {
            errorLog(
              "Scheduled power selling item has end_time before or equal to start_time - skipping (likely a DST timezone issue)",
              startTime,
              untrack(scheduleItem)
            );
            setWantedOutput(() => () => 0);
            return;
          }

          const setEndTimeout = () =>
            batchedRunAtFutureTimeWithPriority(() => setWantedOutput(() => () => 0), end, false);

          // If already in the timeslot, set feeding directly
          if (startTimestamp <= now && now <= end) {
            setWantedOutput(() => () => scheduleItem().power_watts);
            setEndTimeout();
          } else if (startTimestamp > now) {
            // If schedule item starts in the future, set timeout for both start and end
            batchedRunAtFutureTimeWithPriority(
              () => setWantedOutput(() => () => scheduleItem().power_watts),
              startTimestamp,
              true
            );
            setEndTimeout();
          } else {
            // If schedule item has ended, set feeding to 0
            setWantedOutput(() => () => 0);
          }
        });
        return wantedOutput;
      }
    )
  );
}
