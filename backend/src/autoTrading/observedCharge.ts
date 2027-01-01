import type { InverterValuesStore } from "../inverterComms/useInverterValues.ts";
import type { MqttValue } from "../sharedTypes.ts";
import type { PlannerInput } from "./planner.types.ts";

export type ObservedCharge = (
  nowMs: number
) => Pick<PlannerInput, "observedChargeLimit" | "buyTapering" | "buySocLimitHit">;

/** At this cadence a median ignores a three-minute load spike and reacts to a car in about five minutes. */
export const SAMPLE_INTERVAL_MS = 30_000;
const WINDOW_MS = 10 * 60_000;
const MIN_HISTORY_MS = WINDOW_MS / 2;

export type ChargeSample = {
  atMs: number;
  watts: number;
  /** Absent while idle, holding, or missing the hall sensor. None invalidates the headroom estimate. */
  tapering?: boolean;
};

export type ChargeHistory = {
  samples: ChargeSample[];
  medianWatts?: number;
  /** While the configured buy power is limited, only that request uses the wider release threshold. */
  limitedRequestW?: number;
};

/** A stalled poll must invalidate the estimate even between timer ticks. The live reading only
 * checks freshness here, so a plan run cannot add weight to a transient change in power. */
export function observedChargeForPlan(
  history: ChargeHistory,
  live: ChargeSample | undefined,
  hours: number
): ReturnType<ObservedCharge> {
  if (!live) return {};
  const recent = history.samples.filter(sample => sample.atMs >= live.atMs - WINDOW_MS);
  const last = recent.at(-1);
  if (!last || live.atMs < last.atMs || live.atMs - last.atMs > 2 * SAMPLE_INTERVAL_MS || !enoughHistory(recent)) {
    return {};
  }
  const result: ReturnType<ObservedCharge> = {};
  if (hours > 0 && history.medianWatts !== undefined) {
    result.observedChargeLimit = {
      watts: history.medianWatts,
      limitedRequestW: history.limitedRequestW,
      untilMs: live.atMs + hours * 3_600_000,
    };
  }
  if (live.tapering !== undefined) {
    // Require a continuous stretch of charging with fresh current. A low current during a hold
    // or before the window must not look like the tail of a full charge.
    const charging = recent.slice(recent.findLastIndex(sample => sample.tapering === undefined) + 1);
    if (enoughHistory(charging) && charging.filter(sample => sample.tapering).length > charging.length / 2) {
      result.buyTapering = true;
    }
  }
  return result;
}

/** Never bridge a telemetry outage, a suspended timer or a backwards clock step. */
export function recordChargeSample(
  history: ChargeHistory,
  sample: ChargeSample | undefined,
  maxBuyWatts: number
): ChargeHistory {
  if (!sample) return { samples: [] };
  const last = history.samples.at(-1);
  if (!last || sample.atMs <= last.atMs || sample.atMs - last.atMs > 2 * SAMPLE_INTERVAL_MS)
    return { samples: [sample] };
  const samples = [...history.samples.filter(previous => previous.atMs >= sample.atMs - WINDOW_MS), sample];
  if (!enoughHistory(samples)) return { samples };
  const watts = samples.map(reading => reading.watts).sort((lower, higher) => lower - higher);
  const middle = Math.floor(watts.length / 2);
  const medianWatts = watts.length % 2 ? watts[middle] : (watts[middle - 1] + watts[middle]) / 2;
  const limitedRequestW = chargeLimitApplies(medianWatts, maxBuyWatts, history.limitedRequestW)
    ? maxBuyWatts
    : undefined;
  return { samples, medianWatts, limitedRequestW };
}

/** Once a median falls below 85%, keep using measured power until it reaches 90%. The 750 W gap
 * on a 15 kW request absorbs ordinary phase-load noise while still responding to an unplugged car. */
export function chargeLimitApplies(watts: number, requestedWatts: number, limitedRequestW: number | undefined) {
  const threshold = limitedRequestW === requestedWatts ? 0.9 : 0.85;
  return watts < threshold * requestedWatts;
}

/** The loop's phase limit is meaningful even before a window starts, unlike measured battery power.
 * Check every input to calculateChargingAmperage: GS and PS rounds can stall independently. */
export function readChargeSample(input: {
  nowMs: number;
  gridOffInForce: boolean;
  maxBatteryChargingAmperage: number | undefined;
  chargingWindowWatts: number;
  mqttValues: InverterValuesStore;
  batteryCurrentAmps: MqttValue | undefined;
}): ChargeSample | undefined {
  const { nowMs, mqttValues, batteryCurrentAmps, maxBatteryChargingAmperage } = input;
  if (
    input.gridOffInForce ||
    maxBatteryChargingAmperage === undefined ||
    !Number.isFinite(maxBatteryChargingAmperage)
  ) {
    return;
  }
  const voltage = mqttValues.battery_voltage;
  if (!fresh(voltage, nowMs, SAMPLE_INTERVAL_MS) || voltage.value <= 0) return;
  const gridVolts = [mqttValues.ac_input_voltage_r, mqttValues.ac_input_voltage_s, mqttValues.ac_input_voltage_t];
  if (!gridVolts.every(reading => fresh(reading, nowMs, SAMPLE_INTERVAL_MS) && reading.value > 0)) return;
  const powers = [
    mqttValues.ac_output_active_power_r,
    mqttValues.ac_output_active_power_s,
    mqttValues.ac_output_active_power_t,
    mqttValues.solar_input_power_1,
    mqttValues.solar_input_power_2,
  ];
  if (!powers.every(reading => fresh(reading, nowMs, SAMPLE_INTERVAL_MS))) return;
  // An overloaded phase can leave a negative amp limit. The charger cannot supply negative energy.
  const watts = Math.max(0, maxBatteryChargingAmperage * voltage.value);
  const sample: ChargeSample = { atMs: nowMs, watts };
  const allowedWatts = Math.min(input.chargingWindowWatts, watts);
  // Hall sensor 2 updates ~4 times a second. As in buyingSetterWiring, discard it after five seconds.
  if (allowedWatts > 0 && fresh(batteryCurrentAmps, nowMs, 5_000)) {
    // At 57 V the pack already accepts only ~10 kW of a full charge, before the 58 V anchor fires.
    sample.tapering = voltage.value >= 56.8 && batteryCurrentAmps.value * voltage.value < 0.7 * allowedWatts;
  }
  return sample;
}

function enoughHistory(samples: ChargeSample[]): boolean {
  return (
    samples.length >= MIN_HISTORY_MS / SAMPLE_INTERVAL_MS + 1 &&
    samples[samples.length - 1].atMs - samples[0].atMs >= MIN_HISTORY_MS
  );
}

function fresh(reading: MqttValue | undefined, nowMs: number, maxAgeMs: number): reading is MqttValue {
  return (
    reading !== undefined && Number.isFinite(reading.value) && reading.time <= nowMs && nowMs - reading.time <= maxAgeMs
  );
}
