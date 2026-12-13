import { ChevronDown, ChevronsUpDown, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { capsOf, connectionDialect } from "@/lib/caps";
import { runNew, type ObjectContext } from "@/features/objects/actions";
import { plusMenu, settingsEntries } from "@/features/objects/menu";
import {
  DropdownMenuEntries,
  ObjectDropdownMenuContent,
  ObjectMenu,
} from "@/features/objects/MenuEntries";
import { PG_SYSTEM_SCHEMAS, useSystemSchemas } from "@/features/objects/queries";
import { TableDialogs, type TableDialogState } from "@/features/structure/TableDialogs";
import { shortcutFor, useKeymapVersion } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { pinScope } from "@/stores/pins";
import { setSidebarOption, useSidebarPrefs } from "./sidebarPrefs";
import { useCurrentSchema, useSchemas } from "./useSchemaTree";
import { useSidebarSettings } from "./useSidebarSettings";

const iconButton =
  "text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground focus-visible:ring-sidebar-ring flex h-6 shrink-0 items-center justify-center gap-1 rounded-md px-1 transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset";

/**
 * The schema switcher at the bottom (TablePlus): PostgreSQL schemas (plus the system schemas when
 * "Show System Schemas" is on, which its menu toggles too), SQLite's attached databases (main,
 * temp, …; shown only when there is more than one).
 */
export function SchemaPicker({ connection }: { connection: OpenConnection }) {
  const id = connection.info.connectionId;
  const driver = connection.info.driver;
  const schemas = useSchemas(id);
  const showSystemPref = useSidebarPrefs((s) => s.options.showSystemSchemas);
  const showSystem = showSystemPref && driver === "postgres";
  const system = useSystemSchemas(id, showSystem);
  const current = useCurrentSchema(id);
  const setCurrentSchema = useConnectionsStore((s) => s.setCurrentSchema);
  // Hiding the system schemas while one is shown goes back to the default schema.
  useEffect(() => {
    if (!showSystem && current !== null && PG_SYSTEM_SCHEMAS.includes(current))
      setCurrentSchema(id, null);
  }, [showSystem, current, id, setCurrentSchema]);
  // One namespace only: nothing to switch between.
  if (capsOf(connection.info).namespaces.schemas === "single") return null;
  if (driver !== "postgres" && driver !== "sqlite") return null;
  if (!schemas.data) return null;
  const list = [...schemas.data];
  if (showSystem)
    for (const s of system.data ?? []) if (!list.some((x) => x.name === s.name)) list.push(s);
  // PostgreSQL keeps it for its "Show System Schemas" toggle.
  if (list.length < 2 && driver !== "postgres") return null;
  const label = driver === "sqlite" ? "Attached database" : "Schema";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={label}
        title={label}
        className={cn(iconButton, "max-w-40 min-w-0 px-2 text-xs")}
      >
        <span className="truncate">{current ?? label}</span>
        <ChevronsUpDown aria-hidden className="size-3.5 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="max-h-80 min-w-44">
        <DropdownMenuRadioGroup
          value={current ?? ""}
          onValueChange={(v) => setCurrentSchema(id, v)}
        >
          {list.map((s) => (
            <DropdownMenuRadioItem
              key={s.name}
              value={s.name}
              className={cn(PG_SYSTEM_SCHEMAS.includes(s.name) && "text-muted-foreground")}
            >
              {s.name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {driver === "postgres" && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              checked={showSystemPref}
              onCheckedChange={(v) => setSidebarOption("showSystemSchemas", v === true)}
            >
              Show System Schemas
            </DropdownMenuCheckboxItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The sidebar's bottom bar (TablePlus for Windows: a dim "+ ⌄" at the bottom left, no rule above
 * it): "+" (New Table… … New Schema…, New Query, Settings ▸) and the schema picker. The view
 * options moved to the sliders button beside the item search.
 */
export function SidebarFooter({ connection }: { connection: OpenConnection }) {
  // Read at render: the user can remap it (Settings ▸ Shortcuts).
  useKeymapVersion();
  const newQueryCombo = shortcutFor("tab.new-query");
  const { settings, set } = useSidebarSettings(connection);
  const lazy = settings.lazyLoad === true;
  const currentSchema = useCurrentSchema(connection.info.connectionId);
  const [dialog, setDialog] = useState<{ connectionId: string; state: TableDialogState } | null>(
    null,
  );
  const { driver, readOnly, connectionId } = connection.info;
  // The table dialog writes a core dialect's DDL: none for another session.
  const dialect = connectionDialect(connection.info);
  const ctx: ObjectContext = {
    connectionId,
    driver,
    readOnly,
    schema: currentSchema,
    pinScope: pinScope(connection.info.profileId, connection.info.currentDatabase),
  };
  const settingItems = settingsEntries(driver, settings, set);
  const plus = plusMenu(
    driver,
    readOnly,
    settingItems,
    {
      newItem: (what) =>
        runNew(
          ctx,
          what,
          // Without the dialog (another driver), New ▸ Table… says it is not available.
          dialect
            ? () => setDialog({ connectionId, state: { kind: "create", schema: currentSchema } })
            : undefined,
        ),
    },
    newQueryCombo,
    capsOf(connection.info).features,
    dialect,
  );
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 px-2">
      <ObjectMenu kind="dropdown">
        <DropdownMenuTrigger
          className={cn(iconButton, "text-muted-foreground/75 gap-[11px]")}
          aria-label="New item"
          title="New item"
        >
          <Plus aria-hidden className="size-3.5" />
          <ChevronDown aria-hidden className="size-3.5" />
        </DropdownMenuTrigger>
        <ObjectDropdownMenuContent side="top" align="start" className="w-56">
          <DropdownMenuEntries entries={plus} />
        </ObjectDropdownMenuContent>
      </ObjectMenu>
      <div className="ml-auto flex min-w-0 justify-end">
        {/* Lazy load lists the schemas in the tree itself. */}
        {!lazy && <SchemaPicker connection={connection} />}
      </div>
      {/* Their SQL is a core dialect's: none for other drivers. */}
      {dialect && dialog && (
        <TableDialogs
          key={dialog.connectionId}
          connectionId={connectionId}
          dialect={dialect}
          state={dialog.state}
          onClose={() => setDialog((current) => (current === dialog ? null : current))}
        />
      )}
    </div>
  );
}
