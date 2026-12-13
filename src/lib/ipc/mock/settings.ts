import { mockError, registerMock } from "./transport";

/**
 * In-memory stand-in for the app DB `settings` table (key → JSON value). Mirrors the Rust side:
 * `get_settings` returns every key, `set_setting` with `null` deletes the key.
 */
const settings = new Map<string, unknown>();

/** Values cross the IPC boundary as JSON; cloning keeps callers from mutating stored state. */
const clone = (v: unknown): unknown => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

export function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => equalJson(value, right[index]))
    );
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null)
    return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) => key === rightKeys[index] && equalJson(leftRecord[key], rightRecord[key]),
    )
  );
}

registerMock("get_settings", () =>
  Object.fromEntries([...settings].map(([k, v]) => [k, clone(v)])),
);

export function getMockSetting(key: string): unknown {
  return clone(settings.get(key));
}

export function setMockSetting(key: string, value: unknown): void {
  if (value === null || value === undefined) settings.delete(key);
  else settings.set(key, clone(value));
}

registerMock("set_setting", ({ key, value }) => {
  if (typeof key !== "string" || key.length === 0)
    mockError("INVALID_INPUT", "setting key required");
  setMockSetting(key, value);
  return null;
});

registerMock("compare_and_set_settings", ({ expected, values }) => {
  if (
    typeof expected !== "object" ||
    expected === null ||
    Array.isArray(expected) ||
    typeof values !== "object" ||
    values === null ||
    Array.isArray(values)
  )
    mockError("INVALID_INPUT", "settings compare-and-set maps required");
  const expectedRecord = expected as Record<string, unknown>;
  const valuesRecord = values as Record<string, unknown>;
  const expectedKeys = Object.keys(expectedRecord).sort();
  const valueKeys = Object.keys(valuesRecord).sort();
  if (
    expectedKeys.length !== valueKeys.length ||
    expectedKeys.some((key, i) => key !== valueKeys[i])
  )
    mockError("INVALID_INPUT", "settings compare-and-set keys must match");
  if (
    expectedKeys.some(
      (key) => !equalJson(settings.has(key) ? settings.get(key) : null, expectedRecord[key]),
    )
  )
    return false;
  for (const [key, value] of Object.entries(valuesRecord)) setMockSetting(key, value);
  return true;
});

/** Test helper: wipe the in-memory settings. */
export function resetMockSettings(): void {
  settings.clear();
}
