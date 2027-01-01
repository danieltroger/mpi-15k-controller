import {
  catchError,
  createEffect,
  createMemo,
  createResource,
  createRoot,
  createSignal,
  getOwner,
  onCleanup,
} from "solid-js";
import { errorLog } from "./utilities/logging.ts";
import { prematureFloatBugWorkaround } from "./battery/prematureFloatBugWorkaround.ts";
import { get_config_object } from "./config/config.ts";
import { wsMessaging } from "./websocketBackend/wsMessaging.ts";
import { wait } from "./vendor/depictUtilishared.ts";
import { useTemperatures } from "./temperatureMeasuring/useTemperatures.ts";
import { saveTemperatures } from "./temperatureMeasuring/saveTemperatures.ts";
import { feedWhenNoSolar } from "./feeding/feedWhenNoSolar.ts";
import { useBatteryValues } from "./battery/useBatteryValues.ts";
import { BatteryValuesProvider } from "./battery/BatteryValuesProvider.ts";
import { mqttValueKeys, type MqttValue, type MqttValueKey } from "./sharedTypes.ts";
import { elpatronSwitching } from "./elpatronSwitching.ts";
import { shouldSellPower } from "./feeding/shouldSellPower.ts";
import { NowProvider } from "./utilities/useNow.ts";
import { useShouldBuyPower } from "./buying/useShouldBuyPower.ts";
import { useObservedCharge } from "./buying/useObservedCharge.ts";
import { MQTTValuesProvider, useFromMqttProvider } from "./mqttValues/MQTTValuesProvider.ts";
import { useCurrentMeasuring } from "./currentMeasuring/useCurrentMeasuring.ts";
import { InverterCommsProvider, useInverterComms } from "./inverterComms/InverterCommsProvider.ts";
import { InfluxClientProvider, useInfluxClient } from "./utilities/InfluxClientProvider.ts";
import { useAutoTrader } from "./autoTrading/autoTrader.ts";
import { latestSpotPrices } from "./autoTrading/priceService.ts";
import { pollSpotPricesForFrontend } from "./autoTrading/spotPricePolling.ts";
import { alertOnMainCrash, createAlertManager } from "./alerting/alertManager.ts";
import { startAlertRules } from "./alerting/alertRules.ts";
import { startSolarModelRefits } from "./solar/solarRefitScheduler.ts";
import { startSolarForecastAccuracy } from "./solar/solarForecastAccuracy.ts";
import { useGridOffSwitch } from "./gridOff/useGridOffSwitch.ts";
import { useAutoGridOff } from "./gridOff/useAutoGridOff.ts";
import { useEnergyDistributionEnforcement } from "./energyDistribution/useEnergyDistributionEnforcement.ts";

while (true) {
  await new Promise<void>(r => {
    createRoot(dispose => {
      catchError(
        () => {
          NowProvider({
            get children() {
              return void main();
            },
          });
        },
        e => {
          errorLog("Main crashed, restarting in 10s", e);
          // Also escalates: a second crash within 30 min pages as P1 (crash loop = controller down)
          alertOnMainCrash(e);
          dispose();
          r();
        }
      );
    });
  });
  await wait(10000);
}

function main() {
  // TODO: consider how much sun is shining in when full current if-statement
  // TODO: limit discharge current as voltage gets lower and limit charge current as voltage gets higher
  // TODO: when battery completely empty and essentially disconnected for everything except charging, don't count inverter idle consumption as coming from the battery
  const owner = getOwner()!;
  const [configResource] = createResource(() => get_config_object(owner));

  createEffect(() => {
    const configResourceValue = configResource();
    if (!configResourceValue) return;
    const [config] = configResourceValue;

    // The serial engine is outermost: MQTTValuesProvider's value store is fed from it, and the
    // command API (queueSetter/$usbValues) comes from the same context.
    InverterCommsProvider({
      config,
      get children() {
        return MQTTValuesProvider({
          mqttHost: createMemo(() => config().mqtt_host),
          get children() {
            return InfluxClientProvider({
              config,
              get children() {
                const [prematureWorkaroundErrored, setPrematureWorkaroundErrored] = createSignal(false);
                const [feedWhenNoSolarErrored, setFeedWhenNoSolarErrored] = createSignal(false);
                const [currentMeasuringErrored, setCurrentMeasuringErrored] = createSignal(false);
                const [elpatronSwitchingErrored, setElpatronSwitchingErrored] = createSignal(false);
                const feedWhenNoSolarDead = "feedWhenNoSolar is dead";
                const [lastFeedWhenNoSolarReason, setLastFeedWhenNoSolarReason] = createSignal<{
                  what: string;
                  when: number;
                }>({
                  what: feedWhenNoSolarDead,
                  when: +new Date(),
                });
                const [lastChangingFeedWhenNoSolarReason, setLastChangingFeedWhenNoSolarReason] = createSignal<{
                  what: string;
                  when: number;
                }>({
                  what: feedWhenNoSolarDead,
                  when: +new Date(),
                });
                const currentMeasuringEnabled = createMemo(() => config().current_measuring.enabled);
                const currentReturn = createMemo(() => {
                  if (currentMeasuringErrored() || !currentMeasuringEnabled()) return;
                  return catchError(
                    () => {
                      const sensor1 = useCurrentMeasuring(config, false);
                      const sensor2 = useCurrentMeasuring(config, true);
                      return { sensor1, sensor2 };
                    },
                    e => {
                      setCurrentMeasuringErrored(true);
                      errorLog("Current measuring errored", e, "restarting in 60s");
                      setTimeout(() => setCurrentMeasuringErrored(false), 60_000);
                    }
                  );
                });
                const currentPower = createMemo(() => currentReturn()?.sensor2.calculatedPowerFromAmpMeter?.());
                const batteryCurrentAmps = createMemo(() => currentReturn()?.sensor2.calculatedCurrentFromAmpMeter?.());
                const smoothedBatteryCurrentAmps = createMemo(() => currentReturn()?.sensor2.smoothedCurrent?.());
                const batteryValues = useBatteryValues(configResourceValue, {
                  batteryCurrentAmps,
                  smoothedBatteryCurrentAmps,
                });
                const { socAh, clampedSocAh, latestAnchor } = batteryValues;

                return BatteryValuesProvider({
                  value: batteryValues,
                  get children() {
                    const temperatures = useTemperatures(config);
                    saveTemperatures({ config, temperatures });

                    pollSpotPricesForFrontend(config);

                    const { exportAmountForSelling, overheatSellStop } = shouldSellPower(config);
                    const buying = useShouldBuyPower({
                      config,
                      temperatures,
                    });
                    const { chargingAmperageForBuying, holdWindowInForce } = buying;

                    const { mqttValues } = useFromMqttProvider();
                    const { $usbValues, inverterStatus } = useInverterComms();
                    const alertManager = createAlertManager(config);
                    // Off-Grid III (machine model 151) from the System page; inert until asked for
                    const gridOff = useGridOffSwitch({ config, raise: alertManager.raise });
                    // The HECS settings a DM change resets, enforced from config's profile per machine model
                    const energyDistribution = useEnergyDistributionEnforcement({
                      config,
                      raise: alertManager.raise,
                      requestedMachineModel: gridOff.requestedMachineModel,
                    });
                    // grid_off.auto_enabled: off the grid unless a rule or a guard says otherwise; inert while off
                    const autoGridOff = useAutoGridOff({
                      config,
                      gridOffSwitch: gridOff,
                      energyDistributionStatus: energyDistribution.status,
                    });
                    // While the grid relay may be open no buy window starts: guard (b) switches back to 050
                    // before one, and buying waits until the inverter reads 050 again (or is stuck on 151:
                    // then it tries anyway, and the buy-window alert can see it)
                    const chargingAmperageForBuyingOnGrid = createMemo(() =>
                      gridOff.gridOffInForce() ? 0 : chargingAmperageForBuying()
                    );
                    // The feeding effect owns the setter graph. While it restarts, don't reshape a live buy.
                    let readBuyStepDown: (() => boolean) | undefined;
                    const observedCharge = useObservedCharge({
                      config,
                      gridOffInForce: gridOff.gridOffInForce,
                      ...buying,
                    });
                    const [autoTraderErrored, setAutoTraderErrored] = createSignal(false);
                    const autoTrader = createMemo(() => {
                      if (autoTraderErrored()) return;
                      return catchError(
                        () =>
                          useAutoTrader({
                            configSignal: configResourceValue,
                            observedCharge,
                            buyStepDownStarted: () => readBuyStepDown?.() ?? true,
                          }),
                        e => {
                          setAutoTraderErrored(true);
                          errorLog("Auto trader errored", e, "restarting in 60s");
                          setTimeout(() => setAutoTraderErrored(false), 60_000);
                        }
                      );
                    });
                    catchError(
                      () =>
                        startAlertRules({
                          config,
                          manager: alertManager,
                          temperatures,
                          overheatSellStop,
                          mqttValues,
                          averageSOC: clampedSocAh,
                          currentBatteryPower: currentPower,
                          autoTraderStatus: () => autoTrader()?.autoTraderStatus(),
                          chargingAmperageForBuying,
                          holdWindowInForce,
                          acChargingEnabledOnInverter: () => $usbValues.ac_charge_battery === "enabled",
                          inverterStatus,
                          gridRelayOpenOnPurpose: gridOff.gridOffInForce,
                        }),
                      // Alerting going down must never take the controller with it — and this failure
                      // is itself worth a push, which the errorLog hook provides.
                      e => errorLog("Alert rules crashed — alerting rules disabled until restart", e)
                    );

                    // PV model upkeep: monthly refit (in a child process) + forecast-vs-actual logging and its rolling-week P2
                    const influxClient = useInfluxClient();
                    startSolarModelRefits({ config });
                    startSolarForecastAccuracy({ config, influxClient, raise: alertManager.raise });

                    const isCharging = createMemo(() => {
                      if (prematureWorkaroundErrored()) return;
                      return catchError(
                        () =>
                          prematureFloatBugWorkaround({
                            config,
                            clampedSocAh,
                          }),
                        e => {
                          setPrematureWorkaroundErrored(true);
                          errorLog("Premature float bug workaround errored", e, "restarting in 60s");
                          setTimeout(() => setPrematureWorkaroundErrored(false), 60_000);
                        }
                      );
                    });

                    createEffect(() => {
                      if (feedWhenNoSolarErrored()) return;
                      catchError(
                        () => {
                          const obj = { what: "Initialising", when: +new Date() };
                          setLastChangingFeedWhenNoSolarReason(obj);
                          setLastFeedWhenNoSolarReason(obj);
                          onCleanup(() => {
                            readBuyStepDown = undefined;
                            const obj = { what: feedWhenNoSolarDead, when: +new Date() };
                            setLastChangingFeedWhenNoSolarReason(obj);
                            setLastFeedWhenNoSolarReason(obj);
                          });
                          readBuyStepDown = feedWhenNoSolar({
                            configSignal: configResourceValue,
                            isCharging: () => isCharging()?.(),
                            setLastChangingReason: setLastChangingFeedWhenNoSolarReason,
                            setLastReason: setLastFeedWhenNoSolarReason,
                            exportAmountForSelling,
                            chargingAmperageForBuying: chargingAmperageForBuyingOnGrid,
                            gridOffInForce: gridOff.gridOffInForce,
                          }).buyStepDownStarted;
                        },
                        e => {
                          setFeedWhenNoSolarErrored(true);
                          errorLog("Feed when no solar errored", e, "restarting in 60s");
                          setTimeout(() => setFeedWhenNoSolarErrored(false), 60_000);
                        }
                      );
                    });
                    // Memo (not effect) so the returned live heater state can be exposed over the ws
                    const elpatronReturn = createMemo(() => {
                      if (elpatronSwitchingErrored()) return;
                      return catchError(
                        () => elpatronSwitching(config),
                        e => {
                          setElpatronSwitchingErrored(true);
                          errorLog("Elpatron switching errored", e, "restarting in 60s");
                          setTimeout(() => setElpatronSwitchingErrored(false), 60_000);
                        }
                      );
                    });
                    createResource(() =>
                      wsMessaging({
                        config_signal: configResourceValue,
                        owner,
                        temperatures,
                        actions: {
                          generate_trading_plan: async () => {
                            const trader = autoTrader();
                            if (!trader) return "auto trader not running";
                            return await trader.triggerPlanNow();
                          },
                          clear_trading_vetoes: async () => {
                            const trader = autoTrader();
                            if (!trader) return "auto trader not running";
                            return await trader.clearTradingVetoes();
                          },
                          send_test_alert: async () => {
                            const record = await alertManager.raise({
                              // Unique per press: re-testing a silent phone is the whole point, so the
                              // cooldown must never swallow a manual test (review: PR #37).
                              key: `test-alert-${Date.now()}`,
                              severity: "P2",
                              title: "Test alert",
                              message:
                                "Manual test from the dashboard — if you can read this on your phone, alerting works",
                            });
                            return `delivery: ${record.delivery}${record.detail ? ` (${record.detail})` : ""}`;
                          },
                          grid_off_open_relay: gridOff.requestOffGrid,
                          grid_off_normal: gridOff.requestNormal,
                        },
                        exposedAccessors: {
                          autoTraderStatus: () => autoTrader()?.autoTraderStatus(),
                          spotPrices: latestSpotPrices,
                          recentAlerts: alertManager.recentAlerts,
                          inverterStatus,
                          gridOff: gridOff.status,
                          gridOffAuto: autoGridOff.status,
                          energyDistribution: energyDistribution.status,
                          lastFeedWhenNoSolarReason,
                          lastChangingFeedWhenNoSolarReason,
                          currentBatteryPower: currentPower,
                          voltageSagMillivoltsRaw: () => currentReturn()?.sensor1.voltageSagMillivoltsRaw(),
                          voltageSagMillivoltsAveraged: () => currentReturn()?.sensor1.voltageSagMillivoltsAveraged(),
                          voltageSagMillivoltsRaw2: () => currentReturn()?.sensor2.voltageSagMillivoltsRaw(),
                          voltageSagMillivoltsAveraged2: () => currentReturn()?.sensor2.voltageSagMillivoltsAveraged(),
                          // THE SOC the whole app runs on: the Ah ledger clamped to [0,100]. Kept under the
                          // stable "averageSOC" key the frontend already reads; socAh is the raw unclamped drift.
                          averageSOC: clampedSocAh,
                          socAh,
                          // Latest full/empty/soft-empty anchor — the frontend's "last full / last empty" source.
                          latestAnchor,
                          isCharging: () => isCharging()?.(),
                          elpatronState: () => elpatronReturn()?.elpatronHeating(),
                          // Object.fromEntries can't carry the per-key mapping — the cast restores
                          // what is provably true from mqttValueKeys.map
                          ...(Object.fromEntries(mqttValueKeys.map(key => [key, () => mqttValues[key]])) as {
                            [K in MqttValueKey]: () => MqttValue | undefined;
                          }),
                        },
                      })
                    );
                    return undefined;
                  },
                });
              },
            });
          },
        });
      },
    });
  });
}
