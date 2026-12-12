import type { DdlPlan } from "./bindings/DdlPlan";

export const OBJECT_PLAN_CHANGED = {
  code: "OBJECT_PLAN_CHANGED",
  message: "The SQL preview changed. Review the new preview and confirm again.",
} as const;

export function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((text, index) => text === right[index]);
}

export function sameDdlPlan(left: DdlPlan, right: DdlPlan): boolean {
  return (
    left.transactional === right.transactional &&
    sameStrings(left.statements, right.statements) &&
    sameStrings(left.warnings, right.warnings)
  );
}
