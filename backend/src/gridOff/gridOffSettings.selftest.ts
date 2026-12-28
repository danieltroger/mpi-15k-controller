/**
 * Self-test of the grid-off switch's knobs (gridOffSettings.ts): the defaults, the correction of a value outside its
 * bounds, the lead's fractions and floor, and that an older config.json picks up a missing knob's default. Run from
 * backend/ with:
 *   yarn node src/gridOff/gridOffSettings.selftest.ts
 */
import process from "process";
import { default_config, mergeWithDefaults } from "../config/config.ts";
import type { Config } from "../config/config.types.ts";
import { DEFAULT_GRID_OFF_SETTINGS, effectiveGridOffSettings } from "./gridOffSettings.ts";

const fails: string[] = [];
function check(name: string, condition: boolean, detail = "") {
  console.log(`${condition ? "PASS" : "FAIL"}: ${name} ${detail}`);
  if (!condition) fails.push(name);
}

{
  const { settings: defaults, corrections } = effectiveGridOffSettings(DEFAULT_GRID_OFF_SETTINGS);
  check(
    "the defaults (10 %, 5 %, 3 min, 5 s, 60 s, 3 min, polling on) pass uncorrected",
    defaults.min_soc_percent === 10 &&
      defaults.switch_on_soc_margin_percent === 5 &&
      defaults.reconnect_before_window_minutes === 3 &&
      defaults.shutdown_wait_seconds === 5 &&
      defaults.min_seconds_between_switches === 60 &&
      defaults.stuck_p1_after_minutes === 3 &&
      defaults.poll_machine_model &&
      corrections.length === 0
  );
  check(
    "a missing section takes the defaults, with a correction each",
    effectiveGridOffSettings(undefined).settings.min_soc_percent === 10 &&
      effectiveGridOffSettings(undefined).corrections.length === 11
  );
  const clamped = effectiveGridOffSettings({
    ...DEFAULT_GRID_OFF_SETTINGS,
    min_soc_percent: 2,
    reconnect_before_window_minutes: "soon",
    shutdown_wait_seconds: 600,
  });
  check(
    "out-of-bounds knobs are clamped, a non-number falls back, each with a correction",
    clamped.settings.min_soc_percent === 5 &&
      clamped.settings.reconnect_before_window_minutes === 3 &&
      clamped.settings.shutdown_wait_seconds === 20 &&
      clamped.corrections.length === 3
  );
}
{
  const leadOf = (configured: number) =>
    effectiveGridOffSettings({ ...DEFAULT_GRID_OFF_SETTINGS, reconnect_before_window_minutes: configured });
  check(
    "the lead takes 1.5 min as it is, goes down to 1 min, and no further",
    leadOf(1.5).settings.reconnect_before_window_minutes === 1.5 &&
      leadOf(1.5).corrections.length === 0 &&
      leadOf(1).settings.reconnect_before_window_minutes === 1 &&
      leadOf(1).corrections.length === 0 &&
      leadOf(0).settings.reconnect_before_window_minutes === 1 &&
      leadOf(0).corrections.length === 1
  );
}
{
  const merged = mergeWithDefaults({} as Partial<Config>);
  check("a config.json without grid_off gets the defaults", merged.grid_off.min_soc_percent === 10);
  const partial = mergeWithDefaults({ grid_off: { min_soc_percent: 20 } } as unknown as Partial<Config>);
  check(
    "grid_off merges key by key",
    partial.grid_off.min_soc_percent === 20 &&
      partial.grid_off.reconnect_before_window_minutes === default_config.grid_off.reconnect_before_window_minutes
  );
}

console.log(
  `\n${fails.length ? `${fails.length} FAILED: ${fails.join(", ")}` : "all gridOffSettings selftests passed"}`
);
process.exit(fails.length ? 1 : 0);
