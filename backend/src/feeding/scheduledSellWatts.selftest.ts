/**
 * Self-test of the sell schedule's per-entry timing (scheduledSellWatts.ts) when an entry's end_time moves under
 * the same key. The trader's ended sell windows stay in the schedule, editable, for a day: moving the end of one
 * that has ended to another time that has also passed must not switch selling on, not even for a tick (each
 * wanted-watts change reaches the export decision and the inverter's feed-in commands). A running window keeps
 * running when extended and ends at its new end when shortened; an upcoming one starts and ends on time. Real
 * timers, ~3 s. Run from backend/ with:
 *   yarn node src/feeding/scheduledSellWatts.selftest.ts
 */
import process from "process";
import { createEffect, createRoot, createSignal } from "solid-js";
import { scheduledSellWattsPerEntry } from "./scheduledSellWatts.ts";
import type { Config } from "../config/config.types.ts";

type SellSchedule = Config["scheduled_power_selling"]["schedule"];

const failedChecks: string[] = [];
function check(name: string, passed: boolean, detail = "") {
  console.log(`${passed ? "PASS" : "FAIL"}: ${name} ${detail}`);
  if (!passed) failedChecks.push(name);
}

const SELL_WATTS = 15000;

// ---------- Ended, then its end moved to another time that has passed: stays off ----------
{
  // Written before it started, as the trader writes its windows
  const writtenAtMs = Date.now();
  const entry = sellEntry(writtenAtMs + 100, writtenAtMs + 250);
  await waitUntil(writtenAtMs + 350);
  check(
    "ran: on during its window, off after it",
    entry.seen.some(sample => sample.watts === SELL_WATTS) && entry.watts() === 0,
    `(${describe(entry.seen, writtenAtMs)})`
  );
  const editedAtMs = Date.now();
  entry.setEnd(writtenAtMs + 200);
  await waitUntil(writtenAtMs + 500);
  check(
    "its end moved to another past time: never on again, not even for a tick",
    entry.seen.filter(sample => sample.atMs >= editedAtMs).every(sample => sample.watts === 0),
    `(${describe(entry.seen, writtenAtMs)})`
  );
  entry.dispose();
}
{
  // Read in after it ended (a restart), its end then moved past the restart but still into the past
  const restartedAtMs = Date.now();
  const entry = sellEntry(restartedAtMs - 1_000, restartedAtMs - 500);
  await waitUntil(restartedAtMs + 200);
  entry.setEnd(restartedAtMs + 100);
  await waitUntil(restartedAtMs + 350);
  check(
    "read in after it ended, its end moved past the restart: never on",
    entry.seen.every(sample => sample.watts === 0),
    `(${describe(entry.seen, restartedAtMs)})`
  );
  entry.dispose();
}

// ---------- Running and upcoming windows: as before ----------
{
  const writtenAtMs = Date.now();
  const entry = sellEntry(writtenAtMs + 150, writtenAtMs + 350);
  await waitUntil(writtenAtMs + 75);
  const beforeStart = entry.watts();
  await waitUntil(writtenAtMs + 250);
  const during = entry.watts();
  await waitUntil(writtenAtMs + 450);
  check(
    "upcoming: off before its start, on in its window, off after it",
    beforeStart === 0 && during === SELL_WATTS && entry.watts() === 0,
    `(${describe(entry.seen, writtenAtMs)})`
  );
  entry.dispose();
}
{
  // Written before it started, extended while it runs (an opportunistic re-plan carrying it on)
  const writtenAtMs = Date.now();
  const entry = sellEntry(writtenAtMs + 100, writtenAtMs + 400);
  await waitUntil(writtenAtMs + 200);
  entry.setEnd(writtenAtMs + 700);
  await waitUntil(writtenAtMs + 550);
  const pastOldEnd = entry.watts();
  await waitUntil(writtenAtMs + 800);
  check(
    "extended while running: still on past the old end, off at the new end",
    pastOldEnd === SELL_WATTS && entry.watts() === 0,
    `(${describe(entry.seen, writtenAtMs)})`
  );
  check(
    "extended while running: never through 0 between its start and the new end",
    entry.seen
      .filter(sample => sample.atMs >= writtenAtMs + 110 && sample.atMs < writtenAtMs + 690)
      .every(sample => sample.watts === SELL_WATTS),
    `(${describe(entry.seen, writtenAtMs)})`
  );
  entry.dispose();
}
{
  // Read in while running (a restart mid-window), then shortened to a minute from now, as the guard's stub does
  const restartedAtMs = Date.now();
  const entry = sellEntry(restartedAtMs - 60_000, restartedAtMs + 800);
  await waitUntil(restartedAtMs + 100);
  const runningBeforeStub = entry.watts();
  entry.setEnd(restartedAtMs + 300);
  await waitUntil(restartedAtMs + 450);
  const afterStub = entry.watts();
  await waitUntil(restartedAtMs + 900);
  check(
    "stubbed while running: on until the stub's end, off from then on (the old end's timer included)",
    runningBeforeStub === SELL_WATTS &&
      afterStub === 0 &&
      entry.seen.filter(sample => sample.atMs > restartedAtMs + 310).every(sample => sample.watts === 0),
    `(${describe(entry.seen, restartedAtMs)})`
  );
  entry.dispose();
}

console.log(failedChecks.length ? `\n${failedChecks.length} FAILURES: ${failedChecks.join(", ")}` : "\nAll passed");
process.exit(failedChecks.length ? 1 : 0);

/** One sell entry, its wanted watts observed on every change */
function sellEntry(
  startMs: number,
  endMs: number
): {
  setEnd: (endMs: number) => void;
  watts: () => number;
  seen: { atMs: number; watts: number }[];
  dispose: () => void;
} {
  const startKey = new Date(startMs).toISOString();
  return createRoot(dispose => {
    const [schedule, setSchedule] = createSignal<SellSchedule>({
      [startKey]: { end_time: new Date(endMs).toISOString(), power_watts: SELL_WATTS },
    });
    const perEntry = scheduledSellWattsPerEntry(schedule);
    const watts = () => perEntry()[0]?.()() ?? 0;
    const seen: { atMs: number; watts: number }[] = [];
    createEffect(() => seen.push({ atMs: Date.now(), watts: watts() }));
    return {
      setEnd: newEndMs =>
        setSchedule(previous => ({
          ...previous,
          [startKey]: { ...previous[startKey], end_time: new Date(newEndMs).toISOString() },
        })),
      watts,
      seen,
      dispose,
    };
  });
}

function describe(seen: { atMs: number; watts: number }[], originMs: number): string {
  return JSON.stringify(seen.map(sample => [sample.atMs - originMs, sample.watts]));
}

function waitUntil(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms - Date.now())));
}
