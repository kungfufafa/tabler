import { KbdHint } from "@/components/KbdHint";
import { QuietStatus } from "@/components/QuietLoading";
import { SectionLabel } from "@/components/SectionLabel";
import { AlertTriangle, CheckCircle2, Eraser, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptFieldValue, NativePromptSpec } from "@/features/dialogs/nativePrompt";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { describeOp, unstageObjectOp, type PendingObjectOp } from "@/features/objects/pendingOps";
import { SqlBlock } from "@/features/structure/SqlBlock";
import { connectionDialect } from "@/lib/caps";
import {
  toIpcError,
  type DefinitionRestore,
  type Dialect,
  type GroupPlan,
  type TxMode,
  type WorkspacePlan,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { restoreNote } from "./definitions";
import { useCommitStore, useCommitting, closeWorkspaceSheet, type CommitFailure } from "./store";
import {
  applyWorkspace,
  commitsWorkspace,
  previewWorkspace,
  txModeOf,
  useWorkspaceSources,
  type WorkspaceProblem,
  type WorkspaceSource,
} from "./workspace";

const NO_PLAN: GroupPlan = { statements: [], warnings: [], transactional: true, error: null };

/** Statements as one script, each ending in `;`. */
function sqlOf(statements: readonly string[]): string {
  return statements.map((s) => (s.trimEnd().endsWith(";") ? s.trimEnd() : `${s};`)).join("\n");
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Why the changes cannot all run in one transaction on `dialect`: only when `sources` holds a part
 * that is not a data edit (structure, a definition, an item operation) does DDL come into it.
 */
function nonAtomicNote(dialect: Dialect | null, sources: readonly WorkspaceSource[]): string {
  const ddl = sources.some(
    (s) => s.kind === "ddl" || s.kind === "definition" || s.kind === "object",
  );
  const lead = ddl
    ? "Data edits run in one transaction first; the structure changes, definitions and item operations then run one by one, stopping at the first failure."
    : "Data edits run in one transaction.";
  if (dialect === "mysql")
    return ddl
      ? `${lead} MySQL commits every DDL statement on its own: if one fails, the statements before it stay applied.`
      : `${lead} If one fails, all changes are reverted.`;
  if (dialect === "sqlite")
    return `${lead} A table rebuild runs in its own BEGIN … COMMIT block, with foreign-key enforcement switched off around it.`;
  return `${lead} Some statements cannot run inside a transaction block.`;
}

/**
 * How a session without the workspace commit applies the changes (each tab on its own, in
 * order, stopping at the first that fails), by how it applies a tab's rows (`TxMode`).
 */
function perTabNote(mode: TxMode): string {
  const lead = "Each tab's changes are committed on their own, in order; a failure stops the rest.";
  switch (mode) {
    case "atomic":
    case "dataOnly":
      return `${lead} A tab's row edits run in one transaction: if one fails, that tab's edits are reverted.`;
    case "batch":
      return `${lead} A tab's row edits go as one batch, which the server may apply in part: the applied ones are committed, the failed ones stay pending.`;
    case "sequential":
      return `${lead} Row edits run one at a time: the ones that went through are committed, the failed ones stay pending.`;
    case "none":
      return `${lead} Row edits run one at a time, and none is undone when a later one fails: the failed ones stay pending.`;
  }
}

const NO_KEY_WARNING =
  "No primary key: each UPDATE/DELETE matches every original column value and must affect exactly one row.";

/** The statements the commit would run, fetched again whenever the pending work changes. */
function usePlan(connectionId: string | null, sources: readonly WorkspaceSource[]) {
  const [state, setState] = useState<{
    sources: readonly WorkspaceSource[];
    plan: WorkspacePlan | null;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    if (connectionId === null || sources.length === 0) return;
    let cancelled = false;
    previewWorkspace(connectionId, sources).then(
      (plan) => !cancelled && setState({ sources, plan, error: null }),
      (e: unknown) => !cancelled && setState({ sources, plan: null, error: toIpcError(e).message }),
    );
    return () => {
      cancelled = true;
    };
  }, [connectionId, sources]);
  // Loading while the plan on hand is for other sources.
  return state && state.sources === sources ? state : null;
}

function Failure({
  failure,
  atomic,
  dialect,
}: {
  failure: CommitFailure;
  atomic: boolean;
  dialect: Dialect | null;
}) {
  const statement =
    failure.statementIndex !== null ? failure.sql[failure.statementIndex] : undefined;
  return (
    <div
      role="alert"
      className="text-error flex items-start gap-1.5 text-xs break-words whitespace-pre-wrap"
    >
      <AlertTriangle aria-hidden className="mt-px size-3.5 shrink-0" />
      <div className="flex min-w-0 flex-col gap-1">
        <span className="font-medium">{failure.message}</span>
        {failure.detail && <span>{failure.detail}</span>}
        {statement && (
          <span className="text-muted-foreground font-mono">
            Statement {(failure.statementIndex ?? 0) + 1}: {statement}
          </span>
        )}
        <span className="text-muted-foreground">
          {atomic
            ? "All changes were reverted."
            : "Changes before it stay committed; the rest stays pending."}
        </span>
        {failure.restore && <RestoreOutcome restore={failure.restore} dialect={dialect} />}
      </div>
    </div>
  );
}

/**
 * MySQL dropped the routine a definition replaces before its new text failed: what became of the
 * old version (put back, or its text when it could not be).
 */
function RestoreOutcome({
  restore,
  dialect,
}: {
  restore: DefinitionRestore;
  dialect: Dialect | null;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="restore-outcome">
      {restore.restored ? (
        <p
          role="status"
          className="text-foreground flex items-start gap-1.5 text-xs break-words whitespace-pre-wrap"
        >
          <CheckCircle2 aria-hidden className="text-success mt-px size-3.5 shrink-0" />
          {restoreNote(restore)}
        </p>
      ) : (
        <>
          <p className="text-error flex items-start gap-1.5 text-xs break-words whitespace-pre-wrap">
            <AlertTriangle aria-hidden className="mt-px size-3.5 shrink-0" />
            {restoreNote(restore)}
          </p>
          <div className="border-border bg-surface-2 rounded-md border px-3 py-2">
            <SqlBlock sql={restore.previous} dialect={dialect} />
          </div>
        </>
      )}
    </div>
  );
}

function Section({
  title,
  label,
  count,
  children,
}: {
  title: string;
  label: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <section aria-label={`${label} ${title}`} className="flex flex-col gap-1.5">
      <SectionLabel className="flex items-center gap-2">
        <span className="truncate">{title}</span>
        <span className="shrink-0 font-normal tabular-nums">
          {label} · {plural(count, "change")}
        </span>
      </SectionLabel>
      <div className="border-border bg-surface-2 flex flex-col gap-2 rounded-md border px-3 py-2">
        {children}
      </div>
    </section>
  );
}

function Statements({
  plan,
  loading,
  dialect,
}: {
  plan: GroupPlan | undefined;
  loading: boolean;
  dialect: Dialect | null;
}) {
  if (loading) return <QuietStatus />;
  if (plan?.error) return <p className="text-error text-xs">{plan.error.message}</p>;
  return (
    <>
      {(plan?.warnings ?? []).map((w) => (
        <p key={w} role="status" className="text-warning text-xs">
          {w}
        </p>
      ))}
      <SqlBlock sql={sqlOf(plan?.statements ?? [])} dialect={dialect} />
    </>
  );
}

function OpItem({
  op,
  plan,
  dialect,
  disabled,
  onRemove,
}: {
  op: PendingObjectOp;
  plan: GroupPlan | undefined;
  dialect: Dialect | null;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { verb, what } = describeOp(op.op);
  const Icon = op.kind === "drop" ? Trash2 : Eraser;
  return (
    <li data-pending-op={op.kind} className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5 text-xs font-medium">
        <Icon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
        <span className="truncate">
          {verb} {what}
        </span>
        <button
          type="button"
          aria-label={`Remove ${verb.toLowerCase()} of ${what}`}
          onClick={onRemove}
          disabled={disabled}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 ml-auto rounded-sm outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      </div>
      <SqlBlock sql={sqlOf(plan?.statements ?? op.statements)} dialect={dialect} />
      {op.error && (
        <p
          role="alert"
          className="text-error flex items-start gap-1.5 text-xs break-words whitespace-pre-wrap"
        >
          <AlertTriangle aria-hidden className="mt-px size-3.5 shrink-0" />
          {op.error}
        </p>
      )}
    </li>
  );
}

function Problems({ problems }: { problems: readonly WorkspaceProblem[] }) {
  if (problems.length === 0) return null;
  return (
    <div
      role="alert"
      className="border-warning/40 bg-warning/10 text-warning flex flex-col gap-1 rounded-md border px-3 py-2 text-xs"
    >
      {problems.map((p) => (
        <p key={`${p.title}:${p.message}`}>
          <span className="font-medium">{p.title}:</span> {p.message}
          {p.detail ? ` ${p.detail}` : ""}
        </p>
      ))}
    </div>
  );
}

const KIND_LABEL: Record<WorkspaceSource["kind"], string> = {
  rows: "Rows",
  results: "Result edits",
  ddl: "Structure",
  definition: "Definition",
  object: "Item operations",
};

/**
 * TablePlus's Preview SQL (⇧⌘P) for the whole workspace: every pending change of the connection
 * grouped by tab — the staged rows of its table tabs, the edits of its query results, the staged
 * structure, the pending sidebar operations — and the one Commit (⌘↩) that runs them all in one
 * transaction (`apply_workspace_changes`).
 */
export function WorkspaceSheet() {
  const sheet = useCommitStore((s) => s.sheet);
  const failure = useCommitStore((s) => s.failure);
  const [removeObjectIds, setRemoveObjectIds] = useState<ReadonlySet<string>>(new Set());
  const connectionId = sheet?.connectionId ?? null;
  const { dialect, name, database } = useConnectionsStore(
    useShallow((s) => {
      const c = connectionId ? s.byId[connectionId] : undefined;
      // Null for a session that speaks no core dialect: its statements show plain.
      return {
        dialect: c ? connectionDialect(c.info) : "postgres",
        name: c?.info.name ?? "",
        database: c?.info.currentDatabase ?? "",
      };
    }),
  );
  // Without the workspace commit each tab commits on its own (`perTabNote`).
  const perTab = connectionId !== null && !commitsWorkspace(connectionId);
  const { sources, problems } = useWorkspaceSources(connectionId);
  const committing = useCommitting(connectionId);
  const planned = usePlan(connectionId, sources);
  const plan = planned?.plan ?? null;
  const loading = planned === null && sources.length > 0;
  const open = sheet !== null;
  const empty = sources.length === 0 && problems.length === 0;
  // Emptied (everything committed, discarded or removed): closed for good.
  useEffect(() => {
    if (open && empty && !committing) closeWorkspaceSheet();
  }, [open, empty, committing]);

  // A modal sheet returns focus to its trigger, and this one has none (⌘S, the action control):
  // put focus back where it was (usually the grid), so ⌘Z / ⌘S / arrows keep working.
  const returnFocus = useRef<HTMLElement | null>(null);

  const atomic =
    plan?.atomic ??
    (dialect !== null &&
      (dialect !== "mysql" || sources.every((s) => s.kind === "rows" || s.kind === "results")));
  const mine = failure && failure.connectionId === connectionId ? failure : null;
  const total = sources.reduce((n, s) => n + s.count, 0);
  const tabs = new Set(sources.map((s) => (s.kind === "object" ? "ops" : s.tabId))).size;
  const objects = sources.flatMap((s, i) => (s.kind === "object" ? [{ s, i }] : []));

  const commit = () => {
    if (committing || connectionId === null || problems.length > 0 || sources.length === 0) return;
    void applyWorkspace(connectionId);
  };

  const nativeDetails = [
    ...problems.map((problem) => ({
      label: problem.title,
      text: [problem.message, problem.detail].filter(Boolean).join("\n\n"),
    })),
    ...sources.map((source, index) => {
      const groupPlan = plan?.groups[index] ?? NO_PLAN;
      const sql = plan
        ? sqlOf(groupPlan.statements)
        : source.kind === "object"
          ? sqlOf(source.op.statements)
          : "";
      const warnings = [
        ...(groupPlan.warnings ?? []),
        ...(source.kind === "rows" && source.noKey ? [NO_KEY_WARNING] : []),
        ...(source.kind === "object" && source.op.error ? [source.op.error] : []),
      ];
      const sourceFailure = mine?.key === source.key ? mine : null;
      if (sourceFailure) {
        warnings.push(sourceFailure.message);
        if (sourceFailure.detail) warnings.push(sourceFailure.detail);
        if (sourceFailure.statementIndex !== null) {
          const statement = sourceFailure.sql[sourceFailure.statementIndex];
          if (statement) warnings.push(`Failed statement: ${statement}`);
        }
        warnings.push(
          sourceFailure.atomic
            ? "All changes were reverted."
            : "Changes before the failure stay committed; the rest stays pending.",
        );
        if (sourceFailure.restore) warnings.push(restoreNote(sourceFailure.restore));
      }
      return {
        label: `${KIND_LABEL[source.kind]} · ${source.title}`,
        text: [
          plural(source.count, "pending change"),
          loading ? "Preparing the SQL preview…" : sql || "No SQL statement is available.",
          ...warnings,
          ...(sourceFailure?.restore && !sourceFailure.restore.restored
            ? [`Previous definition:\n${sourceFailure.restore.previous}`]
            : []),
        ].join("\n\n"),
        copy: Boolean(sql),
      };
    }),
  ];
  const nativeNote = atomic
    ? "They run in one transaction: if one fails, all changes are reverted."
    : perTab
      ? perTabNote(txModeOf(connectionId!))
      : nonAtomicNote(dialect, sources);
  const nativeSpec: NativePromptSpec | null = open
    ? {
        title: "Preview Changes",
        message: `${name ? `${name}${database ? ` : ${database}` : ""}: ` : ""}${plural(total, "pending change")} in ${plural(tabs, "tab")}. ${nativeNote}`,
        details: nativeDetails,
        searchDetailsPlaceholder: "Filter tabs, SQL, warnings, or errors",
        fields:
          objects.length > 0
            ? [
                {
                  id: "removeObjects",
                  label: "Item operations to remove",
                  type: "ordered",
                  value: JSON.stringify(
                    [...removeObjectIds].filter((id) => objects.some(({ s }) => s.op.id === id)),
                  ),
                  options: objects.map(({ s }) => {
                    const { verb, what } = describeOp(s.op.op);
                    return { value: s.op.id, label: `${verb} ${what}` };
                  }),
                },
              ]
            : undefined,
        buttons: [
          {
            id: "commit",
            label: committing ? "Committing…" : "Commit",
            disabled: committing || sources.length === 0 || problems.length > 0 || loading,
            stayOpen: true,
          },
          ...(objects.length > 0
            ? [
                {
                  id: "removeObjects",
                  label: "Remove selected operations",
                  variant: "outline" as const,
                  disabled: committing || removeObjectIds.size === 0,
                  stayOpen: true,
                },
              ]
            : []),
          { id: "cancel", label: "Cancel", variant: "outline" as const, disabled: committing },
        ],
        defaultButtonId: "commit",
        shortcuts: [{ combo: "Mod+Enter", buttonId: "commit" }],
        closeDisabled: committing,
        width: 920,
        height: 760,
        minWidth: 620,
        minHeight: 420,
        resizable: true,
      }
    : null;

  const handleNativeValuesChange = (values: Record<string, NativePromptFieldValue>) => {
    if (typeof values.removeObjects !== "string") return;
    try {
      const parsed: unknown = JSON.parse(values.removeObjects);
      const allowed = new Set(objects.map(({ s }) => s.op.id));
      if (Array.isArray(parsed))
        setRemoveObjectIds(
          new Set(parsed.filter((id): id is string => typeof id === "string" && allowed.has(id))),
        );
    } catch {
      setRemoveObjectIds(new Set());
    }
  };

  const handleNativeAction = (buttonId: string, values: Record<string, NativePromptFieldValue>) => {
    if (buttonId === "commit") {
      commit();
      return;
    }
    if (buttonId !== "removeObjects" || !connectionId || typeof values.removeObjects !== "string")
      return;
    try {
      const parsed: unknown = JSON.parse(values.removeObjects);
      const allowed = new Set(objects.map(({ s }) => s.op.id));
      if (!Array.isArray(parsed)) return;
      for (const id of parsed) {
        if (typeof id === "string" && allowed.has(id)) unstageObjectOp(connectionId, id);
      }
      setRemoveObjectIds(new Set());
    } catch {
      setRemoveObjectIds(new Set());
    }
  };

  return (
    <NativePromptGate
      requestId={open ? `workspace-preview:${connectionId}` : null}
      spec={nativeSpec}
      onValuesChange={handleNativeValuesChange}
      onAction={handleNativeAction}
      onResult={(result) => {
        if ((result === null || result.buttonId === "cancel") && !committing) closeWorkspaceSheet();
      }}
    >
      <Sheet open={open} onOpenChange={(o) => !o && !committing && closeWorkspaceSheet()}>
        <SheetContent
          side="right"
          className="flex w-[560px] max-w-full flex-col gap-0 p-0 sm:max-w-[560px]"
          onOpenAutoFocus={() => {
            const el = document.activeElement;
            returnFocus.current = el instanceof HTMLElement && el !== document.body ? el : null;
          }}
          onCloseAutoFocus={(e) => {
            const el = returnFocus.current;
            returnFocus.current = null;
            if (!el?.isConnected) return;
            e.preventDefault();
            el.focus({ preventScroll: true });
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              commit();
            }
          }}
        >
          <SheetHeader className="gap-1 border-b px-4 py-3 pr-12">
            <SheetTitle className="text-sm">Preview Changes</SheetTitle>
            <SheetDescription className="text-xs">
              {name ? `${name}${database ? ` : ${database}` : ""}: ` : ""}
              {plural(total, "pending change")} in {plural(tabs, "tab")}.{" "}
              {atomic
                ? "They run in a single transaction: if one fails, all changes are reverted."
                : perTab
                  ? perTabNote(txModeOf(connectionId))
                  : nonAtomicNote(dialect, sources)}
            </SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-4 py-3">
            <Problems problems={problems} />
            {sources.map((s, i) => {
              if (s.kind === "object") return null;
              const groupPlan = plan?.groups[i] ?? NO_PLAN;
              return (
                <Section key={s.key} title={s.title} label={KIND_LABEL[s.kind]} count={s.count}>
                  {s.kind === "rows" && s.noKey && (
                    <p className="text-warning text-xs">{NO_KEY_WARNING}</p>
                  )}
                  <Statements plan={groupPlan} loading={loading} dialect={dialect} />
                  {mine?.key === s.key && (
                    <Failure failure={mine} atomic={mine.atomic} dialect={dialect} />
                  )}
                </Section>
              );
            })}
            {objects.length > 0 && (
              <Section
                title="Item operations"
                label="Sidebar"
                count={objects.reduce((n, { s }) => n + s.count, 0)}
              >
                <ol className="flex flex-col gap-3">
                  {objects.map(({ s, i }) =>
                    s.kind === "object" ? (
                      <OpItem
                        key={s.key}
                        op={s.op}
                        plan={plan?.groups[i]}
                        dialect={dialect}
                        disabled={committing}
                        onRemove={() =>
                          connectionId && !committing && unstageObjectOp(connectionId, s.op.id)
                        }
                      />
                    ) : null,
                  )}
                </ol>
                {mine && objects.some(({ s }) => s.key === mine.key) && (
                  <Failure failure={mine} atomic={mine.atomic} dialect={dialect} />
                )}
              </Section>
            )}
          </div>
          <SheetFooter className="bg-muted/50 flex-row items-center justify-end border-t">
            <Button variant="outline" size="sm" onClick={closeWorkspaceSheet} disabled={committing}>
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={commit}
              disabled={committing || sources.length === 0 || problems.length > 0}
            >
              Commit
              <KbdHint combo="Mod+Enter" />
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </NativePromptGate>
  );
}
