import { zodResolver } from "@hookform/resolvers/zod";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePlus2,
  FolderOpen,
  Info,
  Link2,
  LoaderCircle,
  Network,
  ScrollText,
  Search,
  ShieldOff,
  Tags,
  X,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Controller,
  useForm,
  type FieldErrors,
  type Resolver,
  type UseFormReturn,
} from "react-hook-form";
import { toast } from "sonner";
import { QuietStatus } from "@/components/QuietLoading";
import { SectionLabel } from "@/components/SectionLabel";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  CORE_DRIVERS,
  DESCRIPTORS,
  isCoreDriver,
  isCoreKind,
  KIND_DESCRIPTORS,
  kindOf,
  SECRET_LABEL,
  visibleKinds,
  type CoreDriver,
} from "@/features/drivers/catalog";
import { PICKER_BADGE, TABLEPLUS_PICKER_ORDER } from "@/features/drivers/pickerTiles";
import { awaitKindUi, useKindUi } from "@/features/drivers/registry";
import type { FormIssue, KindUi, SharedRow } from "@/features/drivers/types";
import { rememberSafeModeLevel } from "@/features/safety/guard";
import { SAFE_MODE_DESCRIPTION, SAFE_MODE_SUMMARY } from "@/features/safety/levels";
import { confirmProtectedChange, protectedChanges } from "@/features/safety/setLevel";
import {
  ipc,
  isMock,
  toIpcError,
  type ConnectionProfile,
  type Driver,
  type DriverDescriptor,
  type MysqlVersion,
  type PasswordMode,
  type SafeModeLevel,
  type SshPasswordMode,
  type SslMode,
  type SslNegotiation,
  type TlsStyle,
} from "@/lib/ipc";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { SECRET_STORE } from "@/lib/platform";
import { useUiText } from "@/lib/i18n/messages";
import { ACCENT_PRESETS } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useAppInfo } from "@/stores/appInfo";
import { getPrefs } from "@/stores/prefs";
import { registerWindowWork } from "@/stores/tabs";
import { writeClipboard } from "@/features/datagrid/clipboard";
import { useDirtyDialogGuard } from "@/hooks/useDirtyDialogGuard";
import { DriverBadge } from "./badges";
import { BootstrapCommandsDialog } from "./BootstrapCommandsDialog";
import { ConnectionUrlDialog } from "./ConnectionUrlDialog";
import {
  accentColor,
  cssColor,
  databaseKind,
  DRIVER_LABEL,
  DRIVERS,
  KIND_LABEL,
  kindDriver,
  type DatabaseKind,
} from "./colors";
import { DatabaseRow } from "./rows/DatabaseRow";
import { FileRow } from "./rows/FileRow";
import { HostPortRow } from "./rows/HostPortRow";
import { ExtraSecretRows, SecretRow } from "./rows/SecretRow";
import { SslRows } from "./rows/SslRows";
import { UserRow } from "./rows/UserRow";
import { CustomColorSwatch } from "./CustomColorSwatch";
import { EditTagsDialog } from "./EditTagsDialog";
import { GroupCombobox } from "./GroupCombobox";
import { knownGroups, useStoredGroups } from "./groups";
import { openConnectionOf, useOpenProfile } from "./openProfile";
import {
  askConnectionPassword,
  handOverPassword,
  isPromptCancelled,
  requestPassword,
} from "./passwordPromptStore";
import {
  CONNECTION_TAGS,
  connectionFormSchema,
  DEFAULT_CONNECT_TIMEOUT_SECS,
  defaultConnectionName,
  defaultUserOf,
  ENCODING_CHOICES,
  DEFAULT_FORM,
  formKind,
  formToProfileInput,
  isDefaultUser,
  mergeUrlIntoForm,
  MYSQL_REMOTE_SOCKET_PLACEHOLDER,
  MYSQL_SOCKET_PLACEHOLDER,
  MYSQL_VERSION_LABEL,
  MYSQL_TLS_VERSIONS,
  MYSQL_VERSIONS,
  OLD_MYSQL_TLS_VERSIONS,
  newProfileForm,
  PASSWORD_MODE_LABEL,
  passwordModesFor,
  profileToForm,
  SAFE_MODE_LABEL,
  SAFE_MODES,
  SQLCIPHER_COMPATIBILITY,
  SSH_PASSWORD_MODES,
  urlToForm,
  type ConnectionFormValues,
} from "./schema";
import { openConnectionUrlDialog, useLauncherPrefs } from "./store";
import { tagColorOf, tagLabel, useCustomTags, type CustomTag } from "./tags";
import type { ParsedConnectionUrl } from "./url";
import {
  hostKeyDeclined,
  useProfiles,
  useSaveProfile,
  useSecretStatus,
  useTestConnection,
} from "./useConnections";

type Form = UseFormReturn<ConnectionFormValues>;

const DEFAULT_PORT: Record<CoreDriver, string> = { postgres: "5432", mysql: "3306", sqlite: "" };

/**
 * SSL modes per driver, in menu order: libpq's names for PostgreSQL, MySQL's for MySQL, and the
 * MariaDB / old MySQL driver's three (Ver. ▸ MariaDB or Old MySQL).
 */
const SSL_MODES: Record<
  Exclude<CoreDriver, "sqlite"> | "mariadb",
  ReadonlyArray<[SslMode, string]>
> = {
  postgres: [
    ["disable", "disable"],
    ["prefer", "prefer"],
    ["require", "require"],
    ["verify-ca", "verify-ca"],
    ["verify-full", "verify-full"],
  ],
  mysql: [
    ["prefer", "PREFERRED"],
    ["disable", "DISABLED"],
    ["require", "REQUIRED"],
    ["verify-ca", "VERIFY-CA"],
    ["verify-full", "VERIFY-IDENTITY"],
  ],
  mariadb: [
    ["prefer", "PREFERRED"],
    ["require", "ENFORCE"],
    ["verify-full", "VERIFY-SERVER-CERT"],
  ],
};

/** MariaDB, SingleStore DB and Old MySQL share the short list (TablePlus's Ver. menu). */
const SHORT_SSL_LIST: readonly MysqlVersion[] = ["mariadb", "singlestore", "old"];

/** The SSL mode list of the form's driver and MySQL version. */
function sslModesOf(driver: Driver, version: MysqlVersion): ReadonlyArray<[SslMode, string]> {
  if (driver !== "mysql") return SSL_MODES.postgres;
  return SHORT_SSL_LIST.includes(version) ? SSL_MODES.mariadb : SSL_MODES.mysql;
}

/**
 * The SSL modes of a database beyond the core ones, by how its driver does TLS (the descriptor's
 * `tls`), where its lane names none of its own (`KindUi.sslModes`); null: nothing to choose.
 */
const TLS_SSL_MODES: Record<TlsStyle, ReadonlyArray<readonly [SslMode, string]> | null> = {
  libpq: SSL_MODES.postgres,
  mysql: SSL_MODES.mysql,
  tds: [
    ["disable", "Off"],
    ["prefer", "Optional"],
    ["require", "Required"],
    ["verify-full", "Required, verify the certificate"],
  ],
  onOff: [
    ["disable", "Off"],
    ["require", "On"],
    ["verify-full", "On, verify the certificate"],
  ],
  https: [
    ["disable", "HTTP"],
    ["require", "HTTPS"],
    ["verify-full", "HTTPS, verify the certificate"],
  ],
  none: null,
};

/** The SSL modes the form of a lane's database offers (null: none). */
function laneSslModes(
  desc: DriverDescriptor,
  ui: KindUi | null | undefined,
): ReadonlyArray<readonly [SslMode, string]> | null {
  return ui?.sslModes !== undefined ? ui.sslModes : TLS_SSL_MODES[desc.tls];
}

/**
 * The SSL mode a lane's form starts on when the form's mode is not on its menu: Off for an on/off
 * switch (those servers listen in plain text unless set up for TLS), else the first mode with TLS
 * (an HTTP API or a cloud service is reached over HTTPS).
 */
function firstSslMode(tls: TlsStyle, modes: ReadonlyArray<readonly [SslMode, string]>): SslMode {
  if (tls === "onOff") return modes[0]![0];
  return (modes.find(([m]) => m !== "disable") ?? modes[0]!)[0];
}

/**
 * The shared rows of a lane's database whose lane gives no form (yet), from its descriptor: where
 * it is (a host, a file or a cloud account), its secret and its TLS.
 */
function descriptorRows(desc: DriverDescriptor): SharedRow[] {
  const ssl: SharedRow[] = desc.tls === "none" ? [] : ["ssl"];
  const secret: SharedRow[] =
    desc.extraSecrets.length > 0 ? ["secret", "extraSecrets"] : ["secret"];
  switch (desc.location) {
    case "file":
      return ["file", ...secret];
    case "cloud":
      return ["user", ...secret, "database"];
    case "host":
      return ["hostPort", "user", ...secret, "database", ...ssl];
  }
}

/**
 * The drivers the form's Driver menu offers: the core three for a core database (one form serves
 * them), else this build's drivers of the same family beyond the core ones (each its own form).
 */
function driverChoices(driver: Driver, built: readonly DatabaseKind[]): readonly Driver[] {
  if (isCoreDriver(driver)) return DRIVERS;
  const family = DESCRIPTORS[driver].family;
  return Object.values(DESCRIPTORS)
    .filter((d) => !isCoreDriver(d.driver) && d.family === family)
    .map((d) => d.driver)
    .filter((d) => d === driver || built.includes(databaseKind(d)));
}

/**
 * The values a database's tile starts its form with: its driver and flavor, its port, an SSL mode
 * its menu offers, and its lane's defaults. Driver params start empty.
 */
function kindValues(
  kind: DatabaseKind,
  ui: KindUi | null,
  ssl: SslMode,
): Partial<ConnectionFormValues> {
  const k = KIND_DESCRIPTORS[kind];
  const values: Partial<ConnectionFormValues> = {
    driver: k.driver,
    pgFlavor: k.pgFlavor,
    port: k.defaultPort === null ? "" : String(k.defaultPort),
  };
  if (!isCoreDriver(k.driver)) {
    values.driverParams = {};
    const desc = DESCRIPTORS[k.driver];
    const modes = laneSslModes(desc, ui);
    if (modes && modes.length > 0 && !modes.some(([m]) => m === ssl))
      values.ssl = firstSslMode(desc.tls, modes);
  }
  return { ...values, ...ui?.defaults?.() };
}

/** The MariaDB / SingleStore / old MySQL list has no DISABLED and no VERIFY-CA: their nearest mode. */
function sslForVersion(ssl: SslMode, version: MysqlVersion): SslMode {
  if (!SHORT_SSL_LIST.includes(version)) return ssl;
  return ssl === "disable" ? "prefer" : ssl === "verify-ca" ? "verify-full" : ssl;
}

/**
 * What Old MySQL changes for TLS: servers of the 5.5 / 5.6 era offer TLS 1.0 / 1.1 only, which
 * the default driver (TLS 1.2 and up) cannot speak. The old driver goes through the system's TLS
 * library, which does, but it cannot send the PEM client certificate.
 */
const OLD_MYSQL_TLS_NOTE =
  "Old MySQL: TLS 1.0 and 1.1 servers are supported (macOS), as are pre-4.1 password hashes. Key… / Cert… are only sent over TLS 1.2 or newer";

const SSL_NEGOTIATION_LABEL: Record<SslNegotiation, string> = {
  postgres: "Postgres",
  direct: "Direct",
};

const SSH_PASSWORD_MODE_LABEL: Record<SshPasswordMode, string> = {
  keychain: PASSWORD_MODE_LABEL.keychain,
  ask: "Ask every time",
  none: "No password",
};

function passwordModeLabel(mode: PasswordMode, text: (message: string) => string): string {
  return mode === "keychain"
    ? `${text("Store in")} ${SECRET_STORE}`
    : text(PASSWORD_MODE_LABEL[mode]);
}

function sshPasswordModeLabel(mode: SshPasswordMode, text: (message: string) => string): string {
  return mode === "keychain"
    ? `${text("Store in")} ${SECRET_STORE}`
    : text(SSH_PASSWORD_MODE_LABEL[mode]);
}

/** "Edit Tags…" at the end of the Tag menu (not a tag). */
const EDIT_TAGS = "__tabler.edit-tags__";

const SQLCIPHER_LABEL: Record<(typeof SQLCIPHER_COMPATIBILITY)[number], string> = {
  "": "Default (SQLCipher 4)",
  "3": "SQLCipher 3",
  "2": "SQLCipher 2",
  "1": "SQLCipher 1",
};

const PASSWORD_HINT: Record<Exclude<PasswordMode, "keychain">, string> = {
  ask: "Asked on every connect; kept in memory while connected",
  none: "Connects without a password",
  command: "The output of the command below, run on every connect; never stored",
};

const PASSWORD_PLACEHOLDER: Record<Exclude<PasswordMode, "keychain">, string> = {
  ask: "Asked when connecting",
  none: "No password",
  command: "From the command",
};

const IAM_COMMAND_EXAMPLE: Record<Exclude<CoreDriver, "sqlite">, string> = {
  postgres:
    "aws rds generate-db-auth-token --hostname mydb.abc.us-east-1.rds.amazonaws.com --port 5432 --username app",
  mysql:
    "aws rds generate-db-auth-token --hostname mydb.abc.us-east-1.rds.amazonaws.com --port 3306 --username app",
};

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** Label column + field column, TablePlus's connection form layout. */
const GRID = "grid grid-cols-[104px_minmax(0,1fr)] items-start gap-x-3 gap-y-2.5";

/** One line of the form: the label on the left (right-aligned), the field with its message. */
function Row({
  label,
  htmlFor,
  error,
  hint,
  children,
  fullWidth = false,
}: {
  label: string;
  htmlFor?: string;
  error?: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
  fullWidth?: boolean;
}) {
  const text = useUiText();
  const shownLabel = text(label);
  const shownError = error ? text(error) : undefined;
  const shownHint = typeof hint === "string" ? text(hint) : hint;
  if (fullWidth) {
    return (
      <div className="col-span-2 flex min-w-0 flex-col gap-1">
        {shownLabel !== "" && (
          <Label htmlFor={htmlFor} className="text-muted-foreground text-xs font-normal">
            {shownLabel}
          </Label>
        )}
        {children}
        {shownError ? (
          <p className="text-error text-xs leading-4">{shownError}</p>
        ) : shownHint ? (
          <p className="text-muted-foreground text-xs leading-4">{shownHint}</p>
        ) : null}
      </div>
    );
  }
  return (
    <>
      <Label
        htmlFor={htmlFor}
        className="text-muted-foreground h-8 justify-end text-right text-xs font-normal"
      >
        {shownLabel}
      </Label>
      <div className="flex min-w-0 flex-col gap-1">
        {children}
        {shownError ? (
          <p className="text-error text-xs leading-4">{shownError}</p>
        ) : shownHint ? (
          <p className="text-muted-foreground text-xs leading-4">{shownHint}</p>
        ) : null}
      </div>
    </>
  );
}

/** An inline block of the form (SSH, Advanced) with a hairline heading. */
function Section({
  title,
  children,
  sectionRef,
}: {
  title: string;
  children: React.ReactNode;
  sectionRef?: React.Ref<HTMLElement>;
}) {
  const text = useUiText();
  return (
    <section ref={sectionRef} aria-label={text(title)} className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <SectionLabel>{text(title)}</SectionLabel>
        <div className="bg-border h-px flex-1" />
      </div>
      <div className={GRID}>{children}</div>
    </section>
  );
}

const SQLITE_FILTERS = [{ name: "SQLite", extensions: ["sqlite", "sqlite3", "db", "db3", "s3db"] }];

async function pickSqliteFile(): Promise<string | null> {
  if (isMock) return window.prompt("Path to SQLite file", "/Users/me/data.sqlite");
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    multiple: false,
    directory: false,
    title: "Open SQLite database",
    filters: SQLITE_FILTERS,
  });
  return typeof picked === "string" ? picked : null;
}

/** Asks where to create a new SQLite database file (save panel). */
async function pickNewSqliteFile(): Promise<string | null> {
  if (isMock) return window.prompt("Create SQLite file at", "/Users/me/database.sqlite");
  const { save } = await import("@tauri-apps/plugin-dialog");
  const picked = await save({
    title: "New SQLite database",
    defaultPath: "database.sqlite",
    filters: SQLITE_FILTERS,
  });
  return typeof picked === "string" ? picked : null;
}

/**
 * "New…": creates the database file, then puts its path in the form. Connecting never creates
 * files, so this is the only way to start from an empty database. An existing file chosen in the
 * save panel is left as it is (never truncated).
 */
async function createSqliteFile(form: Form): Promise<void> {
  const path = (await pickNewSqliteFile())?.trim();
  if (!path) return;
  const { passwordMode, password, sqliteCipherCompatibility } = form.getValues();
  // With an encryption key the new database is encrypted (SQLCipher): the key typed in the form,
  // or, when it is asked every time, asked now.
  let key: string | null = passwordMode === "keychain" && password !== "" ? password : null;
  if (passwordMode === "ask") {
    key = await requestPassword({
      title: "Encryption key of the new database",
      description:
        "The new database is encrypted with this key (SQLCipher). It is asked again on every connect.",
      confirmLabel: "Create",
    });
    if (key === null) return;
  }
  const compatibility = sqliteCipherCompatibility === "" ? null : Number(sqliteCipherCompatibility);
  try {
    await ipc.profiles.createSqliteFile(path, key || null, compatibility);
  } catch (err) {
    toast.error("Could not create the SQLite file", { description: toIpcError(err).message });
    return;
  }
  form.setValue("sqlitePath", path, { shouldValidate: true, shouldDirty: true });
}

async function pickFile(title: string): Promise<string | null> {
  if (isMock) return window.prompt(title, "");
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ multiple: false, directory: false, title });
  return typeof picked === "string" ? picked : null;
}

type SslFileField = "sslKeyPath" | "sslCertPath" | "sslCaPath";

/** TablePlus's "Key…" / "Cert…" / "CA Cert…" buttons: the chosen file's name, and "—" to clear. */
function SslFileButton({
  form,
  field,
  label,
  title,
}: {
  form: Form;
  field: SslFileField;
  label: string;
  title: string;
}) {
  const path = form.watch(field);
  const set = (v: string) =>
    form.setValue(field, v, { shouldDirty: true, shouldValidate: form.formState.isSubmitted });
  return (
    <div className="flex items-center">
      <Button
        type="button"
        variant="outline"
        size="sm"
        title={path ? path : title}
        aria-label={path ? `${label} ${baseName(path)}` : label}
        className={cn("max-w-40", path && "rounded-r-none font-mono text-xs")}
        onClick={async () => {
          const p = await pickFile(title);
          if (p) set(p);
        }}
      >
        <span className="truncate">{path ? baseName(path) : label}</span>
      </Button>
      {path && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`Clear ${label.replace("…", "")}`}
          title="Remove"
          className="-ml-px rounded-l-none px-2"
          onClick={() => set("")}
        >
          —
        </Button>
      )}
    </div>
  );
}

/** The databases whose name contains `query` (all of them for a blank one), in the picker's order. */
export function matchingKinds(kinds: readonly DatabaseKind[], query: string): DatabaseKind[] {
  const q = query.trim().toLowerCase();
  const ordered = [...kinds].sort((a, b) => pickerOrder(a) - pickerOrder(b));
  if (q === "") return ordered;
  return ordered.filter(
    (k) => KIND_LABEL[k].toLowerCase().includes(q) || k.toLowerCase().includes(q),
  );
}

function pickerOrder(kind: DatabaseKind): number {
  const index = TABLEPLUS_PICKER_ORDER.indexOf(kind);
  return index < 0 ? TABLEPLUS_PICKER_ORDER.length : index;
}

/**
 * New connection, step 1: one big tile per database (TablePlus's list; MariaDB apart from MySQL). A click selects, a double-click or ↩ (or the
 * dialog's Create button) goes on to the form; ←/→ move between the tiles.
 */
export function DriverPicker({
  kinds,
  wide = kinds.length > 4,
  value,
  onChange,
  onConfirm,
}: {
  /** The databases this build has that match the search, in the picker's order (up to 20). */
  kinds: readonly DatabaseKind[];
  /**
   * The core four fit one row of big tiles; a fuller build wraps smaller ones (TablePlus's 7-column
   * grid), and ↑/↓ then move by a row. Given by the dialog so a search that leaves few tiles keeps
   * the layout.
   */
  wide?: boolean;
  value: DatabaseKind;
  onChange: (kind: DatabaseKind) => void;
  onConfirm: (kind: DatabaseKind) => void;
}) {
  const tiles = useRef(new Map<DatabaseKind, HTMLButtonElement>());
  const grid = useRef<HTMLDivElement>(null);
  // The selected tile stays in view: the remembered database may sit below the fold, and focus
  // stays where it is (the search field of a full picker).
  useEffect(() => {
    tiles.current.get(value)?.scrollIntoView?.({ block: "nearest" });
  }, [value]);
  const rowStep = () => {
    if (!wide || !grid.current) return 1;
    const columns = getComputedStyle(grid.current).gridTemplateColumns.split(" ").filter(Boolean);
    return Math.max(1, columns.length);
  };
  return (
    <div
      ref={grid}
      role="radiogroup"
      aria-label="Database"
      className={cn(
        "grid",
        wide ? "mx-auto max-w-[43.75rem] grid-cols-7 gap-x-0 gap-y-6" : "grid-cols-4 gap-3",
      )}
    >
      {kinds.length === 0 && (
        <p className="text-muted-foreground col-span-full py-6 text-center text-xs">No matches</p>
      )}
      {kinds.map((d, i) => (
        <button
          key={d}
          ref={(el) => {
            if (el) tiles.current.set(d, el);
            else tiles.current.delete(d);
          }}
          type="button"
          role="radio"
          aria-checked={value === d}
          tabIndex={value === d ? 0 : -1}
          onClick={() => onChange(d)}
          onDoubleClick={() => onConfirm(d)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onConfirm(d);
              return;
            }
            const row = e.key === "ArrowDown" || e.key === "ArrowUp" ? rowStep() : 1;
            const step =
              e.key === "ArrowRight" || e.key === "ArrowDown"
                ? row
                : e.key === "ArrowLeft" || e.key === "ArrowUp"
                  ? -row
                  : 0;
            if (step === 0) return;
            e.preventDefault();
            const next = kinds[(((i + step) % kinds.length) + kinds.length) % kinds.length]!;
            onChange(next);
            tiles.current.get(next)?.focus();
          }}
          className={cn(
            "flex flex-col items-center rounded-sm border text-center transition-colors outline-none",
            wide ? "min-h-[104px] gap-2 px-1.5 py-1" : "gap-3 px-3 pt-6 pb-5",
            "focus-visible:ring-ring/50 focus-visible:ring-2",
            value === d
              ? wide
                ? "border-[#26b7dc]"
                : "border-brand"
              : wide
                ? "hover:bg-row-hover border-transparent"
                : "border-border hover:border-border-strong hover:bg-row-hover",
          )}
        >
          <span
            aria-hidden
            className="flex size-[52px] shrink-0 items-center justify-center rounded-full text-[22px] font-medium text-white"
            style={{ backgroundColor: PICKER_BADGE[d].color }}
          >
            {PICKER_BADGE[d].text}
          </span>
          <span
            className={cn(
              "max-w-full text-center font-medium",
              wide ? "text-[13px] leading-tight" : "text-sm",
            )}
          >
            {PICKER_BADGE[d].label}
          </span>
        </button>
      ))}
    </div>
  );
}

/** "Bootstrap commands…" and a one-line preview of what is set. */
function BootstrapRow({ form, onOpen }: { form: Form; onOpen: () => void }) {
  const text = useUiText();
  const sql = form.watch("startupSql").trim();
  const script = form.watch("bootstrapScript").trim();
  const lines = sql === "" ? [] : sql.split("\n").filter((l) => l.trim() !== "");
  return (
    <Row label="">
      <div className="flex h-8 min-w-0 items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onOpen}>
          <ScrollText aria-hidden /> {text("Bootstrap commands…")}
        </Button>
        {lines.length > 0 && (
          <span
            className="text-muted-foreground min-w-0 truncate font-mono text-xs"
            title={sql}
            data-testid="bootstrap-summary"
          >
            {lines[0]}
            {lines.length > 1 ? ` (+${lines.length - 1} more)` : ""}
          </span>
        )}
        {script !== "" && (
          <span
            className="text-muted-foreground shrink-0 text-xs"
            title={script}
            data-testid="bootstrap-script-summary"
          >
            {lines.length > 0 ? "· " : ""}+ shell script
          </span>
        )}
      </div>
    </Row>
  );
}

/** The Tag menu: the built-ins, the custom tags, and the form's tag when nobody defines it. */
function tagOptions(current: string | null, custom: readonly CustomTag[]): string[] {
  const out: string[] = [...CONNECTION_TAGS, ...custom.map((t) => t.name)];
  if (current && !out.some((t) => t.toLowerCase() === current.toLowerCase())) out.push(current);
  return out;
}

/** Tabler-only organization and driver controls, kept under Advanced in the compact native form. */
function ConnectionMetaFields({
  form,
  groups,
  built,
  onSwitchKind,
}: {
  form: Form;
  groups: readonly string[];
  built: readonly DatabaseKind[];
  onSwitchKind: (kind: DatabaseKind) => void;
}) {
  const { control, formState, getValues, setValue, watch } = form;
  const text = useUiText();
  const errors = formState.errors;
  const uid = useId();
  const chosen = watch("driver");
  const driver: CoreDriver = isCoreDriver(chosen) ? chosen : "postgres";
  const choices = driverChoices(chosen, built);

  return (
    <>
      <Row label="Group" htmlFor={`${uid}-group`} error={errors.group?.message}>
        <Controller
          control={control}
          name="group"
          render={({ field }) => (
            <GroupCombobox
              id={`${uid}-group`}
              value={field.value}
              onChange={field.onChange}
              onBlur={field.onBlur}
              groups={groups}
              placeholder="Optional, e.g. Clients / Acme"
              invalid={errors.group !== undefined}
            />
          )}
        />
      </Row>
      <Row label="Driver" htmlFor={`${uid}-driver`}>
        <div className="flex items-center gap-2">
          <Controller
            control={control}
            name="driver"
            render={({ field }) => (
              <Select
                value={field.value}
                onValueChange={(v) => {
                  const other = choices.find((d) => d === v && !isCoreDriver(d));
                  if (other) {
                    onSwitchKind(databaseKind(other));
                    return;
                  }
                  const next = CORE_DRIVERS.find((d) => d === v);
                  if (!next) return;
                  const port = getValues("port").trim();
                  field.onChange(next);
                  if (next !== "sqlite" && (port === "" || port === "5432" || port === "3306"))
                    setValue("port", DEFAULT_PORT[next]);
                  if (isDefaultUser(getValues("user")))
                    setValue("user", defaultUserOf(databaseKind(next)));
                }}
              >
                <SelectTrigger id={`${uid}-driver`} className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {choices.map((d) => (
                    <SelectItem key={d} value={d}>
                      {DRIVER_LABEL[d]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
          {driver === "mysql" && (
            <>
              <Label
                htmlFor={`${uid}-version`}
                className="text-muted-foreground shrink-0 text-xs font-normal"
              >
                Ver.
              </Label>
              <Controller
                control={control}
                name="mysqlVersion"
                render={({ field }) => (
                  <Select
                    value={field.value}
                    onValueChange={(v) => {
                      const version = v as MysqlVersion;
                      const savedTlsVersions = getValues("driverParams").mysqlTlsVersions;
                      const hasClientCertificate =
                        getValues("sslKeyPath").trim() !== "" ||
                        getValues("sslCertPath").trim() !== "";
                      field.onChange(version);
                      setValue("ssl", sslForVersion(getValues("ssl"), version), {
                        shouldDirty: true,
                      });
                      if (
                        version === "old" &&
                        field.value !== "old" &&
                        !formState.dirtyFields.mysqlTlsVersions &&
                        !Array.isArray(savedTlsVersions) &&
                        !hasClientCertificate
                      )
                        setValue("mysqlTlsVersions", OLD_MYSQL_TLS_VERSIONS, {
                          shouldDirty: true,
                        });
                    }}
                  >
                    <SelectTrigger id={`${uid}-version`} className="w-40">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MYSQL_VERSIONS.map((m) => (
                        <SelectItem key={m} value={m}>
                          {text(MYSQL_VERSION_LABEL[m])}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </>
          )}
        </div>
      </Row>
    </>
  );
}

function GeneralFields({
  form,
  kindUi,
  built,
  hasStoredPassword,
  groups,
  onBootstrap,
  onEditTags,
  onSwitchKind,
  windowMode,
}: {
  form: Form;
  /** The lane form of the form's database: null for a core one, undefined while it loads. */
  kindUi: KindUi | null | undefined;
  /** The databases this build has. */
  built: readonly DatabaseKind[];
  hasStoredPassword: boolean;
  /** Existing group names, suggested in the Group field. */
  groups: readonly string[];
  onBootstrap: () => void;
  onEditTags: () => void;
  /** Driver ▸ another database with a form of its own (a lane's). */
  onSwitchKind: (kind: DatabaseKind) => void;
  windowMode: boolean;
}) {
  const { register, control, formState, watch, setValue } = form;
  const text = useUiText();
  const customTags = useCustomTags();
  const mysqlVersion = watch("mysqlVersion");
  const errors = formState.errors;
  const uid = useId();
  const chosen = watch("driver");
  // A lane's database has its own rows; the core rows below read a core driver.
  const lane = !isCoreDriver(chosen);
  const driver: CoreDriver = isCoreDriver(chosen) ? chosen : "postgres";
  const kind = formKind({ driver: chosen, mysqlVersion, pgFlavor: watch("pgFlavor") });
  const kindFacts = KIND_DESCRIPTORS[kind];
  const clearPassword = watch("clearPassword");
  const passwordMode = watch("passwordMode");
  const ssl = watch("ssl");
  const sqlite = driver === "sqlite";
  const mysqlWindowFields = windowMode && driver === "mysql";
  const keychain = passwordMode === "keychain";
  const socket = driver === "mysql" && watch("useSocket");
  const socketOverSsh = socket && watch("sshEnabled");
  /** MySQL "Use socket": swaps Host / Port for the socket path. */
  const socketToggle = driver === "mysql" && (
    <label className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap">
      <Controller
        control={control}
        name="useSocket"
        render={({ field }) => (
          <Checkbox
            checked={field.value}
            onCheckedChange={(v) => field.onChange(v === true)}
            aria-label={text("Use socket")}
          />
        )}
      />
      {text("Use socket")}
    </label>
  );
  const sslKeys =
    ssl !== "disable" ||
    [watch("sslKeyPath"), watch("sslCertPath"), watch("sslCaPath")].some((p) => p.trim() !== "");
  const tagPicker = (
    <Controller
      control={control}
      name="tag"
      render={({ field }) => (
        <Select
          value={field.value ?? ""}
          onValueChange={(v) => {
            if (v === EDIT_TAGS) onEditTags();
            else field.onChange(v);
          }}
        >
          <SelectTrigger id={`${uid}-tag`} className={windowMode ? "w-32" : "w-36"}>
            <SelectValue placeholder={text("None")} />
          </SelectTrigger>
          <SelectContent>
            {tagOptions(field.value, customTags).map((t) => (
              <SelectItem key={t} value={t}>
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full"
                  style={{ background: cssColor(tagColorOf(t, customTags)) }}
                />
                <span className="truncate">{tagLabel(t)}</span>
              </SelectItem>
            ))}
            <SelectSeparator />
            <SelectItem value={EDIT_TAGS}>
              <Tags aria-hidden className="size-3.5" />
              {text("Edit Tags…")}
            </SelectItem>
          </SelectContent>
        </Select>
      )}
    />
  );
  const statusColors = (
    <Controller
      control={control}
      name="color"
      render={({ field }) => (
        <div
          role="radiogroup"
          aria-label={text("Status color")}
          className="flex items-center gap-1.5"
        >
          {ACCENT_PRESETS.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={field.value === c}
              aria-label={c}
              title={c}
              onClick={() => field.onChange(c)}
              className={cn(
                "ring-offset-background ring-offset-2 transition-shadow outline-none",
                windowMode ? "size-5 rounded-sm" : "size-4 rounded-full",
                "focus-visible:ring-ring focus-visible:ring-2",
                field.value === c
                  ? "ring-foreground/60 ring-2"
                  : "hover:ring-foreground/25 hover:ring-2",
              )}
              style={{ background: accentColor(c) }}
            />
          ))}
          <CustomColorSwatch value={field.value} onChange={field.onChange} />
        </div>
      )}
    />
  );
  return (
    <div
      className={cn(
        windowMode ? "mt-5 grid grid-cols-[75px_minmax(0,1fr)] items-start gap-x-3 gap-y-4" : GRID,
        windowMode &&
          "[&_[role=combobox]]:h-[22px] [&_[role=combobox]]:text-xs [&_input]:h-[22px] [&_input]:text-xs [&>label]:h-[22px] [&>label]:text-xs",
      )}
    >
      <Row label="Name" htmlFor={`${uid}-name`} error={errors.name?.message}>
        <Input
          id={`${uid}-name`}
          {...register("name")}
          placeholder="My database"
          aria-invalid={errors.name ? true : undefined}
          autoFocus
          className="text-sm"
        />
      </Row>
      <Row label={windowMode ? "Status color" : "Tag"} htmlFor={`${uid}-tag`}>
        <div className={cn("flex items-center gap-3", windowMode ? "h-[22px] gap-2" : "h-8")}>
          {windowMode ? (
            <>
              {statusColors}
              <span className="text-muted-foreground text-xs">Tag</span>
              {tagPicker}
            </>
          ) : (
            <>
              {tagPicker}
              <span className="text-muted-foreground text-xs">Status color</span>
              {statusColors}
            </>
          )}
        </div>
      </Row>
      {!windowMode && (
        <ConnectionMetaFields
          form={form}
          groups={groups}
          built={built}
          onSwitchKind={onSwitchKind}
        />
      )}

      {lane ? (
        <LaneRows
          form={form}
          kind={kind}
          ui={kindUi}
          hasStoredPassword={hasStoredPassword}
          onBootstrap={onBootstrap}
        />
      ) : sqlite ? (
        <SqliteFields form={form} hasStoredPassword={hasStoredPassword} />
      ) : null}
      {lane ? null : sqlite ? (
        <BootstrapRow form={form} onOpen={onBootstrap} />
      ) : (
        <div
          className={cn(mysqlWindowFields ? "bg-muted/45 col-span-2 rounded-lg p-3" : "contents")}
        >
          <div
            className={cn(
              mysqlWindowFields
                ? "grid grid-cols-[68px_minmax(0,1fr)] items-start gap-x-3 gap-y-3 [&_[role=combobox]]:h-[22px] [&_[role=combobox]]:text-xs [&_input]:h-[22px] [&_input]:text-xs [&>label]:h-[22px] [&>label]:text-xs"
                : "contents",
            )}
          >
            <>
              {windowMode && driver === "mysql" ? (
                <Row
                  label=""
                  htmlFor={socket ? `${uid}-socket` : `${uid}-host`}
                  error={errors.host?.message ?? errors.port?.message ?? errors.socketPath?.message}
                  fullWidth={mysqlWindowFields}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Controller
                      control={control}
                      name="useSocket"
                      render={({ field }) => (
                        <Select
                          value={field.value ? "socket" : "host"}
                          onValueChange={(value) => field.onChange(value === "socket")}
                        >
                          <SelectTrigger className="w-[76px] shrink-0">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="host">Host/IP</SelectItem>
                            <SelectItem value="socket">Socket</SelectItem>
                          </SelectContent>
                        </Select>
                      )}
                    />
                    {socket ? (
                      <Input
                        id={`${uid}-socket`}
                        {...register("socketPath")}
                        placeholder={
                          socketOverSsh ? MYSQL_REMOTE_SOCKET_PLACEHOLDER : MYSQL_SOCKET_PLACEHOLDER
                        }
                        className="min-w-0 flex-1 font-mono text-sm"
                        aria-invalid={errors.socketPath ? true : undefined}
                      />
                    ) : (
                      <>
                        <Input
                          id={`${uid}-host`}
                          {...register("host")}
                          placeholder="127.0.0.1"
                          className="min-w-0 flex-1 font-mono text-sm"
                          aria-invalid={errors.host ? true : undefined}
                        />
                        <Label
                          htmlFor={`${uid}-port`}
                          className="text-muted-foreground shrink-0 text-xs font-normal"
                        >
                          Port
                        </Label>
                        <Input
                          id={`${uid}-port`}
                          {...register("port")}
                          placeholder={
                            kindFacts.defaultPort === null
                              ? DEFAULT_PORT[driver]
                              : String(kindFacts.defaultPort)
                          }
                          className="w-24 shrink-0 font-mono text-sm"
                          inputMode="numeric"
                          aria-invalid={errors.port ? true : undefined}
                        />
                      </>
                    )}
                  </div>
                </Row>
              ) : socket ? (
                <Row
                  label="Socket"
                  htmlFor={`${uid}-socket`}
                  error={errors.socketPath?.message}
                  hint={
                    socketOverSsh
                      ? "The socket file on the SSH server, forwarded through the tunnel. Leave empty to try /var/run/mysqld/mysqld.sock, /tmp/mysql.sock and /var/lib/mysql/mysql.sock there"
                      : "Leave empty to detect it (/tmp/mysql.sock, /var/run/mysqld/mysqld.sock, Homebrew's)"
                  }
                >
                  <div className="flex items-center gap-2">
                    <Input
                      id={`${uid}-socket`}
                      {...register("socketPath")}
                      placeholder={
                        socketOverSsh ? MYSQL_REMOTE_SOCKET_PLACEHOLDER : MYSQL_SOCKET_PLACEHOLDER
                      }
                      className="font-mono text-sm"
                      aria-invalid={errors.socketPath ? true : undefined}
                    />
                    {socketToggle}
                  </div>
                </Row>
              ) : (
                <Row
                  label={windowMode && driver === "mysql" ? "Host/IP" : "Host"}
                  htmlFor={`${uid}-host`}
                  error={errors.host?.message ?? errors.port?.message}
                >
                  <div className="flex items-center gap-2">
                    <Input
                      id={`${uid}-host`}
                      {...register("host")}
                      placeholder="127.0.0.1"
                      className="font-mono text-sm"
                      aria-invalid={errors.host ? true : undefined}
                    />
                    <Label
                      htmlFor={`${uid}-port`}
                      className="text-muted-foreground shrink-0 text-xs font-normal"
                    >
                      Port
                    </Label>
                    <Input
                      id={`${uid}-port`}
                      {...register("port")}
                      placeholder={
                        kindFacts.defaultPort === null
                          ? DEFAULT_PORT[driver]
                          : String(kindFacts.defaultPort)
                      }
                      className={cn("shrink-0 font-mono text-sm", windowMode ? "w-24" : "w-20")}
                      inputMode="numeric"
                      aria-invalid={errors.port ? true : undefined}
                    />
                    {socketToggle}
                  </div>
                </Row>
              )}
              {driver === "mysql" && (
                <Row
                  label="SNI Routing"
                  htmlFor={`${uid}-mysql-sni`}
                  error={errors.mysqlSniRouting?.message}
                  hint="Sent in the TLS handshake. VERIFY-FULL still checks the certificate against Host/IP."
                >
                  <Input
                    id={`${uid}-mysql-sni`}
                    {...register("mysqlSniRouting")}
                    placeholder="Optional TLS server name"
                    className="font-mono text-sm"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={errors.mysqlSniRouting ? true : undefined}
                  />
                </Row>
              )}
              <Row label="User" htmlFor={`${uid}-user`} error={errors.user?.message}>
                <div
                  className={cn(
                    "flex min-w-0 items-center gap-2",
                    windowMode && "grid grid-cols-[minmax(0,1fr)_auto]",
                  )}
                >
                  <Input
                    id={`${uid}-user`}
                    {...register("user")}
                    placeholder={defaultUserOf(kind)}
                    className={cn("font-mono text-sm", windowMode && "w-full min-w-0")}
                    autoComplete="off"
                    aria-invalid={errors.user ? true : undefined}
                  />
                  {windowMode && <OtherOptionsMenu form={form} compact />}
                </div>
              </Row>
              <Row
                label="Password"
                htmlFor={`${uid}-password`}
                hint={
                  windowMode
                    ? undefined
                    : !keychain
                      ? text(PASSWORD_HINT[passwordMode])
                      : hasStoredPassword && !clearPassword
                        ? `${text("Stored in the secret store")} ${SECRET_STORE} — ${text("leave empty to keep")}`
                        : clearPassword
                          ? "The stored password is removed on save"
                          : `${text("Stored in the secret store")} ${SECRET_STORE}`
                }
              >
                <div className="flex items-center gap-2">
                  <Input
                    id={`${uid}-password`}
                    {...register("password")}
                    type="password"
                    placeholder={
                      !keychain
                        ? text(PASSWORD_PLACEHOLDER[passwordMode])
                        : hasStoredPassword && !clearPassword
                          ? "••••••••"
                          : ""
                    }
                    className="font-mono text-sm"
                    autoComplete="new-password"
                    disabled={clearPassword || !keychain}
                  />
                  <Controller
                    control={control}
                    name="passwordMode"
                    render={({ field }) => (
                      <Select
                        value={field.value}
                        onValueChange={(v) => {
                          field.onChange(v as PasswordMode);
                          // Only the secret store keeps a typed password.
                          if (v !== "keychain") setValue("password", "");
                        }}
                      >
                        <SelectTrigger
                          aria-label={text("Password storage")}
                          className={cn("shrink-0", windowMode ? "w-40" : "w-52")}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {passwordModesFor("postgres").map((m) => (
                            <SelectItem key={m} value={m}>
                              {passwordModeLabel(m, text)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  />
                  {hasStoredPassword && keychain && (
                    <label
                      className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap"
                      title={text("Remove the password stored in the secret store")}
                    >
                      <Controller
                        control={control}
                        name="clearPassword"
                        render={({ field }) => (
                          <Checkbox
                            checked={field.value}
                            onCheckedChange={(v) => field.onChange(v === true)}
                          />
                        )}
                      />
                      {text("Clear")}
                    </label>
                  )}
                </div>
              </Row>
              {passwordMode === "command" && (
                <Row
                  label="Command"
                  htmlFor={`${uid}-command`}
                  error={errors.passwordCommand?.message}
                  hint={text(
                    "Runs in your login shell ($SHELL -lc, 30 s limit); its output is the password",
                  )}
                >
                  <Textarea
                    id={`${uid}-command`}
                    {...register("passwordCommand")}
                    placeholder={IAM_COMMAND_EXAMPLE[driver]}
                    rows={2}
                    spellCheck={false}
                    autoComplete="off"
                    className="min-h-0 resize-none font-mono text-xs md:text-xs"
                    aria-invalid={errors.passwordCommand ? true : undefined}
                  />
                </Row>
              )}
              <Row
                label="Database"
                htmlFor={`${uid}-database`}
                hint={
                  windowMode
                    ? undefined
                    : kindFacts.defaultDatabase
                      ? `Defaults to ${kindFacts.defaultDatabase}`
                      : "Optional"
                }
              >
                <div className="flex items-center gap-2">
                  <Input
                    id={`${uid}-database`}
                    {...register("database")}
                    className={cn("font-mono text-sm", windowMode && "min-w-0 flex-1")}
                  />
                  {windowMode && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      className="min-w-[8.75rem]"
                      onClick={onBootstrap}
                    >
                      {text("Bootstrap commands")}
                    </Button>
                  )}
                </div>
              </Row>
              {!windowMode && <BootstrapRow form={form} onOpen={onBootstrap} />}
              <Row
                label="SSL mode"
                htmlFor={`${uid}-ssl`}
                error={errors.pgSslNegotiation?.message}
                hint={
                  driver === "mysql" && ssl === "verify-ca"
                    ? text(
                        "Checks the certificate chain (the CA file, else the system's roots) but not the host name; VERIFY-IDENTITY checks the name too",
                      )
                    : driver === "mysql" && mysqlVersion === "old"
                      ? OLD_MYSQL_TLS_NOTE
                      : driver === "postgres" && watch("pgSslNegotiation") === "direct"
                        ? text(
                            "Direct: TLS right away, without asking the server first (PostgreSQL 17+)",
                          )
                        : undefined
                }
              >
                <div className="flex items-center gap-2">
                  <Controller
                    control={control}
                    name="ssl"
                    render={({ field }) => (
                      <Select value={field.value} onValueChange={field.onChange}>
                        <SelectTrigger id={`${uid}-ssl`} className="w-48">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {sslModesOf(driver, mysqlVersion).map(([m, label]) => (
                            <SelectItem key={m} value={m}>
                              {text(label)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  />
                  {driver === "postgres" && (
                    <>
                      <Label
                        htmlFor={`${uid}-negotiation`}
                        className="text-muted-foreground shrink-0 text-xs font-normal"
                      >
                        Negotiation
                      </Label>
                      <Controller
                        control={control}
                        name="pgSslNegotiation"
                        render={({ field }) => (
                          <Select
                            value={field.value}
                            onValueChange={(v) => field.onChange(v as SslNegotiation)}
                          >
                            <SelectTrigger
                              id={`${uid}-negotiation`}
                              aria-label={text("SSL negotiation")}
                              className="w-28"
                              aria-invalid={errors.pgSslNegotiation ? true : undefined}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {(["postgres", "direct"] as const).map((m) => (
                                <SelectItem key={m} value={m}>
                                  {text(SSL_NEGOTIATION_LABEL[m])}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                      />
                    </>
                  )}
                </div>
              </Row>
              {driver === "mysql" && ssl !== "disable" && (
                <Row
                  label="TLS versions"
                  error={errors.mysqlTlsVersions?.message}
                  hint="Choose a continuous range. TLS 1.0/1.1 use the platform TLS connector and cannot use PEM client certificates."
                >
                  <Controller
                    control={control}
                    name="mysqlTlsVersions"
                    render={({ field }) => (
                      <div
                        role="group"
                        aria-label={text("MySQL TLS versions")}
                        className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1"
                      >
                        {MYSQL_TLS_VERSIONS.map((version) => (
                          <label
                            key={version}
                            className="flex cursor-pointer items-center gap-1.5 text-sm"
                          >
                            <Checkbox
                              checked={field.value.includes(version)}
                              onCheckedChange={(checked) => {
                                if (checked === false && field.value.length === 1) return;
                                const selected = checked
                                  ? [...field.value, version]
                                  : field.value.filter((value) => value !== version);
                                field.onChange(
                                  MYSQL_TLS_VERSIONS.filter((value) => selected.includes(value)),
                                );
                              }}
                            />
                            TLS {version}
                          </label>
                        ))}
                      </div>
                    )}
                  />
                </Row>
              )}
              {sslKeys && (
                <Row
                  label="SSL keys"
                  error={errors.sslKeyPath?.message ?? errors.sslCertPath?.message}
                  hint={
                    windowMode
                      ? undefined
                      : "PEM files: an unencrypted key (PKCS#8, PKCS#1 or SEC1) and the client certificate followed by its intermediates (one file with both works for Key… and Cert…); the CA certificate for verify-ca / verify-full"
                  }
                >
                  <div
                    role="group"
                    aria-label={text("SSL keys")}
                    className="flex min-h-8 flex-wrap items-center gap-1.5"
                  >
                    <SslFileButton
                      form={form}
                      field="sslKeyPath"
                      label={text("Key…")}
                      title={text("Choose the client private key (PEM)")}
                    />
                    <SslFileButton
                      form={form}
                      field="sslCertPath"
                      label={text("Cert…")}
                      title={text("Choose the client certificate (PEM)")}
                    />
                    <SslFileButton
                      form={form}
                      field="sslCaPath"
                      label={text("CA Cert…")}
                      title={text("Choose the CA certificate (PEM)")}
                    />
                  </div>
                </Row>
              )}
              {!windowMode && <OtherOptionsRow form={form} />}
              {/* A PostgreSQL flavor's lane may add fields of its own to the PostgreSQL form. */}
              {kindUi?.Fields && (
                <kindUi.Fields form={form} kind={kind} hasStoredPassword={hasStoredPassword} />
              )}
            </>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The rows of a lane's database after Name, Tag, Group and Driver: the shared rows its lane
 * lists (or its descriptor's, while its lane gives none), in the words its lane and descriptor
 * use, then the lane's own fields (loaded with the lane) and the bootstrap commands.
 */
function LaneRows({
  form,
  kind,
  ui,
  hasStoredPassword,
  onBootstrap,
}: {
  form: Form;
  kind: DatabaseKind;
  ui: KindUi | null | undefined;
  hasStoredPassword: boolean;
  onBootstrap: () => void;
}) {
  if (ui === undefined)
    return (
      <Row label="">
        <div className="h-8">
          <QuietStatus>{`Loading the ${KIND_LABEL[kind]} form`}</QuietStatus>
        </div>
      </Row>
    );
  const facts = KIND_DESCRIPTORS[kind];
  const desc: DriverDescriptor = DESCRIPTORS[facts.driver];
  const label = (row: SharedRow, fallback: string) => ui?.labels?.[row] ?? fallback;
  const sslModes = laneSslModes(desc, ui);
  const row = (shared: SharedRow) => {
    switch (shared) {
      case "hostPort":
        return (
          <HostPortRow
            key={shared}
            form={form}
            label={label(shared, desc.labels.host ?? "Host")}
            defaultPort={facts.defaultPort}
          />
        );
      case "user":
        return (
          <UserRow
            key={shared}
            form={form}
            label={label(shared, desc.labels.user ?? "User")}
            placeholder={facts.defaultUser ?? ""}
          />
        );
      case "secret":
        return (
          <SecretRow
            key={shared}
            form={form}
            hasStoredPassword={hasStoredPassword}
            label={label(shared, SECRET_LABEL[desc.secret])}
            passwordModes={desc.passwordModes}
          />
        );
      case "extraSecrets":
        return <ExtraSecretRows key={shared} form={form} secrets={desc.extraSecrets} />;
      case "database":
        return (
          <DatabaseRow
            key={shared}
            form={form}
            label={label(shared, desc.labels.database ?? "Database")}
            placeholder={facts.defaultDatabase ?? undefined}
            hint={desc.required.includes("database") ? "" : "Optional"}
          />
        );
      case "file":
        return (
          <FileRow
            key={shared}
            form={form}
            label={label(shared, desc.labels.file ?? "Database file")}
            pickerTitle={`Open ${facts.label} database`}
            onNew={ui?.newFile ? () => ui.newFile?.(form) : undefined}
            filters={
              desc.fileExtensions.length > 0
                ? [{ name: facts.label, extensions: [...desc.fileExtensions] }]
                : []
            }
          />
        );
      case "ssl":
        return sslModes ? <SslRows key={shared} form={form} modes={sslModes} /> : null;
      case "socket":
        return <SocketRow key={shared} form={form} />;
    }
  };
  return (
    <>
      {(ui?.rows ?? descriptorRows(desc)).map(row)}
      {ui?.Fields && <ui.Fields form={form} kind={kind} hasStoredPassword={hasStoredPassword} />}
      {(desc.startup !== "none" || desc.bootstrapScript) && (
        <BootstrapRow form={form} onOpen={onBootstrap} />
      )}
    </>
  );
}

/** "Use socket" of a lane's database: a socket path instead of host and port. */
function SocketRow({ form }: { form: Form }) {
  const uid = useId();
  const on = form.watch("useSocket");
  return (
    <Row label="Socket" htmlFor={`${uid}-socket`} error={form.formState.errors.socketPath?.message}>
      <div className="flex items-center gap-2">
        <Input
          id={`${uid}-socket`}
          {...form.register("socketPath")}
          disabled={!on}
          className="font-mono text-sm"
        />
        <label className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap">
          <Controller
            control={form.control}
            name="useSocket"
            render={({ field }) => (
              <Checkbox
                checked={field.value}
                onCheckedChange={(v) => field.onChange(v === true)}
                aria-label="Use socket"
              />
            )}
          />
          Use socket
        </label>
      </div>
    </Row>
  );
}

/** The driver toggles of TablePlus's "Other options" menu, as [field, label, hint]. */
const OTHER_OPTIONS: Record<
  Exclude<CoreDriver, "sqlite">,
  ReadonlyArray<
    readonly [
      "mysqlCleartextPlugin" | "mysqlLocalInfile" | "pgDisableChannelBinding",
      string,
      string,
    ]
  >
> = {
  mysql: [
    [
      "mysqlCleartextPlugin",
      "Enable CLEARTEXT_PLUGIN",
      "Sends the password in clear text when the server asks (PAM, LDAP); over SSL or a socket only",
    ],
    [
      "mysqlLocalInfile",
      "Enable LOAD DATA LOCAL INFILE",
      "The server may read local files; Tabler asks before it sends each one",
    ],
  ],
  postgres: [
    [
      "pgDisableChannelBinding",
      "Disable channel binding",
      "Logs in with SCRAM-SHA-256 without channel binding (some poolers and proxies need it)",
    ],
  ],
};

/** "Other options": the driver's toggles, beside User in the compact native form. */
function OtherOptionsMenu({ form, compact = false }: { form: Form; compact?: boolean }) {
  const text = useUiText();
  const driver = form.watch("driver");
  const flags = {
    mysqlCleartextPlugin: form.watch("mysqlCleartextPlugin"),
    mysqlLocalInfile: form.watch("mysqlLocalInfile"),
    pgDisableChannelBinding: form.watch("pgDisableChannelBinding"),
  };
  if (!isCoreDriver(driver) || driver === "sqlite") return null;
  const options = OTHER_OPTIONS[driver];
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size={compact ? "xs" : "sm"}
          aria-label={compact ? text("Other options") : undefined}
          className={compact ? "min-w-[6.5rem] justify-between" : undefined}
        >
          {compact ? text("Other options") : text("Other Options")}
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {options.map(([field, label]) => (
          <DropdownMenuCheckboxItem
            key={field}
            checked={flags[field]}
            onCheckedChange={(v) => form.setValue(field, v === true, { shouldDirty: true })}
          >
            {text(label)}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** "Other options": a menu and a summary of the toggles that are on. */
function OtherOptionsRow({ form }: { form: Form }) {
  const text = useUiText();
  const driver = form.watch("driver");
  const flags = {
    mysqlCleartextPlugin: form.watch("mysqlCleartextPlugin"),
    mysqlLocalInfile: form.watch("mysqlLocalInfile"),
    pgDisableChannelBinding: form.watch("pgDisableChannelBinding"),
  };
  if (!isCoreDriver(driver) || driver === "sqlite") return null;
  const options = OTHER_OPTIONS[driver];
  const on = options.filter(([field]) => flags[field]);
  return (
    <Row
      label="Other options"
      hint={on.length > 0 ? on.map(([, , hint]) => hint).join(" · ") : undefined}
    >
      <div className="flex h-8 min-w-0 items-center gap-2">
        <OtherOptionsMenu form={form} />
        {on.length > 0 && (
          <span
            className="text-muted-foreground min-w-0 truncate text-xs"
            data-testid="other-options-summary"
          >
            {on.map(([, label]) => text(label)).join(", ")}
          </span>
        )}
      </div>
    </Row>
  );
}

/**
 * The SQLite part of the form: the database file (or its path on the SSH server, for SQLite over
 * SSH), the SQLCipher encryption key with its storage mode and compatibility, the `.sqliterc`
 * resource file, and the upload switch of SQLite over SSH.
 */
function SqliteFields({ form, hasStoredPassword }: { form: Form; hasStoredPassword: boolean }) {
  const { register, control, formState, watch, setValue } = form;
  const text = useUiText();
  const errors = formState.errors;
  const uid = useId();
  const remote = watch("sshEnabled");
  const mode = watch("passwordMode");
  const clearPassword = watch("clearPassword");
  const keychain = mode === "keychain";
  const resourceFile = watch("sqliteResourceFile");
  return (
    <>
      {remote ? (
        <Row
          label="Remote path"
          htmlFor={`${uid}-file`}
          error={errors.sqlitePath?.message}
          hint="The file is downloaded over SFTP on connect (fine for small databases); without upload it opens read-only."
        >
          <Input
            id={`${uid}-file`}
            {...register("sqlitePath")}
            placeholder="/var/lib/app/database.sqlite"
            className="font-mono text-sm"
            aria-invalid={errors.sqlitePath ? true : undefined}
          />
        </Row>
      ) : (
        <Row label="Database file" htmlFor={`${uid}-file`} error={errors.sqlitePath?.message}>
          <div className="flex gap-2">
            <Input
              id={`${uid}-file`}
              {...register("sqlitePath")}
              placeholder="/path/to/database.sqlite"
              className="font-mono text-sm"
              aria-invalid={errors.sqlitePath ? true : undefined}
            />
            <Button
              type="button"
              variant="outline"
              title={text("Open an existing database file")}
              onClick={async () => {
                const p = await pickSqliteFile();
                if (p) setValue("sqlitePath", p, { shouldValidate: true, shouldDirty: true });
              }}
            >
              <FolderOpen /> {text("Choose…")}
            </Button>
            <Button
              type="button"
              variant="outline"
              title={text(
                "Create a new, empty database file (encrypted with the key below, if any)",
              )}
              onClick={() => void createSqliteFile(form)}
            >
              <FilePlus2 /> {text("New…")}
            </Button>
          </div>
        </Row>
      )}
      {remote && (
        <Row label="">
          <label className="flex h-8 items-center gap-2 text-xs">
            <Controller
              control={control}
              name="sqliteSshUpload"
              render={({ field }) => (
                <Checkbox
                  checked={field.value}
                  onCheckedChange={(v) => field.onChange(v === true)}
                  aria-label={text("Upload changes back on Commit / Disconnect")}
                />
              )}
            />
            {text("Upload changes back on Commit / Disconnect")}
          </label>
        </Row>
      )}
      <Row
        label="Encryption key"
        htmlFor={`${uid}-key`}
        hint={
          mode === "ask"
            ? PASSWORD_HINT.ask
            : mode === "none"
              ? "A plain, unencrypted database"
              : hasStoredPassword && !clearPassword
                ? `${text("Stored in the secret store")} ${SECRET_STORE} — ${text("leave empty to keep")}`
                : clearPassword
                  ? "The stored key is removed on save"
                  : "SQLCipher; leave empty for a plain database"
        }
      >
        <div className="flex items-center gap-2">
          <Input
            id={`${uid}-key`}
            {...register("password")}
            type="password"
            placeholder={
              !keychain
                ? mode === "ask"
                  ? text("Asked when connecting")
                  : text("No key")
                : hasStoredPassword && !clearPassword
                  ? "••••••••"
                  : ""
            }
            className="font-mono text-sm"
            autoComplete="new-password"
            disabled={clearPassword || !keychain}
          />
          <Controller
            control={control}
            name="passwordMode"
            render={({ field }) => (
              <Select
                value={field.value}
                onValueChange={(v) => {
                  field.onChange(v as PasswordMode);
                  if (v !== "keychain") setValue("password", "");
                }}
              >
                <SelectTrigger
                  aria-label={text("Encryption key storage")}
                  className="w-40 shrink-0"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {passwordModesFor("sqlite").map((m) => (
                    <SelectItem key={m} value={m}>
                      {m === "none" ? text("No key") : passwordModeLabel(m, text)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
          {hasStoredPassword && keychain && (
            <label
              className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap"
              title={`${text("Remove the key stored in")} ${SECRET_STORE}`}
            >
              <Controller
                control={control}
                name="clearPassword"
                render={({ field }) => (
                  <Checkbox
                    checked={field.value}
                    onCheckedChange={(v) => field.onChange(v === true)}
                  />
                )}
              />
              {text("Clear")}
            </label>
          )}
        </div>
      </Row>
      {mode !== "none" && (
        <Row label="Compatibility" htmlFor={`${uid}-cipher`}>
          <Controller
            control={control}
            name="sqliteCipherCompatibility"
            render={({ field }) => (
              <Select
                value={field.value === "" ? "4" : field.value}
                onValueChange={(v) =>
                  field.onChange(
                    (v === "4" ? "" : v) as ConnectionFormValues["sqliteCipherCompatibility"],
                  )
                }
              >
                <SelectTrigger
                  id={`${uid}-cipher`}
                  aria-label={text("SQLCipher compatibility")}
                  className="w-48"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SQLCIPHER_COMPATIBILITY.map((v) => (
                    <SelectItem key={v || "4"} value={v || "4"}>
                      {text(SQLCIPHER_LABEL[v])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
        </Row>
      )}
      <Row
        label="Resource file"
        htmlFor={`${uid}-rc`}
        hint=".sqliterc: its SQL runs after open, before the bootstrap commands (sqlite3 dot-commands are skipped)"
      >
        <div className="flex gap-2">
          <Input
            id={`${uid}-rc`}
            {...register("sqliteResourceFile")}
            placeholder="~/.sqliterc"
            className="font-mono text-sm"
          />
          <Button
            type="button"
            variant="outline"
            aria-label={text("Choose the resource file")}
            title={text("Choose the resource file")}
            onClick={async () => {
              const p = await pickFile(text("Choose the resource file (.sqliterc)"));
              if (p) setValue("sqliteResourceFile", p, { shouldDirty: true });
            }}
          >
            <FolderOpen /> {text("Choose…")}
          </Button>
          {resourceFile !== "" && (
            <Button
              type="button"
              variant="outline"
              aria-label={text("Clear the resource file")}
              title={text("Remove")}
              className="px-2"
              onClick={() => setValue("sqliteResourceFile", "", { shouldDirty: true })}
            >
              —
            </Button>
          )}
        </div>
      </Row>
    </>
  );
}

function SshFields({ form }: { form: Form }) {
  const { register, control, formState, watch, setValue } = form;
  const text = useUiText();
  const errors = formState.errors;
  const uid = useId();
  const auth = watch("sshAuth");
  const passwordMode = watch("sshPasswordMode");
  /** SQLite over SSH downloads the file: no tunnel, so no local port. */
  const tunnel = DESCRIPTORS[watch("driver")].ssh !== "sftp";
  return (
    <>
      <Row
        label="SSH host"
        htmlFor={`${uid}-host`}
        error={errors.sshHost?.message ?? errors.sshPort?.message}
      >
        <div className="flex items-center gap-2">
          <Input
            id={`${uid}-host`}
            {...register("sshHost")}
            placeholder="bastion.example.com"
            className="font-mono text-sm"
            aria-invalid={errors.sshHost ? true : undefined}
          />
          <Label
            htmlFor={`${uid}-port`}
            className="text-muted-foreground shrink-0 text-xs font-normal"
          >
            Port
          </Label>
          <Input
            id={`${uid}-port`}
            {...register("sshPort")}
            placeholder="22"
            className="w-20 shrink-0 font-mono text-sm"
            inputMode="numeric"
            aria-invalid={errors.sshPort ? true : undefined}
          />
        </div>
      </Row>
      <Row label="SSH user" htmlFor={`${uid}-user`} error={errors.sshUser?.message}>
        <Input
          id={`${uid}-user`}
          {...register("sshUser")}
          placeholder={text("Leave empty to use ~/.ssh/config")}
          className="font-mono text-sm"
          autoComplete="off"
          aria-invalid={errors.sshUser ? true : undefined}
        />
      </Row>
      <Row label="Authentication" htmlFor={`${uid}-auth`}>
        <Controller
          control={control}
          name="sshAuth"
          render={({ field }) => (
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger id={`${uid}-auth`} className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="key">{text("Private key")}</SelectItem>
                <SelectItem value="password">{text("Password")}</SelectItem>
                <SelectItem value="agent">{text("SSH agent")}</SelectItem>
              </SelectContent>
            </Select>
          )}
        />
      </Row>
      {auth === "key" && (
        <>
          <Row label="Private key" htmlFor={`${uid}-key`} error={errors.sshKeyPath?.message}>
            <div className="flex gap-2">
              <Input
                id={`${uid}-key`}
                {...register("sshKeyPath")}
                placeholder={text("Leave empty to use ~/.ssh/config")}
                className="font-mono text-sm"
                aria-invalid={errors.sshKeyPath ? true : undefined}
              />
              <Button
                type="button"
                variant="outline"
                onClick={async () => {
                  const p = await pickFile(text("Choose private key"));
                  if (p) setValue("sshKeyPath", p, { shouldValidate: true, shouldDirty: true });
                }}
              >
                <FolderOpen /> {text("Browse…")}
              </Button>
            </div>
          </Row>
          <Row
            label="Passphrase"
            htmlFor={`${uid}-passphrase`}
            hint="Leave empty if the key is not encrypted"
          >
            <Input
              id={`${uid}-passphrase`}
              {...register("sshPassphrase")}
              type="password"
              className="font-mono text-sm"
              autoComplete="new-password"
            />
          </Row>
        </>
      )}
      {auth === "password" && (
        <Row
          label="SSH password"
          htmlFor={`${uid}-password`}
          hint={
            passwordMode === "ask"
              ? "Asked on every connect, in the SSH prompt"
              : passwordMode === "none"
                ? "Sends no password (the server's own questions are still answered)"
                : undefined
          }
        >
          <div className="flex items-center gap-2">
            <Input
              id={`${uid}-password`}
              {...register("sshPassword")}
              type="password"
              className="font-mono text-sm"
              autoComplete="new-password"
              placeholder={
                passwordMode === "keychain" ? "" : sshPasswordModeLabel(passwordMode, text)
              }
              disabled={passwordMode !== "keychain"}
            />
            <Controller
              control={control}
              name="sshPasswordMode"
              render={({ field }) => (
                <Select
                  value={field.value}
                  onValueChange={(v) => {
                    field.onChange(v as SshPasswordMode);
                    if (v !== "keychain") setValue("sshPassword", "");
                  }}
                >
                  <SelectTrigger
                    aria-label={text("SSH password storage")}
                    className="w-40 shrink-0"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SSH_PASSWORD_MODES.map((m) => (
                      <SelectItem key={m} value={m}>
                        {sshPasswordModeLabel(m, text)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </div>
        </Row>
      )}
      {auth === "agent" && (
        <>
          <span />
          <p className="text-muted-foreground text-xs leading-4">
            {text("Uses the identities loaded in your SSH agent (ssh-add).")}
          </p>
        </>
      )}
      <Row
        label={tunnel ? "Local port" : "Keep-alive"}
        htmlFor={tunnel ? `${uid}-local-port` : `${uid}-keepalive`}
        error={errors.sshLocalPort?.message ?? errors.sshKeepaliveSecs?.message}
      >
        <div className="flex items-center gap-2">
          {tunnel && (
            <Input
              id={`${uid}-local-port`}
              {...register("sshLocalPort")}
              placeholder="auto"
              className="w-24 shrink-0 font-mono text-sm"
              inputMode="numeric"
              aria-invalid={errors.sshLocalPort ? true : undefined}
            />
          )}
          <Label
            htmlFor={`${uid}-keepalive`}
            className="text-muted-foreground shrink-0 text-xs font-normal"
          >
            {text("Keep-alive interval (s)")}
          </Label>
          <Input
            id={`${uid}-keepalive`}
            {...register("sshKeepaliveSecs")}
            placeholder="30"
            className="w-20 shrink-0 font-mono text-sm"
            inputMode="numeric"
            aria-invalid={errors.sshKeepaliveSecs ? true : undefined}
          />
        </div>
      </Row>
      <span />
      <p className="text-muted-foreground flex items-start gap-1.5 text-xs leading-4">
        <Info aria-hidden className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0">
          {text("Empty fields use ~/.ssh/config · the host key is confirmed on first connect")}
        </span>
      </p>
    </>
  );
}

function AdvancedFields({ form }: { form: Form }) {
  const { register, control, formState, watch } = form;
  const text = useUiText();
  const uid = useId();
  const chosen = watch("driver");
  // The core rows below read a core driver; a lane's database has what its descriptor offers.
  const driver: CoreDriver | null = isCoreDriver(chosen) ? chosen : null;
  const timezone = driver !== null || DESCRIPTORS[chosen].timezone;
  const safeMode = watch("safeMode");
  return (
    <>
      <Row label="Safe mode" htmlFor={`${uid}-safe`} hint={SAFE_MODE_DESCRIPTION[safeMode]}>
        <Controller
          control={control}
          name="safeMode"
          render={({ field }) => (
            <Select value={field.value} onValueChange={(v) => field.onChange(v as SafeModeLevel)}>
              <SelectTrigger id={`${uid}-safe`} className="w-80">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SAFE_MODES.map((m) => (
                  <SelectItem key={m} value={m} textValue={text(SAFE_MODE_LABEL[m])}>
                    {text(SAFE_MODE_LABEL[m])}{" "}
                    <span className="text-muted-foreground">· {text(SAFE_MODE_SUMMARY[m])}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
      </Row>
      <Row label="Read-only" htmlFor={`${uid}-ro`}>
        <div className="flex h-8 items-center gap-2">
          <Controller
            control={control}
            name="readOnly"
            render={({ field }) => (
              <Switch id={`${uid}-ro`} checked={field.value} onCheckedChange={field.onChange} />
            )}
          />
          <span className="text-muted-foreground text-xs">
            {text("Open the session read-only (no edits, no DDL)")}
          </span>
        </div>
      </Row>
      {driver === "sqlite" ? (
        <Row label="Foreign keys" htmlFor={`${uid}-fk`}>
          <div className="flex h-8 items-center gap-2">
            <Controller
              control={control}
              name="sqliteForeignKeys"
              render={({ field }) => (
                <Switch id={`${uid}-fk`} checked={field.value} onCheckedChange={field.onChange} />
              )}
            />
            <span className="text-muted-foreground text-xs">
              {text("Enforce them (PRAGMA foreign_keys); SQLite leaves this off unless asked")}
            </span>
          </div>
        </Row>
      ) : timezone ? (
        <Row
          label="Time zone"
          htmlFor={`${uid}-tz`}
          hint="e.g. UTC or Asia/Jakarta; empty keeps the server default"
        >
          <Input id={`${uid}-tz`} {...register("timezone")} className="w-56 font-mono text-sm" />
        </Row>
      ) : null}
      {driver !== null && driver !== "sqlite" && (
        <Row
          label="Encoding"
          htmlFor={`${uid}-encoding`}
          error={formState.errors.encoding?.message}
          hint={
            driver === "mysql"
              ? "SET NAMES; empty means utf8mb4 (Connection ▸ View Using Encoding… changes it while connected)"
              : "client_encoding; empty means UTF8 (Connection ▸ View Using Encoding… changes it while connected)"
          }
        >
          <Input
            id={`${uid}-encoding`}
            {...register("encoding")}
            list={`${uid}-encodings`}
            placeholder={driver === "mysql" ? "utf8mb4" : "UTF8"}
            className="w-56 font-mono text-sm"
            autoComplete="off"
            aria-invalid={formState.errors.encoding ? true : undefined}
          />
          <datalist id={`${uid}-encodings`}>
            {ENCODING_CHOICES[driver].map((e) => (
              <option key={e} value={e} />
            ))}
          </datalist>
        </Row>
      )}
      {driver === "postgres" && (
        <Row
          label="Parameters"
          htmlFor={`${uid}-params`}
          hint={
            <>
              libpq style <span className="font-mono">key=value</span>, separated by spaces or new
              lines: application_name, options, target_session_attrs, or any server setting
              (statement_timeout, search_path, jit…)
            </>
          }
        >
          <Textarea
            id={`${uid}-params`}
            {...register("pgParams")}
            placeholder="statement_timeout=30000 jit=off search_path='app, public'"
            rows={2}
            spellCheck={false}
            autoComplete="off"
            className="min-h-0 resize-none font-mono text-xs md:text-xs"
          />
        </Row>
      )}
      <Row
        label="Connect timeout"
        htmlFor={`${uid}-timeout`}
        error={formState.errors.connectTimeoutSecs?.message}
        hint={`${text("Seconds; empty means")} ${DEFAULT_CONNECT_TIMEOUT_SECS}`}
      >
        <Input
          id={`${uid}-timeout`}
          {...register("connectTimeoutSecs")}
          className="w-24 font-mono text-sm"
          inputMode="numeric"
          aria-invalid={formState.errors.connectTimeoutSecs ? true : undefined}
        />
      </Row>
    </>
  );
}

/**
 * The form's resolver: the schema's checks, then those of the lane form of a lane's database
 * (`KindUi.validate`, read when the form is checked), on the fields they name.
 */
function withLaneChecks(ui: () => KindUi | null | undefined): Resolver<ConnectionFormValues> {
  const schema = zodResolver(connectionFormSchema);
  return async (values, context, options) => {
    const result = await schema(values, context, options);
    const issues: FormIssue[] = ui()?.validate?.(values) ?? [];
    if (issues.length === 0) return result;
    const errors: Record<string, unknown> = { ...result.errors };
    for (const issue of issues) {
      const [head = "", ...rest] = issue.path.split(".");
      const error = { type: "custom", message: issue.message };
      if (rest.length === 0) errors[head] ??= error;
      else errors[head] = { ...(errors[head] as object | undefined), [rest.join(".")]: error };
    }
    return { values: {}, errors: errors as FieldErrors<ConnectionFormValues> };
  };
}

/** Fields that do not change how the connection is made: editing them keeps the Test result. */
const TEST_NEUTRAL_FIELDS: ReadonlySet<string> = new Set<keyof ConnectionFormValues>([
  "name",
  "color",
  "tag",
  "group",
  "safeMode",
]);

/** Fields that live in the (collapsible) Advanced block. */
const ADVANCED_FIELDS = [
  "connectTimeoutSecs",
  "timezone",
  "safeMode",
  "encoding",
  "pgParams",
] as const;

export function ConnectionDialog({
  open,
  profile,
  prefill = null,
  initialKind = null,
  windowMode = false,
  onOpenChange,
  onSaved,
  onConnect,
  onDirtyChange,
}: {
  open: boolean;
  /** Existing profile to edit, or null to create. */
  profile: ConnectionProfile | null;
  /**
   * A new connection's starting values (a connection URL, or the group of "New ▸ Connection in
   * this group…"); skips the driver picker when it sets the driver.
   */
  prefill?: ParsedConnectionUrl | null;
  /** Database selected in the Welcome window's native provider picker. */
  initialKind?: DatabaseKind | null;
  /** Render inside a native connection-form child window instead of a modal overlay. */
  windowMode?: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (profile: ConnectionProfile) => void;
  onConnect?: (profile: ConnectionProfile) => void | Promise<void>;
  onDirtyChange?: (dirty: boolean, title: string) => void;
}) {
  const [id, setId] = useState<string>(() => crypto.randomUUID());
  /** The lane form of the form's database, for the resolver (its own checks). */
  const kindUiRef = useRef<KindUi | null | undefined>(null);
  const resolver = useMemo(() => withLaneChecks(() => kindUiRef.current), []);
  const form = useForm<ConnectionFormValues>({
    resolver,
    defaultValues: DEFAULT_FORM,
    mode: "onSubmit",
  });
  const save = useSaveProfile();
  const test = useTestConnection();
  const secret = useSecretStatus(profile?.id ?? null);
  const openProfile = useOpenProfile();
  const profiles = useProfiles();
  const storedGroups = useStoredGroups();
  const groups = useMemo(
    () => knownGroups(storedGroups.data ?? [], profiles.data ?? []),
    [storedGroups.data, profiles.data],
  );
  const [step, setStep] = useState<"driver" | "form">("form");
  const [pickedDriver, setPickedDriver] = useState<DatabaseKind>("postgres");
  /** "Import from URL…" of a form with typed input: the URL dialog opens over the form. */
  const [urlOpen, setUrlOpen] = useState(false);
  /** The picker's search (TablePlus: a search field above the tiles). */
  const [kindQuery, setKindQuery] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [bootstrapOpen, setBootstrapOpen] = useState(false);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [busy, setBusy] = useState<"save" | "connect" | null>(null);
  const [testing, setTesting] = useState(false);
  /** Saved by Test (or Save) during this dialog session: later saves update it. */
  const savedOnce = useRef(false);
  /** The "Ask every time" password typed for Test, reused by Connect. */
  const askedPassword = useRef<string | null>(null);
  /** The Safe Mode password was confirmed for a protected change during this dialog session. */
  const unlocked = useRef(false);
  const sshRef = useRef<HTMLElement>(null);
  const advancedRef = useRef<HTMLElement>(null);
  /** The edited profile of a lane's database, until its lane form has read its params. */
  const unread = useRef<ConnectionProfile | null>(null);
  /** Bumped on every open: a lane form loaded for an earlier one is not applied. */
  const session = useRef(0);
  const built = visibleKinds(useAppInfo());

  useEffect(() => {
    if (!open) return;
    session.current++;
    setId(profile?.id ?? crypto.randomUUID());
    const { connectTimeout: timeout, defaultSafeMode } = getPrefs();
    form.reset(
      profile
        ? profileToForm(profile)
        : prefill
          ? urlToForm(prefill, timeout, defaultSafeMode)
          : newProfileForm(timeout, defaultSafeMode),
    );
    unread.current = profile;
    test.reset();
    // A prefill without a driver ("New ▸ Connection in this group…") still picks one first.
    setStep(profile || prefill?.values.driver !== undefined || initialKind ? "form" : "driver");
    // The picker starts on the database chosen last time, while this build has it.
    const last = useLauncherPrefs.getState().lastKind;
    setPickedDriver(
      initialKind && built.includes(initialKind)
        ? initialKind
        : last && built.includes(last)
          ? last
          : (matchingKinds(built, "")[0] ?? "postgres"),
    );
    setKindQuery("");
    setAdvancedOpen(false);
    setBootstrapOpen(false);
    setUrlOpen(false);
    setTagsOpen(false);
    setBusy(null);
    setTesting(false);
    savedOnce.current = false;
    askedPassword.current = null;
    unlocked.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, profile?.id, prefill, initialKind]);

  const driver = form.watch("driver");
  const sshEnabled = form.watch("sshEnabled");
  const desc: DriverDescriptor = DESCRIPTORS[driver];
  /** SQLite over SSH downloads the file (SFTP); a database without SSH has no toggle. */
  const sftp = desc.ssh === "sftp";
  const testResult = test.isSuccess ? test.data : undefined;
  const testError = test.isError ? test.error : null;
  const testRunning = testing || test.isPending;
  /** Why the last Test failed, in full (a cancelled question is no failure). */
  const testFailure =
    testResult && !testResult.ok
      ? testResult.message
      : testError && !testDeclined(testError)
        ? testError.message
        : null;
  const mysqlVersion = form.watch("mysqlVersion");
  const kind = formKind({ driver, mysqlVersion, pgFlavor: form.watch("pgFlavor") });
  // Null at once for a core database; a lane's loads with its lane (undefined meanwhile).
  const kindUi = useKindUi(kind);
  kindUiRef.current = kindUi;
  const title = profile ? `Edit ${profile.name}` : `New ${KIND_LABEL[kind]} Connection`;

  // An edited profile's lane form reads its params into its fields once it has loaded (the form
  // of the profile's own database: a render before the reset still shows the last one's).
  useEffect(() => {
    const p = unread.current;
    if (!open || !kindUi || !p || kindOf(p) !== kind) return;
    unread.current = null;
    const untouched = !form.formState.isDirty;
    for (const [field, value] of Object.entries(kindUi.fromProfile?.(p) ?? {}))
      form.setValue(field as keyof ConnectionFormValues, value as never);
    // The saved params are where an untouched form starts, not an edit to ask about on close.
    if (untouched) form.reset(form.getValues());
  }, [open, profile, kind, kindUi, form]);

  // A Test result belongs to the values it tried: changing how to connect clears it (not the
  // name, colour or tag, which the server never sees).
  useEffect(() => {
    if (!open) return;
    const sub = form.watch((_, { name }) => {
      if (name && !TEST_NEUTRAL_FIELDS.has(name)) test.reset();
    });
    return () => sub.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, form]);

  const dirty = open && step === "form" && form.formState.isDirty;
  // The native window close / app quit guard also needs to know about a form in progress.
  // Its ordinary dialog guard only handles closing the dialog itself.
  useEffect(() => {
    if (!dirty) return;
    return registerWindowWork(() => [{ id: "connection-details", title, count: 1 }]);
  }, [dirty, title]);
  useEffect(() => {
    if (windowMode) onDirtyChange?.(dirty, title);
  }, [dirty, onDirtyChange, title, windowMode]);
  const guard = useDirtyDialogGuard({
    dirty,
    onClose: () => onOpenChange(false),
    what: "the connection details you entered",
  });

  const buildInput = (values: ConnectionFormValues) =>
    formToProfileInput(values, profile, id, kindUiRef.current);

  /**
   * Starts the form over for `kind` (a tile, or Driver ▸ a lane's database): its driver, flavor,
   * port and its lane's defaults, once its lane has loaded. Resolves false when it failed to load.
   */
  const startKind = async (
    kind: DatabaseKind,
    prefill: ParsedConnectionUrl | null = null,
    cleanStart = false,
  ): Promise<boolean> => {
    const opened = session.current;
    let ui: KindUi | null;
    try {
      ui = await awaitKindUi(kind);
    } catch (err) {
      toast.error(`Could not load the ${KIND_LABEL[kind]} form`, {
        description: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    if (opened !== session.current) return false;
    unread.current = null;
    const current = form.getValues();
    const user = isDefaultUser(current.user) ? defaultUserOf(kind) : current.user;
    // From the picker this is where the form starts; inside the form (Driver ▸ another database)
    // it is an edit, so what was typed still counts as unsaved.
    form.reset(
      { ...current, user, ...kindValues(kind, ui, current.ssl), ...prefill?.values },
      { keepDefaultValues: !cleanStart && step === "form" },
    );
    return true;
  };

  const pickDriver = (
    kind: DatabaseKind,
    prefill: ParsedConnectionUrl | null = null,
    cleanStart = false,
  ) => {
    useLauncherPrefs.getState().setLastKind(kind);
    const d = kindDriver(kind);
    // A lane's database (a PostgreSQL flavor too) waits for its lane's form.
    if (!isCoreDriver(d) || !isCoreKind(kind)) {
      void startKind(kind, prefill, cleanStart).then((ok) => ok && setStep("form"));
      return;
    }
    const current = form.getValues();
    const next: ConnectionFormValues = {
      ...current,
      driver: d,
      port: DEFAULT_PORT[d],
      user: isDefaultUser(current.user) ? defaultUserOf(kind) : current.user,
    };
    // MariaDB is the MySQL driver with Ver. ▸ MariaDB (and its SSL mode names).
    if (d === "mysql") {
      const version = KIND_DESCRIPTORS[kind].mysqlVersion ?? "default";
      next.mysqlVersion = version;
      next.ssl = sslForVersion(current.ssl, version);
    }
    if (prefill) Object.assign(next, prefill.values);
    // A reset, not edits: the chosen database is where the form starts, with nothing unsaved.
    form.reset(next);
    setStep("form");
  };

  useEffect(() => {
    if (!open || !initialKind) return;
    pickDriver(initialKind, prefill, true);
    // The selected kind belongs to this open session; the dialog state clears it on close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialKind, prefill]);

  /** Reveals the hidden block holding the first invalid field. */
  const onInvalid = (errors: FieldErrors<ConnectionFormValues>) => {
    if (ADVANCED_FIELDS.some((f) => errors[f])) setAdvancedOpen(true);
  };

  /** Saves the form (no toast); null when it failed (useSaveProfile told the user). */
  const persist = async (values: ConnectionFormValues): Promise<ConnectionProfile | null> => {
    const input = buildInput(values);
    // The fields as typed (`values` may be the checked, trimmed copy): the new clean state.
    const typed = form.getValues();
    // A saved Safe Mode 1 / 2 connection asks for its password before a save that weakens its
    // protection (a lower level, Read-only off, another password), as the toolbar lock does for
    // the level; once per dialog session.
    const changes = profile && !unlocked.current ? protectedChanges(profile, input) : [];
    if (profile && changes.length > 0) {
      if (!(await confirmProtectedChange(profile, changes.join("\n")))) return null;
      unlocked.current = true;
    }
    try {
      const saved = await save.mutateAsync(input);
      rememberSafeModeLevel(saved.id, saved.options.safeMode);
      savedOnce.current = true;
      // What is saved is no longer unsaved: closing after Test does not ask to discard it.
      form.reset(typed, { keepValues: true });
      onSaved?.(saved);
      return saved;
    } catch {
      return null;
    }
  };

  /**
   * A blank Name is filled in, visibly, before the form is checked: the database file, database
   * or host names the connection, like the name a connection URL gets.
   */
  const fillBlankName = () => {
    if (form.getValues("name").trim() !== "") return;
    form.setValue("name", defaultConnectionName(form.getValues(), KIND_LABEL[kind]), {
      shouldDirty: true,
    });
  };

  /** Save, or Save + Connect (the form's default action, like TablePlus). */
  const submit = (connect: boolean) => (e?: React.BaseSyntheticEvent) => {
    fillBlankName();
    return form.handleSubmit(async (values) => {
      setBusy(connect ? "connect" : "save");
      const updating = profile !== null || savedOnce.current;
      const saved = await persist(values);
      setBusy(null);
      // The form stays open when saving failed.
      if (!saved) return;
      if (!connect) toast.success(updating ? "Connection updated" : "Connection created");
      if (!connect) {
        onOpenChange(false);
        return;
      }
      if (!windowMode && values.passwordMode === "ask" && askedPassword.current !== null)
        handOverPassword(saved.id, askedPassword.current);
      // An open session keeps its old settings: Connect switches to it, so say how to apply them.
      if (profile && openConnectionOf(saved.id))
        toast.message("Connection updated", {
          description: `Reconnect (${formatCombo(shortcutFor("connection.reconnect") ?? "Mod+Shift+R")}) to apply the changes to the open session.`,
        });
      if (onConnect) {
        try {
          await onConnect(saved);
        } catch (error) {
          toast.error("Could not start the connection", {
            description: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        onOpenChange(false);
      } else {
        onOpenChange(false);
        openProfile(saved.id);
      }
    }, onInvalid)(e);
  };

  /**
   * Test: saves the (valid) connection first, as TablePlus does, then tries it. An "Ask every
   * time" connection asks for its password (once per dialog session while it works).
   */
  const onTest = async () => {
    fillBlankName();
    const valid = await form.trigger();
    if (!valid) {
      onInvalid(form.formState.errors);
      return;
    }
    const values = form.getValues();
    setTesting(true);
    try {
      if (!(await persist(values))) return;
      const input = buildInput(values);
      if (values.passwordMode === "ask") {
        askedPassword.current ??= await askConnectionPassword(
          values.name,
          "test",
          input.profile.driver,
        );
        input.password = askedPassword.current;
      }
      // The form's profile id also keys a pending SSH host key.
      const result = await test.mutateAsync(input);
      if (!result.ok) askedPassword.current = null;
    } catch (err) {
      // A failure is shown in the footer; a cancelled prompt shows nothing.
      if (!isPromptCancelled(err)) askedPassword.current = null;
    } finally {
      setTesting(false);
    }
  };

  /**
   * "Import from URL…" of the New connection sheet. An untouched sheet closes and the app's URL
   * dialog opens the form again with the link's values; a sheet with typed input stays open
   * under the URL dialog, which fills it in without losing what was typed (`mergeUrlIntoForm`).
   */
  const importFromUrl = () => {
    if (windowMode) {
      setUrlOpen(true);
      return;
    }
    if (dirty) {
      setUrlOpen(true);
      return;
    }
    onOpenChange(false);
    openConnectionUrlDialog();
  };

  const mergeUrl = (parsed: ParsedConnectionUrl) => {
    const { connectTimeout, defaultSafeMode } = getPrefs();
    unread.current = null;
    // Still unsaved: the baseline stays the form as opened, so closing asks first.
    form.reset(mergeUrlIntoForm(form.getValues(), parsed, connectTimeout, defaultSafeMode), {
      keepDefaultValues: true,
    });
    test.reset();
    askedPassword.current = null;
    setStep("form");
    requestAnimationFrame(() => form.setFocus("name"));
  };

  const toggleSsh = () => {
    const on = !sshEnabled;
    form.setValue("sshEnabled", on, { shouldDirty: true });
    if (!on) return;
    requestAnimationFrame(() => {
      sshRef.current?.scrollIntoView?.({ block: "nearest" });
      if (form.getValues("sshHost") === "") form.setFocus("sshHost");
    });
  };

  const toggleAdvanced = () => {
    setAdvancedOpen((v) => !v);
    if (!advancedOpen)
      requestAnimationFrame(() => advancedRef.current?.scrollIntoView?.({ block: "nearest" }));
  };

  const modalClassName = cn(
    "flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0",
    step === "form"
      ? "sm:max-w-[600px]"
      : built.length > 4
        ? "h-[min(34rem,calc(100dvh-4rem))] sm:max-w-[min(48rem,calc(100%-2rem))]"
        : "sm:max-w-[34rem]",
  );
  const content = (
    <>
      {step === "driver" ? (
        <>
          <DialogHeader className="shrink-0 gap-3 border-b px-4 py-3 pr-12">
            <div className="flex flex-col gap-1">
              <DialogTitle className="text-sm">New Connection</DialogTitle>
              <DialogDescription className="text-xs">
                Choose the database you are connecting to.
              </DialogDescription>
            </div>
            {built.length > 4 && (
              <div className="relative">
                <Search
                  aria-hidden
                  className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
                />
                <Input
                  value={kindQuery}
                  onChange={(e) => {
                    const q = e.target.value;
                    setKindQuery(q);
                    // The selection follows the search: the first match once the picked one is gone.
                    const shown = matchingKinds(built, q);
                    if (shown.length > 0 && !shown.includes(pickedDriver))
                      setPickedDriver(shown[0]!);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && matchingKinds(built, kindQuery).length > 0) {
                      e.preventDefault();
                      pickDriver(pickedDriver);
                    }
                  }}
                  aria-label="Search databases"
                  placeholder="Search"
                  className="h-7 rounded-md pl-7 text-xs md:text-xs"
                  spellCheck={false}
                  autoComplete="off"
                  autoFocus
                />
              </div>
            )}
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <DriverPicker
              kinds={matchingKinds(built, kindQuery)}
              wide={built.length > 4}
              value={pickedDriver}
              onChange={setPickedDriver}
              onConfirm={pickDriver}
            />
          </div>
          <DialogFooter className="m-0 shrink-0 items-center sm:justify-between">
            <Button type="button" variant="ghost" size="sm" onClick={importFromUrl}>
              <Link2 aria-hidden /> Import from URL…
            </Button>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={guard.requestClose}>
                Cancel
              </Button>
              <Button type="button" size="sm" onClick={() => pickDriver(pickedDriver)}>
                Create
              </Button>
            </div>
          </DialogFooter>
        </>
      ) : (
        <form onSubmit={submit(true)} className="flex min-h-0 flex-1 flex-col">
          {!windowMode && (
            <DialogHeader className="shrink-0 flex-row items-center gap-3 border-b px-4 py-3 pr-12">
              <DriverBadge kind={kind} color={form.watch("color")} />
              <div className="flex min-w-0 flex-col gap-1">
                <DialogTitle className="truncate text-sm">{title}</DialogTitle>
                <DialogDescription className="text-xs">
                  Credentials are stored in the {SECRET_STORE}, never in plain files.
                </DialogDescription>
              </div>
              {profile === null && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ml-auto shrink-0"
                  onClick={importFromUrl}
                  title="Fill the form from a connection URL (postgres://, mysql://, sqlite://…)"
                >
                  <Link2 aria-hidden /> Import from URL…
                </Button>
              )}
            </DialogHeader>
          )}
          <div
            className={cn(
              "flex min-h-0 flex-1 flex-col overflow-y-auto",
              windowMode ? "gap-3 p-4" : "gap-5 p-4",
            )}
          >
            <GeneralFields
              form={form}
              kindUi={kindUi}
              built={built}
              hasStoredPassword={secret.data?.hasPassword ?? false}
              groups={groups}
              onBootstrap={() => setBootstrapOpen(true)}
              onEditTags={() => setTagsOpen(true)}
              onSwitchKind={(next) => void startKind(next)}
              windowMode={windowMode}
            />
            {sshEnabled && desc.ssh !== "none" && (
              <Section title={sftp ? "SSH (SFTP)" : "SSH tunnel"} sectionRef={sshRef}>
                <SshFields form={form} />
              </Section>
            )}
            {advancedOpen && (
              <Section title="Advanced" sectionRef={advancedRef}>
                {windowMode && (
                  <ConnectionMetaFields
                    form={form}
                    groups={groups}
                    built={built}
                    onSwitchKind={(next) => void startKind(next)}
                  />
                )}
                <AdvancedFields form={form} />
              </Section>
            )}
          </div>
          {testFailure !== null && !testRunning && (
            <TestFailure key={testFailure} message={testFailure} />
          )}
          <DialogFooter
            className={cn(
              "m-0 shrink-0 flex-row items-center sm:justify-between",
              windowMode && "gap-2 border-t px-3 py-2",
            )}
          >
            <div className="flex shrink-0 items-center gap-2">
              {desc.ssh !== "none" && (
                <Button
                  type="button"
                  variant="outline"
                  size={windowMode ? "xs" : "sm"}
                  aria-pressed={sshEnabled}
                  onClick={toggleSsh}
                  title={
                    sftp
                      ? "Open a database file on an SSH server (downloaded over SFTP)"
                      : "Connect through an SSH tunnel"
                  }
                  className={cn(
                    sshEnabled &&
                      "border-brand/50 bg-brand-soft text-brand hover:bg-brand-soft hover:text-brand dark:border-brand/50 dark:bg-brand-soft",
                  )}
                >
                  <Network aria-hidden /> Over SSH
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size={windowMode ? "xs" : "sm"}
                aria-expanded={advancedOpen}
                onClick={toggleAdvanced}
              >
                <ChevronRight
                  aria-hidden
                  className={cn(
                    "transition-transform duration-150 motion-reduce:transition-none",
                    advancedOpen && "rotate-90",
                  )}
                />
                Advanced
              </Button>
            </div>
            <div className="flex min-w-0 flex-1 justify-center">
              <TestStatus result={testResult} error={testError} testing={testRunning} />
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size={windowMode ? "xs" : "sm"}
                onClick={submit(false)}
                disabled={busy !== null}
                aria-busy={busy === "save" || undefined}
              >
                {busy === "save" && <LoaderCircle aria-hidden className="animate-spin" />}
                {busy === "save" ? "Saving…" : "Save"}
              </Button>
              <Button
                type="button"
                variant="outline"
                size={windowMode ? "xs" : "sm"}
                onClick={onTest}
                disabled={testRunning || busy !== null}
                aria-busy={testRunning || undefined}
                title="Save and test the connection"
              >
                Test
              </Button>
              <Button
                type="submit"
                size={windowMode ? "xs" : "sm"}
                disabled={busy !== null}
                aria-busy={busy === "connect" || undefined}
              >
                {busy === "connect" && <LoaderCircle aria-hidden className="animate-spin" />}
                {busy === "connect" ? "Connecting…" : "Connect"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      )}
      {/* Nested inside the form's content, so clicks in it do not dismiss the form. */}
      <BootstrapCommandsDialog
        open={bootstrapOpen}
        value={form.watch("startupSql")}
        script={form.watch("bootstrapScript")}
        driver={driver}
        onOpenChange={setBootstrapOpen}
        onSave={(sql, script) => {
          form.setValue("startupSql", sql, { shouldDirty: true });
          form.setValue("bootstrapScript", script, { shouldDirty: true });
        }}
      />
      <EditTagsDialog
        open={tagsOpen}
        onOpenChange={setTagsOpen}
        current={form.watch("tag")}
        onRenamed={(from, to) => {
          if (form.getValues("tag") === from) form.setValue("tag", to, { shouldDirty: true });
        }}
      />
      <ConnectionUrlDialog open={urlOpen} onOpenChange={setUrlOpen} onParsed={mergeUrl} />
    </>
  );

  if (windowMode)
    return (
      <main
        className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          guard.requestClose();
        }}
      >
        <header className="border-border relative flex h-8 shrink-0 items-center justify-center border-b px-8 text-xs font-medium">
          {KIND_LABEL[kind]}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close connection form"
            className="absolute top-1 right-1"
            onClick={guard.requestClose}
          >
            <X aria-hidden />
          </Button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col">{content}</div>
        {guard.confirm}
      </main>
    );

  return (
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      {/* Header and footer stay put; the body scrolls when the window is short (min 600px). */}
      <DialogContent {...guard.contentProps} className={modalClassName}>
        {content}
      </DialogContent>
      {guard.confirm}
    </Dialog>
  );
}

/** The host key was not trusted or the SSH 2FA question was cancelled: nothing went wrong. */
function testDeclined(error: Error): boolean {
  return hostKeyDeclined(error) || toIpcError(error).code === "CANCELLED";
}

/**
 * The footer's compact line for the last Test: "Testing…" while it runs (a slow SSH or remote
 * test must not look frozen), then the server version, latency and tunnel, or a declined
 * question. A failure gets the full-width strip above the footer instead (`TestFailure`).
 */
function TestStatus({
  result,
  error,
  testing,
}: {
  result: ReturnType<typeof useTestConnection>["data"];
  error: Error | null;
  testing: boolean;
}) {
  if (testing)
    return (
      <span role="status" className="text-muted-foreground flex items-center gap-1 text-xs">
        <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />
        Testing…
      </span>
    );
  if (result?.ok)
    return (
      <span
        role="status"
        className="text-success flex min-w-0 items-center gap-1 text-xs"
        title={result.message}
      >
        <Check aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">
          {`${result.serverVersion ?? "OK"} · ${result.latencyMs} ms${result.tunnelUsed ? " · via SSH" : ""}`}
        </span>
      </span>
    );
  if (error && testDeclined(error))
    return (
      <span
        role="status"
        className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs"
        title={error.message}
      >
        <ShieldOff aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">
          {hostKeyDeclined(error) ? "Host key not trusted" : "Canceled"}
        </span>
      </span>
    );
  return null;
}

/** A failure over three lines folds: "Show more" unfolds it. */
const FOLDED_FAILURE_CHARS = 240;

/**
 * Why the last Test failed, in full: driver errors (auth, TLS, DNS) are often long and are what
 * the user needs to fix the form, so they wrap, can be selected, and have Copy.
 */
function TestFailure({ message }: { message: string }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const long = message.length > FOLDED_FAILURE_CHARS || message.split("\n").length > 3;
  return (
    <div
      role="alert"
      className="border-error/30 bg-error/5 text-error flex shrink-0 items-start gap-2 border-t px-4 py-2 text-xs"
    >
      <X aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <p
        className={cn(
          "min-w-0 flex-1 overflow-y-auto leading-4 break-words whitespace-pre-wrap select-text",
          expanded ? "max-h-40" : "line-clamp-3",
        )}
      >
        {message}
      </p>
      <div className="flex shrink-0 items-center gap-1">
        {long && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? "Show less" : "Show more"}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => void writeClipboard(message).then(() => setCopied(true))}
        >
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}
