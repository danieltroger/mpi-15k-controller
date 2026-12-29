/**
 * Harness for feedSwitches.selftest.ts: the real grid-off switch, energy-distribution enforcement, buying
 * setters, MQTT publisher and feed switches, subscribed in index.ts' order to one stand-in inverter that
 * behaves as the live one did on 2026-12-29T01:26Z. Buying is there for what it does to the order: feeding's
 * wish reads its currentlyBuying, which follows every decoded round, so feeding's effect runs in the very
 * update a DM050 answer comes in, before or after the others depending on the rounds so far.
 */
import { batch, createEffect, createMemo, createRoot, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { default_config } from "../config/config.ts";
import type { Config, InverterEnergyDistributionConfig } from "../config/config.types.ts";
import type { AlertManager } from "../alerting/alertManager.ts";
import type { DecodedFields, DecodedRound } from "../inverterComms/pi17Protocol.types.ts";
import type { SetterQueueItem, UsbValues } from "../inverterComms/inverterComms.types.ts";
import { expectedReadbackChecksForSetter } from "../inverterComms/setterConfirmation.ts";
import { DEFAULT_SETTER_CHANGE_THROTTLE_SETTINGS } from "../inverterComms/setterChangeThrottle.ts";
import { IDENTICAL_SETTER_MIN_INTERVAL_MS } from "../inverterComms/schedulerTiming.ts";
import { publishInverterRoundsToMqtt } from "../inverterComms/publishInverterRoundsToMqtt.ts";
import { createGridOffSwitch } from "../gridOff/useGridOffSwitch.ts";
import { createEnergyDistributionEnforcement } from "../energyDistribution/useEnergyDistributionEnforcement.ts";
import { LIVE_HECS } from "../energyDistribution/energyDistributionSelftestFixtures.ts";
import { wireBuyingSetters } from "../buying/buyingSetterWiring.ts";
import { createFeedSwitchOnHold, type FeedSwitchOnHold, wireFeedSwitches } from "./feedSwitches.ts";

export const START_MS = Date.parse("2026-12-29T00:30:00Z");
export const SOLAR_PRIORITY = "solar_energy_distribution_priority";
export const FEED_FIELDS_OFF: DecodedFields = {
  battery_discharge_to_feed_grid_when_solar_input_normal: "disabled",
  battery_discharge_to_feed_grid_when_solar_input_loss: "disabled",
};
/** HECS off the grid; at 01:26:10.260 it was still read beside the DM050 */
export const OFF_GRID_HECS: DecodedFields = {
  ...LIVE_HECS,
  ...FEED_FIELDS_OFF,
  [SOLAR_PRIORITY]: "Battery-Load-Grid",
  feed_power_to_utility: "disabled",
};

/** What the selftest looks at; buying's own setters (EDB, MUCHGC) have their own tests */
const RECORDED_SETTERS = /^(SEP|ED[C-G])/;
const NO_HOLD: FeedSwitchOnHold = { heldBecause: () => undefined, pendingRestore: () => undefined };

export type FeedSwitchesHarness = ReturnType<typeof startHarness>;

export type HarnessOptions = {
  /** false: the feed switches go out as soon as the grid-off hold ends */
  withHold?: boolean;
  energyProfiles?: EnergyProfileChanges;
  /** Decoded rounds before the MQTT client connects, which re-subscribes the publisher */
  roundsBeforeMqttClient?: number;
};

export type EnergyProfileChanges = {
  [profile in "normal_hybrid" | "off_grid_iii"]?: Partial<InverterEnergyDistributionConfig[profile]>;
};

type StandInInverter = {
  /** What it holds; a readback can still show older values */
  hecs: DecodedFields;
  latestHecsReadback: DecodedFields;
  queue: SetterQueueItem[];
  /** The recorded setters on the wire, in order, "(NAK)" appended to a refused one */
  sent: string[];
  /** Commands refused once, whatever the state */
  refuseOnce: Set<string>;
  sentAtMs: Record<string, number>;
};

export function startHarness({
  withHold = true,
  energyProfiles = {},
  roundsBeforeMqttClient = 0,
}: HarnessOptions = {}) {
  const clock = { nowMs: START_MS };
  const monotonicNowMs = () => clock.nowMs - START_MS;
  const [config, setConfig] = createSignal<Config>(configWithEnergyProfiles(energyProfiles));
  const [lastDecodedRound, setLastDecodedRound] = createSignal<DecodedRound | undefined>(undefined);
  const [$usbValues, setUsbValues] = createStore<UsbValues>({});
  const [wantFeed, setWantFeed] = createSignal<boolean | undefined>(true);
  const [clockTick, setClockTick] = createSignal(0);
  const [mqttClient, setMqttClient] = createSignal<{ connected: boolean; publish: () => Promise<void> } | undefined>();
  const queued: SetterQueueItem[] = [];
  const inverter: StandInInverter = {
    hecs: { ...LIVE_HECS },
    latestHecsReadback: {},
    queue: [],
    sent: [],
    refuseOnce: new Set(),
    sentAtMs: {},
  };
  const queueSetter = (item: SetterQueueItem) => {
    queued.push(item);
    inverter.queue = inverter.queue.filter(other => other.replacesPrefix !== item.replacesPrefix);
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
  let switchOnHold = NO_HOLD;
  const graph = createRoot(dispose => {
    publishInverterRoundsToMqtt({
      // The publisher only looks at `connected` and calls `publish`
      mqttClient: mqttClient as unknown as Parameters<typeof publishInverterRoundsToMqtt>[0]["mqttClient"],
      lastDecodedRound,
    });
    const gridOffSwitch = createGridOffSwitch({
      config,
      queueSetter,
      lastDecodedRound,
      mqttValues,
      soc: () => 60,
      socSampleAtMs: () => clock.nowMs,
      raise,
      wallClockNowMs: () => clock.nowMs,
    });
    const { gridOffInForce } = gridOffSwitch;
    const enforcement = createEnergyDistributionEnforcement({
      config,
      queueSetter,
      identicalSetterGateOpensAtMs: command => {
        const sentAtMs = inverter.sentAtMs[command];
        return sentAtMs === undefined ? undefined : sentAtMs - START_MS + IDENTICAL_SETTER_MIN_INTERVAL_MS;
      },
      requestSettingsReadback: () => {},
      lastDecodedRound,
      workingModeCode: () => "03",
      requestedMachineModel: gridOffSwitch.requestedMachineModel,
      raise,
      wallClockNowMs: () => clock.nowMs,
      monotonicNowMs,
      timingOverrides: undefined,
    });
    // In an effect, as index.ts starts feedWhenNoSolar: it subscribes to the rounds after everyone else
    createEffect(() => {
      switchOnHold = withHold
        ? createFeedSwitchOnHold({
            energyDistributionStatus: enforcement.status,
            gridOffInForce,
            clockTick,
            monotonicNowMs,
          })
        : NO_HOLD;
      const { currentlyBuying } = wireBuyingSetters({
        stillFeedingIn: () =>
          $usbValues.battery_discharge_to_feed_grid_when_solar_input_normal !== "disabled" ||
          $usbValues.battery_discharge_to_feed_grid_when_solar_input_loss !== "disabled",
        // As index.ts gates it
        chargingAmperageForBuying: createMemo(() => (gridOffInForce() ? 0 : undefined)),
        acChargeBatteryState: () => $usbValues.ac_charge_battery,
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
        wallClockNowMs: () => clock.nowMs,
        setterChangeThrottle: () => DEFAULT_SETTER_CHANGE_THROTTLE_SETTINGS,
      });
      wireFeedSwitches({
        // As feedWhenNoSolar: on only while AC charging reads off
        wantFeedIntoGrid: () => (wantFeed() ? (currentlyBuying() ? undefined : true) : wantFeed()),
        gridOffInForce,
        switchOnHold,
        $usbValues,
        queueSetter,
      });
    });
    return { dispose, gridOffSwitch, enforcement };
  });

  let roundsDecoded = 0;
  const connectMqttClientWhenDue = () => {
    if (roundsDecoded === roundsBeforeMqttClient) setMqttClient({ connected: true, publish: async () => {} });
  };
  connectMqttClientWhenDue();
  /** One batch per round, the store and the round together, as useInverterValues does; then the queue goes out */
  const readRound = (command: DecodedRound["command"], fields: DecodedFields) => {
    batch(() => {
      if (command === "HECS" || command === "DM") setUsbValues(fields as UsbValues);
      setLastDecodedRound({ command, wireCommand: command, fields, decodedAt: clock.nowMs });
    });
    roundsDecoded++;
    connectMqttClientWhenDue();
    sendQueue(inverter, clock.nowMs);
  };
  return {
    ...graph,
    switchOnHold,
    clock,
    inverter,
    queued,
    changeEnergyProfiles: (changes: EnergyProfileChanges) => setConfig(configWithEnergyProfiles(changes)),
    setWantFeed: (want: boolean | undefined) => {
      setWantFeed(want);
      sendQueue(inverter, clock.nowMs);
    },
    /** As the live one, the readback can lag what the inverter was told: pass what it read */
    readHecs: (fields: DecodedFields = inverter.hecs) => {
      inverter.latestHecsReadback = { ...fields };
      readRound("HECS", { ...fields });
    },
    readDm: (model: string) => readRound("DM", { machine_model: model }),
    /** Plain poll rounds: they carry nothing here, but each one reorders the round's subscribers */
    pollRounds: (count: number) => {
      for (let round = 0; round < count; round++) readRound(round % 2 ? "GS" : "PS", {});
    },
    /** useNow's 2 s tick for so many seconds, nothing read back */
    tickFor: (seconds: number) => {
      for (let elapsed = 0; elapsed < seconds; elapsed += 2) {
        clock.nowMs += 2_000;
        setClockTick(tick => tick + 1);
        sendQueue(inverter, clock.nowMs);
      }
    },
  };
}

/**
 * On the grid and feeding, then 90 min in Off-Grid III; ends with DM050 asked for, and 10 s and so many poll
 * rounds later still not read back
 */
export async function goOffGridAndAskForNormal(
  harness: FeedSwitchesHarness,
  { pollRoundsBefore = 0, hecsAnswers = true } = {}
): Promise<void> {
  harness.readHecs(LIVE_HECS);
  harness.readDm("050");
  harness.tickFor(120);
  await harness.gridOffSwitch.requestOffGrid();
  harness.inverter.hecs = { ...OFF_GRID_HECS };
  harness.readHecs(OFF_GRID_HECS);
  harness.readDm("151");
  for (let minute = 0; minute < 90; minute += 5) {
    harness.tickFor(300);
    if (hecsAnswers) harness.readHecs(OFF_GRID_HECS);
    harness.readDm("151");
  }
  await harness.gridOffSwitch.requestNormal();
  harness.tickFor(10);
  harness.pollRounds(pollRoundsBefore);
  harness.inverter.hecs = { ...OFF_GRID_HECS };
  harness.inverter.sent.length = 0;
}

/**
 * The session and the firmware in one: in queue order, a setter the latest readback already shows is dropped,
 * EDF1 is NAKed under Battery-Load-Grid, and SEP01 clears EDC and EDG as it applies. It also switches AC
 * charging on (EDB); left out here, as buying's step-down would then have to be played through too.
 */
function sendQueue(inverter: StandInInverter, nowMs: number): void {
  while (inverter.queue.length) {
    const item = inverter.queue.shift()!;
    const { command } = item;
    const checks = expectedReadbackChecksForSetter(command).filter(({ query }) => query === "HECS");
    const alreadyRead = checks.every(
      ({ field, expectedValue }) => inverter.latestHecsReadback[field] === expectedValue
    );
    if (checks.length && alreadyRead) continue;
    const refused =
      inverter.refuseOnce.delete(command) ||
      (command === "EDF1" && inverter.hecs[SOLAR_PRIORITY] === "Battery-Load-Grid");
    inverter.sentAtMs[command] = nowMs;
    if (RECORDED_SETTERS.test(command)) inverter.sent.push(refused ? `${command}(NAK)` : command);
    if (!refused) {
      if (command.startsWith("SEP")) {
        inverter.hecs.feed_power_to_utility = "disabled";
        inverter.hecs.battery_discharge_to_feed_grid_when_solar_input_loss = "disabled";
      }
      for (const { field, expectedValue } of checks) inverter.hecs[field] = expectedValue;
    }
    item.onResult?.({ acknowledged: !refused });
  }
}

function configWithEnergyProfiles({ normal_hybrid, off_grid_iii }: EnergyProfileChanges): Config {
  const { inverter_energy_distribution } = default_config;
  return {
    ...default_config,
    inverter_energy_distribution: {
      ...inverter_energy_distribution,
      normal_hybrid: { ...inverter_energy_distribution.normal_hybrid, ...normal_hybrid },
      off_grid_iii: { ...inverter_energy_distribution.off_grid_iii, ...off_grid_iii },
    },
  };
}
