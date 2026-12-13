import { createMemo, createSignal, For, getOwner, Show } from "solid-js";
import { getBackendSyncedSignal, sendBackendAction } from "~/helpers/getBackendSyncedSignal";
import { showToastWithMessage } from "~/helpers/showToastWithMessage";
import { useWebSocket } from "~/components/WebSocketProvider";
import { configSet } from "~/helpers/configPatches";
import { useConfigPatcher } from "~/helpers/useConfigPatcher";
import { formatKwh, formatSek, formatShortDateTime, useNowMs } from "~/helpers/format";
import { expectedSpotText } from "~/helpers/expectedSpotText";
import { traderPanelWindows } from "~/helpers/traderPanelWindows";
import type { WsAction } from "../../../backend/src/wsContract.types";

const fmtTime = (iso: string | undefined) => (iso ? formatShortDateTime(iso) : "—");

export function AutoTraderPanel() {
  const [status] = getBackendSyncedSignal("autoTraderStatus");
  const [config] = getBackendSyncedSignal("config");
  const socket = useWebSocket();
  const owner = getOwner()!;
  const [busy, setBusy] = createSignal(false);
  const { sendPatch } = useConfigPatcher();
  const now = useNowMs(30_000);

  const tradingConfig = () => config()?.automatic_trading;
  // The trader's windows that ended in the last day and are still its own in the schedule (greyed), then the
  // last plan's still to come
  const panelWindows = createMemo(() => {
    const currentStatus = status();
    return currentStatus ? traderPanelWindows(currentStatus, config(), now()) : [];
  });
  const anyWindowAhead = () => panelWindows().some(window => !window.ended);

  const runAction = async (action: WsAction, formatResult: (result: string) => string) => {
    setBusy(true);
    try {
      const result = await sendBackendAction(socket, action);
      await showToastWithMessage(owner, () => formatResult(result ?? "ok"));
    } catch (e) {
      await showToastWithMessage(owner, () => `Failed: ${e}`);
    } finally {
      setBusy(false);
    }
  };
  const generateNow = () => runAction("generate_trading_plan", result => `Plan: ${result}`);
  const clearVetoes = () => runAction("clear_trading_vetoes", result => result);

  return (
    <section class="buy-sell-config__section">
      <h2 class="buy-sell-config__subheading">Automatic trading</h2>
      <Show when={status()} fallback={<p class="buy-sell-config__hint">Waiting for backend…</p>}>
        <p class="buy-sell-config__hint">
          {status()!.enabled
            ? `Enabled — plans daily at ${tradingConfig()?.plan_at_local_time ?? "13:10"} when day-ahead prices publish. Next run: ${fmtTime(status()!.next_daily_run_at)}.`
            : "Disabled — the planner writes nothing until enabled."}
          {
            " Windows it creates appear in the schedules below and can be edited or deleted freely — edited windows become yours and are planned around; deleting one blocks trading in that time range. Windows that have ended stay listed for a day."
          }
        </p>

        <Show when={status()!.last_plan}>
          {plan => (
            <>
              <p class="buy-sell-config__meta">
                Last plan: {fmtTime(plan().generated_at)} ({plan().trigger}), horizon until{" "}
                {fmtTime(plan().horizon_end)}. Projected: sell ~{plan().projection.plannedSellKwh} kWh (~
                {plan().projection.estimatedRevenueSek} SEK, baseline {plan().projection.baselineRevenueSek} SEK), min
                SOC {plan().projection.minSocPercent}% at {fmtTime(plan().projection.minSocAt)}.
                <Show when={plan().projection.endEnergyValueSek !== undefined}>
                  {` Value of energy left at plan end: ~${plan().projection.endEnergyValueSek} SEK (not cash, not in the figures above).`}
                </Show>
              </p>
              <Show when={plan().expected_spot}>
                {expectedSpot => <p class="buy-sell-config__meta">{expectedSpotText(expectedSpot())}</p>}
              </Show>
              <Show when={panelWindows().length} fallback={<p class="buy-sell-config__hint">No windows planned.</p>}>
                <div class="buy-sell-config__table-wrap">
                  <table class="buy-sell-config__table">
                    <thead>
                      <tr>
                        <th>What</th>
                        <th>When</th>
                        <th>Power</th>
                        <th>Why</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={panelWindows()}>
                        {window => (
                          <tr classList={{ "buy-sell-config__row--ended": window.ended }}>
                            <td>
                              {`${window.kind === "sell" ? "Sell" : window.hold ? "Hold" : "Buy"}${window.ended ? " · ended" : ""}`}
                            </td>
                            <td>
                              {fmtTime(window.start)} → {fmtTime(window.end)}
                            </td>
                            <td>{window.watts} W</td>
                            <td>{window.reason || "—"}</td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
                <Show when={!anyWindowAhead()}>
                  <p class="buy-sell-config__hint">No windows planned ahead.</p>
                </Show>
              </Show>
              <Show when={plan().notes.length}>
                <p class="buy-sell-config__meta">{plan().notes.join(" · ")}</p>
              </Show>
            </>
          )}
        </Show>

        <Show when={status()!.vetoes?.length}>
          <p class="buy-sell-config__meta">
            Blocked ranges (you deleted planner windows there):{" "}
            {status()!
              .vetoes!.map(v => `${v.kind} ${fmtTime(v.start)}–${fmtTime(v.end)}`)
              .join(", ")}{" "}
            <button
              type="button"
              class="buy-sell-config__btn buy-sell-config__btn--secondary"
              disabled={busy()}
              onClick={() => void clearVetoes()}
            >
              {busy() ? "Working…" : "Unblock & replan"}
            </button>
          </p>
        </Show>
        <Show when={status()!.last_settlement}>
          {settlement => (
            <p class="buy-sell-config__meta">
              Realized {settlement().date}: exported {formatKwh(settlement().export_kwh)}, imported{" "}
              {formatKwh(settlement().import_kwh)} —{" "}
              <b class="buy-sell-config__earn">{formatSek(settlement().realized_revenue_sek, { signed: true })}</b> net
              from the grid (estimated at the utility meter from the inverter's readings, settled{" "}
              {fmtTime(settlement().settled_at)}).
            </p>
          )}
        </Show>
        <Show when={status()!.guard}>
          <p class="buy-sell-config__meta">
            Safety guard {fmtTime(status()!.guard!.last_run_at)}: {status()!.guard!.last_action}
          </p>
        </Show>
        <Show when={status()!.last_error}>
          <p class="buy-sell-config__form-error">
            Last error ({fmtTime(status()!.last_error!.at)}): {status()!.last_error!.message}
          </p>
        </Show>

        <div class="buy-sell-config__toolbar">
          <button
            type="button"
            class="buy-sell-config__btn buy-sell-config__btn--secondary"
            disabled={busy()}
            onClick={() => void generateNow()}
          >
            {busy() ? "Planning…" : "Generate plan now"}
          </button>
          <button
            type="button"
            class={`buy-sell-config__btn buy-sell-config__btn--${status()!.enabled ? "secondary" : "primary"}`}
            onClick={() => void sendPatch(configSet(["automatic_trading", "enabled"], !status()!.enabled))}
          >
            {status()!.enabled ? "Disable automatic trading" : "Enable automatic trading"}
          </button>
        </div>
      </Show>
    </section>
  );
}
