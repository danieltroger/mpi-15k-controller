/**
 * Self-test of what a grid reconnect queues first: SEP01 has to be ahead of feeding's EDG1/EDF1, or the
 * inverter NAKs EDF1 and SEP01 clears the EDG1 it ACKed (2026-12-29T01:26Z). The real grid-off switch,
 * enforcement, buying setters and MQTT publisher, subscribed to the decoded rounds in index.ts' order.
 *
 * Feeding is a stand-in for feedWhenNoSolar's EDF/EDG effect: the real one needs providers that open the serial
 * port and an MQTT connection. Like it, the stand-in reads buying's currentlyBuying, which follows every
 * decoded round: that puts it in the very update the DM050 answer comes in. Run from backend/ with:
 *   yarn node src/energyDistribution/reconnectWriteOrder.selftest.ts
 */
import process from "process";
import { createEffect, createMemo, createRoot, createSignal } from "solid-js";
import { default_config } from "../config/config.ts";
import type { AlertManager } from "../alerting/alertManager.ts";
import type { DecodedFields, DecodedRound } from "../inverterComms/pi17Protocol.types.ts";
import { DEFAULT_SETTER_CHANGE_THROTTLE_SETTINGS } from "../inverterComms/setterChangeThrottle.ts";
import { publishInverterRoundsToMqtt } from "../inverterComms/publishInverterRoundsToMqtt.ts";
import { BATS_AC_CHARGING_LIMIT_FIELD } from "../buying/acChargingReadbacks.ts";
import { wireBuyingSetters } from "../buying/buyingSetterWiring.ts";
import { createGridOffSwitch } from "../gridOff/useGridOffSwitch.ts";
import { LIVE_HECS } from "./energyDistributionSelftestFixtures.ts";
import { createEnergyDistributionEnforcement } from "./useEnergyDistributionEnforcement.ts";

const fails: string[] = [];
function check(name: string, condition: boolean, detail = "") {
  console.log(`${condition ? "PASS" : "FAIL"}: ${name} ${detail}`);
  if (!condition) fails.push(name);
}

const START_MS = Date.parse("2026-12-29T00:30:00Z");
/** HECS off the grid, still read beside the DM050 at 01:26:10.260 */
const OFF_GRID_HECS: DecodedFields = {
  ...LIVE_HECS,
  solar_energy_distribution_priority: "Battery-Load-Grid",
  feed_power_to_utility: "disabled",
  battery_discharge_to_feed_grid_when_solar_input_normal: "disabled",
  battery_discharge_to_feed_grid_when_solar_input_loss: "disabled",
};

// Which of the two that react to the DM050 answer logged first
let logOrder: string[] = [];
const originalConsoleLog = console.log;
console.log = (...args: unknown[]) => {
  const line = args.map(argument => String(argument)).join(" ");
  if (line.includes("Grid off: DM readback")) logOrder.push("grid-off");
  if (line.includes("the machine model changed")) logOrder.push("energy settings");
  originalConsoleLog(...args);
};

/** What the DM050 answers queued, by which effect ran first; counted over the reconnects */
const queuedByEffectOrder: Record<string, Record<string, number>> = {
  "grid-off, then energy settings": {},
  "energy settings, then grid-off": {},
};
// The order the subscribers run in depends on the rounds so far and on when the MQTT client connected
for (let roundsBeforeMqttClient = 0; roundsBeforeMqttClient < 4; roundsBeforeMqttClient++) {
  for (let pollRoundsBefore = 0; pollRoundsBefore < 8; pollRoundsBefore++) {
    const queued = (await queuedByDm050(roundsBeforeMqttClient, pollRoundsBefore)).join(",");
    const counts = (queuedByEffectOrder[logOrder.join(", then ")] ??= {});
    counts[queued] = (counts[queued] ?? 0) + 1;
  }
}
check("no other effect order in the 32 reconnects", Object.keys(queuedByEffectOrder).length === 2);
for (const [effectOrder, counts] of Object.entries(queuedByEffectOrder)) {
  check(
    `${effectOrder}: SEP01 is queued ahead of EDG1/EDF1, all in the DM050 update`,
    Object.keys(counts).join(" | ") === "SEP01,EDC1,EDG1,EDF1",
    Object.entries(counts)
      .map(([queued, reconnects]) => `${reconnects} x ${queued}`)
      .join(" | ") || "never happened"
  );
}

console.log(
  `\n${fails.length ? `${fails.length} FAILED: ${fails.join(", ")}` : "all reconnectWriteOrder selftests passed"}`
);
process.exit(fails.length ? 1 : 0);

/** Off the grid and back: the SEP, EDC, EDF and EDG setters queued in the update the DM050 answer comes in */
async function queuedByDm050(roundsBeforeMqttClient: number, pollRoundsBefore: number): Promise<string[]> {
  const clock = { nowMs: START_MS };
  const [lastDecodedRound, setLastDecodedRound] = createSignal<DecodedRound | undefined>(undefined);
  const [mqttClient, setMqttClient] = createSignal<{ connected: boolean; publish: () => Promise<void> } | undefined>();
  const [clockTick, setClockTick] = createSignal(0);
  const queued: string[] = [];
  const queueSetter = ({ command }: { command: string }) => {
    if (/^(SEP|EDC|EDF|EDG)/.test(command)) queued.push(command);
  };
  const raise: AlertManager["raise"] = async alert => ({
    ...alert,
    at: new Date(clock.nowMs).toISOString(),
    delivery: "dry_run",
  });
  const config = () => default_config;
  const wallClockNowMs = () => clock.nowMs;
  const monotonicNowMs = () => clock.nowMs - START_MS;
  const { dispose, gridOffSwitch } = createRoot(disposeRoot => {
    publishInverterRoundsToMqtt({
      // The publisher only looks at `connected` and calls `publish`
      mqttClient: mqttClient as unknown as Parameters<typeof publishInverterRoundsToMqtt>[0]["mqttClient"],
      lastDecodedRound,
    });
    const gridOff = createGridOffSwitch({
      config,
      queueSetter,
      lastDecodedRound,
      mqttValues: {
        get battery_voltage() {
          return { value: 52.1, time: clock.nowMs };
        },
        get ac_output_total_active_power() {
          return { value: 420, time: clock.nowMs };
        },
      },
      soc: () => 60,
      socSampleAtMs: wallClockNowMs,
      raise,
      wallClockNowMs,
    });
    createEnergyDistributionEnforcement({
      config,
      queueSetter,
      identicalSetterGateOpensAtMs: () => undefined,
      requestSettingsReadback: () => {},
      lastDecodedRound,
      workingModeCode: () => "03",
      requestedMachineModel: gridOff.requestedMachineModel,
      raise,
      wallClockNowMs,
      monotonicNowMs,
      timingOverrides: undefined,
    });
    // In an effect, as index.ts starts feedWhenNoSolar: it subscribes to the rounds after everyone else
    createEffect(() => {
      const { currentlyBuying } = wireBuyingSetters({
        stillFeedingIn: () => false,
        // As index.ts gates it
        chargingAmperageForBuying: createMemo(() => (gridOff.gridOffInForce() ? 0 : undefined)),
        acChargeBatteryState: () => "disabled",
        lastDecodedRound,
        batteryCurrentAmps: () => ({ value: -5, time: clock.nowMs }),
        solarWatts: () => 0,
        batteryVoltage: () => 52.1,
        queueSetter,
        unprovenWrites: () => [],
        requestSettingsReadback: () => {},
        settingsReadbackAtMs: () => undefined,
        clockTick,
        monotonicNowMs,
        wallClockNowMs,
        setterChangeThrottle: () => DEFAULT_SETTER_CHANGE_THROTTLE_SETTINGS,
      });
      // The stand-in: the feed is wanted on and its limit confirmed
      createEffect(() => {
        if (currentlyBuying()) return;
        if (gridOff.gridOffInForce()) return;
        for (const command of ["EDG1", "EDF1"]) queueSetter({ command });
      });
    });
    return { dispose: disposeRoot, gridOffSwitch: gridOff };
  });

  let roundsDecoded = 0;
  const connectMqttClientWhenDue = () => {
    if (roundsDecoded === roundsBeforeMqttClient) setMqttClient({ connected: true, publish: async () => {} });
  };
  const readRound = (command: DecodedRound["command"], fields: DecodedFields) => {
    setLastDecodedRound({ command, wireCommand: command, fields, decodedAt: clock.nowMs });
    roundsDecoded++;
    connectMqttClientWhenDue();
  };
  /**
   * In the engine's order, all answered. With BATS unanswered beside the DM050 some effect orders still queue
   * EDF1 first (seen with the real feedWhenNoSolar, not with this stand-in): accepted, as it's rare and harmless
   */
  const settingsRound = (hecsFields: DecodedFields, machineModel: string) => {
    readRound("GPMP", { maximum_feeding_grid_power: 300 });
    readRound("HECS", { ...hecsFields });
    readRound("BATS", { [BATS_AC_CHARGING_LIMIT_FIELD]: 10 });
    queued.length = 0;
    logOrder = [];
    readRound("DM", { machine_model: machineModel });
  };
  const minutePasses = () => {
    clock.nowMs += 60_000;
    setClockTick(tick => tick + 1);
  };

  connectMqttClientWhenDue();
  settingsRound(LIVE_HECS, "050");
  minutePasses();
  minutePasses();
  await gridOffSwitch.requestOffGrid();
  settingsRound(OFF_GRID_HECS, "151");
  minutePasses();
  minutePasses();
  await gridOffSwitch.requestNormal();
  for (let round = 0; round < pollRoundsBefore; round++) readRound(round % 2 ? "GS" : "PS", {});
  settingsRound(OFF_GRID_HECS, "050");
  dispose();
  return queued;
}
