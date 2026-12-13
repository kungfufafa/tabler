import { mockError } from "./transport";

/** Match the native wire format before using a rowid in mock SQL or a row lookup. */
export function exactMockRowid(value: number | string): bigint {
  const valid =
    typeof value === "number"
      ? Number.isSafeInteger(value)
      : typeof value === "string" && /^[+-]?[0-9]+$/.test(value);
  if (!valid)
    mockError("INVALID_INPUT", "A rowid must be a safe integer or a signed 64-bit decimal string.");
  const rowid = BigInt(value);
  if (rowid < -9_223_372_036_854_775_808n || rowid > 9_223_372_036_854_775_807n)
    mockError("INVALID_INPUT", "A rowid must fit in a signed 64-bit integer.");
  return rowid;
}
