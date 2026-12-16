import { TagPill } from "@/features/connections/badges";
import { useProfiles } from "@/features/connections/useConnections";
import { databaseLabel } from "@/app/connectionLabels";
import type { ConnectionInfo } from "@/lib/ipc";
import { uiText, useUiText } from "@/lib/i18n/messages";
import type { UiLocale } from "@/lib/i18n/languages";

/** "Local · app · public.users" for toasts: where an import went. */
export function importTargetText(
  info: ConnectionInfo | undefined,
  schema?: string | null,
  table?: string | null,
  locale: UiLocale = "en-US",
): string {
  if (!info) return "";
  const db = databaseLabel(info);
  const where = [schema, table].filter(Boolean).join(".");
  return [uiText("Into {name}", locale, { name: info.name }) + (db ? ` : ${db}` : ""), where]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Muted "Into <connection> [tag] : <database> · schema.table" line of the import dialogs, so it is
 * clear which connection File ▸ Import writes to.
 */
export function ImportTarget({
  info,
  schema,
  table,
}: {
  info: ConnectionInfo | undefined;
  schema?: string | null;
  table?: string | null;
}) {
  const profiles = useProfiles();
  const t = useUiText();
  if (!info) return null;
  const tag = profiles.data?.find((p) => p.id === info.profileId)?.options.tag ?? null;
  const db = databaseLabel(info);
  const where = [schema, table].filter(Boolean).join(".");
  return (
    <span
      data-slot="import-target"
      className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs"
    >
      <span className="shrink-0">{t("Into")}</span>
      <span className="text-foreground truncate font-medium">{info.name}</span>
      {tag && <TagPill tag={tag} />}
      {db && <span className="shrink-0">: {db}</span>}
      {where && <span className="truncate font-mono">· {where}</span>}
    </span>
  );
}
