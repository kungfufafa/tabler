import type { Value } from "@/lib/ipc/bindings/Value";

export const ES_ARRAY_PROJECTION = "esArrayProjection";

/** A flattened field from one or more array elements, with no single edit target. */
export function isEsArrayProjection(value: Value | undefined): boolean {
  return value?.t === "other" && value.v.ty === ES_ARRAY_PROJECTION;
}

/** Preserve the projection's JSON array when copying or exporting the displayed data. */
export function esArrayProjectionAsJson(value: Value): Value {
  return value.t === "other" && isEsArrayProjection(value) ? { t: "json", v: value.v.text } : value;
}
