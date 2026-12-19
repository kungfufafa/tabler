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

/** Give connection identity the space first, based on the pill's own available width. */
const SEGMENT_LAYOUT: Record<SegmentRole, string> = {
  state: "hidden shrink-[2] @min-[220px]/status:flex",
  server: "hidden shrink-[3] @min-[460px]/status:flex",
  transport: "hidden shrink-0 @min-[460px]/status:flex",
  name: "shrink",
  database: "hidden shrink-[2] @min-[200px]/status:flex",
  schema: "hidden shrink-[6] @min-[500px]/status:flex",
  object: "hidden shrink-[2] @min-[320px]/status:flex",
};

/** The segments TablePlus writes in capitals: the connection's name, its database, SSH / TLS. */
const UPPER: ReadonlySet<SegmentRole> = new Set<SegmentRole>(["name", "database", "transport"]);

/**
 * TablePlus's pill: a 36px capsule that fills the toolbar between its clusters, its text 12px
 * monospace, left-aligned and inset 13px.
 */
const PILL =
  "focus-visible:ring-ring/50 flex h-9 min-w-48 flex-1 items-center justify-start gap-0 overflow-hidden rounded-full border-0 px-3 font-mono text-[12px] leading-4 font-normal outline-none transition-colors focus-visible:ring-2 @max-3xl/toolbar:min-w-8 @max-3xl/toolbar:px-1.5 @max-2xl/toolbar:min-w-6";

/** Without a connection: a faint capsule with a centred note. */
const NEUTRAL =
  "glass-capsule hover:bg-[var(--glass-fill-hover)] aria-expanded:bg-[var(--glass-fill-hover)] text-muted-foreground font-sans justify-center";

const PILL_GLASS_RIM =
  "[background-image:linear-gradient(180deg,rgb(255_255_255/0.14)_0%,rgb(255_255_255/0.02)_50%,rgb(255_255_255/0.07)_100%)] shadow-[inset_0_1px_0.5px_0_rgb(255_255_255/0.34),inset_0_-1px_0.5px_0_rgb(255_255_255/0.12),inset_0_0_10px_0_rgb(255_255_255/0.08),0_2px_6px_-1px_rgb(0_0_0/0.28)] ring-1 ring-inset ring-white/20";

/**
 * Connected: filled solid with the connection colour (`--pill-accent`, a touch deeper), as
 * TablePlus fills its pill with it, the "which server am I on" cue at a glance. The text takes
 * `--pill-fg`: white, or near-black on a light colour.
 */
const FILLED = cn(
  PILL_GLASS_RIM,
  "bg-[color-mix(in_oklab,var(--pill-accent)_85%,black)] hover:bg-[color-mix(in_oklab,var(--pill-accent)_92%,white)] aria-expanded:bg-[color-mix(in_oklab,var(--pill-accent)_92%,white)] text-[var(--pill-fg)]",
);

/**
 * A connection with no colour of its own: TablePlus's default solid green (`--status-pill-local`),
 * as its local sample shows it, not the app accent.
 */
const DEFAULT_FILL = cn(
  PILL_GLASS_RIM,
  "bg-status-pill-local hover:bg-[color-mix(in_oklab,var(--status-pill-local)_92%,white)] aria-expanded:bg-[color-mix(in_oklab,var(--status-pill-local)_92%,white)] text-[var(--pill-fg)]",
);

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
      <ToolbarTip label={<span className="max-w-80 wrap-anywhere">{text}</span>}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-slot="status-pill"
            data-state={model.problem ?? "connected"}
            data-color={color ?? "default"}
            aria-label={`${text} (connection details)`}
            className={cn(
              PILL,
              "@container/status",
              model.problem ? WARNING : color ? FILLED : DEFAULT_FILL,
            )}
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
              <span className="hidden shrink-0 items-center @min-[144px]/status:flex" aria-hidden>
                <span data-slot="status-pill-tag" className="max-w-24 truncate">
                  {tagLabel(model.tag)}
                </span>
                <Sep text=" | " />
              </span>
            )}
            <span className="flex min-w-0 items-center" aria-hidden>
              {model.segments.map(({ role, text }) => {
                // Optional segments keep their own separator on the side nearest the name.
                const beforeName = role === "state" || role === "server" || role === "transport";
                return (
                  <span
                    key={role}
                    data-role={role}
                    className={cn("flex min-w-0 items-center", SEGMENT_LAYOUT[role])}
                  >
                    {role !== "name" && !beforeName && <Sep text=" : " />}
                    <span className={cn("min-w-0 truncate", UPPER.has(role) && "uppercase")}>
                      {text}
                    </span>
                    {beforeName && <Sep text=" : " />}
                  </span>
                );
              })}
            </span>
          </button>
        </PopoverTrigger>
      </ToolbarTip>
      <PopoverContent
        align="center"
        sideOffset={6}
        className="w-[21rem] rounded-2xl [background-image:radial-gradient(120%_55%_at_50%_0%,color-mix(in_oklab,var(--pill-accent)_14%,transparent),transparent_72%)] p-3.5"
        style={
          {
            "--pill-accent": color ? accentColor(color) : "var(--status-pill-local)",
          } as CSSProperties
        }
      >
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
