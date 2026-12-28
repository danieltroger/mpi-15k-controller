/**
 * Self-test of a buy window that starts before the grid is back (a short reconnect_before_window_minutes): the real
 * grid-off switch, automatic grid-off and buying setters on plain signals and a simulated clock, buying gated on the
 * switch as index.ts does it. The window waits while the inverter still reads 151, with no buying write and no
 * alert, starts on the readback of 050 with one write of each setter, and a lost DM050 is resent without paging. No
 * hardware. Run from backend/ with:
 *   yarn node src/gridOff/windowBeforeGrid.selftest.ts
 */
import process from "process";
import { batch, createRoot, createSignal } from "solid-js";
import { default_config } from "../config/config.ts";
import type { Config } from "../config/config.types.ts";
import type { AlertManager } from "../alerting/alertManager.ts";
import type { DecodedRound } from "../inverterComms/pi17Protocol.types.ts";
import type { UsbValues } from "../inverterComms/inverterComms.types.ts";
import { DEFAULT_SETTER_CHANGE_THROTTLE_SETTINGS } from "../inverterComms/setterChangeThrottle.ts";
import { wireBuyingSetters } from "../buying/buyingSetterWiring.ts";
import { createGridOffSwitch } from "./useGridOffSwitch.ts";
import { createAutoGridOff } from "./useAutoGridOff.ts";

const fails: string[] = [];
function check(name: string, condition: boolean, detail = "") {
  console.log(`${condition ? "PASS" : "FAIL"}: ${name} ${detail}`);
  if (!condition) fails.push(name);
}

const START_MS = Date.parse("2026-12-28T21:00:00Z");
const SECOND_MS = 1_000;
const WINDOW_AT_MS = START_MS + 90 * 60 * SECOND_MS;
const WINDOW_AMPS = 271;

const CONFIG: Config = {
  ...default_config,
  grid_off: { ...default_config.grid_off, auto_enabled: true, reconnect_before_window_minutes: 1.5 },
  scheduled_power_selling: { ...default_config.scheduled_power_selling, schedule: {} },
  scheduled_power_buying: {
    ...default_config.scheduled_power_buying,
    schedule: {
      [new Date(WINDOW_AT_MS).toISOString()]: {
        charging_power: 15_000,
        end_time: new Date(WINDOW_AT_MS + 60 * 60 * SECOND_MS).toISOString(),
      },
    },
  },
};

type QueuedCommand = { command: string; afterWindowStartS: number };

/** The controller off the grid from START_MS, the inverter reading 151 */
function startHarness() {
  const clock = { nowMs: START_MS };
  const queued: QueuedCommand[] = [];
  const alerts: string[] = [];
  const raise: AlertManager["raise"] = async alert => {
    alerts.push(`${alert.severity} ${alert.title}`);
    return { ...alert, at: new Date(clock.nowMs).toISOString(), delivery: "dry_run" };
  };
  const [soc, setSoc] = createSignal<number | undefined>(60);
  const [clockTick, setClockTick] = createSignal(0);
  const [lastDecodedRound, setLastDecodedRound] = createSignal<DecodedRound | undefined>(undefined);
  const [acCharging, setAcCharging] = createSignal<UsbValues["ac_charge_battery"]>("disabled");
  const freshReading = (value: number) => ({ value, time: clock.nowMs });
  const mqttValues = {
    get battery_voltage() {
      return freshReading(52.1);
    },
    get ac_output_total_active_power() {
      return freshReading(420);
    },
  };
  const queueSetter = ({ command }: { command: string }) =>
    queued.push({ command, afterWindowStartS: (clock.nowMs - WINDOW_AT_MS) / SECOND_MS });
  let gridOffInForce: (() => boolean) | undefined;
  const dispose = createRoot(disposeRoot => {
    const gridOffSwitch = createGridOffSwitch({
      config: () => CONFIG,
      queueSetter,
      lastDecodedRound,
      mqttValues,
      soc,
      socSampleAtMs: () => clock.nowMs,
      raise,
      wallClockNowMs: () => clock.nowMs,
    });
    createAutoGridOff({
      config: () => CONFIG,
      soc,
      gridOffSwitch,
      energyDistributionStatus: () => undefined,
      wallClockNowMs: () => clock.nowMs,
    });
    const scheduledAmps = () => (clockTick(), clock.nowMs >= WINDOW_AT_MS ? WINDOW_AMPS : 0);
    wireBuyingSetters({
      stillFeedingIn: () => false,
      // As index.ts gates it
      chargingAmperageForBuying: () => (gridOffSwitch.gridOffInForce() ? 0 : scheduledAmps()),
      acChargeBatteryState: acCharging,
      lastDecodedRound,
      batteryCurrentAmps: () => freshReading(-11),
      solarWatts: () => 0,
      batteryVoltage: () => 52.1,
      queueSetter,
      unprovenWrites: () => [],
      requestSettingsReadback: () => undefined,
      settingsReadbackAtMs: () => undefined,
      clockTick,
      monotonicNowMs: () => clock.nowMs - START_MS,
      wallClockNowMs: () => clock.nowMs,
      setterChangeThrottle: () => DEFAULT_SETTER_CHANGE_THROTTLE_SETTINGS,
    });
    gridOffInForce = gridOffSwitch.gridOffInForce;
    return disposeRoot;
  });
  const readBack = (model: string) =>
    setLastDecodedRound({ command: "DM", wireCommand: "DM", fields: { machine_model: model }, decodedAt: clock.nowMs });
  /** Time passes in 2 s steps, as useNow ticks, each with a SOC sample that runs the rules */
  const advanceTo = (atMs: number) => {
    while (clock.nowMs < atMs) {
      clock.nowMs = Math.min(clock.nowMs + 2 * SECOND_MS, atMs);
      batch(() => {
        setClockTick(tick => tick + 1);
        setSoc(60 + (clock.nowMs % 7) * 1e-9);
      });
    }
  };
  readBack("050");
  readBack("151");
  return {
    clock,
    queued,
    alerts,
    advanceTo,
    readBack,
    setAcCharging,
    dispose,
    gridOffInForce: () => gridOffInForce!(),
  };
}

function sent(harness: ReturnType<typeof startHarness>, prefix: string): QueuedCommand[] {
  return harness.queued.filter(({ command }) => command.startsWith(prefix));
}

const describe = (commands: readonly QueuedCommand[]) =>
  commands.map(({ command, afterWindowStartS }) => `${command} at ${afterWindowStartS} s`).join(", ");

// ---------- 050 read 100 s after DM050: the window has started, the inverter still reads 151 ----------
{
  const harness = startHarness();
  check("a quiet night: off the grid", harness.gridOffInForce() && sent(harness, "DM151").length === 1);
  harness.advanceTo(WINDOW_AT_MS - 92 * SECOND_MS);
  check("92 s before the window: still off", sent(harness, "DM050").length === 0);
  harness.advanceTo(WINDOW_AT_MS - 2 * SECOND_MS);
  const reconnects = sent(harness, "DM050");
  check("90 s before it: DM050", reconnects[0]?.afterWindowStartS === -90, describe(reconnects));
  check("…resent 60 s later, while the inverter still reads 151", reconnects[1]?.afterWindowStartS === -30);
  harness.advanceTo(WINDOW_AT_MS + 10 * SECOND_MS);
  check(
    "10 s into the window, still 151: no AC charging and no window current queued",
    harness.gridOffInForce() && sent(harness, "EDB1").length === 0 && sent(harness, "MUCHGC2710").length === 0,
    describe(harness.queued.slice(-3))
  );
  harness.readBack("050");
  harness.advanceTo(WINDOW_AT_MS + 30 * SECOND_MS);
  check(
    "050 read: the window starts at once, each setter queued once",
    describe([...sent(harness, "EDB1"), ...sent(harness, "MUCHGC2710")]) === "EDB1 at 10 s, MUCHGC2710 at 10 s",
    describe(harness.queued.slice(-3))
  );
  check("…no third DM050, and nothing paged", sent(harness, "DM050").length === 2 && harness.alerts.length === 0);
  harness.dispose();
}

// ---------- 050 read before the window, the relay still open when it starts: a window like any other ----------
{
  const harness = startHarness();
  harness.advanceTo(WINDOW_AT_MS - 75 * SECOND_MS);
  harness.readBack("050");
  harness.advanceTo(WINDOW_AT_MS - 2 * SECOND_MS);
  check(
    "050 read 75 s before the window: buying waits for the window",
    !harness.gridOffInForce() && sent(harness, "EDB1").length === 0
  );
  harness.advanceTo(WINDOW_AT_MS + 60 * SECOND_MS);
  check(
    "…and starts it on time, with one DM050 and no alert",
    describe([...sent(harness, "EDB1"), ...sent(harness, "MUCHGC2710")]) === "EDB1 at 0 s, MUCHGC2710 at 0 s" &&
      sent(harness, "DM050").length === 1 &&
      harness.alerts.length === 0,
    describe(harness.queued.slice(-3))
  );
  harness.dispose();
}

// ---------- 050 never read: the P1 and buying's return come from stuck_p1_after_minutes, not from the lead ----------
{
  const harness = startHarness();
  harness.advanceTo(WINDOW_AT_MS + 80 * SECOND_MS);
  check("170 s after DM050, 80 s into the window: no P1 yet", harness.alerts.length === 0 && harness.gridOffInForce());
  harness.advanceTo(WINDOW_AT_MS + 100 * SECOND_MS);
  check(
    "…at 3 min (stuck_p1_after_minutes): one P1, and buying tries anyway",
    harness.alerts.length === 1 &&
      harness.alerts[0]!.startsWith("P1 Inverter stuck off the grid") &&
      sent(harness, "EDB1").length === 1,
    harness.alerts.join(",")
  );
  harness.dispose();
}

console.log(
  `\n${fails.length ? `${fails.length} FAILED: ${fails.join(", ")}` : "all windowBeforeGrid selftests passed"}`
);
process.exit(fails.length ? 1 : 0);
