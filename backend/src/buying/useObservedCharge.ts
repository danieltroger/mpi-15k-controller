import { type Accessor, createEffect, createMemo, onCleanup, untrack } from "solid-js";
import { boundedTradingKnob } from "../autoTrading/plannerKnobs.ts";
import {
  type ChargeSample,
  type ObservedCharge,
  observedChargeForPlan,
  readChargeSample,
  recordChargeSample,
  SAMPLE_INTERVAL_MS,
} from "../autoTrading/observedCharge.ts";
import { useBatteryValuesProvider } from "../battery/BatteryValuesProvider.ts";
import type { Config } from "../config/config.types.ts";
import { useFromMqttProvider } from "../mqttValues/MQTTValuesProvider.ts";

/** Sample on a timer so busy seconds with more inverter or hall updates carry the same weight. */
export function useObservedCharge(inputs: {
  config: Accessor<Config>;
  gridOffInForce: Accessor<boolean>;
  maxBatteryChargingAmperage: Accessor<number | undefined>;
  chargingWindowWatts: Accessor<number>;
}): ObservedCharge {
  const { mqttValues } = useFromMqttProvider();
  const { batteryCurrentAmps } = useBatteryValuesProvider();
  const enabled = createMemo(() => {
    const trading = inputs.config().automatic_trading;
    return (
      trading.enabled &&
      boundedTradingKnob("running_buy_replan_interval_minutes", trading.running_buy_replan_interval_minutes) > 0
    );
  });
  const read = (nowMs: number) =>
    readChargeSample({
      nowMs,
      gridOffInForce: inputs.gridOffInForce(),
      maxBatteryChargingAmperage: inputs.maxBatteryChargingAmperage(),
      chargingWindowWatts: inputs.chargingWindowWatts(),
      mqttValues,
      batteryCurrentAmps: batteryCurrentAmps(),
    });
  let history: ChargeSample[] = [];
  createEffect(() => {
    if (!enabled()) return;
    const sample = () => {
      history = recordChargeSample(history, read(Date.now()));
    };
    untrack(sample);
    const timer = setInterval(sample, SAMPLE_INTERVAL_MS);
    onCleanup(() => {
      clearInterval(timer);
      history = [];
    });
  });
  return nowMs => {
    if (!enabled()) return {};
    const hours = boundedTradingKnob(
      "observed_charge_limit_hours",
      inputs.config().automatic_trading.observed_charge_limit_hours
    );
    return observedChargeForPlan(history, read(nowMs), hours);
  };
}
