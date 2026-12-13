import { type Accessor, createEffect, createMemo } from "solid-js";
import { logLog } from "../utilities/logging.ts";
import { reactiveBatteryVoltage } from "../mqttValues/mqttHelpers.ts";
import { useBatteryValuesProvider } from "../battery/BatteryValuesProvider.ts";
import type { Config } from "../config/config.types.ts";
import { decideSellExport } from "./sellExportDecision.ts";
import { scheduledSellWattsPerEntry } from "./scheduledSellWatts.ts";
import { useOverheatSellStop } from "./useOverheatSellStop.ts";
import type { OverheatSellStopSignals } from "./overheatSellStop.ts";

export function shouldSellPower(config: Accessor<Config>) {
  const { clampedSocAh } = useBatteryValuesProvider();
  const overheatSellStopState = useOverheatSellStop(config);
  const scheduleOutput = scheduledSellWattsPerEntry(() => config().scheduled_power_selling.schedule);

  let hitLimit = false;

  const sellDecision = createMemo(() => {
    const soc = clampedSocAh();
    const voltage = reactiveBatteryVoltage();
    if (soc === undefined || voltage === undefined) return;

    const decision = decideSellExport({
      ...config().scheduled_power_selling,
      scheduledWattsPerWindow: scheduleOutput().map(schedule => schedule()()),
      soc,
      voltage,
      hitLimit,
      sellingStoppedForOverheat: overheatSellStopState().sellingStopped,
    });
    hitLimit = decision.hitLimit;
    return decision;
  });
  // Split into number memos: the decision object is new on every SOC/voltage change, the numbers
  // only change when the export does — feedWhenNoSolar's command effects must only see the latter
  const exportAmountForSelling = createMemo(() => sellDecision()?.exportWatts);
  const withheldSellWatts = createMemo(() => sellDecision()?.withheldForOverheatWatts ?? 0);

  createEffect(() =>
    logLog("Feed in due to scheduled power selling wants to feed in", exportAmountForSelling(), "watts")
  );

  const overheatSellStop: OverheatSellStopSignals = { state: overheatSellStopState, withheldSellWatts };
  return { exportAmountForSelling, overheatSellStop };
}
