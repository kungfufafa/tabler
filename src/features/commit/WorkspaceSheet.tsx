import { KbdHint } from "@/components/KbdHint";
import { QuietStatus } from "@/components/QuietLoading";
import { SectionLabel } from "@/components/SectionLabel";
import { AlertTriangle, CheckCircle2, Eraser, Trash2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
import { useSafetyPromptStore } from "@/features/safety/store";
import { SqlBlock } from "@/features/structure/SqlBlock";
import { connectionDialect } from "@/lib/caps";
import { useUiText } from "@/lib/i18n/messages";
import {
  toIpcError,
  type DefinitionRestore,
  type Dialect,
  type ErrorPayload,
  type GroupPlan,
  type TxMode,
  type WorkspacePlan,
} from "@/lib/ipc";
import { WORKSPACE_PLAN_CHANGED } from "@/lib/ipc/workspacePlan";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { useConnectionsStore } from "@/stores/connections";
import { restoreNote } from "./definitions";
import {
  useCommitStore,
  useCommitting,
  isCommitting,
  closeWorkspaceSheet,
  type CommitFailure,
} from "./store";
import {
  applyWorkspace,
  collectWorkspace,
  commitsWorkspace,
  previewWorkspace,
  rollbackDraftOf,
  STALE_PRIMARY_KEY_MESSAGE,
  txModeOf,
  useWorkspacePendingCount,
  useWorkspaceSources,
  type WorkspaceProblem,
  type WorkspaceSource,
} from "./workspace";

const NO_PLAN: GroupPlan = { statements: [], warnings: [], transactional: true, error: null };
const PARTIAL_COMMIT_NOTICE = "Applied changes stay committed. Remaining changes stay pending.";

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

type SheetRequest = ReturnType<typeof useCommitStore.getState>["sheet"];

/** The statements the commit would run, fetched again whenever the pending work changes. */
function usePlan(sheet: SheetRequest, sources: readonly WorkspaceSource[]) {
  const [attempt, setAttempt] = useState(0);
  const revision = useRef(0);
  const [state, setState] = useState<{
    sheet: NonNullable<SheetRequest>;
    sources: readonly WorkspaceSource[];
    attempt: number;
    revision: number;
    plan: WorkspacePlan | null;
    error: string | null;
    replanned: boolean;
  } | null>(null);
  useEffect(() => {
    if (!sheet || sources.length === 0) return;
    let cancelled = false;
    const target = { sheet, sources, attempt, revision: ++revision.current, replanned: false };
    previewWorkspace(sheet.connectionId, sources).then(
      (plan) => !cancelled && setState({ ...target, plan, error: null }),
      (e: unknown) =>
        !cancelled && setState({ ...target, plan: null, error: toIpcError(e).message }),
    );
    return () => {
      cancelled = true;
    };
  }, [sheet, sources, attempt]);
  const ready = state?.sheet === sheet && state.sources === sources && state.attempt === attempt;
  const isCurrentPlan = () => ready && state.revision === revision.current;
  return {
    planned: ready ? state : null,
    isCurrentPlan,
    replacePreview: (next: WorkspacePlan | Pick<ErrorPayload, "message">) => {
      if (!isCurrentPlan() || !state) return;
      const isPlan = "groups" in next;
      const updated = {
        ...state,
        revision: ++revision.current,
        plan: isPlan ? next : null,
        error: isPlan ? null : next.message,
        replanned: isPlan,
      };
      setState((current) => (current === state ? updated : current));
    },
    retry: () => setAttempt((previous) => previous + 1),
  };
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
        {!failure.outcomeUnknown && (
          <span className="text-muted-foreground">
            {atomic ? "All changes were reverted." : PARTIAL_COMMIT_NOTICE}
          </span>
        )}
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
  const t = useUiText();
  if (loading) return <QuietStatus />;
  if (plan?.error) return <p className="text-error text-xs">{t(plan.error.message)}</p>;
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
  const error = plan?.error?.message ?? op.error;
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
      {error && (
        <p
          role="alert"
          className="text-error flex items-start gap-1.5 text-xs break-words whitespace-pre-wrap"
        >
          <AlertTriangle aria-hidden className="mt-px size-3.5 shrink-0" />
          {error}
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
          <span className="font-medium">{p.title}:</span>{" "}
          {[p.message, p.detail, p.recovery].filter(Boolean).join(" ")}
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
  const t = useUiText();
  const sheet = useCommitStore((s) => s.sheet);
  const failure = useCommitStore((s) =>
    s.sheet ? (s.failures[s.sheet.connectionId] ?? null) : null,
  );
  // Each opening owns its native prompt, replies, and removal selection.
  const [opening, setOpening] = useState({ sheet, revision: 0 });
  const [removeObjectIds, setRemoveObjectIds] = useState<ReadonlySet<string>>(new Set());
  if (opening.sheet !== sheet) {
    setOpening({ sheet, revision: opening.revision + 1 });
    if (removeObjectIds.size > 0) setRemoveObjectIds(new Set());
  }
  const [nativeCommitConnection, setNativeCommitConnection] = useState<string | null>(null);
  const awaitingSafety = useSafetyPromptStore((s) => s.queue.length > 0);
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
  const pending = useWorkspacePendingCount(connectionId);
  const { sources, problems } = useWorkspaceSources(connectionId);
  const committing = useCommitting(connectionId);
  const { planned, isCurrentPlan, replacePreview, retry } = usePlan(sheet, sources);
  const plan = planned?.plan ?? null;
  const loading = planned === null && sources.length > 0;
  const previewError = planned?.error ?? null;
  const hasGroupError = plan?.groups.some((group) => group.error !== null) ?? false;
  const stalePrimaryKey =
    previewError === STALE_PRIMARY_KEY_MESSAGE ||
    (plan?.groups.some((group) => group.error?.message === STALE_PRIMARY_KEY_MESSAGE) ?? false);
  const closeLabel = stalePrimaryKey ? t("Back to workspace") : "Cancel";
  const reviewNotice = stalePrimaryKey
    ? t(
        "Closing this preview keeps your staged changes. Undo or discard the stale edits in their source tab, then reload the data and stage them again.",
      )
    : (planned?.replanned || sheet?.planChanged) && !hasGroupError && !previewError
      ? t(WORKSPACE_PLAN_CHANGED.message)
      : null;
  const visibleProblems = (
    previewError
      ? [...problems, { title: "Could not preview changes", message: previewError }]
      : problems
  ).map(({ title, message, detail, recovery }: WorkspaceProblem) => ({
    title,
    message: t(message),
    detail: detail ? t(detail) : undefined,
    recovery: recovery ? t(recovery) : undefined,
  }));
  const canCommit =
    !committing && problems.length === 0 && sources.length > 0 && plan !== null && !hasGroupError;
  const commitButtonId = `commit:${planned?.revision ?? "pending"}`;
  const canRetry = !committing && !stalePrimaryKey && (previewError !== null || hasGroupError);
  const open = sheet !== null;
  // The native review and Safe Mode share an owner. Release the review's prompt slot while
  // approval is pending; keep the sheet and its staged work available when the prompt ends.
  const reviewOpen =
    open && !(committing && nativeCommitConnection === connectionId && awaitingSafety);
  const retryButton = useRef<HTMLButtonElement>(null);
  const commitButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const retryFocus = useRef<{
    sheet: NonNullable<SheetRequest>;
    sources: readonly WorkspaceSource[];
    dialog: Element | null;
  } | null>(null);
  useLayoutEffect(() => {
    const request = retryFocus.current;
    if (!request) return;
    if (!reviewOpen || request.sheet !== sheet || request.sources !== sources) {
      retryFocus.current = null;
      return;
    }
    if (!planned) return;

    retryFocus.current = null;
    // The Retry button unmounts while the preview is read. Radix can focus the sheet itself.
    const next = canRetry
      ? retryButton.current
      : canCommit
        ? commitButton.current
        : closeButton.current;
    if (next) capturePickerFocus(next, request.dialog)();
  }, [sheet, sources, reviewOpen, planned, canRetry, canCommit]);
  const empty = sources.length === 0 && problems.length === 0;
  // Emptied (everything committed, discarded or removed): closed for good.
  useEffect(() => {
    if (sheet && empty && !committing && useCommitStore.getState().sheet === sheet)
      closeWorkspaceSheet();
  }, [sheet, empty, committing]);

  // A modal sheet returns focus to its trigger, and this one has none (⌘S, the action control):
  // put focus back where it was (usually the grid), so ⌘Z / ⌘S / arrows keep working.
  const returnFocus = useRef<HTMLElement | null>(null);

  const atomic =
    plan?.atomic ??
    (dialect !== null &&
      (dialect !== "mysql" || sources.every((s) => s.kind === "rows" || s.kind === "results")));
  const mine =
    failure?.connectionId === connectionId &&
    (failure.rollbackDraft === undefined ||
      failure.rollbackDraft === rollbackDraftOf(sources, failure.key))
      ? failure
      : null;
  const workspaceFailure = mine?.key === null ? mine : null;
  const total = sources.reduce((n, s) => n + s.count, 0);
  const tabs = new Set(sources.map((s) => (s.kind === "object" ? "ops" : s.tabId))).size;
  const blocked = visibleProblems.length > 0 || hasGroupError;
  const count = blocked
    ? plural(pending, "pending change")
    : `${plural(total, "pending change")} in ${plural(tabs, "tab")}`;
  const summary = `${name ? `${name}${database ? ` : ${database}` : ""}: ` : ""}${count}.`;
  const transactionNote = perTab
    ? perTabNote(txModeOf(connectionId!))
    : nonAtomicNote(dialect, sources);
  const objects = sources.flatMap((s, i) => (s.kind === "object" ? [{ s, i }] : []));
  const availableObjectIds = new Set(objects.map(({ s }) => s.op.id));
  const selectedObjectIds = [...removeObjectIds].filter((id) => availableObjectIds.has(id));

  const isCurrent = () => sheet !== null && useCommitStore.getState().sheet === sheet;
  const close = () => {
    if (isCurrent() && !isCommitting(connectionId)) closeWorkspaceSheet();
  };
  const commit = (completeNative?: () => void) => {
    if (
      !isCurrent() ||
      !isCurrentPlan() ||
      !plan ||
      !canCommit ||
      connectionId === null ||
      isCommitting(connectionId)
    )
      return;
    // Work can change before React renders the replacement preview in the owner.
    const current = collectWorkspace(connectionId);
    if (
      current.problems.length > 0 ||
      current.sources.length !== sources.length ||
      current.sources.some((source, index) => {
        const reviewed = sources[index]!;
        return (
          source.key !== reviewed.key ||
          JSON.stringify(source.group) !== JSON.stringify(reviewed.group)
        );
      })
    )
      return;
    if (completeNative) setNativeCommitConnection(connectionId);
    void applyWorkspace(connectionId, {
      plan,
      onApplied: completeNative,
      onPlanChanged: (next) => {
        if (isCurrent()) replacePreview(next);
      },
    }).finally(() => {
      if (completeNative)
        setNativeCommitConnection((current) => (current === connectionId ? null : current));
    });
  };
  const retryPreview = (opener?: HTMLButtonElement) => {
    if (!sheet || !isCurrent() || !canRetry) return;
    if (opener && opener.ownerDocument.activeElement === opener) {
      retryFocus.current = { sheet, sources, dialog: opener.closest('[role="dialog"]') };
    }
    retry();
  };

  const nativeDetails = [
    ...(workspaceFailure
      ? [
          {
            label: workspaceFailure.outcomeUnknown ? "Commit result unknown" : "Commit failed",
            text: [
              workspaceFailure.message,
              workspaceFailure.detail,
              workspaceFailure.outcomeUnknown
                ? null
                : workspaceFailure.atomic
                  ? "All changes were reverted."
                  : PARTIAL_COMMIT_NOTICE,
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        ]
      : []),
    ...visibleProblems.map((problem) => ({
      label: problem.title,
      text: [problem.message, problem.detail, problem.recovery].filter(Boolean).join("\n\n"),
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
      if (groupPlan.error) warnings.push(t(groupPlan.error.message));
      const sourceFailure = mine?.key === source.key ? mine : null;
      if (sourceFailure) {
        warnings.push(sourceFailure.message);
        if (sourceFailure.detail) warnings.push(sourceFailure.detail);
        if (sourceFailure.statementIndex !== null) {
          const statement = sourceFailure.sql[sourceFailure.statementIndex];
          if (statement) warnings.push(`Failed statement: ${statement}`);
        }
        if (!sourceFailure.outcomeUnknown) {
          warnings.push(
            sourceFailure.atomic ? "All changes were reverted." : PARTIAL_COMMIT_NOTICE,
          );
        }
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
    : transactionNote;
  const nativeDescription = blocked ? summary : `${summary} ${nativeNote}`;
  const nativeSpec: NativePromptSpec | null = reviewOpen
    ? {
        title: "Preview Changes",
        message: reviewNotice ? `${nativeDescription}\n${reviewNotice}` : nativeDescription,
        details: nativeDetails,
        searchDetailsPlaceholder: "Filter tabs, SQL, warnings, or errors",
        fields:
          objects.length > 0
            ? [
                {
                  id: "removeObjects",
                  label: "Item operations to remove",
                  type: "ordered",
                  value: JSON.stringify(selectedObjectIds),
                  options: objects.map(({ s }) => {
                    const { verb, what } = describeOp(s.op.op);
                    return { value: s.op.id, label: `${verb} ${what}` };
                  }),
                },
              ]
            : undefined,
        buttons: [
          {
            id: commitButtonId,
            label: committing ? "Committing…" : "Commit",
            disabled: !canCommit,
            stayOpen: true,
          },
          ...(canRetry
            ? [
                {
                  id: "retryPreview",
                  label: "Retry Preview",
                  variant: "outline" as const,
                  stayOpen: true,
                },
              ]
            : []),
          ...(objects.length > 0
            ? [
                {
                  id: "removeObjects",
                  label: "Remove selected operations",
                  variant: "outline" as const,
                  disabled: committing || selectedObjectIds.length === 0,
                  stayOpen: true,
                },
              ]
            : []),
          { id: "cancel", label: closeLabel, variant: "outline" as const, disabled: committing },
        ],
        defaultButtonId: stalePrimaryKey ? "cancel" : canRetry ? "retryPreview" : commitButtonId,
        shortcuts: [{ combo: "Mod+Enter", buttonId: commitButtonId }],
        closeDisabled: committing,
        width: 920,
        height: 760,
        minWidth: 620,
        minHeight: 420,
        resizable: true,
      }
    : null;

  const handleNativeValuesChange = (values: Record<string, NativePromptFieldValue>) => {
    if (!isCurrent() || typeof values.removeObjects !== "string") return;
    try {
      const parsed: unknown = JSON.parse(values.removeObjects);
      if (Array.isArray(parsed))
        setRemoveObjectIds(
          new Set(
            parsed.filter(
              (id): id is string => typeof id === "string" && availableObjectIds.has(id),
            ),
          ),
        );
    } catch {
      setRemoveObjectIds(new Set());
    }
  };

  const handleNativeAction = (
    buttonId: string,
    values: Record<string, NativePromptFieldValue>,
    complete: () => void,
  ) => {
    if (!isCurrent() || isCommitting(connectionId)) return;
    if (buttonId === commitButtonId) {
      commit(complete);
      return;
    }
    if (buttonId === "retryPreview") {
      retryPreview();
      return;
    }
    if (buttonId !== "removeObjects" || !connectionId || typeof values.removeObjects !== "string")
      return;
    try {
      const parsed: unknown = JSON.parse(values.removeObjects);
      if (!Array.isArray(parsed)) return;
      for (const id of parsed) {
        if (typeof id === "string" && availableObjectIds.has(id)) unstageObjectOp(connectionId, id);
      }
      setRemoveObjectIds(new Set());
    } catch {
      setRemoveObjectIds(new Set());
    }
  };

  return (
    <NativePromptGate
      requestId={reviewOpen ? `workspace-preview:${connectionId}:${opening.revision}` : null}
      spec={nativeSpec}
      onValuesChange={handleNativeValuesChange}
      onAction={handleNativeAction}
      onResult={(result) => {
        if (result === null || result.buttonId === "cancel") close();
      }}
    >
      <Sheet open={reviewOpen} onOpenChange={(o) => !o && close()}>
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
            if (e.defaultPrevented || e.key !== "Enter" || e.nativeEvent.isComposing) return;
            const shortcut = e.metaKey || e.ctrlKey;
            if (e.repeat || shortcut) e.preventDefault();
            if (shortcut && !e.repeat) commit();
          }}
        >
          <SheetHeader className="gap-1 border-b px-4 py-3 pr-12">
            <SheetTitle className="text-sm">Preview Changes</SheetTitle>
            <SheetDescription className="text-xs">
              {summary}
              {!blocked &&
                ` ${atomic ? "They run in a single transaction: if one fails, all changes are reverted." : transactionNote}`}
              {reviewNotice && (
                <>
                  {" "}
                  <span className="mt-1 block">{reviewNotice}</span>
                </>
              )}
            </SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-4 py-3">
            {workspaceFailure && (
              <Failure
                failure={workspaceFailure}
                atomic={workspaceFailure.atomic}
                dialect={dialect}
              />
            )}
            <Problems problems={visibleProblems} />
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
            <Button
              ref={closeButton}
              variant="outline"
              size="sm"
              onClick={close}
              disabled={committing}
            >
              {closeLabel}
            </Button>
            {canRetry && (
              <Button
                ref={retryButton}
                size="sm"
                variant="outline"
                onClick={(event) => retryPreview(event.currentTarget)}
              >
                Retry Preview
              </Button>
            )}
            <Button ref={commitButton} size="sm" onClick={() => commit()} disabled={!canCommit}>
              Commit
              <KbdHint combo="Mod+Enter" />
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </NativePromptGate>
  );
}
