import { useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  answerLargeFile,
  HEAD_BYTES,
  sizeLabel,
  useLargeFileStore,
  type LargeFileRequest,
} from "./largeFile";
import { openNativePrompt, supportsNativePromptWindows } from "@/features/dialogs/nativePrompt";

/**
 * "This file is big": asked before an SQL file above `LARGE_FILE_BYTES` (`LARGE_GZ_BYTES` when
 * gzipped) is loaded into an editor, which would freeze the app on a multi-hundred-MB dump. The
 * choices are its first 5 MB (an unsaved copy: the file is never overwritten), the whole file,
 * the SQL import wizard (streams the file, nothing is loaded here) or Cancel. Mount once.
 */
export function LargeFileDialog() {
  const live = useLargeFileStore((s) => s.request);
  // Keep the text while the dialog animates out.
  const [last, setLast] = useState<LargeFileRequest | null>(live);
  if (live && live !== last) setLast(live);
  const req = live ?? last;
  const [failedRequest, setFailedRequest] = useState<LargeFileRequest | null>(null);
  const native = supportsNativePromptWindows() && failedRequest !== live;

  useEffect(() => {
    if (!live || !native) return;
    let active = true;
    const controller = new AbortController();
    const message = `${
      live.compressed
        ? "It unpacks to several times that. "
        : "The editor loads a file whole, and this much text makes it slow to a crawl. "
    }The first ${sizeLabel(HEAD_BYTES)} opens as an unsaved copy, so saving it never overwrites the file; or run the whole script through the SQL import wizard, which reads it in a stream.`;
    const buttons = [
      { id: "head", label: `Open the First ${sizeLabel(HEAD_BYTES)} (Read-Only)` },
      ...(live.canImport
        ? [{ id: "import", label: "Import as SQL Dump…", variant: "outline" as const }]
        : []),
      { id: "anyway", label: "Open Anyway", variant: "outline" as const },
      { id: "cancel", label: "Cancel", variant: "outline" as const },
    ];
    void openNativePrompt(
      {
        title: `${live.name} is ${sizeLabel(live.bytes)}`,
        message,
        buttons,
        defaultButtonId: "head",
        width: 620,
        height: live.canImport ? 390 : 360,
      },
      controller.signal,
    )
      .then((result) => {
        if (!active) return;
        const choice = result?.buttonId;
        answerLargeFile(
          choice === "head" || choice === "import" || choice === "anyway" ? choice : "cancel",
        );
      })
      .catch((error: unknown) => {
        console.warn("[large-file] native window unavailable", error);
        if (active) setFailedRequest(live);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [live, native]);

  if (native) return null;
  return (
    <AlertDialog open={live !== null} onOpenChange={(open) => !open && answerLargeFile("cancel")}>
      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-sm">
            {req ? `${req.name} is ${sizeLabel(req.bytes)}` : "Large file"}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-xs">
            {req?.compressed
              ? "It unpacks to several times that. "
              : "The editor loads a file whole, and this much text makes it slow to a crawl. "}
            The first {sizeLabel(HEAD_BYTES)} opens as an unsaved copy, so saving it never
            overwrites the file; or run the whole script through the SQL import wizard, which reads
            it in a stream.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-col sm:flex-col sm:items-stretch">
          <Button size="sm" onClick={() => answerLargeFile("head")} autoFocus>
            Open the First {sizeLabel(HEAD_BYTES)} (Read-Only)
          </Button>
          {req?.canImport && (
            <Button size="sm" variant="outline" onClick={() => answerLargeFile("import")}>
              Import as SQL Dump…
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => answerLargeFile("anyway")}>
            Open Anyway
          </Button>
          <Button size="sm" variant="outline" onClick={() => answerLargeFile("cancel")}>
            Cancel
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
