import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NativePromptGate } from "./NativePromptGate";

export interface PromptQuestion {
  title: string;
  description?: string;
  input?: { label: string; initial?: string; multiline?: boolean; placeholder?: string };
  command?: string;
  confirmLabel: string;
  destructive?: boolean;
}

export function QuestionPromptDialog({
  q,
  done,
  commandTestId,
}: {
  q: PromptQuestion;
  done: (answer: string | null) => void;
  commandTestId: string;
}) {
  const [open, setOpen] = useState(true);
  const [text, setText] = useState(q.input?.initial ?? "");
  const finish = (answer: string | null) => {
    setOpen(false);
    done(answer);
  };
  const ok = q.input === undefined || text.trim() !== "";
  const requestId = JSON.stringify(q);

  return (
    <NativePromptGate
      requestId={requestId}
      spec={{
        title: q.title,
        message: q.description ?? "",
        details: q.command ? [{ label: "Command that will run", text: q.command }] : undefined,
        fields: q.input
          ? [
              {
                id: "answer",
                label: q.input.label,
                type: q.input.multiline ? "textarea" : "text",
                value: q.input.initial ?? "",
                placeholder: q.input.placeholder,
                required: true,
              },
            ]
          : undefined,
        defaultButtonId: "confirm",
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          {
            id: "confirm",
            label: q.confirmLabel,
            variant: q.destructive ? "destructive" : "default",
          },
        ],
        width: 560,
        height: q.input?.multiline ? 440 : q.command ? 340 : 260,
      }}
      onResult={(result) => {
        const answer = result?.buttonId === "confirm";
        finish(
          answer
            ? q.input
              ? typeof result.values.answer === "string"
                ? result.values.answer.trim()
                : ""
              : ""
            : null,
        );
      }}
    >
      <Dialog open={open} onOpenChange={(value) => !value && finish(null)}>
        <DialogContent className="sm:max-w-[34rem]">
          <DialogHeader>
            <DialogTitle className="text-sm">{q.title}</DialogTitle>
            {q.description && (
              <DialogDescription className="text-xs">{q.description}</DialogDescription>
            )}
          </DialogHeader>
          {q.input &&
            (q.input.multiline ? (
              <Textarea
                aria-label={q.input.label}
                value={text}
                placeholder={q.input.placeholder}
                onChange={(event) => setText(event.target.value)}
                className="min-h-32 rounded-md font-mono text-xs md:text-xs"
                spellCheck={false}
                autoFocus
              />
            ) : (
              <Input
                aria-label={q.input.label}
                value={text}
                placeholder={q.input.placeholder}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && ok) finish(text.trim());
                }}
                className="font-mono text-sm"
                spellCheck={false}
                autoFocus
              />
            ))}
          {q.command && (
            <pre
              data-testid={commandTestId}
              className="bg-muted max-h-48 overflow-auto rounded-md p-2 font-mono text-xs break-all whitespace-pre-wrap"
            >
              {q.command}
            </pre>
          )}
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => finish(null)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant={q.destructive ? "destructive" : "default"}
              disabled={!ok}
              onClick={() => finish(q.input ? text.trim() : "")}
            >
              {q.confirmLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
