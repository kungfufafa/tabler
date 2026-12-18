import { EmptyState } from "@/components/EmptyState";
import { Kbd } from "@/components/Kbd";
import { QuietStatus } from "@/components/QuietLoading";
import {
  ChevronDown,
  Copy,
  FileCode,
  FileImage,
  Focus,
  LayoutTemplate,
  Maximize,
  RefreshCw,
  Search,
  Spline,
  Workflow,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { DialogConnectionNotice } from "@/features/connections/DialogConnectionNotice";
import { compileSearch, isSearching } from "@/features/objects/search";
import { useAction } from "@/features/palette/actions";
import { useSchemas } from "@/features/sidebar/useSchemaTree";
import { useUiText } from "@/lib/i18n/messages";
import { formatCombo, isMac } from "@/lib/keys/combo";
import { cn } from "@/lib/utils";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { useTabsStore, type TableView } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import type { TableRef } from "@/lib/ipc";
import { DiagramScene } from "./DiagramScene";
import { copyDiagramSvg, exportDiagram, type ExportInput } from "./export";
import type { LineStyle } from "./geometry";
import {
  connectedTables,
  isLocal,
  relationsAmong,
  relationsOf,
  visibleTables,
  withNeighbours,
} from "./graph";
import { autoLayout, boundsOf, placeTables, rectsOf, type Positions, type Size } from "./layout";
import { useDiagramSchema } from "./queries";
import { LIVE_PALETTE, type SceneFocus, type SceneHandlers } from "./scene";
import type { DiagramRequest } from "./store";
import {
  centerOn,
  fitView,
  forgetPositions,
  IDENTITY,
  loadLineStyle,
  loadPositions,
  PAN_STEP,
  PAN_STEP_LARGE,
  positionsKey,
  saveLineStyle,
  savePositions,
  zoomAt,
  ZOOM_STEP,
  type View,
} from "./viewport";

/** Pointer travel (px) below which a press is a click, not a drag. */
const DRAG_THRESHOLD = 3;

const EMPTY: ReadonlySet<string> = new Set();

const CONNECTION_NOTICES = {
  lost: "Connection lost. Refresh will be available after reconnecting.",
  reconnecting: "Reconnecting…",
  disconnected: "Connection closed. Reopen the diagram from a connected workspace.",
  switching: "Switching database…",
} as const;

type Gesture =
  | {
      kind: "card";
      name: string;
      names: string[];
      origin: Positions;
      additive: boolean;
      startX: number;
      startY: number;
      moved: boolean;
    }
  | {
      kind: "pan";
      origin: View;
      additive: boolean;
      startX: number;
      startY: number;
      moved: boolean;
    };

function isTextField(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.matches("input, textarea, select");
}

const message = (e: unknown) =>
  e instanceof Error
    ? e.message
    : typeof e === "object" && e && "message" in e
      ? String(e.message)
      : String(e);

/**
 * Generate Diagram… (spec §11.4 / §11.5): the ER diagram of a schema. Tables are cards (PK key,
 * FK arrow, type), foreign keys crow's-foot lines between the column rows. Cards can be dragged
 * (positions are remembered per profile, database and schema); the canvas pans and zooms.
 */
export function DiagramDialog({
  request,
  openingConnection,
  onClose,
  onTableOpen,
  navigationError,
  windowed = false,
  checkConnection,
}: {
  request: DiagramRequest;
  /** The inline owner's target. Native children receive an already scoped connection mirror. */
  openingConnection?: OpenConnection;
  onClose: () => void;
  onTableOpen?: ((table: TableRef, view: TableView) => void) | null;
  navigationError?: string | null;
  windowed?: boolean;
  checkConnection?: () => Promise<boolean>;
}) {
  const t = useUiText();
  const { connectionId } = request;
  const live = useConnectionsStore((s) => s.byId[connectionId]);
  const [retired, setRetired] = useState(false);
  // A database switch can reuse the session ID. Keep this opening on the source it displayed.
  const sourceChanged = openingConnection && live && !sameConnectionTarget(openingConnection, live);
  if (sourceChanged && !retired) setRetired(true);
  const conn = retired || sourceChanged ? undefined : live;
  const status = conn?.switchingDatabase ? "switching" : (conn?.status ?? "disconnected");
  const available = status === "connected";
  const schemas = useSchemas(conn ? connectionId : null);
  const currentSchema =
    request.schema ??
    conn?.currentSchema ??
    schemas.data?.find((s) => s.isDefault)?.name ??
    schemas.data?.[0]?.name ??
    null;
  const [schema, setSchema] = useState(currentSchema);
  if (schema === null && currentSchema !== null) setSchema(currentSchema);
  const query = useDiagramSchema(connectionId, schema, available);
  // The verified replacement loads a new schema snapshot. Keep the old scene visible until then.
  const currentScene = conn ? query.data : undefined;
  const [lastScene, setLastScene] = useState(currentScene);
  if (currentScene !== undefined && currentScene !== lastScene) setLastScene(currentScene);
  const data = currentScene ?? lastScene;
  const refreshingScene = available && query.isPending && data !== undefined;
  const storageKey =
    schema !== null && conn
      ? positionsKey(conn.info.profileId, conn.info.currentDatabase, schema)
      : null;

  const [selection, setSelection] = useState<ReadonlySet<string>>(
    () => new Set((request.tables ?? []).map((t) => t.name)),
  );
  const initialSelection = useRef(selection);
  // Opening one table from the sidebar shows the schema and its connected component.
  // An explicit multi-table diagram still starts with the requested tables and neighbours.
  const [onlySelected, setOnlySelected] = useState((request.tables?.length ?? 0) > 1);
  const [positions, setPositions] = useState<Positions | null>(null);
  const [view, setView] = useState<View>(IDENTITY);
  const [search, setSearch] = useState("");
  const [lineStyle, setLineStyleState] = useState<LineStyle>(loadLineStyle);
  const [hovered, setHovered] = useState<string | null>(null);
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  const [panning, setPanning] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);

  const canvasRef = useRef<HTMLDivElement>(null);
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const attachCanvas = useCallback((element: HTMLDivElement | null) => {
    canvasRef.current = element;
    // The dialog portal mounts its content after DiagramDialog's own first effects.
    setCanvas(element);
  }, []);
  const searchRef = useRef<HTMLInputElement>(null);

  // Tables and selection as they are now (the selection may name tables that are gone).
  const names = useMemo(() => new Set(data?.tables.map((t) => t.ref.name)), [data]);
  const selected = useMemo(
    () => new Set([...selection].filter((n) => names.has(n))),
    [selection, names],
  );
  const visible = useMemo(
    () => (data ? visibleTables(data, selected, onlySelected) : []),
    [data, selected, onlySelected],
  );
  const visibleNames = useMemo(() => new Set(visible.map((t) => t.ref.name)), [visible]);
  const drawn = useMemo(
    () => (data ? relationsAmong(data, visibleNames) : []),
    [data, visibleNames],
  );
  const external = useMemo(
    () => data?.relations.filter((r) => !isLocal(r, data.schema)).length ?? 0,
    [data],
  );
  const matches = useMemo(() => {
    if (!isSearching(search)) return EMPTY;
    const match = compileSearch(search);
    return new Set(visible.filter((t) => match(t.ref.name)).map((t) => t.ref.name));
  }, [search, visible]);

  // Latest values for the window-level pointer handlers.
  const latest = useRef({
    view,
    positions,
    selected,
    visible,
    size,
    spaceHeld,
    storageKey,
    onlySelected,
  });
  useLayoutEffect(() => {
    latest.current = {
      view,
      positions,
      selected,
      visible,
      size,
      spaceHeld,
      storageKey,
      onlySelected,
    };
  });

  // Positions: the remembered ones (tables added since get an automatic place).
  useEffect(() => {
    if (!data) return;
    setPositions((prev) =>
      placeTables(
        data.tables,
        data.relations,
        data.schema,
        prev ?? (storageKey ? loadPositions(storageKey) : null),
      ),
    );
  }, [data, storageKey]);

  // The canvas size, for fitting.
  useLayoutEffect(() => {
    if (!canvas) return;
    const measure = () => {
      const r = canvas.getBoundingClientRect();
      setSize((s) => (s.w === r.width && s.h === r.height ? s : { w: r.width, h: r.height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [canvas]);

  const fitTo = useCallback((tables = latest.current.visible) => {
    const { positions: p, size: s } = latest.current;
    if (!p || s.w === 0 || s.h === 0) return;
    setView(fitView(boundsOf(tables, p), s));
  }, []);

  // Fit once the cards and the canvas size are known.
  const fitted = useRef(false);
  useEffect(() => {
    if (fitted.current || !positions || size.w === 0 || size.h === 0 || visible.length === 0)
      return;
    fitted.current = true;
    // Start near the table opened from the sidebar. Fit remains available for the entire schema.
    const initialComponent =
      data && request.tables?.length === 1 ? connectedTables(data, selected) : null;
    const initialTables =
      initialComponent && selected.size > 0
        ? visible.filter((table) => initialComponent.has(table.ref.name))
        : visible;
    setView(fitView(boundsOf(initialTables, positions), size));
  }, [positions, size, visible, data, request.tables, selected]);

  const center = () => ({ x: latest.current.size.w / 2, y: latest.current.size.h / 2 });
  const zoomBy = (factor: number) => setView((v) => zoomAt(v, factor, center()));
  const actualSize = () => setView((v) => zoomAt(v, 1 / v.k, center()));

  const setLineStyle = (style: LineStyle) => {
    setLineStyleState(style);
    saveLineStyle(style);
  };

  const canRead = useCallback(() => {
    const current = useConnectionsStore.getState().byId[connectionId];
    return (
      available &&
      current?.status === "connected" &&
      !current.switchingDatabase &&
      (!openingConnection || sameConnectionTarget(openingConnection, current))
    );
  }, [available, connectionId, openingConnection]);
  const refresh = () => {
    if (schema !== null && !query.isFetching && canRead()) {
      void query.refetch({ cancelRefetch: false });
    }
  };

  const openTable = useCallback(
    (name: string, kind: TableView) => {
      if (
        !canRead() ||
        schema === null ||
        !query.isSuccess ||
        !query.data.tables.some((table) => table.ref.name === name)
      )
        return;
      if (onTableOpen !== undefined) {
        onTableOpen?.({ schema, name }, kind);
        return;
      }
      if (!useTabsStore.getState().navigateTable(connectionId, { schema, name }, kind)) return;
      useUiStore.getState().setView("workspace");
      onClose();
    },
    [canRead, connectionId, schema, onClose, onTableOpen, query.isSuccess, query.data],
  );

  // ⌘W closes the diagram (its handler stacks on the tab's while open).
  useAction("tab.close", onClose);

  // --- pointer: drag cards, pan the background ------------------------------------------------

  const activeGesture = useRef<{
    pointerId: number;
    cancel: () => void;
    detach: () => void;
  } | null>(null);
  const suppressClick = useRef(false);
  useLayoutEffect(() => () => activeGesture.current?.detach(), []);

  const prepareGesture = useCallback((pointerId: number) => {
    const active = activeGesture.current;
    if (active && active.pointerId !== pointerId) return false;
    // A second press from the same pointer means its previous release was missed.
    active?.cancel();
    return true;
  }, []);

  const select = useCallback((name: string, additive: boolean) => {
    setSelection((prev) => {
      if (!additive) return new Set([name]);
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const startGesture = useCallback(
    (g: Gesture, { pointerId, pointerType, button }: PointerEvent) => {
      suppressClick.current = false;
      const originKey = latest.current.storageKey;
      const mouseButton = pointerType === "mouse" ? (button === 1 ? 4 : 1) : 0;
      let movedCards: Positions | null = null;
      const move = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        if (mouseButton && !(e.buttons & mouseButton)) {
          cancel();
          return;
        }
        const dx = e.clientX - g.startX;
        const dy = e.clientY - g.startY;
        if (!g.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        g.moved = true;
        if (g.kind === "pan") {
          setPanning(true);
          setView({ ...g.origin, x: g.origin.x + dx, y: g.origin.y + dy });
        } else {
          const k = latest.current.view.k;
          const next = Object.fromEntries(
            Object.entries(g.origin).map(([name, p]) => [
              name,
              { x: Math.round(p.x + dx / k), y: Math.round(p.y + dy / k) },
            ]),
          );
          movedCards = next;
          setPositions((prev) => (prev ? { ...prev, ...next } : prev));
        }
      };
      const up = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        if (mouseButton && e.button !== button) {
          cancel();
          return;
        }
        detach();
        suppressClick.current = g.moved;
        setPanning(false);
        if (g.kind === "pan") {
          // A click on the background clears the selection, unless it decides what is shown.
          if (!g.moved && !g.additive && !latest.current.onlySelected) setSelection(EMPTY);
          return;
        }
        if (!g.moved) {
          select(g.name, g.additive);
          return;
        }
        // Persist this drop before another gesture can change the displayed positions.
        const { positions: p, storageKey: key } = latest.current;
        if (p && key && key === originKey && movedCards)
          savePositions(key, { ...p, ...movedCards });
      };
      const cancel = () => {
        detach();
        suppressClick.current = true;
        setPanning(false);
        const current = latest.current;
        if (!g.moved || current.storageKey !== originKey) return;
        // A new press can follow in the same React event, before the restored state renders.
        if (g.kind === "pan") {
          current.view = g.origin;
          setView(g.origin);
        } else {
          const restore = (p: Positions | null) => (p ? { ...p, ...g.origin } : p);
          current.positions = restore(current.positions);
          setPositions(restore);
        }
      };
      const cancelPointer = (e: PointerEvent) => {
        if (e.pointerId === pointerId) cancel();
      };
      const detach = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancelPointer);
        window.removeEventListener("blur", cancel);
        activeGesture.current = null;
      };
      activeGesture.current = { pointerId, cancel, detach };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cancelPointer);
      window.addEventListener("blur", cancel);
    },
    [select],
  );

  const focusCanvas = () => {
    const el = canvasRef.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
  };

  const onCanvasPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.button !== 0 && e.button !== 1) || !prepareGesture(e.pointerId)) return;
    focusCanvas();
    startGesture(
      {
        kind: "pan",
        origin: latest.current.view,
        additive: e.metaKey || e.shiftKey || e.ctrlKey,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
      },
      e.nativeEvent,
    );
  };

  const handlers = useMemo<SceneHandlers>(
    () => ({
      onCardPointerDown: (name, e) => {
        // Space + drag pans, even over a card.
        if (e.button !== 0 || latest.current.spaceHeld) return;
        e.stopPropagation();
        if (!prepareGesture(e.pointerId)) return;
        focusCanvas();
        const { positions: p, selected: sel } = latest.current;
        if (!p) return;
        const moving = sel.has(name) ? [...sel].filter((n) => p[n]) : [name];
        startGesture(
          {
            kind: "card",
            name,
            names: moving,
            origin: Object.fromEntries(moving.map((n) => [n, p[n]!])),
            additive: e.metaKey || e.shiftKey || e.ctrlKey,
            startX: e.clientX,
            startY: e.clientY,
            moved: false,
          },
          e.nativeEvent,
        );
      },
      // A single click on a name only selects its card (the card's own press does that), so the
      // diagram stays open with its zoom, pan and filter: it is a canvas you work in.
      onNameClick: () => undefined,
      // Double-click opens the table's data; with ⌥ (Alt) its structure.
      onNameDoubleClick: (name: string, e: ReactMouseEvent<SVGTextElement>) => {
        if (suppressClick.current || e.metaKey || e.shiftKey || e.ctrlKey) return;
        openTable(name, e.altKey ? "structure" : "table");
      },
      onRelationHover: setHovered,
    }),
    [prepareGesture, startGesture, openTable],
  );

  // Wheel: pan; with ⌘ (or a pinch, which arrives as ⌃-wheel) zoom at the pointer. WebKit
  // reports trackpad pinches as gesture events instead.
  useEffect(() => {
    if (!canvas) return;
    const anchor = (e: { clientX: number; clientY: number }) => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : 1;
      if (e.metaKey || e.ctrlKey) {
        const factor = Math.exp(-e.deltaY * unit * (e.ctrlKey && !e.metaKey ? 0.01 : 0.0025));
        setView((v) => zoomAt(v, factor, anchor(e)));
      } else {
        setView((v) => ({ ...v, x: v.x - e.deltaX * unit, y: v.y - e.deltaY * unit }));
      }
    };
    let gestureStartK = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      gestureStartK = latest.current.view.k;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale?: number; clientX?: number; clientY?: number };
      const target = gestureStartK * (g.scale ?? 1);
      setView((v) =>
        zoomAt(v, target / v.k, anchor({ clientX: g.clientX ?? 0, clientY: g.clientY ?? 0 })),
      );
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("gesturestart", onGestureStart);
    canvas.addEventListener("gesturechange", onGestureChange);
    return () => {
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("gesturestart", onGestureStart);
      canvas.removeEventListener("gesturechange", onGestureChange);
    };
  }, [canvas]);

  // Space held = pan mode.
  useEffect(() => {
    const release = () => setSpaceHeld(false);
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") release();
    };
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", release);
    };
  }, []);

  // --- commands --------------------------------------------------------------------------------

  const selectAll = () => setSelection(new Set(latest.current.visible.map((t) => t.ref.name)));

  const toggleOnlySelected = () => {
    const next = !onlySelected;
    setOnlySelected(next);
    if (data) fitTo(visibleTables(data, selected, next));
  };

  // The Auto Layout Undo belongs to this diagram: its message goes away when the diagram closes.
  const undoToast = useRef<string | number | null>(null);
  useEffect(
    () => () => {
      if (undoToast.current !== null) toast.dismiss(undoToast.current);
    },
    [],
  );

  const autoArrange = () => {
    if (!data) return;
    // One click must not lose an arrangement for good: keep it for the toast's Undo.
    const before = latest.current.positions;
    const remembered = storageKey ? loadPositions(storageKey) !== null : false;
    const viewBefore = latest.current.view;
    if (storageKey) forgetPositions(storageKey);
    const fresh = autoLayout(data.tables, data.relations, data.schema);
    setPositions(fresh);
    const s = latest.current.size;
    if (s.w > 0) setView(fitView(boundsOf(visible, fresh), s));
    if (!before) return;
    if (undoToast.current !== null) toast.dismiss(undoToast.current);
    undoToast.current = toast.message(t("Tables rearranged"), {
      action: {
        label: t("Undo"),
        onClick: () => {
          undoToast.current = null;
          // Positions of another schema (switched meanwhile) must not land on this one.
          if (latest.current.storageKey !== storageKey) return;
          setPositions(before);
          setView(viewBefore);
          if (storageKey && remembered) savePositions(storageKey, before);
        },
      },
    });
  };

  const searchEnter = () => {
    if (matches.size === 0) return;
    setSelection(new Set(matches));
    const p = latest.current.positions;
    if (!p) return;
    const hits = visible.filter((t) => matches.has(t.ref.name));
    if (hits.length === 1) {
      const rect = rectsOf(hits, p).get(hits[0]!.ref.name);
      if (rect) setView((v) => centerOn(v, rect, latest.current.size));
    } else fitTo(hits);
  };

  const exportInput = (): ExportInput | null =>
    positions ? { tables: visible, relations: drawn, positions, lineStyle } : null;
  const baseName = `${schema ?? "diagram"}-diagram`;
  const runExport = async (format: "svg" | "png") => {
    const input = exportInput();
    if (!input) return;
    try {
      const path = await exportDiagram(input, format, baseName);
      if (path) toast.success(t("Diagram exported"), { description: path });
    } catch (e) {
      toast.error(t("Could not export the diagram"), { description: message(e) });
    }
  };
  const copySvg = async () => {
    const input = exportInput();
    if (!input) return;
    try {
      await copyDiagramSvg(input);
      toast.success(t("Diagram copied as SVG"));
    } catch (e) {
      toast.error(t("Could not copy the diagram"), { description: message(e) });
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (mod && !e.altKey && key === "f") {
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }
    if (mod && (e.key === "=" || e.key === "+")) {
      e.preventDefault();
      zoomBy(ZOOM_STEP);
      return;
    }
    if (mod && (e.key === "-" || e.key === "_")) {
      e.preventDefault();
      zoomBy(1 / ZOOM_STEP);
      return;
    }
    if (mod && e.key === "0") {
      e.preventDefault();
      actualSize();
      return;
    }
    // The rest belongs to the canvas: menus (portalled, but their keys bubble here through
    // React) and fields keep their arrows, space and ⌘A.
    if (
      isTextField(e.target) ||
      !(e.target instanceof Node && canvasRef.current?.contains(e.target))
    )
      return;
    if (mod && key === "a") {
      e.preventDefault();
      selectAll();
      return;
    }
    if (e.code === "Space" && !mod) {
      e.preventDefault();
      if (!spaceHeld) setSpaceHeld(true);
      return;
    }
    const step = e.shiftKey ? PAN_STEP_LARGE : PAN_STEP;
    const pan: Record<string, [number, number]> = {
      ArrowLeft: [step, 0],
      ArrowRight: [-step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    };
    const d = pan[e.key];
    if (d && !mod) {
      e.preventDefault();
      setView((v) => ({ ...v, x: v.x + d[0], y: v.y + d[1] }));
    }
  };

  // --- render ------------------------------------------------------------------------------------

  const focus = useMemo<SceneFocus>(() => {
    const searching = isSearching(search);
    const trace = request.tables?.length === 1 && selection === initialSelection.current;
    const lit =
      selected.size > 0 && data
        ? trace
          ? connectedTables(data, selected)
          : withNeighbours(data, selected)
        : null;
    return {
      selected,
      lit: searching ? matches : lit,
      litRelations:
        trace && lit
          ? relationsOf(drawn, lit)
          : selected.size > 0
            ? relationsOf(drawn, selected)
            : null,
      matches,
      hoveredRelation: hovered,
    };
  }, [search, matches, selected, selection, request.tables, data, drawn, hovered]);

  const title = schema ? t("Diagram — {schema}", { schema }) : t("Diagram");
  const tableCount = data
    ? visible.length === data.tables.length
      ? String(data.tables.length)
      : t("{shown} of {count}", {
          shown: String(visible.length),
          count: String(data.tables.length),
        })
    : "";
  const counts = data
    ? [
        t(data.tables.length === 1 ? "{count} table" : "{count} tables", { count: tableCount }),
        t(drawn.length === 1 ? "{count} relation" : "{count} relations", {
          count: String(drawn.length),
        }),
        ...(external > 0
          ? [t("{count} to other schemas not shown", { count: String(external) })]
          : []),
      ].join(" · ")
    : query.isError
      ? t("Could not load the schema")
      : "";
  const grid = 20 * view.k;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        aria-label={title}
        className={cn(
          "flex h-[calc(100dvh-2rem)] max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[calc(100%-2rem)]",
          windowed && "h-dvh max-h-dvh w-dvw max-w-none rounded-none border-0 sm:max-w-none",
        )}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          canvasRef.current?.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(e) => {
          if (e.repeat || e.isComposing) {
            e.preventDefault();
            return;
          }
          // ⎋ in a search field with text clears it first.
          if (document.activeElement === searchRef.current && search !== "") {
            e.preventDefault();
            setSearch("");
            canvasRef.current?.focus({ preventScroll: true });
          }
        }}
        onKeyDown={onKeyDown}
      >
        <DialogHeader className="flex-row items-center gap-2 border-b px-4 py-3 pr-12">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle className="truncate text-sm">{title}</DialogTitle>
            <DialogDescription className="truncate text-xs">{counts}</DialogDescription>
          </div>
          <div className="relative">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
            <Input
              ref={searchRef}
              aria-label={t("Search tables")}
              placeholder={t("Search tables")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  searchEnter();
                }
              }}
              className="h-7 w-52 rounded-md pr-12 pl-7 text-xs md:text-xs"
            />
            <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2">
              {isSearching(search) ? (
                <span className="text-muted-foreground text-xs tabular-nums">{matches.size}</span>
              ) : (
                <Kbd combo="Mod+F" />
              )}
            </span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={onlySelected}
            onClick={toggleOnlySelected}
            title={t("Show only the selected tables and the tables related to them")}
            className={cn(
              onlySelected &&
                "bg-brand-soft text-brand-foreground hover:bg-brand-soft hover:text-brand-foreground",
            )}
          >
            <Focus />
            {t("Selected + Neighbors")}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t(lineStyle === "curved" ? "Orthogonal lines" : "Curved lines")}
            title={t(
              lineStyle === "curved"
                ? "Lines: curved (switch to orthogonal)"
                : "Lines: orthogonal (switch to curved)",
            )}
            onClick={() => setLineStyle(lineStyle === "curved" ? "orthogonal" : "curved")}
          >
            {lineStyle === "curved" ? <Spline /> : <Workflow />}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={autoArrange}
            disabled={!data}
            title={t("Arrange every table again (Undo in the message brings your positions back)")}
          >
            <LayoutTemplate />
            {t("Auto Layout")}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" disabled={!positions}>
                {t("Export")}
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-40">
              <DropdownMenuItem onSelect={() => void runExport("svg")}>
                <FileCode />
                SVG…
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void runExport("png")}>
                <FileImage />
                PNG…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => void copySvg()}>
                <Copy />
                {t("Copy as SVG")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("Refresh")}
            title={t("Refresh")}
            onClick={refresh}
            disabled={!available || schema === null}
            aria-disabled={query.isFetching}
            className="aria-disabled:cursor-wait aria-disabled:opacity-50"
          >
            <RefreshCw />
          </Button>
        </DialogHeader>

        {navigationError && (
          <p role="alert" className="text-error shrink-0 border-b px-4 py-2 text-xs">
            {navigationError}
          </p>
        )}
        {!available && (
          <DialogConnectionNotice
            key={connectionId}
            status={status}
            message={t(
              retired
                ? "The workspace connection changed. Reopen the diagram from the workspace."
                : CONNECTION_NOTICES[status],
            )}
            checkConnection={checkConnection}
            actionLabel={windowed && conn?.info.tunnel ? "Check connection" : "Reconnect"}
          />
        )}
        {refreshingScene && (
          <QuietStatus delay={300} className="shrink-0 border-b px-4">
            {t("Refreshing the diagram")}
          </QuietStatus>
        )}

        <div
          ref={attachCanvas}
          role="application"
          aria-label={t("Diagram canvas")}
          aria-roledescription={t("diagram")}
          tabIndex={0}
          onPointerDown={onCanvasPointerDown}
          className={cn(
            "bg-background relative min-h-0 flex-1 touch-none overflow-hidden outline-none select-none",
            "focus-visible:ring-ring/50 focus-visible:ring-2 focus-visible:ring-inset",
            panning ? "cursor-grabbing" : spaceHeld && "cursor-grab",
          )}
          style={{
            backgroundImage: "radial-gradient(var(--border) 1px, transparent 1px)",
            backgroundSize: `${grid}px ${grid}px`,
            backgroundPosition: `${view.x}px ${view.y}px`,
          }}
        >
          {data && positions && (
            <svg className="absolute inset-0 size-full" aria-hidden="true">
              <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
                <DiagramScene
                  tables={visible}
                  relations={drawn}
                  positions={positions}
                  lineStyle={lineStyle}
                  palette={LIVE_PALETTE}
                  focus={focus}
                  handlers={handlers}
                />
              </g>
            </svg>
          )}
          {((available && query.isPending && !data) || (data && !positions)) && schema !== null && (
            <div className="absolute inset-0 grid place-items-center">
              <QuietStatus />
            </div>
          )}
          {available && query.isError && data && (
            <div className="bg-popover border-border absolute top-3 left-3 flex items-center gap-3 rounded-md border px-3 py-2 text-xs shadow-sm">
              <p role="alert">
                {t("Could not refresh the diagram.")} {query.error.message}
              </p>
              <Button size="xs" variant="outline" onClick={refresh}>
                {t("Try Again")}
              </Button>
            </div>
          )}
          {available && query.isError && !data && (
            <div role="alert" className="absolute inset-0">
              <EmptyState title={t("Could not load the schema")} description={query.error.message}>
                <Button size="sm" variant="outline" onClick={refresh}>
                  {t("Try Again")}
                </Button>
              </EmptyState>
            </div>
          )}
          {data && data.tables.length === 0 && (
            <EmptyState className="absolute inset-0" title={t("No tables in this schema")} />
          )}
        </div>

        <div className="bg-surface-2 flex h-8 shrink-0 items-center gap-1 border-t px-2 text-xs">
          <Button
            variant="ghost"
            size="icon-xs"
            className="hover:bg-accent dark:hover:bg-accent"
            aria-label={t("Zoom out")}
            title={`${t("Zoom out")} (${formatCombo("Mod+-")})`}
            onClick={() => zoomBy(1 / ZOOM_STEP)}
          >
            <ZoomOut />
          </Button>
          <button
            type="button"
            onClick={actualSize}
            title={`${t("Actual size")} (${formatCombo("Mod+0")})`}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 h-6 w-11 rounded-md text-center text-xs tabular-nums transition-colors outline-none focus-visible:ring-2"
          >
            {Math.round(view.k * 100)}%
          </button>
          <Button
            variant="ghost"
            size="icon-xs"
            className="hover:bg-accent dark:hover:bg-accent"
            aria-label={t("Zoom in")}
            title={`${t("Zoom in")} (${formatCombo("Mod+=")})`}
            onClick={() => zoomBy(ZOOM_STEP)}
          >
            <ZoomIn />
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => fitTo()}
            disabled={!positions}
            title={t("Fit the diagram to the window")}
            className="hover:bg-accent dark:hover:bg-accent"
          >
            <Maximize />
            {t("Fit")}
          </Button>
          <p className="text-muted-foreground ml-auto truncate">
            {t(
              "Click a card to select it · double-click a name to open the table, {open} for its structure · drag cards to move them · drag or scroll to pan, {zoom} or pinch to zoom",
              {
                open: isMac ? "⌥-double-click" : "Alt+double-click",
                zoom: isMac ? "⌘-scroll" : "Ctrl+scroll",
              },
            )}
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
