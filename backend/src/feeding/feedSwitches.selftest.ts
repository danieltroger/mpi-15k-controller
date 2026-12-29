/**
 * Self-test of the battery feed's switches after a grid reconnect (feedSwitches.ts), on the real graphs around
 * them and a stand-in inverter (feedSwitchesSelftestHarness.ts). No hardware. feedWhenNoSolar's own hook-up
 * (when it wants the feed, the reason text) isn't covered here. Run from backend/ with:
 *   yarn node src/feeding/feedSwitches.selftest.ts
 */
import process from "process";
import { LIVE_HECS, RESET_HECS } from "../energyDistribution/energyDistributionSelftestFixtures.ts";
import { FEED_SWITCH_ON_MAX_HOLD_MS } from "./feedSwitches.ts";
import {
  FEED_FIELDS_OFF,
  type FeedSwitchesHarness,
  goOffGridAndAskForNormal,
  type HarnessOptions,
  OFF_GRID_HECS,
  SOLAR_PRIORITY,
  startHarness,
} from "./feedSwitchesSelftestHarness.ts";

const fails: string[] = [];
function check(name: string, condition: boolean, detail = "") {
  console.log(`${condition ? "PASS" : "FAIL"}: ${name} ${detail}`);
  if (!condition) fails.push(name);
}

// The "Battery feed: …" lines, and which of the effects reacting to a DM answer logged first
const feedLogLines: string[] = [];
let reconnectLogOrder: ("grid-off" | "energy settings")[] = [];
const originalConsole = { log: console.log, warn: console.warn };
console.log = (...args: unknown[]) => {
  recordLogLine(args);
  originalConsole.log(...args);
};
console.warn = (...args: unknown[]) => {
  recordLogLine(args);
  originalConsole.warn(...args);
};

const HOLD_SECONDS = FEED_SWITCH_ON_MAX_HOLD_MS / 1000;

// ---------- 2026-12-29T01:26Z, whichever effect sees the DM050 first ----------
{
  const logOrders = new Set<string>();
  const outcomes = { held: new Set<string>(), landed: new Set<string>(), withoutHold: new Set<string>() };
  // The order the round's subscribers run in depends on the rounds so far and on when the MQTT client connected
  for (const roundsBeforeMqttClient of [0, 1, 2, 3]) {
    for (let pollRoundsBefore = 0; pollRoundsBefore < 8; pollRoundsBefore++) {
      const harness = await reconnect({ roundsBeforeMqttClient }, { pollRoundsBefore });
      logOrders.add(reconnectLogOrder.join(", then "));
      outcomes.held.add(harness.inverter.sent.join(","));
      harness.tickFor(16);
      harness.readHecs();
      outcomes.landed.add(harness.inverter.sent.join(","));
      harness.dispose();

      const withoutHold = await reconnect({ roundsBeforeMqttClient, withHold: false }, { pollRoundsBefore });
      outcomes.withoutHold.add(withoutHold.inverter.sent.join(","));
      withoutHold.dispose();
    }
  }
  check(
    "32 reconnects cover both effect orders",
    logOrders.has("grid-off, then energy settings") && logOrders.has("energy settings, then grid-off"),
    [...logOrders].join(" | ")
  );
  check(
    "in every one only the energy settings go out at first, EDF1/EDG1 wait",
    [...outcomes.held].join(" | ") === "SEP01,EDC1",
    [...outcomes.held].join(" | ")
  );
  check(
    "…and go out, not NAKed, once SEP reads back",
    [...outcomes.landed].join(" | ") === "SEP01,EDC1,EDG1,EDF1",
    [...outcomes.landed].join(" | ")
  );
  // The live engine reads BATS between HECS and DM, and with that round these orders come out right too; an
  // unanswered BATS is enough to get here
  check(
    "without the hold some orders send EDF1 before SEP01, and it is NAKed",
    outcomes.withoutHold.has("EDG1,EDF1(NAK),SEP01,EDC1"),
    [...outcomes.withoutHold].join(" | ")
  );
}

// ---------- one reconnect, step by step ----------
{
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  harness.readHecs(OFF_GRID_HECS);
  check("while DM050 isn't read back yet the grid-off hold stands alone", heldBecause(harness) === undefined);
  feedLogLines.length = 0;
  const queuedBefore = harness.queued.length;
  harness.readDm("050");
  check(
    "reconnected: the reason names the solar priority",
    heldBecause(harness) === "Solar priority (SEP) reads Battery-Load-Grid, the config wants Load-Battery-Grid",
    heldBecause(harness)
  );
  harness.tickFor(10);
  harness.readHecs(OFF_GRID_HECS);
  check("10 s later the readback is still the old one: still waiting", !harness.inverter.sent.includes("EDF1"));
  // AC charging reads on for a while after a reconnect: the wish goes and comes back
  harness.setWantFeed(undefined);
  harness.setWantFeed(true);
  harness.tickFor(6);
  harness.readHecs();
  check("SEP01 reads back: no longer held", heldBecause(harness) === undefined);
  harness.tickFor(10);
  harness.readHecs();
  check(
    "…and both switches applied",
    harness.inverter.hecs.battery_discharge_to_feed_grid_when_solar_input_normal === "enabled" &&
      harness.inverter.hecs.battery_discharge_to_feed_grid_when_solar_input_loss === "enabled"
  );
  check(
    "each asks for a HECS readback and replaces its own prefix only",
    harness.queued
      .slice(queuedBefore)
      .filter(({ command }) => /^ED[FG]/.test(command))
      .every(item => item.refreshAfterSend.join(",") === "HECS" && item.replacesPrefix === item.command.slice(0, 3))
  );
  check(
    "the hold logged once when it began and once when it ended",
    feedLogLines.length === 2 && feedLogLines[0]!.includes("wait until") && feedLogLines[1]!.includes("no longer wait"),
    feedLogLines.join(" | ")
  );
  harness.dispose();
}

// ---------- what only the hold covers: SEP01 isn't queued ahead of them ----------
for (const [name, prepare] of Object.entries<(harness: FeedSwitchesHarness) => void>({
  "HECS unanswered for too long to be judged": () => {},
  "SEP01 held by the session's identical-setter gate": harness => {
    harness.inverter.sentAtMs.SEP01 = harness.clock.nowMs - 20_000;
  },
  "SEP01 NAKed": harness => harness.inverter.refuseOnce.add("SEP01"),
})) {
  const sentFor = async (withHold: boolean) => {
    const harness = startHarness({ withHold });
    const hecsAnswers = !name.startsWith("HECS unanswered");
    await goOffGridAndAskForNormal(harness, { hecsAnswers });
    prepare(harness);
    if (hecsAnswers) harness.readHecs(OFF_GRID_HECS);
    harness.readDm("050");
    // The re-read the DM change asks for, then the settings as they land
    harness.tickFor(2);
    harness.readHecs(OFF_GRID_HECS);
    for (let elapsed = 0; elapsed < HOLD_SECONDS - 6; elapsed += 6) {
      harness.tickFor(6);
      harness.readHecs();
    }
    harness.dispose();
    return harness.inverter.sent;
  };
  const withoutHold = await sentFor(false);
  check(`${name}: without the hold EDF1 is NAKed`, withoutHold.includes("EDF1(NAK)"), withoutHold.join(","));
  const withHold = await sentFor(true);
  check(`${name}: with it nothing goes out too early`, !withHold.includes("EDF1(NAK)"), withHold.join(","));
}

// ---------- it waits on SEP, not on "Feed to the utility" ----------
{
  // A third of the reconnects read HECS after DM050 had reset it: EDC enabled, SEP not back yet
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  harness.inverter.hecs = { ...RESET_HECS, ac_charge_battery: "disabled" };
  harness.readHecs();
  harness.readDm("050");
  check(
    "EDC reads enabled but SEP is still Battery-Load-Grid: EDF1/EDG1 wait",
    harness.inverter.sent.join(",") === "SEP01,EDD1,EDE1",
    harness.inverter.sent.join(",")
  );
  harness.tickFor(16);
  // SEP01 is back and its reset of EDC shows: the live inverter took EDF1 in this state seven times
  harness.readHecs({ ...LIVE_HECS, ...FEED_FIELDS_OFF, feed_power_to_utility: "disabled" });
  check(
    "SEP is back while EDC reads disabled: they go out",
    harness.inverter.sent.includes("EDG1") && harness.inverter.sent.includes("EDF1"),
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}

// ---------- switching off never waits, and an undecided wish switches nothing ----------
{
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  // Feeding was still on when the inverter came back
  const feedingStillOn = {
    ...OFF_GRID_HECS,
    battery_discharge_to_feed_grid_when_solar_input_normal: "enabled",
    battery_discharge_to_feed_grid_when_solar_input_loss: "enabled",
  };
  harness.inverter.hecs = { ...feedingStillOn };
  harness.readHecs(feedingStillOn);
  harness.readDm("050");
  check("setup: the switch-on is held", heldBecause(harness) !== undefined);
  const sentBefore = harness.inverter.sent.length;
  harness.setWantFeed(undefined);
  harness.tickFor(4);
  check("an undecided wish sends nothing, least of all EDF0/EDG0", harness.inverter.sent.length === sentBefore);
  harness.setWantFeed(false);
  check(
    "EDG0 and EDF0 go out at once, hold or no hold",
    harness.inverter.sent.slice(sentBefore).join(",") === "EDG0,EDF0" && heldBecause(harness) !== undefined,
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}

// ---------- a restore that doesn't land can't hold the feed for good ----------
{
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  feedLogLines.length = 0;
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("050");
  harness.tickFor(40);
  // An edit of the config changes the reason, not the maximum
  harness.changeEnergyProfiles({ normal_hybrid: { [SOLAR_PRIORITY]: "Load-Grid-Battery" } });
  check(
    "a config edit changes the reason",
    heldBecause(harness)?.endsWith("Load-Grid-Battery") === true,
    heldBecause(harness)
  );
  // No HECS at all from here on, only the clock
  harness.tickFor(HOLD_SECONDS - 42);
  check("2 s before the maximum: still held", !harness.inverter.sent.includes("EDG1"));
  harness.tickFor(2);
  check(
    "at the maximum EDG1 and EDF1 go out anyway",
    harness.inverter.sent.slice(-2).join(",") === "EDG1,EDF1" && heldBecause(harness) === undefined,
    harness.inverter.sent.join(",")
  );
  harness.tickFor(20);
  harness.readHecs(OFF_GRID_HECS);
  harness.setWantFeed(undefined);
  harness.setWantFeed(true);
  harness.tickFor(300);
  check("SEP still reading Battery-Load-Grid doesn't start the hold again", heldBecause(harness) === undefined);
  check(
    "one line when it began, one warning when it gave up",
    feedLogLines.length === 2 && feedLogLines[1]!.startsWith("[WARN]") && feedLogLines[1]!.includes("after 60 s"),
    feedLogLines.join(" | ")
  );

  // The next reconnect gets its own full hold; this time the grid is switched off again during it
  await harness.gridOffSwitch.requestOffGrid();
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("151");
  harness.tickFor(300);
  await harness.gridOffSwitch.requestNormal();
  harness.tickFor(10);
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("050");
  check("the next reconnect holds again", heldBecause(harness) !== undefined);
  harness.tickFor(HOLD_SECONDS - 2);
  check("…for its own full maximum", heldBecause(harness) !== undefined);
  feedLogLines.length = 0;
  await harness.gridOffSwitch.requestOffGrid();
  check(
    "going off the grid during a hold says so instead of claiming the settings are back",
    feedLogLines.length === 1 && feedLogLines[0]!.includes("switched off again"),
    feedLogLines.join(" | ")
  );
  harness.dispose();
}
{
  // SEP managed off the grid too, and not landing there: the maximum counts from the reconnect
  const harness = startHarness({ energyProfiles: { off_grid_iii: { [SOLAR_PRIORITY]: "Load-Battery-Grid" } } });
  await goOffGridAndAskForNormal(harness);
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("050");
  harness.tickFor(HOLD_SECONDS - 2);
  check("SEP pending since before the reconnect doesn't use up the hold", heldBecause(harness) !== undefined);
  harness.dispose();
}

// ---------- nothing is being restored: nothing waits ----------
{
  const harness = startHarness();
  harness.readHecs(OFF_GRID_HECS);
  check(
    "no DM readback yet, so no profile in force: EDG1/EDF1 go out as before",
    heldBecause(harness) === undefined && harness.inverter.sent.join(",") === "EDG1,EDF1",
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}
{
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  const { [SOLAR_PRIORITY]: _missingPriority, ...withoutPriority } = OFF_GRID_HECS;
  harness.readHecs(withoutPriority);
  harness.readDm("050");
  check(
    "the priority is missing from the HECS answer (the enforcement doesn't write it either): no hold",
    heldBecause(harness) === undefined && harness.inverter.sent.includes("EDG1"),
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}
for (const priority of ["unmanaged", "Battery-Load-Grid"] as const) {
  const harness = await reconnect({ energyProfiles: { normal_hybrid: { [SOLAR_PRIORITY]: priority } } });
  check(
    `the config has the priority as ${priority}: no hold`,
    heldBecause(harness) === undefined && harness.inverter.sent.includes("EDG1"),
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}

// ---------- a hold nobody notices logs nothing ----------
{
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  harness.setWantFeed(false);
  feedLogLines.length = 0;
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("050");
  harness.tickFor(16);
  harness.readHecs();
  check("the feed isn't wanted: no line about it waiting", feedLogLines.length === 0, feedLogLines.join(" | "));
  harness.dispose();
}

// ---------- normal on-grid operation ----------
{
  feedLogLines.length = 0;
  const harness = startHarness();
  harness.inverter.hecs = { ...LIVE_HECS, ...FEED_FIELDS_OFF };
  harness.readHecs();
  harness.readDm("050");
  let everHeld = heldBecause(harness) !== undefined;
  for (let evening = 0; evening < 3; evening++) {
    harness.setWantFeed(false);
    harness.readHecs();
    harness.tickFor(300);
    harness.setWantFeed(true);
    everHeld ||= heldBecause(harness) !== undefined;
    harness.readHecs();
    harness.readDm("050");
    harness.tickFor(300);
  }
  check(
    "the feed switches on and off at once, never held, nothing logged",
    !everHeld &&
      feedLogLines.length === 0 &&
      harness.inverter.sent.join(",") === "EDG1,EDF1" + ",EDG0,EDF0,EDG1,EDF1".repeat(3),
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}

console.log(`\n${fails.length ? `${fails.length} FAILED: ${fails.join(", ")}` : "all feedSwitches selftests passed"}`);
process.exit(fails.length ? 1 : 0);

/** Off the grid and back: the HECS read off the grid, then the first DM050 */
async function reconnect(
  options: HarnessOptions,
  before: Parameters<typeof goOffGridAndAskForNormal>[1] = {}
): Promise<FeedSwitchesHarness> {
  const harness = startHarness(options);
  await goOffGridAndAskForNormal(harness, before);
  harness.readHecs(OFF_GRID_HECS);
  reconnectLogOrder = [];
  harness.readDm("050");
  return harness;
}

function heldBecause(harness: FeedSwitchesHarness): string | undefined {
  return harness.switchOnHold.heldBecause();
}

function recordLogLine(args: unknown[]): void {
  const line = args.map(argument => String(argument)).join(" ");
  if (line.includes("Battery feed:")) feedLogLines.push(line);
  if (line.includes("Grid off: DM readback")) reconnectLogOrder.push("grid-off");
  if (line.includes("the machine model changed")) reconnectLogOrder.push("energy settings");
}
