/** Fresh inverter and hall telemetry, smoothing and taper detection. No inverter or timers. */
import {
  type ChargeHistory,
  observedChargeForPlan,
  readChargeSample,
  recordChargeSample,
  SAMPLE_INTERVAL_MS,
} from "./observedCharge.ts";
import { check, finishSelftest, HOUR_MS, testDayStartMs } from "./plannerSelftestFixtures.ts";

const nowMs = testDayStartMs;
const phaseVolts = { value: 230, time: nowMs };
const phasePower = { value: 220, time: nowMs };
const dark = { value: 0, time: nowMs };
const mqttValues = {
  battery_voltage: { value: 57.5, time: nowMs },
  ac_input_voltage_r: phaseVolts,
  ac_input_voltage_s: phaseVolts,
  ac_input_voltage_t: phaseVolts,
  ac_output_active_power_r: phasePower,
  ac_output_active_power_s: phasePower,
  ac_output_active_power_t: phasePower,
  solar_input_power_1: dark,
  solar_input_power_2: dark,
};
const input = {
  nowMs,
  gridOffInForce: false,
  maxBatteryChargingAmperage: 250,
  chargingWindowWatts: 15000,
  mqttValues,
  batteryCurrentAmps: { value: 105, time: nowMs },
};
const taper = readChargeSample(input)!;
check(
  "57.5 V and ~6 kW taper, but the limit still uses the available 250 A",
  taper.watts === 14375 && !!taper.tapering
);
check(
  "a smaller requested charge is not a taper",
  !readChargeSample({ ...input, chargingWindowWatts: 6600 })?.tapering
);
check(
  "70% of available charging power is outside the taper",
  !readChargeSample({ ...input, batteryCurrentAmps: { value: 175, time: nowMs } })?.tapering
);
check(
  "low voltage and low current are not a taper",
  !readChargeSample({ ...input, mqttValues: { ...mqttValues, battery_voltage: { value: 55, time: nowMs } } })?.tapering
);
check(
  "the phase limit works before charging starts",
  readChargeSample({ ...input, chargingWindowWatts: 0 })?.watts === 14375 &&
    readChargeSample({ ...input, chargingWindowWatts: 0 })?.tapering === undefined
);
check(
  "a phase over its current limit cannot give negative power",
  readChargeSample({ ...input, maxBatteryChargingAmperage: -5 })?.watts === 0
);
check(
  "missing, invalid and off-grid limits give no estimate",
  !readChargeSample({ ...input, gridOffInForce: true }) &&
    !readChargeSample({ ...input, maxBatteryChargingAmperage: undefined }) &&
    !readChargeSample({ ...input, maxBatteryChargingAmperage: NaN }) &&
    !readChargeSample({ ...input, mqttValues: { ...mqttValues, ac_input_voltage_t: dark } })
);
for (const key of Object.keys(mqttValues) as (keyof typeof mqttValues)[]) {
  const stale = { ...mqttValues[key], time: nowMs - 30_001 };
  check(
    `reject stale and missing ${key}`,
    !readChargeSample({ ...input, mqttValues: { ...mqttValues, [key]: stale } }) &&
      !readChargeSample({ ...input, mqttValues: { ...mqttValues, [key]: undefined } })
  );
}
const staleHall = readChargeSample({ ...input, batteryCurrentAmps: { value: 10, time: nowMs - 5001 } });
check(
  "a stale hall reading invalidates only the taper",
  staleHall?.watts === 14375 && staleHall.tapering === undefined
);

let history: ChargeHistory = { samples: [] };
const ordinary = { watts: 14500, tapering: false };
const car = { watts: 3400, tapering: false };
for (let tick = 0; tick < 10; tick++) {
  history = recordChargeSample(history, { ...ordinary, atMs: tick * SAMPLE_INTERVAL_MS }, 15000);
}
check(
  "wait for five minutes of actual coverage",
  !observedChargeForPlan(history, history.samples.at(-1), 4).observedChargeLimit
);
for (let tick = 10; tick <= 20; tick++) {
  history = recordChargeSample(history, { ...ordinary, atMs: tick * SAMPLE_INTERVAL_MS }, 15000);
}
const endOfWarmup = history.samples.at(-1)!;
const observed = observedChargeForPlan(history, endOfWarmup, 4);
check(
  "assume the limit for four hours from now",
  observed.observedChargeLimit?.watts === ordinary.watts &&
    observed.observedChargeLimit.untilMs === endOfWarmup.atMs + 4 * HOUR_MS
);
check(
  "no value between sample ticks when the inverter readings go missing",
  !observedChargeForPlan(history, undefined, 4).observedChargeLimit
);
const late = { ...ordinary, atMs: endOfWarmup.atMs + 65_000 };
check(
  "a stalled timer invalidates the history even if telemetry just recovered",
  !observedChargeForPlan(history, late, 4).observedChargeLimit &&
    recordChargeSample(history, late, 15000).samples.length === 1 &&
    recordChargeSample(history, undefined, 15000).samples.length === 0
);
for (let tick = 21; tick <= 31; tick++) {
  history = recordChargeSample(history, { ...car, atMs: tick * SAMPLE_INTERVAL_MS }, 15000);
  const measured = observedChargeForPlan(history, history.samples.at(-1), 4);
  if (tick === 26)
    check("a three-minute spike leaves the median alone", measured.observedChargeLimit?.watts === ordinary.watts);
  if (tick === 31)
    check(
      "a lasting load is seen five minutes after the first low reading",
      measured.observedChargeLimit?.watts === car.watts
    );
}
for (let tick = 32; tick <= 42; tick++) {
  history = recordChargeSample(history, { ...taper, atMs: tick * SAMPLE_INTERVAL_MS }, 15000);
  const measured = observedChargeForPlan(history, history.samples.at(-1), 0);
  if (tick === 37) check("a short dip in current is not a sustained taper", !measured.buyTapering);
  if (tick === 42)
    check(
      "zero hours still protects a taper, without capping power",
      !!measured.buyTapering && !measured.observedChargeLimit
    );
}
check(
  "a stale hall sample cannot keep the taper active",
  !observedChargeForPlan(history, { ...staleHall!, atMs: history.samples.at(-1)!.atMs }, 4).buyTapering
);

let thresholds: ChargeHistory = { samples: [] };
let atMs = nowMs;
for (const [watts, expectedRequest] of [
  [12750, undefined], // at 85% initially
  [12749, 15000],
  [13000, 15000],
  [13499, 15000],
  [13500, undefined], // release exactly at 90%
  [13000, undefined],
  [3400, 15000],
  [14500, undefined],
] as const) {
  for (let tick = 0; tick <= 10; tick++) {
    atMs += SAMPLE_INTERVAL_MS;
    thresholds = recordChargeSample(thresholds, { atMs, watts }, 15000);
  }
  const observation = observedChargeForPlan(thresholds, { atMs, watts }, 4).observedChargeLimit;
  check(
    `median at ${watts} W uses ${expectedRequest ? "measured" : "nominal"} charging power`,
    observation?.watts === watts && observation.limitedRequestW === expectedRequest
  );
  if (expectedRequest) {
    const lostGrid = recordChargeSample(thresholds, readChargeSample({ ...input, gridOffInForce: true }), 15000);
    const stalled = recordChargeSample(thresholds, { atMs: atMs + 65_000, watts }, 15000);
    check("off-grid and stale samples clear the limited state", !lostGrid.limitedRequestW && !stalled.limitedRequestW);
  }
}
finishSelftest();
