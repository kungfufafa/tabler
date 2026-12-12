import type { WorkspacePlan } from "./bindings/WorkspacePlan";
import { sameDdlPlan } from "./ddlPlan";

export const WORKSPACE_PLAN_CHANGED = {
  code: "WORKSPACE_PLAN_CHANGED",
  message: "The SQL preview changed. Review the new preview and confirm again.",
} as const;

/** Only successful plans with the same groups in the same order can share an approval. */
export function sameWorkspacePlan(reviewed: WorkspacePlan, fresh: WorkspacePlan): boolean {
  return (
    reviewed.atomic === fresh.atomic &&
    reviewed.groups.length === fresh.groups.length &&
    reviewed.groups.every((group, index) => {
      const next = fresh.groups[index]!;
      return group.error === null && next.error === null && sameDdlPlan(group, next);
    })
  );
}
