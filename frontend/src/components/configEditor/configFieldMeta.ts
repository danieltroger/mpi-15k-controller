import type { Config } from "../../../../backend/src/config/config.types";
import {
  THERMOMETER_SWEEP_SETTING_BOUNDS,
  type ThermometerSweepSettingName,
} from "../../../../backend/src/temperatureMeasuring/thermometerSweepSettings";
import {
  SETTER_CHANGE_THROTTLE_BOUNDS,
  type SetterChangeThrottleSettingName,
} from "../../../../backend/src/inverterComms/setterChangeThrottle";
import {
  type BoundedPlannerKnobName,
  PLANNER_KNOB_BOUNDS,
} from "../../../../backend/src/autoTrading/plannerKnobBounds";
import {
  DEFAULT_TERMINAL_VALUE_MONTHS,
  DEFAULT_TERMINAL_VALUE_SOLAR_MONTHS,
} from "../../../../backend/src/autoTrading/terminalValue";
import {
  METER_CALIBRATION_BOUNDS,
  type MeterCalibrationSettingName,
} from "../../../../backend/src/grid/meterCalibrationBounds";
import { GRID_OFF_SETTING_BOUNDS, type GridOffSettingName } from "../../../../backend/src/gridOff/gridOffSettings";
import {
  ENERGY_DISTRIBUTION_SETTING_BOUNDS,
  type EnergyDistributionSettingName,
} from "../../../../backend/src/energyDistribution/energyDistributionSettings";
import {
  ENERGY_DISTRIBUTION_FIELD_LABELS,
  ENERGY_DISTRIBUTION_FIELDS,
  SOLAR_ENERGY_DISTRIBUTION_PRIORITIES,
} from "../../../../backend/src/energyDistribution/energyDistributionProfile";
import {
  CHANGE_TRIGGERED_RETRIES_PER_EPISODE,
  ENFORCEMENT_FALLBACK_RETRY_MS,
} from "../../../../backend/src/energyDistribution/energyDistributionEnforcementDecisions";
import { IDENTICAL_SETTER_MIN_INTERVAL_MS } from "../../../../backend/src/inverterComms/schedulerTiming";
import type {
  EnergyDistributionField,
  EnergyDistributionProfileName,
} from "../../../../backend/src/energyDistribution/energyDistribution.types";

/**
 * Human explanations for every config value, grouped into page sections. The renderer walks this
 * table for order/labels/help, but coverage is guaranteed structurally: any config leaf that is
 * missing here still renders (with an auto-generated label) under "Other" — so a newly added
 * backend knob can never be invisible, just unexplained until someone writes its entry.
 */
export type ConfigFieldMeta = {
  /** Path from the Config root */
  path: readonly string[];
  label: string;
  help: string;
  unit?: string;
  /** Renders a select instead of a free input */
  options?: readonly { value: string; label: string }[];
  /** Starts a new visual group with this heading before the field */
  heading?: string;
  /** Shown but not editable (machine-written; the two ledger fields are also backend-rejected) */
  readonly?: boolean;
  /** Masked until focused (credentials) */
  secret?: boolean;
  /** Number input hints */
  min?: number;
  max?: number;
  step?: number;
  /** Marks this path as a keyed Record rendered by the map editor */
  map?: ConfigMapMeta;
};

export type ConfigMapColumn = {
  key: string;
  label: string;
  kind: "datetime" | "number" | "text";
  unit?: string;
};

export type ConfigMapMeta = {
  keyLabel: string;
  keyKind: "datetime" | "text";
  addLabel: string;
  /** Asked via prompt() for text-keyed maps */
  addPrompt?: string;
  /** Columns of the entry object; empty list = the entry value is itself a string */
  columns: readonly ConfigMapColumn[];
  /** Label for the single value column when `columns` is empty */
  valueLabel?: string;
  /** Fresh entry value for an added row */
  newEntryValue: (config: Config) => unknown;
};

export type ConfigSectionMeta = {
  id: string;
  title: string;
  description: string;
  /** Top-level Config keys this section renders (loose scalars can share one section) */
  rootKeys: readonly string[];
  /** Family-facing sections start open; plumbing starts collapsed */
  startOpen?: boolean;
  fields: readonly ConfigFieldMeta[];
};

/** Top-level keys deliberately not rendered anywhere (with the reason shown to the user). */
// Currently empty — the ShineMonitor auth blob this existed for died with the cloud dependency.
// Kept for the next machine-owned blob that should stay off the page (with its reason shown).
export const HIDDEN_TOP_LEVEL_KEYS: Record<string, string> = {};

const f = (
  path: readonly string[],
  label: string,
  help: string,
  extra?: Partial<ConfigFieldMeta>
): ConfigFieldMeta => ({
  path,
  label,
  help,
  ...extra,
});

/** Number-input hints for a thermometer sweep setting: the bounds the backend clamps to */
function sweepSettingInput(settingName: ThermometerSweepSettingName): Partial<ConfigFieldMeta> {
  const { min, max, unit } = THERMOMETER_SWEEP_SETTING_BOUNDS[settingName];
  return { unit, min, max, step: 1 };
}

function describeSweepSettingBounds(settingName: ThermometerSweepSettingName): string {
  const { min, max, unit, defaultValue } = THERMOMETER_SWEEP_SETTING_BOUNDS[settingName];
  return `${min}–${max} ${unit}, default ${defaultValue}.`;
}

/** Number-input hints for a write-throttle setting: the bounds the backend clamps to */
function throttleSettingInput(settingName: SetterChangeThrottleSettingName): Partial<ConfigFieldMeta> {
  const { min, max, unit } = SETTER_CHANGE_THROTTLE_BOUNDS[settingName];
  return { unit, min, max, step: 1 };
}

function describeThrottleSettingBounds(settingName: SetterChangeThrottleSettingName): string {
  const { min, max, unit, defaultValue } = SETTER_CHANGE_THROTTLE_BOUNDS[settingName];
  return `${min}–${max} ${unit}, default ${defaultValue}.`;
}
function plannerKnobInput(knobName: BoundedPlannerKnobName): Partial<ConfigFieldMeta> {
  const { min, max, unit, step } = PLANNER_KNOB_BOUNDS[knobName];
  return { unit, min, max, step };
}
function describePlannerKnobBounds(knobName: BoundedPlannerKnobName): string {
  const { min, max, unit, defaultValue } = PLANNER_KNOB_BOUNDS[knobName];
  return `${min}–${max} ${unit}, default ${defaultValue}; a value outside is clamped with a warning.`;
}

/** Number-input hints for a meter calibration setting: the bounds the backend clamps to */
function meterCalibrationInput(settingName: MeterCalibrationSettingName): Partial<ConfigFieldMeta> {
  const { min, max, unit, step } = METER_CALIBRATION_BOUNDS[settingName];
  return { unit, min, max, step };
}
function describeMeterCalibrationBounds(settingName: MeterCalibrationSettingName): string {
  const { min, max, unit, defaultValue } = METER_CALIBRATION_BOUNDS[settingName];
  return `${min}–${max} ${unit}, default ${defaultValue}; a value outside is clamped with a warning.`;
}

/** Number-input hints for a grid-off knob: the bounds the backend clamps to */
function gridOffSettingInput(settingName: GridOffSettingName): Partial<ConfigFieldMeta> {
  const { min, max, unit } = GRID_OFF_SETTING_BOUNDS[settingName];
  return { unit, min, max, step: 1 };
}
function describeGridOffSettingBounds(settingName: GridOffSettingName): string {
  const { min, max, unit, defaultValue } = GRID_OFF_SETTING_BOUNDS[settingName];
  return `${min}–${max} ${unit}, default ${defaultValue}; a value outside is clamped with a warning.`;
}

function describeEnergyDistributionSettingBounds(settingName: EnergyDistributionSettingName): string {
  const { min, max, unit, defaultValue } = ENERGY_DISTRIBUTION_SETTING_BOUNDS[settingName];
  return `${min}–${max} ${unit}, default ${defaultValue}; a value outside is clamped with a warning.`;
}

const UNMANAGED_OPTION = { value: "unmanaged", label: "Unmanaged (left to the inverter)" };

/** What each enforced HECS field does, for its help on the config page */
const ENERGY_DISTRIBUTION_FIELD_HELP: Readonly<Record<EnergyDistributionField, string>> = {
  solar_energy_distribution_priority:
    "Where PV power goes first (SEP). Load-Battery-Grid is what the inverter ran on before November 2026. On this firmware writing SEP also resets AC charge on, feed to the utility off and battery feed to the grid without PV off (seen live on 2026-11-05): the next readback shows that, feed to the utility is written back from here, and buying and feeding put their own fields back.",
  battery_discharge_to_loads_when_solar_input_normal:
    "Whether the battery may supply the house while PV produces (EDD). Off, the house draws from the grid instead, and the firmware refuses the night feed's battery feed to the grid (EDF1) until it's on again.",
  battery_discharge_to_loads_when_solar_input_loss:
    "Whether the battery may supply the house while PV is down, i.e. at night (EDE). Off, the house runs from the grid at night.",
  solar_charge_battery: "Whether PV may charge the battery (EDA).",
  feed_power_to_utility:
    "Whether the inverter may feed the grid at all (EDC); off, neither PV surplus nor the night feed nor a sell reaches the grid.",
};

function energyDistributionField(
  profileName: EnergyDistributionProfileName,
  field: EnergyDistributionField,
  extra: Partial<ConfigFieldMeta> = {}
): ConfigFieldMeta {
  const values =
    field === "solar_energy_distribution_priority"
      ? SOLAR_ENERGY_DISTRIBUTION_PRIORITIES.map(priority => ({ value: priority, label: priority }))
      : [
          { value: "enabled", label: "Enabled" },
          { value: "disabled", label: "Disabled" },
        ];
  return f(
    ["inverter_energy_distribution", profileName, field],
    ENERGY_DISTRIBUTION_FIELD_LABELS[field],
    `${ENERGY_DISTRIBUTION_FIELD_HELP[field]} Unmanaged leaves it to the inverter. Applies live: a change is written as soon as it's saved.`,
    { options: [...values, UNMANAGED_OPTION], ...extra }
  );
}

function hourAfterNextFullHourIso(): string {
  const start = new Date();
  start.setMinutes(120, 0, 0);
  return start.toISOString();
}

export const CONFIG_SECTIONS: readonly ConfigSectionMeta[] = [
  {
    id: "water-heater",
    title: "Water heater",
    description:
      "The boiler element in the tank. The Water heater card on the dashboard is the everyday on/off — these are the knobs behind it.",
    rootKeys: ["elpatron_switching"],
    startOpen: true,
    fields: [
      f(
        ["elpatron_switching", "mode"],
        "Mode",
        "Off keeps the element off, Always on lets the tank thermostat cap it, On solar power heats only when the sun covers it.",
        {
          options: [
            { value: "off", label: "Off" },
            { value: "always_on", label: "Always on" },
            { value: "solar", label: "On solar power" },
          ],
        }
      ),
      f(
        ["elpatron_switching", "min_solar_input"],
        "Solar power needed",
        "The element may switch on when solar production exceeds this (and nothing is being imported from the grid).",
        { unit: "W", min: 0, step: 100 }
      ),
      f(
        ["elpatron_switching", "tank_max_temperature"],
        "Tank thermostat cutoff",
        "Where the tank's own thermostat cuts the element — kept low since the boiler room gets warm.",
        { unit: "°C" }
      ),
      f(
        ["elpatron_switching", "element_watts"],
        "Element power draw",
        "Measured draw when on: about 2 kW per phase × 3 (July 2026). Used to predict heating cost and duration.",
        { unit: "W" }
      ),
      f(
        ["elpatron_switching", "tank_wh_per_degree"],
        "Tank heat capacity",
        "Energy that raises the tank sensor one degree — calibrated from a July 2026 burn (6.2 kW for 42 min lifted it 9.1 °C).",
        { unit: "Wh/°C" }
      ),
      f(
        ["elpatron_switching", "tank_cooling_degrees_per_hour"],
        "Tank cooling rate",
        "How fast the tank cools with the element off (standing loss).",
        { unit: "°C/h" }
      ),
      f(
        ["elpatron_switching", "heating_pi_ip"],
        "Heating-pi address",
        "IP of the Raspberry Pi that physically switches the element relay."
      ),
      f(
        ["elpatron_switching", "enabled"],
        "Solar gating (legacy switch)",
        "Older on/off flag kept in sync with Mode — Mode wins whenever it is set. Leave this alone."
      ),
    ],
  },
  {
    id: "trading",
    title: "Automatic trading",
    description:
      "The planner that sells battery power at expensive hours and buys at cheap ones. It runs daily when day-ahead prices publish and writes windows into the schedules below.",
    rootKeys: ["automatic_trading"],
    startOpen: true,
    fields: [
      f(
        ["automatic_trading", "enabled"],
        "Automatic trading",
        "Master switch. When on, the planner writes tomorrow's sell/buy windows every day; when off it plans nothing."
      ),
      f(
        ["automatic_trading", "plan_at_local_time"],
        "Daily planning time",
        "When the daily plan runs (HH:MM, Swedish time). Day-ahead prices publish around 13:00."
      ),
      f(
        ["automatic_trading", "price_area"],
        "Price area",
        "Spot price area (elprisetjustnu.se) — SE3 is middle Sweden."
      ),
      f(
        ["automatic_trading", "latitude"],
        "Latitude",
        "Where the panels are — drives the solar forecast (open-meteo).",
        { heading: "Solar forecast location" }
      ),
      f(
        ["automatic_trading", "longitude"],
        "Longitude",
        "Where the panels are — drives the solar forecast (open-meteo)."
      ),
      f(["automatic_trading", "max_sell_power_watts"], "Sell power", "Power written into planner sell windows.", {
        unit: "W",
        heading: "Power limits",
      }),
      f(
        ["automatic_trading", "min_sell_power_watts"],
        "Minimum reduced sell power",
        `When selling a quarter at full power would take the battery below the reserve, the planner sells that quarter at the most power that still fits, so the last bit of the day's sellable energy goes into the best remaining quarter. This is the least power it writes into any reduced-power sell window. Lower lets smaller leftovers be sold, but a window that small moves little energy (1.5 kW for 15 min is ~0.4 kWh) for a setpoint change and a ramp. Higher leaves more leftovers unsold or puts them into a cheaper slot that happens to be short enough (the current, partly gone quarter). At or above the sell power above, reduced-power windows are off. Applies from the next plan run. ${describePlannerKnobBounds("min_sell_power_watts")}`,
        plannerKnobInput("min_sell_power_watts")
      ),
      f(
        ["automatic_trading", "max_buy_power_watts"],
        "Buy charging power",
        "Charging power written into planner buy windows (mostly used to avert unavoidable imports).",
        { unit: "W" }
      ),
      f(
        ["automatic_trading", "inverter_max_ac_output_watts"],
        "Inverter AC ceiling",
        "Everything the inverter can put out at once — house and export share it, house first. 15 kW nameplate.",
        { unit: "W" }
      ),
      f(
        ["automatic_trading", "planner_soc_floor_percent"],
        "Planner floor",
        "Plans never let projected battery charge dip below this — the overnight safety margin. Also on the Trading page.",
        { unit: "% SOC", min: 0, max: 100, heading: "Battery floors & reserve" }
      ),
      f(
        ["automatic_trading", "planner_soc_floor_sunny_percent"],
        "Sunny floor",
        "Relaxed floor while forecast sun covers the house — a miss then costs minutes of import, not a stranded night.",
        { unit: "% SOC", min: 0, max: 100 }
      ),
      f(
        ["automatic_trading", "emergency_soc_floor_percent"],
        "Emergency floor",
        "Below this the battery is effectively empty and the house pulls from the grid; the planner prices those imports.",
        { unit: "% SOC", min: 0, max: 100 }
      ),
      f(
        ["automatic_trading", "extra_reserve_kwh"],
        "Extra reserve",
        "Energy kept on top of the floors when planning, e.g. for charging the car tonight.",
        { unit: "kWh", min: 0 }
      ),
      f(
        ["automatic_trading", "min_sell_spot_sek_per_kwh"],
        "Minimum sell price",
        "Don't bother selling below this spot price.",
        { unit: "SEK/kWh", heading: "Economics" }
      ),
      f(
        ["automatic_trading", "min_gain_sek_per_slot"],
        "Minimum gain per slot",
        "A 15-minute slot must be worth at least this to be scheduled.",
        { unit: "SEK" }
      ),
      f(
        ["automatic_trading", "min_buy_saving_sek_per_kwh"],
        "Minimum buy saving",
        "Buying must beat the alternative by this much per kWh — the margin also covers battery wear. Applies to buys that avert an import and to arbitrage; stocking up for the end-of-plan energy value below has its own margin.",
        { unit: "SEK/kWh" }
      ),
      f(
        ["automatic_trading", "allow_arbitrage_buying"],
        "Arbitrage buying",
        "Allow buying cheap purely to re-sell at a later peak, when the spread beats fees, losses and the margin above. With the end-of-plan energy value on, it also lets a later peak sell what the plan's buy blocks bring in; off, bought energy is only kept or used by the house."
      ),
      f(
        ["automatic_trading", "terminal_value_mode"],
        "End-of-plan energy value",
        "Off: whatever is left in the battery when a plan's horizon ends (the ~35 hours of published prices plus the reserve tail) is worth nothing to the planner. It then never stocks up on a cheap day unless it sees an import coming within the horizon, and it sells down to the floor right before an expensive spell it can't see yet. Trailing mean: that energy is worth the import it saves later, at the recent average spot price. The planner then keeps energy rather than sell it for less, buys in contiguous blocks (still selling a peak worth more than the energy), and prices the reserve tail at the expected spot when that is above the last priced day's median. Backtested over four winters (2022–2026, this house's real load, solar and prices) at the defaults: 200–340 SEK saved per winter (170–240 planned on the live consumption forecast), and positive in every winter and in autumn 2026. Price outlook: the same, but the expected spot is the SE3 outlook's predicted mean spot of the 2nd–4th day after the day-ahead prices, from the open-meteo wind and temperature forecast, held near the trailing mean (limit below). On its out-of-sample winter 2025/26 and autumn 2026 it saved another 37 and 16 SEK over the trailing mean on the real load (19 and 6 on the live consumption forecast), by cycling the battery more: 60–160 kWh more discharge that winter, so at a battery wear cost of ~0.1 SEK per kWh most of the gain on the live forecast is gone. Wherever the outlook can't be had (another price area, April–September issue days, a fetch failing or too slow, a day of price history missing), the plan uses the trailing mean and says why in its notes. The revenue figures stay cash; the plan reports the value of the energy left at its end separately. Applies from the next plan run.",
        {
          heading: "End-of-plan energy value",
          options: [
            { value: "off", label: "Off — worth nothing" },
            { value: "trailing", label: "Trailing mean spot price" },
            { value: "forecast", label: "Price outlook (SE3 weather forecast)" },
          ],
        }
      ),
      f(
        ["automatic_trading", "terminal_value_scale"],
        "Value scale (k)",
        `The share of the avoided import that energy left at the end of a plan is credited at: k × discharge efficiency × (expected spot + buy surcharges) × VAT per kWh. The planner then only sells where spot plus sell extras beats k × (expected spot + buy surcharges) × VAT. Higher keeps more in the battery and stocks up more readily; 1.0 assumes every kept kWh replaces a full-price import and lost money in one backtested winter, and above ~1.13 the planner would pay more to stock a kWh than the import it avoids. Lower behaves more like the value off (0 = worth nothing). Applies from the next plan run. ${describePlannerKnobBounds("terminal_value_scale")}`,
        plannerKnobInput("terminal_value_scale")
      ),
      f(
        ["automatic_trading", "terminal_value_trailing_days"],
        "Expected price: days averaged",
        `The expected spot after the horizon is the mean daily-mean spot of this many complete days before today. Fewer days follow a price change sooner but chase a single odd day; more lag behind a new price level (at k 0.9, 14 and 30 days each lost money in some backtested winter, 7 never did). Past days are fetched from the price API once and kept in memory. A missing day is retried after the price retry interval; meanwhile the mean of the days at hand is used while at least half of them are, and below that plans run without the value and say so in their notes. Applies from the next plan run. ${describePlannerKnobBounds("terminal_value_trailing_days")}`,
        plannerKnobInput("terminal_value_trailing_days")
      ),
      f(
        ["automatic_trading", "terminal_value_min_saving_sek_per_kwh"],
        "Stocking-up margin",
        `With no import in sight, the planner may still stock up for after the horizon in one contiguous block per plan (where the battery has the most room) if every kWh it buys saves at least this much, counting the energy at its end-of-plan value. Buys that avert a projected import keep the minimum buy saving above, and those already top the battery up as far as that pays. In the four-winter backtest no margin came out ahead of leaving this block out (0.4–1 within ~10 SEK per winter of it, 0.1–0.25 15–90 SEK behind), so at the default it only stocks up on an outsized gap, such as a near-free day after a dear week. Lower stocks up on smaller gaps; above 2 it never does. Applies from the next plan run. ${describePlannerKnobBounds("terminal_value_min_saving_sek_per_kwh")}`,
        plannerKnobInput("terminal_value_min_saving_sek_per_kwh")
      ),
      f(
        ["automatic_trading", "terminal_value_months"],
        "Active months",
        `Comma-separated month numbers (1 = January, Swedish time) the end-of-plan value applies in; outside them the planner behaves as with it off. Only October–March (${DEFAULT_TERMINAL_VALUE_MONTHS}, the default) has been backtested as a live setting. Adding April gained in three of four backtested Aprils but lost in every variant of the latest and sunniest, April 2026, for a reason not yet understood, with the solar refill below on or off. Entries that aren't 1–12 are ignored with a warning; empty = never. Applies from the next plan run.`
      ),
      f(
        ["automatic_trading", "terminal_value_forecast_max_deviation_sek"],
        "Price outlook: max distance from the trailing mean",
        `Price outlook only: how far its expected spot may stray from the trailing mean before it is held at that distance. The outlook works in log prices, so a dear day-ahead price and a big swing in wind or temperature can predict far outside anything recent; this caps what one wild prediction can do to the plan. Out of sample it strayed at most ~1 SEK (99 % within 0.8). In the backtest a limit of 0.75–1 SEK cost nothing (at most 0.1 SEK in a period), while 0.5 cost 13–15 SEK in winter 2025/26 and 0.25 gave up most of the gain. Lower trusts the outlook less (0 = always the trailing mean); higher lets an outlier through. Applies from the next plan run. ${describePlannerKnobBounds("terminal_value_forecast_max_deviation_sek")}`,
        plannerKnobInput("terminal_value_forecast_max_deviation_sek")
      ),
      f(
        ["automatic_trading", "terminal_value_forecast_max_age_hours"],
        "Price outlook: weather forecast max age",
        `Price outlook only: a plan reuses the last weather forecast while it is younger than this and fetches a new one otherwise (one open-meteo call). When that fetch fails, the plan uses the trailing mean until one works, retried after the price retry interval. Lower follows forecast updates sooner at the cost of more fetches on the pi; higher keeps planning on an older forecast through an open-meteo outage (the backtested skill was on forecasts a day old). Applies from the next plan run. ${describePlannerKnobBounds("terminal_value_forecast_max_age_hours")}`,
        plannerKnobInput("terminal_value_forecast_max_age_hours")
      ),
      f(
        ["automatic_trading", "terminal_value_forecast_wait_seconds"],
        "Price outlook: max wait for its inputs",
        `Price outlook only: how long a plan waits for the weather forecast and any missing days of the 30-day price history it needs (up to ~22 after a restart, otherwise none or one). Past this the plan uses the trailing mean and the fetch carries on, so the next plan has it. Lower never holds a plan up for long; higher rides out a slow network or a busy pi before falling back. Applies from the next plan run. ${describePlannerKnobBounds("terminal_value_forecast_wait_seconds")}`,
        plannerKnobInput("terminal_value_forecast_wait_seconds")
      ),
      f(
        ["automatic_trading", "terminal_value_solar_scale"],
        "Solar refill: value taken off",
        `In spring, autumn and on sunny winter days the solar panels refill the battery within a day or two after the plan ends. A kWh kept or bought now then saves no import: it only makes the battery full sooner, and the solar it displaces is exported. The planner walks the battery forward past the plan's end on the solar and house-load forecasts; energy above the level from which the sun fills the battery before the house drains it is worth less, by this share of the gap between the end-of-plan value and what the displaced solar earns exported. 0 (the default) = no reduction, the end-of-plan value exactly as without this; 1 = all of it, down to the export value. Backtested over four winters (October–March, this house's prices, the real solar after the plan standing in for its forecast), 0.5 was the best setting: on the real house load it saved 0–35 SEK per winter, mostly in March, and was never negative with the solar forecast 30 % too low, 30 % too high or a day late. On the consumption forecast the planner actually uses it was only ~+22 SEK over the four winters, and −4.5 SEK in 2025/26 (an October decision: the 14-day median load lags the heating coming on). 0.75 earned less, and 1 lost in some winters: a later plan often sells the top of the battery at a peak before the sun refills it, worth more than the export. Dark days change nothing. It only acts in the active months below. Backtested on the consumption forecast, the price outlook where it existed and the meter calibration, with holds on (they ship off): 0.5 in March alone gained 24–52 SEK over the four winters, but 2024/25 came out −0.8 SEK with the solar forecast right and −3.2 with it 30 % low (+12.5 a day late), which is why it stays at 0. With holds off, March alone lost no winter (17–59 SEK). Either way the gain is small on average and the worst winter within ~3.5 SEK of zero. 0.25 over October–March gained 55–82 SEK; its worst period, autumn 2026 with the solar 30 % low, was +0.003 SEK before battery wear and −0.6 with it. Load and solar before April 2024 replay the same weeks two years later, so the four winters are four years of prices over two real years of load and solar. With the solar forecast older than the max age below (open-meteo down), plans leave the reduction out and the log says so once. Applies from the next plan run. ${describePlannerKnobBounds("terminal_value_solar_scale")}`,
        plannerKnobInput("terminal_value_solar_scale")
      ),
      f(
        ["automatic_trading", "terminal_value_solar_months"],
        "Solar refill: active months",
        `Comma-separated month numbers (1 = January, Swedish time, read when a plan runs, like the end-of-plan value's active months) the solar refill applies in; outside them a plan is exactly the plan without it. A subset of the end-of-plan value's active months: a month listed only here does nothing, as there is no end-of-plan value to take anything off. October is left out on purpose: the walk's house load is the consumption forecast, the median of the last 14 days, which lags the heating coming on in October, so the walk sees solar surplus that isn't there and the planner sells or skips buying energy the house needs days later. In March the same lag errs on the safe side. Backtested on the consumption forecast, the price outlook where it existed and the meter calibration, with holds on, at a value taken off of 0.5 (four winters 2022–2026 and autumn 2026): March alone (${DEFAULT_TERMINAL_VALUE_SOLAR_MONTHS}, the default) gained 24–52 SEK over the four winters with the solar forecast right, a day late or 30 % low. March 2025 came out −0.9 SEK with the forecast right and −3.4 with it 30 % low (+12.3 a day late); the other Marches were positive in every case, and with holds off every March was. November–February changed nothing; October–March gained 62–92 SEK but lost 1.6–6.3 SEK in October 2026 in every case. Load and solar before April 2024 replay the same weeks two years later (March 2023 and 2024 replay 2025's and 2026's), so that is two real Marches of load and solar under four years of prices. Entries that aren't 1–12 are ignored with a warning; empty = never. Only acts with the value taken off above 0. Applies from the next plan run.`
      ),
      f(
        ["automatic_trading", "terminal_value_solar_lookahead_hours"],
        "Solar refill: hours looked ahead",
        `How far past the plan's end (the published prices plus the reserve tail) the solar refill above walks the battery forward. The solar forecast reaches 31–55 hours past it, and the walk stops there whatever this says. Shorter only counts the sun of the next day (24 h earned ~20 % less in the backtest); longer also counts days whose forecast is less sure (72 h was no better than 48). 0 = the solar refill is off. Only acts with the value taken off above 0. Applies from the next plan run. ${describePlannerKnobBounds("terminal_value_solar_lookahead_hours")}`,
        plannerKnobInput("terminal_value_solar_lookahead_hours")
      ),
      f(
        ["automatic_trading", "terminal_value_solar_forecast_max_age_hours"],
        "Solar refill: solar forecast max age",
        `The solar forecast is fetched hourly; when open-meteo is down, plans keep using the last one. Past this age the solar refill above is left out (the end-of-plan value is then as without it) until a fresh forecast arrives, and the log says so once. Lower drops the refill sooner in an outage; higher keeps it on an older forecast (the forecast covers 4 days, so at 48 h half of it is gone). Only acts with the value taken off above 0. Applies from the next plan run. ${describePlannerKnobBounds("terminal_value_solar_forecast_max_age_hours")}`,
        plannerKnobInput("terminal_value_solar_forecast_max_age_hours")
      ),
      f(
        ["automatic_trading", "hold_enabled"],
        "Hold at cheap hours",
        'Plans holds only while the end-of-plan energy value above applies (it\'s what kept energy is worth): in cheap dark quarters no sell or buy uses, the planner writes a buy window at the hold power. The inverter runs the house from the grid and only trickles into the battery, which keeps its energy for dearer hours, and the Trading page lists it as a hold. A re-plan while a hold runs keeps its current quarter and may end it, or hold on, after that. Backtested over four winters on top of the end-of-plan value, the holds as measured against the night drain measured in the same weeks: ~80 SEK per winter, ~120 counting battery wear, positive in every winter (~45 wear-free when the planner overestimates the night drain, as the live one may). An earlier ~180 paired the DC-in of the holds with a night drain measured on a later hall calibration. Run a 30-minute test hold before relying on it (see "Hold: net into the battery"): both figures come from hall sensor 2, whose zero moves 100+ W between seasons. On, every buy window at or below 300 W runs as a hold, a hand-written one too: exempt from "Stop charging above", watched by the hold guard below, its full-pack rest kept out of the inverter-stuck alert. That is how to charge the car from the grid without cycling the battery: add a ~100 W buy window for the charging hours. Off, nothing is planned or treated as a hold: a small buy window is a charge like any other. Planning applies from the next plan run, the runtime part at once.',
        { heading: "Hold (the house on the grid at cheap hours)" }
      ),
      f(
        ["automatic_trading", "hold_power_watts"],
        "Hold charging power",
        `The charging power written into hold windows, sent to the inverter in whole battery amps of at least 1 (50 W is 1 A, 100 W 2 A). Past low-current windows charged ~4 A (~200 W) whatever 1–4 A was asked, and most of it fed the inverter's own draw: what the battery nets is "Hold: net into the battery", which is what the planner counts. Higher brings in more energy at the hold's price, and past 200 W real charge the battery-freezing alert's level. At most 300 W, the size up to which a buy window counts as a hold. If "Buy charging power" is 300 W or less, every buy would be a hold, so the planner plans none and says so. To charge the car from the grid without cycling the battery, add a ~100 W buy window for the charging hours on the Trading page: with Hold on it runs as a hold like the planner's (this setting is only for the planner's own), and the planner plans around it. Applies from the next plan run. ${describePlannerKnobBounds("hold_power_watts")}`,
        plannerKnobInput("hold_power_watts")
      ),
      f(
        ["automatic_trading", "hold_overhead_watts"],
        "Hold: extra grid draw",
        `What the inverter draws from the grid while holding on top of the house and what the battery nets ("Hold: net into the battery"); the planner charges every hold for this much. Measured against the utility meter over four holds in 2025-26 (65 quarters): ~170 W (median 166–177 W per hold). With the charger on, the inverter draws ~40 W more than when it only passes the grid through (~130 W). It's already the meter's figure, so the Grid meter calibration adds nothing on top of it, and it already contains the inverter's own draw, so the planner keeps the Ah ledger's idle draw on the battery during a hold rather than adding it here. Backtest at the default margin, the holds as measured against the night drain of the same weeks: ~80 SEK per winter, ~120 counting battery wear, positive in every winter (~45 wear-free when the planner overestimates the night drain, as the live one may). An earlier ~180 paired the DC-in of the holds with a night drain measured on a later hall calibration. The live holds since 2026-11-05 draw more: ~280 W (246 quarters against E.ON's meter), with the battery losing ~30 W, so set 280 here together with -30 in "Hold: net into the battery". The hold guard adds this draw to its projected breaker current too. Set far below the real draw the planner holds where it doesn't pay. Applies from the next plan run. ${describePlannerKnobBounds("hold_overhead_watts")}`,
        plannerKnobInput("hold_overhead_watts")
      ),
      f(
        ["automatic_trading", "hold_net_dc_in_watts"],
        "Hold: net into the battery",
        `What a hold nets into the battery at its terminals, as hall sensor 2 shows it: the charger's trickle less the inverter's own DC draw. The planner credits the battery this much per held hour and charges the grid for it; negative means the battery still gives a little during a hold. The 2025-26 holds at 1–4 A asked netted ~40 W (minute means −50 to +55 W) though the inverter reported ~4 A, the 6 A ones ~210 W. The live holds since 2026-11-05 lose ~30 W instead (246 quarters: -53 W in November, -18 in December). Before this setting the planner credited the hold power (95 W at 100 W), which made every held hour look ~55 W better than measured. Higher plans more holds. Before switching Hold on, run a 30-minute 100 W test hold on a quiet night, read the hall's net under today's calibration (its zero has moved 100+ W between seasons) and set this from it, with "Hold: extra grid draw" from the same quarters: only their sum is what a hold draws. Applies from the next plan run. ${describePlannerKnobBounds("hold_net_dc_in_watts")}`,
        plannerKnobInput("hold_net_dc_in_watts")
      ),
      f(
        ["automatic_trading", "hold_margin_sek_per_kwh"],
        "Hold margin",
        `A quarter, or a run of quarters that only pays as one window, is held only if that gains at least this much per kWh the hold draws from the grid in it (the house, the extra grid draw and the battery's net). Higher holds less, where the gain is clear; lower also holds marginal quarters that the extra grid draw or a forecast miss can turn into a loss. In the #84 backtest 0.2 was positive in every winter at every extra draw from 0 to 150 W; 0.1 lost in some winter from 50 W up. With automatic grid-off on and holds as measured live since 2026-11, 0 did best instead: ~30 SEK a winter ahead of 0.2, with the hold figures of 2025-26 and with the measured ones alike. At 0, keep the measured ones (see "Grid-off: import at the meter") as insurance: if a hold draws 50 W more than measured, 0 loses a little with the old figures and still gains a little with the measured ones. Applies from the next plan run. ${describePlannerKnobBounds("hold_margin_sek_per_kwh")}`,
        plannerKnobInput("hold_margin_sek_per_kwh")
      ),
      f(
        ["automatic_trading", "hold_min_window_minutes"],
        "Shortest hold",
        `Hold runs shorter than this are dropped. Each hold window switches AC charging on and off and sets the charging current twice; longer means fewer, longer windows and gives up short cheap spells. Applies from the next plan run. ${describePlannerKnobBounds("hold_min_window_minutes")}`,
        plannerKnobInput("hold_min_window_minutes")
      ),
      f(
        ["automatic_trading", "hold_bridge_minutes"],
        "Hold through gaps up to",
        `A gap this long or shorter between two holds is held through even at a loss, up to the fragmentation tolerance per window, so one window replaces two. A gap of any length is held through where that pays the hold margin, whatever this says; 0 = only there. Longer means fewer windows and grid switches for a small cost each. Applies from the next plan run. ${describePlannerKnobBounds("hold_bridge_minutes")}`,
        plannerKnobInput("hold_bridge_minutes")
      ),
      f(
        ["automatic_trading", "hold_grid_margin_amps"],
        "Hold guard: breaker margin",
        `During a hold the whole house load, the EV charger included, runs through the grid breakers, and the charging current can't go below 1 A to make room. The hold guard ends a hold (AC charging off, the battery serves the house) once a phase has drawn "Max grid draw" (Buy windows & guards) minus this for 5 s (dips under it shorter than 5 s don't count), and logs a warning; it also ends one when the grid readings are over a minute old or a phase has no grid voltage. Larger ends holds on smaller loads; smaller leaves less room for the ~10–20 s the switch-over takes. A hold can sit just under this level for hours (the car charging at night), so before switching Hold on make sure "Max grid draw" suits the real breakers: 18–20 A for an hour can trip a 16 A one. To charge the car from the grid without cycling the battery, add a ~100 W buy window for the charging hours on the Trading page, and plug in at the house charger: a grid-side socket bypasses the inverter, so the guard can't see the car there. At 16 A per phase the car projects ~17 A on its busiest phase at night: the hold runs. A kettle on top ends it, and the battery carries house and car until every phase has stayed "Hold guard: resume gap" under the guard's level for the resume time; with the car alone over that (a busier phase) the hold stays out until the car is done, and the battery charges the car (up to ~40 kWh). A 1 A "Hold guard: resume gap", the car set to 13 A or less, or with 20 A breakers a margin of 0–1 A leaves room to resume. Applies at once. ${describePlannerKnobBounds("hold_grid_margin_amps")}`,
        plannerKnobInput("hold_grid_margin_amps")
      ),
      f(
        ["automatic_trading", "hold_reentry_minutes"],
        "Hold guard: resume after",
        `How long every phase must stay the resume gap below the guard's level (and the battery warm enough) before a hold resumes, and how long a hold waits after a controller start, so a restart never starts one blind. Shorter resumes sooner, but a load that cycles can then switch AC charging off and on several times an hour. Applies at once. ${describePlannerKnobBounds("hold_reentry_minutes")}`,
        plannerKnobInput("hold_reentry_minutes")
      ),
      f(
        ["automatic_trading", "hold_reentry_hysteresis_amps"],
        "Hold guard: resume gap",
        `How far under the guard's level ("Max grid draw" minus the breaker margin) every phase must stay for a dropped hold to resume. The default 2 A resumes below 18 A with 22 A and a 2 A margin. The car at 16 A per phase projects ~17.3 A on its busiest phase at night, so ~450 W more on that phase keeps a hold a kettle ended out for the rest of the charge, and the battery charges the car (up to ~40 kWh). 1 A leaves room for that without moving the breakers' level. Smaller resumes on busier phases, but a load hovering at the level can then switch AC charging off and on at every resume time (four times an hour at 15 min). Applies at once. ${describePlannerKnobBounds("hold_reentry_hysteresis_amps")}`,
        plannerKnobInput("hold_reentry_hysteresis_amps")
      ),
      f(
        ["automatic_trading", "hold_min_battery_temp_celsius"],
        "Hold guard: coldest battery",
        `No hold while the coldest battery probe is at or below this (and never within 1 °C of the "Charging a freezing battery" alert's threshold): a hold trickles into the battery, ~200 W at the charger's low end, and that alert pages above 200 W. A hold resumes once the probe is 1 °C warmer for the resume time. Applies at once. ${describePlannerKnobBounds("hold_min_battery_temp_celsius")}`,
        plannerKnobInput("hold_min_battery_temp_celsius")
      ),
      f(
        ["automatic_trading", "charge_efficiency"],
        "Charge efficiency",
        "Fraction of bought AC energy that actually lands in the battery.",
        { min: 0, max: 1, step: 0.01 }
      ),
      f(
        ["automatic_trading", "discharge_efficiency"],
        "Discharge efficiency",
        "Fraction of battery energy that comes back out as sellable AC.",
        { min: 0, max: 1, step: 0.01 }
      ),
      f(
        ["automatic_trading", "buy_surcharges_sek_per_kwh"],
        "Buy surcharges",
        "Fees on top of spot when buying, before VAT: grid transfer + energy tax + supplier markups.",
        { unit: "SEK/kWh" }
      ),
      f(
        ["automatic_trading", "vat_multiplier"],
        "VAT multiplier",
        "Applied to the whole buy price — 1.25 means 25 % VAT.",
        { unit: "×" }
      ),
      f(
        ["automatic_trading", "sell_bonus_sek_per_kwh"],
        "Sell extras",
        "What selling earns on top of spot: supplier markup + nätnytta.",
        { unit: "SEK/kWh" }
      ),
      f(
        ["automatic_trading", "grid_off_saving_watts"],
        "Grid-off: battery drain saved",
        `Only while Automatic grid-off (Grid relay off) is on. The plan then models the quarters it would have the grid off in, the way the switch decides: idle ones, no window within "Back on the grid before a window"; switching off from the switch-off SOC (floor + margin) up to below "Automatic: off again below SOC" with at least "Automatic: shortest stretch off" before the next window's reconnect, and back on below "Back on the grid below SOC" or at "Automatic: back on the grid at SOC". There nothing is fed to the grid (no night-feed credit) and the battery drains this much less; what the meter still imports there is "Grid-off: import at the meter". It's the whole battery-side difference: the night feed's drain stays in the plan, because the inverter still burns most of what the feed covered. Measured over whole nights with the feed included, off the grid drained ~95–110 W less (hall-sensor balance 2026-10-26 ≈ 110 W, meter data 2026-11-03 ≈ 95 W); the default 45 W, the draw the 2026-11-05 test saw go, is about the net of the battery saved and that import. Off-Grid III itself measured ~108 W less in the dark (2026-11), so 100 W goes with the measured import, 45 W with none. More makes every quarter off the grid, and so every window's lead and short gap, count for more; above the measured ~110 W the plan counts on battery the nights don't leave. Off, plans are exactly as without automatic grid-off. Applies from the next plan run. ${describePlannerKnobBounds("grid_off_saving_watts")}`,
        { ...plannerKnobInput("grid_off_saving_watts"), heading: "Automatic grid-off" }
      ),
      f(
        ["automatic_trading", "grid_off_import_watts"],
        "Grid-off: import at the meter",
        `Only while Automatic grid-off is on. What the utility meter still counts with the grid relay open, because the inverter keeps its own grid side powered; the inverter itself reads 0. The plan charges it at the buy price in every quarter it models off the grid. Measured on E.ON's meter: 68–72 W in 2026-11 and again on 2026-12-29, 0 with the grid breaker off. Change it together with "Hold: net into the battery" and "Hold: extra grid draw", not alone: without this the plan finds off the grid too cheap, and with the hold figures of 2025-26 it finds a hold too cheap, and those two errors about cancel. The measured set is 70 W here, -30 W and 280 W there, "Grid-off: battery drain saved" 100 W, with "Hold margin" at 0. The margin is what earns: lowering it from 0.2 to 0 gains ~30 SEK a winter in the backtest with the old figures too, and this set at 0.2 gains nothing. The set is insurance in case a hold draws more than measured: at 50 W more, a margin of 0 loses a little with the old figures and still gains a little with these. Higher makes the plan hold, or stay on the grid, rather than go off it. 0 = not counted, plans as before this setting. Applies from the next plan run. ${describePlannerKnobBounds("grid_off_import_watts")}`,
        plannerKnobInput("grid_off_import_watts")
      ),
      f(
        ["automatic_trading", "sell_ramp_minutes"],
        "Feed-in ramp",
        "Minutes the inverter takes to ramp grid feed-in from zero to the full inverter AC ceiling (grid safety). Plans treat it as a rate: a smaller target gets there proportionally sooner (5 kW in a third of this), a step up mid-window climbs at the same rate, and a step down is immediate. Measured ~1.4 kW per minute, i.e. ~10.7 min to 15 kW. Set longer than the real ramp, plans count on less energy than each start and step-up delivers, so the battery ends lower than projected (the guard re-plans when that nears the floor); set shorter, plans count on more and a little stays unsold. Applies from the next plan run and guard check.",
        { unit: "min", heading: "Plan mechanics" }
      ),
      f(
        ["automatic_trading", "min_window_minutes"],
        "Minimum window",
        "Planned selling stretches shorter than this are dropped, and the plan sells their energy in the ones that stay where it can — inverter command churn isn't free.",
        { unit: "min" }
      ),
      f(
        ["automatic_trading", "fragmentation_tolerance_sek_per_window"],
        "Fragmentation tolerance",
        `How much projected revenue the plan's cleanup may give up for each separate selling stretch it merges away. On zigzagging 15-minute prices a comb of single quarters can out-earn one longer window by a few öre in the projection, less than the model's own error: every start is a feed-in ramp the plan over-credits slightly (~90 Wh per 15 kW start), and it costs two schedule writes and a ramp for real. Higher gives calmer schedules with fewer, longer windows, at up to this much projected revenue per stretch removed; 0 merges only when the projection gains. Applies from the next plan run. ${describePlannerKnobBounds("fragmentation_tolerance_sek_per_window")}`,
        plannerKnobInput("fragmentation_tolerance_sek_per_window")
      ),
      f(
        ["automatic_trading", "constraint_tail_hours"],
        "Constraint tail",
        "How far past the priced horizon the battery floors keep being enforced (covers the following night).",
        { unit: "h" }
      ),
      f(
        ["automatic_trading", "guard_interval_minutes"],
        "Guard interval",
        "How often the safety guard re-checks the written schedule against live battery charge (0 = off).",
        { unit: "min" }
      ),
      f(
        ["automatic_trading", "opportunistic_replan_interval_minutes"],
        "Replan interval",
        "How often to look for a better plan under live conditions (0 = off). The guard only shrinks plans; this can grow them.",
        { unit: "min" }
      ),
      f(
        ["automatic_trading", "running_buy_replan_interval_minutes"],
        "Replan while charging",
        "0 turns off running buy changes and measured charging limits. Every 15–60 minutes (rounded up to a quarter hour), the planner checks during charging and can extend, shorten or move its own buys from the next quarter on. Shorter intervals respond sooner to a large house load but run the planner more often. Applies live.",
        plannerKnobInput("running_buy_replan_interval_minutes")
      ),
      f(
        ["automatic_trading", "observed_charge_limit_hours"],
        "Assume reduced charging power for",
        "While replanning during charging is enabled, assume the power left by the house load lasts this long. A longer estimate reserves more cheap quarters for a sustained load but can overestimate the need if it stops soon. 0 assumes full power. Applies from the next plan.",
        plannerKnobInput("observed_charge_limit_hours")
      ),
      f(
        ["automatic_trading", "opportunistic_replan_min_gain_sek"],
        "Replan threshold",
        "A replacement plan must improve projected revenue by this much. When a running buy is at least 2 kWh behind plan, adding charging time without cutting other buys needs only a positive gain.",
        { unit: "SEK" }
      ),
      f(
        ["automatic_trading", "replan_retry_minutes"],
        "Price retry interval",
        "Retry spacing while waiting for tomorrow's prices to publish, and before re-fetching past days' prices for the end-of-plan energy value after a failed fetch.",
        { unit: "min" }
      ),
      f(
        ["automatic_trading", "fallback_house_load_watts"],
        "Fallback house load",
        "Assumed house consumption if the InfluxDB history is unavailable.",
        { unit: "W" }
      ),
      f(
        ["automatic_trading", "solar_model", "string1", "tilt_degrees"],
        "String 1 (MPPT1) tilt",
        "Panel tilt from horizontal (owner-measured). Changing it discards the learned shading mask until the next refit (retried every 3 hours).",
        {
          unit: "°",
          min: 0,
          max: 90,
          heading: "Solar model (physical, per string)",
        }
      ),
      f(
        ["automatic_trading", "solar_model", "string1", "azimuth_degrees"],
        "String 1 (MPPT1) facing",
        "Compass direction the panels face: 180 = south, 270 = west. Changing it discards the learned shading mask until the next refit.",
        { unit: "°", min: 0, max: 360 }
      ),
      f(
        ["automatic_trading", "solar_model", "string1", "nameplate_kwp"],
        "String 1 (MPPT1) nameplate",
        "Module nameplate total. Only a plausibility bound for the fitted capacity (a fit outside 50–105 % of it pages) — never used to predict.",
        { unit: "kWp" }
      ),
      f(
        ["automatic_trading", "solar_model", "string1", "max_current_amps"],
        "String 1 (MPPT1) current cap",
        "The MPPT input's current limit; the model caps power at this × the typical MPP voltage. It has never bound in the history (max 10-min mean 22.65 A).",
        { unit: "A" }
      ),
      f(
        ["automatic_trading", "solar_model", "string1", "typical_mpp_volts"],
        "String 1 (MPPT1) MPP voltage",
        "Typical string voltage at full power, for the current cap above.",
        { unit: "V" }
      ),
      f(
        ["automatic_trading", "solar_model", "string2", "tilt_degrees"],
        "String 2 (MPPT2) tilt",
        "Panel tilt from horizontal (owner-measured). Changing it discards the learned shading mask until the next refit (retried every 3 hours).",
        {
          unit: "°",
          min: 0,
          max: 90,
        }
      ),
      f(
        ["automatic_trading", "solar_model", "string2", "azimuth_degrees"],
        "String 2 (MPPT2) facing",
        "Compass direction the panels face: 180 = south, 270 = west. Changing it discards the learned shading mask until the next refit.",
        { unit: "°", min: 0, max: 360 }
      ),
      f(
        ["automatic_trading", "solar_model", "string2", "nameplate_kwp"],
        "String 2 (MPPT2) nameplate",
        "Module nameplate total. Only a plausibility bound for the fitted capacity (a fit outside 50–105 % of it pages) — never used to predict.",
        { unit: "kWp" }
      ),
      f(
        ["automatic_trading", "solar_model", "string2", "max_current_amps"],
        "String 2 (MPPT2) current cap",
        "The MPPT input's current limit; the model caps power at this × the typical MPP voltage. It has never bound in the history (max 10-min mean 22.65 A).",
        { unit: "A" }
      ),
      f(
        ["automatic_trading", "solar_model", "string2", "typical_mpp_volts"],
        "String 2 (MPPT2) MPP voltage",
        "Typical string voltage at full power, for the current cap above.",
        { unit: "V" }
      ),
      f(
        ["automatic_trading", "solar_model", "rewired_at"],
        "Re-wiring date",
        "Before this instant MPPT1 and MPPT2 were the two halves of string 1's roof, so the history counts both as string 1 and string 2 starts here. Empty = never re-wired."
      ),
      f(
        ["automatic_trading", "solar_model", "history_start"],
        "History start",
        "Oldest production history the refit learns from (the shading mask needs at least a full year of sun positions)."
      ),
      f(
        ["automatic_trading", "solar_model", "refit_every_days"],
        "Refit interval",
        "Re-learn capacity, sky factor and shading mask from all history this often (at night, in a separate process so the controller never stalls). Fit state lives in backend/solar_model_state.json.",
        { unit: "days", min: 1 }
      ),
      f(
        ["automatic_trading", "solar_model", "mask_half_life_days"],
        "Recency half-life",
        "An observation this old counts half in the refit. The trees have stopped growing, so the mask is nearly static; a cut-down tree is learned within one season of sun passing that sector. 0 = all history equal.",
        { unit: "days", min: 0 }
      ),
      f(
        ["automatic_trading", "solar_model", "mask_irradiance_source"],
        "Mask irradiance",
        "What the shading mask is fitted against. Satellite (EUMETSAT SARAH-3, ~2 days behind) is the best record of what the sun really did; the forecast archive is the automatic fallback and scored the same in the backtest.",
        {
          options: [
            { value: "satellite", label: "Satellite (SARAH-3)" },
            { value: "forecast_archive", label: "Forecast archive" },
          ],
        }
      ),
      f(
        ["automatic_trading", "solar_model", "snow_nowcast"],
        "Snow nowcast",
        "While the forecast says snow may be on the panels, scale each string down by its own recent production deficit (string 1 is never cleared, string 2 sometimes)."
      ),
    ],
  },
  {
    id: "alerts",
    title: "Alerts",
    description:
      "Pushover notifications when something needs a human: P1 wakes people up, P2 is urgent, P3 is informational.",
    rootKeys: ["alerting"],
    fields: [
      f(
        ["alerting", "enabled"],
        "Alerting",
        "Master switch — with it off, rules still evaluate but nothing is recorded or pushed."
      ),
      f(
        ["alerting", "dry_run"],
        "Dry run",
        "Burn-in mode: log what would have been pushed instead of pushing. Cooldowns behave as live."
      ),
      f(
        ["alerting", "site_name"],
        "Site name",
        "Prefixed to every alert title so Örebro and Göteborg pushes are tellable apart."
      ),
      f(["alerting", "pushover_app_token"], "Pushover app token", "Application token from pushover.net/apps.", {
        secret: true,
      }),
      f(
        ["alerting", "pushover_recipient_key"],
        "Pushover recipient",
        "Delivery-group key (whole family) or a single user key.",
        { secret: true }
      ),
      f(
        ["alerting", "battery_temp_p1_celsius"],
        "Battery temperature P1",
        "P1 when any battery probe reaches this; clears 3 °C lower.",
        { unit: "°C", heading: "Alarm thresholds" }
      ),
      f(
        ["alerting", "cooling_outlet_temp_p2_celsius"],
        "Cooling outlet P2",
        "P2 on the hottest cooling outlet — the early ventilation warning. Would have caught the 2025-06-30 shutdown ~80 min ahead.",
        { unit: "°C" }
      ),
      f(
        ["alerting", "charging_battery_temp_p1_celsius"],
        "Cold charging P1",
        "P1 when charging over 200 W with any battery probe at or below this — LiFePO4 must not charge below freezing.",
        { unit: "°C" }
      ),
      f(
        ["alerting", "battery_undervoltage_p2_volts"],
        "Undervoltage P2",
        "P2 below this pack voltage (2.5 V per cell = 40 V is the absolute floor).",
        { unit: "V" }
      ),
      f(
        ["alerting", "battery_overvoltage_p1_volts"],
        "Overvoltage P1",
        "P1 above this pack voltage (3.65 V per cell = 58.4 V is the charge ceiling).",
        { unit: "V" }
      ),
      f(
        ["alerting", "grid_out_below_volts"],
        "Grid-out voltage",
        "The grid counts as down when phase R sits below this…",
        { unit: "V" }
      ),
      f(["alerting", "grid_out_p2_seconds"], "Grid-out delay", "…for at least this long (then a P2).", { unit: "s" }),
      f(
        ["alerting", "stale_mqtt_p2_minutes"],
        "Stale inverter data P2",
        "P2 when no inverter value has updated for this long (USB daemon dead).",
        { unit: "min" }
      ),
      f(
        ["alerting", "stale_temperatures_p2_minutes"],
        "Stale thermometers P2",
        "P2 when every thermometer has been silent for this long. Never sooner than three thermometer sweep intervals (Thermometers → Sweep interval), so slow sweeps can't trip it.",
        { unit: "min" }
      ),
      f(
        ["alerting", "inverter_stuck_p2"],
        "Stuck inverter alert",
        "P2 when the inverter's DC side looks latched off (battery idle with the house on grid, PV idle in daylight, or a grid-charge window that charges nothing) — the October 2026 failure that ran 59 h unnoticed and needed a power-cycle. One alert for all three signs, then a quiet P3 once power flows again.",
        { heading: "Stuck inverter" }
      ),
      f(
        ["alerting", "inverter_stuck_sustain_minutes"],
        "Idle / PV-stall delay",
        "How long the battery-idle or PV-stalled picture must hold before alerting. Replaying October 2026, it alerts 31 min after the inverter stopped.",
        { unit: "min", min: 1 }
      ),
      f(
        ["alerting", "inverter_stuck_buy_window_sustain_minutes"],
        "Buy-window delay",
        "How long a grid-charge window the inverter has confirmed may go without the battery charging before alerting. Healthy windows reach full current within about a minute.",
        { unit: "min", min: 1 }
      ),
      f(
        ["alerting", "inverter_stuck_p1_after_minutes"],
        "Escalate to P1 after",
        "Page as P1 (rings through Do Not Disturb) if it is still seen stuck this long after the first alert; never once a fix has shown up. 0 = never escalate. Sent as P2 instead if the fault-mode P1 below already paged for the same episode.",
        { unit: "min", min: 0 }
      ),
      f(
        ["alerting", "solar_forecast_accuracy_p2"],
        "PV forecast accuracy",
        "P2 when the day-ahead PV forecast has been badly off for a week, two daily checks in a row. One push per episode; snow and outage days don't count. Backtest: 1 push in 26 months, against 8 for the old model.",
        { heading: "PV forecast accuracy" }
      ),
      f(
        ["alerting", "solar_forecast_week_min_ratio"],
        "Week too dark",
        "…when actual/forecast PV over the last 7 days falls below this (only weeks forecasting at least 70 kWh).",
        { min: 0, max: 1, step: 0.05 }
      ),
      f(["alerting", "solar_forecast_week_max_ratio"], "Week too bright", "…or rises above this.", {
        min: 1,
        step: 0.05,
      }),
      f(
        ["alerting", "solar_forecast_week_max_error_share"],
        "Week error share",
        "…or the summed daily misses exceed this share of the week's forecast (at least 35 kWh as the base).",
        { min: 0, step: 0.05 }
      ),
      f(
        ["alerting", "inverter_fault_mode_p1"],
        "Fault-mode alert",
        "P1 when the inverter itself reports Fault mode — as it did for 59 h with fault 14 in October 2026. The page names the fault code and how to power-cycle the inverter; a quiet P3 follows once it runs again. A controller restart within the alert cooldown keeps the page; after a longer downtime it pages again.",
        { heading: "Inverter fault" }
      ),
      f(
        ["alerting", "inverter_fault_mode_p1_after_seconds"],
        "Fault-mode delay",
        "How long Fault mode must be read continuously before paging: a later reading must still say Fault mode. The mode is read once a minute, and at once when the battery goes idle (which restarts its minute), so at 60 s the page comes about 1.5 minutes after the fault, at most ~2.5.",
        { unit: "s", min: 0 }
      ),
      f(
        ["alerting", "inverter_fault_code_p2"],
        "New fault code alert",
        "P2 when the inverter records a new fault code that the fault-mode P1 isn't already reporting — e.g. one it recovered from by itself."
      ),
      f(
        ["alerting", "inverter_bypass_p2"],
        "Bypass alert",
        "P2 when the inverter sits in Bypass mode with the grid present: the house runs straight off the grid with no backup. So far this has only happened with the battery disconnected. Quiet P3 when it ends."
      ),
      f(
        ["alerting", "inverter_bypass_p2_after_seconds"],
        "Bypass delay",
        "How long Bypass mode must last before alerting.",
        { unit: "s", min: 0 }
      ),
      f(["alerting", "error_log_p2"], "Forward error logs", "Send every backend errorLog() as a deduplicated P2.", {
        heading: "Delivery",
      }),
      f(["alerting", "digest_p3"], "Daily digests", "Quiet P3 pushes for the daily plan and settlement results."),
      f(
        ["alerting", "trading_guard_p2"],
        "Trading guard alerts",
        "P2 when the trading guard sheds windows after a projected reserve breach. Off by default — that is routine guard behaviour; a guard re-plan that actually fails still alerts via the error-log forwarding above."
      ),
      f(["alerting", "cooldown_minutes"], "Cooldown", "Per-alert re-send suppression window.", { unit: "min" }),
      f(
        ["alerting", "max_pushes_per_hour"],
        "Hourly push cap",
        "Global cap (P1 exempt) so a bug can't machine-gun the family or the API quota."
      ),
      f(
        ["alerting", "max_errorlog_pushes_per_hour"],
        "Hourly error-log cap",
        "Separate budget for forwarded error logs so log noise can't crowd out real alarms."
      ),
      f(
        ["alerting", "startup_grace_seconds"],
        "Startup grace",
        "No staleness alerts this soon after boot — sensors come up in their own time.",
        { unit: "s" }
      ),
    ],
  },
  {
    id: "selling",
    title: "Sell windows & guards",
    description:
      "When to feed battery power into the grid, and the hard stops that pause it. The Trading page has the comfortable schedule editor; rows written by the auto-trader appear here too.",
    rootKeys: ["scheduled_power_selling"],
    fields: [
      f(
        ["scheduled_power_selling", "schedule"],
        "Sell schedule",
        "Each row is one window: feed the grid at this power between start and end.",
        {
          map: {
            keyLabel: "Start",
            keyKind: "datetime",
            addLabel: "+ Sell window",
            columns: [
              { key: "end_time", label: "End", kind: "datetime" },
              { key: "power_watts", label: "Power", kind: "number", unit: "W" },
            ],
            newEntryValue: config => ({
              end_time: hourAfterNextFullHourIso(),
              power_watts: config.automatic_trading.max_sell_power_watts,
            }),
          },
        }
      ),
      f(
        ["scheduled_power_selling", "only_sell_above_soc"],
        "Stop selling below",
        "Selling pauses the moment battery charge drops under this.",
        { unit: "% SOC", min: 0, max: 100 }
      ),
      f(
        ["scheduled_power_selling", "start_selling_again_above_soc"],
        "Resume selling above",
        "…and resumes only once charge has recovered past this.",
        { unit: "% SOC", min: 0, max: 100 }
      ),
      f(
        ["scheduled_power_selling", "only_sell_above_voltage"],
        "Stop selling below",
        "Voltage sags under load — this catches an empty battery faster than SOC can.",
        { unit: "V" }
      ),
      f(
        ["scheduled_power_selling", "start_selling_again_above_voltage"],
        "Resume selling above",
        "Recovery voltage before selling may continue.",
        { unit: "V" }
      ),
      f(
        ["scheduled_power_selling", "only_sell_below_inverter_temp_celsius"],
        "Stop selling at",
        "Selling stops the moment the inverter's hottest component reaches this, and a P1 goes out (check the door and ventilation). At 100 °C it shuts down until power-cycled, as on 2025-06-30.",
        { unit: "°C", heading: "Inverter overheating" }
      ),
      f(
        ["scheduled_power_selling", "start_selling_again_below_inverter_temp_celsius"],
        "Resume selling below",
        "…and resumes, with a quiet P3, only once it has cooled under this. The gap keeps it from flapping on and off.",
        { unit: "°C" }
      ),
    ],
  },
  {
    id: "buying",
    title: "Buy windows & guards",
    description: "When to charge the battery from the grid, and the hard stops around it.",
    rootKeys: ["scheduled_power_buying"],
    fields: [
      f(
        ["scheduled_power_buying", "schedule"],
        "Buy schedule",
        "Each row is one window: charge from the grid at this power between start and end.",
        {
          map: {
            keyLabel: "Start",
            keyKind: "datetime",
            addLabel: "+ Buy window",
            columns: [
              { key: "end_time", label: "End", kind: "datetime" },
              { key: "charging_power", label: "Charging power", kind: "number", unit: "W" },
            ],
            newEntryValue: config => ({
              end_time: hourAfterNextFullHourIso(),
              charging_power: config.automatic_trading.max_buy_power_watts,
            }),
          },
        }
      ),
      f(
        ["scheduled_power_buying", "only_buy_below_soc"],
        "Stop charging above",
        "Grid charging stops once battery charge reaches this. With Hold on (Automatic trading), hold windows (buy windows at or below 300 W) are exempt: they only trickle into the battery, and gating them would leave the battery carrying the house through hours the plan kept its energy for.",
        { unit: "% SOC", min: 0, max: 100 }
      ),
      f(
        ["scheduled_power_buying", "start_buying_again_below_soc"],
        "Resume charging below",
        "…and starts again only if charge falls back under this.",
        { unit: "% SOC", min: 0, max: 100 }
      ),
      f(
        ["scheduled_power_buying", "max_grid_input_amperage"],
        "Max grid draw",
        "Cap on per-phase grid current while charging — protects the main fuse. A hold window can't charge less to make room, so the hold guard ends it below this (Automatic trading → Hold guard: breaker margin).",
        { unit: "A", min: 0 }
      ),
    ],
  },
  {
    id: "charging",
    title: "Battery charging",
    description:
      "Voltage thresholds the controller uses to decide when the battery is full and when to start charging it from solar.",
    rootKeys: [
      "full_battery_voltage",
      "float_charging_voltage",
      "start_bulk_charge_voltage",
      "start_bulk_charge_after_wh_discharged",
      "stop_charging_below_current",
    ],
    fields: [
      f(
        ["full_battery_voltage"],
        "Full voltage",
        "Pack voltage treated as full — 58.4 V is the 3.65 V-per-cell charge ceiling.",
        { unit: "V" }
      ),
      f(["float_charging_voltage"], "Float voltage", "Voltage the pack is held at once full.", { unit: "V" }),
      f(
        ["start_bulk_charge_voltage"],
        "Bulk charge below",
        "Under this pack voltage a new full charge cycle may start.",
        { unit: "V" }
      ),
      f(
        ["start_bulk_charge_after_wh_discharged"],
        "Bulk charge after discharge",
        "…or after this much energy has been drawn since the last full charge.",
        { unit: "Wh" }
      ),
      f(
        ["stop_charging_below_current"],
        "Charge done current",
        "Charging counts as finished when charge current falls below this.",
        { unit: "A" }
      ),
    ],
  },
  {
    id: "soc",
    title: "Battery charge estimation (Ah ledger)",
    description:
      "How the battery percentage is computed: amp-counting from hall sensor 2, anchored at full/empty events. The two tracked parameters are controller-owned and locked here.",
    rootKeys: ["soc_calculations"],
    fields: [
      f(["soc_calculations", "battery_empty_at"], "Empty voltage", "Pack voltage treated as hard empty.", {
        unit: "V",
      }),
      f(["soc_calculations", "table"], "InfluxDB table", "Where computed SOC values are written."),
      f(
        ["soc_calculations", "ah_ledger", "capacity_ah"],
        "Pack capacity",
        "Usable capacity, tracked online from deep full↔empty spans. Controller-owned — to seed it manually, stop the service and edit config.json.",
        { unit: "Ah", readonly: true }
      ),
      f(
        ["soc_calculations", "ah_ledger", "drain_a"],
        "Baseline drain",
        "Constant amps subtracted every hour (sensor zero-bias + parasitic draw, seasonal). Tracked online; controller-owned like capacity.",
        { unit: "A", readonly: true }
      ),
      f(
        ["soc_calculations", "ah_ledger", "drain_ema_tau_days"],
        "Drain tracking speed",
        "Time constant for the online drain tracking — bigger adapts slower.",
        { unit: "days" }
      ),
      f(
        ["soc_calculations", "ah_ledger", "v_discharge"],
        "Reference discharge voltage",
        "Mean discharge-branch terminal voltage from the offline calibration. Recorded for reference; unused in control.",
        { unit: "V" }
      ),
      f(
        ["soc_calculations", "ah_ledger", "v_charge"],
        "Reference charge voltage",
        "Mean charge-branch terminal voltage from the offline calibration. Recorded for reference; unused in control.",
        { unit: "V" }
      ),
      f(
        ["soc_calculations", "ah_ledger", "soft_empty", "voltage"],
        "Soft-empty voltage",
        "The pack often only drains to ~49 V, not hard empty — crossing this while nearly at rest anchors the ledger.",
        { unit: "V", heading: "Soft-empty anchor" }
      ),
      f(
        ["soc_calculations", "ah_ledger", "soft_empty", "max_abs_amps"],
        "At-rest current",
        "“Nearly at rest” means battery current magnitude below this.",
        { unit: "A" }
      ),
      f(
        ["soc_calculations", "ah_ledger", "soft_empty", "soc_percent"],
        "Anchor charge",
        "Battery percentage assumed at a soft-empty anchor.",
        { unit: "%" }
      ),
    ],
  },
  {
    id: "feeding",
    title: "Grid feeding (no solar)",
    description:
      "The always-on subsystem that feeds the house from the battery when the sun is gone, and decides when solar surplus is let through to the grid.",
    rootKeys: ["feed_from_battery_when_no_solar"],
    fields: [
      f(
        ["feed_from_battery_when_no_solar", "feed_amount_watts"],
        "Base feed",
        "Battery feed-in while the house runs without solar.",
        { unit: "W" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "feed_below_available_power"],
        "Start feeding below",
        "Feeding starts when available solar power drops under this.",
        { unit: "W" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "add_to_feed_below_when_currently_feeding"],
        "Keep-feeding margin",
        "While already feeding, the start threshold is raised by this much (hysteresis against flapping).",
        { unit: "W" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "increment_with_on_peak"],
        "Peak boost",
        "Extra feed-in added when a consumption peak is detected.",
        { unit: "W" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "peak_increment_duration"],
        "Peak boost duration",
        "How long the peak boost stays applied.",
        { unit: "s" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "peak_min_change"],
        "Peak detection step",
        "A consumption jump of at least this counts as a peak.",
        { unit: "W" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "max_feed_in_power_when_feeding_from_solar"],
        "Solar feed-in cap",
        "Cap on grid feed-in while running on solar.",
        { unit: "W" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "disable_below_battery_voltage"],
        "No feeding below",
        "Battery feeding is disabled under this pack voltage.",
        { unit: "V" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "should_feed_debounce_time"],
        "Decision debounce",
        "Feed on/off decisions must hold for this long before acting.",
        { unit: "ms" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "allow_switching_to_solar_feeding_during_charging_x_volts_below_full"],
        "Early solar-feed window",
        "While charging, switching to solar feeding is allowed once within this many volts of full.",
        { unit: "V" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "force_let_through_to_grid_over_pv_voltage1"],
        "PV1 protection voltage",
        "Above this PV string 1 voltage, surplus is forced through to the grid.",
        { unit: "V" }
      ),
      f(
        ["feed_from_battery_when_no_solar", "force_let_through_to_grid_over_pv_voltage2"],
        "PV2 protection voltage",
        "Above this PV string 2 voltage, surplus is forced through to the grid.",
        { unit: "V" }
      ),
    ],
  },
  {
    id: "grid-off",
    title: "Grid relay off (Off-Grid III)",
    description:
      "The System page's grid relay switch puts the inverter into machine model 151, Off-Grid III: on battery its grid relay stays open (on-grid at night it burns ~100 W more battery), PV supplies the house first and then the battery, nothing is fed to the grid, and the grid only takes the house over by itself on an overload or a flat battery. Only Automatic grid-off below switches it on by itself, and it never survives a controller restart. These knobs bound it; all apply live (the guards re-check every 10 s).",
    rootKeys: ["grid_off"],
    fields: [
      f(
        ["grid_off", "min_soc_percent"],
        "Back on the grid below SOC",
        `While off the grid, the controller switches back to normal hybrid (050) once the SOC falls below this. Higher keeps more battery for the morning and for the grid being away; lower runs the night longer off the grid, closer to the inverter's own battery cut-off, where Off-Grid III hands the house to the grid by itself. ${describeGridOffSettingBounds("min_soc_percent")}`,
        gridOffSettingInput("min_soc_percent")
      ),
      f(
        ["grid_off", "switch_on_soc_margin_percent"],
        "Switch-off margin above that SOC",
        `Switching off the grid is refused unless the SOC is at least this far above the floor above, so the switch can't flap on the floor itself. Higher refuses more marginal nights. ${describeGridOffSettingBounds("switch_on_soc_margin_percent")}`,
        gridOffSettingInput("switch_on_soc_margin_percent")
      ),
      f(
        ["grid_off", "reconnect_before_window_minutes"],
        "Back on the grid before a window",
        `Switches back to 050 this long before any buy or sell window (a hold too) starts, and refuses to switch off while one is active or this close. The inverter needs ~10 s to commit the switch and then ~60 s of grid checks before it connects, so too little risks a window starting off the grid; more gives up that much grid-off time before each window. ${describeGridOffSettingBounds("reconnect_before_window_minutes")}`,
        gridOffSettingInput("reconnect_before_window_minutes")
      ),
      f(
        ["grid_off", "shutdown_wait_seconds"],
        "Stop waits for switch-back",
        `On a clean controller stop (systemctl restart) while off the grid, DM050 is sent and the stop waits at most this long for the inverter's ACK. Longer is surer but delays the restart; 0 doesn't wait. Whatever it misses, the next start switches back by itself. ${describeGridOffSettingBounds("shutdown_wait_seconds")}`,
        gridOffSettingInput("shutdown_wait_seconds")
      ),
      f(
        ["grid_off", "min_seconds_between_switches"],
        "Minimum time between switches",
        `Switching off the grid is refused this soon after the previous switch either way (from the page or a guard), so neither a double click nor a script on the network can cycle the grid relay. Back to normal (050) is never refused. Shorter allows quicker retries while testing. Applies live, from the next request. ${describeGridOffSettingBounds("min_seconds_between_switches")}`,
        gridOffSettingInput("min_seconds_between_switches")
      ),
      f(
        ["grid_off", "stuck_p1_after_minutes"],
        "Page when stuck off the grid after",
        `If the inverter still reads 151 this long after normal (050) was wanted (DM050 refused or never applied, or found at startup), a P1 pages through Do Not Disturb, and from then on buying, the night feed and the grid alerts run as if the relay were closed, so a missed buy window alerts too. DM050 is resent 1, 2 and 5 min after the previous one, then every 10 min. Shorter pages on a slow commit; longer can let a buy window go by. Applies live (the guards re-check every 10 s). ${describeGridOffSettingBounds("stuck_p1_after_minutes")}`,
        gridOffSettingInput("stuck_p1_after_minutes")
      ),
      f(
        ["grid_off", "poll_machine_model"],
        "Read the machine model (DM)",
        "Reads the inverter's machine model with the other settings, every settings poll. A DM query that goes unanswered twice in a row is skipped for 30 min (an errorLog says so); turn this off to silence a firmware that doesn't answer it at all. Off, switching off the grid is refused (no readback to confirm it), while the readback after a DM write still runs. Off also disables the startup fail-safe: it needs the DM readback, so a 151 left behind by a crash or a kill isn't switched back (check the inverter's display). Applies from the next settings round."
      ),
      f(
        ["grid_off", "auto_enabled"],
        "Automatic grid-off",
        "On, the controller keeps the grid relay open (151) whenever nothing below or above says otherwise, and the System page's buttons are off. Back on the grid (050) when a sell, buy or hold window starts within \"Back on the grid before a window\", at the full-battery SOC below (so the PV can export), below \"Back on the grid below SOC\", on stale readings (the inverter's, or hall sensor 2's that the SOC is counted from), and on a controller stop. It switches off again once the window is over, the battery is back in the band, the stretch until the next window's reconnect is long enough, and the inverter's energy settings (which a machine model change resets) are written back. A switch to 151 that doesn't hold (refused, never read back, or reverted for stale readings or an unknown SOC) is retried 5 min later, then after 15 min, then hourly, until a routine switch back (a window, the battery) clears the count. Each change of what it wants is logged with the reason, and the System page shows it. Turning it off while the grid is off switches back to normal (050) at once; off, nothing switches by itself. The planner then also models the quarters off the grid (Trading: \"Grid-off: battery drain saved\"). Applies at once."
      ),
      f(
        ["grid_off", "auto_full_soc_percent"],
        "Automatic: back on the grid at SOC",
        `With the grid off a full battery stops the PV, since nothing can be exported; at this SOC Automatic grid-off reconnects so the surplus sells. Lower exports sooner but gives up more of the battery's night off the grid. Applies at once. ${describeGridOffSettingBounds("auto_full_soc_percent")}`,
        gridOffSettingInput("auto_full_soc_percent")
      ),
      f(
        ["grid_off", "auto_resume_soc_percent"],
        "Automatic: off again below SOC",
        `After it reconnects (for the battery or a window, or after a restart) Automatic grid-off switches off again only below this, so a battery hovering at the full mark can't cycle the relay. A wider gap below the SOC above means fewer switches, a narrower one more time off the grid. Kept below the SOC above (corrected with a warning). Applies at once. ${describeGridOffSettingBounds("auto_resume_soc_percent")}`,
        gridOffSettingInput("auto_resume_soc_percent")
      ),
      f(
        ["grid_off", "auto_min_off_minutes"],
        "Automatic: shortest stretch off",
        `Automatic grid-off doesn't switch off when the next scheduled window's reconnect ("Back on the grid before a window" before its start) is closer than this, judged on the schedule as it stands. Each switch is a relay change and a settings write, and the machine model change resets the energy settings the controller then writes back. Shorter catches more of the gaps between windows, longer switches less. Applies at once. ${describeGridOffSettingBounds("auto_min_off_minutes")}`,
        gridOffSettingInput("auto_min_off_minutes")
      ),
    ],
  },
  {
    id: "inverter-energy-distribution",
    title: "Inverter energy settings",
    description: `The inverter's energy-distribution settings (its HECS menu), with this page as their source of truth: one profile per machine model, picked by what the inverter reads back (050 normal hybrid, 151 Off-Grid III). Whenever the inverter reads a managed field differently, at startup, after a machine model change (which resets them to the factory defaults, 2026-11-05), after a change on its display, or after an edit here, the controller writes the profile's value at once and checks the readback. A change made on the inverter's display to a managed field is reverted: make it here, or set the field to Unmanaged. A write that doesn't land is retried when the machine model, the working mode or one of these settings changes (up to ${CHANGE_TRIGGERED_RETRIES_PER_EPISODE} times per difference), otherwise every ${ENFORCEMENT_FALLBACK_RETRY_MS / 60_000} min, with one P2 per difference; the ${CHANGE_TRIGGERED_RETRIES_PER_EPISODE} and the ${ENFORCEMENT_FALLBACK_RETRY_MS / 60_000} min are fixed guards against EEPROM wear, not knobs. A setter is never queued while the inverter connection's own ${IDENTICAL_SETTER_MIN_INTERVAL_MS / 1000} s repeat gate would hold it. A managed setting missing from the inverter's answer is never written on a guess (the others still are), and has a P2 of its own if it stays missing past the page delay below. Nothing is written without a fresh machine model readback (grid_off.poll_machine_model), nor while a switch to another model is still in flight. AC charging (EDB) and battery feed to the grid (EDF/EDG) aren't here: buying and feeding set and enforce those themselves.`,
    rootKeys: ["inverter_energy_distribution"],
    fields: [
      ...ENERGY_DISTRIBUTION_FIELDS.map((field, index) =>
        energyDistributionField(
          "normal_hybrid",
          field,
          index === 0 ? { heading: "Normal hybrid (050): what the house runs on" } : {}
        )
      ),
      ...ENERGY_DISTRIBUTION_FIELDS.map((field, index) =>
        energyDistributionField(
          "off_grid_iii",
          field,
          index === 0
            ? {
                heading:
                  "Off-Grid III (151): all unmanaged by default. The house ran fine on the inverter's own 151 values on 2026-11-05, and which writes the firmware takes in 151 is unknown",
              }
            : {}
        )
      ),
      f(
        ["inverter_energy_distribution", "p2_after_minutes"],
        "Page when still different after",
        `One P2 when a managed setting still reads differently this long after the difference was first seen (a write the inverter keeps refusing, a setting missing from its answers, or no fresh readback to check it on), and a P3 once it matches. Shorter pages on a slow commit or the extra round a machine model change takes; longer leaves the house on the factory defaults longer before anyone hears. A controller restart forgets an open difference: no "Resolved" P3 for it then, and a new P2 if it still differs. Applies live. ${describeEnergyDistributionSettingBounds("p2_after_minutes")}`,
        {
          unit: ENERGY_DISTRIBUTION_SETTING_BOUNDS.p2_after_minutes.unit,
          min: ENERGY_DISTRIBUTION_SETTING_BOUNDS.p2_after_minutes.min,
          max: ENERGY_DISTRIBUTION_SETTING_BOUNDS.p2_after_minutes.max,
          step: 1,
        }
      ),
    ],
  },
  {
    id: "meter-calibration",
    title: "Grid meter calibration",
    description:
      "How the inverter's grid reading maps onto the utility meter. The reading leaves out the inverter's own draw, so the meter counts less export and more import than the inverter shows; these numbers come from the meter's 15-min import and export data (November 2026). The daily settlement, the meter-equivalent grid fields in InfluxDB and (while its switch below is on) the planner's revenue use them. The raw reading stays as it is, and everything that protects the hardware (the grid-current guards, the buy-window step-down, stuck detection, the hold guard) keeps acting on it. All zero = the meter is assumed to see exactly the reading, as before the calibration.",
    rootKeys: ["meter_calibration"],
    fields: [
      f(
        ["meter_calibration", "export_draw_watts"],
        "Inverter draw while exporting",
        `While feeding the grid, the meter counts this much less than the inverter's reading: its own draw (fans, control electronics) that the reading leaves out. Measured 197–206 W on the night feed (a ~250 W reading reached the meter as ~48 W), the same feeding from solar and in sells, and unchanged across the July 2026 firmware fix and the October 2026 serial cutover. Higher credits every export with less: the settled export, and what the planner thinks the night feed and a sell earn. Lower credits more. Applies to readings from now on (the live meter-equivalent fields, the quarters the settlement records from then on) and from the next plan; quarters already recorded keep the calibration they were recorded at. ${describeMeterCalibrationBounds("export_draw_watts")}`,
        meterCalibrationInput("export_draw_watts")
      ),
      f(
        ["meter_calibration", "export_watts_per_kw_squared"],
        "Export loss growing with power",
        `On top of the draw above, the gap grows with the square of the export: at 1.2, a 14.5 kW sell loses another 250 W (the meter counted 0.969 × the reading in sells) and 5 kW another 30 W. Higher makes big sells worth less in the settlement and to the planner; 0 leaves only the fixed draw. Like the draw above, applies to readings from now on; recorded quarters keep their calibration. ${describeMeterCalibrationBounds("export_watts_per_kw_squared")}`,
        meterCalibrationInput("export_watts_per_kw_squared")
      ),
      f(
        ["meter_calibration", "import_draw_converting_watts"],
        "Inverter draw while importing and converting",
        `While importing with the inverter's converter running (charging from the grid, or the battery covering part of the house), the meter counts this much more than the reading. Measured 203–216 W in holds and small charges, ~220 W where the buy-window curve starts. Higher makes grid charging cost more in the settlement and to the planner (fewer marginal buys); lower, less. Like the draw above, applies to readings from now on; recorded quarters keep their calibration. ${describeMeterCalibrationBounds("import_draw_converting_watts")}`,
        meterCalibrationInput("import_draw_converting_watts")
      ),
      f(
        ["meter_calibration", "import_draw_pass_through_watts"],
        "Inverter draw while passing the grid through",
        `While importing with the converter idle (the battery idle and the house straight on the grid, e.g. with the battery empty), the meter counts this much more than the reading. Measured 96–112 W. Higher makes those hours cost more in the settlement, and an emptied battery more costly to the planner. Like the draw above, applies to readings from now on; recorded quarters keep their calibration. ${describeMeterCalibrationBounds("import_draw_pass_through_watts")}`,
        meterCalibrationInput("import_draw_pass_through_watts")
      ),
      f(
        ["meter_calibration", "import_watts_per_kw_squared"],
        "Import loss growing with power",
        `On top of either draw, the import gap grows with the square of the power: at 2.5, a 14.5 kW buy window adds another ~525 W (the meter counted ~747 W more than the reading in all, ×1.051) and 5 kW another 60 W. Higher makes big buy windows dearer in the settlement and to the planner. Like the draw above, applies to readings from now on; recorded quarters keep their calibration. ${describeMeterCalibrationBounds("import_watts_per_kw_squared")}`,
        meterCalibrationInput("import_watts_per_kw_squared")
      ),
      f(
        ["meter_calibration", "feed_in_setpoint_shortfall_watts"],
        "Feed-in limit vs reading (planner)",
        `Planner only. The planner works with the feed-in limit it sets, but the inverter's reading sits about this far below it: the 350 W night feed reads ~250 W and a 10 kW sell ~9.88 kW. Not subtracted where the inverter's 15 kW rating less the house is what caps a sell, since the reading matches there. Together with the export draw it's why the planner credits a 300 W night feed with about nothing. Higher credits feeding at a limit with less. Applies from the next plan. ${describeMeterCalibrationBounds("feed_in_setpoint_shortfall_watts")}`,
        meterCalibrationInput("feed_in_setpoint_shortfall_watts")
      ),
      f(
        ["meter_calibration", "apply_to_planner"],
        "Planner credits at the meter",
        "On, the planner credits its revenue at what the meter counts, like the settlement: the night feed earns about nothing, sells ~3 % less, grid charging costs the inverter's draw on top. Off, it plans on the inverter's reading as before the calibration; the settlement and the live meter-equivalent fields stay calibrated either way. On 300 random plans it changed about half of them and was about neutral at the meter (−0.09 SEK per plan): the buy margins were tuned on the old, optimistic credits, so trades that only cleared them there drop out. Applies from the next plan run."
      ),
    ],
  },
  {
    id: "current",
    title: "Current sensors",
    description: "The two hall-effect sensors on the battery cables — sensor 2 (positive pole) feeds the Ah ledger.",
    rootKeys: ["current_measuring"],
    fields: [
      f(
        ["current_measuring", "enabled"],
        "Sensors enabled",
        "Read the i2c hall sensors at all. Debug flag — leave on."
      ),
      f(["current_measuring", "zero_current_millivolts"], "Sensor 1 zero point", "Sensor 1 output at 0 A.", {
        unit: "mV",
      }),
      f(["current_measuring", "millivolts_per_ampere"], "Sensor 1 scale", "Sensor 1 output change per ampere.", {
        unit: "mV/A",
      }),
      f(
        ["current_measuring", "zero_current_millivolts2"],
        "Sensor 2 zero point",
        "Sensor 2 (positive pole, feeds the Ah ledger) output at 0 A.",
        { unit: "mV" }
      ),
      f(["current_measuring", "millivolts_per_ampere2"], "Sensor 2 scale", "Sensor 2 output change per ampere.", {
        unit: "mV/A",
      }),
      f(["current_measuring", "average_over_time_ms"], "Averaging window", "Window for the smoothed current value.", {
        unit: "ms",
      }),
      f(["current_measuring", "rate_constant"], "Rate constant", "Legacy smoothing constant for derived rates.", {}),
      f(["current_measuring", "table"], "InfluxDB table", "Where raw current readings are written."),
    ],
  },
  {
    id: "thermometers",
    title: "Thermometers",
    description: "Names for the 1-wire temperature sensors, how often they're read and where their history goes.",
    rootKeys: ["thermometers", "temperature_saving"],
    fields: [
      f(
        ["thermometers"],
        "Sensor labels",
        "Readings appear under these names everywhere (dashboard, alerts, history).",
        {
          map: {
            keyLabel: "Device id",
            keyKind: "text",
            addLabel: "+ Thermometer",
            addPrompt: "1-wire device id (e.g. 28-00000e8d0b6a):",
            columns: [],
            valueLabel: "Label",
            newEntryValue: () => "",
          },
        }
      ),
      f(
        ["temperature_saving", "thermometer_sweep_interval_seconds"],
        "Sweep interval",
        `How often all thermometers are read, from the start of one sweep to the start of the next. A sweep runs one 12-bit conversion on every probe at once (~0.75 s) and then reads all of them, about 1.2 s in total, so 0 or anything shorter than that sweeps back to back: each sweep starts as soon as the previous one ends, and they never overlap. Without the bulk read, every probe converts on its own and a sweep takes ~11 s. Shorter means fresher temperatures and quicker temperature alerts, but more InfluxDB rows (one per probe per sweep), more MQTT and live-page traffic, more CPU for the bus's bit-banged reads, and near-continuous conversions warm each probe by a few tenths of a degree. Longer delays the battery and cooling-outlet alerts by up to one interval, which is why it stops at 60 s: the battery P1 is then at most about a minute late. Stale thermometers waits at least three intervals. A single probe that stops reading pages after the silent-probe delay below or after three failed sweeps, whichever is later. Applies from the next sweep. ${describeSweepSettingBounds("thermometer_sweep_interval_seconds")}`,
        sweepSettingInput("thermometer_sweep_interval_seconds")
      ),
      f(
        ["temperature_saving", "thermometer_silent_page_after_minutes"],
        "Silent probe alert after",
        `P2 when one thermometer has given no reading since its last good one for this long or for three failed sweeps in a row, whichever is later (so one failed sweep at a long interval can't page). Stale thermometers only fires once every probe is quiet, so without this a single dark battery probe goes unnoticed (cell_5 was dark for 40 min in October 2026). A probe stuck at its 85 °C power-on value counts as silent. Shorter pages sooner, but also on a passing run of read errors; longer leaves a dark probe unnoticed longer. Applies from the next sweep. ${describeSweepSettingBounds("thermometer_silent_page_after_minutes")}`,
        sweepSettingInput("thermometer_silent_page_after_minutes")
      ),
      f(
        ["temperature_saving", "thermometer_bulk_retry_interval_seconds"],
        "Bulk read retry",
        `While the bulk read (one conversion for all probes) fails, for example without its udev permission rule or on a kernel that ignores the trigger, sweeps read probe by probe with a conversion each (~11 s per sweep) and try the bulk read again this often. Shorter gets back to fast sweeps sooner once the cause is fixed, but each failed try can add about a second to its sweep. The outage is warned about once, and its end is logged. Applies from the next sweep. ${describeSweepSettingBounds("thermometer_bulk_retry_interval_seconds")}`,
        sweepSettingInput("thermometer_bulk_retry_interval_seconds")
      ),
      f(["temperature_saving", "database"], "History database", "InfluxDB database temperature history is written to."),
      f(["temperature_saving", "table"], "History table", "InfluxDB table temperature history is written to."),
    ],
  },
  {
    id: "connections",
    title: "Inverter & connections",
    description: "How the controller talks to the inverter and the outside world. Rarely touched.",
    rootKeys: ["usb_parameter_setting", "mqtt_host"],
    fields: [
      f(
        ["usb_parameter_setting", "min_seconds_between_setting_changes"],
        "Time between setting changes",
        `How long the AC charging current (MUCHGC) and the feed-in limit (GPMP) each keep a target before the next change is written. During a buy window the charging current follows the house load, and without a pause it was rewritten every ~14 s over 1–2 A of noise. In the evening of 2026-10-27 that coincided with the inverter dropping off the grid five times ("AC input island"). Never held: a buy window starting or ending (the end's 10 A step-down included), feeding switching between solar only, the battery and selling, switching AC charging or feeding on or off, the first value after a restart, and a large charging-current decrease (next setting). Longer means fewer writes, but a higher target (more charging, a peak boost) arrives later, and a small decrease can keep the charging current up to the next setting's amount too high for that long (longer while a load keeps creeping up). It can't go below 15 s: since the quiet gap after each write is gone (#52) nothing else spaces these writes, and a target that changes and changes back faster than the inverter commits and the controller reads it back would look like a setting that never applied and page; a smaller value is raised to 15 s with a warning. Applies at once. ${describeThrottleSettingBounds("min_seconds_between_setting_changes")}`,
        throttleSettingInput("min_seconds_between_setting_changes")
      ),
      f(
        ["usb_parameter_setting", "ac_charging_current_immediate_decrease_amps"],
        "Charging decrease written at once",
        `A charging current target at least this many amps (battery side) below the last one is written straight away, ignoring the time between changes, so a load coming on during a buy window (the EV, a kettle) can never overload a phase. Smaller decreases wait like increases. The charging current then always stays less than this amount above the wanted one, and 10 A is at most about 0.9 A per phase (at a full battery's 57.6 V), so the busiest phase can go that far over the max grid draw. Each held decrease waits at most the time between changes, but while a load creeps up the holds can follow each other: on 2026-10-27 the overshoot peaked at 8 A and back-to-back holds lasted up to 82 s. Lower lets more of the noise through as writes. 0 writes every decrease at once. Higher lets a bigger overshoot wait, so it stops at 30 A (about 2.7 A per phase). Applies at once. ${describeThrottleSettingBounds("ac_charging_current_immediate_decrease_amps")}`,
        throttleSettingInput("ac_charging_current_immediate_decrease_amps")
      ),
      f(
        ["usb_parameter_setting", "poll_values_interval_seconds"],
        "Settings poll interval",
        "How often the inverter's settings are read back outside of writes. Each write is read back on its own from 9 s after it, every 4 s, until it shows, with an alert if it hasn't after 55 s — or, for a setting whose newer writes kept replacing the check, once its readback hasn't changed for 60 s since one of them.",
        { unit: "s" }
      ),
      f(
        ["mqtt_host"],
        "MQTT broker",
        "Broker the controller publishes inverter telemetry, temperatures and SOC to (telegraf feeds them into InfluxDB)."
      ),
    ],
  },
  {
    id: "influxdb",
    title: "InfluxDB",
    description: "The time-series database (on the Mac mini) that power history is read from and written to.",
    rootKeys: ["influxdb"],
    fields: [
      f(["influxdb", "host"], "Host", "InfluxDB server address."),
      f(["influxdb", "database"], "Database", "Database name for power history."),
      f(["influxdb", "username"], "Username", "InfluxDB login."),
      f(["influxdb", "password"], "Password", "InfluxDB login password.", { secret: true }),
    ],
  },
];

/** Sentence-case a snake_case key for config leaves that have no meta entry yet. */
export function autoLabelForKey(key: string): string {
  const spaced = key.replaceAll("_", " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
