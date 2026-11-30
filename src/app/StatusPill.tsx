import { LoaderCircle, Unplug } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useCustomTags } from "@/features/connections/tags";
import { useProfiles } from "@/features/connections/useConnections";
import { actions } from "@/features/palette/actions";
import { useReconnectInFlight } from "@/hooks/useConnectionEvents";
import { accentColor, hexForeground, isHexColor } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useActiveConnection } from "@/stores/connections";
import { useActiveTab } from "@/stores/tabs";
import { StatusDetails } from "./StatusDetails";
import { useSessionDetails } from "./statusDetailsModel";
import { pillModel, pillText, tagLabel, type SegmentRole } from "./statusPillModel";
import { ToolbarTip } from "./ToolbarButton";

/** Preserve the profile and visible object as long as possible at narrow widths. */
const SHRINK: Record<SegmentRole, string> = {
  state: "shrink-0",
  server: "shrink-[3]",
  transport: "shrink-[6]",
  name: "shrink",
  database: "shrink-[4]",
  schema: "shrink-[8]",
  object: "shrink",
};

/** The segments TablePlus writes in capitals: the connection's name, its database, SSH / TLS. */
const UPPER: ReadonlySet<SegmentRole> = new Set<SegmentRole>(["name", "database", "transport"]);

/**
 * TablePlus's pill: a 36px capsule that fills the toolbar between its clusters, its text 12px
 * monospace, left-aligned and inset 13px.
 */
const PILL =
  "focus-visible:ring-ring/50 flex h-9 min-w-48 flex-1 items-center @max-3xl/toolbar:min-w-28 justify-start gap-0 overflow-hidden rounded-full border-0 px-3 font-mono text-[12px] leading-4 font-normal outline-none transition-colors focus-visible:ring-2";

/** Without a connection: a faint capsule with a centred note. */
const NEUTRAL =
  "bg-foreground/[0.06] hover:bg-foreground/10 aria-expanded:bg-foreground/10 text-muted-foreground font-sans justify-center";

/**
 * Connected: filled solid with the connection colour (`--pill-accent`, a touch deeper), as
 * TablePlus fills its pill with it, the "which server am I on" cue at a glance. The text takes
 * `--pill-fg`: white, or near-black on a light colour.
 */
const FILLED =
  "bg-[color-mix(in_oklab,var(--pill-accent)_85%,black)] hover:bg-[color-mix(in_oklab,var(--pill-accent)_92%,white)] aria-expanded:bg-[color-mix(in_oklab,var(--pill-accent)_92%,white)] text-[var(--pill-fg)]";

/**
 * A connection with no colour of its own: TablePlus's default solid green (`--status-pill-local`),
 * as its local sample shows it, not the app accent.
 */
const DEFAULT_FILL =
  "bg-status-pill-local hover:bg-[color-mix(in_oklab,var(--status-pill-local)_92%,white)] aria-expanded:bg-[color-mix(in_oklab,var(--status-pill-local)_92%,white)] text-[var(--pill-fg)]";

/** Lost / reconnecting: the warning colour, whatever the connection's own. */
const WARNING =
  "bg-warning/10 border border-warning/40 text-foreground hover:bg-warning/15 aria-expanded:bg-warning/15";

/** The pill's text colour on the connection colour: near-black on yellow or a light custom one. */
function pillForeground(color: string | null | undefined): string {
  if (color === "yellow") return "oklch(0.2 0 0)";
  return isHexColor(color) ? hexForeground(color) : "var(--status-pill-fg, #fff)";
}

/** A separator with its spaces kept (` | ` after the tag, ` : ` between segments). */
function Sep({ text }: { text: string }) {
  return <span className="shrink-0 whitespace-pre">{text}</span>;
}

/**
 * The toolbar's status pill: the active connection (tag, server, SSH / TLS, name, database) and
 * what the visible tab shows, filled with the connection colour
 * (`LOCAL | SQLite 3.51.1 : TABLER SAMPLE : SAMPLE.SQLITE`). Click → the
 * session's details with the connection colour (TablePlus: "click the status bar to see details
 * and recolour the connection"); without a connection → switch connection (⇧⌘K).
 */
export function StatusPill() {
  const active = useActiveConnection();
  const tab = useActiveTab();
  const profiles = useProfiles();
  const busy = useReconnectInFlight(active?.info.connectionId ?? null);
  // Custom tag colours (re-renders once they are loaded or edited).
  useCustomTags();
  const details = useSessionDetails(active);
  const [open, setOpen] = useState(false);

  if (!active) {
    return (
      <ToolbarTip label="Switch connection" action="palette.connections">
        <button
          type="button"
          data-slot="status-pill"
          aria-label="No connection (switch connection)"
          onClick={() => void actions.run("palette.connections")}
          className={cn(PILL, NEUTRAL, "text-muted-foreground")}
        >
          No connection
        </button>
      </ToolbarTip>
    );
  }

  const profile = profiles.data?.find((p) => p.id === active.info.profileId) ?? null;
  const tag = profile?.options.tag ?? null;
  const model = pillModel(active, tab, tag, busy, details?.tls ?? false);
  const text = pillText(model);
  const StateIcon = model.problem === "reconnecting" ? LoaderCircle : Unplug;
  const color = active.info.color || null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ToolbarTip label="Connection details">
        <PopoverTrigger asChild>
          <button
            type="button"
            data-slot="status-pill"
            data-state={model.problem ?? "connected"}
            data-color={color ?? "default"}
            aria-label={`${text} (connection details)`}
            className={cn(PILL, model.problem ? WARNING : color ? FILLED : DEFAULT_FILL)}
            style={
              model.problem
                ? undefined
                : ({
                    ...(color ? { "--pill-accent": accentColor(color) } : {}),
                    "--pill-fg": pillForeground(color),
                  } as CSSProperties)
            }
          >
            {model.problem && <StateIcon aria-hidden className="mr-1.5 size-4 shrink-0" />}
            {model.tag && (
              <>
                <span data-slot="status-pill-tag" className="max-w-24 shrink-0 truncate">
                  {tagLabel(model.tag)}
                </span>
                <Sep text=" | " />
              </>
            )}
            <span className="flex min-w-0 items-center" aria-hidden>
              {model.segments.map((s, i) => (
                <span
                  key={`${s.role}:${i}`}
                  data-role={s.role}
                  className={cn(
                    "flex min-w-0 items-center",
                    SHRINK[s.role],
                    s.role === "schema" && "hidden @min-[920px]/toolbar:flex",
                  )}
                >
                  {i > 0 && <Sep text=" : " />}
                  <span className={cn("min-w-0 truncate", UPPER.has(s.role) && "uppercase")}>
                    {s.text}
                  </span>
                </span>
              ))}
            </span>
          </button>
        </PopoverTrigger>
      </ToolbarTip>
      <PopoverContent align="center" sideOffset={6} className="w-80 p-3">
        <StatusDetails
          conn={active}
          profile={profile}
          details={details}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}
