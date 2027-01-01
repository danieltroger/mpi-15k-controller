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
  buySocLimitHit: Accessor<boolean>;
}): ObservedCharge {
  const { mqttValues } = useFromMqttProvider();
  const { batteryCurrentAmps } = useBatteryValuesProvider();
  const maxGridAmps = createMemo(() => inputs.config().scheduled_power_buying.max_grid_input_amperage);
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
    // Samples taken under the old fuse limit cannot estimate headroom under the new one.
    maxGridAmps();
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
    // Unlike the power estimate the SOC latch is available during warm-up, and with no fresh telemetry.
    return { ...observedChargeForPlan(history, read(nowMs), hours), buySocLimitHit: inputs.buySocLimitHit() };
  };
}
