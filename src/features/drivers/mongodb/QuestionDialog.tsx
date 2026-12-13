import { QuestionPromptDialog, type PromptQuestion } from "@/features/dialogs/QuestionPromptDialog";

export type Question = PromptQuestion;

export function QuestionDialog({
  q,
  done,
}: {
  q: Question;
  done: (answer: string | null) => void;
}) {
  return <QuestionPromptDialog q={q} done={done} commandTestId="mongo-command" />;
}
