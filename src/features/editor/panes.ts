import type { PinnedResult } from "@/features/results/store";
import type { PlanState, ResultPane } from "@/stores/queryTabs";
import type { ResultSetInfo, RunState } from "./runModel";

/**
 * The pane the results show: the stored choice when it still exists, otherwise the first result
 * set, or the messages.
 */
function resolvePane(
  pane: ResultPane,
  results: readonly ResultSetInfo[],
  plan: PlanState | null,
): ResultPane {
  if (pane === "plan") return plan ? "plan" : (results[0]?.id ?? "messages");
  if (pane === "messages") return "messages";
  return results.some((r) => r.id === pane) ? pane : (results[0]?.id ?? "messages");
}

/** The selected pane and the live result sets that still have their own tab. */
export function resolveResultPanes(
  pane: ResultPane,
  run: RunState | null,
  plan: PlanState | null,
  pins: readonly PinnedResult[],
) {
  const pinnedSources = new Set(pins.map((pin) => pin.sourceId));
  const results = (run?.results ?? []).filter((result) => !pinnedSources.has(result.id));
  const active = resolvePane(pane, results, plan);
  const pin =
    pins.find((item) => item.id === pane) ?? (active === "messages" && !run ? pins[0] : undefined);
  return { active: pin?.id ?? active, results, pin };
}
