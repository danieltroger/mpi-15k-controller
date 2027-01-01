import { get_config_object } from "../config/config.ts";
import { type Accessor, createEffect, createMemo, createSignal, onCleanup, type Setter, untrack } from "solid-js";
import { errorLog, logLog } from "../utilities/logging.ts";
import { useNow } from "../utilities/useNow.ts";
import { catchify } from "../vendor/depictUtilishared.ts";
import { useTotalSolarPower } from "../utilities/useTotalSolarPower.ts";
import { appendFile } from "fs/promises";
import { useOutputPowerSuddenlyRose } from "./useOutputPowerSuddenlyRose.ts";
import { useSetBuyingParameters } from "../buying/useSetBuyingParameters.ts";
import { useFromMqttProvider } from "../mqttValues/MQTTValuesProvider.ts";
import { reactiveBatteryVoltage } from "../mqttValues/mqttHelpers.ts";
import { useInverterComms } from "../inverterComms/InverterCommsProvider.ts";
import { inverterIdleWatts } from "../battery/ahLedgerDerivedValues.ts";
import { batteryStateFeedingGate } from "./batteryStateFeedingGate.ts";
import { feedInLimitThrottleLimits, type SetterTargetWish } from "../inverterComms/setterChangeThrottle.ts";
import {
  createThrottledSetterTarget,
  useSetterChangeThrottleSettings,
} from "../inverterComms/throttledSetterTarget.ts";

type FeedInLimitMode = "solar_only" | "battery" | "selling";

/**
 * The inverter always draws ~300w from the grid when it's not feeding into the grid (for unknown reasons), this function makes sure we're feeding from the battery if we're not feeding from the solar so that we're never pulling anything from the grid.
 */
export function feedWhenNoSolar({
  configSignal,
  isCharging,
  setLastReason,
  setLastChangingReason,
  exportAmountForSelling,
  chargingAmperageForBuying,
  gridOffInForce,
}: {
  configSignal: Awaited<ReturnType<typeof get_config_object>>;
  isCharging: Accessor<boolean | undefined>;
  setLastReason: Setter<{ what: string; when: number }>;
  setLastChangingReason: Setter<{ what: string; when: number }>;
  exportAmountForSelling: Accessor<number | undefined>;
  chargingAmperageForBuying: Accessor<number | undefined>;
  /**
   * Off-Grid III may have the grid relay open (gridOff/): nothing can feed the grid, so the EDF/EDG and
   * GPMP writes hold until the inverter is back on 050, and then go out as the current wish
   */
  gridOffInForce: Accessor<boolean>;
}) {
  let debounceTimeout: ReturnType<typeof setTimeout> | undefined;
  let lastChange = 0;
  // Wall clock via useNow() so the gate re-evaluates every tick; a forward NTP step at boot only ends
  // the charging-unknown grace early, which is the safe direction.
  const feedingStartedAt = Date.now();
  const { mqttValues } = useFromMqttProvider();

  const { $usbValues, queueSetter } = useInverterComms();
  const acOutputPower = () => {
    const powerR = mqttValues?.["ac_output_active_power_r"]?.value;
    const powerS = mqttValues?.["ac_output_active_power_s"]?.value;
    const powerT = mqttValues?.["ac_output_active_power_t"]?.value;
    if (powerR == undefined && powerS == undefined && powerT == undefined) return undefined;
    return (powerR || 0) + (powerS || 0) + (powerT || 0);
  };
  const string1Voltage = createMemo(() => mqttValues["solar_input_voltage_1"]?.value);
  const string2Voltage = createMemo(() => mqttValues["solar_input_voltage_2"]?.value);
  const availablePowerThatWouldGoIntoTheGridByItself = createMemo(() => {
    const solar = useTotalSolarPower();
    const acOutput = acOutputPower();
    if (solar == undefined || acOutput == undefined) return undefined;
    return solar - acOutput;
  });
  const [config] = configSignal;
  // Inverter idle draw the grid-charge sizing must leave headroom for; from the Ah ledger (drain_a × v_discharge).
  const idleConsumptionWatts = createMemo(() => inverterIdleWatts(config()));
  const feedBelow = createMemo(() => config().feed_from_battery_when_no_solar.feed_below_available_power);
  const incrementForAntiPeak = useOutputPowerSuddenlyRose(acOutputPower, config, mqttValues);
  // If we are between having reached nearly 58.4v the first time, and the charge process having completed due to no current flowing
  const batteryIsNearlyFull = createMemo<boolean | undefined>(prev => {
    if (reactiveBatteryVoltage()! >= config().full_battery_voltage) {
      return true;
    }
    if (isCharging() === false) {
      return false;
    }
    // Ideally this would be a time based mechanism: If the battery was suuuuper close to be full (reached full battery voltage) but charging ended before the charging current was below stop_charging_below_current
    // We don't want to be perpetually "nearly full" until the next full charge - reset nearly full once we reach the float charging voltage again (simpler than time-based)
    if (reactiveBatteryVoltage()! <= config().float_charging_voltage) {
      return false;
    }
    return prev;
  });

  const shouldEnableFeeding = createMemo<boolean | undefined>(prev => {
    const doWithReason = (what: boolean | undefined, reason: string) => {
      if (what !== prev) {
        // We changed
        lastChange = +new Date();
        debugLog(`Changed to ${what} because ${reason}`);
        setLastChangingReason({
          what: `shouldEnableFeeding last changed to ${what} because ${reason}`,
          when: +new Date(),
        });
      }
      setLastReason({ what: `shouldEnableFeeding currently wants to be ${what} because ${reason}`, when: +new Date() });
      return what;
    };
    const importAmount = chargingAmperageForBuying();
    // If we should feed in power or charge from AC, ignore throttling and just do it
    const exportAmount = exportAmountForSelling();
    if (exportAmount && importAmount) {
      errorLog(
        "Both import and export amount are set, this should not happen",
        exportAmount,
        importAmount,
        "ignoring them"
      );
    } else if (exportAmount) {
      return doWithReason(true, `exportAmountForSelling is ${exportAmount}`);
    } else if (importAmount) {
      return doWithReason(false, `chargingAmperageForBuying is ${importAmount}`);
    }
    const timeSinceLastChange = useNow() - lastChange;
    const minTimePassed = 1000 * 60 * 3;
    if (timeSinceLastChange < minTimePassed && prev !== undefined) {
      // Don't change the state more often than every 4 minutes to prevent bounce and inbetween states that occur due to throttling of inverter commands (queue drain gaps + the charge-voltage set throttle)
      return doWithReason(
        prev,
        `not enough time passed since last change (${timeSinceLastChange}ms < ${minTimePassed}ms)`
      );
    }
    const {
      full_battery_voltage,
      feed_from_battery_when_no_solar: {
        allow_switching_to_solar_feeding_during_charging_x_volts_below_full,
        add_to_feed_below_when_currently_feeding,
        force_let_through_to_grid_over_pv_voltage1,
        force_let_through_to_grid_over_pv_voltage2,
      },
    } = config();
    // Unknown voltage/charging, the low-voltage cutoff, and the fallback for a SOC that stays unknown
    // (InfluxDB down after a power cut) — see batteryStateFeedingGate.ts. feedingWhileSocUnknown.selftest.ts
    // covers the gate itself, not this hook-up: prev, the elapsed time, and running after the throttle and
    // the export/import override.
    const batteryGate = batteryStateFeedingGate({
      batteryVoltage: reactiveBatteryVoltage(),
      charging: isCharging(),
      previousDecision: prev,
      msSinceFeedingStarted: useNow() - feedingStartedAt,
      ...config().feed_from_battery_when_no_solar,
    });
    if (batteryGate.settled) return doWithReason(batteryGate.decision, batteryGate.reason);
    const { batteryVoltage, charging } = batteryGate;
    const startForceFeedingFromSolarAt =
      full_battery_voltage - allow_switching_to_solar_feeding_during_charging_x_volts_below_full;
    if (batteryIsNearlyFull()) {
      return doWithReason(false, "battery is nearly full");
    }
    if (
      // Switch back to feeding from solar already a bit before full to avoid a dip in harvested power, like here http://192.168.1.102:3000/d/cdhmg2rukhkw0d/first-dashboard?orgId=1&from=1716444771315&to=1716455606919
      charging &&
      batteryVoltage >= startForceFeedingFromSolarAt
    ) {
      // When pushing in last percents, it's ok to buy like 75wh of electricity (think the math to prevent that would be complex or bouncy)
      // Also when battery is basically completely depleted, don't attempt to feed it into the grid
      return doWithReason(
        false,
        `battery voltage ${batteryVoltage}v is above force feeding threshold ${startForceFeedingFromSolarAt}v`
      );
    }
    // When charging, the battery will be able to take most of the energy until it's full, so we want to force-feed for the whole duration (tried power based but the calculations didn't work out)
    if (charging) {
      return doWithReason(true, "we are charging");
    }

    const solarVoltage1 = string1Voltage();
    const solarVoltage2 = string2Voltage();
    const over1 = solarVoltage1 != undefined && solarVoltage1 > force_let_through_to_grid_over_pv_voltage1;
    const over2 = solarVoltage2 != undefined && solarVoltage2 > force_let_through_to_grid_over_pv_voltage2;
    if (over1 || over2) {
      const reasons: string[] = [];
      if (over1) {
        reasons.push(
          `PV string 1 (${solarVoltage1}) is over force let through to grid voltage1 ${force_let_through_to_grid_over_pv_voltage1}v`
        );
      }
      if (over2) {
        reasons.push(
          `PV string 2 (${solarVoltage2}) is over force let through to grid voltage2 ${force_let_through_to_grid_over_pv_voltage2}v`
        );
      }
      return doWithReason(false, reasons.join(", "));
    }

    let doIfBelow = feedBelow();
    if (prev) {
      // When already feeding, make the threshold to stop feeding higher to avoid weird oscillations
      doIfBelow += add_to_feed_below_when_currently_feeding;
    }
    const available = availablePowerThatWouldGoIntoTheGridByItself();
    if (available == undefined) {
      return doWithReason(prev, "available power unknown");
    }
    const actuallyShouldNow = available < doIfBelow;
    return doWithReason(
      actuallyShouldNow,
      `available power ${available}w is ${actuallyShouldNow ? "below" : "above"} threshold ${doIfBelow}w`
    );
  });
  const [debouncedShouldEnableFeeding, setDebouncedShouldEnableFeeding] = createSignal(untrack(shouldEnableFeeding));

  const feedWhenForceFeedingAmount: Accessor<number> = createMemo(() => {
    const { feed_amount_watts } = config().feed_from_battery_when_no_solar;
    const toExport = exportAmountForSelling();
    if (toExport) {
      return Math.max(feed_amount_watts, toExport);
    }
    if (incrementForAntiPeak()) {
      return feed_amount_watts + incrementForAntiPeak();
    }
    return feed_amount_watts;
  });
  const setterChangeThrottle = useSetterChangeThrottleSettings(config);
  // GPMP went out every ~25 s on the anti-peak bumps (2026-10-27, 17:32–18:00); the throttle spaces those.
  // Switching between solar-only feeding, feeding from the battery and selling is a mode change and goes
  // out at once, so neither a sell window's end nor the EDF/EDG switch-on below waits on it.
  const feedInLimitWatts = createThrottledSetterTarget<FeedInLimitMode>({
    setter: "GPMP",
    unit: "W",
    wish: () =>
      feedInLimitWish(
        debouncedShouldEnableFeeding(),
        exportAmountForSelling(),
        feedWhenForceFeedingAmount(),
        config().feed_from_battery_when_no_solar.max_feed_in_power_when_feeding_from_solar
      ),
    limits: () => feedInLimitThrottleLimits(setterChangeThrottle()),
    modeChangeReasons: {
      solar_only: "feeding switches to solar only",
      battery: "feeding switches to the battery",
      selling: "selling starts",
    },
    clockTick: useNow,
    monotonicNowMs: () => performance.now(),
  });
  const stillFeedingIn = createMemo(
    () =>
      $usbValues.battery_discharge_to_feed_grid_when_solar_input_normal !== "disabled" ||
      $usbValues.battery_discharge_to_feed_grid_when_solar_input_loss !== "disabled"
  );
  const { currentlyBuying, buyStepDownStarted } = useSetBuyingParameters({
    chargingAmperageForBuying,
    idleConsumptionWatts,
    stillFeedingIn,
    setterChangeThrottle,
  });

  debugLog(`feedWhenNoSolar started`);
  onCleanup(() => debugLog(`feedWhenNoSolar terminated (cleaned up)`));

  createEffect(() => {
    const shouldEnable = debouncedShouldEnableFeeding();
    if (shouldEnable == undefined) return;
    let wantFeedIntoGrid: undefined | boolean;
    if (shouldEnable) {
      const currentlySetTo = $usbValues.maximum_feeding_grid_power;
      if (currentlySetTo && parseFloat(currentlySetTo) === feedInLimitWatts() && !currentlyBuying()) {
        // Only actually start feeding in once it's confirmed we won't start feeding with 15kw when we shouldn't. And that we're not still buying/AC Charging.
        wantFeedIntoGrid = true;
      }
    } else {
      wantFeedIntoGrid = false;
    }

    if (wantFeedIntoGrid == undefined) return;
    if (gridOffInForce()) return;
    // Desired state, queued even when the readback already matches: that replaces any queued
    // opposite command (which would otherwise still land once its identical-setter gate opened),
    // and the session drops a setter the inverter already holds without sending anything.
    const commandsToQueue: ("EDF" | "EDG")[] = [];
    if ($usbValues.battery_discharge_to_feed_grid_when_solar_input_loss) commandsToQueue.push("EDG");
    if ($usbValues.battery_discharge_to_feed_grid_when_solar_input_normal) commandsToQueue.push("EDF");
    for (const command of commandsToQueue) {
      // replacesPrefix drops any queued-but-unsent command for the same parameter
      queueSetter({
        command: `${command}${+wantFeedIntoGrid ? 1 : 0}`,
        replacesPrefix: command,
        refreshAfterSend: ["HECS"],
      });
    }
  });

  // Add a debounce to every change of the value (wait for 1 minute for the value to change again before actually changing it) so that clouds coinciding with spikey power consumers don't reduce our grid feed in power unintentionally for like 10 minutes, see http://192.168.0.3:3002/d/cdhmg2rukhkw0d/first-dashboard?orgId=1&from=1715682530262&to=1715684400506
  createEffect(() => {
    const shouldEnable = shouldEnableFeeding();
    const currentDebouncedValue = untrack(debouncedShouldEnableFeeding);
    const exporting = untrack(exportAmountForSelling);
    const importing = untrack(chargingAmperageForBuying);
    clearTimeout(debounceTimeout);
    if (currentDebouncedValue === undefined || (!(exporting && importing) && (exporting || importing))) {
      setDebouncedShouldEnableFeeding(shouldEnable);
      return;
    }
    debounceTimeout = setTimeout(
      catchify(() => setDebouncedShouldEnableFeeding(shouldEnable)),
      config().feed_from_battery_when_no_solar.should_feed_debounce_time
    );
  });

  createEffect(() => {
    const shouldFeed = debouncedShouldEnableFeeding();
    const target = feedInLimitWatts();
    if (shouldFeed == undefined || target == undefined) return;
    if (gridOffInForce()) return;
    if (!shouldFeed) {
      // Avoid feeding in a 15kw spike when disabling feeding from the battery - wait for the full power feed in to have been disabled so we only allow to feed in whatever comes from the panels
      if (stillFeedingIn()) {
        return;
      }
    } else if (currentlyBuying()) {
      // Like the EDF/EDG enable above, the feed restore waits for HECS to show AC charging off: a buy
      // window's step-down can hold EDB0 back for longer than the feed debounce (#53), and lowering GPMP
      // before EDB0 is a separate F14 lever, not part of the window-end sequence
      return;
    }
    // Desired state, queued even when the readback already shows it (see the EDF/EDG effect above):
    // replacesPrefix drops any queued-but-unsent max-feed-in-power command for this newer target,
    // and the session sends nothing when the inverter already holds it
    if ($usbValues.maximum_feeding_grid_power) {
      queueSetter({
        command: `GPMP0${(target + "").padStart(5, "0")}`,
        replacesPrefix: "GPMP0",
        refreshAfterSend: ["GPMP"],
      });
    }
  });

  createEffect(
    () =>
      $usbValues.maximum_feeding_grid_power &&
      logLog("Got confirmed from inverter that the current max feed in power is", $usbValues.maximum_feeding_grid_power)
  );

  createEffect(
    () =>
      $usbValues.battery_discharge_to_feed_grid_when_solar_input_loss &&
      logLog(
        'Got confirmed from inverter, "Allow battery to feed-in to the Grid when PV is unavailable" is set to',
        $usbValues.battery_discharge_to_feed_grid_when_solar_input_loss
      )
  );
  createEffect(
    () =>
      $usbValues.battery_discharge_to_feed_grid_when_solar_input_normal &&
      logLog(
        'Got confirmed from inverter, "Allow battery to feed-in to the Grid when PV is available" is set to',
        $usbValues.battery_discharge_to_feed_grid_when_solar_input_normal
      )
  );
  return { buyStepDownStarted };
}

/** The GPMP target: the force-feeding amount while feeding from the battery (or selling), else the solar-only cap */
function feedInLimitWish(
  shouldFeed: boolean | undefined,
  exportWattsForSelling: number | undefined,
  forceFeedingWatts: number,
  solarOnlyFeedInWatts: number
): SetterTargetWish<FeedInLimitMode> | undefined {
  if (shouldFeed == undefined) return undefined;
  if (!shouldFeed) return { target: Math.round(solarOnlyFeedInWatts), mode: "solar_only" };
  return { target: Math.round(forceFeedingWatts), mode: exportWattsForSelling ? "selling" : "battery" };
}

function debugLog(message: string) {
  const date = new Date();
  const options = { timeZone: "Europe/Stockholm" };
  const localeString = date.toLocaleString("sv-SE", options);

  appendFile("/tmp/feedWhenNoSolar-debug.txt", localeString + " " + message + "\n", "utf8").catch(e =>
    errorLog("Failed to log", message, "to feed when no solar debug", e)
  );
}
