import { TagPill } from "@/features/connections/badges";
import { useProfiles } from "@/features/connections/useConnections";
import { databaseLabel } from "@/app/connectionLabels";
import { useConnectionsStore } from "@/stores/connections";

/** "Local · app · public.users" for toasts: where an import went. */
export function importTargetText(
  connectionId: string,
  schema?: string | null,
  table?: string | null,
): string {
  const info = useConnectionsStore.getState().byId[connectionId]?.info;
  if (!info) return "";
  const db = databaseLabel(info);
  const where = [schema, table].filter(Boolean).join(".");
  return ["Into " + info.name + (db ? ` : ${db}` : ""), where].filter(Boolean).join(" · ");
}

/**
 * Muted "Into <connection> [tag] : <database> · schema.table" line of the import dialogs, so it is
 * clear which connection File ▸ Import writes to.
 */
export function ImportTarget({
  connectionId,
  schema,
  table,
}: {
  connectionId: string;
  schema?: string | null;
  table?: string | null;
}) {
  const info = useConnectionsStore((s) => s.byId[connectionId]?.info);
  const profiles = useProfiles();
  if (!info) return null;
  const tag = profiles.data?.find((p) => p.id === info.profileId)?.options.tag ?? null;
  const db = databaseLabel(info);
  const where = [schema, table].filter(Boolean).join(".");
  return (
    <span
      data-slot="import-target"
      className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs"
    >
      <span className="shrink-0">Into</span>
      <span className="text-foreground truncate font-medium">{info.name}</span>
      {tag && <TagPill tag={tag} />}
      {db && <span className="shrink-0">: {db}</span>}
      {where && <span className="truncate font-mono">· {where}</span>}
    </span>
  );
}
