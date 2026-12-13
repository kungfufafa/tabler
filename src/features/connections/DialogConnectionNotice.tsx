import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

export function DialogConnectionNotice({
  status,
  message,
  checkConnection,
  actionLabel = "Reconnect",
}: {
  status: "lost" | "reconnecting" | "disconnected" | "switching";
  message: string;
  checkConnection?: () => Promise<boolean>;
  actionLabel?: "Reconnect" | "Check connection";
}) {
  const statusId = useId();
  const checking = useRef(false);
  const [state, setState] = useState<"idle" | "checking" | "failed">("idle");
  const pending = state === "checking";
  const canCheck = status === "lost" && checkConnection !== undefined;
  const showButton = canCheck || (status === "reconnecting" && pending);

  const check = async () => {
    if (!canCheck || checking.current) return;
    checking.current = true;
    setState("checking");
    try {
      setState((await checkConnection()) ? "idle" : "failed");
    } catch {
      setState("failed");
    } finally {
      checking.current = false;
    }
  };

  let statusText = message;
  if (pending && showButton)
    statusText = actionLabel === "Reconnect" ? "Reconnecting…" : "Checking connection…";
  else if (state === "failed" && canCheck)
    statusText = "Connection is still unavailable. Try again.";

  return (
    <div className="border-warning/30 bg-warning/10 text-foreground flex shrink-0 items-center gap-3 border-b px-4 py-2 text-xs font-medium">
      <p id={statusId} role="status">
        {statusText}
      </p>
      {showButton && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-describedby={statusId}
          aria-disabled={pending}
          className="aria-disabled:cursor-wait aria-disabled:opacity-50"
          onClick={() => void check()}
        >
          {actionLabel}
        </Button>
      )}
    </div>
  );
}
