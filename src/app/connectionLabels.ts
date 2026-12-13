import { cssColor } from "@/features/connections/colors";
import { tagColorOf } from "@/features/connections/tags";
import { CORE_DRIVERS, DESCRIPTORS, driverLabel, mapRecord } from "@/features/drivers/catalog";
import type { ConnectionInfo, ConnectionTag, Driver } from "@/lib/ipc";
import { accentColor, type AccentPreset } from "@/lib/theme";

/** Two-letter badge of a driver (workspace rail). */
export const DRIVER_SHORT: Readonly<Record<Driver, string>> = mapRecord(
  DESCRIPTORS,
  (d) => d.short,
);

/** TablePlus's tag labels and colours (local green, testing blue, …, production red). */
export const TAG_STYLE: Record<ConnectionTag, { label: string; color: AccentPreset }> = {
  local: { label: "LOCAL", color: "green" },
  testing: { label: "TESTING", color: "blue" },
  development: { label: "DEV", color: "purple" },
  staging: { label: "STAGING", color: "orange" },
  production: { label: "PRODUCTION", color: "red" },
};

/** A tag's colour: a built-in's, or a custom tag's (b494; gray when nobody defines it). */
export function tagColor(tag: ConnectionTag): string {
  const builtin = TAG_STYLE[tag];
  return builtin ? accentColor(builtin.color) : cssColor(tagColorOf(tag));
}

/**
 * "PostgreSQL 17.6" / "MySQL 9.6.0" / "MariaDB 11.8.2" / "SQLite 3.54.0" from the server's version
 * string (PostgreSQL's `version()` carries the build platform after the number).
 */
export function serverLabel(info: Pick<ConnectionInfo, "driver" | "serverVersion">): string {
  const raw = info.serverVersion.trim();
  const named = /^(postgresql|mysql|mariadb|sqlite)\s+v?(\d[\w.]*)/i.exec(raw);
  if (named) {
    const product = named[1]!.toLowerCase();
    const name =
      product === "mariadb"
        ? "MariaDB"
        : (CORE_DRIVERS.map(driverLabel).find((n) => n.toLowerCase() === product) ?? named[1]!);
    return `${name} ${named[2]}`;
  }
  const number = /^v?(\d[\w.]*)/.exec(raw)?.[1];
  return number ? `${driverLabel(info.driver)} ${number}` : driverLabel(info.driver);
}

/** SQLite reports a path. Show its file name and retain the path for details. */
export function databaseDisplay({
  driver,
  currentDatabase,
}: Pick<ConnectionInfo, "driver" | "currentDatabase">) {
  const path = driver === "sqlite" ? (currentDatabase ?? undefined) : undefined;
  return { label: path?.split(/[\\/]/).pop() || currentDatabase || "", path };
}

/** The database segment of a connection label. */
export function databaseLabel(info: Pick<ConnectionInfo, "driver" | "currentDatabase">): string {
  return databaseDisplay(info).label;
}
