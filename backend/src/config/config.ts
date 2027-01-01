import { promises as fs_promises } from "fs";
import { batch, createEffect, createSignal, type Owner, runWithOwner, type Signal, untrack } from "solid-js";
import path from "path";
import process from "process";
import { errorLog, logLog } from "../utilities/logging.ts";
import type { AlertingConfig, AutomaticTradingConfig, Config, SolarModelConfig } from "./config.types.ts";
import { DEFAULT_THERMOMETER_SWEEP_SETTINGS } from "../temperatureMeasuring/thermometerSweepSettings.ts";
import { DEFAULT_SETTER_CHANGE_THROTTLE_SETTINGS } from "../inverterComms/setterChangeThrottle.ts";
import { PLANNER_KNOB_BOUNDS } from "../autoTrading/plannerKnobBounds.ts";
import { DEFAULT_TERMINAL_VALUE_MONTHS, DEFAULT_TERMINAL_VALUE_SOLAR_MONTHS } from "../autoTrading/terminalValue.ts";
import { DEFAULT_APPLY_TO_PLANNER, DEFAULT_METER_CALIBRATION } from "../grid/meterCalibrationBounds.ts";
import { DEFAULT_GRID_OFF_SETTINGS } from "../gridOff/gridOffSettings.ts";
import { DEFAULT_INVERTER_ENERGY_DISTRIBUTION } from "../energyDistribution/energyDistributionSettings.ts";

// The MPI 15K produces at most 15 kW of AC (house + grid export share it, house first) — the
// sell setpoint, buy charging power and the planner's AC envelope all default to this nameplate.
const INVERTER_NAMEPLATE_AC_WATTS = 15000;

export const default_config: Config = {
  alerting: {
    enabled: true,
    dry_run: true,
    pushover_app_token: "",
    pushover_recipient_key: "",
    site_name: "",
    battery_temp_p1_celsius: 45,
    cooling_outlet_temp_p2_celsius: 36,
    battery_undervoltage_p2_volts: 46,
    battery_overvoltage_p1_volts: 58.8,
    charging_battery_temp_p1_celsius: 1,
    stale_mqtt_p2_minutes: 5,
    stale_temperatures_p2_minutes: 10,
    grid_out_below_volts: 100,
    grid_out_p2_seconds: 60,
    // Backtested over 2.5 years (the DC-idle rule over the year of hall data): it fires only on real
    // failures, the 2026-10-21 latch and the 2024-05 empty-pack PV stalls. P1 stays opt-in: a stuck
    // inverter costs backup and solar, not safety, and a P1 pages the family through DND.
    inverter_stuck_p2: true,
    inverter_stuck_sustain_minutes: 30,
    inverter_stuck_buy_window_sustain_minutes: 5,
    inverter_stuck_p1_after_minutes: 0,
    // Backtested over 26 months: 1 push (a forecast-miss week in March 2026) against 8 for the old model, snow weeks excluded
    solar_forecast_accuracy_p2: true,
    solar_forecast_week_min_ratio: 0.65,
    solar_forecast_week_max_ratio: 1.5,
    solar_forecast_week_max_error_share: 0.55,
    // The inverter's own Fault mode is unambiguous (and every answer passes the plausibility gate),
    // so unlike the inferred stuck alert it pages: Fault mode never occurred outside a real latch
    // in 2.5 years of cloud history (F12 ×1 episode, F14 ×3, F57 ×1). Bypass occurred only with the
    // battery disconnected; the 2026-02 blips lasted under 6 min, the 2024-08 one 7.6 h.
    inverter_fault_mode_p1: true,
    inverter_fault_mode_p1_after_seconds: 60,
    inverter_fault_code_p2: true,
    inverter_bypass_p2: true,
    inverter_bypass_p2_after_seconds: 120,
    error_log_p2: true,
    trading_guard_p2: false,
    digest_p3: true,
    cooldown_minutes: 30,
    max_pushes_per_hour: 20,
    max_errorlog_pushes_per_hour: 6,
    startup_grace_seconds: 180,
  },
  automatic_trading: {
    enabled: false,
    price_area: "SE3",
    plan_at_local_time: "13:10",
    // Generic Sweden coordinates — set your real ones in config.json
    latitude: 59.33,
    longitude: 18.07,
    max_sell_power_watts: INVERTER_NAMEPLATE_AC_WATTS,
    min_sell_power_watts: PLANNER_KNOB_BOUNDS.min_sell_power_watts.defaultValue,
    inverter_max_ac_output_watts: INVERTER_NAMEPLATE_AC_WATTS,
    max_buy_power_watts: INVERTER_NAMEPLATE_AC_WATTS,
    planner_soc_floor_percent: 10,
    planner_soc_floor_sunny_percent: 5,
    emergency_soc_floor_percent: 3,
    extra_reserve_kwh: 0,
    min_sell_spot_sek_per_kwh: 0.08,
    min_gain_sek_per_slot: 0.05,
    min_buy_saving_sek_per_kwh: 0.25,
    allow_arbitrage_buying: true,
    // Ships off: the owner switches it on from the config page
    terminal_value_mode: "off",
    terminal_value_scale: PLANNER_KNOB_BOUNDS.terminal_value_scale.defaultValue,
    terminal_value_trailing_days: PLANNER_KNOB_BOUNDS.terminal_value_trailing_days.defaultValue,
    terminal_value_min_saving_sek_per_kwh: PLANNER_KNOB_BOUNDS.terminal_value_min_saving_sek_per_kwh.defaultValue,
    terminal_value_months: DEFAULT_TERMINAL_VALUE_MONTHS,
    terminal_value_forecast_max_deviation_sek:
      PLANNER_KNOB_BOUNDS.terminal_value_forecast_max_deviation_sek.defaultValue,
    terminal_value_forecast_max_age_hours: PLANNER_KNOB_BOUNDS.terminal_value_forecast_max_age_hours.defaultValue,
    terminal_value_forecast_wait_seconds: PLANNER_KNOB_BOUNDS.terminal_value_forecast_wait_seconds.defaultValue,
    terminal_value_solar_scale: PLANNER_KNOB_BOUNDS.terminal_value_solar_scale.defaultValue,
    terminal_value_solar_lookahead_hours: PLANNER_KNOB_BOUNDS.terminal_value_solar_lookahead_hours.defaultValue,
    terminal_value_solar_forecast_max_age_hours:
      PLANNER_KNOB_BOUNDS.terminal_value_solar_forecast_max_age_hours.defaultValue,
    terminal_value_solar_months: DEFAULT_TERMINAL_VALUE_SOLAR_MONTHS,
    // Only read while grid_off.auto_enabled is on (which ships off)
    grid_off_saving_watts: PLANNER_KNOB_BOUNDS.grid_off_saving_watts.defaultValue,
    grid_off_import_watts: PLANNER_KNOB_BOUNDS.grid_off_import_watts.defaultValue,
    // Ships off: switched on by hand on the live system, with hold_overhead_watts at the measured 170 W
    hold_enabled: false,
    hold_power_watts: PLANNER_KNOB_BOUNDS.hold_power_watts.defaultValue,
    hold_overhead_watts: PLANNER_KNOB_BOUNDS.hold_overhead_watts.defaultValue,
    hold_net_dc_in_watts: PLANNER_KNOB_BOUNDS.hold_net_dc_in_watts.defaultValue,
    hold_margin_sek_per_kwh: PLANNER_KNOB_BOUNDS.hold_margin_sek_per_kwh.defaultValue,
    hold_min_window_minutes: PLANNER_KNOB_BOUNDS.hold_min_window_minutes.defaultValue,
    hold_bridge_minutes: PLANNER_KNOB_BOUNDS.hold_bridge_minutes.defaultValue,
    hold_grid_margin_amps: PLANNER_KNOB_BOUNDS.hold_grid_margin_amps.defaultValue,
    hold_reentry_minutes: PLANNER_KNOB_BOUNDS.hold_reentry_minutes.defaultValue,
    hold_reentry_hysteresis_amps: PLANNER_KNOB_BOUNDS.hold_reentry_hysteresis_amps.defaultValue,
    hold_min_battery_temp_celsius: PLANNER_KNOB_BOUNDS.hold_min_battery_temp_celsius.defaultValue,
    sell_ramp_minutes: 10,
    min_window_minutes: 15,
    fragmentation_tolerance_sek_per_window: PLANNER_KNOB_BOUNDS.fragmentation_tolerance_sek_per_window.defaultValue,
    charge_efficiency: 0.95,
    discharge_efficiency: 0.93,
    // E.ON 2026: elöverföring 0.734 + energiskatt 0.36 + rörliga kostnader ~0.052 + fast påslag 0.04
    buy_surcharges_sek_per_kwh: 1.186,
    vat_multiplier: 1.25,
    // spotpris påslag 0.02 + nätnytta 0.072
    sell_bonus_sek_per_kwh: 0.092,
    constraint_tail_hours: 18,
    // One tick per price slot; a healthy tick is cheap (forecasts/prices are cached, only the
    // breach projection runs) and a breach gets caught one slot sooner
    guard_interval_minutes: 15,
    opportunistic_replan_interval_minutes: 60,
    running_buy_replan_interval_minutes: PLANNER_KNOB_BOUNDS.running_buy_replan_interval_minutes.defaultValue,
    observed_charge_limit_hours: PLANNER_KNOB_BOUNDS.observed_charge_limit_hours.defaultValue,
    opportunistic_replan_min_gain_sek: 5,
    replan_retry_minutes: 15,
    fallback_house_load_watts: 550,
    // Owner-measured geometry (2026-10). The data agree: free fits land at 30–40° / 180° for string 1
    // and 40–45° / 290–310° for string 2 (see the solar model PR for the backtest).
    solar_model: {
      string1: {
        tilt_degrees: 36,
        azimuth_degrees: 180,
        nameplate_kwp: 11.25,
        max_current_amps: 23,
        typical_mpp_volts: 460,
      },
      string2: {
        tilt_degrees: 45,
        azimuth_degrees: 300,
        nameplate_kwp: 6.16,
        max_current_amps: 23,
        typical_mpp_volts: 580,
      },
      // Found in the data (MPPT1 current doubled, MPPT2 voltage 480 → 590 V) and confirmed by the owner
      rewired_at: "2024-06-16T00:00:00Z",
      history_start: "2024-04-01",
      refit_every_days: 30,
      mask_half_life_days: 365,
      mask_irradiance_source: "satellite",
      snow_nowcast: true,
    },
  },
  // Ships on: an accuracy correction of the grid readings, calibrated against the meter (2026-11-03).
  // All zero = the meter is assumed to see exactly the reading, as before.
  meter_calibration: { ...DEFAULT_METER_CALIBRATION, apply_to_planner: DEFAULT_APPLY_TO_PLANNER },
  grid_off: DEFAULT_GRID_OFF_SETTINGS,
  // Ships on: today's live profile in 050 (a DM change resets it), nothing managed in 151
  inverter_energy_distribution: DEFAULT_INVERTER_ENERGY_DISTRIBUTION,
  usb_parameter_setting: {
    ...DEFAULT_SETTER_CHANGE_THROTTLE_SETTINGS,
    poll_values_interval_seconds: 60 * 5,
  },
  scheduled_power_selling: {
    schedule: {
      "2024-08-25T22:00:00+02:00": { "end_time": "2024-08-25T22:02:00+02:00", power_watts: 1500 },
    },
    only_sell_above_soc: 13,
    start_selling_again_above_soc: 25,
    only_sell_above_voltage: 49.8,
    start_selling_again_above_voltage: 52.2,
    // 3 °C short of the 100 °C fault-57 latch (the threshold the old inverter-temperature P1 used)
    only_sell_below_inverter_temp_celsius: 97,
    start_selling_again_below_inverter_temp_celsius: 90,
  },
  scheduled_power_buying: {
    schedule: {
      "2024-08-25T22:00:00+02:00": { "end_time": "2024-08-25T22:02:00+02:00", charging_power: 9000 },
    },
    only_buy_below_soc: 40,
    start_buying_again_below_soc: 15,
    max_grid_input_amperage: 21,
  },
  elpatron_switching: {
    enabled: false,
    min_solar_input: 6000,
    heating_pi_ip: "192.168.1.100",
    element_watts: 6200,
    tank_wh_per_degree: 480,
    tank_cooling_degrees_per_hour: 1,
    tank_max_temperature: 50,
  },
  soc_calculations: {
    battery_empty_at: 46,
    table: "soc_values",
    // Validated offline on 3 months of hall-sensor-2 data (Phase 0). drain_a is seasonal (~0.7 A in
    // spring, ~2.8 A in summer) which is why it is tracked online rather than hard-coded.
    ah_ledger: {
      capacity_ah: 1240,
      drain_a: 2.8,
      v_discharge: 51.63,
      v_charge: 53.79,
      drain_ema_tau_days: 7,
      soft_empty: {
        voltage: 49,
        max_abs_amps: 30,
        soc_percent: 0.4,
      },
    },
  },
  current_measuring: {
    table: "current_values",
    rate_constant: 0,
    enabled: true,
    average_over_time_ms: 1000,
    millivolts_per_ampere: 2.5,
    zero_current_millivolts: 2500,
    zero_current_millivolts2: 2500,
    millivolts_per_ampere2: 2.5,
  },
  float_charging_voltage: 53.5,
  full_battery_voltage: 58.4,
  start_bulk_charge_voltage: 46,
  start_bulk_charge_after_wh_discharged: 1500,
  mqtt_host: "192.168.0.3",
  stop_charging_below_current: 10,
  thermometers: {},
  temperature_saving: {
    database: "mppsolar",
    table: "battery_temperatures",
    ...DEFAULT_THERMOMETER_SWEEP_SETTINGS,
  },
  feed_from_battery_when_no_solar: {
    feed_amount_watts: 290,
    feed_below_available_power: 290,
    max_feed_in_power_when_feeding_from_solar: 15000,
    add_to_feed_below_when_currently_feeding: 200,
    disable_below_battery_voltage: 45,
    should_feed_debounce_time: 60_000,
    allow_switching_to_solar_feeding_during_charging_x_volts_below_full: 1.4,
    force_let_through_to_grid_over_pv_voltage1: 545,
    force_let_through_to_grid_over_pv_voltage2: 670,
    increment_with_on_peak: 1000,
    peak_increment_duration: 90,
    peak_min_change: 1000,
  },
};

/**
 * Top-level keys merge shallowly, but alerting, automatic_trading (and its solar_model),
 * elpatron_switching, meter_calibration, grid_off, inverter_energy_distribution (and its two profiles),
 * scheduled_power_selling, usb_parameter_setting, temperature_saving and soc_calculations merge one level
 * deeper: knobs get added over time, and a config.json written
 * before a knob existed must still pick up its default (the planner, the elpatron load model and the
 * SOC ledger do raw arithmetic on these — a missing knob would silently NaN every projection; a
 * missing alerting threshold would silently never alert; a missing inverter-temperature limit would
 * silently never stop selling; a missing temperature_saving.thermometer_* setting would warn and fall
 * back on every boot).
 * soc_calculations.ah_ledger (and its soft_empty) is the newest such section, so a config
 * predating it still boots with the validated defaults. Orphaned keys from the deleted Wh fitter
 * (the fitter's persisted capacity/parasitic state and its search-range knobs) are harmless — the
 * spreads copy unknown keys straight through and nothing reads them.
 * alerting.inverter_temp_p1_celsius is the exception: it reads like the live overheat threshold, and
 * the config page would render it as an editable do-nothing field. It became
 * scheduled_power_selling.only_sell_below_inverter_temp_celsius, so it seeds that once (a site that
 * tuned it keeps its value) and is dropped. It leaves the disk at the first boot: the config writer
 * sees the merged config differ from the file text and rewrites it ~300 ms in, keeping the old file
 * as config_pre_*.backup.json.
 * usb_parameter_setting.min_seconds_between_commands and quiet_gap_after_write_ms are dropped the same
 * way (withoutRetiredUsbParameterSettingKeys).
 */
export function mergeWithDefaults(partial: Partial<Config>): Config {
  const { inverter_temp_p1_celsius: retiredInverterTempP1, ...alerting }: AlertingConfig & RetiredAlertingKeys = {
    ...default_config.alerting,
    ...partial.alerting,
  };
  return {
    ...default_config,
    ...partial,
    alerting,
    automatic_trading: mergeAutomaticTrading(partial.automatic_trading),
    elpatron_switching: { ...default_config.elpatron_switching, ...partial.elpatron_switching },
    meter_calibration: { ...default_config.meter_calibration, ...partial.meter_calibration },
    grid_off: { ...default_config.grid_off, ...partial.grid_off },
    inverter_energy_distribution: {
      ...default_config.inverter_energy_distribution,
      ...partial.inverter_energy_distribution,
      normal_hybrid: {
        ...default_config.inverter_energy_distribution.normal_hybrid,
        ...partial.inverter_energy_distribution?.normal_hybrid,
      },
      off_grid_iii: {
        ...default_config.inverter_energy_distribution.off_grid_iii,
        ...partial.inverter_energy_distribution?.off_grid_iii,
      },
    },
    // A stored schedule (even an empty one) replaces the default's sample entry wholesale, as before
    scheduled_power_selling: {
      ...default_config.scheduled_power_selling,
      ...(typeof retiredInverterTempP1 === "number"
        ? { only_sell_below_inverter_temp_celsius: retiredInverterTempP1 }
        : {}),
      ...partial.scheduled_power_selling,
    },
    usb_parameter_setting: withoutRetiredUsbParameterSettingKeys({
      ...default_config.usb_parameter_setting,
      ...partial.usb_parameter_setting,
    }),
    temperature_saving: { ...default_config.temperature_saving, ...partial.temperature_saving },
    soc_calculations: {
      ...default_config.soc_calculations,
      ...partial.soc_calculations,
      ah_ledger: {
        ...default_config.soc_calculations.ah_ledger,
        ...partial.soc_calculations?.ah_ledger,
        soft_empty: {
          ...default_config.soc_calculations.ah_ledger.soft_empty,
          ...partial.soc_calculations?.ah_ledger?.soft_empty,
        },
      },
    },
  };
}

/** Keys older config.json files may still carry that mergeWithDefaults migrates away */
type RetiredAlertingKeys = { inverter_temp_p1_celsius?: unknown };

/** usb_parameter_setting keys older config.json files may still carry (the live pi has both) */
type RetiredUsbParameterSettingKeys = { min_seconds_between_commands?: unknown; quiet_gap_after_write_ms?: unknown };

/**
 * Dropped so the config page can't show a do-nothing field; they leave the disk at the next config write.
 * - min_seconds_between_commands spaced every command of the retired mpp-solar queue (the live pi had 40).
 *   The native engine (#48) never read it, and min_seconds_between_setting_changes isn't the same knob:
 *   it spaces only analog target changes per setter.
 * - quiet_gap_after_write_ms was the post-write radio silence, gone since #52: every write is confirmed
 *   with polling running.
 */
function withoutRetiredUsbParameterSettingKeys(
  merged: Config["usb_parameter_setting"] & RetiredUsbParameterSettingKeys
): Config["usb_parameter_setting"] {
  const {
    min_seconds_between_commands: retiredCommandSpacing,
    quiet_gap_after_write_ms: retiredQuietGap,
    ...usbParameterSetting
  } = merged;
  return usbParameterSetting;
}

/**
 * solar_model and its per-string specs are nested one more level, so they merge deeper too. Keys
 * from the deleted linear model (watts_per_direct_radiation, fit_r2, …) still sit in older config
 * files; the spread passes them through untouched and nothing reads them.
 */
function mergeAutomaticTrading(partial: Partial<AutomaticTradingConfig> | undefined): AutomaticTradingConfig {
  const defaults = default_config.automatic_trading;
  const partialSolarModel: Partial<SolarModelConfig> = partial?.solar_model ?? {};
  return {
    ...defaults,
    ...partial,
    solar_model: {
      ...defaults.solar_model,
      ...partialSolarModel,
      string1: { ...defaults.solar_model.string1, ...partialSolarModel.string1 },
      string2: { ...defaults.solar_model.string2, ...partialSolarModel.string2 },
    },
  };
}

export async function get_config_object(owner: Owner) {
  logLog("Getting config object");
  let config_writing_debounce: ReturnType<typeof setTimeout> | undefined;
  let current_config_file_value: string | undefined;

  const config_file_name = path.dirname(process.argv[1]) + "/../config.json";
  logLog("Using", config_file_name, "as config file");

  let existing_config: Partial<Config> = {};
  if (!(await fs_promises.access(config_file_name, 0 /* 0 is F_OK */).catch(() => true))) {
    try {
      existing_config = JSON.parse(
        (current_config_file_value = await fs_promises.readFile(config_file_name, { encoding: "utf-8" }))
      );
    } catch (e) {
      logLog("Error parsing config file", e, "ignoring it");
      existing_config = {};
    }
  }
  const initial_config = mergeWithDefaults(existing_config);
  const config_signal = createSignal<Config>(initial_config);
  const [get_config, set_actual_config] = config_signal;

  runWithOwner(owner, () =>
    createEffect(() => {
      // We could use records and tuples here in the future
      const new_config = JSON.stringify(get_config(), null, 2);
      if (current_config_file_value !== new_config) {
        clearTimeout(config_writing_debounce);
        setTimeout(async () => {
          try {
            const backup_file_name = `${path.dirname(process.argv[1])}/../config_pre_${new Date().toISOString()}.backup.json`;
            await Promise.all([
              current_config_file_value &&
                fs_promises.writeFile(backup_file_name, current_config_file_value, { encoding: "utf-8" }),
              fs_promises.writeFile(config_file_name, new_config, { encoding: "utf-8" }),
            ]);
            current_config_file_value = new_config;
          } catch (e) {
            errorLog("Error writing config", e);
          }
        }, 300);
      }
    })
  );

  return [
    get_config,
    (new_value_or_setter: Config | ((prev: Config) => Config)) => {
      const set = (new_value: Config) => {
        // So that users can't accidentally delete keys
        // Use batch so that if two values update we don't run effects for both updates
        batch(() => set_actual_config(mergeWithDefaults(new_value)));
      };
      if (typeof new_value_or_setter === "function") {
        set(new_value_or_setter(untrack(get_config)));
      } else {
        set(new_value_or_setter);
      }
    },
  ] as Signal<Config>;
}
