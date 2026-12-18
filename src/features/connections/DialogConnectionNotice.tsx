import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useUiText } from "@/lib/i18n/messages";

interface ConnectionNoticeProps {
  status: "lost" | "reconnecting" | "disconnected" | "switching";
  message: string;
  checkConnection?: () => Promise<boolean>;
  actionLabel?: "Reconnect" | "Check connection";
}

export function DialogConnectionNotice(props: ConnectionNoticeProps) {
  // A disconnect or database switch ends the previous recovery attempt. Keep the same
  // controls through lost → reconnecting so keyboard focus survives a normal retry.
  const scope =
    props.status === "lost" || props.status === "reconnecting" ? "recovery" : props.status;
  return <ConnectionNotice key={scope} {...props} />;
}

function ConnectionNotice({
  status,
  message,
  checkConnection,
  actionLabel = "Reconnect",
}: ConnectionNoticeProps) {
  const t = useUiText();
  const statusId = useId();
  const checking = useRef(false);
  const [state, setState] = useState<"idle" | "checking" | "failed">("idle");
  useEffect(() => {
    if (status === "reconnecting") setState((current) => (current === "failed" ? "idle" : current));
  }, [status]);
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

  let statusText = t(message);
  if (pending && showButton)
    statusText = t(actionLabel === "Reconnect" ? "Reconnecting…" : "Checking connection…");
  else if (state === "failed" && canCheck)
    statusText = t("Connection is still unavailable. Try again.");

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
          {t(actionLabel)}
        </Button>
      )}
    </div>
  );
}
