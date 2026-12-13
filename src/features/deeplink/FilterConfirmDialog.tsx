import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { answerFilterRequest, useDeepLinkStore } from "./store";
import { openNativePrompt, supportsNativePromptWindows } from "@/features/dialogs/nativePrompt";

/**
 * A link that opens a table with a raw SQL condition (`condition` / `raw` / `query`, TablePlus
 * b570): the table is open with the condition unchecked in its filter bar, and this asks whether
 * to apply it, showing the table, the connection and the SQL itself. "Apply Filter" checks the
 * row and reloads the table; "Not Now" leaves it unchecked for the user to read. Mounted once
 * per window by `DeepLinkHost`; several links queue up.
 */
export function FilterConfirmDialog() {
  const request = useDeepLinkStore((s) => s.filterRequests[0]);
  const [failedId, setFailedId] = useState<number | null>(null);
  const native = supportsNativePromptWindows() && failedId !== request?.id;

  useEffect(() => {
    if (!request || !native) return;
    let active = true;
    const controller = new AbortController();
    void openNativePrompt(
      {
        title: "Apply the link’s filter?",
        message: `A link opened ${request.table} on ${request.connection} with this SQL condition. It runs on the connection as part of the table’s query.\n\n${request.sql}\n\n“Not Now” keeps it in the filter bar, unchecked.`,
        width: 680,
        height: 420,
        defaultButtonId: "not-now",
        buttons: [
          { id: "not-now", label: "Not Now", variant: "outline" },
          { id: "apply", label: "Apply Filter" },
        ],
      },
      controller.signal,
    )
      .then((result) => {
        if (active) answerFilterRequest(request.id, result?.buttonId === "apply");
      })
      .catch((error: unknown) => {
        console.warn("[filter-confirm] native window unavailable", error);
        if (active) setFailedId(request.id);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [request, native]);

  if (native) return null;
  if (!request) return null;
  return (
    <AlertDialog
      key={request.id}
      open
      onOpenChange={(open) => {
        // Escape, or a click outside: the same as "Not Now".
        if (!open) answerFilterRequest(request.id, false);
      }}
    >
      <AlertDialogContent className="data-[size=default]:sm:max-w-[34rem]">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-sm">
            <ShieldAlert className="text-warning size-4 shrink-0" aria-hidden />
            Apply the link&rsquo;s filter?
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex min-w-0 flex-col gap-2 text-xs">
              <p>
                A link opened <span className="text-foreground">{request.table}</span> on{" "}
                <span className="text-foreground">{request.connection}</span> with this SQL
                condition. It runs on the connection as part of the table&rsquo;s query.
              </p>
              <pre
                data-testid="filter-confirm-sql"
                className="bg-surface-2 border-border text-foreground max-h-40 overflow-auto rounded-md border px-2 py-1 font-mono text-xs break-words whitespace-pre-wrap select-text"
              >
                {request.sql}
              </pre>
              <p>&ldquo;Not Now&rdquo; keeps it in the filter bar, unchecked.</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel size="sm" onClick={() => answerFilterRequest(request.id, false)}>
            Not Now
          </AlertDialogCancel>
          <AlertDialogAction size="sm" onClick={() => answerFilterRequest(request.id, true)}>
            Apply Filter
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
