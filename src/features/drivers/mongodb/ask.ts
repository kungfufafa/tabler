import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { QuestionDialog, type Question } from "./QuestionDialog";

export type { Question };

/** Asks `q`: the text typed (or "" for a confirmation), or null when declined. */
export function ask(q: Question): Promise<string | null> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let finished = false;
    const done = (answer: string | null) => {
      if (finished) return;
      finished = true;
      // Finish closing the dialog before continuing the operation.
      setTimeout(() => {
        if (typeof window !== "undefined" && window.document === host.ownerDocument) {
          root.unmount();
          host.remove();
        }
        resolve(answer);
      }, 200);
    };
    root.render(createElement(QuestionDialog, { q, done }));
  });
}
