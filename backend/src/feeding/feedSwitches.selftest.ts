/**
 * Self-test of the battery feed's switches after a grid reconnect (feedSwitches.ts): the real grid-off switch,
 * energy-distribution enforcement and feed wiring on one stand-in inverter that behaves as the live one did on
 * 2026-12-29T01:26Z. No hardware. feedWhenNoSolar's own hook-up (when it wants the feed, the reason text) isn't
 * covered here. Run from backend/ with:
 *   yarn node src/feeding/feedSwitches.selftest.ts
 */
import process from "process";
import { batch, createRoot, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { default_config } from "../config/config.ts";
import type { Config, EnergyDistributionProfile } from "../config/config.types.ts";
import type { AlertManager } from "../alerting/alertManager.ts";
import type { DecodedFields, DecodedRound } from "../inverterComms/pi17Protocol.types.ts";
import type { SetterQueueItem, UsbValues } from "../inverterComms/inverterComms.types.ts";
import { expectedReadbackChecksForSetter } from "../inverterComms/setterConfirmation.ts";
import { createGridOffSwitch } from "../gridOff/useGridOffSwitch.ts";
import { createEnergyDistributionEnforcement } from "../energyDistribution/useEnergyDistributionEnforcement.ts";
import { LIVE_HECS, RESET_HECS } from "../energyDistribution/energyDistributionSelftestFixtures.ts";
import { createFeedSwitchOnHold, FEED_SWITCH_ON_MAX_HOLD_MS, wireFeedSwitches } from "./feedSwitches.ts";

const fails: string[] = [];
function check(name: string, condition: boolean, detail = "") {
  console.log(`${condition ? "PASS" : "FAIL"}: ${name} ${detail}`);
  if (!condition) fails.push(name);
}

// Every "Battery feed: …" line, to check that a hold logs once and not on every tick
const feedLogLines: string[] = [];
const originalConsole = { log: console.log, warn: console.warn };
console.log = (...args: unknown[]) => {
  recordFeedLogLine(args);
  originalConsole.log(...args);
};
console.warn = (...args: unknown[]) => {
  recordFeedLogLine(args);
  originalConsole.warn(...args);
};

const START_MS = Date.parse("2026-12-29T00:30:00Z");
const SOLAR_PRIORITY = "solar_energy_distribution_priority";
const FEED_FIELDS_OFF: DecodedFields = {
  battery_discharge_to_feed_grid_when_solar_input_normal: "disabled",
  battery_discharge_to_feed_grid_when_solar_input_loss: "disabled",
};
/** HECS off the grid; at 01:26:10.260 it was still read beside the DM050 */
const OFF_GRID_HECS: DecodedFields = {
  ...LIVE_HECS,
  ...FEED_FIELDS_OFF,
  [SOLAR_PRIORITY]: "Battery-Load-Grid",
  feed_power_to_utility: "disabled",
};

type Harness = ReturnType<typeof startHarness>;

function startHarness({ withHold = true, normalHybrid = {} }: HarnessOptions = {}) {
  const clock = { nowMs: START_MS };
  const [config] = createSignal<Config>(configWithNormalHybrid(normalHybrid));
  const [lastDecodedRound, setLastDecodedRound] = createSignal<DecodedRound | undefined>(undefined);
  const [$usbValues, setUsbValues] = createStore<UsbValues>({});
  const [wantFeed, setWantFeed] = createSignal<boolean | undefined>(true);
  const [clockTick, setClockTick] = createSignal(0);
  const inverter: StandInInverter = { hecs: { ...LIVE_HECS }, latestHecsReadback: {}, queue: [], sent: [], naked: [] };
  const queueSetter = (item: SetterQueueItem) => {
    inverter.queue = inverter.queue.filter(queued => queued.replacesPrefix !== item.replacesPrefix);
    inverter.queue.push(item);
  };
  const raise: AlertManager["raise"] = async alert => ({
    ...alert,
    at: new Date(clock.nowMs).toISOString(),
    delivery: "dry_run",
  });
  const freshReading = (value: number) => ({ value, time: clock.nowMs });
  const mqttValues = {
    get battery_voltage() {
      return freshReading(52.1);
    },
    get ac_output_total_active_power() {
      return freshReading(420);
    },
  };
  const { dispose, gridOffSwitch, switchOnHeldBecause } = createRoot(disposeRoot => {
    // In index.ts' order: this is the one where the feed goes out before the enforcement writes SEP01
    const gridOff = createGridOffSwitch({
      config,
      queueSetter,
      lastDecodedRound,
      mqttValues,
      soc: () => 60,
      socSampleAtMs: () => clock.nowMs,
      raise,
      wallClockNowMs: () => clock.nowMs,
    });
    const enforcement = createEnergyDistributionEnforcement({
      config,
      queueSetter,
      identicalSetterGateOpensAtMs: () => undefined,
      requestSettingsReadback: () => {},
      lastDecodedRound,
      workingModeCode: () => "03",
      requestedMachineModel: gridOff.requestedMachineModel,
      raise,
      wallClockNowMs: () => clock.nowMs,
      monotonicNowMs: () => clock.nowMs - START_MS,
      timingOverrides: undefined,
    });
    const heldBecause = createFeedSwitchOnHold({
      energyDistributionStatus: enforcement.status,
      gridOffInForce: gridOff.gridOffInForce,
      clockTick,
      monotonicNowMs: () => clock.nowMs - START_MS,
    });
    wireFeedSwitches({
      wantFeedIntoGrid: wantFeed,
      gridOffInForce: gridOff.gridOffInForce,
      switchOnHeldBecause: withHold ? heldBecause : () => undefined,
      $usbValues,
      queueSetter,
    });
    return { dispose: disposeRoot, gridOffSwitch: gridOff, switchOnHeldBecause: heldBecause };
  });
  /** One batch per round, the store and the round together, as useInverterValues does; then the queue goes out */
  const readRound = (command: "HECS" | "DM", fields: DecodedFields) => {
    batch(() => {
      setUsbValues(fields as UsbValues);
      setLastDecodedRound({ command, wireCommand: command, fields, decodedAt: clock.nowMs });
    });
    sendQueue(inverter);
  };
  return {
    clock,
    inverter,
    gridOffSwitch,
    switchOnHeldBecause,
    dispose,
    setWantFeed: (want: boolean | undefined) => {
      setWantFeed(want);
      sendQueue(inverter);
    },
    /** As the live one, the readback can lag what the inverter was told: pass what it read */
    readHecs: (fields: DecodedFields = inverter.hecs) => {
      inverter.latestHecsReadback = { ...fields };
      readRound("HECS", { ...fields });
    },
    readDm: (model: string) => readRound("DM", { machine_model: model }),
    /** useNow's 2 s tick for so many seconds, nothing read back */
    tickFor: (seconds: number) => {
      for (let elapsed = 0; elapsed < seconds; elapsed += 2) {
        clock.nowMs += 2_000;
        setClockTick(tick => tick + 1);
        sendQueue(inverter);
      }
    },
  };
}

type HarnessOptions = {
  /** false: the feed switches as they were before the hold */
  withHold?: boolean;
  /** Changes to the config's 050 profile */
  normalHybrid?: Partial<EnergyDistributionProfile>;
};

type StandInInverter = {
  /** What it holds; a readback can still show older values */
  hecs: DecodedFields;
  latestHecsReadback: DecodedFields;
  queue: SetterQueueItem[];
  sent: string[];
  naked: string[];
};

/**
 * The session and the firmware in one: in queue order, a setter the latest readback already shows is dropped,
 * EDF1 is NAKed under Battery-Load-Grid, and SEP01 resets EDB/EDC/EDG as it applies
 */
function sendQueue(inverter: StandInInverter): void {
  while (inverter.queue.length) {
    const item = inverter.queue.shift()!;
    const checks = expectedReadbackChecksForSetter(item.command).filter(({ query }) => query === "HECS");
    if (
      checks.length &&
      checks.every(({ field, expectedValue }) => inverter.latestHecsReadback[field] === expectedValue)
    )
      continue;
    inverter.sent.push(item.command);
    if (item.command === "EDF1" && inverter.hecs[SOLAR_PRIORITY] === "Battery-Load-Grid") {
      inverter.naked.push(item.command);
      item.onResult?.({ acknowledged: false });
      continue;
    }
    if (item.command.startsWith("SEP")) {
      inverter.hecs.ac_charge_battery = "enabled";
      inverter.hecs.feed_power_to_utility = "disabled";
      inverter.hecs.battery_discharge_to_feed_grid_when_solar_input_loss = "disabled";
    }
    for (const { field, expectedValue } of checks) inverter.hecs[field] = expectedValue;
    item.onResult?.({ acknowledged: true });
  }
}

/** On the grid and feeding, then 90 min in Off-Grid III; ends with DM050 asked for and not read back yet */
async function goOffGridAndAskForNormal(harness: Harness): Promise<void> {
  harness.readHecs(LIVE_HECS);
  harness.readDm("050");
  harness.tickFor(120);
  await harness.gridOffSwitch.requestOffGrid();
  harness.inverter.hecs = { ...OFF_GRID_HECS };
  harness.readHecs();
  harness.readDm("151");
  for (let minute = 0; minute < 90; minute += 5) {
    harness.tickFor(300);
    harness.readHecs();
    harness.readDm("151");
  }
  await harness.gridOffSwitch.requestNormal();
  harness.tickFor(10);
  harness.inverter.sent.length = 0;
  feedLogLines.length = 0;
}

// ---------- 2026-12-29T01:26Z ----------
{
  // Without the hold the stand-in does what the live inverter did: this is what the next block guards against
  const harness = startHarness({ withHold: false });
  await goOffGridAndAskForNormal(harness);
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("050");
  check(
    "the replay without the hold: EDG1 and EDF1 go out before SEP01 and EDC1",
    harness.inverter.sent.join(",") === "EDG1,EDF1,SEP01,EDC1",
    harness.inverter.sent.join(",")
  );
  check("…EDF1 is NAKed", harness.inverter.naked.join(",") === "EDF1");
  check(
    "…and SEP01 cleared the EDG1 it had ACKed",
    harness.inverter.hecs.battery_discharge_to_feed_grid_when_solar_input_loss === "disabled"
  );
  harness.dispose();
}
{
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  harness.readHecs(OFF_GRID_HECS);
  check("while DM050 isn't read back yet the grid-off hold stands alone", harness.switchOnHeldBecause() === undefined);
  harness.readDm("050");
  check(
    "reconnected: only the energy settings go out, EDF1/EDG1 wait",
    harness.inverter.sent.join(",") === "SEP01,EDC1",
    harness.inverter.sent.join(",")
  );
  check(
    "…and the reason names the solar priority",
    harness.switchOnHeldBecause() ===
      "Solar priority (SEP) reads Battery-Load-Grid, the config wants Load-Battery-Grid",
    harness.switchOnHeldBecause()
  );
  harness.tickFor(10);
  harness.readHecs({ ...OFF_GRID_HECS });
  check("10 s later the readback is still the old one: still waiting", !harness.inverter.sent.includes("EDF1"));
  harness.tickFor(6);
  harness.readHecs();
  check(
    "SEP01 reads back: EDG1 and EDF1 go out in that update",
    harness.inverter.sent.slice(-2).join(",") === "EDG1,EDF1" && harness.switchOnHeldBecause() === undefined,
    harness.inverter.sent.join(",")
  );
  check("…and nothing was NAKed", harness.inverter.naked.length === 0);
  harness.tickFor(10);
  harness.readHecs();
  check(
    "…both applied",
    harness.inverter.hecs.battery_discharge_to_feed_grid_when_solar_input_normal === "enabled" &&
      harness.inverter.hecs.battery_discharge_to_feed_grid_when_solar_input_loss === "enabled"
  );
  check(
    "the hold logged once when it began and once when it ended",
    feedLogLines.length === 2 && feedLogLines[0]!.includes("wait until") && feedLogLines[1]!.includes("no longer wait"),
    feedLogLines.join(" | ")
  );
  harness.dispose();
}

// ---------- it waits on SEP, not on "Feed to the utility" ----------
{
  // A third of the reconnects read HECS after DM050 had reset it: EDC enabled, SEP not back yet
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  harness.inverter.hecs = { ...RESET_HECS };
  harness.readHecs();
  harness.readDm("050");
  check(
    "EDC reads enabled but SEP is still Battery-Load-Grid: EDF1/EDG1 wait",
    harness.switchOnHeldBecause() !== undefined && !harness.inverter.sent.some(command => /^ED[FG]/.test(command)),
    harness.inverter.sent.join(",")
  );
  harness.tickFor(16);
  // SEP01 is back and its reset of EDC shows: the live inverter took EDF1 in this state seven times
  harness.readHecs({ ...LIVE_HECS, ...FEED_FIELDS_OFF, feed_power_to_utility: "disabled" });
  check(
    "SEP is back while EDC reads disabled: they go out",
    harness.inverter.sent.includes("EDG1") && harness.inverter.sent.includes("EDF1") && !harness.inverter.naked.length,
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}

// ---------- switching off never waits ----------
{
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  // Feeding was still on when the inverter came back
  harness.inverter.hecs = {
    ...OFF_GRID_HECS,
    battery_discharge_to_feed_grid_when_solar_input_normal: "enabled",
    battery_discharge_to_feed_grid_when_solar_input_loss: "enabled",
  };
  harness.readHecs();
  harness.readDm("050");
  check("setup: the switch-on is held", harness.switchOnHeldBecause() !== undefined);
  const sentBefore = harness.inverter.sent.length;
  harness.setWantFeed(false);
  check(
    "EDG0 and EDF0 go out at once, hold or no hold",
    harness.inverter.sent.slice(sentBefore).join(",") === "EDG0,EDF0" && harness.switchOnHeldBecause() !== undefined,
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}

// ---------- a restore that doesn't land can't hold the feed for good ----------
{
  const harness = startHarness();
  await goOffGridAndAskForNormal(harness);
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("050");
  // No HECS at all from here on (a stale readback), only the clock
  harness.tickFor(FEED_SWITCH_ON_MAX_HOLD_MS / 1000 - 2);
  check("2 s before the maximum: still held", !harness.inverter.sent.includes("EDF1"));
  harness.tickFor(2);
  check(
    "at the maximum EDG1 and EDF1 go out as they did before the hold",
    harness.inverter.sent.slice(-2).join(",") === "EDG1,EDF1" && harness.switchOnHeldBecause() === undefined,
    harness.inverter.sent.join(",")
  );
  harness.tickFor(20);
  harness.readHecs(OFF_GRID_HECS);
  harness.setWantFeed(undefined);
  harness.setWantFeed(true);
  harness.tickFor(300);
  check(
    "SEP still reading Battery-Load-Grid doesn't start the hold again",
    harness.switchOnHeldBecause() === undefined
  );
  check(
    "one line when it began, one warning when it gave up",
    feedLogLines.length === 2 && feedLogLines[1]!.startsWith("[WARN]") && feedLogLines[1]!.includes("after 60 s"),
    feedLogLines.join(" | ")
  );

  // The next reconnect gets its own full hold
  await harness.gridOffSwitch.requestOffGrid();
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("151");
  harness.tickFor(300);
  await harness.gridOffSwitch.requestNormal();
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("050");
  check("the next reconnect holds again", harness.switchOnHeldBecause() !== undefined);
  harness.dispose();
}

// ---------- nothing is being restored: nothing waits ----------
{
  const harness = startHarness();
  harness.readHecs(OFF_GRID_HECS);
  check(
    "no DM readback yet, so no profile in force: EDG1/EDF1 go out as before",
    harness.switchOnHeldBecause() === undefined && harness.inverter.sent.join(",") === "EDG1,EDF1",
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
    harness.switchOnHeldBecause() === undefined && harness.inverter.sent.includes("EDF1"),
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}
for (const priority of ["unmanaged", "Battery-Load-Grid"] as const) {
  const harness = startHarness({ normalHybrid: { [SOLAR_PRIORITY]: priority } });
  await goOffGridAndAskForNormal(harness);
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("050");
  check(
    `the config has the priority as ${priority}: no hold`,
    harness.switchOnHeldBecause() === undefined && harness.inverter.sent.includes("EDG1"),
    harness.inverter.sent.join(",")
  );
  harness.dispose();
}

// ---------- normal on-grid operation ----------
{
  feedLogLines.length = 0;
  const harness = startHarness();
  harness.inverter.hecs = { ...LIVE_HECS, ...FEED_FIELDS_OFF };
  harness.readHecs();
  harness.readDm("050");
  let everHeld = harness.switchOnHeldBecause() !== undefined;
  for (let evening = 0; evening < 3; evening++) {
    harness.setWantFeed(false);
    harness.readHecs();
    harness.tickFor(300);
    harness.setWantFeed(true);
    everHeld ||= harness.switchOnHeldBecause() !== undefined;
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

function configWithNormalHybrid(changes: Partial<EnergyDistributionProfile>): Config {
  const { inverter_energy_distribution } = default_config;
  return {
    ...default_config,
    inverter_energy_distribution: {
      ...inverter_energy_distribution,
      normal_hybrid: { ...inverter_energy_distribution.normal_hybrid, ...changes },
    },
  };
}

function recordFeedLogLine(args: unknown[]): void {
  const line = args.map(argument => String(argument)).join(" ");
  if (line.includes("Battery feed:")) feedLogLines.push(line);
}
